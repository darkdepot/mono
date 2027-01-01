#!/bin/sh
set -eu
unset CDPATH

# Thin POSIX launcher for the native Mono binary.
# Order: MONO_BIN -> local dev cache -> release cache -> verified release download.

work_dir=""; busy_dir=""; busy_mark=""; child_pid=""; pack_root=""

fail() { printf 'mono: %s\n' "$1" >&2; exit 1; }

rm_dir_safe() { [ -n "$1" ] && [ -d "$1" ] && [ ! -L "$1" ] && rm -rf -- "$1" 2>/dev/null || :; }

release_busy() {
  if [ -n "$busy_mark" ]; then
    rm -f -- "$busy_mark" 2>/dev/null || :
    rmdir -- "$busy_dir" 2>/dev/null || :
  fi
  busy_dir=""; busy_mark=""
}

cleanup() {
  if [ -n "$child_pid" ]; then kill "$child_pid" 2>/dev/null || :; wait "$child_pid" 2>/dev/null || :; child_pid=""; fi
  release_busy
  rm_dir_safe "$work_dir"; work_dir=""
}

on_signal() { sig="$1"; cleanup; trap - "$sig" EXIT; kill -s "$sig" "$$"; }

trap cleanup EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

read_version() {
  [ -n "$pack_root" ] || return 1
  version_file="$pack_root/VERSION"
  [ -f "$version_file" ] && [ -r "$version_file" ] || return 1
  ver="$(tr -d '\r' < "$version_file" 2>/dev/null || :)"
  case "$ver" in ''|*[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-]*|*..*|.*|*.) return 1 ;; esac
  printf '%s\n' "$ver" | LC_ALL=C awk '/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/ { ok=1 } END { exit(ok ? 0 : 1) }' || return 1
  printf '%s\n' "$ver"
}

