import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { atomicJson, canonical, currentBootUuid, processStart, readJson, samePhysicalPath, tryDescriptorLock, validateEvidenceGrants } from "./runtime.mjs";
import { decisionRoots, mountName, mountParent, protectedLocation, verificationMount, verificationTemp } from "./decision-storage.mjs";
import { monoHome } from "./mono-home.mjs";

// /usr/bin/git's Xcode wrapper uses this cache even when a test changes HOME and TMPDIR.
const XCRUN_CACHE = '^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[^/]+)?$';

// Old attempts can still be using these directories when a newer collector runs.
// Match nested TMPDIRs as well. This is a deny rule, never a wildcard grant.
const LEGACY_TEMP = "^/private/var/folders/[^/]+/[^/]+/T/(.*/)?(" +
  "mono-review-|mono-owner-|mono-second-voice-|owner-comments|source-comments|approval-comment|mono-qa-|mono-record-gates-|mono-shown-idea-|" +
  "mono-claude-mcp-|mono-codex-mcp-|mono-deploy-|mono-pr-|ship-pr-body-)";

// Terminal recorders and tmux open their own pseudo-terminals. The kernel gives this
// extension only for a terminal the sandboxed process opened, so all others stay closed.
const OWN_TERMINALS = '(allow file-write* (literal "/dev/ptmx") (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))';

export const MIN_VOLUME_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export function darwinUserTemp(protectedRoots = []) {
  const name = 'DARWIN_USER_TEMP_DIR';
  const raw = execFileSync('/usr/bin/getconf', [name], { encoding: 'utf8', timeout: 5000 }).trimEnd();
  if (!path.isAbsolute(raw)) throw new Error(`getconf returned an invalid ${name}`);
  const real = fs.realpathSync(raw);
  const stat = fs.statSync(real);
  if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(real) || !stat.isDirectory() || stat.uid !== process.getuid())
    throw new Error(`unexpected ${name} path or owner: ${real}`);
  return validateEvidenceGrants(real, protectedRoots, name);
}

// Keep the private mount short even for a long account name. The root-owned
// sticky parent prevents other users from replacing the 0700 mount point.
const privateMount = mount => [mountParent, fs.realpathSync(os.userInfo().homedir)].includes(path.dirname(mount)) &&
  mountName.test(path.basename(mount));
export function createVerificationMount(grants) {
  const blocked = ['/private/tmp', ...grants];
  const prefix = protectedLocation(path.join(mountParent, '.mv'), 'private host verification volume', blocked);
  const parent = fs.lstatSync(mountParent);
  if (!parent.isDirectory() || parent.uid !== 0 || !(parent.mode & 0o1000))
    throw new Error('unsafe verification mount parent');
  const mount = fs.mkdtempSync(prefix);
  try { return protectedLocation(mount, 'private host verification volume', blocked); }
  catch (error) { fs.rmdirSync(mount); throw error; }
}

