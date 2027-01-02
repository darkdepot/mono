#!/usr/bin/env node
// Thin transition shim (MONO-1545): keeps the legacy `pack-update.mjs enqueue|status` CLI contract
// working for 0.114.0/0.115.0 deploy and remote updates while delegating installation to `bin/mono install`.
// Does not write or delete anything under workbench/, operations/, op/, landing/install/, or releases/bindings/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { monoHome } from './mono-home.mjs';

const PACK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_MONO = path.join(PACK_ROOT, 'bin', 'mono');
const TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT_RE = /^[a-f0-9]{40}$/i;
const OWN_COPY_ENV = 'MONO_UPDATE_OWN_COPY';
const MACHINES_STATUS_FILE = '.machines-status.json';
const REQUESTS_DIR = '.pack-update-requests';

const VALUE_FLAGS = new Map([
  ['--tag', 'tag'],
  ['--commit', 'commit'],
  ['--repo', 'repo'],
  ['--source', 'source'],
  ['--root', 'root'],
  ['--products-root', 'productsRoot'],
  ['--config', 'config'],
  ['--issue', 'issue'],
  ['--ship-certificate', 'shipCertificate'],
  ['--codex-home', 'codexHome'],
  ['--request-id', 'requestId'],
  ['--mono-home', 'monoHome'],
  ['--base-url', 'baseUrl'],
]);
const REPEAT_FLAGS = new Map([
  ['--profile', 'profiles'],
  ['--remove-place', 'removePlaces'],
  ['--watcher-config', 'watcherConfigs'],
]);
const BOOL_FLAGS = new Map([
  ['--antigravity', 'antigravity'],
  ['--detached', 'detached'],
  ['--breaking', 'breaking'],
  ['--wave', 'wave'],
  ['--codex-incompatible-with-prior', 'codexIncompatibleWithPrior'],
]);

const statSafe = file => fs.lstatSync(file, { throwIfNoEntry: false });
const readRegularJson = file => {
  const st = statSafe(file);
  if (!st?.isFile()) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};
const writeAtomicJsonPrivate = (file, value) => {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
};
const safeRequestFileName = requestId => {
  const cleaned = String(requestId ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned ? cleaned.slice(0, 120) : 'request';
};
const resolveMonoHome = (home, explicit, env) => {
  if (explicit) return path.resolve(explicit);
  if (env?.MONO_HOME?.trim()) return path.resolve(env.MONO_HOME.trim());
  return monoHome(path.resolve(home));
};
const canonicalPlacePath = raw => {
  const resolved = path.resolve(raw);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
};
const readSelectedPointer = (home, explicitMonoHome, env) => {
  const mh = resolveMonoHome(home, explicitMonoHome, env);
  const pointerPath = path.join(mh, 'releases', 'current.json');
  const cur = readRegularJson(pointerPath);
  if (!cur || cur.schema !== 1 || !COMMIT_RE.test(cur.commit ?? '') || typeof cur.packRoot !== 'string' || !path.isAbsolute(cur.packRoot)) {
    return { monoHomeDir: mh, pointerPath, current: null, selected: null };
  }
  const version = typeof cur.version === 'string' && SEMVER_RE.test(cur.version) ? cur.version : null;
  const tag = typeof cur.tag === 'string' && TAG_RE.test(cur.tag) ? cur.tag : (version ? `v${version}` : null);
  return { monoHomeDir: mh, pointerPath, current: cur, selected: tag ? { tag, commit: cur.commit.toLowerCase() } : null };
};

export function parsePackUpdateArgs(argv = []) {
  const opts = { profiles: [], removePlaces: [], watcherConfigs: [] };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : null;
    if (BOOL_FLAGS.has(flag)) { opts[BOOL_FLAGS.get(flag)] = true; continue; }
    const nextVal = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`не указано значение для ${flag}`);
      return argv[++i];
    };
    if (VALUE_FLAGS.has(flag)) { opts[VALUE_FLAGS.get(flag)] = nextVal(); continue; }
    if (REPEAT_FLAGS.has(flag)) { opts[REPEAT_FLAGS.get(flag)].push(nextVal()); continue; }
    throw new Error(`неизвестный параметр: ${flag}`);
  }
  return opts;
}

