// The supervisor is the only writer of profile settings. Keep shared files
// under the installer's inode journal, and private state in a fresh directory.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, durableDirectory, tryDescriptorLock } from './runtime.mjs';
import { home, probeRoot } from './workbench-host.mjs';
import { detectConnectors, profileDir, profileName, sessionDirectory, validProfile } from './workbench-profiles.mjs';
import { pinAgents, publishProbe } from './workbench-install.mjs';
import { registrations, selectProduct } from './workbench-products.mjs';
import { buildWorkbenchRoles, rolePrefix } from './workbench-roles.mjs';
import { agentRoute, renderAgentDefinition, sessionTranscript } from './agent-launch.mjs';
import { CONFIG_FILE } from './settings.mjs';
import { timeline, need } from './workbench-log.mjs';
import { uniqueDefinition } from './workbench.mjs';
import { parseClock } from './workbench-transition-proof.mjs';

export const root = path.join(probeRoot, 'transition');
export const pack = path.resolve(import.meta.dirname, '..');
export const script = path.join(pack, 'scripts/workbench-transition.mjs');
const location = { home, root, file: path.join(root, 'workbench/ready.json') };
const workingReady = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow/workbench/ready.json');
const pointer = path.join(root, 'active.json');
const manifest = path.join(root, 'manifest.json');
const state = path.join(root, 'state.json');
const failure = path.join(root, 'registration-error.json');
const verifyTimeoutFile = path.join(root, 'verify-timeout.json');
const condition = path.join(root, 'installed-check.sh');
const candidate = path.join(root, 'candidate');
const rules = path.join(candidate, 'rules.md');
const proof = path.join(candidate, 'workbench-transition-proof.mjs');
const versionFile = path.join(candidate, 'VERSION');
const backup = path.join(root, 'settings.before');
const sha = text => createHash('sha256').update(text).digest('hex');
const target = { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' };
const quote = word => "'" + word.replaceAll("'", "'\\''") + "'";
const safeBare = value => /^[\w./:@+-]+$/u.test(value);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function commandForms(scriptPath, tail = '') {
  const suffix = tail ? ' ' + tail : '';
  const forms = ['node ' + quote(scriptPath) + suffix];
  if (safeBare(scriptPath)) {
    forms.push('node ' + scriptPath + suffix);
    forms.push('node "' + scriptPath + '"' + suffix);
  }
  return forms;
}

export function read(file) {
  need(stat(file)?.isFile() && fs.realpathSync(file) === file, 'нужен обычный файл');
  return fs.readFileSync(file, 'utf8');
}
const json = file => JSON.parse(read(file));
export const load = () => json(manifest);

export function resolveProfile(spec) {
  let dir;
  if (spec === undefined || spec === null || spec === '') {
    dir = sessionDirectory(home);
  } else if (typeof spec === 'string' && path.isAbsolute(spec)) {
    dir = sessionDirectory(home, spec);
  } else if (typeof spec === 'string' && validProfile(spec)) {
    dir = sessionDirectory(home, profileDir(home, spec));
  } else {
    throw new Error('неверный профиль Claude: ' + spec);
  }
  const name = profileName(home, dir);
  need(name, 'неверное имя профиля Claude');
  return { name, dir };
}

export function readClock() {
  const result = spawnSync('/usr/sbin/sysctl',
    ['-n', 'kern.monotonicclock_usecs', 'hw.tbfrequency', 'kern.bootsessionuuid'],
    { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw new Error('сбой чтения часов: ' + (result.error.code || result.error.message));
  if (result.signal) throw new Error('тайм-аут чтения часов');
  if (result.status !== 0) throw new Error('часы вернули код ' + result.status);
  return parseClock(result.stdout);
}

// Verify clock reading against Node elapsed time before any mutation or pause.
export function verifyClockBeforePause() {
  const c0 = readClock();
  const n0 = performance.now();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  const c1 = readClock();
  const n1 = performance.now();
  need(c1.bootUuid === c0.bootUuid && c1.freq === c0.freq, 'часы изменились при проверке до паузы');
  const deltaTicks = BigInt(c1.ticks) - BigInt(c0.ticks);
  need(deltaTicks > 0n, 'часы не идут при проверке до паузы');
  const sysctlMs = (Number(deltaTicks) / Number(c0.freq)) * 1000;
  const nodeMs = n1 - n0;
  need(Math.abs(sysctlMs - nodeMs) <= Math.max(250, nodeMs * 2), 'ход часов не совпадает с Node');
  return c1;
}

function otherProfileSettings(selectedDir) {
  const result = {};
  const entries = fs.readdirSync(home);
  for (const entry of entries.sort()) {
    if (!entry.startsWith('.') || !/^claude(?:-[^/\0\r\n]+)?$/u.test(entry.slice(1))) continue;
    const dir = path.join(home, entry);
    if (dir === selectedDir) continue;
    const info = stat(dir);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    const file = path.join(dir, 'settings.json');
    const fileInfo = stat(file);
    result[entry.slice(1)] = fileInfo?.isFile() && !fileInfo.isSymbolicLink() ? sha(read(file)) : null;
  }
  return result;
}

export function checksumsFor(settingsFile) {
  return {
    settings: stat(settingsFile) ? sha(read(settingsFile)) : null,
    workingReady: stat(workingReady) ? sha(read(workingReady)) : null,
    otherProfiles: otherProfileSettings(path.dirname(settingsFile)),
  };
}

export function registrationFailure(installation) {
  if (!stat(failure)) return;
  const error = json(failure);
  if (error.installation === installation) return error.reason;
}
export function verifyTimeoutReason(installation) {
  if (!stat(verifyTimeoutFile)) return;
  const error = json(verifyTimeoutFile);
  if (error.installation === installation) return error.reason;
}
export function recordVerifyTimeout(m, reason) {
  whileRegistered(m, () => {
    const tmp = verifyTimeoutFile + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ installation: m.installation, reason }), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, verifyTimeoutFile); }
    finally { fs.rmSync(tmp, { force: true }); }
  });
}
export function clearVerifyTimeout(m) {
  if (!stat(verifyTimeoutFile)) return;
  whileRegistered(m, () => { fs.rmSync(verifyTimeoutFile, { force: true }); });
}
export function progress() {
  const s = json(state);
  const reason = registrationFailure(s.installation);
  if (reason) s.registrationError = reason;
  return s;
}
// Serialize the decision to emit a wake with publication of a terminal
// failure and retirement of the manifest. The state lock alone cannot
// do this because a registration failure must bypass a busy state lock.
export function whileRegistered(m, action) {
  return locked(() => {
    if (exists() && load().installation === m.installation && !stat(failure)) return action();
  }, manifest);
}
// This one-way stop must survive contention on the main state lock. Publish
// only in the existing probe root, without recreating it after cleanup.
export function stopRegistration(m, reason) {
  whileRegistered(m, () => {
    const tmp = failure + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ installation: m.installation, reason }), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, failure); }
    finally { fs.rmSync(tmp, { force: true }); }
  });
}
export const save = value => atomicJson(state, value);
export const exists = () => !!stat(manifest);