function reserveShortTempChild(parent) {
  // Reserve a short child atomically, never reuse another probe's files.
  for (let i = 0; i < 36 ** 2; i++) {
    const dir = path.join(parent, i.toString(36));
    try { fs.mkdirSync(dir, { mode: 0o700 }); return dir; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('no short verification temporary directory available');
}

export const VERIFICATION_OWNER_FILE = ".mono-owner.json";

export function markVerificationTempOwner(dir) {
  if (verificationTemp(dir) !== dir) return;
  try {
    fs.writeFileSync(path.join(dir, VERIFICATION_OWNER_FILE), JSON.stringify({
      pid: process.pid,
      procStart: processStart(process.pid),
      bootUuid: currentBootUuid(),
    }), { flag: "wx", mode: 0o600 });
  } catch {}
}

export function createHostVerificationTemp() {
  const inherited = fs.realpathSync(os.tmpdir());
  const systemTemp = fs.realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");

  // Claude's internal temp path has a 44-byte limit, and fixture slugs under
  // long host checkouts can exceed NAME_MAX. Nested runs allocate short
  // subtrees inside the outer verification's writable temp.
  if (process.platform === 'darwin') {
    const mount = verificationMount(inherited);
    const mountTemp = mount && path.join(mount, 't');
    if (mountTemp && (inherited === mountTemp || inherited.startsWith(mountTemp + '/')))
      return reserveShortTempChild(mountTemp);
    const sharedTemp = verificationTemp(inherited);
    if (sharedTemp && (inherited === sharedTemp || inherited.startsWith(sharedTemp + '/')))
      return reserveShortTempChild(sharedTemp);
  }
  const privatePath = path.relative(systemTemp, inherited).match(/^(v[A-Za-z0-9]{6}(?:\/v[A-Za-z0-9]{6})*)(?:\/|$)/)?.[1];
  if (privatePath) return fs.realpathSync(fs.mkdtempSync(path.join(systemTemp, privatePath, "v")));
  if (process.platform === 'darwin') {
    // Keep default-mode macOS host verification temp short and outside both
    // DARWIN_USER_TEMP_DIR and Codex-writable /private/tmp, without APFS mounts.
    try {
      const parent = fs.lstatSync(mountParent);
      if (parent.isDirectory() && parent.uid === 0 && (parent.mode & 0o1000) && fs.realpathSync(mountParent) === mountParent)
        return fs.realpathSync(fs.mkdtempSync(path.join(mountParent, '.mt')));
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EROFS'].includes(error?.code)) throw error;
    }
  }
  return fs.realpathSync(fs.mkdtempSync(path.join(systemTemp, "v")));
}

// Seatbelt checks the source of file-link. A destination can also arrive
// via rename(2). Keep both private directories on one throwaway filesystem:
// link and rename across the user-temp boundary then fail with EXDEV.
// The image and recovery record live beside the checkout, never in shared T.
function disk(...args) {
  // Inside the disk queue hdiutil inherits the lock descriptor, so the lock
  // stays held while hdiutil runs even if this process is killed first.
  const stdio = ['ignore', 'pipe', 'pipe', ...(queueFd === null ? [] : [queueFd])];
  try { return execFileSync('/usr/bin/hdiutil', args, { encoding: 'utf8', stdio }); }
  catch (error) {
    // Node already appends stderr to the message. Keep the exit status too.
    error.message += `\nhdiutil ${args[0]}: exit ${error.status ?? 'none'}, signal ${error.signal ?? 'none'}`;
    throw error;
  }
}

function assertVerificationDiskSpace(directory, minFreeBytes = MIN_VOLUME_FREE_BYTES) {
  const stats = fs.statfsSync(directory);
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(available) || available < minFreeBytes) {
    const haveMiB = Number.isFinite(available) ? Math.floor(available / (1024 * 1024)) : 0;
    const needMiB = Math.ceil(minFreeBytes / (1024 * 1024));
    throw new Error(`insufficient disk space for host verification volume: ${haveMiB} MiB available, need at least ${needMiB} MiB`);
  }
}

// Concurrent hdiutil create, attach and detach on one Mac leave images busy and
// stuck. Mono processes of this user take these disk steps one at a time; the
// verification itself runs outside the queue. The queue is an exclusive flock
// on one permanent folder in the account's own Mono home, the same for every
// state root and closed to the verification sandbox. It is never renamed or
// removed: the lock ends when the last descriptor closes, also on exit.
const QUEUE_WAIT_MS = 15 * 60 * 1000;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let queueFd = null;
function inDiskQueue(action) {
  const queue = path.join(monoHome(fs.realpathSync(os.userInfo().homedir)), 'verification-disk-queue');
  fs.mkdirSync(queue, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(queue, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    for (const started = Date.now(); !tryDescriptorLock(fd, { exclusive: true, label: 'verification disk queue' });) {
      if (Date.now() - started > QUEUE_WAIT_MS) throw new Error('verification disk queue is still held after 15 minutes: ' + queue);
      pause(50);
    }
    queueFd = fd;
    return action();
  } finally { queueFd = null; fs.closeSync(fd); }
}

export function mountVerificationVolume(checkout, mount, { minFreeBytes = MIN_VOLUME_FREE_BYTES } = {}) {
  const image = checkout + '.sparseimage';
  const record = checkout + '.mount';
  if (!privateMount(mount) || fs.realpathSync(mount) !== mount)
    throw new Error('expected a fresh short private mount directory');
  if (fs.lstatSync(image, { throwIfNoEntry: false }))
    throw new Error('verification image already exists');
  fs.writeFileSync(record, mount, { flag: 'wx', mode: 0o600 });
  const create = () => disk('create', '-type', 'SPARSE', '-fs', 'APFS', '-size', '128g', '-volname', path.basename(mount), image);
  let queued = false;
  try {
    assertVerificationDiskSpace(path.dirname(image), minFreeBytes);
    inDiskQueue(() => {
      queued = true;
      try { create(); }
      catch (error) {
        // A busy create can leave this image attached. Free it by its path and
        // try once more; a still attached image keeps the recovery data.
        if (!/Resource busy/.test(error.message)) throw error;
        detachImage(image, mount, error);
        fs.rmSync(image, { force: true });
        // Keep both causes when the second create fails too.
        try { create(); } catch (again) { again.message = error.message + '\n' + again.message; throw again; }
      }
      disk('attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, image);
    });
    if (fs.statSync(mount).dev === fs.statSync(path.dirname(mount)).dev ||
        fs.statSync(mount).dev === fs.statSync(darwinUserTemp()).dev)
      throw new Error('verification volume is not isolated');
    if (fs.statSync(mount).uid === process.getuid()) fs.chmodSync(mount, 0o700);
    const work = path.join(mount, 'checkout');
    fs.mkdirSync(work, { mode: 0o700 });
    const tempRoot = path.join(mount, 't');
    fs.mkdirSync(tempRoot, { mode: 0o700 });
    // macOS keeps .TemporaryItems at the volume root, which the sandbox cannot
    // write, and SwiftPM then fails with an I/O error. Point it into t before
    // the sandbox starts; the root itself stays closed.
    fs.mkdirSync(path.join(tempRoot, '.ti'), { mode: 0o700 });
    fs.symlinkSync('t/.ti', path.join(mount, '.TemporaryItems'));
    return { checkout: work, tempRoot };
  } catch (error) {
    // Keep the first cause visible when cleanup fails too. Without the queue
    // no disk step ran and there is no image: do not wait for the queue again.
    // If detachImage already exhausted its retries for this image, keep the
    // image and recovery record without running a second 60s detach loop.
    if (error?.detachFailed) {
      error.volumeCleanupFailed = true;
      throw error;
    }
    try {
      if (queued || fs.lstatSync(image, { throwIfNoEntry: false })) releaseVerificationVolume(checkout);
      else { if (fs.existsSync(mount)) fs.rmdirSync(mount); fs.unlinkSync(record); }
    }
    catch (cleanup) {
      cleanup.message = error.message + '\n' + cleanup.message;
      cleanup.volumeCleanupFailed = true;
      throw cleanup;
    }
    throw error;
  }
}

// hdiutil info entries of this exact image file. A device listed there is
// attached even when its mount point is already gone.
// hdiutil may name the file through another spelling of the same folder
// (/private/var, /var, or /System/Volumes/Data): compare physical folders.
// It keeps the path used at attach even after that folder is renamed or
// deleted. Then ask whether the image's own process holds this exact file open.
// Without an answer refuse, so the caller keeps the image and its record.
function samePath({ 'image-path': listed, 'hdid-pid': pid }, image) {
  if (listed === image) return true;
  if (typeof listed !== 'string' || path.basename(listed).toLowerCase() !== path.basename(image).toLowerCase()) return false;
  const realDir = file => { try { return fs.realpathSync(path.dirname(file)); } catch { return null; } };
  const left = realDir(listed), right = realDir(image);
  if (left && right) return samePhysicalPath(left, right, 'darwin');
  if (right && Number.isSafeInteger(pid)) {
    if (!fs.existsSync(image)) return false;
    const held = spawnSync('/usr/sbin/lsof', ['-nPwt', '-a', '-p', String(pid), '--', image], { encoding: 'utf8' });
    if (held.stdout?.trim() === String(pid)) return true;
    if (held.status === 1 && !held.stdout && !held.stderr) return false;
  }
  throw new Error('verification image identity unknown: ' + listed);
}
function attachedImage(image) {
  const info = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: disk('info', '-plist') });
  return JSON.parse(info).images.filter(item => samePath(item, image));
}

// A busy eject can unmount the volume and leave this image attached. Follow
// the image itself and detach only the device hdiutil lists for this file.
// Throws, keeping every file, while the image stays attached.
// A busy device has been seen to free 9.3 s and 17.6 s after its first refusal on
// GitHub macOS (MONO-908). Retry every 2 s for at most 30 pauses, about a minute,
// then refuse and keep the image and its record.
const DETACH_RETRIES = 30;

function detachImage(image, mount, failure = null) {
  const initial = failure;
  let lastError = null;
  for (let attempt = 1; ; attempt++) {
    if (!attachedImage(image).length) break;
    if (attempt <= DETACH_RETRIES) pause(2000);
    // Take the device only from a fresh read after the pause: the number
    // seen before it may already be freed and given to another image.
    const left = attachedImage(image);
    if (!left.length) break;
    const devices = left.map(item => item['system-entities'][0]?.['dev-entry']);
    // The empty mount directory stays after an unmount: report whether a volume is still mounted on it.
    let mounted = false;
    try { mounted = fs.statSync(mount).dev !== fs.statSync(path.dirname(mount)).dev; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const report = `verification image still attached as ${devices.join(', ')}, volume ${mounted ? 'still mounted' : 'unmounted'} at its mount point`;
    // A failed detach, a busy mount or more than one listing for this file
    // must leave all recovery data intact.
    if (attempt > DETACH_RETRIES || devices.length !== 1 || !/^\/dev\/disk[0-9]+$/.test(devices[0] ?? '')) {
      const parts = [initial?.message, lastError && lastError !== initial ? lastError.message : null, report].filter(Boolean);
      const err = lastError ?? initial ?? new Error(report);
      err.message = parts.join('\n');
      err.detachFailed = true;
      throw err;
    }
    try { disk('detach', '-force', devices[0]); } catch (error) { lastError = error; }
  }
}

export function releaseVerificationVolume(checkout) {
  const record = checkout + '.mount', image = checkout + '.sparseimage';
  if (process.platform !== 'darwin' || !fs.existsSync(record)) return;
  const mount = fs.readFileSync(record, 'utf8');
  if ((!privateMount(mount) && !/^\/private\/tmp(?:\/v[A-Za-z0-9]{6})+$/.test(mount)) || (fs.existsSync(mount) && fs.realpathSync(mount) !== mount))
    throw new Error('invalid verification mount');
  inDiskQueue(() => {
    let failure = null;
    if (fs.existsSync(mount) && fs.statSync(mount).dev !== fs.statSync(path.dirname(mount)).dev) {
      // Never detach a different volume at a reused name, even on recovery.
      if (!attachedImage(image).some(item => item['system-entities'].some(entity =>
        typeof entity['mount-point'] === 'string' && samePhysicalPath(entity['mount-point'], mount, 'darwin'))))
        throw new Error('verification volume identity changed');
      try { disk('detach', '-force', mount); } catch (error) { failure = error; }
    }
    detachImage(image, mount, failure);
  });
  if (fs.existsSync(mount)) fs.rmdirSync(mount);
  fs.rmSync(image, { force: true });
  fs.unlinkSync(record);
}

function bwrapCommand() {
  // Resolve the tool in the collector, before switching to the verification checkout.
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, "bwrap");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
  return "/usr/bin/bwrap"; // The probe reports ENOENT if Bubblewrap is absent.
}

export function hostVerificationSandbox(checkout, tempRoot, platform = process.platform, protectedRoots = [], { darwinUserTemp: allowUserTemp = false } = {}) {
  const directories = [checkout, tempRoot].map(directory => fs.realpathSync(directory));
  const devices = ["/dev/null", "/dev/tty"].map(device => fs.realpathSync(device));
  if (platform === "darwin") {
    const subpaths = directories.map(directory => `(subpath ${JSON.stringify(directory)})`);
    if (!allowUserTemp) {
      const writes = [
        ...subpaths,
        ...devices.map(device => `(literal ${JSON.stringify(device)})`),
        `(regex #"${XCRUN_CACHE}")`,
      ];
      const profile = [
        "(version 1)",
        "(allow default)",
        "(deny file-write* file-link)",
        `(allow file-write* ${writes.join(" ")})`,
        OWN_TERMINALS,
        // Hard-link sources are restricted to the writable directories.
        `(allow file-link ${subpaths.join(" ")})`,
        // macOS refuses setuid ps inside Seatbelt. Trust just the system ps binary.
        '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
      ].join("\n");
      return { command: "/usr/bin/sandbox-exec", args: ["-p", profile] };
    }
    const storage = decisionRoots(directories);
    const userTemp = darwinUserTemp([...directories, ...Object.values(storage), ...protectedRoots]);
    const sharedDevice = fs.statSync(userTemp).dev;
    const writes = [
      ...subpaths,
      ...devices.map(device => `(literal ${JSON.stringify(device)})`),
      `(subpath ${JSON.stringify(userTemp)})`,
    ];
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write* file-link)",
      `(allow file-write* ${writes.join(" ")})`,
      OWN_TERMINALS,
      // Deny moving or replacing an ancestor of a legacy nested TMPDIR.
      `(deny file-write-unlink (require-all (subpath ${JSON.stringify(userTemp)}) (vnode-type DIRECTORY)))`,
      // Hard-link sources are restricted to the writable directories.
      ...(!directories.some(dir => fs.statSync(dir).dev === sharedDevice)
        ? [`(allow file-link ${subpaths.join(" ")})`] : []),
      `(deny file-write* file-link (regex #"${LEGACY_TEMP}"))`,
      // macOS refuses setuid ps inside Seatbelt. Trust just the system ps binary.
      '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
    ].join("\n");
    return { command: "/usr/bin/sandbox-exec", args: ["-p", profile] };
  }
  if (platform === "linux") {
    return { command: bwrapCommand(), args: [
      "--unshare-user", "--disable-userns", "--unshare-pid",
      "--ro-bind", "/", "/",
      "--proc", "/proc", "--remount-ro", "/proc",
      ...directories.flatMap(directory => ["--bind", directory, directory]),
      ...devices.flatMap(device => ["--dev-bind", device, device]),
      "--",
    ] };
  }
  throw new Error(`no host verification sandbox tool for ${platform}; supported tools are sandbox-exec and bwrap`);
}