export function formatUpdateSummary(status) {
  if (!status) return 'обновление не найдено';
  const ver = status.version ?? status.tag ?? '?';
  if (status.state === 'active') {
    const notes = [];
    if (status.codexDeferred === true) {
      const codexVer = status.codexActualVersion ?? status.hosts?.codex?.version;
      notes.push(`Codex отложен${codexVer ? `, остаётся на ${codexVer}` : ''}`);
    } else if (status.codexDeferredReason) notes.push(status.codexDeferredReason);
    return `Mono обновлён до ${ver}${notes.length ? ` (${notes.join('; ')})` : ''}${status.monoHomeNote ? `. ${status.monoHomeNote}` : ''}`;
  }
  const reason = status.reason ?? status.launchError;
  if (status.state === 'rolled-back') return `Обновление Mono до ${ver} откатилось${reason ? `: ${reason}` : ''}`;
  if (status.state === 'interrupted') return `Обновление Mono до ${ver} прервано${reason ? `: ${reason}` : ''}`;
  if (status.state === 'unknown') return `Состояние обновления Mono ${ver} неизвестно${reason ? `: ${reason}` : ''}`;
  return `Обновление Mono до ${ver}: ${status.state}${reason ? ` (${reason})` : ''}`;
}

function normalizeTargetVersion(tag) {
  if (!tag) {
    const v = fs.readFileSync(path.join(PACK_ROOT, 'VERSION'), 'utf8').trim();
    if (!SEMVER_RE.test(v)) throw new Error(`неверный формат VERSION: ${v}`);
    return v;
  }
  const m = TAG_RE.exec(String(tag).trim());
  if (m) return m[1];
  if (SEMVER_RE.test(String(tag).trim())) return String(tag).trim();
  throw new Error('нужен тег выпуска формата v<VERSION>');
}

function parseLastJsonLine(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* scan upward */ }
  }
  return null;
}

function inspectClaudeProfile(dir, expected) {
  const canon = canonicalPlacePath(dir);
  const st = statSafe(canon);
  if (!st?.isDirectory()) {
    return { kind: 'claude', place: canon, expected, actual: '', verified: false, reason: 'каталог профиля недоступен' };
  }
  const reg = readRegularJson(path.join(canon, 'plugins', 'installed_plugins.json'));
  const items = Array.isArray(reg?.plugins?.['mono@mono-marketplace']) ? reg.plugins['mono@mono-marketplace'] : [];
  const userItem = items.find(it => it && typeof it === 'object' && !it.projectPath && (it.scope ?? 'user') === 'user');
  const regVer = typeof userItem?.version === 'string' ? userItem.version : '';
  const diskVer = typeof userItem?.installPath === 'string' && path.isAbsolute(userItem.installPath) && fs.existsSync(path.join(userItem.installPath, 'VERSION'))
    ? fs.readFileSync(path.join(userItem.installPath, 'VERSION'), 'utf8').trim()
    : '';
  const actual = diskVer || regVer;
  const verified = Boolean(userItem && regVer === expected && diskVer === expected);
  return { kind: 'claude', place: canon, expected, actual, verified };
}