resolve_pack_root() {
  sp="$1"; hops=0
  case "$sp" in
    */*) ;;
    *) found_sp="$(command -v -- "$sp" 2>/dev/null || :)"; [ -n "$found_sp" ] && [ -e "$found_sp" ] && sp="$found_sp" ;;
  esac
  while [ -L "$sp" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || fail "too many symlinks resolving launcher path"
    case "$sp" in -*) sp="./$sp" ;; esac
    sp_dir="$(dirname -- "$sp")"
    sp_target="$(readlink "$sp")" || fail "cannot resolve symlink: $sp"
    case "$sp_target" in /*) sp="$sp_target" ;; *) sp="$sp_dir/$sp_target" ;; esac
  done
  case "$sp" in -*) sp="./$sp" ;; esac
  (cd -P -- "$(dirname -- "$sp")/.." && pwd -P)
}

exec_target() {
  target_bin="$1"; shift
  case "$target_bin" in /*|./*|../*) ;; *) target_bin="./$target_bin" ;; esac
  unset MONO_VERSION
  [ -n "$pack_root" ] || pack_root="$(resolve_pack_root "$0" 2>/dev/null || :)"
  if pack_ver="$(read_version)"; then MONO_VERSION="$pack_ver"; export MONO_VERSION; fi
  release_busy
  rm_dir_safe "$work_dir"; work_dir=""
  trap - EXIT INT TERM HUP
  exec "$target_bin" "$@"
}

# 1. Explicit MONO_BIN (highest priority, no fallback).
if [ -n "${MONO_BIN:-}" ]; then
  [ -f "$MONO_BIN" ] && [ -x "$MONO_BIN" ] || fail "MONO_BIN is missing or not executable: $MONO_BIN"
  exec_target "$MONO_BIN" "$@"
fi

detect_platform() {
  os_name="$(uname -s 2>/dev/null || :)"; arch_name="$(uname -m 2>/dev/null || :)"
  case "$os_name:$arch_name" in
    Darwin:arm64|Darwin:aarch64) printf '%s\n' "macos-arm64" ;;
    Darwin:x86_64) printf '%s\n' "macos-x64" ;;
    Linux:x86_64|Linux:amd64) printf '%s\n' "linux-x64" ;;
    Linux:aarch64|Linux:arm64) printf '%s\n' "linux-arm64" ;;
    *) fail "unsupported platform: ${os_name:-unknown}/${arch_name:-unknown}" ;;
  esac
}

is_sha256() {
  case "$1" in *[!0123456789abcdef]*) return 1 ;; esac
  [ "${#1}" -eq 64 ]
}

sha256_raw() {
  if command -v sha256sum >/dev/null 2>&1; then
    if [ "$#" -gt 0 ]; then sha256sum -- "$@"; else sha256sum; fi
  elif command -v shasum >/dev/null 2>&1; then
    if [ "$#" -gt 0 ]; then shasum -a 256 -- "$@"; else shasum -a 256; fi
  else
    fail "neither sha256sum nor shasum found in PATH"
  fi
}

sha256_of() {
  raw_sum="$(sha256_raw "$@")" || return 1
  parsed_sum="$(printf '%s\n' "$raw_sum" | LC_ALL=C awk '{ s = $1; sub(/^\\/, "", s); print tolower(s) }')"
  is_sha256 "$parsed_sum" || return 1
  printf '%s\n' "$parsed_sum"
}

sha256_batch() {
  [ "$#" -gt 0 ] || return 0
  raw_sums="$(sha256_raw "$@")" || return 1
  printf '%s\n' "$raw_sums" | LC_ALL=C awk '{
    sub(/\r$/, ""); if ($0 == "") next
    sp = index($0, " "); if (sp <= 1) exit 2
    h = tolower(substr($0, 1, sp - 1)); sub(/^\\/, "", h)
    if (length(h) != 64 || h ~ /[^0-9a-f]/) exit 2
    rest = substr($0, sp + 1); c = substr(rest, 1, 1)
    if (c == " " || c == "*") rest = substr(rest, 2)
    print h "  " rest
  }'
}

make_work_dir() {
  wd_parent="$1"; wd_ts="$(date +%s 2>/dev/null || printf 0)"; wd_i=0
  wd_host="$(uname -n 2>/dev/null | LC_ALL=C tr -cd '0-9A-Za-z_-' || :)"
  [ -n "$wd_host" ] || wd_host="host"
  while :; do
    wd_try="$wd_parent/.tmp.$wd_host.$$.$wd_ts.$wd_i"
    work_dir="$wd_try"
    if mkdir -- "$wd_try" 2>/dev/null; then return 0; fi
    work_dir=""
    [ -e "$wd_try" ] || [ -L "$wd_try" ] || fail "cannot create temporary directory: $wd_try"
    wd_i=$((wd_i + 1))
    [ "$wd_i" -lt 100 ] || fail "cannot allocate temporary directory in $wd_parent"
  done
}

run_interruptible() {
  "$@" &
  child_pid=$!; if wait "$child_pid"; then rc=0; else rc=$?; fi; child_pid=""
  return "$rc"
}

abs_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    */*) printf '%s/%s\n' "$(cd -P -- "${1%/*}" && pwd -P)" "${1##*/}" ;;
    *) printf '%s/%s\n' "$(pwd -P)" "$1" ;;
  esac
}

find_blood() {
  if fb="$(command -v blood 2>/dev/null || :)" && [ -n "$fb" ] && [ -f "$fb" ] && [ -x "$fb" ]; then abs_path "$fb"; return 0; fi
  if [ -n "${HOME:-}" ] && [ -f "$HOME/.blood/bin/blood" ] && [ -x "$HOME/.blood/bin/blood" ]; then abs_path "$HOME/.blood/bin/blood"; return 0; fi
  return 1
}

native_list_files() {
  (cd -- "$1" && find . \( -name '.blood' -o -name 'target' -o -name '.git' \) -prune -o \
    -type f \( -name 'workspace.blood' -o -name 'package.lock' -o -name '*.blood' -o -name '*.c' -o -name '*.h' \) -print)
}

