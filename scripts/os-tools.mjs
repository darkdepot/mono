import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

export const DARWIN_PERL = "/usr/bin/perl";
export const MISSING_GIT_MESSAGE = "нужен рабочий git в PATH (полный Xcode не требуется)";

const DARWIN_PERL_ENV = Object.freeze({ LC_ALL: "C" });

export class MissingGitError extends Error {
  constructor(message = MISSING_GIT_MESSAGE) {
    super(message);
    this.name = "MissingGitError";
    this.code = "MONO_MISSING_GIT";
  }
}

// Single entrypoint for all macOS /usr/bin/perl invocations with an isolated environment
// so user variables like PERL5OPT, PERL5LIB, or PERL_UNICODE can never alter behavior.
function runDarwinPerl(args, { spawn = false, ...options } = {}) {
  const opts = { ...options, env: DARWIN_PERL_ENV };
  return spawn ? spawnSync(DARWIN_PERL, args, opts) : execFileSync(DARWIN_PERL, args, opts);
}

// Darwin XNU LP64 constants (identical on arm64 and x86_64 per macOS SDK sys/syscall.h,
// sys/sysctl.h, sys/fcntl.h, sys/stdio.h):
//   SYS_sysctl = 202, CTL_KERN = 1, KERN_ARGMAX = 8, KERN_PROCARGS2 = 49
//   SYS_renameatx_np = 488, AT_FDCWD = -2, RENAME_SWAP = 0x2
//   sizeof(int) = 4 ("i"), int32_t = 4 ("l"), sizeof(size_t) = 8 ("Q"), ptr align = 8.