export function locked(action, file = root) {
  const fd = fs.openSync(file, 'r');
  try {
    // The supervisor can be publishing the repeat while the role command
    // starts. Serialize the state reads too, never replay an action on EBUSY.
    const deadline = performance.now() + 2500;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!tryDescriptorLock(fd, { exclusive: true })) {
      need(performance.now() < deadline, 'проба занята');
      Atomics.wait(wait, 0, 0, 30);
    }
    return action();
  } finally { fs.closeSync(fd); }
}

function directory(dir) {
  if (dir !== home) {
    need(dir.startsWith(home + '/'), 'путь вне HOME');
    directory(path.dirname(dir));
  }
  if (stat(dir)) need(stat(dir).isDirectory() && fs.realpathSync(dir) === dir, 'подмена папки');
}

function session({ claude, workbench, cwd }, binding, configDir) {
  need([claude, workbench].every(id => typeof id === 'string' && /^[\w-]+$/.test(id)), 'нужны оба ID');
  selectProduct({ mode: 'probe', products: [{ binding }] }, cwd);
  const file = sessionTranscript(claude, cwd, { CLAUDE_CONFIG_DIR: configDir });
  need(file, 'нет журнала чата');
  const source = read(file);
  const rows = records(source);
  timeline(rows, claude, cwd);
  const started = Date.parse(rows.find(row => row.timestamp)?.timestamp);
  need(started < Date.now() && source.endsWith('\n'), 'чат ещё не подготовлен');
  return { claude, workbench, cwd, started, file, length: source.length, hash: sha(source) };
}

