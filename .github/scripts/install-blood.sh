#!/bin/sh
set -eu
unset CDPATH

# Install Blood 0.0.30 from official release archives with pinned SHA-256 verification.
# Never pipes remote scripts to a shell. Skips download on a verified cache hit.

BLOOD_VERSION="0.0.30"
BLOOD_BASE_URL="${BLOOD_RELEASE_BASE_URL:-https://github.com/anomalyco/blood/releases/download}"

work_dir=""

fail() { printf 'install-blood: %s\n' "$1" >&2; exit 1; }

cleanup() {
  if [ -n "$work_dir" ] && [ -d "$work_dir" ] && [ ! -L "$work_dir" ]; then
    rm -rf -- "$work_dir" 2>/dev/null || :
  fi
  work_dir=""
}

on_signal() { sig="$1"; cleanup; trap - "$sig" EXIT; kill -s "$sig" "$$"; }

trap cleanup EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

detect_target() {
  os_name="$(uname -s 2>/dev/null || :)"
  arch_name="$(uname -m 2>/dev/null || :)"
  case "$os_name:$arch_name" in
    Darwin:arm64|Darwin:aarch64) printf '%s\n' "macos-arm64" ;;
    Linux:x86_64|Linux:amd64) printf '%s\n' "linux-x86_64" ;;
    Linux:aarch64|Linux:arm64) printf '%s\n' "linux-arm64" ;;
    *) fail "unsupported host platform: ${os_name:-unknown}/${arch_name:-unknown}" ;;
  esac
}

expected_sha_for() {
  case "$1" in
    macos-arm64)  printf '%s\n' "302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed" ;;
    linux-x86_64) printf '%s\n' "634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab" ;;
    linux-arm64)  printf '%s\n' "db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387" ;;
    *) fail "no pinned SHA-256 for target: $1" ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    raw_sum="$(sha256sum -- "$1")" || return 1
  elif command -v shasum >/dev/null 2>&1; then
    raw_sum="$(shasum -a 256 -- "$1")" || return 1
  else
    fail "neither sha256sum nor shasum found in PATH"
  fi
  printf '%s\n' "$raw_sum" | LC_ALL=C awk '{ s = $1; sub(/^\\/, "", s); print tolower(s) }'
}

[ -n "${HOME:-}" ] || fail "HOME must be set"

target="$(detect_target)"
expected_sha="$(expected_sha_for "$target")"
toolchains_dir="$HOME/.blood/toolchains"
install_dir="$toolchains_dir/v$BLOOD_VERSION"

cache_hit=0
if [ -x "$install_dir/blood" ] && [ -f "$install_dir/.archive-sha256" ]; then
  cached_sha="$(tr -d '\r\n' < "$install_dir/.archive-sha256" 2>/dev/null || :)"
  if [ "$cached_sha" = "$expected_sha" ]; then
    cache_hit=1
  fi
fi

if [ "$cache_hit" = "0" ]; then
  archive="blood-${BLOOD_VERSION}-${target}.tar.gz"
  base_url="$BLOOD_BASE_URL"
  while :; do case "$base_url" in */) base_url="${base_url%/}" ;; *) break ;; esac; done
  url="$base_url/v${BLOOD_VERSION}/${archive}"

  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/install-blood.XXXXXX")"
  tmp_tar="$work_dir/$archive"
  extract_dir="$work_dir/extract"
  mkdir -- "$extract_dir"

  if [ -n "${BLOOD_RELEASE_BASE_URL:-}" ]; then
    curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 --speed-limit 1 --speed-time 60 -o "$tmp_tar" -- "$url" \
      || fail "failed to download $url"
  else
    curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 --speed-limit 1 --speed-time 60 --proto '=https' --proto-redir '=https' -o "$tmp_tar" -- "$url" \
      || fail "failed to download $url"
  fi

  actual_sha="$(sha256_of "$tmp_tar")" || fail "failed to compute SHA-256 for $archive"
  [ "$actual_sha" = "$expected_sha" ] \
    || fail "SHA-256 mismatch for $archive: expected $expected_sha, got $actual_sha"

  tar -xzf "$tmp_tar" -C "$extract_dir" || fail "failed to extract $archive"

  src_root=""
  if [ -f "$extract_dir/blood" ]; then
    src_root="$extract_dir"
  else
    for candidate in "$extract_dir"/*; do
      if [ -d "$candidate" ] && [ -f "$candidate/blood" ]; then
        src_root="$candidate"
        break
      fi
    done
  fi
  [ -n "$src_root" ] || fail "extracted archive missing blood binary"
  chmod 0755 "$src_root/blood"
  [ ! -f "$src_root/blood-dev" ] || chmod 0755 "$src_root/blood-dev"
  printf '%s\n' "$expected_sha" > "$src_root/.archive-sha256"

  mkdir -p -- "$toolchains_dir"
  stage_dir="$toolchains_dir/.install.$$"
  rm -rf -- "$stage_dir"
  mv -- "$src_root" "$stage_dir"
  rm -rf -- "$install_dir"
  mv -- "$stage_dir" "$install_dir"
fi

mkdir -p -- "$HOME/.blood/bin"
ln -sfn "../toolchains/v${BLOOD_VERSION}/blood" "$HOME/.blood/bin/blood"

if [ -n "${GITHUB_PATH:-}" ]; then
  printf '%s\n' "$install_dir" >> "$GITHUB_PATH"
fi

printf '%s\n' "$install_dir"