// Single shared KERN_PROCARGS2 probe (zero Perl module loads, ~3-5 ms/call).
// Never falls back to ps command=/comm=/ucomm=; preserves pointer alignment and empty argv entries.
export const DARWIN_PROC_PROBE = String.raw`
use strict;
binmode(STDIN);
binmode(STDOUT);

my $SYS_SYSCTL = 202;
my $CTL_KERN = 1;
my $KERN_ARGMAX = 8;
my $KERN_PROCARGS2 = 49;
my $WORD_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";

sub read_argmax {
  my $mib = pack("i2", $CTL_KERN, $KERN_ARGMAX);
  my $val = pack("i", 0);
  my $len = pack("Q", 4);
  return undef if syscall($SYS_SYSCTL, $mib, 2, $val, $len, 0, 0) != 0;
  my $max = unpack("i", $val);
  return $max > 4 ? $max : undef;
}

sub decode_procargs2 {
  my ($raw) = @_;
  my $raw_len = length($raw);
  return undef if $raw_len < 4;
  my $argc = unpack("l", substr($raw, 0, 4));
  return undef if $argc < 0 || $argc > $raw_len;
  my $end = index($raw, "\0", 4);
  return undef if $end < 0;
  my $exec = substr($raw, 4, $end - 4);
  # Darwin's path area is pointer-aligned (8 bytes on 64-bit arm64/x86_64).
  # Skipping all NULs would consume empty argv entries and expose environment.
  my $pos = 4 + int(($end + 1 - 4 + 7) / 8) * 8;
  return undef if $pos > $raw_len;
  if ($pos > $end + 1) {
    my $pad = substr($raw, $end + 1, $pos - ($end + 1));
    return undef if $pad ne ("\0" x length($pad));
  }
  my @argv;
  for (my $i = 0; $i < $argc; $i++) {
    my $aend = index($raw, "\0", $pos);
    return undef if $aend < 0;
    push @argv, substr($raw, $pos, $aend - $pos);
    $pos = $aend + 1;
  }
  my @env = grep { length($_) > 0 } split(/\0/, substr($raw, $pos));
  return ($exec, \@argv, \@env);
}

sub read_pid {
  my ($pid, $buf_ref, $bufsize) = @_;
  return undef if !defined($pid) || $pid !~ /^\d+$/ || $pid <= 0;
  my $mib = pack("i3", $CTL_KERN, $KERN_PROCARGS2, int($pid));
  my $len = pack("Q", $bufsize);
  return undef if syscall($SYS_SYSCTL, $mib, 3, $$buf_ref, $len, 0, 0) != 0;
  my $actual = unpack("Q", $len);
  return undef if $actual < 4 || $actual > $bufsize;
  return decode_procargs2(substr($$buf_ref, 0, $actual));
}

sub normpath {
  my ($p) = @_;
  my @out;
  for my $seg (split m{/}, $p) {
    next if $seg eq "" || $seg eq ".";
    if ($seg eq "..") { pop @out if @out; }
    else { push @out, $seg; }
  }
  return @out ? "/" . join("/", @out) : "";
}

my $mode = $ARGV[0] // "";
local $/ = undef;
my $stdin = <STDIN>;
$stdin = "" unless defined $stdin;

my $argmax = read_argmax();
if (!defined $argmax) {
  if ($mode eq "references" || $mode eq "envRoots") {
    print "unavailable\n";
    exit 0;
  }
  exit 1;
}

my $bufsize = $argmax > 1048576 ? 1048576 : $argmax;
my $buf = "\0" x $bufsize;

if ($mode eq "commands") {
  for my $line (split /\n/, $stdin) {
    next if $line eq "";
    my ($exec) = read_pid($line, \$buf, $bufsize);
    print "$line\0$exec\0" if defined $exec;
  }
  print "OK\0";
} elsif ($mode eq "argv") {
  for my $line (split /\n/, $stdin) {
    next if $line eq "";
    my ($exec, $argv) = read_pid($line, \$buf, $bufsize);
    next unless defined $argv;
    print "$line\0" . scalar(@$argv) . "\0";
    for my $arg (@$argv) {
      print "$arg\0";
    }
  }
  print "OK\0";
} elsif ($mode eq "references") {
  my ($pid, @refs) = split(/\0/, $stdin, -1);
  pop @refs if @refs && $refs[-1] eq "";
  my ($exec, $argv) = read_pid($pid, \$buf, $bufsize);
  if (!defined $argv) {
    print "unavailable\n";
    exit 0;
  }
  my $matched = 0;
  for my $arg (@$argv) {
    for my $ref (@refs) {
      next unless length($ref);
      my $start = 0;
      while ((my $idx = index($arg, $ref, $start)) >= 0) {
        my $end = $idx + length($ref);
        if ($end == length($arg)) {
          $matched = 1;
          last;
        }
        my $ch = substr($arg, $end, 1);
        if ($ch eq "/" || index($WORD_CHARS, $ch) < 0) {
          $matched = 1;
          last;
        }
        $start = $end;
      }
      last if $matched;
    }
    last if $matched;
  }
  print($matched ? "matched\n" : "absent\n");
} elsif ($mode eq "envRoots") {
  my ($pid, @raw_roots) = split(/\0/, $stdin, -1);
  pop @raw_roots if @raw_roots && $raw_roots[-1] eq "";
  my @roots = grep { length($_) > 0 } map { normpath($_) } @raw_roots;
  my ($exec, $argv, $env) = read_pid($pid, \$buf, $bufsize);
  if (!defined $env) {
    print "unavailable\n";
    exit 0;
  }
  my @keys = ("TMPDIR=", "TMP=", "TEMP=", "CLAUDE_CODE_TMPDIR=");
  my $matched = 0;
  for my $entry (@$env) {
    for my $key (@keys) {
      next unless index($entry, $key) == 0;
      my $raw = substr($entry, length($key));
      next unless substr($raw, 0, 1) eq "/";
      my $value = normpath($raw);
      for my $root (@roots) {
        if ($value eq $root || index($value, "$root/") == 0) {
          $matched = 1;
          last;
        }
      }
      last if $matched;
    }
    last if $matched;
  }
  print($matched ? "matched\n" : "absent\n");
} else {
  exit 2;
}
`;

export const DARWIN_FLOCK_SCRIPT = String.raw`
use strict;
use Fcntl qw(:flock);
use Errno;
open(my $fh, "<&=", 3) or die "fd 3: $!\n";
my $op = ($ARGV[0] eq "LOCK_EX" ? LOCK_EX : LOCK_SH) | LOCK_NB;
if (!flock($fh, $op)) {
  exit(75) if $!{EWOULDBLOCK} || $!{EAGAIN};
  die "flock: $!\n";
}
print "OK\n";
`;