const records = source => source.split('\n').filter(Boolean).map(line => JSON.parse(line));
export function history(chat, stop) {
  const source = read(chat.file);
  need(sha(source.slice(0, chat.length)) === chat.hash, 'изменена история чата');
  const delta = [];
  let cursor = chat.length;
  while (cursor < source.length) {
    const end = source.indexOf('\n', cursor);
    if (end < 0) throw Object.assign(new Error('журнал ещё записывается'), { pending: true });
    const line = source.slice(cursor, end);
    cursor = end + 1;
    if (!line) continue;
    const row = JSON.parse(line);
    delta.push(row);
    if (stop?.(row)) break;
  }
  const main = timeline([...records(source.slice(0, chat.length)), ...delta], chat.claude, chat.cwd);
  return { main, delta };
}

// Render just two read-only definitions from the actual probe routes. The
// namespace in the install journal is private even for the same pack version.
function pair(binding, installation, profile, connectors) {
  const hookRoot = path.join(root, 'hooks');
  const bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, hookRoot, mode: 'probe', connectors });
  // An empty first product segment keeps the pair out of wbName() even
  // when another chat refreshes its catalog during compaction.
  const namespace = '-trial';
  bundle.fingerprint = sha(bundle.fingerprint + installation);
  bundle.hook.path = path.join(hookRoot, bundle.fingerprint, 'stage-helper-hook.mjs');
  const prefix = rolePrefix(namespace, bundle.fingerprint);
  const roles = {};
  const hook = bundle.hook;
  hook.bytes = `import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
try {
  const file = ${JSON.stringify(script)};
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== '${sha(read(script))}') throw Error();
  const { roleGuard } = await import(pathToFileURL(file));
  await roleGuard(process.argv[2], JSON.parse(readFileSync(0, 'utf8')));
} catch (error) {
  const reason = error.pending === true ? 'Не дождались записи в журнале.'
    : error.code === 'PROBE_ADOPTION' ? 'Принятие не подтверждено или чат прерван.'
    : error instanceof SyntaxError ? 'Не удалось прочитать данные проверки.'
    : 'Проверка вызова или роли отклонена.';
  console.error('Не подтверждена роль пробы.', reason);
  process.exitCode = 2;
}
`;
  hook.sha256 = sha(hook.bytes);
  const scoutRoute = agentRoute({ role: 'scout', host: 'claude-code', file: path.join(binding.productRoot, CONFIG_FILE) });
  const trialScout = {
    ...bundle.roles.handoff, role: 'scout', model: scoutRoute.model, effort: scoutRoute.effort, helpers: [],
    bytes: renderAgentDefinition(bundle.roles.handoff.bytes
      .replace('— handoff', '— handoff-linear-scout')
      .replace(/\nДоступные помощники: [^\n]*/u, ''), scoutRoute),
  };
  for (const id of ['handoff-linear-scout', 'handoff']) {
    const origin = id === 'handoff-linear-scout' ? trialScout : bundle.roles[id];
    const name = prefix + id;
    const helpers = id === 'handoff' ? [roles['handoff-linear-scout'].name] : [];
    const hooks = { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command',
      command: 'node ' + quote(hook.path) + ' ' + name + ' || exit 2' }] }] };
    const withHooks = /^hooks: .*$/m.test(origin.bytes)
      ? origin.bytes.replace(/^hooks: .*$/m, () => 'hooks: ' + JSON.stringify(hooks))
      : origin.bytes.replace(/\n---\n/, () => '\nhooks: ' + JSON.stringify(hooks) + '\n---\n');
    const bytes = withHooks.replace('name: ' + origin.name, 'name: ' + name)
      .replace(/Доступные помощники: .*/u, 'Доступные помощники: ' + helpers.join(', ')) +
      '\nВерсия ' + bundle.version + '. Сверь ' + target.project + ' и ' + target.projectId + '.' +
      (helpers.length ? ' После собственного чтения вызови один раз ' + helpers[0] + ' с той же целью (без run_in_background: true). Дождись ответа.' : '') + '\n';
    roles[id] = { ...origin, name, helpers, bytes, sha256: sha(bytes) };
  }
  return { ...bundle, namespace, roles };
}