native_fingerprint() {
  fp_root="$1"
  fp_raw="$(native_list_files "$fp_root")" || return 1
  fp_files="$(printf '%s\n' "$fp_raw" | LC_ALL=C sort)" || return 1
  fp_hashes="$(
    cd -- "$fp_root" || exit 1
    set --
    while IFS= read -r rel_file; do
      [ -n "$rel_file" ] || continue
      set -- "$@" "$rel_file"
    done <<EOF
$fp_files
EOF
    sha256_batch "$@"
  )" || return 1
  printf 'platform=%s\n%s\n' "$platform" "$fp_hashes" | sha256_of
}

busy_owner_alive() {
  for bo_f in "$1"/pid.*; do
    [ -f "$bo_f" ] || continue
    bo_pid="${bo_f##*/pid.}"; bo_pid="${bo_pid%%.*}"
    case "$bo_pid" in ''|*[!0-9]*) ;; *) kill -0 "$bo_pid" 2>/dev/null && return 0 ;; esac
  done
  return 1
}

claim_shared_src() {
  cs_root="$1"; using_shared=0; snap_dir="$work_dir/src"
  [ ! -L "$cs_root" ] && { [ ! -e "$cs_root" ] || [ -d "$cs_root" ]; } || return 0
  mkdir -p -- "$cs_root" 2>/dev/null || return 0
  [ ! -L "$cs_root" ] && [ -d "$cs_root" ] || return 0
  cs_root="$(cd -P -- "$cs_root" && pwd -P)" || return 0
  cs_busy="$cs_root/busy"; cs_mark="$cs_busy/pid.$$.${work_dir##*/}"
  if mkdir -- "$cs_busy" 2>/dev/null; then
    if printf '' > "$cs_mark" 2>/dev/null; then busy_dir="$cs_busy"; busy_mark="$cs_mark"; snap_dir="$cs_root/src"; using_shared=1; return 0; fi
    rmdir -- "$cs_busy" 2>/dev/null || :; return 0
  fi
  if [ -d "$cs_busy" ] && [ ! -L "$cs_busy" ] && [ -n "$(find "$cs_busy" -prune -mmin +10 2>/dev/null || :)" ] && ! busy_owner_alive "$cs_busy"; then
    cs_stale="$cs_root/.stale.$$.$(date +%s 2>/dev/null || printf 0)"
    if mv -- "$cs_busy" "$cs_stale" 2>/dev/null; then
      rm -rf -- "$cs_stale" 2>/dev/null || :
      if mkdir -- "$cs_busy" 2>/dev/null; then
        if printf '' > "$cs_mark" 2>/dev/null; then busy_dir="$cs_busy"; busy_mark="$cs_mark"; snap_dir="$cs_root/src"; using_shared=1
        else rmdir -- "$cs_busy" 2>/dev/null || :; fi
      fi
    fi
  fi
}

copy_files_cp_p() {
  while IFS= read -r rel_file; do
    [ -n "$rel_file" ] || continue
    [ ! -e "$cp_dst/$rel_file" ] || [ -f "$cp_dst/$rel_file" ] || return 1
    rel_dir="$(dirname -- "$rel_file")"
    mkdir -p -- "$cp_dst/$rel_dir" 2>/dev/null || return 1
    cp -p -- "$cp_src/$rel_file" "$cp_dst/$rel_file" 2>/dev/null \
      || { rm -f -- "$cp_dst/$rel_file" 2>/dev/null && cp -p -- "$cp_src/$rel_file" "$cp_dst/$rel_file" 2>/dev/null; } \
      || return 1
  done <<EOF
$cp_files
EOF
}