export function probeHostVerificationSandbox({ command, args }, { cwd, env }) {
  const probe = spawnSync(command, [...args, "/bin/sh", "-c", ":"], { cwd, env, encoding: "utf8", timeout: 10_000 });
  if (!probe.error && probe.status === 0) return;
  const detail = probe.error?.message ?? (probe.stderr.trim() || `exit ${probe.status ?? probe.signal}`);
  throw new Error(`${path.basename(command)} could not apply the verification sandbox: ${detail}`, { cause: probe.error });
}

let cachedBootId;
export function resetSandboxBootIdCache() {
  cachedBootId = undefined;
}

export function sandboxBootId(platform = process.platform) {
  const useCache = platform === process.platform;
  if (useCache && cachedBootId !== undefined) return cachedBootId;
  let value = null;
  try {
    if (platform === "darwin") {
      const raw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      const match = /sec\s*=\s*(\d+)/.exec(raw);
      if (match) value = `darwin:${match[1]}`;
    } else if (platform === "linux") {
      const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (id) value = `linux:${id}`;
    }
  } catch {
    value = null;
  }
  if (useCache) cachedBootId = value;
  return value;
}

export function sandboxProbeCacheFile(env = process.env) {
  if (env?.MONO_SANDBOX_PROBE_CACHE) return env.MONO_SANDBOX_PROBE_CACHE;
  const stateRoot = env?.MONO_WORKFLOW_STATE_ROOT || monoHome();
  return path.join(stateRoot, "sandbox-probe.json");
}