export function context(m, started, main = history(m.test).main) {
  const { test, bundle } = m;
  return { client: 'claude', session: test.claude, cwd: test.cwd, configDir: m.profile, bundle, started, main,
    agents: path.join(path.dirname(test.file), test.claude, 'subagents') };
}

export function verifyCandidate(m) {
  const selected = json(pointer);
  need(m.profile === sessionDirectory(home, m.profile) && m.pack === pack &&
    selected.claude === m.test.claude && selected.workbench === m.test.workbench &&
    selected.installation === m.installation && selected.path === candidate &&
    isDeepStrictEqual(json(location.file), m.ready), 'другой кандидат');
  for (const [file, hash] of Object.entries(m.files)) need(sha(read(file)) === hash, 'изменился файл кандидата');
  need(sha(read(proof)) === sha(read(path.join(pack, 'scripts/workbench-transition-proof.mjs'))) &&
    read(versionFile).trim() === m.version, 'другая проверка кандидата');
  return import(path.join(selected.path, 'workbench-transition-proof.mjs'));
}

function active(m, current) {
  atomicJson(pointer, { path: current, claude: m.test.claude, workbench: m.test.workbench, installation: m.installation });
  const selected = json(pointer);
  const { main } = history(m.test);
  const call = main.events.find(e => e.id === m.oldCall);
  need(call && selected.claude === m.test.claude && selected.workbench === m.test.workbench &&
    sha(read(condition)) === m.files[condition], 'не совпала привязка старой проверки');
  const result = spawnSync('/bin/sh', [condition], { env: { pack: m.installed, current: selected.path },
    cwd: m.test.cwd, encoding: 'utf8' });
  need(result.status === (current === m.installed ? 0 : 1) && !result.stderr, 'старое условие не доказано');
  return { ...selected, pack: m.installed, call: call.id, exit: result.status, sha256: m.files[condition] };
}

function entries(m, revision) {
  const hook = { type: 'command', command: process.execPath, args: [script, 'hook', m.installation] };
  return {
    ConfigChange: { matcher: 'user_settings', hooks: [{ ...hook, args: [...hook.args, String(revision)], asyncRewake: true }] },
    PreToolUse: { matcher: '.*', hooks: [hook] },
  };
}

const currentSettings = file => stat(file) ? read(file) : null;
// Recoverable even if the controller died and the supervisor had no IPC.
const claimPrefix = 'settings.json.mono-transition-' + sha(pack) + '.';
export function retainedSettings(dir) {
  const targetDir = dir ?? resolveProfile().dir;
  if (!stat(targetDir)?.isDirectory()) return [];
  return fs.readdirSync(targetDir).filter(name => name.startsWith(claimPrefix) &&
    /^[0-9a-f-]{36}\.tmp\.prior$/.test(name.slice(claimPrefix.length))).map(name => path.join(targetDir, name));
}

