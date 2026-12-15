#!/usr/bin/env bash
# Sourced by install-flox.sh; defines no top-level behavior of its own.
#
# The flox package hooks run as root and see none of this job's environment,
# because `sudo dpkg`, `sudo rpm` and `sudo installer` drop it. So the hooks
# cannot read CI or FLOX_INVOCATION_SOURCE, and installer metrics report no
# `ci` invocation source. The hooks instead read a root-owned hint file and
# delete it; packages that predate the hint ignore it.
#
# CALLER_HINT_DIR, CALLER_HINT_OWNER and CALLER_HINT_OWNER_UID exist so a test
# can point the helper at a directory the test user owns. Production uses the
# defaults, which the hooks' contract fixes.

CALLER_HINT_DIR="${CALLER_HINT_DIR:-/var/tmp/flox-installer-metrics}"
CALLER_HINT_OWNER="${CALLER_HINT_OWNER:-root}"
CALLER_HINT_OWNER_UID="${CALLER_HINT_OWNER_UID:-0}"

# Hint values are capped at 128 characters by the hooks.
CALLER_HINT_MAX_VALUE=128

caller_hint_notice() {
  echo >&2 "Notice: caller hint not written: $*"
}

# Prints uid:mode, trying GNU stat and then BSD stat.
caller_hint_stat() {
  $SUDO stat -c '%u:%a' "$1" 2>/dev/null || $SUDO stat -f '%u:%Lp' "$1"
}

# Prints the comma-separated tags for FLOX_INVOCATION_SOURCE and CI, `ci`
# first. An entry with a character outside the hook's charset is dropped
# whole, not stripped, so a malformed tag cannot turn into a different one.
caller_hint_sources() {
  local sources="" entry
  local entries=()
  [ -n "${CI:-}" ] && entries+=("ci")
  local IFS=','
  # shellcheck disable=SC2206
  entries+=(${FLOX_INVOCATION_SOURCE:-})
  for entry in ${entries[@]+"${entries[@]}"}; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry%"${entry##*[![:space:]]}"}"
    [ -n "$entry" ] || continue
    [[ "$entry" =~ ^[A-Za-z0-9._:+@/-]+$ ]] || continue
    case ",$sources," in *",$entry,"*) continue ;; esac
    local candidate="${sources:+$sources,}$entry"
    [ "${#candidate}" -le "$CALLER_HINT_MAX_VALUE" ] || continue
    sources="$candidate"
  done
  printf '%s' "$sources"
}

caller_hint_dir_ok() {
  local dir="$CALLER_HINT_DIR" found
  if [ -L "$dir" ]; then
    caller_hint_notice "$dir is a symlink"
    return 1
  fi
  if ! $SUDO test -e "$dir"; then
    $SUDO install -d -m 0700 -o "$CALLER_HINT_OWNER" "$dir" || return 1
  fi
  if $SUDO test -L "$dir" || ! $SUDO test -d "$dir"; then
    caller_hint_notice "$dir is not a directory"
    return 1
  fi
  found="$(caller_hint_stat "$dir")" || return 1
  if [ "$found" != "$CALLER_HINT_OWNER_UID:700" ]; then
    caller_hint_notice "$dir is $found (uid:mode), expected $CALLER_HINT_OWNER_UID:700"
    return 1
  fi
}

# Writes the hint for the installer hooks when the job runs in CI or names an
# invocation source and metrics are not disabled. Never fails the install:
# every failure is a notice and a zero return.
write_caller_hint() {
  local sources tmp hint="$CALLER_HINT_DIR/caller.hint"

  case "$(printf '%s' "${FLOX_DISABLE_METRICS:-}" | tr '[:upper:]' '[:lower:]')" in
    1 | y | yes | true) return 0 ;;
  esac
  [ -n "${CI:-}" ] || [ -n "${FLOX_INVOCATION_SOURCE:-}" ] || return 0

  sources="$(caller_hint_sources)"
  [ -n "$sources" ] || return 0

  caller_hint_dir_ok || {
    caller_hint_notice "unusable directory $CALLER_HINT_DIR"
    return 0
  }
  if $SUDO test -d "$hint"; then
    caller_hint_notice "$hint is a directory"
    return 0
  fi

  # Rename from a temp file in the same directory so a symlink planted at the
  # hint path is replaced rather than followed.
  tmp="$($SUDO mktemp "$CALLER_HINT_DIR/.caller.hint.XXXXXX")" || {
    caller_hint_notice "mktemp failed"
    return 0
  }
  if printf 'invocation_sources=%s\nepoch=%s\n' "$sources" "$(date +%s)" | $SUDO tee "$tmp" >/dev/null \
    && $SUDO chmod 0600 "$tmp" \
    && $SUDO mv -f "$tmp" "$hint"; then
    return 0
  fi
  $SUDO rm -f "$tmp" 2>/dev/null || true
  caller_hint_notice "could not write $hint"
  return 0
}

remove_caller_hint() {
  $SUDO rm -f "$CALLER_HINT_DIR/caller.hint" 2>/dev/null || true
}