function bootProbeKey({ bootId, profileKind, fingerprint }) {
  return crypto.createHash("sha256").update(canonical({
    bootId,
    platform: process.platform,
    uid: process.getuid?.() ?? null,
    profileKind,
    fingerprint,
  })).digest("hex");
}

export function isBootProbeCached(profileKind, fingerprint, { env = process.env, cacheFile = sandboxProbeCacheFile(env), bootId = sandboxBootId() } = {}) {
  if (!bootId || !cacheFile) return false;
  try {
    const doc = readJson(cacheFile);
    if (doc?.version !== 1 || doc.bootId !== bootId || !doc.entries || typeof doc.entries !== "object") return false;
    const key = bootProbeKey({ bootId, profileKind, fingerprint });
    return doc.entries[key]?.ok === true;
  } catch {
    return false;
  }
}

export function recordBootProbeSuccess(profileKind, fingerprint, { env = process.env, cacheFile = sandboxProbeCacheFile(env), bootId = sandboxBootId() } = {}) {
  if (!bootId || !cacheFile) return;
  try {
    let prev = null;
    try { prev = readJson(cacheFile); } catch {}
    const entries = prev?.version === 1 && prev.bootId === bootId && prev.entries && typeof prev.entries === "object"
      ? { ...prev.entries }
      : {};
    const key = bootProbeKey({ bootId, profileKind, fingerprint });
    entries[key] = { ok: true, profileKind, probedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
    atomicJson(cacheFile, { version: 1, bootId, entries });
  } catch {
    // Best-effort cache write; read-only environments still run cleanly.
  }
}

function sandboxProfileTemplate(sandbox, { checkout, tempRoot } = {}) {
  const pairs = [];
  for (const [label, dir] of [["<checkout>", checkout], ["<tempRoot>", tempRoot]]) {
    if (!dir) continue;
    let resolved = dir;
    try { resolved = fs.realpathSync(dir); } catch {}
    pairs.push([JSON.stringify(resolved), JSON.stringify(label)]);
    pairs.push([resolved, label]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  const normalize = value => {
    let out = String(value);
    for (const [target, label] of pairs) out = out.replaceAll(target, label);
    return out;
  };
  return { command: sandbox.command, args: sandbox.args.map(normalize) };
}

export function probeHostVerificationSandboxOnce(sandbox, {
  cwd,
  env = process.env,
  checkout,
  tempRoot,
  profileKind = "default",
  cacheFile = sandboxProbeCacheFile(process.env),
  bootId = sandboxBootId(),
  forceProbe = false,
} = {}) {
  const fingerprint = sandboxProfileTemplate(sandbox, { checkout, tempRoot });
  if (!forceProbe && isBootProbeCached(profileKind, fingerprint, { cacheFile, bootId })) {
    return { probed: false, cached: true, bootId };
  }
  probeHostVerificationSandbox(sandbox, { cwd, env });
  recordBootProbeSuccess(profileKind, fingerprint, { cacheFile, bootId });
  return { probed: true, cached: false, bootId };
}

const WARM_ID_FILE = ".mono-warm-id";
export function warmVerificationRoot(evidenceRoot) {
  return path.join(fs.realpathSync(evidenceRoot), "verification", "warm");
}

function warmRepoKey(objectsDir) {
  return crypto.createHash("sha256").update(fs.realpathSync(objectsDir)).digest("hex").slice(0, 16);
}

function makeWritableRecursive(target) {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      try { fs.chmodSync(target, 0o700); } catch {}
      for (const name of fs.readdirSync(target)) makeWritableRecursive(path.join(target, name));
    } else {
      try { fs.chmodSync(target, 0o600); } catch {}
    }
  } catch {}
}

function removeEntrySafe(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); }
  catch (error) {
    if (!["EACCES", "EPERM"].includes(error?.code)) throw error;
    makeWritableRecursive(target);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function emptyDirectorySafe(directory) {
  for (const name of fs.readdirSync(directory)) {
    removeEntrySafe(path.join(directory, name));
  }
}

export function acquireWarmVerificationSlot(evidenceRoot, objectsDir, mode, { collectionId, marker, pinsFile } = {}) {
  fs.mkdirSync(path.join(evidenceRoot, "verification"), { recursive: true, mode: 0o700 });
  const poolDir = path.join(warmVerificationRoot(evidenceRoot), `${mode}-${warmRepoKey(objectsDir)}`);
  fs.mkdirSync(poolDir, { recursive: true, mode: 0o700 });
  for (let slotIndex = 1; ; slotIndex += 1) {
    const slotDir = path.join(poolDir, `slot-${slotIndex}`);
    fs.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(slotDir, "slot.lock");
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
    if (!tryDescriptorLock(fd, { exclusive: true, label: "warm verification slot" })) {
      fs.closeSync(fd);
      continue;
    }
    const inUseFile = path.join(slotDir, "in-use.json");
    let quarantined = false;
    if (fs.existsSync(inUseFile)) {
      try {
        const prior = readJson(inUseFile);
        if (prior?.marker && fs.existsSync(prior.marker)) quarantined = true;
      } catch {
        quarantined = true;
      }
    }
    if (quarantined) {
      fs.closeSync(fd);
      continue;
    }
    atomicJson(inUseFile, { collectionId, marker, pinsFile, slotIndex, acquiredAt: new Date().toISOString() });
    let released = false;
    return {
      slotDir,
      slotIndex,
      inUseFile,
      release(keepInUse = false) {
        if (released) return;
        released = true;
        if (!keepInUse) {
          try { fs.rmSync(inUseFile, { force: true }); } catch {}
        }
        try { fs.closeSync(fd); } catch {}
      },
    };
  }
}

export function releaseWarmCheckoutClaim(evidenceRoot, collectionId) {
  if (!evidenceRoot || !collectionId) return;
  let warmDir;
  try { warmDir = warmVerificationRoot(evidenceRoot); } catch { return; }
  if (!fs.existsSync(warmDir)) return;
  for (const pool of fs.readdirSync(warmDir)) {
    const poolDir = path.join(warmDir, pool);
    if (!fs.lstatSync(poolDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const slot of fs.readdirSync(poolDir)) {
      const inUseFile = path.join(poolDir, slot, "in-use.json");
      if (!fs.existsSync(inUseFile)) continue;
      try {
        if (readJson(inUseFile)?.collectionId === collectionId) fs.rmSync(inUseFile, { force: true });
      } catch {}
    }
  }
}

export function cleanWarmTempDir(mount) {
  const tempRoot = path.join(mount, "t");
  const stat = fs.lstatSync(tempRoot, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  emptyDirectorySafe(tempRoot);
  fs.mkdirSync(path.join(tempRoot, ".ti"), { mode: 0o700 });
  const tiLink = path.join(mount, ".TemporaryItems");
  let linkTarget = null;
  try {
    if (fs.lstatSync(tiLink).isSymbolicLink()) linkTarget = fs.readlinkSync(tiLink);
  } catch {}
  if (linkTarget !== "t/.ti") {
    fs.rmSync(tiLink, { recursive: true, force: true });
    fs.symlinkSync("t/.ti", tiLink);
  }
  return tempRoot;
}

export function ensureWarmVerificationVolume(slotDir, grants, { minFreeBytes = MIN_VOLUME_FREE_BYTES } = {}) {
  const base = path.join(slotDir, "volume");
  const image = base + ".sparseimage";
  const record = base + ".mount";
  const idFile = base + ".id";
  const blocked = ["/private/tmp", ...grants];

  const isValidWarmMount = (mount, expectedId) => {
    if (!expectedId || !privateMount(mount) || !fs.existsSync(mount)) return false;
    if (fs.realpathSync(mount) !== mount) return false;
    if (fs.statSync(mount).dev === fs.statSync(path.dirname(mount)).dev) return false;
    if (fs.statSync(mount).dev === fs.statSync(darwinUserTemp()).dev) return false;
    const marker = path.join(mount, WARM_ID_FILE);
    const markerStat = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (!markerStat?.isFile() || markerStat.isSymbolicLink()) return false;
    if (fs.readFileSync(marker, "utf8").trim() !== expectedId) return false;
    const checkoutDir = path.join(mount, "checkout");
    const checkoutStat = fs.lstatSync(checkoutDir, { throwIfNoEntry: false });
    return Boolean(checkoutStat?.isDirectory() && !checkoutStat.isSymbolicLink());
  };

  // 1. Warm fast path: volume is already mounted and owned by this slot (0 hdiutil calls).
  if (fs.existsSync(record) && fs.existsSync(idFile)) {
    const mount = fs.readFileSync(record, "utf8").trim();
    const expectedId = fs.readFileSync(idFile, "utf8").trim();
    if (privateMount(mount)) {
      protectedLocation(mount, "private host verification volume", blocked);
      if (isValidWarmMount(mount, expectedId)) {
        const tempRoot = cleanWarmTempDir(mount);
        return { checkout: path.join(mount, "checkout"), tempRoot, mount, reused: true, attached: false };
      }
    }
  }

  // 2. Warm reattach path (e.g. after reboot): reuse existing sparseimage without hdiutil create.
  if (fs.existsSync(image) && fs.existsSync(idFile)) {
    const expectedId = fs.readFileSync(idFile, "utf8").trim();
    let mount = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim() : "";
    let reattached = false;
    try {
      if (mount && privateMount(mount)) {
        protectedLocation(mount, "private host verification volume", blocked);
        if (!fs.existsSync(mount)) fs.mkdirSync(mount, { mode: 0o700 });
        if (fs.realpathSync(mount) !== mount) mount = "";
      } else {
        mount = "";
      }
      if (!mount) {
        mount = createVerificationMount(grants);
        fs.writeFileSync(record, mount, { mode: 0o600 });
      }
      inDiskQueue(() => {
        if (attachedImage(image).length) detachImage(image, mount);
        disk("attach", "-nobrowse", "-noautoopen", "-mountpoint", mount, image);
      });
      if (isValidWarmMount(mount, expectedId)) {
        if (fs.statSync(mount).uid === process.getuid()) fs.chmodSync(mount, 0o700);
        const tempRoot = cleanWarmTempDir(mount);
        reattached = true;
        return { checkout: path.join(mount, "checkout"), tempRoot, mount, reused: true, attached: true };
      }
    } catch (error) {
      if (/overlapping grants|without symlinks|DARWIN_USER_TEMP_DIR/.test(error?.message ?? "")) throw error;
    }
    if (!reattached) {
      // Self-heal a corrupted or unattachable image before falling through to cold create.
      try { if (fs.existsSync(record)) releaseVerificationVolume(base); } catch {}
      fs.rmSync(image, { force: true });
      fs.rmSync(idFile, { force: true });
    }
  }

  // 3. Cold create path (first run on this slot): create and mount once, then keep warm.
  if (fs.existsSync(record)) releaseVerificationVolume(base);
  fs.rmSync(image, { force: true });
  fs.rmSync(idFile, { force: true });
  const mount = createVerificationMount(grants);
  const { checkout, tempRoot } = mountVerificationVolume(base, mount, { minFreeBytes });
  const warmId = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(idFile, warmId, { mode: 0o600 });
  fs.writeFileSync(path.join(mount, WARM_ID_FILE), warmId, { mode: 0o600 });
  return { checkout, tempRoot, mount, reused: false, attached: true };
}

export function releaseWarmVerificationVolumes(evidenceRoot) {
  if (process.platform !== "darwin" || !evidenceRoot) return;
  let warmDir;
  try { warmDir = warmVerificationRoot(evidenceRoot); } catch { return; }
  if (!fs.existsSync(warmDir)) return;
  for (const pool of fs.readdirSync(warmDir)) {
    if (!pool.startsWith("apfs-")) continue;
    const poolDir = path.join(warmDir, pool);
    if (!fs.lstatSync(poolDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const slot of fs.readdirSync(poolDir)) {
      const slotDir = path.join(poolDir, slot);
      if (!fs.lstatSync(slotDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const base = path.join(slotDir, "volume");
      if (!fs.existsSync(base + ".mount") && !fs.existsSync(base + ".sparseimage")) continue;
      const lockPath = path.join(slotDir, "slot.lock");
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
      try {
        if (!tryDescriptorLock(fd, { exclusive: true, label: "release warm verification volume" })) continue;
        if (fs.existsSync(base + ".mount")) releaseVerificationVolume(base);
        fs.rmSync(base + ".sparseimage", { force: true });
        fs.rmSync(base + ".id", { force: true });
      } finally {
        fs.closeSync(fd);
      }
    }
  }
}

function sanitizeWarmGitDir(gitDir, objects) {
  const stat = fs.lstatSync(gitDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
  for (const name of ["index.lock", "HEAD.lock", "shallow.lock", "packed-refs.lock", "config.lock"]) {
    fs.rmSync(path.join(gitDir, name), { force: true });
  }
  for (const rel of ["hooks", "info/exclude", "info/attributes", "modules"]) {
    removeEntrySafe(path.join(gitDir, rel));
  }
  const infoDir = path.join(gitDir, "objects", "info");
  const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat && (!infoStat.isDirectory() || infoStat.isSymbolicLink())) return false;
  fs.mkdirSync(infoDir, { recursive: true, mode: 0o700 });
  const alternates = path.join(infoDir, "alternates");
  removeEntrySafe(alternates);
  fs.writeFileSync(alternates, objects + "\n", { mode: 0o600 });
  const config = path.join(gitDir, "config");
  removeEntrySafe(config);
  fs.writeFileSync(config, "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n", { mode: 0o600 });
  return true;
}

// Build-tool caches that perform their own dependency/content invalidation per detected toolchain.
// Compiled output directories (dist/, build/, out/, .next/, coverage/, etc.) are never kept so
// deleted sources cannot leave stale artifacts across PRs sharing a warm verification slot.
const WARM_TOOLCHAIN_CACHES = [
  {
    detect: files => files.some(f => f === "Package.swift" || f.endsWith("/Package.swift")),
    keep: [".build/"],
  },
  {
    detect: files => files.some(f => f === "package.json" || f.endsWith("/package.json")),
    keep: ["node_modules/", ".pnpm-store/", "**/.yarn/cache/"],
  },
  {
    detect: files => files.some(f => /^(?:.*\/)?(?:build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?)$/.test(f)),
    keep: [".gradle/"],
  },
  {
    detect: files => files.some(f => f === "Cargo.toml" || f.endsWith("/Cargo.toml")),
    keep: ["target/"],
  },
  {
    detect: files => files.some(f => /^(?:.*\/)?(?:pyproject\.toml|requirements\.txt|setup\.py|setup\.cfg)$/.test(f)),
    keep: [".venv/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/"],
  },
  {
    detect: files => files.some(f => f === "turbo.json" || f.endsWith("/turbo.json")),
    keep: [".turbo/"],
  },
  {
    detect: files => files.some(f => f === "nx.json" || f.endsWith("/nx.json")),
    keep: [".nx/"],
  },
];

export function detectWarmCacheKeepPatterns(files) {
  const list = Array.isArray(files) ? files : [];
  const patterns = new Set();
  for (const rule of WARM_TOOLCHAIN_CACHES) {
    if (rule.detect(list)) {
      for (const pattern of rule.keep) patterns.add(pattern);
    }
  }
  return [...patterns];
}

export function prepareWarmVerificationCheckout(checkout, objects, head, { gitArgs, gitEnv }) {
  const runGit = (...args) => execFileSync("git", [...gitArgs, ...args], {
    cwd: checkout,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const isCleanHead = () => runGit("rev-parse", "HEAD") === head &&
    runGit("status", "--porcelain", "--untracked-files=all") === "";

  const gitDir = path.join(checkout, ".git");
  if (fs.lstatSync(gitDir, { throwIfNoEntry: false })) {
    try {
      if (sanitizeWarmGitDir(gitDir, objects)) {
        const treeRaw = runGit("ls-tree", "-r", "--name-only", head);
        const keepPatterns = detectWarmCacheKeepPatterns(treeRaw ? treeRaw.split("\n") : []);
        const keepArgs = keepPatterns.flatMap(pattern => ["-e", pattern]);
        // Remove all untracked and ignored artifacts (e.g. dist/module.js) except explicit
        // toolchain caches that invalidate themselves; then drop any kept dir not ignored on head.
        runGit("clean", "-ffdx", "--quiet", ...keepArgs);
        runGit("-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", head);
        runGit("clean", "-ffdx", "--quiet", ...keepArgs);
        runGit("clean", "-ffd", "--quiet");
        if (isCleanHead()) return { reused: true, keepPatterns };
      }
    } catch {
      // Self-heal a damaged warm checkout by falling through to a clean init.
    }
  }

  fs.mkdirSync(checkout, { recursive: true, mode: 0o700 });
  emptyDirectorySafe(checkout);
  execFileSync("git", [...gitArgs, "init", "--quiet", "--template="], { cwd: checkout, env: gitEnv, stdio: "ignore" });
  fs.writeFileSync(path.join(checkout, ".git/objects/info/alternates"), objects + "\n", { mode: 0o600 });
  runGit("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", head);
  if (!isCleanHead()) throw new Error("the checkout is not the clean head");
  return { reused: false, keepPatterns: [] };
}