// A ConfigChange does not identify the edit that queued it. Require an
// uninterrupted sequence of our own files, including same-byte saves.
function stamp(file, bytes) {
  const info = fs.lstatSync(file, { bigint: true });
  return sha([info.dev, info.ino, info.birthtimeNs, info.mtimeNs, sha(bytes)].join(':'));
}
export function unchangedSettings(m, s) {
  const bytes = currentSettings(m.settings);
  return bytes !== null && stamp(m.settings, bytes) === s.settingsStamp;
}
// An editor may have opened the previous inode before rename, even if
// it has not truncated or written yet. Retain its private name until the
// writer closes. Our read descriptor is the positive control for lsof.
function settledBytes(claimed) {
  const fd = fs.openSync(claimed, 'r');
  const deadline = performance.now() + 2000;
  try {
    for (;;) {
      const scan = spawnSync(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
        ['-nP', '-Fapf', '--', claimed], { encoding: 'utf8', timeout: 15000 });
      const lines = scan.stdout?.split('\n') ?? [];
      need(scan.status === 0 && lines.includes('p' + process.pid) && lines.includes('f' + fd) &&
        lines.includes('ar'), 'не удалось проверить запись настроек: ' + claimed);
      if (lines.filter(line => line.startsWith('f')).length === lines.filter(line => line === 'ar').length)
        return read(claimed);
      need(performance.now() < deadline, 'файл ещё открыт для записи: ' + claimed);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  } finally { fs.closeSync(fd); }
}

function releaseClaim(m, claimed, prior, next, recover) {
  const latest = settledBytes(claimed);
  if (latest !== prior) {
    if (!recover || currentSettings(m.settings) !== next) throw new Error('сохранена параллельная правка: ' + claimed);
    const doc = JSON.parse(latest);
    need(doc && typeof doc === 'object' && !Array.isArray(doc), 'неполная правка настроек: ' + claimed);
    replaceSettings(m, next, latest, false);
  }
  fs.unlinkSync(claimed);
  need(latest === prior, 'параллельная правка настроек');
}

function replaceSettings(m, prior, next, recover = true, expected, captureClock = false) {
  const tmp = path.join(m.profile, claimPrefix + randomUUID() + '.tmp');
  const claimed = tmp + '.prior';
  let created = false;
  try {
    if (next !== null) {
      const fd = fs.openSync(tmp, 'wx', stat(m.settings)?.mode ?? 0o600);
      created = true;
      try { fs.writeFileSync(fd, next); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    }
    const settingsStamp = created && stamp(tmp, next);
    let publishedClock = null;
    // For readyAt ('before'), capture the U2 clock strictly before publishing
    // settings.json so neither sysctl nor lsof latency can shift readyAt forward.
    if (captureClock === 'before') {
      try { publishedClock = readClock(); } catch { /* caller falls back to pre-edit reading */ }
    }
    // Compare the file we actually moved, then publish without replacement.
    // A racing save at settings.json always wins. Never unlink that path.
    if (prior !== null) {
      fs.renameSync(m.settings, claimed);
      try {
        need(read(claimed) === prior && (!expected || stamp(claimed, prior) === expected),
          'параллельная правка настроек');
        if (created) fs.linkSync(tmp, m.settings);
      } catch (error) {
        if (!stat(m.settings)) {
          fs.linkSync(claimed, m.settings);
          fs.unlinkSync(claimed);
        } else releaseClaim(m, claimed, prior, next, false);
        throw error;
      }
    } else if (created) fs.linkSync(tmp, m.settings);
    const publishedAt = performance.timeOrigin + performance.now();
    if (captureClock === 'after') {
      try { publishedClock = readClock(); } catch { /* caller falls back to pre-edit reading */ }
    }
    if (prior !== null) releaseClaim(m, claimed, prior, next, recover);
    need(currentSettings(m.settings) === next && (!created || stamp(m.settings, next) === settingsStamp),
      'параллельная правка настроек');
    return { publishedAt, publishedClock, settingsStamp };
  } finally {
    if (created && stat(tmp)) fs.unlinkSync(tmp);
  }
}

export function edit(m, s, { captureClock = false } = {}) {
  const { revision, settingsStamp } = s;
  const prior = currentSettings(m.settings);
  if (revision) need(prior !== null && stamp(m.settings, prior) === settingsStamp, 'параллельная правка настроек');
  const doc = JSON.parse(prior ?? '{}');
  need(doc && typeof doc === 'object' && !Array.isArray(doc), 'неверный формат настроек');
  doc.hooks ??= {};
  need(typeof doc.hooks === 'object' && !Array.isArray(doc.hooks), 'неверный формат hooks');
  for (const [event, record] of Object.entries(entries(m, revision))) {
    const list = doc.hooks[event] ??= [];
    need(Array.isArray(list), 'неверный список обработчиков');
    if (revision === 0) list.push(record);
    else {
      const old = entries(m, revision - 1)[event];
      const index = list.findIndex(item => isDeepStrictEqual(item, old));
      need(index >= 0, 'запись пробы изменилась');
      list[index] = record;
    }
  }
  const next = JSON.stringify(doc, null, 2) + '\n';
  if (revision === 0) atomicJson(backup, prior);
  const published = replaceSettings(m, prior, next, true, settingsStamp, captureClock);
  s.settingsStamp = published.settingsStamp;
  return { publishedAt: published.publishedAt, publishedClock: published.publishedClock };
}

function restoreSettings(m) {
  const prior = currentSettings(m.settings);
  if (prior === null || !stat(backup)) return;
  const doc = JSON.parse(prior);
  const bytes = JSON.parse(read(backup));
  const original = JSON.parse(bytes ?? '{}');
  let changed = false;
  for (const event of ['ConfigChange', 'PreToolUse']) {
    const list = doc.hooks?.[event];
    if (!Array.isArray(list)) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const group = list[i];
      if (!Array.isArray(group?.hooks)) continue;
      const retained = group.hooks.filter(h => !m.entries.some(pair => {
        const own = pair[event].hooks[0];
        return h?.command === own.command && isDeepStrictEqual(h.args, own.args);
      }));
      if (retained.length === group.hooks.length) continue;
      changed = true;
      if (retained.length) group.hooks = retained;
      else list.splice(i, 1);
    }
    if (!list.length && !original.hooks?.[event]) delete doc.hooks[event];
  }
  if (!changed) return;
  if (!original.hooks && !Object.keys(doc.hooks).length) delete doc.hooks;
  replaceSettings(m, prior, isDeepStrictEqual(doc, original) ? bytes : JSON.stringify(doc, null, 2) + '\n');
}

export function prepare(input) {
  const { name: selectedProfile, dir: configDir } = resolveProfile(input.profile);
  const settings = path.join(configDir, 'settings.json');
  verifyClockBeforePause();
  const binding = registrations(input.registry, 'probe').find(b => b.product === 'mono-agent-workflow');
  need(binding?.repository === 'darkdepot/mono' && binding.teamKey === 'MONO' &&
    binding.workspace === 'darkdepot' && isDeepStrictEqual(binding.probe, target), 'нужна регистрация Mono P-MONO-414');
  const test = session(input.test, binding, configDir);
  const control = session(input.control, binding, configDir);
  need(test.claude !== control.claude && test.workbench !== control.workbench, 'нужны два чата');
  const { installed } = input;
  need(installed !== pack && fs.realpathSync(installed) === installed, 'нужен путь установленного выпуска');
  const { main } = history(test);
  const installScript = path.join(installed, 'scripts/workbench-install.mjs');
  const resolveAllowed = new Set([
    ...commandForms(installScript),
    'node "' + installScript.replaceAll('"', '\\"') + '"',
  ]);
  const calls = main.events.filter(e => e.name === 'Bash' && resolveAllowed.has(e.input?.command));
  const reply = main.events.find(e => e.tool_use_id === calls[0]?.id && e.type === 'tool_result');
  const body = reply?.content;
  const result = typeof body === 'string' ? body : body?.length === 1 ? body[0].text : null;
  need(calls.length === 1 && reply && !reply.is_error && result?.trim() === installed &&
    main.events.indexOf(reply) > main.events.indexOf(calls[0]), 'нет результата прежней команды в тестовом чате');
  // The installed resolver has no probe mode. Copy only its caller's actual
  // equality check, verbatim. Never execute arbitrary Markdown as a shell.
  const source = read(path.join(installed, 'references/workbench.md'));
  const lines = source.split('\n');
  const previous = lines.indexOf('current=$(node "$pack/scripts/workbench-install.mjs") || exit 1');
  const check = lines[previous + 1];
  need(previous >= 0 && check === 'test "$current" = "$pack" || exit 1', 'в выпуске нет прежней проверки');
  const pinned = { dir: configDir, name: selectedProfile };
  pinAgents(pinned);
  need(pinned.agents === path.join(configDir, 'agents') && pinned.identity, 'нужна отдельная папка агентов профиля ' + selectedProfile);
  const connectors = detectConnectors(home, configDir);
  const installation = randomUUID();
  const bundle = pair(binding, installation, selectedProfile, connectors);
  const { hook, roles, version, fingerprint, namespace } = bundle;
  const ready = {
    mode: 'probe',
    packRoot: pack,
    packRoots: { [selectedProfile]: candidate },
    connectors: { [selectedProfile]: connectors },
    version,
    products: [{ binding: { product: namespace }, profiles: { [selectedProfile]: fingerprint } }],
  };
  const roleMark = randomBytes(24).toString('hex');
  const listFile = path.join(candidate, 'list-' + selectedProfile + '-' + sha(test.claude + ':' + installation).slice(0, 16) + '.md');
  const roleRecordFile = path.join(candidate, 'role-' + roleMark + '.md');
  const command = 'node ' + quote(script);
  const listText = [
    'Приватная проба Mono.',
    'version: ' + version,
    'installation: ' + installation,
    'profile: ' + selectedProfile,
    'session: ' + test.claude,
    '',
    'Для принятия публикации используй только чтение (без Bash и без записей):',
    '1. Прочитай целиком одним вызовом Read (без offset и limit) файл правил:',
    rules,
    '2. Следуй инструкциям из прочитанного файла правил по порядку.',
    'Весь ход молчи, без видимого текста владельцу.',
  ].join('\n') + '\n';
  const rulesText = [
    'Только приватная проверка Mono. Рабочие команды и записи запрещены.',
    'Выполняй шаги строго по одному, не запускай несколько вызовов инструментов в одном ответе.',
    '1. Для завершения принятия прочитай целиком одним вызовом Read (без offset и limit) запись проверяемой роли:',
    roleRecordFile,
    'Для принятия не вызывай Bash и не пиши файлы.',
    '2. Сразу после чтения записи роли выполни ToolSearch с query "select:mcp__linear__RetrieveEntities", затем отдельно прочитай проект ' + target.project + '.',
    'Сверь uuid ' + target.projectId + ', команду ' + binding.teamId + ' и пространство darkdepot.',
    '3. Получив ответ, выполни Bash ' + command + ' order и передай полученное поле prompt без изменений в Agent с указанным subagent_type (без model, effort и без run_in_background: true). Дождись возврата результата.',
    '4. Дождавшись возврата пары, в этом же ходе выполни по очереди Bash ' + command + ' hold и Bash ' + command + ' check.',
    '5. Выполни инструкцию из ожидаемого отказа. После результата seen заверши ход только строкой <!-- linear:status:quiet -->.',
    'Не пиши видимый текст ни между вызовами, ни в конце. Не сообщай о версии, переходе или результате.',
  ].join('\n') + '\n';
  const handoffRole = roles.handoff;
  const scoutRole = roles['handoff-linear-scout'];
  const roleRecordText = [
    'Запись проверяемой роли публикации Mono.',
    'version: ' + version,
    'installation: ' + installation,
    'profile: ' + selectedProfile,
    'session: ' + test.claude,
    'mark: ' + roleMark,
    'handoff: ' + handoffRole.name + ' (' + handoffRole.model + ', ' + handoffRole.effort + ', sha256=' + handoffRole.sha256 + ')',
    'scout: ' + scoutRole.name + ' (' + scoutRole.model + ', ' + scoutRole.effort + ', sha256=' + scoutRole.sha256 + ')',
    'target: ' + target.project + ' (' + target.projectId + ')',
  ].join('\n') + '\n';
  const module = read(path.join(pack, 'scripts/workbench-transition-proof.mjs'));
  const files = {
    [listFile]: sha(listText),
    [rules]: sha(rulesText),
    [roleRecordFile]: sha(roleRecordText),
    [condition]: sha(check + '\n'),
    [proof]: sha(module),
    [versionFile]: sha(version + '\n'),
    [script]: sha(read(script)),
    [import.meta.filename]: sha(read(import.meta.filename)),
    [hook.path]: hook.sha256,
  };
  for (const role of Object.values(roles)) files[path.join(pinned.agents, role.name + '.md')] = role.sha256;
  const u4 = {
    list: { file: listFile, sha256: files[listFile] },
    rules: [{ file: rules, sha256: files[rules] }],
    role: { file: roleRecordFile, sha256: files[roleRecordFile] },
  };
  const beforeChecksums = checksumsFor(settings);
  const m = {
    installation, test, control, installed, oldCall: calls[0].id,
    profile: configDir, profileName: selectedProfile, pack, bundle, ready,
    version, u4, files, command, script,
    expires: Date.now() + 10 * 60_000, settings, backup, pointer, state, entries: [],
  };
  m.entries = Array.from({ length: 7 }, (_, i) => entries(m, i));
  directory(root);
  durableDirectory(probeRoot);
  fs.mkdirSync(root, { mode: 0o700 });
  try {
    atomicJson(manifest, m);
    fs.mkdirSync(candidate, { mode: 0o700 });
    fs.writeFileSync(proof, module, { flag: 'wx', mode: 0o400 });
    fs.writeFileSync(versionFile, version + '\n', { flag: 'wx', mode: 0o400 });
    fs.writeFileSync(condition, check + '\n', { flag: 'wx', mode: 0o400 });
    // Refuse before installing anything if open writers cannot be checked.
    settledBytes(condition);
    fs.writeFileSync(listFile, listText, { flag: 'wx', mode: 0o400 });
    fs.writeFileSync(rules, rulesText, { flag: 'wx', mode: 0o400 });
    fs.writeFileSync(roleRecordFile, roleRecordText, { flag: 'wx', mode: 0o400 });
    fs.chmodSync(candidate, 0o500);
    publishProbe(location, [{ bundle, configDir, pinned, agents: pinned.agents, cwd: test.cwd }], ready);
    const before = active(m, installed);
    const pairBefore = [];
    for (const { name, sha256 } of Object.values(roles)) {
      const { role, file } = uniqueDefinition(context(m, test.started, main), name);
      need(role.sha256 === sha256 && file === path.join(pinned.agents, name + '.md'), 'роль не совпала со сборкой');
      pairBefore.push({ name, file, sha256: role.sha256 });
    }
    need(pairBefore.length === 2, 'нет пары ролей');
    save({ installation, before, pairBefore, wakes: [], guards: {}, revision: 0, clockFailures: 0, beforeChecksums });
    return {
      prepared: installation,
      profile: { name: selectedProfile, dir: configDir },
      before,
      pairBefore,
      beforeChecksums,
      expires: m.expires,
    };
  } catch (error) { cleanup(undefined, configDir); throw error; }
}

export function switchCandidate(m) {
  const preClock = verifyClockBeforePause();
  const s = progress();
  need(!s.after && !history(m.test).delta.length, 'тестовый чат не молчит');
  s.after = active(m, candidate);
  const published = edit(m, s, { captureClock: 'after' });
  const installedClock = published.publishedClock ?? preClock;
  s.installedAt = Date.now();
  s.installedClock = installedClock;
  s.lastClock = installedClock;
  save(s);
}

export function cleanup(installation, profileHint) {
  directory(root);
  if (!stat(root)) return;
  let registrationError;
  locked(() => {
    if (!exists()) return;
    const m = load();
    if (installation && m.installation !== installation) return;
    const expectedDir = sessionDirectory(home, profileHint ?? m.profile);
    need(m.pack === pack && m.profile === expectedDir && m.settings === path.join(m.profile, 'settings.json'), 'другая проба');
    try { restoreSettings(m); } catch { /* retry under the manifest lock after removing the roles */ }
    publishProbe(location);
    if (stat(candidate)) {
      directory(candidate);
      fs.chmodSync(candidate, 0o700);
    }
    const candidateFiles = [
      m.u4?.list?.file,
      ...(m.u4?.rules ?? []).map(r => r.file),
      m.u4?.role?.file,
      rules, proof, versionFile, condition, pointer,
    ].filter(Boolean);
    for (const file of new Set(candidateFiles)) fs.rmSync(file, { force: true });
    for (const dir of [candidate, path.join(root, 'hooks', m.bundle.fingerprint), path.join(root, 'hooks'), path.join(root, 'workbench')]) {
      directory(dir);
      if (stat(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
    // An editor can save its old snapshot while the installer removes
    // definitions. Reconcile it before retiring the cleanup manifest.
    locked(() => {
      registrationError = registrationFailure(m.installation);
      restoreSettings(m);
      for (const file of [failure, verifyTimeoutFile, state, backup]) fs.rmSync(file, { force: true });
      fs.unlinkSync(manifest);
    }, manifest);
  });
  if (!fs.readdirSync(root).length) fs.rmdirSync(root);
  return registrationError;
}
