const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const HELPER = path.join(__dirname, '..', 'scripts', 'caller-hint.sh')

// Runs write_caller_hint in a fresh bash against a scratch directory the test
// user owns, since the real one is root-owned. The helper takes its directory
// and expected owner from variables for exactly this reason.
function writeHint({ env = {}, prepare } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-hint-'))
  const dir = path.join(base, 'flox-installer-metrics')
  if (prepare) prepare(dir, base)

  const cleanEnv = { ...process.env }
  for (const key of ['CI', 'FLOX_INVOCATION_SOURCE', 'FLOX_DISABLE_METRICS']) {
    delete cleanEnv[key]
  }
  const result = spawnSync(
    'bash',
    ['-c', `source "${HELPER}"; write_caller_hint; echo "rc=$?"`],
    {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        SUDO: '',
        CALLER_HINT_DIR: dir,
        CALLER_HINT_OWNER: os.userInfo().username,
        CALLER_HINT_OWNER_UID: String(os.userInfo().uid),
        ...env
      }
    }
  )
  return { ...result, dir, hint: path.join(dir, 'caller.hint') }
}

describe('write_caller_hint', () => {
  it('writes invocation_sources=ci when CI is set', () => {
    const { hint, stdout } = writeHint({ env: { CI: 'true' } })
    const lines = fs.readFileSync(hint, 'utf8').trim().split('\n')
    expect(lines[0]).toBe('invocation_sources=ci')
    expect(lines[1]).toMatch(/^epoch=\d{10}$/)
    expect(stdout).toContain('rc=0')
  })

  it('creates the directory 0700 and the file 0600', () => {
    const { dir, hint } = writeHint({ env: { CI: 'true' } })
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(hint).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual(['caller.hint'])
  })

  it('does not write a file when neither variable is set', () => {
    const { hint, dir } = writeHint()
    expect(fs.existsSync(hint)).toBe(false)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it.each(['1', 'y', 'YES', 'True', 'true'])(
    'does not write a file when FLOX_DISABLE_METRICS=%s',
    value => {
      const { hint } = writeHint({
        env: { CI: 'true', FLOX_DISABLE_METRICS: value }
      })
      expect(fs.existsSync(hint)).toBe(false)
    }
  )

  it('still writes when FLOX_DISABLE_METRICS is falsy', () => {
    const { hint } = writeHint({
      env: { CI: 'true', FLOX_DISABLE_METRICS: 'false' }
    })
    expect(fs.existsSync(hint)).toBe(true)
  })

  it('merges, trims, filters and de-duplicates FLOX_INVOCATION_SOURCE', () => {
    const { hint } = writeHint({
      env: {
        CI: '1',
        FLOX_INVOCATION_SOURCE:
          ' vscode.remote , ci,bad value,x;y,vscode.remote,,a:b+c@d/e-f'
      }
    })
    expect(fs.readFileSync(hint, 'utf8').split('\n')[0]).toBe(
      'invocation_sources=ci,vscode.remote,a:b+c@d/e-f'
    )
  })

  it('writes without ci when only FLOX_INVOCATION_SOURCE is set', () => {
    const { hint } = writeHint({ env: { FLOX_INVOCATION_SOURCE: 'ide' } })
    expect(fs.readFileSync(hint, 'utf8').split('\n')[0]).toBe(
      'invocation_sources=ide'
    )
  })

  it('does not write when every source is filtered out', () => {
    const { hint } = writeHint({ env: { FLOX_INVOCATION_SOURCE: 'a b;c' } })
    expect(fs.existsSync(hint)).toBe(false)
  })

  it('keeps the value within 128 characters', () => {
    const long = Array.from(
      { length: 40 },
      (_, i) => `source-number-${i}`
    ).join(',')
    const { hint } = writeHint({
      env: { CI: 'true', FLOX_INVOCATION_SOURCE: long }
    })
    const value = fs
      .readFileSync(hint, 'utf8')
      .split('\n')[0]
      .replace('invocation_sources=', '')
    expect(value.length).toBeLessThanOrEqual(128)
    expect(value.startsWith('ci,source-number-0')).toBe(true)
  })

  it('refuses a symlinked directory, returns 0 and writes nothing through it', () => {
    let target
    const { hint, stdout, stderr } = writeHint({
      env: { CI: 'true' },
      prepare: (dir, base) => {
        target = path.join(base, 'elsewhere')
        fs.mkdirSync(target, { mode: 0o700 })
        fs.symlinkSync(target, dir)
      }
    })
    expect(stdout).toContain('rc=0')
    expect(stderr).toMatch(/is a symlink/)
    expect(fs.readdirSync(target)).toEqual([])
    expect(fs.existsSync(hint)).toBe(false)
  })

  it('refuses a directory that is not mode 0700', () => {
    const { hint, stdout } = writeHint({
      env: { CI: 'true' },
      prepare: dir => fs.mkdirSync(dir, { mode: 0o755 })
    })
    expect(stdout).toContain('rc=0')
    expect(fs.existsSync(hint)).toBe(false)
  })

  it('refuses a directory owned by someone other than the expected owner', () => {
    const { hint, stdout, stderr } = writeHint({
      env: { CI: 'true', CALLER_HINT_OWNER_UID: '999999' },
      prepare: dir => fs.mkdirSync(dir, { mode: 0o700 })
    })
    expect(stdout).toContain('rc=0')
    expect(stderr).toMatch(/caller hint/i)
    expect(fs.existsSync(hint)).toBe(false)
  })

  it('replaces a symlink at the hint path without following it', () => {
    let victim
    const { hint } = writeHint({
      env: { CI: 'true' },
      prepare: (dir, base) => {
        fs.mkdirSync(dir, { mode: 0o700 })
        victim = path.join(base, 'victim')
        fs.writeFileSync(victim, 'untouched')
        fs.symlinkSync(victim, path.join(dir, 'caller.hint'))
      }
    })
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched')
    expect(fs.lstatSync(hint).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(hint, 'utf8')).toMatch(/^invocation_sources=ci\n/)
  })

  it('leaves pending.state alone', () => {
    const { dir } = writeHint({
      env: { CI: 'true' },
      prepare: d => {
        fs.mkdirSync(d, { mode: 0o700 })
        fs.writeFileSync(path.join(d, 'pending.state'), 'keep')
      }
    })
    expect(fs.readFileSync(path.join(dir, 'pending.state'), 'utf8')).toBe(
      'keep'
    )
  })
})

describe('remove_caller_hint', () => {
  it('removes the hint and tolerates its absence', () => {
    const { dir, hint } = writeHint({ env: { CI: 'true' } })
    expect(fs.existsSync(hint)).toBe(true)
    const run = () =>
      spawnSync(
        'bash',
        ['-c', `source "${HELPER}"; remove_caller_hint; echo "rc=$?"`],
        {
          encoding: 'utf8',
          env: { ...process.env, SUDO: '', CALLER_HINT_DIR: dir }
        }
      )
    expect(run().stdout).toContain('rc=0')
    expect(fs.existsSync(hint)).toBe(false)
    expect(run().stdout).toContain('rc=0')
  })
})
