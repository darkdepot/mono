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
const resolveMonoHome = (home, explicit, env) => {
  if (explicit) return path.resolve(explicit);
  if (env?.MONO_HOME?.trim()) return path.resolve(env.MONO_HOME.trim());
  return monoHome(path.resolve(home));
};
const readSelectedPointer = (home, explicitMonoHome, env) => {
  const mh = resolveMonoHome(home, explicitMonoHome, env);
  const pointerPath = path.join(mh, 'releases', 'current.json');
  const cur = readRegularJson(pointerPath);
  if (!cur || cur.schema !== 1 || !COMMIT_RE.test(cur.commit ?? '') || typeof cur.packRoot !== 'string' || !path.isAbsolute(cur.packRoot)) {
    return { pointerPath, current: null, selected: null };
  }
  const version = typeof cur.version === 'string' && SEMVER_RE.test(cur.version) ? cur.version : null;
  const tag = typeof cur.tag === 'string' && TAG_RE.test(cur.tag) ? cur.tag : (version ? `v${version}` : null);
  return { pointerPath, current: cur, selected: tag ? { tag, commit: cur.commit.toLowerCase() } : null };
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
        claudeDirs.add(fs.realpathSync(full));
      }
    }
  } catch { /* ignore */ }
  for (const extra of [env?.CLAUDE_CONFIG_DIR, ...profiles].filter(Boolean)) {
    const resolved = path.resolve(extra);
    if (fs.existsSync(path.join(resolved, 'plugins', 'installed_plugins.json'))) {
      claudeDirs.add(fs.realpathSync(resolved));
    }
  }
  for (const dir of claudeDirs) {
    const reg = readRegularJson(path.join(dir, 'plugins', 'installed_plugins.json'));
    const items = Array.isArray(reg?.plugins?.['mono@mono-marketplace']) ? reg.plugins['mono@mono-marketplace'] : [];
    const userItem = items.find(it => it && typeof it === 'object' && !it.projectPath && (it.scope ?? 'user') === 'user');
    const regVer = typeof userItem?.version === 'string' ? userItem.version : '';
    const diskVer = typeof userItem?.installPath === 'string' && path.isAbsolute(userItem.installPath) && fs.existsSync(path.join(userItem.installPath, 'VERSION'))
      ? fs.readFileSync(path.join(userItem.installPath, 'VERSION'), 'utf8').trim()
      : '';
    const actual = diskVer || regVer;
    const verified = Boolean(userItem && regVer === expected && diskVer === expected);
    places.push({ kind: 'claude', place: dir, expected, actual, verified });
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

const machinesAllOk = machines => Array.isArray(machines) && machines.every(m => (
  m && m.ok !== false && (!m.outcome || m.outcome === 'installed') && (!m.state || m.state === 'active')
));

export async function enqueueUpdateEverywhere(input = {}, overrides = {}) {
  const home = path.resolve(input.home ?? overrides.home ?? os.homedir());
  const env = { ...(input.env ?? overrides.env ?? process.env), HOME: home };
  const version = normalizeTargetVersion(input.tag);
  const commitReq = input.commit ? String(input.commit).trim().toLowerCase() : null;
  if (commitReq && !COMMIT_RE.test(commitReq)) throw new Error('неверный SHA коммита (нужны 40 hex-символов)');

  if (input.root) env.MONO_LEGACY_STATE_ROOT = path.resolve(input.root);
  if (Array.isArray(input.profiles) && input.profiles.length > 0 && !env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = path.resolve(input.profiles[0]);
  }

  const binPath = overrides.binMono ?? BIN_MONO;
  const args = ['install', version];
  if (input.codexHome) args.push('--codex-home', path.resolve(input.codexHome));
  if (input.monoHome) args.push('--mono-home', path.resolve(input.monoHome));
  if (input.baseUrl) args.push('--base-url', String(input.baseUrl));
  if (input.antigravity) args.push('--antigravity');

  const streamStderr = overrides.streamStderr ?? false;
  const run = overrides.runInstaller
    ? overrides.runInstaller(binPath, args, env)
    : spawnSync(binPath, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', streamStderr ? 'inherit' : 'pipe'] });

  if (run.error) throw run.error;
  const report = parseLastJsonLine(run.stdout);
  const { selected } = readSelectedPointer(home, input.monoHome, env);

  const outcome = report?.outcome ?? (run.status === 0 ? 'installed' : 'stopped');
  const reportedCommit = typeof report?.commit === 'string' && COMMIT_RE.test(report.commit) ? report.commit.toLowerCase() : null;
  const commitMismatch = outcome === 'installed' && commitReq && reportedCommit && commitReq !== reportedCommit;
  const effectiveOutcome = commitMismatch ? 'stopped' : outcome;
  const state = effectiveOutcome === 'installed'
    ? 'active'
    : effectiveOutcome === 'rolled-back'
      ? 'rolled-back'
      : effectiveOutcome === 'interrupted'
        ? 'interrupted'
        : 'failed';
  const machines = Array.isArray(report?.machines) ? report.machines : [];
  const places = Array.isArray(report?.places) ? report.places : [];
  const reportedVersion = typeof report?.version === 'string' && report.version ? report.version : version;
  const reason = commitMismatch
    ? `коммит установленного выпуска (${reportedCommit}) не совпадает с запрошенным (${commitReq})`
    : (report?.reason || (run.status !== 0 ? (String(run.stderr ?? '').trim().split('\n').at(-1) || `bin/mono install завершился с кодом ${run.status}`) : ''));

  const okLocal = state === 'active' && (run.status ?? 0) === 0;
  const selectedMatches = Boolean(selected?.commit && (!reportedCommit || selected.commit === reportedCommit));
  const installedEverywhere = okLocal && selectedMatches && machinesAllOk(machines);
  const code = okLocal && machinesAllOk(machines) ? 0 : (run.status && run.status !== 0 ? run.status : 1);
  const requestId = input.requestId || `mono-${reportedVersion}-${(reportedCommit ?? 'local').slice(0, 8)}`;

  // Disposable copy cloned by 0.114.0 pack-machines.mjs: clean up after verified success.
  if (okLocal && input.repo && env[OWN_COPY_ENV] && path.resolve(env[OWN_COPY_ENV]) === path.resolve(input.repo)) {
    try { fs.rmSync(path.resolve(input.repo), { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return {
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
}

export async function readUpdateStatusEverywhere(root, requestId = null, { home = os.homedir(), env = process.env, monoHomeDir = null, codexHome = null, profiles = [] } = {}) {
  const realHome = path.resolve(home);
  const { pointerPath, current, selected } = readSelectedPointer(realHome, monoHomeDir, env);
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
  const bad = places.filter(p => !p.verified);
  const state = bad.length === 0 ? 'active' : 'failed';
  const reason = bad.length === 0
    ? ''
    : `не все места соответствуют версии ${current.version}: ${bad.map(p => `${p.kind} (${p.place}): ${p.actual || 'отсутствует'}`).join('; ')}`;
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
    machines: [],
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