export const DARWIN_SWAP_SCRIPT = String.raw`
use strict;
my ($a, $b) = @ARGV;
my $pa = pack("Z*", $a);
my $pb = pack("Z*", $b);
my $rc = syscall(488, -2, $pa, -2, $pb, 2);
if ($rc != 0) {
  my $err = ($! + 0) || 1;
  warn "renameatx_np: $!\n";
  exit($err);
}
print "OK\n";
`;

function nextNulToken(buf, offset) {
  const end = buf.indexOf(0, offset);
  if (end < 0) return null;
  return { slice: buf.subarray(offset, end), next: end + 1 };
}

export function parseDarwinCommandsOutput(raw, pids) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
  const allowed = new Set(pids);
  const map = new Map();
  let offset = 0;
  let sawOk = false;
  while (offset < buf.length) {
    const first = nextNulToken(buf, offset);
    if (!first) throw new Error("truncated process commands");
    const head = first.slice.toString("utf8");
    offset = first.next;
    if (head === "OK") {
      if (offset !== buf.length) throw new Error("trailing process commands");
      sawOk = true;
      break;
    }
    if (!/^\d+$/.test(head)) throw new Error("invalid process command pid");
    const pid = Number(head);
    if (!allowed.has(pid)) throw new Error("unexpected process command pid");
    const second = nextNulToken(buf, offset);
    if (!second) throw new Error("truncated process command path");
    offset = second.next;
    map.set(pid, second.slice.toString("utf8"));
  }
  if (!sawOk) throw new Error("incomplete process commands");
  if (allowed.has(process.pid) && map.size === 0) throw new Error("invalid process commands");
  return map;
}

export function parseDarwinArgvOutput(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
  const result = new Map();
  let offset = 0;
  let sawOk = false;
  while (offset < buf.length) {
    const pidTok = nextNulToken(buf, offset);
    if (!pidTok) throw new Error("truncated process argv");
    const head = pidTok.slice.toString("utf8");
    offset = pidTok.next;
    if (head === "OK") {
      if (offset !== buf.length) throw new Error("trailing process argv");
      sawOk = true;
      break;
    }
    if (!/^\d+$/.test(head)) throw new Error("invalid process argv pid");
    const pid = Number(head);
    const countTok = nextNulToken(buf, offset);
    if (!countTok) throw new Error("truncated process argv count");
    const countStr = countTok.slice.toString("utf8");
    if (!/^\d+$/.test(countStr)) throw new Error("invalid process argv count");
    const argc = Number(countStr);
    offset = countTok.next;
    const argv = [];
    for (let i = 0; i < argc; i++) {
      const argTok = nextNulToken(buf, offset);
      if (!argTok) throw new Error("truncated process argv entry");
      argv.push(argTok.slice.toString("utf8"));
      offset = argTok.next;
    }
    result.set(pid, argv);
  }
  if (!sawOk) throw new Error("incomplete process argv");
  return result;
}

export function readDarwinProcessCommands(pids) {
  const input = pids.length ? `${pids.join("\n")}\n` : "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = runDarwinPerl(["-e", DARWIN_PROC_PROBE, "commands"], {
        input, maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
      });
      return parseDarwinCommandsOutput(raw, pids);
    } catch {}
  }
  // Never fall back to Darwin ps command=/comm=/ucomm=: command=/comm= drop the
  // kernel executable path on custom argv[0] and leak envp on empty argv[0],
  // while ucomm= follows symlinks and drops paths. Fail closed instead.
  return new Map();
}