function inspectPlaces({ home, env, current, pointerPath, codexHome, profiles = [] }) {
  const expected = current.version;
  const places = [];
  const claudeDirs = new Set();
  const realHome = fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home);
  try {
    for (const entry of fs.readdirSync(realHome, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.startsWith('.claude')) continue;
      const full = path.join(realHome, entry.name);
      if (fs.existsSync(path.join(full, 'plugins', 'installed_plugins.json'))) {
        claudeDirs.add(canonicalPlacePath(full));
      }
    }
  } catch { /* ignore */ }
  if (env?.CLAUDE_CONFIG_DIR) {
    const resolved = canonicalPlacePath(env.CLAUDE_CONFIG_DIR);
    if (fs.existsSync(path.join(resolved, 'plugins', 'installed_plugins.json'))) {
      claudeDirs.add(resolved);
    }
  }
  for (const extra of profiles.filter(Boolean)) {
    claudeDirs.add(canonicalPlacePath(extra));
  }
  for (const dir of claudeDirs) {
    places.push(inspectClaudeProfile(dir, expected));
  }

  const resolvedCodex = path.resolve(codexHome || env?.CODEX_HOME || path.join(realHome, '.codex'));
  const skillFile = path.join(resolvedCodex, 'skills', 'mono-entry', 'SKILL.md');
  if (fs.existsSync(skillFile)) {
    const skillText = fs.readFileSync(skillFile, 'utf8');
    const packVer = fs.existsSync(path.join(current.packRoot, 'VERSION'))
      ? fs.readFileSync(path.join(current.packRoot, 'VERSION'), 'utf8').trim()
      : '';
    const entryOk = skillText.includes('name: mono-entry') && skillText.includes('current.json') && skillText.includes('MONO_BOUND_PACK_ROOT');
    places.push({
      kind: 'codex',
      place: fs.existsSync(resolvedCodex) ? fs.realpathSync(resolvedCodex) : resolvedCodex,
      expected,
      actual: packVer,
      verified: Boolean(entryOk && packVer === expected && (skillText.includes(pointerPath) || skillText.includes('current.json'))),
    });
  }

  const agyDir = path.join(realHome, '.gemini', 'config', 'plugins', 'mono');
  if (fs.existsSync(agyDir)) {
    const agyVer = fs.existsSync(path.join(agyDir, 'VERSION')) ? fs.readFileSync(path.join(agyDir, 'VERSION'), 'utf8').trim() : '';
    places.push({ kind: 'antigravity', place: agyDir, expected, actual: agyVer, verified: agyVer === expected });
  }
  return places;
}

function readConfiguredMachines(monoHomeDir, env) {
  if (env?.MONO_UPDATE_THIS_MACHINE_ONLY?.trim()) return { configured: false, invalid: false, specs: [] };
  const file = path.join(monoHomeDir, 'machines.json');
  const st = statSafe(file);
  if (!st) return { configured: false, invalid: false, specs: [] };
  if (!st.isFile()) return { configured: true, invalid: true, specs: [], error: 'machines.json не является обычным файлом' };
  const parsed = readRegularJson(file);
  if (!Array.isArray(parsed)) return { configured: true, invalid: true, specs: [], error: 'machines.json повреждён' };
  const specs = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || typeof item.ssh !== 'string' || !item.ssh.trim()) {
      return { configured: true, invalid: true, specs: [], error: 'machines.json содержит некорректную запись' };
    }
    specs.push({ ssh: item.ssh });
  }
  return { configured: specs.length > 0, invalid: false, specs };
}

const isMachineOk = (m, expectedVersion = null, expectedOutcome = 'installed') => Boolean(
  m
  && typeof m === 'object'
  && m.ok !== false
  && (!m.outcome || m.outcome === expectedOutcome)
  && (!m.state || m.state === 'active')
  && (!expectedVersion || !m.version || m.version === expectedVersion)
  && (!Array.isArray(m.places) || m.places.every(p => p && p.verified === true)),
);

const machinesAllOk = (machines, expectedVersion = null, expectedOutcome = 'installed') => (
  Array.isArray(machines) && machines.every(m => isMachineOk(m, expectedVersion, expectedOutcome))
);