# Overwrite in place with cp -p to keep file inodes: Blood recompiles unchanged files if rm -rf recreates inodes.
sync_native_sources() {
  cp_src="$1"; cp_dst="$2"
  cp_raw="$(native_list_files "$cp_src")" || return 1
  cp_files="$(printf '%s\n' "$cp_raw" | LC_ALL=C sort)" || return 1
  need_reset=0
  if [ -L "$cp_dst" ] || { [ -e "$cp_dst" ] && [ ! -d "$cp_dst" ]; }; then
    need_reset=1
  elif [ -d "$cp_dst" ] && [ -n "$(find "$cp_dst" \( -type l -o \( -type f -links +1 \) \) -print 2>/dev/null || :)" ]; then
    need_reset=1
  elif [ -d "$cp_dst" ]; then
    dst_files="$(cd -- "$cp_dst" && find . -type f -print | LC_ALL=C sort)" || need_reset=1
    if [ "$need_reset" -eq 0 ] && [ -n "$dst_files" ]; then
      has_extra="$(printf '%s\n\n%s\n' "$cp_files" "$dst_files" | LC_ALL=C awk '/^$/{s=1;next} !s{k[$0]=1;next} !($0 in k){print 1;exit}')" || need_reset=1
      [ -z "$has_extra" ] || need_reset=1
    fi
  fi
  [ "$need_reset" -eq 0 ] || rm -rf -- "$cp_dst" || return 1
  mkdir -p -- "$cp_dst" || return 1
  if ! copy_files_cp_p; then
    rm -rf -- "$cp_dst" && mkdir -p -- "$cp_dst" && copy_files_cp_p || return 1
  fi
}

snapshot_and_build() {
  sb_pre_hash="$1"; sb_ok=0; sb_try=0
  while [ "$sb_try" -lt 4 ]; do
    [ "$sb_try" -eq 0 ] || sb_pre_hash="$(native_fingerprint "$pack_root/native")" || fail "failed to hash native/ sources"
    sync_native_sources "$pack_root/native" "$snap_dir" || return 2
    snap_hash="$(native_fingerprint "$snap_dir")" || return 2
    is_sha256 "$snap_hash" || return 2
    if [ "$snap_hash" = "$sb_pre_hash" ]; then sb_ok=1; break; fi
    sb_try=$((sb_try + 1))
  done
  [ "$sb_ok" -eq 1 ] || fail "native/ sources kept changing during snapshot"
  dev_dir="$dev_root/$snap_hash"; dev_bin="$dev_dir/mono"
  [ -f "$dev_bin" ] && [ -x "$dev_bin" ] && [ -s "$dev_bin" ] && return 10
  (cd -- "$snap_dir" && exec "$blood_bin" build --release --opt 3 -o "$tmp_bin" mono_cli.main >&2) &
  child_pid=$!; if wait "$child_pid"; then build_rc=0; else build_rc=$?; fi; child_pid=""
  post_hash="$(native_fingerprint "$snap_dir" 2>/dev/null || :)"
  if [ "$post_hash" != "$snap_hash" ] || { [ "$using_shared" -eq 1 ] && [ ! -f "$busy_mark" ]; }; then
    rm -f -- "$tmp_bin" 2>/dev/null || :; return 3
  fi
  [ "$build_rc" -eq 0 ] || fail "local blood build failed (exit $build_rc)"
  [ -s "$tmp_bin" ] || fail "local blood build produced an empty binary"
  mkdir -p -- "$dev_dir" || fail "cannot create dev cache directory: $dev_dir"
  chmod 0755 "$tmp_bin" && mv -f -- "$tmp_bin" "$dev_bin" || fail "cannot install built binary into cache"
  return 0
}

