import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

export const DARWIN_PERL = "/usr/bin/perl";
export const MISSING_GIT_MESSAGE = "нужен рабочий git в PATH (Xcode не требуется; установите git, например через Homebrew)";

export class MissingGitError extends Error {
  constructor(message = MISSING_GIT_MESSAGE) {
    super(message);
    this.name = "MissingGitError";
    this.code = "MONO_MISSING_GIT";
  }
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
      const raw = execFileSync(DARWIN_PERL, ["-e", DARWIN_PROC_PROBE, "commands"], {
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
  const raw = execFileSync(DARWIN_PERL, ["-e", DARWIN_PROC_PROBE, "argv"], {
    input: `${pids.join("\n")}\n`,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return parseDarwinArgvOutput(raw);
}

export function probeDarwinProcessAttemptReference(pid, references) {
  const input = Buffer.from([String(pid), ...references, ""].join("\0"), "utf8");
  return execFileSync(DARWIN_PERL, ["-e", DARWIN_PROC_PROBE, "references"], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function probeDarwinProcessTempRoot(pid, envRoots) {
  const input = Buffer.from([String(pid), ...envRoots, ""].join("\0"), "utf8");
  return execFileSync(DARWIN_PERL, ["-e", DARWIN_PROC_PROBE, "envRoots"], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function tryDarwinDescriptorLock(fd, { exclusive = false, label = "file lock" } = {}) {
  const lock = spawnSync(DARWIN_PERL, ["-e", DARWIN_FLOCK_SCRIPT, exclusive ? "LOCK_EX" : "LOCK_SH"], {
    stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8", timeout: 5000,
  });
  if (lock.status === 75) return false;
  if (lock.status !== 0) {
    throw new Error(`${label} requires ${DARWIN_PERL} with Fcntl: ${lock.error?.message ?? (lock.stderr.trim() || lock.signal)}`);
  }
  return true;
}

export function atomicSwapFilesDarwin(fileA, fileB) {
  const res = spawnSync(DARWIN_PERL, ["-e", DARWIN_SWAP_SCRIPT, fileA, fileB], {
    encoding: "utf8", timeout: 5000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`ошибка атомарного обмена файлов (RENAME_SWAP): ${res.error?.message || res.stderr?.trim() || "code " + res.status}`);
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

function defaultRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

let cachedDefaultDeveloperDir;

// Safely inspect whether macOS Apple developer tools back /usr/bin/git without
// invoking /usr/bin/git or /usr/bin/xcrun (which would open Apple's install GUI).
// `/usr/bin/xcode-select -p` only prints the configured developer path and never prompts.
export function resolveDarwinDeveloperGit(env = process.env, {
  platform = process.platform,
  runXcodeSelect,
  isExecutable,
} = {}) {
  if (platform !== "darwin") return null;
  const isExec = isExecutable ?? defaultIsExecutableFile;
  const findInDevDir = (devDir) => {
    const trimmed = typeof devDir === "string" ? devDir.trim() : "";
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    for (const rel of ["usr/bin/git", "Toolchains/XcodeDefault.xctoolchain/usr/bin/git"]) {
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

// Resolve a working git binary from PATH without triggering Apple's CLT install dialog.
// On macOS, /usr/bin/git is an xcrun shim: verify backing tools via xcode-select -p before
// accepting it, and otherwise continue scanning PATH (e.g. Homebrew git after /usr/bin).
export function resolveWorkingGit(env = process.env, {
  platform = process.platform,
  runXcodeSelect,
  isExecutable,
  realpath,
} = {}) {
  const dirs = String(env?.PATH ?? "").split(path.delimiter).filter(Boolean);
  const isExec = isExecutable ?? defaultIsExecutableFile;
  const resolveReal = realpath ?? defaultRealpath;
  for (const dir of dirs) {
    const candidate = path.join(dir, "git");
    if (!isExec(candidate)) continue;
    if (platform === "darwin") {
      const resolved = resolveReal(candidate) ?? candidate;
      if (candidate === "/usr/bin/git" || resolved === "/usr/bin/git") {
        const devGit = resolveDarwinDeveloperGit(env, { platform, runXcodeSelect, isExecutable });
        if (devGit) return devGit;
        continue;
      }
    }
    return candidate;
  }
  return null;
}

export function requireWorkingGit(env = process.env, options) {
  const gitBin = resolveWorkingGit(env, options);
  if (!gitBin) throw new MissingGitError();
  return gitBin;
}