const describeBadPlaces = (places, version) => {
  const bad = places.filter(p => !p || p.verified !== true);
  if (bad.length === 0) return '';
  return `не все места соответствуют версии ${version}: ${bad.map(p => `${p.kind} (${p.place}): ${p.reason || p.actual || 'не подтверждено'}`).join('; ')}`;
};

function evaluateMachinesStatus(monoHomeDir, env, current) {
  const cfg = readConfiguredMachines(monoHomeDir, env);
  if (!cfg.configured) return { status: 'none', machines: [], reason: '' };
  const retryHint = `повторите \`mono install ${current.version}\``;
  if (cfg.invalid) {
    return { status: 'unknown', machines: [], reason: `итог установки на другие компьютеры неизвестен (${cfg.error}); ${retryHint}` };
  }
  const statusFile = path.join(monoHomeDir, 'releases', MACHINES_STATUS_FILE);
  const saved = readRegularJson(statusFile);
  if (!saved || saved.schema !== 1 || !Array.isArray(saved.machines)) {
    const unknownRows = cfg.specs.map(s => ({ name: s.ssh, outcome: 'unknown', version: '', places: [], reason: 'итог установки не сохранён' }));
    return {
      status: 'unknown',
      machines: unknownRows,
      reason: `итог установки на другие компьютеры для версии ${current.version} неизвестен (запись отсутствует или повреждена); ${retryHint}`,
    };
  }
  const commitMatches = typeof saved.commit === 'string' && saved.commit.toLowerCase() === current.commit.toLowerCase();
  if (saved.version !== current.version || !commitMatches) {
    const unknownRows = cfg.specs.map(s => ({ name: s.ssh, outcome: 'unknown', version: '', places: [], reason: `итог сохранён для другой версии (${saved.version || '?'})` }));
    return {
      status: 'unknown',
      machines: unknownRows,
      reason: `итог установки на другие компьютеры для версии ${current.version} неизвестен (сохранён итог для ${saved.version || '?'}); ${retryHint}`,
    };
  }
  const byName = new Map();
  for (const row of saved.machines) {
    if (row && typeof row.name === 'string') byName.set(row.name, row);
  }
  const missing = cfg.specs.filter(s => !byName.has(s.ssh));
  if (missing.length > 0) {
    const rows = cfg.specs.map(s => byName.get(s.ssh) ?? { name: s.ssh, outcome: 'unknown', version: '', places: [], reason: 'нет итога для этого компьютера' });
    return {
      status: 'unknown',
      machines: rows,
      reason: `итог установки на другие компьютеры для версии ${current.version} неполный (нет данных для ${missing.map(m => m.ssh).join(', ')}); ${retryHint}`,
    };
  }
  const expectedOutcome = saved.action === 'rollback' ? 'rolled-back' : 'installed';
  const relevant = cfg.specs.map(s => byName.get(s.ssh));
  const failed = relevant.filter(m => !isMachineOk(m, current.version, expectedOutcome));
  if (failed.length > 0) {
    const detail = failed.map(m => `${m.name || '?'}: ${m.reason || m.outcome || 'ошибка'}`).join('; ');
    return { status: 'failed', machines: relevant, reason: `не все компьютеры обновлены: ${detail}` };
  }
  return { status: 'ok', machines: relevant, reason: '' };
}

const MAX_REQUEST_RECORDS = 20;