resolve_mono_home() {
  if [ -n "${MONO_HOME:-}" ]; then
    mh="$MONO_HOME"
  else
    [ -n "${HOME:-}" ] || fail "HOME or MONO_HOME must be set"
    mh="$HOME/.mono"; mh_old="$HOME/.mono-agent-workflow"; mh_to_old=0
    case "$(readlink "$mh" 2>/dev/null || :)" in .mono-agent-workflow|"$mh_old") mh_to_old=1 ;; esac
    if [ "$mh_to_old" = "1" ] || [ ! -d "$mh/orchestrator" ] || [ -L "$mh/orchestrator" ]; then
      if [ -e "$mh_old" ] || [ -L "$mh_old" ]; then
        case "$(readlink "$mh_old" 2>/dev/null || :)" in .mono|"$mh") ;; *) mh="$mh_old" ;; esac
      fi
    fi
  fi
  if [ -L "$mh" ]; then
    if [ -d "$mh" ]; then mh="$(cd -P -- "$mh" && pwd -P)"
    elif [ ! -e "$mh" ]; then fail "Mono home symlink target not found: $mh"; fi
  fi
  printf '%s\n' "$mh"
}

extract_expected_sha256() {
  LC_ALL=C awk -v target="$2" '
    {
      sub(/\r$/, ""); if ($0 == "" || $0 ~ /^[ \t]*#/) next
      sp = index($0, " "); if (sp <= 1) next
      hash = substr($0, 1, sp - 1); rest = substr($0, sp + 1)
      c = substr(rest, 1, 1); if (c == " " || c == "*") rest = substr(rest, 2)
      if (rest == target) {
        count++
        if (length(hash) != 64 || hash ~ /[^0-9a-fA-F]/) bad = 1
        h = tolower(hash)
        if (count == 1) found = h; else if (found != h) conflict = 1
      }
    }
    END { if (bad) exit 2; if (conflict) exit 3; if (count == 0) exit 4; print found }
  ' "$1"
}

download_file() {
  dl_url="$1"; dl_dest="$2"; dl_strict="$3"
  if command -v curl >/dev/null 2>&1; then
    if [ "$dl_strict" = "1" ]; then
      run_interruptible curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 30 --proto '=https' --proto-redir '=https' -o "$dl_dest" -- "$dl_url"
    else
      run_interruptible curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 30 -o "$dl_dest" -- "$dl_url"
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget_help="$(wget --help 2>&1 || :)"
    set -- -q --timeout=30
    case "$wget_help" in *--tries*) set -- "$@" --tries=1 ;; esac
    if [ "$dl_strict" = "1" ]; then
      case "$wget_help" in *--https-only*) set -- "$@" --https-only ;; esac
    fi
    run_interruptible wget "$@" -O "$dl_dest" -- "$dl_url"
  else
    fail "neither curl nor wget found in PATH"
  fi
}

pack_root="$(resolve_pack_root "$0")"
platform="$(detect_platform)"

# 2. Local dev build cache when in repo with native/workspace.blood and blood compiler.
if [ "${MONO_RELEASE_ONLY:-0}" != "1" ] && [ -f "$pack_root/native/workspace.blood" ]; then
  if blood_bin="$(find_blood)"; then
    if [ -n "${XDG_CACHE_HOME:-}" ]; then dev_cache_base="$XDG_CACHE_HOME"
    elif [ -n "${HOME:-}" ]; then dev_cache_base="$HOME/.cache"
    else fail "HOME or XDG_CACHE_HOME must be set for local build cache"; fi
    dev_hash="$(native_fingerprint "$pack_root/native")" || fail "failed to hash native/ sources"
    is_sha256 "$dev_hash" || fail "invalid native/ fingerprint"
    dev_root="$dev_cache_base/mono/dev"
    dev_bin="$dev_root/$dev_hash/mono"
    [ -f "$dev_bin" ] && [ -x "$dev_bin" ] && [ -s "$dev_bin" ] && exec_target "$dev_bin" "$@"
    mkdir -p -- "$dev_root" || fail "cannot create dev cache directory: $dev_root"
    dev_root="$(cd -P -- "$dev_root" && pwd -P)"
    make_work_dir "$dev_root"
    tmp_bin="$work_dir/mono"
    claim_shared_src "$dev_cache_base/mono/dev-work"
    if snapshot_and_build "$dev_hash"; then sb_rc=0; else sb_rc=$?; fi
    if [ "$sb_rc" -eq 0 ] || [ "$sb_rc" -eq 10 ]; then exec_target "$dev_bin" "$@"; fi
    # Shared snapshot changed or failed mid-build: fall back once to this process's temp dir.
    if [ "$using_shared" -eq 1 ] && { [ "$sb_rc" -eq 2 ] || [ "$sb_rc" -eq 3 ]; }; then
      release_busy; using_shared=0; snap_dir="$work_dir/src"
      fresh_hash="$(native_fingerprint "$pack_root/native")" || fail "failed to hash native/ sources"
      if snapshot_and_build "$fresh_hash"; then sb_rc=0; else sb_rc=$?; fi
      if [ "$sb_rc" -eq 0 ] || [ "$sb_rc" -eq 10 ]; then exec_target "$dev_bin" "$@"; fi
    fi
    fail "local build snapshot could not be verified"
  fi
