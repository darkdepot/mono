// macOS user-domain (gui/<uid>) launchd plist/bootout helpers and redacted rolling
// operation-log utilities shared by scripts/pack-update.mjs and scripts/pack-install.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  atomicJson,
  durableDirectory,
  readJson,
  redactSecrets,
  syncDir,
  withWorkingGitPath,
} from './runtime.mjs';
import { readOperation, readOperationById } from './workbench-operation.mjs';
import { currentName } from './mono-home.mjs';
import { readRegularFile } from './workbench-publication.mjs';

export const AGENT_THROTTLE_INTERVAL_S = 1;
export const AGENT_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB rolling operation log cap
export const AGENT_MAX_BOOTOUT_ATTEMPTS = 3;

const FORBIDDEN_ENV_KEYS = new Set([
  'MONO_LOGIN_PROBE_BIN',
  'MONO_FAKE_LOGIN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'LINEAR_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function agentLogPath(root, opId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : currentName(path.resolve(root));
  if (typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) throw new Error('неверный номер операции: ' + opId);
  return path.join(realRoot, 'workbench/agent-logs', `${opId}.log`);
}

export function agentLeftoversPath(root) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : currentName(path.resolve(root));
  return path.join(realRoot, 'workbench/agent-leftovers.json');
}

function sliceUtf8Head(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

// Always redact BEFORE truncating so secrets crossing the truncation boundary can never leak a partial prefix.
export function redactAndTruncateText(rawText, { env = null, maxBytes = 256 * 1024 } = {}) {
  let safe = redactSecrets(String(rawText ?? ''), process.env);
  if (env && env !== process.env) safe = redactSecrets(safe, env);
  const { text, truncated } = sliceUtf8Head(safe, maxBytes);
  return { text: truncated ? `${text}\n...[stderr truncated]` : text, truncated };
}

// Bounded stderr collector that retains enough raw context to redact BEFORE truncating.
export function createRedactedStderrCollector({ env = null, maxOutputBytes = 256 * 1024, maxRawBytes = 4 * 1024 * 1024 } = {}) {
  const chunks = [];
  let rawBytes = 0;
  let compactedPrefix = null;
  let rawTruncated = false;
  const effectiveRawCap = Math.max(maxRawBytes, maxOutputBytes * 2);
  return {
    push(chunk) {
      if (compactedPrefix !== null) {
        rawTruncated = true;
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      chunks.push(buf);
      rawBytes += buf.length;
      if (rawBytes >= effectiveRawCap) {
        const fullRaw = Buffer.concat(chunks).toString('utf8');
        chunks.length = 0;
        compactedPrefix = redactAndTruncateText(fullRaw, { env, maxBytes: maxOutputBytes }).text;
        rawTruncated = true;
      }
    },
    finish() {
      if (compactedPrefix !== null) {
        return compactedPrefix.endsWith('...[stderr truncated]')
          ? compactedPrefix
          : `${compactedPrefix}\n...[stderr truncated]`;
      }
      if (!chunks.length) return '';
      const fullRaw = Buffer.concat(chunks).toString('utf8');
      const { text, truncated } = redactAndTruncateText(fullRaw, { env, maxBytes: maxOutputBytes });
      if (rawTruncated && !truncated) return `${text}\n...[stderr truncated]`;
      return text;
    },
  };
}

function trimLogFileFromStart(logFile, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return;
  const info = stat(logFile);
  if (!info?.isFile() || info.size <= maxBytes) return;
  const readLen = Math.min(info.size, maxBytes);
  const startOffset = info.size - readLen;
  const tail = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(logFile, 'r');
  try {
    let filled = 0;
    while (filled < readLen) {
      const n = fs.readSync(fd, tail, filled, readLen - filled, startOffset + filled);
      if (n <= 0) break;
      filled += n;
    }
    let start = 0;
    while (start < filled && (tail[start] & 0xc0) === 0x80) start += 1;
    const nl = tail.indexOf(0x0a, start);
    const sliced = nl >= 0 && nl + 1 < filled ? tail.subarray(nl + 1, filled) : tail.subarray(start, filled);
    const tmp = `${logFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, sliced, { mode: 0o600 });
    fs.renameSync(tmp, logFile);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export function appendAgentLog(logFile, message, { env = null, maxBytes = AGENT_LOG_MAX_BYTES } = {}) {
  try {
    let safe = redactSecrets(String(message ?? ''), process.env);
    if (env && env !== process.env) safe = redactSecrets(safe, env);
    if (!safe.trim()) return;
    durableDirectory(path.dirname(logFile));
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${safe}\n`, { mode: 0o600 });
    trimLogFileFromStart(logFile, maxBytes);
  } catch { /* logging must not crash installer */ }
}

// Build strict minimal launchd environment: ONLY HOME, USER, LOGNAME, TMPDIR and PATH
// assembled from verified Node, Claude and Codex binary directories. No test hooks or API keys.
export function buildAgentEnv({
  home = os.homedir(),
  user = process.env.USER || os.userInfo().username,
  logname = process.env.LOGNAME || process.env.USER || os.userInfo().username,
  tmpdir = os.tmpdir(),
  binDirs = [],
  basePath = '/usr/bin:/bin:/usr/sbin:/sbin',
} = {}) {
  const dirs = [];
  for (const dir of [...binDirs, path.dirname(process.execPath), ...String(basePath).split(':')]) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  const env = {
    HOME: path.resolve(home),
    USER: String(user),
    LOGNAME: String(logname),
    TMPDIR: path.resolve(tmpdir),
    PATH: dirs.join(':'),
  };
  for (const forbidden of FORBIDDEN_ENV_KEYS) delete env[forbidden];
  return env;
}

const KNOWN_BIN_NAMES = ['node', 'git', 'gh', 'claude', 'codex', 'agy', 'jq'];

export function buildUpdateEnv({ home = os.homedir(), env = process.env, nodeBin = process.execPath, binDirs = [], basePath = '/usr/bin:/bin:/usr/sbin:/sbin' } = {}) {
  const resolvedHome = path.resolve(home);
  const effectiveEnv = withWorkingGitPath(env);
  const found = [];
  for (const dir of String(effectiveEnv?.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    try { if (KNOWN_BIN_NAMES.some(bin => fs.existsSync(path.join(dir, bin)))) found.push(dir); } catch { /* ignore */ }
  }
  const localBin = path.join(resolvedHome, '.local/bin');
  if (stat(localBin)?.isDirectory()) found.push(localBin);
  return buildAgentEnv({
    home: resolvedHome,
    user: env?.USER || process.env.USER || os.userInfo().username,
    logname: env?.LOGNAME || env?.USER || process.env.LOGNAME || process.env.USER || os.userInfo().username,
    tmpdir: env?.TMPDIR || os.tmpdir(),
    binDirs: [...binDirs, ...found, path.dirname(path.resolve(nodeBin))],
    basePath,
  });
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderLaunchdPlist({
  label,
  args,
  env = buildAgentEnv(),
  logFile,
  workingDir = null,
  keepAlive = true,
  runAtLoad = true,
  throttleInterval = AGENT_THROTTLE_INTERVAL_S,
}) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(env ?? buildAgentEnv())) {
    if (FORBIDDEN_ENV_KEYS.has(k)) continue;
    if (!['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'PATH'].includes(k)) continue;
    cleanEnv[k] = String(v);
  }
  const argsXml = args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n');
  const envXml = Object.entries(cleanEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
  ];
  if (workingDir) {
    lines.push('  <key>WorkingDirectory</key>', `  <string>${escapeXml(workingDir)}</string>`);
  }
  if (keepAlive) {
    lines.push(
      '  <key>KeepAlive</key>',
      '  <dict>',
      '    <key>SuccessfulExit</key>',
      '    <false/>',
      '  </dict>',
      '  <key>ThrottleInterval</key>',
      `  <integer>${throttleInterval}</integer>`,
    );
  }
  lines.push(
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>LegacyTimers</key>',
    '  <true/>',
    '  <key>RunAtLoad</key>',
    `  <${runAtLoad ? 'true' : 'false'}/>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  );
  return lines.join('\n');
}

// Default launchctl runner (macOS gui/<uid>). Injectable in tests.
export function defaultLaunchctl(args, { timeoutMs = 10_000 } = {}) {
  if (process.platform !== 'darwin') {
    return { ok: false, status: 1, stdout: '', stderr: 'launchctl доступен только на macOS' };
  }
  const res = spawnSync('/bin/launchctl', args, {
    encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.error?.message || (res.stderr ?? ''),
  };
}

export function bootoutLaunchdLabel(root, {
  label,
  opId = null,
  uid = process.getuid?.() ?? 0,
  launchctl = defaultLaunchctl,
  maxAttempts = AGENT_MAX_BOOTOUT_ATTEMPTS,
} = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : currentName(path.resolve(root));
  if (!label) return { cleaned: true, bootoutFailed: false, attempts: 0 };
  let bootoutOk = false;
  let attempts = 0;
  let lastError = null;
  for (let i = 1; i <= maxAttempts; i++) {
    attempts = i;
    const res = launchctl(['bootout', `gui/${uid}/${label}`]);
    const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
    if (res?.ok || notFound) { bootoutOk = true; break; }
    lastError = res?.stderr || `launchctl bootout exit ${res?.status}`;
  }
  if (!bootoutOk) {
    const leftoversFile = agentLeftoversPath(realRoot);
    let leftovers = [];
    const rawLeft = readRegularFile(leftoversFile);
    if (rawLeft) {
      try { const parsed = JSON.parse(rawLeft); if (Array.isArray(parsed)) leftovers = parsed; } catch { /* ignore */ }
    }
    if (!leftovers.some(item => item.label === label)) {
      leftovers.push({ label, opId, uid, recordedAt: new Date().toISOString(), reason: lastError });
      atomicJson(leftoversFile, leftovers);
    }
    return { cleaned: false, bootoutFailed: true, attempts, reason: lastError };
  }
  return { cleaned: true, bootoutFailed: false, attempts };
}

// Clean any leftover agent registrations from prior failed bootout before next installer prep.
export function cleanupLeftoverAgents(root, { uid = process.getuid?.() ?? 0, launchctl = defaultLaunchctl } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : currentName(path.resolve(root));
  const leftoversFile = agentLeftoversPath(realRoot);
  const raw = readRegularFile(leftoversFile);
  if (raw === null) return { cleaned: [], remaining: [] };
  let items;
  try { items = JSON.parse(raw); } catch { return { cleaned: [], remaining: [] }; }
  if (!Array.isArray(items) || items.length === 0) return { cleaned: [], remaining: [] };
  const cleaned = [];
  const remaining = [];
  for (const item of items) {
    const res = launchctl(['bootout', `gui/${item.uid ?? uid}/${item.label}`]);
    const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
    if (res?.ok || notFound) cleaned.push(item.label);
    else remaining.push(item);
  }
  if (remaining.length === 0) {
    try { fs.unlinkSync(leftoversFile); syncDir(path.dirname(leftoversFile)); } catch { /* ignore */ }
  } else {
    atomicJson(leftoversFile, remaining);
  }
  return { cleaned, remaining };
}

function isInsideUserLaunchAgents(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const normalized = path.resolve(filePath);
  return normalized.includes(`${path.sep}Library${path.sep}LaunchAgents${path.sep}`) ||
    normalized.endsWith(`${path.sep}Library${path.sep}LaunchAgents`);
}

function readRecordedInstallerAgent({ root = null, requestId = null, operationId = null, recorded = null } = {}) {
  if (recorded && typeof recorded === 'object' && recorded.label && recorded.plistPath) {
    return { label: String(recorded.label).trim(), plistPath: path.resolve(String(recorded.plistPath).trim()) };
  }
  if (!root) return null;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : currentName(path.resolve(root));
  if (requestId) {
    const reqDir = path.join(realRoot, 'workbench/updates/requests', requestId);
    const stFile = path.join(reqDir, 'status.json');
    if (stat(stFile)?.isFile()) {
      try {
        const st = readJson(stFile);
        const plistPath = st?.plistPath && currentName(path.resolve(st.plistPath)); // recorded before the folder moved
        if (st?.label && plistPath?.startsWith(currentName(path.resolve(reqDir)) + path.sep)) {
          return { label: String(st.label).trim(), plistPath };
        }
      } catch { /* ignore unreadable status */ }
    }
  }
  if (operationId) {
    const op = (() => {
      try { return readOperationById(realRoot, operationId) ?? readOperation(realRoot); }
      catch { return null; }
    })();
    if (op?.id === operationId && op.agent?.label && op.agent?.plistPath) {
      const wbDir = currentName(path.resolve(path.join(realRoot, 'workbench')));
      const resolvedPlist = currentName(path.resolve(op.agent.plistPath));
      if (resolvedPlist.startsWith(wbDir + path.sep)) {
        return { label: String(op.agent.label).trim(), plistPath: resolvedPlist };
      }
    }
  }
  return null;
}

// Boot out and remove ONLY an agent that Mono's installer itself bootstrapped and recorded
// for this run (exact recorded label + plistPath). Never uses plist heuristics and never
// touches anything in ~/Library/LaunchAgents.
export function cleanupSelfOneShotLaunchAgent({
  env = process.env,
  root = null,
  requestId = null,
  operationId = null,
  label = null,
  recorded = null,
  uid = process.getuid?.() ?? 0,
  launchctl = defaultLaunchctl,
  maxAttempts = AGENT_MAX_BOOTOUT_ATTEMPTS,
} = {}) {
  const target = readRecordedInstallerAgent({ root, requestId, operationId, recorded });
  if (!target || !target.label || !target.plistPath) {
    return { cleaned: false, skipped: true, reason: 'no installer-recorded launchd agent for this run' };
  }
  if (isInsideUserLaunchAgents(target.plistPath)) {
    return { cleaned: false, skipped: true, label: target.label, plistPath: target.plistPath, reason: 'refusing to touch ~/Library/LaunchAgents' };
  }
  const runningLabel = (label ?? env?.MONO_INSTALL_LAUNCHD_LABEL ?? env?.XPC_SERVICE_NAME ?? '').trim();
  if (runningLabel && runningLabel !== '0' && runningLabel !== target.label) {
    return { cleaned: false, skipped: true, label: target.label, plistPath: target.plistPath, reason: 'current launchd label does not match recorded agent' };
  }
  let removedPlist = false;
  if (stat(target.plistPath)?.isFile()) {
    try {
      fs.unlinkSync(target.plistPath);
      syncDir(path.dirname(target.plistPath));
      removedPlist = true;
    } catch { /* best effort */ }
  }
  let bootout;
  if (root) {
    bootout = bootoutLaunchdLabel(root, { label: target.label, opId: requestId ?? operationId ?? target.label, uid, launchctl, maxAttempts });
  } else {
    let ok = false;
    let attempts = 0;
    let lastError = null;
    for (let i = 1; i <= maxAttempts; i++) {
      attempts = i;
      const res = launchctl(['bootout', `gui/${uid}/${target.label}`]);
      const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
      if (res?.ok || notFound) { ok = true; break; }
      lastError = res?.stderr || `launchctl bootout exit ${res?.status}`;
    }
    bootout = { cleaned: ok, bootoutFailed: !ok, attempts, ...(lastError ? { reason: lastError } : {}) };
  }
  return { cleaned: removedPlist || bootout.cleaned, removedPlist, label: target.label, plistPath: target.plistPath, bootout };
}