function saveRequestRecord(monoHomeDir, requestId, payload) {
  if (!requestId) return;
  try {
    const dir = path.join(monoHomeDir, 'releases', REQUESTS_DIR);
    const dirStat = statSafe(dir);
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) return;
    const file = path.join(dir, `${safeRequestFileName(requestId)}.json`);
    writeAtomicJsonPrivate(file, { schema: 1, savedAt: new Date().toISOString(), ...payload });
    const postStat = statSafe(dir);
    if (!postStat || postStat.isSymbolicLink() || !postStat.isDirectory()) return;
    const entries = fs.readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        const full = path.join(dir, name);
        const st = statSafe(full);
        return st?.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_REQUEST_RECORDS)) {
      try { fs.unlinkSync(stale.full); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

function readRequestRecord(monoHomeDir, requestId) {
  if (!requestId) return null;
  const file = path.join(monoHomeDir, 'releases', REQUESTS_DIR, `${safeRequestFileName(requestId)}.json`);
  const saved = readRegularJson(file);
  if (!saved || saved.schema !== 1 || saved.requestId !== requestId) return null;
  return saved;
}

export async function enqueueUpdateEverywhere(input = {}, overrides = {}) {
  const home = path.resolve(input.home ?? overrides.home ?? os.homedir());
  const env = { ...(input.env ?? overrides.env ?? process.env), HOME: home };
  const version = normalizeTargetVersion(input.tag);
  const commitReq = input.commit ? String(input.commit).trim().toLowerCase() : null;
  if (commitReq && !COMMIT_RE.test(commitReq)) throw new Error('неверный SHA коммита (нужны 40 hex-символов)');

  const ignoredFlags = [];
  if (input.source) ignoredFlags.push('--source');
  if (Array.isArray(input.removePlaces) && input.removePlaces.length > 0) ignoredFlags.push('--remove-place');
  if (ignoredFlags.length > 0) {
    const warnLine = `pack-update: предупреждение: ключи ${ignoredFlags.join(', ')} новым установщиком не используются и пропущены`;
    if (typeof overrides.onWarn === 'function') overrides.onWarn(warnLine);
    else process.stderr.write(`${warnLine}\n`);
  }

  if (input.root) env.MONO_LEGACY_STATE_ROOT = path.resolve(input.root);
  const requestedProfiles = Array.isArray(input.profiles) ? input.profiles.filter(Boolean).map(canonicalPlacePath) : [];
  const uniqueProfiles = [...new Set(requestedProfiles)];

  const binPath = overrides.binMono ?? BIN_MONO;
  const args = ['install', version];
  if (input.codexHome) args.push('--codex-home', path.resolve(input.codexHome));
  if (input.monoHome) args.push('--mono-home', path.resolve(input.monoHome));
  if (input.baseUrl) args.push('--base-url', String(input.baseUrl));
  if (input.antigravity) args.push('--antigravity');
  for (const prof of uniqueProfiles) args.push('--profile', prof);

  const streamStderr = overrides.streamStderr ?? false;
  const run = overrides.runInstaller
    ? overrides.runInstaller(binPath, args, env)
    : spawnSync(binPath, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', streamStderr ? 'inherit' : 'pipe'] });

  if (run.error) throw run.error;
  const report = parseLastJsonLine(run.stdout);
  const { monoHomeDir, selected } = readSelectedPointer(home, input.monoHome, env);

  const reportedVersion = typeof report?.version === 'string' && report.version ? report.version : version;
  const reportedCommit = typeof report?.commit === 'string' && COMMIT_RE.test(report.commit) ? report.commit.toLowerCase() : null;
  const places = Array.isArray(report?.places) ? report.places.map(p => ({ ...p })) : [];
  const machines = Array.isArray(report?.machines) ? report.machines : [];

  // Reconcile every requested --profile: any profile missing from installer output is added as unverified.
  if (uniqueProfiles.length > 0) {
    const seenClaude = new Set(places.filter(p => p?.kind === 'claude' && p.place).map(p => canonicalPlacePath(p.place)));
    for (const prof of uniqueProfiles) {
      if (!seenClaude.has(prof)) {
        const inspected = inspectClaudeProfile(prof, reportedVersion);
        places.push({ ...inspected, verified: false, reason: inspected.reason || 'профиль не обновлён установщиком' });
      }
    }
  }

  const rawOutcome = report?.outcome ?? (run.status === 0 ? 'installed' : 'stopped');
  const commitMismatch = rawOutcome === 'installed' && commitReq && reportedCommit && commitReq !== reportedCommit;
  const unverifiedPlaces = places.filter(p => !p || p.verified !== true);
  const placesOk = unverifiedPlaces.length === 0;
  const machinesOk = machinesAllOk(machines, reportedVersion, 'installed');
  const effectiveOutcome = (commitMismatch || (rawOutcome === 'installed' && !placesOk)) ? 'stopped' : rawOutcome;
  const state = effectiveOutcome === 'installed'
    ? (machinesOk ? 'active' : 'failed')
    : effectiveOutcome === 'rolled-back'
      ? 'rolled-back'
      : effectiveOutcome === 'interrupted'
        ? 'interrupted'
        : 'failed';

  const reasonParts = [];
  if (commitMismatch) {
    reasonParts.push(`коммит установленного выпуска (${reportedCommit}) не совпадает с запрошенным (${commitReq})`);
  }
  if (report?.reason) reasonParts.push(report.reason);
  if (!placesOk) {
    const placeMsg = describeBadPlaces(places, reportedVersion);
    if (placeMsg && !reasonParts.some(r => r.includes(placeMsg))) reasonParts.push(placeMsg);
  }
  if (!machinesOk) {
    const failedMachines = machines.filter(m => !isMachineOk(m, reportedVersion, 'installed'));
    if (failedMachines.length > 0) {
      reasonParts.push(`не все компьютеры обновлены: ${failedMachines.map(m => `${m.name || '?'}: ${m.reason || m.outcome || 'ошибка'}`).join('; ')}`);
    }
  }
  if (reasonParts.length === 0 && (run.status ?? 0) !== 0) {
    reasonParts.push(String(run.stderr ?? '').trim().split('\n').at(-1) || `bin/mono install завершился с кодом ${run.status}`);
  }
  const reason = reasonParts.join('; ');

  const okLocal = state === 'active' && placesOk && (run.status ?? 0) === 0;
  const selectedMatches = Boolean(selected?.commit && (!reportedCommit || selected.commit === reportedCommit));
  const installedEverywhere = okLocal && selectedMatches && machinesOk;
  const code = installedEverywhere ? 0 : (run.status && run.status !== 0 ? run.status : 1);
  const requestId = input.requestId || `mono-${reportedVersion}-${(reportedCommit ?? 'local').slice(0, 8)}`;

  // When runInstaller was stubbed in tests and machines.json exists, persist .machines-status.json just like bin/mono install.
  const cfgMachines = readConfiguredMachines(monoHomeDir, env);
  if (overrides.runInstaller && cfgMachines.configured && !cfgMachines.invalid && machines.length > 0 && reportedCommit) {
    try {
      writeAtomicJsonPrivate(path.join(monoHomeDir, 'releases', MACHINES_STATUS_FILE), {
        schema: 1,
        version: reportedVersion,
        commit: reportedCommit,
        action: 'install',
        updatedAt: new Date().toISOString(),
        allOk: machinesOk && (run.status ?? 0) === 0,
        machines,
      });
    } catch { /* best effort */ }
  }

  // Disposable copy cloned by 0.114.0 pack-machines.mjs: clean up after verified success.
  if (installedEverywhere && input.repo && env[OWN_COPY_ENV] && path.resolve(env[OWN_COPY_ENV]) === path.resolve(input.repo)) {
    try { fs.rmSync(path.resolve(input.repo), { recursive: true, force: true }); } catch { /* best effort */ }
  }

  const result = {
    code,
    outcome: effectiveOutcome,
    state,
    requestId,
    tag: `v${reportedVersion}`,
    version: reportedVersion,
    commit: reportedCommit,
    places,
    selected,
    machines,
    installedEverywhere,
    reason,
    summary: formatUpdateSummary({ state, version: reportedVersion, tag: `v${reportedVersion}`, reason }),
  };

  saveRequestRecord(monoHomeDir, requestId, result);
  return result;
}

export async function readUpdateStatusEverywhere(root, requestId = null, { home = os.homedir(), env = process.env, monoHomeDir = null, codexHome = null, profiles = [] } = {}) {
  const realHome = path.resolve(home);
  const { monoHomeDir: resolvedMh, pointerPath, current, selected } = readSelectedPointer(realHome, monoHomeDir, env);

  if (requestId) {
    const savedReq = readRequestRecord(resolvedMh, requestId);
    if (savedReq && savedReq.state !== 'active') {
      return {
        code: 0,
        found: true,
        requestId: savedReq.requestId,
        tag: savedReq.tag ?? null,
        version: savedReq.version ?? null,
        commit: savedReq.commit ?? null,
        outcome: savedReq.outcome ?? 'stopped',
        state: savedReq.state,
        places: Array.isArray(savedReq.places) ? savedReq.places : [],
        selected,
        machines: Array.isArray(savedReq.machines) ? savedReq.machines : [],
        installedEverywhere: false,
        ...(savedReq.reason ? { reason: savedReq.reason } : {}),
        summary: savedReq.summary || formatUpdateSummary(savedReq),
      };
    }
  }

  if (!current || !selected) {
    const reason = 'установленная версия Mono не найдена (отсутствует current.json)';
    return {
      code: 1,
      found: false,
      requestId: requestId ?? null,
      state: null,
      selected: null,
      places: [],
      machines: [],
      installedEverywhere: false,
      reason,
      summary: formatUpdateSummary(null),
    };
  }
  const places = inspectPlaces({ home: realHome, env, current, pointerPath, codexHome, profiles });
  const badPlaces = places.filter(p => !p || p.verified !== true);
  const machineEval = evaluateMachinesStatus(resolvedMh, env, current);

  const reasons = [];
  if (badPlaces.length > 0) reasons.push(describeBadPlaces(places, current.version));
  if (machineEval.reason) reasons.push(machineEval.reason);
  const reason = reasons.join('; ');

  const state = badPlaces.length > 0 || machineEval.status === 'failed'
    ? 'failed'
    : machineEval.status === 'unknown'
      ? 'unknown'
      : 'active';
  const effectiveReqId = requestId || `mono-${current.version}-${current.commit.slice(0, 8)}`;
  return {
    code: 0,
    found: true,
    requestId: effectiveReqId,
    tag: selected.tag,
    version: current.version,
    commit: selected.commit,
    outcome: state === 'active' ? 'installed' : 'stopped',
    state,
    places,
    selected,
    machines: machineEval.machines,
    installedEverywhere: state === 'active',
    ...(reason ? { reason } : {}),
    summary: formatUpdateSummary({ state, version: current.version, tag: selected.tag, reason }),
  };
}

async function runPackUpdateCli() {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (!command || command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) {
      console.log('pack-update.mjs <enqueue|status> [--tag v<VERSION>] [--commit SHA] [--repo DIR] [--root STATE] [--config FILE] [--issue KEY] [--watcher-config ROOT=FILE] [--profile DIR] [--codex-home DIR] [--antigravity] [--detached] [--request-id ID]');
      return;
    }
    const options = parsePackUpdateArgs(rest);
    if (command === 'enqueue') {
      const res = await enqueueUpdateEverywhere(options, { streamStderr: true });
      console.log(JSON.stringify(res));
      process.exitCode = res.code;
    } else if (command === 'status') {
      const res = await readUpdateStatusEverywhere(options.root ?? null, options.requestId ?? null, {
        monoHomeDir: options.monoHome ?? null,
        codexHome: options.codexHome ?? null,
        profiles: options.profiles,
      });
      console.log(JSON.stringify(res));
      process.exitCode = res.code;
    } else {
      throw new Error(`неизвестная команда: ${command}`);
    }
  } catch (error) {
    console.log(JSON.stringify({ code: 1, ok: false, outcome: 'stopped', state: 'failed', reason: error.message }));
    process.exitCode = 1;
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  runPackUpdateCli();
}