fi

# 3. Release cache (<mono_home>/bin/<version>/mono-<platform>).
version="$(read_version)" || fail "invalid or missing VERSION file: $pack_root/VERSION"
mono_home="$(resolve_mono_home)"
release_dir="$mono_home/bin/$version"; release_bin="$release_dir/mono-$platform"
[ -f "$release_bin" ] && [ -x "$release_bin" ] && [ -s "$release_bin" ] && exec_target "$release_bin" "$@"

# 4. Download release asset + SHA256SUMS.txt, verify SHA-256, atomically cache.
strict_https=1
if [ -n "${MONO_RELEASE_BASE_URL:-}" ]; then
  strict_https=0; base_url="$MONO_RELEASE_BASE_URL"
  while :; do case "$base_url" in */) base_url="${base_url%/}" ;; *) break ;; esac; done
  case "$base_url" in https://*|http://*|file://*) ;; *) fail "invalid MONO_RELEASE_BASE_URL scheme" ;; esac
  case "$base_url" in *[![:print:]]*) fail "invalid MONO_RELEASE_BASE_URL: control characters" ;; esac
else
  base_url="https://github.com/darkdepot/mono/releases/download"
fi

mkdir -p -- "$release_dir" || fail "cannot create release cache directory: $release_dir"
make_work_dir "$release_dir"

asset_name="mono-$version-$platform"
tmp_sums="$work_dir/SHA256SUMS.txt"
download_file "$base_url/v$version/SHA256SUMS.txt" "$tmp_sums" "$strict_https" || fail "failed to download SHA256SUMS.txt"
[ -s "$tmp_sums" ] || fail "downloaded SHA256SUMS.txt is empty"

if expected_sha="$(extract_expected_sha256 "$tmp_sums" "$asset_name")"; then sha_rc=0; else sha_rc=$?; fi
case "$sha_rc" in
  0) ;;
  2) fail "malformed SHA-256 entry for $asset_name in SHA256SUMS.txt" ;;
  3) fail "conflicting SHA-256 entries for $asset_name in SHA256SUMS.txt" ;;
  *) fail "SHA-256 entry for $asset_name not found in SHA256SUMS.txt" ;;
esac
is_sha256 "$expected_sha" || fail "malformed SHA-256 entry for $asset_name in SHA256SUMS.txt"

tmp_bin="$work_dir/$asset_name"
download_file "$base_url/v$version/$asset_name" "$tmp_bin" "$strict_https" || fail "failed to download $asset_name"
[ -s "$tmp_bin" ] || fail "downloaded binary is empty: $asset_name"

actual_sha="$(sha256_of "$tmp_bin")" || fail "failed to compute SHA-256 for $asset_name"
[ "$actual_sha" = "$expected_sha" ] || fail "SHA-256 mismatch for $asset_name: expected $expected_sha, got $actual_sha"

chmod 0755 "$tmp_bin" && mv -f -- "$tmp_bin" "$release_bin" || fail "cannot install downloaded binary into cache"
exec_target "$release_bin" "$@"
