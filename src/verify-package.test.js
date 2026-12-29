const { spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const SCRIPT = path.join(__dirname, '..', 'scripts', 'install-flox.sh')
const BASE = 'https://downloads.flox.dev/by-env/stable'
const DEB = 'x86_64-linux.deb'
const GOOD = 'the real package'

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex')
const sums = (version, content = GOOD) =>
  `${sha256('other')}  deb/flox-${version}.aarch64-linux.deb\n` +
  `${sha256(content)}  deb/flox-${version}.${DEB}\n`

function release(version, content = GOOD) {
  return {
    [`${BASE}/LATEST_VERSION`]: `${version}\n`,
    [`${BASE}/flox-${version}.SHA256SUMS`]: sums(version),
    [`${BASE}/deb/flox-${version}.${DEB}`]: content
  }
}

// Runs the whole install script with curl, sudo and dpkg replaced, so a test
// can tell whether an unverified package would have reached dpkg.
function install({ url = `${BASE}/deb/flox.${DEB}`, files, env = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-package-'))
  const bin = path.join(dir, 'bin')
  const served = path.join(dir, 'served')
  fs.mkdirSync(bin)
  fs.mkdirSync(served)
  for (const [key, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(served, encodeURIComponent(key)), value)
  }
  const tool = (name, body) =>
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, {
      mode: 0o755
    })
  tool(
    'curl',
    `out="" url="" fail="" write=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output) out="$2"; shift ;;
    --write-out) write=1; shift ;;
    --user-agent|--retry|--retry-delay|--proxy) shift ;;
    --fail) fail=1 ;;
    http*) url="$1" ;;
  esac
  shift
done
echo "$url" >> "${dir}/requests"
[ "$url" = "$BROKEN_URL" ] && exit 7
file="${served}/$(node -p 'encodeURIComponent(process.argv[1])' "$url")"
if [ -f "$file" ]; then cp "$file" "$out"; [ -z "$write" ] || printf 200
elif [ -n "$fail" ]; then exit 22
else [ -z "$write" ] || printf 404; fi`
  )
  tool('sudo', 'exec "$@"')
  tool(
    'dpkg',
    `for last; do :; done; cp "$last" "${path.join(dir, 'installed')}"`
  )
  tool('chown', ':')
  tool('sleep', ':')

  const clean = { ...process.env }
  for (const key of [
    'CI',
    'FLOX_INVOCATION_SOURCE',
    'PROXY',
    'DOWNLOADED_FILE',
    'SKIP_DOWNLOAD',
    'PRESERVE_DOWNLOAD'
  ]) {
    delete clean[key]
  }
  const result = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...clean,
      PATH: `${bin}:${process.env.PATH}`,
      INPUT_DOWNLOAD_URL: url,
      RETRIES: '1',
      FLOX_DISABLE_METRICS: 'true',
      BROKEN_URL: '',
      ...env
    }
  })
  const read = name => {
    const file = path.join(dir, name)
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  }
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    installed: read('installed'),
    requests: (read('requests') || '').trim().split('\n')
  }
}

describe('package verification', () => {
  it('installs the latest release when its checksum matches', () => {
    const run = install({ files: release('1.21.1') })
    expect(run.output).toContain('Verified SHA-256 of deb/flox-1.21.1')
    expect(run.status).toBe(0)
    expect(run.installed).toBe(GOOD)
    expect(run.requests).toContain(`${BASE}/deb/flox-1.21.1.${DEB}`)
  })

  it('never installs a package that does not match', () => {
    const run = install({ files: release('1.21.1', 'tampered') })
    expect(run.status).not.toBe(0)
    expect(run.output).toContain('Checksum mismatch')
    expect(run.installed).toBeNull()
  })

  it('verifies a pinned version without looking up the latest', () => {
    const run = install({
      url: `${BASE}/deb/flox-1.20.0.${DEB}`,
      files: release('1.20.0')
    })
    expect(run.status).toBe(0)
    expect(run.output).toContain('Verified SHA-256')
    expect(run.requests).not.toContain(`${BASE}/LATEST_VERSION`)
  })

  it('warns and installs a pinned release that never had checksums', () => {
    const run = install({
      url: `${BASE}/deb/flox-1.3.2.${DEB}`,
      files: { [`${BASE}/deb/flox-1.3.2.${DEB}`]: GOOD }
    })
    expect(run.status).toBe(0)
    expect(run.output).toContain('::warning::Flox package not verified')
    expect(run.installed).toBe(GOOD)
  })

  it('fails when the latest release has no checksums', () => {
    const files = release('1.21.1')
    delete files[`${BASE}/flox-1.21.1.SHA256SUMS`]
    const run = install({ files })
    expect(run.status).not.toBe(0)
    expect(run.installed).toBeNull()
  })

  it('fails, even for a pinned version, when checksums cannot be reached', () => {
    const run = install({
      url: `${BASE}/deb/flox-1.20.0.${DEB}`,
      files: release('1.20.0'),
      env: { BROKEN_URL: `${BASE}/flox-1.20.0.SHA256SUMS` }
    })
    expect(run.status).not.toBe(0)
    expect(run.installed).toBeNull()
  })

  it('fails when the checksum file does not list the package', () => {
    const files = release('1.21.1')
    files[`${BASE}/flox-1.21.1.SHA256SUMS`] = sums('1.21.0')
    const run = install({ files })
    expect(run.status).not.toBe(0)
    expect(run.output).toContain('No valid checksum')
    expect(run.installed).toBeNull()
  })

  it.each(['', '../../evil', '<html>'])(
    'rejects %p as a latest version',
    latest => {
      const files = release('1.21.1')
      files[`${BASE}/LATEST_VERSION`] = latest
      const run = install({ files })
      expect(run.status).not.toBe(0)
      expect(run.installed).toBeNull()
    }
  )

  it('still installs from a mirror that has only the package', () => {
    const url = `https://mirror.example/flox/deb/flox.${DEB}`
    const run = install({ url, files: { [url]: GOOD } })
    expect(run.status).toBe(0)
    expect(run.output).toContain('::warning::Flox package not verified')
    expect(run.installed).toBe(GOOD)
  })

  describe('with a cached package', () => {
    const cached = content => {
      const file = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), 'verify-cache-')),
        `flox.${DEB}`
      )
      fs.writeFileSync(file, content)
      return {
        SKIP_DOWNLOAD: 'true',
        PRESERVE_DOWNLOAD: 'true',
        DOWNLOADED_FILE: file
      }
    }

    it('uses it without downloading when it matches', () => {
      const run = install({ files: release('1.21.1'), env: cached(GOOD) })
      expect(run.status).toBe(0)
      expect(run.installed).toBe(GOOD)
      expect(run.requests).not.toContain(`${BASE}/deb/flox-1.21.1.${DEB}`)
    })

    it('downloads again when it does not match', () => {
      const run = install({ files: release('1.21.1'), env: cached('stale') })
      expect(run.status).toBe(0)
      expect(run.output).toContain('downloading it again')
      expect(run.installed).toBe(GOOD)
    })
  })
})