export function readDarwinProcessArgv(pids) {
  if (!pids.length) return new Map();
  const raw = runDarwinPerl(["-e", DARWIN_PROC_PROBE, "argv"], {
    input: `${pids.join("\n")}\n`,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return parseDarwinArgvOutput(raw);
}

export function probeDarwinProcessAttemptReference(pid, references) {
  const input = Buffer.from([String(pid), ...references, ""].join("\0"), "utf8");
  return runDarwinPerl(["-e", DARWIN_PROC_PROBE, "references"], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function probeDarwinProcessTempRoot(pid, envRoots) {
  const input = Buffer.from([String(pid), ...envRoots, ""].join("\0"), "utf8");
  return runDarwinPerl(["-e", DARWIN_PROC_PROBE, "envRoots"], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function tryDarwinDescriptorLock(fd, { exclusive = false, label = "file lock" } = {}) {
  const lock = runDarwinPerl(["-e", DARWIN_FLOCK_SCRIPT, exclusive ? "LOCK_EX" : "LOCK_SH"], {
    spawn: true,
    stdio: ["ignore", "pipe", "pipe", fd],
    encoding: "utf8",
    timeout: 5000,
  });
  if (lock.status === 75) return false;
  if (lock.error || lock.status !== 0 || lock.stdout !== "OK\n") {
    const detail = lock.error?.message ?? (lock.stderr?.trim() || (lock.status === 0 ? "missing completion confirmation" : lock.signal || `code ${lock.status}`));
    throw new Error(`${label} requires ${DARWIN_PERL} with Fcntl: ${detail}`);
  }
  return true;
}

export function atomicSwapFilesDarwin(fileA, fileB) {
  const res = runDarwinPerl(["-e", DARWIN_SWAP_SCRIPT, fileA, fileB], {
    spawn: true,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.error || res.status !== 0 || res.stdout !== "OK\n") {
    const detail = res.error?.message || res.stderr?.trim() || (res.status === 0 ? "missing completion confirmation" : `code ${res.status}`);
    throw new Error(`ошибка атомарного обмена файлов (RENAME_SWAP): ${detail}`);
  }
}

function defaultIsExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function defaultIsAppleGitShim(candidate) {
  const shimStat = safeStat("/usr/bin/git");
  if (!shimStat) return candidate === "/usr/bin/git";
  const candStat = safeStat(candidate);
  if (!candStat) return candidate === "/usr/bin/git";
  return candStat.dev === shimStat.dev && candStat.ino === shimStat.ino;
}

let cachedDefaultDeveloperDir;

// Safely inspect whether macOS Apple developer tools back /usr/bin/<tool> without
// invoking /usr/bin/<tool> or /usr/bin/xcrun (which would open Apple's install GUI).
// `/usr/bin/xcode-select -p` only prints the configured developer path and never prompts.
export function resolveDarwinDeveloperTool(tool, env = process.env, {
  platform = process.platform,
  runXcodeSelect,
  isExecutable,
} = {}) {
  if (platform !== "darwin") return null;
  const isExec = isExecutable ?? defaultIsExecutableFile;
  const findInDevDir = (devDir) => {
    const trimmed = typeof devDir === "string" ? devDir.trim() : "";
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    for (const rel of [
      `usr/bin/${tool}`,
      `Contents/Developer/usr/bin/${tool}`,
      `Toolchains/XcodeDefault.xctoolchain/usr/bin/${tool}`,
      `Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/${tool}`,
    ]) {
      const candidate = path.join(trimmed, rel);
      if (isExec(candidate)) return candidate;
    }
    return null;
  };
  const explicit = typeof env?.DEVELOPER_DIR === "string" ? env.DEVELOPER_DIR.trim() : "";
  if (explicit) return findInDevDir(explicit);

  const canUseCache = !runXcodeSelect && !isExecutable;
  if (canUseCache && cachedDefaultDeveloperDir !== undefined) {
    return cachedDefaultDeveloperDir ? findInDevDir(cachedDefaultDeveloperDir) : null;
  }
  let devDir = "";
  try {
    devDir = (runXcodeSelect
      ? runXcodeSelect(env)
      : execFileSync("/usr/bin/xcode-select", ["-p"], {
        env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
      })).trim();
  } catch {
    devDir = "";
  }
  if (canUseCache) cachedDefaultDeveloperDir = devDir || null;
  return findInDevDir(devDir);
}

export function resolveDarwinDeveloperGit(env = process.env, options) {
  return resolveDarwinDeveloperTool("git", env, options);
}

function inspectWorkingGitPath(env = process.env, {
  platform = process.platform,
  cwd = process.cwd(),
  runXcodeSelect,
  isExecutable,
  isAppleShim,
} = {}) {
  if (platform !== "darwin") {
    return { gitBin: "git", bypassedShim: false, firstShimIndex: -1, dirs: [] };
  }
  const hasPath = env != null && Object.prototype.hasOwnProperty.call(env, "PATH") && env.PATH !== undefined;
  const pathValue = hasPath ? String(env.PATH) : "/usr/bin:/bin";
  if (!pathValue) {
    return { gitBin: null, bypassedShim: false, firstShimIndex: -1, dirs: [] };
  }
  const dirs = pathValue.split(path.delimiter);
  const isExec = isExecutable ?? defaultIsExecutableFile;
  const checkShim = isAppleShim ?? defaultIsAppleGitShim;
  let firstShimIndex = -1;
  for (let i = 0; i < dirs.length; i += 1) {
    const rawDir = dirs[i];
    const dir = rawDir ? path.resolve(cwd, rawDir) : path.resolve(cwd);
    const candidate = path.join(dir, "git");
    if (!isExec(candidate)) continue;
    if (checkShim(candidate)) {
      if (resolveDarwinDeveloperGit(env, { platform, runXcodeSelect, isExecutable })) {
        return {
          gitBin: firstShimIndex >= 0 ? candidate : "git",
          bypassedShim: firstShimIndex >= 0,
          firstShimIndex,
          dirs,
        };
      }
      if (firstShimIndex < 0) firstShimIndex = i;
      continue;
    }
    return {
      gitBin: firstShimIndex >= 0 ? candidate : "git",
      bypassedShim: firstShimIndex >= 0,
      firstShimIndex,
      dirs,
    };
  }
  return { gitBin: null, bypassedShim: firstShimIndex >= 0, firstShimIndex, dirs };
}

// Narrowed to one job: bypass an unbacked macOS /usr/bin/git shim without opening Apple's
// install dialog. Non-macOS returns "git" unchanged; macOS returns "git" whenever the first
// git on PATH is working (keeping relative-PATH/cwd semantics), returns an absolute path
// only when skipping an unbacked /usr/bin/git shim, and returns null when no working git exists.
export function resolveWorkingGit(env = process.env, options = {}) {
  return inspectWorkingGitPath(env, options).gitBin;
}

// When macOS has an unbacked /usr/bin/git shim ahead of a working git in PATH, return a copy
// of env with that working git's directory inserted immediately before the first bypassed shim
// directory so child programs (claude, codex, gh, agy) never hit the Apple stub while preserving
// the order of earlier entries. Returns env unchanged in all other cases.
export function withWorkingGitPath(env = process.env, options = {}) {
  const { gitBin, bypassedShim, firstShimIndex, dirs } = inspectWorkingGitPath(env, options);
  if (!bypassedShim || !gitBin || firstShimIndex < 0) return env;
  const gitDir = path.dirname(gitBin);
  const nextDirs = [...dirs];
  nextDirs.splice(firstShimIndex, 0, gitDir);
  return { ...(env ?? {}), PATH: nextDirs.join(path.delimiter) };
}

export function requireWorkingGit(env = process.env, options) {
  const gitBin = resolveWorkingGit(env, options);
  if (!gitBin) throw new MissingGitError();
  return gitBin;
}

// POSIX sh helper for remote macOS hosts (scripts/pack-machines.mjs) to select a working git
// without executing an unbacked /usr/bin/git shim.
export const FIND_WORKING_GIT_SHELL = `
find_working_git() {
  if [ "$(uname -s 2>/dev/null || :)" != "Darwin" ]; then
    command -v git 2>/dev/null && return 0
    return 1
  fi
  dev_dir="\${DEVELOPER_DIR:-}"
  if [ -z "$dev_dir" ] && [ -x /usr/bin/xcode-select ]; then
    dev_dir="$(/usr/bin/xcode-select -p 2>/dev/null || :)"
  fi
  dev_has_git=0
  if [ -n "$dev_dir" ]; then
    for rel in usr/bin/git Contents/Developer/usr/bin/git Toolchains/XcodeDefault.xctoolchain/usr/bin/git Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/git; do
      if [ -f "$dev_dir/$rel" ] && [ -x "$dev_dir/$rel" ]; then dev_has_git=1; break; fi
    done
  fi
  search_path="\${PATH-/usr/bin:/bin}"
  [ -n "$search_path" ] || return 1
  IFS=:
  set -f
  for d in $search_path; do
    [ -n "$d" ] || d=.
    cand="$d/git"
    if [ -f "$cand" ] && [ -x "$cand" ]; then
      if [ "$cand" -ef /usr/bin/git ]; then
        if [ "$dev_has_git" = "1" ]; then printf '%s\\n' "$cand"; return 0; fi
        continue
      fi
      printf '%s\\n' "$cand"
      return 0
    fi
  done
  return 1
}
`;
