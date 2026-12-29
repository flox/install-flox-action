#!/usr/bin/env bash
# Sourced by install-flox.sh; defines no top-level behavior of its own.
#
# Every release publishes flox-<version>.SHA256SUMS next to its packages. These
# helpers compare the package with that file before it is installed as root.
#
# This catches a corrupted, truncated or partly replaced download. It does not
# protect against someone who controls the download server, because the checksum
# file comes from the same place and is not signed.

FLOX_DOWNLOADS_URL="${FLOX_DOWNLOADS_URL:-https://downloads.flox.dev}"

# Downloads $1 to $2. Returns 0 on success, 3 when the file does not exist, and
# 1 on any other failure, so "not published" is never confused with "not reached".
fetch_metadata() {
  local status
  # shellcheck disable=SC2086
  status="$(curl --silent --show-error --location --user-agent "install-flox-action" \
    ${PROXY_ARGS:-} --retry "${RETRIES:-3}" --retry-delay "${FETCH_RETRY_DELAY:-5}" \
    --write-out '%{http_code}' --output "$2" "$1")" || return 1
  case "$status" in
    200) return 0 ;;
    404) return 3 ;;
    *)
      echo >&2 "Unexpected HTTP status $status from $1"
      return 1
      ;;
  esac
}

is_flox_download() {
  [[ "$INPUT_DOWNLOAD_URL" == "$FLOX_DOWNLOADS_URL"/* ]]
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Sets PACKAGE_VERSION, and points INPUT_DOWNLOAD_URL at that exact version.
#
# An unpinned URL (flox.x86_64-linux.deb) moves when a release is published, so
# it is resolved through LATEST_VERSION first. Otherwise a release landing
# between the two requests would pair one version with another's checksums.
resolve_package_version() {
  local file dir base latest rc=0
  local platform='(x86_64|aarch64)-(linux|darwin)\.(deb|rpm|pkg)'
  PACKAGE_VERSION=""
  PACKAGE_PINNED=""
  file="$(basename "$INPUT_DOWNLOAD_URL")"
  dir="$(dirname "$INPUT_DOWNLOAD_URL")"
  base="$(dirname "$dir")"

  if [[ "$file" =~ ^flox-(.+)\.$platform$ ]]; then
    PACKAGE_VERSION="${BASH_REMATCH[1]}"
    PACKAGE_PINNED=1
    return 0
  fi
  [[ "$file" =~ ^flox\.$platform$ ]] || return 0

  latest="$(mktemp)"
  fetch_metadata "$base/LATEST_VERSION" "$latest" || rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -f "$latest"
    # A mirror given through base-url may not carry it.
    if [ "$rc" -eq 3 ] && ! is_flox_download; then return 0; fi
    echo >&2 "Aborting: could not find the latest version at $base/LATEST_VERSION"
    return 1
  fi
  PACKAGE_VERSION="$(tr -d '[:space:]' <"$latest")"
  rm -f "$latest"
  if ! [[ "$PACKAGE_VERSION" =~ ^[0-9][A-Za-z0-9.+_-]*$ ]]; then
    echo >&2 "Aborting: $base/LATEST_VERSION does not contain a version."
    return 1
  fi
  INPUT_DOWNLOAD_URL="$dir/flox-$PACKAGE_VERSION.${file#flox.}"
}

# Compares the package at $1 with its published checksum. Returns 0 when it
# matches or no checksum was ever published for it, 1 when it does not match,
# and 2 when the checksum should exist but could not be used.
verify_package() {
  local file dir base name url sums expected actual rc=0
  file="$(basename "$INPUT_DOWNLOAD_URL")"
  dir="$(dirname "$INPUT_DOWNLOAD_URL")"
  base="$(dirname "$dir")"
  name="$(basename "$dir")/$file"

  if [ -z "$PACKAGE_VERSION" ]; then
    echo "::warning::Flox package not verified: no version found for $INPUT_DOWNLOAD_URL"
    return 0
  fi

  url="$base/flox-$PACKAGE_VERSION.SHA256SUMS"
  sums="$(mktemp)"
  fetch_metadata "$url" "$sums" || rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -f "$sums"
    # Releases before 1.11.2, and 1.11.3, have no checksum file. Those are only
    # reached by pinning, so a latest version without one is a failure.
    if [ "$rc" -eq 3 ] && { [ -n "$PACKAGE_PINNED" ] || ! is_flox_download; }; then
      echo "::warning::Flox package not verified: no checksums published at $url"
      return 0
    fi
    echo >&2 "Could not download checksums from $url"
    return 2
  fi

  expected="$(awk -v name="$name" '$2 == name { print $1; exit }' "$sums")"
  rm -f "$sums"
  if ! [[ "$expected" =~ ^[0-9a-f]{64}$ ]]; then
    echo >&2 "No valid checksum for $name in $url"
    return 2
  fi

  actual="$(sha256_of "$1")"
  if [ "$actual" != "$expected" ]; then
    echo >&2 "Checksum mismatch for $name"
    echo >&2 "  expected: $expected"
    echo >&2 "  actual:   $actual"
    return 1
  fi
  echo "Verified SHA-256 of $name: $actual"
}
