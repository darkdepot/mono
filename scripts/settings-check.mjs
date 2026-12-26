#!/usr/bin/env node
// MONO-549 (U10, U11, U16): the one check a session with a person runs at its start (orchestrator session start and
// the entry of every stage that talks to a person). It notices an old-shape settings file and roles pinned to an older
// model name, and prints what to propose: «было / станет» for the rewrite and a separate item for each older model.
// Nothing is written by `check`. `apply` writes only after the person's «да», only what was shown (the consent binds
// the bytes of the main file and of the choices file and the pack version), only while every reader of the file is
// confirmed to read the new shape (U10), and only when a rewrite preserves the effective settings. `refuse` remembers
// rewrite/model refusals for this release. Every Greptile answer, including «нет», goes into the main product file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { productFolder } from './mono-home.mjs';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicJson, explicitWorkerRoute, isMain, modelFamily, processTable, readJson, resolveWorkerRole, REVIEW_ROUND_ROLES,
  stateRoot, validateModels, withLockSync, workerTransportConflict, workerTransportName, WORKER_ROLES } from './runtime.mjs';
import { CHOICES_FILE, choicesFileOf, configFile, duplicateConfigWarning, GREPTILE_MODES, SETTINGS_DEFAULTS_FILE, SETTINGS_LOCK_OPTIONS, deliveryConfig, deprecatedFields, isOldShape, overlayChoices,
  choicePlan, modelChoiceRole, modelRolesInChoice, packDefaults, productId, readSettings, resolveAliases, roleRoute, sameSettingsBytes, settingsLockFile,
  settingsSnapshot, shipBotMode, toolConfigWarning, SETTINGS_HOSTS as HOSTS, CHAT_HOSTS,
  workerChoiceWarnings, writeFileAtomic, writeFileBytesAtomic } from './settings.mjs';
import { greptileBranchOffer, readGreptileConfig } from './greptile-settings.mjs';
import { claudeProfiles, codexInstalledFromEntries, cwdOf, installRecord, installed, pluginCopies } from './pack-install.mjs';
import { agyPlaceDir, CODEX_LIST_TIMEOUT_MS, codexEntriesWithMeta, isTimeoutError } from './pack-catalog.mjs';
import { attemptState, unfinishedCiPinnedAttempts } from './orchestrator/command-state.mjs';
import { ciVerificationTargetRefusal } from './deploy-config.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { validateConfig } from './project-config.mjs';
import { validateLinearEstimatesConfig } from './linear-estimates.mjs';
import { validateProjectLabelsConfig } from './project-labels.mjs';
import { ROLE_LABELS } from './settings-show.mjs';
import { checkSettingsModels } from './login-preflight.mjs';
import { deliveryReadiness, workerTransport } from './worker-transport.mjs';
import { chatHost } from './workbench-host.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The full-set marker (S12): a pack whose defaults file carries it reads a rewritten file. Later releases keep it (U17).
export const FULL_SET_MARKER = 'fullSet';
export const REFUSALS_FILE = 'settings/refusals.json';
export const CHECK_CODEX_LIST_TIMEOUT_MS = 30_000;
export const CHECK_CODEX_SLOW_MS = 5_000;
// Empty values that mean the same as an absent field; a rewrite drops them. Non-empty ones stay (R6).
const EMPTY_AS_ABSENT = ['artifactRoots', 'workflows.documentation', 'workflows.deploy', 'workflows.qa'];
const FIELD_LABELS = {
  'workflows.implementation': 'процесс разработки', 'workflows.ship': 'процесс Ship', 'workflows.reviewFeedback': 'процесс ответов на ревью',
  deployApproval: 'одобрение выкатки', 'prerequisites.autoreviewHelper': 'помощник ревью', 'orchestration.delivery.attemptCap': 'лимит попыток',
  'orchestration.delivery.collectionTimeoutSec': 'срок collectionTimeoutSec', 'orchestration.delivery.confirmationTimeoutSec': 'срок confirmationTimeoutSec',
  'models.roles.autoreview': 'прежний ревьюер (не запускается)', 'issueOnlyLane.enabled': 'выключатель задач без проекта',
  'workflows.deploy': 'выкатка', 'workflows.qa': 'процесс QA', artifactRoots: 'пути к материалам', 'workflows.documentation': 'процесс документации',
};

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, dotted) => {
  let at = value;
  for (const key of dotted.split('.')) { if (!object(at) || !Object.hasOwn(at, key)) return false; at = at[key]; }
  return true;
};
const getPath = (value, dotted) => dotted.split('.').reduce((at, key) => object(at) ? at[key] : undefined, value);
const isEmpty = value => value === null || value === '' || (Array.isArray(value) && !value.length) || (object(value) && !Object.keys(value).length);
// Removes a field and every parent object the removal left empty.
function removeField(target, dotted) {
  const keys = dotted.split('.'), chain = [target];
  for (const key of keys.slice(0, -1)) { const next = chain.at(-1)[key]; if (!object(next)) return; chain.push(next); }
  delete chain.at(-1)[keys.at(-1)];
  for (let index = chain.length - 1; index > 0 && !Object.keys(chain[index]).length; index--) delete chain[index - 1][keys[index - 1]];
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const label = field => FIELD_LABELS[field] ? `${FIELD_LABELS[field]} (${field})` : field;
const roleLabel = role => ROLE_LABELS[role] ?? role;

export function packVersion(root = OWN_ROOT) {
  try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return null; }
}
export function hasFullSet(folder) {
  try { return readJson(path.join(folder, SETTINGS_DEFAULTS_FILE))?.[FULL_SET_MARKER] === true; } catch { return false; }
}
function supportsGreptile(folder) {
  try {
    const defaults = packDefaults(folder);
    return defaults[FULL_SET_MARKER] === true && Array.isArray(defaults.greptileModes) &&
      GREPTILE_MODES.every(mode => defaults.greptileModes.includes(mode));
  } catch { return false; }
}

// The worktrees of the product checkout (none when it is not a repository).
function productWorktrees(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(line => line.startsWith('worktree ')).map(line => path.resolve(line.slice(9)));
  } catch (error) {
    // Not a repository: the folder alone. A repository whose worktrees cannot be listed hides possible readers.
    if (fs.existsSync(path.join(repo, '.git'))) throw new Error(`рабочие копии продукта не прочитаны: ${String(error.message).split('\n')[0]}`);
    return [];
  }
}
// A shell word: plain when safe, single-quoted otherwise.
const shellWord = value => /^[A-Za-z0-9_./:=,@+-]+$/.test(value) ? value : `'${String(value).replaceAll("'", `'\\''`)}'`;

// The two inputs a consent binds (S8) and the pack release that shows the plan.
const settingsPackDigest = (root, version = packVersion(root)) =>
  sha(`${version}\n${fs.readFileSync(path.join(root, SETTINGS_DEFAULTS_FILE), 'utf8')}`).slice(0, 12);
function inputs(repo, packRoot) {
  const input = settingsSnapshot(repo);
  const { mainBytes, choicesBytes } = input;
  const version = packVersion(packRoot);
  const pack = settingsPackDigest(packRoot, version);
  return { ...input, pack, packRoot,
    version, consent: `${sha(mainBytes).slice(0, 12)}.${choicesBytes === null ? 'none' : sha(choicesBytes).slice(0, 12)}.${pack}` };
}
const sameSettingsInput = input =>
  sameSettingsBytes(input) && (!input.pack || input.pack === settingsPackDigest(input.packRoot));

// U10: who reads the product file. Every installation of the plugin (Claude profiles of this home, CLAUDE_CONFIG_DIR,
// the profiles the installer remembers for the product and those of the attempts' pack folders; the Codex home), every
// project copy (mono@mono-dev or a project install of the product or one of its worktrees), every open session of the
// product and every attempt of its registry that has not landed must read the new shape: their pack folder's defaults
// file carries the full-set marker. An open session counts once it started after the last of those folders was
// installed (the loaded skill can then only come from one of them, as fresh() in pack-install.mjs checks a fresh
// session); a session that started earlier, or whose start, folder or install moment is unknown, is waited for. The
// one session running this check (the nearest Claude or Codex ancestor) is confirmed by its own pack root. Incomplete
// evidence (an unreadable inventory, a process without a command) is a wait, never a pass. Other computers are not polled.
// Collect host reader inventory once so multiple compatibility rules (fullSet, greptile, stage roles)
// evaluate the same snapshot without repeating Codex/Antigravity/process probes.
function collectReadersInventory({ repo, config, home = os.homedir(), env = process.env, root = null, host = {},
  codexTimeoutMs = CODEX_LIST_TIMEOUT_MS, codexRetries = 1, codexSlowMs = 0, checkAbsentDev = true } = {}) {
  const h = { processes: processTable, cwdOf, installed, profiles: claudeProfiles, copies: pluginCopies, attemptState, ...host };
  const earlyWaits = [], installItems = [], processWaits = [], warnings = [], unfinishedAttempts = [], sessions = [];
  const pushUnique = (list, text) => { if (!list.includes(text)) list.push(text); };
  const inside = (file, dir) => typeof file === 'string' && (file === dir || file.startsWith(dir + path.sep));
  // The product's folders: the checkout and its worktrees.
  const places = [path.resolve(repo)];
  try { places.push(...productWorktrees(repo)); } catch (error) { pushUnique(earlyWaits, error.message); }
  // The product's registry: attempts that have not landed, and the profiles of their pack folders.
  const product = productId(config);
  const registryRoot = root ?? (product ? productFolder(path.join(stateRoot(env), 'orchestrator'), product) : null);
  let workers = {};
  if (registryRoot && fs.existsSync(path.join(registryRoot, 'workers.json'))) {
    try { workers = readJson(path.join(registryRoot, 'workers.json')); if (!object(workers)) throw new Error('not an object'); }
    catch (error) { pushUnique(earlyWaits, `реестр попыток ${registryRoot} не прочитан: ${error.message}`); workers = {}; }
  }
  const claudeDirs = new Set([path.join(home, '.claude')]);
  if (env.CLAUDE_CONFIG_DIR) claudeDirs.add(path.resolve(env.CLAUDE_CONFIG_DIR));
  try { for (const dir of h.profiles(home)) claudeDirs.add(dir); } catch (error) { pushUnique(earlyWaits, `профили Claude не прочитаны: ${error.message}`); }
  // Profiles the installer recorded for this product (`--profile`), from its installation records.
  const installDir = registryRoot ? path.join(registryRoot, 'landing/install') : null;
  const codexHomes = new Set([path.resolve(env.CODEX_HOME || path.join(home, '.codex'))]);
  const agyHomes = new Set([agyPlaceDir(home)]);
  if (installDir && fs.existsSync(installDir)) {
    try {
      for (const name of fs.readdirSync(installDir).filter(name => /^v.*\.json$/.test(name) && !name.endsWith('.progress.json')))
        for (const place of installRecord(path.join(installDir, name)).places ?? []) if (path.isAbsolute(place?.place ?? ''))
          (place.kind === 'codex' ? codexHomes : place.kind === 'agy' ? agyHomes : claudeDirs).add(place.place);
    } catch (error) { pushUnique(earlyWaits, `записи установки ${installDir} не прочитаны: ${error.message}`); }
  }
  for (const [key, entry] of Object.entries(workers)) {
    const at = typeof entry?.packRoot === 'string' ? entry.packRoot.indexOf(`${path.sep}plugins${path.sep}cache${path.sep}`) : -1;
    if (at > 0) claudeDirs.add(entry.packRoot.slice(0, at));
    let state;
    try { state = h.attemptState(registryRoot, entry, config).state; } catch { state = 'active'; }
    if (state === 'landed') continue;
    unfinishedAttempts.push({
      name: `${entry?.issue ?? key} a${entry?.attempt ?? '?'}`,
      packRoot: entry?.packRoot,
      packVersion: entry?.packVersion,
    });
  }
  // (a) installations of the plugin.
  const claudePlaces = [...claudeDirs].filter(dir => fs.existsSync(dir));
  for (const place of claudePlaces) {
    let entries;
    try { entries = h.installed({ kind: 'claude', place }, env); } catch (error) { installItems.push({ kind: 'wait', text: `установка Claude в ${place} не прочитана: ${error.message}` }); continue; }
    for (const row of entries) installItems.push({ kind: 'check', folder: row.installPath, what: `установка Claude в ${place}`, version: row.version, at: row.lastUpdated });
  }
  const useDefaultCodex = !host?.installed && !host?.copies;
  const codexCache = useDefaultCodex ? new Map() : null;
  const codexPlaces = [];
  for (const codexHome of [...codexHomes].filter(dir => fs.existsSync(dir))) {
    const place = { kind: 'codex', place: codexHome };
    const startedAt = Date.now();
    try {
      let rows;
      if (useDefaultCodex) {
        const listed = codexEntriesWithMeta(place, env, { marketplace: 'mono-marketplace', timeoutMs: codexTimeoutMs, retries: codexRetries });
        codexCache.set(codexHome, listed);
        rows = codexInstalledFromEntries(listed.entries);
      } else {
        rows = h.installed(place, env);
      }
      const elapsedMs = Date.now() - startedAt;
      if (codexSlowMs > 0 && elapsedMs >= codexSlowMs)
        pushUnique(warnings, `список плагинов Codex в ${codexHome} отвечал медленно (${(elapsedMs / 1000).toFixed(1)} с)`);
      for (const row of rows) installItems.push({ kind: 'check', folder: row.installPath, what: `установка Codex в ${codexHome}`, version: row.version, at: row.lastUpdated });
      codexPlaces.push(place);
    } catch (error) {
      if (isTimeoutError(error)) {
        const sec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        pushUnique(warnings, `список плагинов Codex в ${codexHome} не ответил вовремя (${sec} с); проверка продолжена без списка Codex`);
        installItems.push({ kind: 'wait', text: `установки Codex в ${codexHome} не прочитаны: ${String(error.message).split('\n')[0]}` });
      } else if (error.code !== 'ENOENT' || fs.existsSync(path.join(codexHome, 'plugins'))) {
        // Only a host without the Codex program and without plugins in the Codex home has no Codex reader.
        installItems.push({ kind: 'wait', text: `установки Codex в ${codexHome} не прочитаны: ${String(error.message).split('\n')[0]}` });
      }
    }
  }
  for (const agyHome of [...agyHomes].filter(dir => fs.existsSync(dir))) {
    try {
      for (const row of h.installed({ kind: 'agy', place: agyHome }, env))
        installItems.push({ kind: 'check', folder: row.installPath, what: `установка Antigravity в ${agyHome}`, version: row.version, at: row.lastUpdated });
    } catch (error) {
      // Only a host without the Antigravity CLI and without an installed Mono plugin has no Antigravity reader.
      if (error.code !== 'ENOENT' || fs.existsSync(path.join(agyHome, 'plugins/mono')))
        installItems.push({ kind: 'wait', text: `установки Antigravity в ${agyHome} не прочитаны: ${String(error.message).split('\n')[0]}` });
    }
  }
  // (b) project copies of this product (or user-wide development copies) and open sessions of the product.
  let copies = [];
  try {
    copies = useDefaultCodex
      ? pluginCopies(claudePlaces, codexPlaces, env, { codexCache, checkAbsentDev, timeoutMs: codexTimeoutMs, retries: codexRetries })
      : h.copies(claudePlaces, codexPlaces, env);
  } catch (error) {
    if (isTimeoutError(error)) pushUnique(warnings, 'список копий плагина Codex не ответил вовремя; проверка продолжена без списка копий Codex');
    installItems.push({ kind: 'wait', text: `копии плагина не прочитаны: ${error.message}` });
  }
  for (const copy of copies) {
    const scope = copy.projectPath ? path.resolve(copy.projectPath) : null;
    if (!scope || places.some(dir => inside(scope, dir) || inside(dir, scope)))
      installItems.push({ kind: 'check', folder: copy.installPath ?? copy.source?.path, what: `копия плагина ${copy.plugin}${scope ? ` в ${scope}` : ''}`, version: copy.version, at: copy.lastUpdated });
  }
  let rows = [];
  try { rows = h.processes(); } catch (error) { pushUnique(processWaits, `список открытых сессий не прочитан: ${error.message}`); }
  const sessionOf = row => /(?:^|[\s/])(claude|codex|agy)(?:\.(?:js|mjs|exe))?(?:\s|$)/.exec(row.command ?? '')?.[1];
  // The checking session: the nearest Claude or Codex ancestor of this process.
  let own = null;
  for (let pid = process.ppid, guard = 0; pid > 1 && guard < 64 && own === null; guard++) {
    const row = rows.find(entry => entry.pid === pid);
    if (row && sessionOf(row)) own = pid;
    pid = row?.ppid ?? 0;
  }
  // The process probe reads the commands of this user's processes; others' (root's) stay empty. No command at all
  // means the probe failed: then nothing proves which sessions are open.
  const live = rows.filter(row => !row.state?.startsWith('Z'));
  if (live.length && live.every(row => !row.command?.trim())) pushUnique(processWaits, 'список открытых сессий неполный (команды процессов не прочитаны): повтори проверку позже');
  for (const row of rows) {
    if (row.state?.startsWith('Z') || row.pid === own || row.pid === process.pid) continue;
    const command = sessionOf(row);
    if (!command) continue;
    let cwd;
    try { cwd = h.cwdOf(row.pid); } catch { pushUnique(processWaits, `сессия ${command} (pid ${row.pid}): папка не читается; дождаться её закрытия`); continue; }
    if (!places.some(dir => inside(path.resolve(cwd), dir))) continue;
    sessions.push({ command, pid: row.pid, cwd, procStartEpoch: row.procStartEpoch });
  }
  return { root: registryRoot, earlyWaits, unfinishedAttempts, installItems, processWaits, sessions, warnings };
}

function evaluateReaders(inventory, { supports = hasFullSet, incompatible = 'читает только старый вид файла' } = {}) {
  const waits = [], readers = [];
  const wait = text => { if (!waits.includes(text)) waits.push(text); };
  const check = (folder, what, version, at) => {
    if (!folder || !path.isAbsolute(folder) || !fs.existsSync(folder)) return wait(`${what}: папка пака недоступна (${folder ?? 'не указана'})`);
    if (!supports(folder)) return wait(`${what}: пак ${version ?? 'неизвестной версии'} ${incompatible}; обнови его до этой версии`);
    // Only the moment the installer recorded counts; a file time can be older than a session that loaded the old pack.
    readers.push({ what, folder, version: version ?? null, at: Date.parse(at ?? '') || 0 });
  };
  for (const text of inventory.earlyWaits) wait(text);
  for (const attempt of inventory.unfinishedAttempts) {
    if (typeof attempt.packRoot !== 'string' || !fs.existsSync(attempt.packRoot) || !supports(attempt.packRoot))
      wait(`незавершённая попытка ${attempt.name} на паке ${attempt.packVersion ?? 'неизвестной версии'}: дождаться её вливания или остановки`);
  }
  for (const item of inventory.installItems) {
    if (item.kind === 'wait') wait(item.text);
    else check(item.folder, item.what, item.version, item.at);
  }
  for (const text of inventory.processWaits) wait(text);
  const installedAt = readers.length && readers.every(row => row.at > 0) ? Math.max(...readers.map(row => row.at)) : null;
  for (const session of inventory.sessions) {
    if (installedAt === null) wait(`открытая сессия ${session.command} (pid ${session.pid}) в ${session.cwd}: момент установки пака неизвестен, неясно, какой пак она загрузила; закрой эту сессию`);
    else if (!Number.isFinite(session.procStartEpoch) || session.procStartEpoch <= installedAt)
      wait(`открытая сессия ${session.command} (pid ${session.pid}) в ${session.cwd} начата до обновления пака: закрой эту сессию`);
  }
  return { ok: waits.length === 0, waits, readers, root: inventory.root };
}

export function readersState({ inventory, supports = hasFullSet, incompatible = 'читает только старый вид файла', ...options } = {}) {
  return evaluateReaders(inventory ?? collectReadersInventory(options), { supports, incompatible });
}
const greptileReaders = options => readersState({ ...options, supports: supportsGreptile, incompatible: 'не поддерживает все три режима Greptile' });

function checkStageReaders(before, after, options) {
  const roles = Object.entries(after.models?.roles ?? {})
    .filter(([role, route]) => role.startsWith('stage-') && !isDeepStrictEqual(route, before.models?.roles?.[role]))
    .map(([role]) => role);
  if (!roles.length) return;
  const readers = readersState({ ...options, supports: folder => {
    try { return roles.every(role => Object.hasOwn(packDefaults(folder).models.roles, role)); }
    catch { return false; }
  }, incompatible: `не поддерживает роли ${roles.join(', ')}` });
  if (!readers.ok) throw waitError(`записать ${roles.join(', ')}`, readers);
}

function routesFor(config, host, packRoot, checkPair = false) {
  return validateModels(resolveAliases(config, packRoot).config, { host, packRoot,
    ...(checkPair ? { reviewerRole: 'code-review' } : {}) });
}

function checkModelShape(config, packRoot) {
  if (config.models === undefined) return;
  const shape = object(config.models?.roles) ? { models: { ...config.models, roles: {} } } : config;
  routesFor(shape, 'codex', packRoot);
}

function modelScope(config, names, defaults) {
  const overrides = config.models?.roles;
  if (!object(overrides)) return config;
  const scoped = Object.fromEntries(Object.entries(overrides)
    .filter(([name]) => names.includes(name) || names.includes(defaults.roles[name]?.legacyFor)));
  return { models: { roles: scoped } };
}

// A startup check of one role still honors the legacy model name used by that role.
function routeFor(role, config, host, packRoot, defaults, checkPair = REVIEW_ROUND_ROLES.includes(role)) {
  if (!Object.hasOwn(defaults.roles, role)) throw new Error(`models: unknown role ${role}`);
  return routesFor(modelScope(config, checkPair ? REVIEW_ROUND_ROLES : [role], defaults), host, packRoot, checkPair)[role];
}

function reviewWarnings(config, packRoot, hosts = HOSTS) {
  const models = packDefaults(packRoot).models;
  const warnings = new Set();
  for (const host of hosts) {
    const role = name => {
      try { return routeFor(name, config, host, packRoot, models); }
      catch { return null; } // Malformed routes are reported by the existing model checks.
    };
    const reviewer = role('code-review'), checker = role('code-review-checker');
    if (reviewer && checker && modelFamily(reviewer, packRoot) === modelFamily(checker, packRoot)) {
      warnings.add(`code-review (${reviewer.model}) и code-review-checker (${checker.model}): одна семья`);
    }
    const voice = role('second-voice');
    if (!voice) continue;
    const family = modelFamily(voice, packRoot);
    const authors = [];
    if (family === models.hostFamilies[host]) authors.push('сессия ' + host);
    if (host !== 'codex') {
      for (const stage of Object.keys(models.roles).filter(name => name.startsWith('stage-'))) {
        if (modelFamily(role(stage), packRoot) === family) authors.push(stage);
      }
    }
    if (authors.length) warnings.add(`second-voice (${voice.model}): противовес той же семьи (${authors.join(', ')})`);
  }
  return warnings;
}

const SCOUT_KINDS = ['code', 'linear', 'web'];
const MODEL_SELECTION_FIELDS = ['model', 'engine', 'transport'];
function workerAssignments(config, packRoot) {
  const explicitTransport = config.orchestration?.transport != null;
  return ['worker-default', 'worker-complex'].map(policyRole => {
    const name = workerTransportName(config, policyRole, { packRoot });
    const transport = workerTransport(name);
    const fallback = !explicitTransport && !explicitWorkerRoute(policyRole, config, packRoot);
    const source = explicitTransport ? 'orchestration.transport'
      : fallback ? `по умолчанию для ${policyRole}` : `семья роли ${policyRole}`;
    return { name, role: policyRole === 'worker-complex' ? transport?.complexRole : transport?.workerRoles[0], source, fallback };
  });
}

async function checkChangedModels(before, after, options) {
  const { packRoot } = options, defaults = packDefaults(packRoot).models;
  const errors = new Set(), warnings = reviewWarnings(after, packRoot);
  const previous = before.models?.roles ?? {}, next = after.models?.roles ?? {};
  try {
    for (const warning of workerChoiceWarnings(before, after, options)) warnings.add(warning);
    if (isDeepStrictEqual(before.models, after.models)) return [...warnings];
    // Validate the enclosing model settings separately; malformed legacy routes outside the edit stay visible at startup.
    checkModelShape(after, packRoot);
    const edits = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(role => !isDeepStrictEqual(previous[role], next[role]));
    const affected = new Set(edits.flatMap(role => [role, defaults.roles[role]?.legacyFor].filter(Boolean)));
    const checked = [];
    for (const host of HOSTS) {
      for (const role of affected) {
        // The settings rewrite removes the retired reviewer. No route will run as a result of that removal.
        if (next[role] === undefined && (role === 'autoreview' || !Object.hasOwn(defaults.roles, role))) continue;
        checked.push([role, routeFor(role, after, host, packRoot, defaults)]);
      }
    }
    for (const error of (await checkSettingsModels(checked)).errors) errors.add(error);
  } catch (error) { throw choiceRefusal(error.message); }
  if (errors.size) throw choiceRefusal([...errors].join('; '));
  return [...warnings];
}

function callableRoles(config, sessionHost, defaults, workers) {
  const roles = ['idea-helper', 'scout', 'second-voice', 'code-review', 'code-review-checker'];
  if (config.qa?.beforeMerge !== false && config.qa?.enabled !== false) roles.push('qa');
  roles.push(...workers.map(({ role }) => role).filter(Boolean));
  if (sessionHost !== 'codex') roles.push(...Object.keys(defaults.roles).filter(role => role.startsWith('stage-')));
  return roles;
}

async function startupModels(config, { sessionHost, roles, packRoot, workers }) {
  try { checkModelShape(config, packRoot); }
  catch (error) { return { errors: [error.message], warnings: [] }; }
  const defaults = packDefaults(packRoot).models, errors = new Set(), warnings = reviewWarnings(config, packRoot, [sessionHost]);
  for (const role of Object.keys(config.models?.roles ?? {})) {
    if (!Object.hasOwn(defaults.roles, role)) errors.add(`models: unknown role ${role}`);
  }
  const checked = [];
  for (const role of new Set(roles ?? callableRoles(config, sessionHost, defaults, workers))) {
    try {
      if (WORKER_ROLES.includes(role)) {
        const conflict = workerTransportConflict(config, role, { packRoot });
        if (conflict) {
          errors.add(conflict + '. Запуск исполнителя остановится до исправления настроек.');
          continue;
        }
      }
      const worker = workers.find(entry => entry.role === role);
      if (worker) {
        checked.push([role, resolveWorkerRole(role, modelScope(config, [role === 'worker-claude' ? 'worker-default' : role], defaults), worker.name, { packRoot })]);
      } else {
        checked.push([role, routeFor(role, config, sessionHost, packRoot, defaults)]);
      }
    } catch (error) { errors.add(error.message.includes(role) ? error.message : `${role}: ${error.message}`); }
  }
  for (const error of (await checkSettingsModels(checked)).errors) errors.add(error);
  return { errors: [...errors], warnings: [...warnings] };
}

const familyOf = (defaults, engine) => Object.entries(defaults.models.families).find(([, value]) => value === engine)?.[0] ?? null;
const bare = route => { const { fingerprint, ...rest } = route; return rest; };

// R7, AE5: a role pinned (by the product) to a name in the pack's list of older names for its role and family gets a
// separate offer to follow the pack with the family's alias. A name outside the list is the product's choice.
export function legacyOffers(config, packRoot = OWN_ROOT) {
  const defaults = packDefaults(packRoot), offers = [];
  for (const [role, route] of Object.entries(config?.models?.roles ?? {})) {
    if (role === 'autoreview' || defaults.models.roles[role]?.legacyFor || role.startsWith('stage-') ||
        !object(route) || typeof route.model !== 'string' || Object.hasOwn(defaults.models.aliases, route.model)) continue;
    for (const host of HOSTS) {
      let resolved;
      try { resolved = roleRoute(role, config, { host, packRoot }); } catch { continue; }
      const family = familyOf(defaults, resolved.engine);
      if (!(defaults.models.legacyNames?.[role]?.[family] ?? []).includes(route.model)) continue;
      const alias = Object.entries(defaults.models.aliases).find(([, value]) => value === family)?.[0];
      if (alias) offers.push({ role, model: route.model, family, alias, packModel: defaults.models.roles[role]?.[family]?.model ?? null });
      break;
    }
  }
  return offers;
}

// U11: «было / станет». Only the listed deprecated fields and the pair records go; the choices file is merged in;
// human text stays (with an offer to move it); non-empty artifact roots and the documentation workflow stay; empty
// values that mean the same as absent go. Roles written by name and equal to the standard on every host are listed
// separately and stay pinned.
// Choices written by the pack: design settings, QA settings, model selections, and the project label scheme.
const CHOICE_FIELDS = [/^design\.tool$/, /^design\.parts\.[A-Za-z0-9_-]+\.(path|tool|main|sandbox)$/,
  /^qa(\.|$)/, /^models\.roles\.[A-Za-z0-9_-]+\.(model|engine|transport|effort)$/, /^linearEstimates\.scale$/, /^projectLabels(\.|$)/];
function leaves(value, prefix = '') {
  return object(value) && Object.keys(value).length ? Object.entries(value).flatMap(([key, entry]) => leaves(entry, prefix ? `${prefix}.${key}` : key)) : [[prefix, value]];
}
export function choiceEntries(choices, name = CHOICES_FILE) {
  const entries = leaves(choices ?? {}).filter(([field]) => field);
  const foreign = entries.filter(([field]) => !CHOICE_FIELDS.some(pattern => pattern.test(field))).map(([field]) => field);
  if (foreign.length) throw new Error(`в ${name} есть поля, которые пак сам не пишет (${foreign.join(', ')}): перенеси их вручную, потом перепись`);
  return entries.filter(([field]) => field !== 'qa.seats');
}
export function rewritePlan(main, choices, packRoot = OWN_ROOT, choicesName) {
  const moved = choiceEntries(choices, choicesName);
  // Simulator seats are the main file's alone (the reader and the seat queue ignore them in the choices file).
  const { seats, ...qaChoices } = object(choices?.qa) ? choices.qa : {};
  let usable = object(choices) ? { ...choices } : null;
  if (object(usable?.qa)) { if (Object.keys(qaChoices).length) usable.qa = qaChoices; else delete usable.qa; }
  const defaults = packDefaults(packRoot), merged = overlayChoices(main, usable), after = structuredClone(merged), removed = [];
  for (const { field, kind } of deprecatedFields(merged, defaults)) {
    if (kind === 'humanText' && !isEmpty(getPath(merged, field))) continue;
    removeField(after, field);
    removed.push({ field, kind: kind === 'humanText' ? 'empty' : kind });
  }
  for (const field of EMPTY_AS_ABSENT) if (has(after, field) && isEmpty(getPath(after, field))) { removeField(after, field); removed.push({ field, kind: 'empty' }); }
  const pairs = Array.isArray(merged.models?.pairingAccepted) ? merged.models.pairingAccepted.length : 0;
  const humanText = defaults.deprecatedFields.humanText.filter(field => has(after, field)).map(field => ({ field, text: getPath(after, field) }));
  const kept = ['artifactRoots', 'workflows.documentation'].filter(field => has(after, field));
  const standard = [];
  for (const [role, route] of Object.entries(after.models?.roles ?? {})) {
    if (defaults.models.roles[role]?.legacyFor || role.startsWith('stage-') ||
        !object(route) || typeof route.model !== 'string' || Object.hasOwn(defaults.models.aliases, route.model)) continue;
    const without = structuredClone(after);
    delete without.models.roles[role].model;
    try {
      if (HOSTS.every(host => {
        const inherited = roleRoute(role, without, { host, packRoot });
        return modelChoiceRole(defaults.models, without.models.roles, role, inherited.engine) === role &&
          JSON.stringify(bare(roleRoute(role, after, { host, packRoot }))) === JSON.stringify(bare(inherited));
      }))
        standard.push({ role, model: route.model });
    } catch { /* a role that does not resolve is not offered */ }
  }
  return { merged, after, removed, pairs, humanText, kept, standard, choices: choices !== null && choices !== undefined, moved };
}

// What must stay the same through a rewrite: models and efforts of every launched role on both hosts, pairings,
// delivery timings, tester, review bots, landing and rule dates. Fingerprints bind the main file's bytes and change
// with any edit; the deprecated autoreview role is never launched.
async function comparable(config, packRoot) {
  const summary = await effectiveSummary(packRoot, config, null);
  for (const host of HOSTS) {
    delete summary.models[host].autoreview; delete summary.efforts[host].autoreview; delete summary.pairings[host].autoreview;
    for (const route of Object.values(summary.models[host])) delete route.fingerprint;
  }
  return JSON.stringify(summary);
}
function failures(config) { const out = []; validateConfig(config, out); return out; }
// The reader's view of the files (main and choices) against that of the proposed main file alone.
function readerView(main, choices, packRoot) {
  const { effective, errors } = readSettings({ config: main, choices, packRoot });
  const out = structuredClone(effective);
  for (const host of HOSTS) if (out.models?.[host]) { delete out.models[host].autoreview; for (const route of Object.values(out.models[host])) delete route.fingerprint; }
  return JSON.stringify({ out, errors: errors.filter(text => !/autoreview/.test(text)) });
}
async function verifyPlan(before, after, packRoot, { main, choices } = {}) {
  if (await comparable(before, packRoot) !== await comparable(after, packRoot) ||
      (main && readerView(main, choices ?? null, packRoot) !== readerView(after, null, packRoot)))
    throw new Error('после переписи итоговые настройки отличались бы от нынешних; перепись не предлагается');
  const known = new Set(failures(before)), added = failures(after).filter(text => !known.has(text));
  if (added.length) throw new Error(`после переписи файл не прошёл бы проверку: ${added.join('; ')}`);
  if (isOldShape(after, packDefaults(packRoot))) throw new Error('после переписи файл остался бы старого вида');
}

// Only a missing store is empty; an unreadable one is an error, so a refusal is neither repeated nor overwritten.
export function readRefusals(env = process.env) {
  let value;
  try { value = readJson(path.join(stateRoot(env), REFUSALS_FILE)); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`память отказов не прочитана: ${error.message}`); }
  if (!object(value) || Object.values(value).some(product => !object(product) || Object.values(product).some(entry => !object(entry))))
    throw new Error(`память отказов ${REFUSALS_FILE} повреждена`);
  return value;
}
const choicesName = repo => path.relative(repo, choicesFileOf(configFile(repo)));
const productKey = (config, repo) => productId(config) ?? path.basename(repo);

const node = `node ${shellWord(path.join(OWN_ROOT, 'scripts', 'settings-check.mjs'))}`;
function render(result, repo, root) {
  const lines = [], name = result.projectName ?? result.product, rewrite = result.offers.find(offer => offer.kind === 'rewrite');
  const models = result.offers.filter(offer => offer.kind === 'model');
  const greptile = result.offers.find(offer => offer.kind === 'greptile');
  const repoArg = `${shellWord(repo)}${root ? ` --root ${shellWord(root)}` : ''}`;
  if (rewrite?.waiting) {
    lines.push(`Настройки ${name} старого вида, всё работает. Предложу обновить файл, когда его будут читать только версии пака, которые понимают новый вид. Чего дождаться:`);
    for (const text of result.waits) lines.push(`- ${text};`);
  } else if (rewrite) {
    const { plan } = rewrite;
    lines.push(`Настройки ${name} старого вида, всё работает. Предлагаю обновить, было / станет:`);
    const deprecated = plan.removed.filter(entry => entry.kind !== 'empty' && entry.field !== 'models.pairingAccepted').map(entry => label(entry.field));
    if (deprecated.length) lines.push(`- убрать устаревшие поля: ${deprecated.join(', ')};`);
    if (plan.pairs) lines.push(`- убрать записи пар моделей (${plan.pairs}): пак их больше не проверяет;`);
    const empty = plan.removed.filter(entry => entry.kind === 'empty').map(entry => label(entry.field));
    if (empty.length) lines.push(`- убрать пустые поля, равные стандарту: ${empty.join(', ')};`);
    if (plan.choices) lines.push(`- перенести выборы из ${choicesName(repo)} в основной файл и удалить его: ${plan.moved.map(([field, value]) => `${field} = ${JSON.stringify(value).slice(0, 60)}`).join(', ') || 'выборов нет'};`);
    if (plan.kept.length) lines.push(`- оставить: ${plan.kept.map(label).join(', ')};`);
    for (const entry of plan.humanText) lines.push(`- текст в ${label(entry.field)} остаётся: «${String(entry.text).slice(0, 120)}»; предлагаю перенести его туда, где его читают люди (например, README продукта);`);
    if (plan.standard.length) lines.push(`- отдельно: роли, записанные моделью, равной стандарту: ${plan.standard.map(entry => `${roleLabel(entry.role)} (${entry.model})`).join(', ')}; оставляю закреплёнными, скажи, если перевести их на «следует за паком»;`);
    if (rewrite.failing.length) lines.push(`- файл и сейчас не проходит проверку (${rewrite.failing.join('; ')}); перепись этого не меняет;`);
  }
  for (const offer of models) lines.push(`${rewrite && !rewrite.waiting ? '- отдельно: ' : `${models.length > 1 || rewrite ? '- ' : ''}`}роль «${roleLabel(offer.role)}» закреплена как ${offer.model}, пак для этой роли выпускает ${offer.packModel}; предлагаю перейти на ${offer.alias} (следует за паком). Без «да» по этому пункту остаётся как есть.${offer.waiting ? ` Записать можно будет после: ${result.waits.join('; ')}.` : ''}`);
  if (models.length && !rewrite) lines.unshift(`Модели ${name}: пак выпустил модели новее закреплённых.`);
  if (rewrite && !rewrite.waiting) lines.push('Модели, глубина, сроки, тестировщик и бот после обновления те же. Если пак стоит ещё на других компьютерах, сначала обнови его там. Обновить?');
  if (greptile) {
    lines.push(`Пользуетесь Greptile в ${name}? Ответ «нет» сохраню в настройках продукта, и Ship перестанет ждать Greptile.`);
    lines.push(greptile.branchConsent
      ? 'Если пользуетесь, предлагаю ревью только по вызову. Базовый прогон стоит один кредит Greptile, повтор расходует ещё один. Можно оставить свою настройку.'
      : `Если пользуетесь, можно оставить свою настройку. Режим «только по вызову» сейчас недоступен: ${greptile.reason}.`);
    lines.push('Кому открыт сервис? Если он открыт внешним пользователям, настоятельно рекомендую включить Security Review в настройках репозитория в Greptile. Для внутреннего или закрытого сервиса рисков меньше, поэтому это рекомендация по желанию. Решение о Security Review любое, оно не влияет на выпуск.');
    lines.push('Если файл читают на других компьютерах, сначала убедитесь, что там установлен пак с поддержкой всех трёх режимов.');
  }
  if (!lines.length) return '';
  const ready = models.filter(offer => !offer.waiting);
  lines.push('', 'Для агента (владельцу не показывай): покажи текст выше владельцу как есть; ответ на каждый пункт даёт только он, ты за него не отвечаешь, оркестратор тоже.');
  if (rewrite && !rewrite.waiting)
    lines.push(`- «да» на обновление: ${node} apply --repo ${repoArg} --consent ${result.consent} --rewrite${rewrite.plan.standard.length ? ' [--follow <роли>, только по «да» на пункт о ролях, равных стандарту]' : ''}${ready.length ? ' [--latest <роли>, только по «да» на их пункты]' : ''}`);
  if (ready.length) lines.push(`- «да» на модель без обновления файла: ${node} apply --repo ${repoArg} --consent ${result.consent} --latest ${ready.map(offer => offer.role).join(',')} (только роли с «да»)`);
  if ((rewrite && !rewrite.waiting) || ready.length)
    lines.push(`- «нет»: ${node} refuse --repo ${repoArg} ${[...(rewrite && !rewrite.waiting ? ['--offer rewrite'] : []), ...ready.map(offer => `--offer model:${offer.role}`)].join(' ')} (только отклонённые пункты); вопрос вернётся со следующим выпуском пака`);
  if (greptile) {
    const apply = `${node} apply --repo ${repoArg} --consent ${result.consent}`;
    const details = '--audience <external|internal> --security-review <on|declined>';
    lines.push(`- «нет» Greptile: ${apply} --greptile none`);
    lines.push(`- «оставить свою»: ${apply} --greptile own ${details}`);
    if (greptile.branchConsent)
      lines.push(`- «по вызову»: ${apply} --greptile on-demand ${details} --branch-consent ${greptile.branchConsent}`);
    lines.push('- Впиши ответы владельца про аудиторию и Security Review. Сделай обычный PR продукта с записанным выбором. Если владелец ответил и на другие пункты, после записи заново проверь настройки перед их применением.');
  }
  lines.push('- apply сверяет файлы заново: изменились после показа — покажи заново; без ответа владельца ничего не запускай.');
  return lines.join('\n');
}

// The check: read only. Returns what to propose and what to wait for.
export async function settingsCheck({ repo, packRoot = OWN_ROOT, home, env = process.env, root = null, host,
  sessionHost = chatHost() ?? 'claude-code', roles } = {}) {
  repo = path.resolve(repo);
  if (!fs.existsSync(configFile(repo))) return { offers: [], waits: [], errors: [], text: '' };
  const input = inputs(repo, packRoot), defaults = packDefaults(packRoot);
  // An unreadable refusal store offers nothing (a «нет» is never repeated); the error line says why.
  const product = productKey(input.main, repo), refused = readRefusals(env)[product]?.[input.version] ?? {};
  const result = { product, projectName: input.main.projectName ?? null, version: input.version, consent: input.consent,
    shape: isOldShape(input.main, defaults) ? 'old' : 'new', choicesFile: input.choicesBytes !== null, offers: [], waits: [], errors: [], refused: Object.keys(refused) };
  let inventory = null;
  const getInventory = () => inventory ??= collectReadersInventory({
    repo, config: input.main, home, env, root, host,
    codexTimeoutMs: host?.codexTimeoutMs ?? CHECK_CODEX_LIST_TIMEOUT_MS,
    codexRetries: 0,
    codexSlowMs: host?.codexSlowMs ?? CHECK_CODEX_SLOW_MS,
    checkAbsentDev: false,
  });
  let readers = null;
  const confirm = () => readers ??= evaluateReaders(getInventory());
  if ((result.shape === 'old' || result.choicesFile) && !refused.rewrite) {
    try {
      const plan = rewritePlan(input.main, input.choices, packRoot, choicesName(repo));
      await verifyPlan(plan.merged, plan.after, packRoot, input);
      const state = confirm();
      result.waits = state.waits;
      result.offers.push({ kind: 'rewrite', waiting: !state.ok, failing: failures(plan.merged), plan: { ...plan, merged: undefined, after: state.ok ? plan.after : undefined } });
    } catch (error) { result.errors.push(error.message); }
  }
  const merged = overlayChoices(input.main, input.choices);
  for (const offer of legacyOffers(merged, packRoot)) {
    if (refused[`model:${offer.role}`]) continue;
    // Into a new-shape main file the alias goes only while every reader understands it; a choices file is read by
    // the new pack alone.
    const intoMain = result.shape === 'new' && !result.choicesFile;
    if (intoMain && !confirm().ok) { result.waits = readers.waits; offer.waiting = true; }
    result.offers.push({ kind: 'model', ...offer });
  }
  if (input.main.orchestration?.ship?.greptile === undefined && supportsGreptile(packRoot) &&
      greptileReaders({ inventory: getInventory() }).ok) {
    const { branchConsent, reason } = greptileBranchOffer(repo, host?.github);
    result.offers.push({ kind: 'greptile', branchConsent, reason });
  }
  result.text = render(result, repo, root);
  const config = { ...merged, orchestration: input.main.orchestration };
  try {
    const delivery = deliveryConfig(config, packRoot);
    const targetRefusal = ciVerificationTargetRefusal(config.deploy);
    if (!delivery.releaseVerification || targetRefusal) {
      const productSlug = productId(input.main);
      const registryRoot = root ?? (productSlug ? productFolder(path.join(stateRoot(env), 'orchestrator'), productSlug) : null);
      const activeCi = registryRoot ? unfinishedCiPinnedAttempts(registryRoot, { attemptState: host?.attemptState }) : [];
      if (activeCi.length) {
        const names = activeCi.map(item => `${item.issue}${item.attempt ? ` a${item.attempt}` : ''}`).join(', ');
        if (!delivery.releaseVerification) {
          result.errors.push(`нельзя выключать orchestration.delivery.releaseVerification, пока есть незавершённые попытки с пином CI (${names})`);
        }
        if (targetRefusal) {
          result.errors.push(`нельзя менять deploy.targets на несовместимые с CI, пока есть незавершённые попытки с пином CI (${names}): ${targetRefusal}`);
        }
      }
    }
  } catch (error) { result.errors.push(error.message); }
  try { validateLinearEstimatesConfig(merged.linearEstimates); }
  catch (error) { result.errors.push(error.message); }
  try { validateProjectLabelsConfig(merged.projectLabels); }
  catch (error) { result.errors.push(error.message); }
  let workers = [];
  try { workers = workerAssignments(config, packRoot); }
  catch (error) { result.errors.push(error.message); }
  const deliveries = [...new Set(workers.map(({ name }) => name))]
    .map(transport => ({ transport, ...(host?.delivery ?? deliveryReadiness)(transport, { cwd: repo, env, config, packRoot }) }));
  if (deliveries.length) result.delivery = deliveries[0];
  if (deliveries.length > 1) result.complexDelivery = deliveries[1];
  const unavailable = deliveries.filter(({ ok }) => !ok).map(({ transport, reason }) => {
    const sources = [...new Set(workers.filter(({ name }) => name === transport).map(({ source }) => source))];
    return `Исполнитель задач ${transport} (${sources.join(', ')}) не сможет вести задачи на этом компьютере: ${reason}.`;
  });
  result.text = [...unavailable, result.text].filter(Boolean).join('\n');
  const models = await startupModels(config, { sessionHost, roles, workers, packRoot, env, host });
  result.errors.push(...models.errors);
  result.warnings = [...(inventory?.warnings ?? []), ...models.warnings];
  const duplicateWarning = duplicateConfigWarning(repo);
  if (duplicateWarning) result.warnings.push(duplicateWarning);
  const toolsWarning = toolConfigWarning(merged);
  if (toolsWarning) result.warnings.push(toolsWarning);
  const [ordinary, complex] = workers;
  if (ordinary?.name === 'claude-cli' && complex?.name === 'codex-cli' && complex.fallback)
    result.warnings.push('сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Claude');
  if (ordinary?.name === 'agy-cli' && complex?.name === 'codex-cli' && complex.fallback)
    result.warnings.push('сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Antigravity');
  return result;
}

function refusedChange(message) { return Object.assign(new Error(message), { code: 'SHOW_AGAIN' }); }
function choiceRefusal(message) { return Object.assign(new Error(`choice: ${message}`), { code: 'CHOICE_REFUSED' }); }
const waitError = (what, readers) => Object.assign(new Error(`${what} пока нельзя, дождаться: ${readers.waits.join('; ')}`), { code: 'WAIT' });

// S8: the rewrite journal. Before the main file is replaced, the consent and the digest of the exact new main file go
// to the state root; a rewrite stopped between the main file and the choices file is finished only when the main file
// is that very output and the choices file is the one shown.
const journalFile = (env, repo) => path.join(stateRoot(env), 'settings', `rewrite-${sha(path.resolve(repo)).slice(0, 16)}.json`);
function readJournal(file) {
  try { return readJson(file); } catch (error) { if (error.code === 'ENOENT') return null; throw new Error(`журнал переписи ${file} не прочитан: ${error.message}`); }
}
// The settings lock of a writer that died stays behind; a holder whose process is gone is moved aside first.
function reclaimDeadLock(lockFile) {
  if (!fs.existsSync(lockFile)) return;
  withLockSync(`${lockFile}.reclaim`, () => {
    let holder;
    try { holder = readJson(lockFile); } catch { return; }
    if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 || holder.pid === process.pid || typeof holder.lockId !== 'string') return;
    try { process.kill(holder.pid, 0); return; } catch (error) { if (error.code !== 'ESRCH') return; }
    // Move it only while it is still the same dead holder's lock.
    const aside = `${lockFile}.dead-${crypto.randomUUID()}`;
    try { fs.renameSync(lockFile, aside); } catch { return; }
    let moved;
    try { moved = readJson(aside); } catch { moved = null; }
    if (moved?.lockId !== holder.lockId) { try { fs.linkSync(aside, lockFile); } catch { /* the path was taken meanwhile */ } }
    fs.rmSync(aside, { force: true });
  }, SETTINGS_LOCK_OPTIONS);
}

// Only the verified bytes may be written. Even a refusal from probing can be stale.
async function checkedSettingsWrite(input, prepare) {
  let write, refusal;
  try { write = await prepare(); } catch (error) { refusal = error; }
  const lock = settingsLockFile(input.mainFile);
  reclaimDeadLock(lock);
  return withLockSync(lock, () => {
    if (!sameSettingsInput(input)) return null;
    if (refusal) throw refusal;
    return write();
  }, SETTINGS_LOCK_OPTIONS);
}

export async function settingsChoose({ repo, values, unless, packRoot = OWN_ROOT, home, env = process.env, root = null, host } = {}) {
  repo = path.resolve(repo);
  const options = { repo, packRoot, home, env, root, host };
  for (;;) {
    const input = settingsSnapshot(repo);
    const saved = await checkedSettingsWrite(input, async () => {
      const { file, current, before, after } = choicePlan(input, values, { unless, packRoot });
      const beforeTransport = input.main.orchestration?.transport;
      const transport = file === input.mainFile ? current.orchestration?.transport : beforeTransport;
      const warnings = await checkChangedModels(before, after, { ...options, beforeTransport, transport, selectedRoles: modelRolesInChoice(values) });
      // Dispatch reads only the main-file transport. Keep the MONO-572 Linear probe outside the lock.
      if (Object.hasOwn(values, 'orchestration.transport') || Object.hasOwn(values, 'orchestration')) {
        if (file !== input.mainFile) throw choiceRefusal('orchestration.transport is read from the main settings file; rewrite the file to the new shape first (settings-check.mjs)');
        const transports = new Set(workerAssignments(current, packRoot).map(({ name }) => name));
        for (const name of transports) {
          if (['claude-code-desktop', 'fallback'].includes(name)) continue;
          const ready = (host?.delivery ?? deliveryReadiness)(name, { cwd: repo, env, config: current, packRoot });
          if (!ready.ok) throw choiceRefusal(ready.reason);
        }
      }
      const targetBefore = file === input.mainFile ? input.main : input.choices ?? {};
      if (Object.keys(values).some(key => key === 'orchestration' || key.startsWith('orchestration.delivery') || key === 'deploy' || key.startsWith('deploy.'))) {
        let nextDelivery;
        try { nextDelivery = deliveryConfig(after, packRoot); }
        catch (error) { throw choiceRefusal(error.message); }
        const beforeCi = before.orchestration?.delivery?.ciVerification != null || input.main.orchestration?.delivery?.ciVerification != null;
        const productSlug = productId(after) ?? productId(input.main);
        const registryRoot = root ?? (productSlug ? productFolder(path.join(stateRoot(env), 'orchestrator'), productSlug) : null);
        let activeCi = [];
        if (beforeCi || !nextDelivery.releaseVerification || Object.keys(values).some(key => key === 'deploy' || key.startsWith('deploy.'))) {
          try { activeCi = registryRoot ? unfinishedCiPinnedAttempts(registryRoot, { attemptState: host?.attemptState }) : []; }
          catch (error) { throw choiceRefusal(error.message); }
        }
        if (beforeCi || activeCi.length) {
          const why = beforeCi
            ? 'пока включён orchestration.delivery.ciVerification'
            : `пока есть незавершённые попытки с пином CI (${activeCi.map(item => `${item.issue}${item.attempt ? ` a${item.attempt}` : ''}`).join(', ')})`;
          if (!nextDelivery.releaseVerification) {
            throw choiceRefusal(`нельзя выключать orchestration.delivery.releaseVerification, ${why}`);
          }
          const targetRefusal = ciVerificationTargetRefusal(after.deploy);
          if (targetRefusal) {
            throw choiceRefusal(`нельзя менять deploy.targets на несовместимые с CI, ${why}: ${targetRefusal}`);
          }
        }
      }
      checkStageReaders(targetBefore, current, { ...options, config: input.main });
      return () => { writeFileAtomic(file, current); return { file, warnings }; };
    });
    if (saved) return saved;
  }
}

async function applyGreptile({ repo, input, consent, greptile, branchConsent, packRoot, home, env, root, host }) {
  if (!supportsGreptile(packRoot)) throw waitError('записать выбор Greptile', { waits: ['пак с поддержкой всех трёх режимов Greptile'] });
  if (input.consent !== consent || input.main.orchestration?.ship?.greptile !== undefined)
    throw refusedChange('файл настроек изменился после показа: покажи вопрос про Greptile заново');
  const next = structuredClone(input.main);
  next.orchestration ??= {};
  if (!object(next.orchestration)) throw new Error('orchestration должна быть объектом');
  next.orchestration.ship ??= {};
  if (!object(next.orchestration.ship)) throw new Error('orchestration.ship должна быть объектом');
  next.orchestration.ship.greptile = greptile;
  const mode = shipBotMode(next);
  if (mode === null) throw new Error('нужен ответ про Greptile');
  if ((mode === 'on-demand') !== Boolean(branchConsent))
    throw new Error('выбор «по вызову» требует --branch-consent из показанного вопроса');
  const saved = await checkedSettingsWrite(input, () => {
    const readers = greptileReaders({ repo, config: input.main, home, env, root, host });
    if (!readers.ok) throw waitError('записать выбор Greptile', readers);
    const offer = mode === 'on-demand' ? greptileBranchOffer(repo, host?.github) : null;
    if (offer && offer.branchConsent !== branchConsent)
      throw refusedChange(`покажи вопрос про Greptile заново: ${offer.reason ?? 'правила ветки или .greptile/config.json изменились'}`);
    return () => {
      if (!offer) {
        writeFileAtomic(input.mainFile, next);
        return { file: input.mainFile, greptile };
      }
      const { current } = offer;
      if (readGreptileConfig(repo).bytes !== current.bytes)
        throw refusedChange('.greptile/config.json изменился во время записи: покажи вопрос заново');
      const output = { ...current.config, autoReview: [] };
      writeFileAtomic(current.file, output);
      try { writeFileAtomic(input.mainFile, next); }
      catch (error) {
        // Leave an editor's later write alone. Otherwise restore the original bytes.
        if (readGreptileConfig(repo).bytes === serialize(output)) {
          if (current.bytes === null) fs.unlinkSync(current.file);
          else writeFileBytesAtomic(current.file, current.bytes);
        }
        throw error;
      }
      return { file: input.mainFile, greptile, greptileFile: current.file };
    };
  });
  if (!saved) throw refusedChange('файл настроек изменился после показа: покажи вопрос про Greptile заново');
  return saved;
}

// After the person's «да»: `rewrite` (the shown plan), `follow` (roles equal to the standard that follow the pack from
// now on), `latest` (roles with an older model that move to the family's alias). Each list needs its own «да».
// Reader and model probes run before the settings lock. Consent still binds the exact pair shown.
export async function settingsApply({ repo, consent, rewrite = false, follow = [], latest = [], greptile, branchConsent, packRoot = OWN_ROOT, home, env = process.env, root = null, host } = {}) {
  repo = path.resolve(repo);
  if (greptile !== undefined) {
    if (rewrite || follow.length || latest.length) throw new Error('--greptile applies one answer separately');
    return applyGreptile({ repo, input: inputs(repo, packRoot), consent, greptile, branchConsent, packRoot, home, env, root, host });
  }
  if (!rewrite && !latest.length) throw new Error('nothing to apply: --rewrite and/or --latest ROLE');
  if (follow.length && !rewrite) throw new Error('--follow goes with --rewrite');
  const input = inputs(repo, packRoot), lockFile = settingsLockFile(input.mainFile), journal = journalFile(env, repo);
  const state = () => readersState({ repo, config: input.main, home, env, root, host });
  if (input.consent !== consent) {
    const record = rewrite ? readJournal(journal) : null;
    if (record && record.consent === consent && input.choicesBytes !== null && sha(input.mainBytes) === record.output &&
        sha(input.choicesBytes) === record.choices) {
      reclaimDeadLock(lockFile);
      return withLockSync(lockFile, () => {
        if (!sameSettingsInput(input)) throw refusedChange('файл настроек изменился во время записи: покажи «было / станет» заново');
        fs.rmSync(input.choicesFile);
        fs.rmSync(journal, { force: true });
        return { file: input.mainFile, resumed: true, removedChoices: true };
      }, SETTINGS_LOCK_OPTIONS);
    }
    throw refusedChange('файл настроек изменился после показа: покажи «было / станет» заново');
  }
  const refused = readRefusals(env)[productKey(input.main, repo)]?.[input.version] ?? {};
  if (rewrite && refused.rewrite) throw refusedChange('владелец отказался от переписи в этом выпуске пака');
  for (const role of latest) if (refused[`model:${role}`]) throw refusedChange(`владелец отказался от перехода роли ${role} в этом выпуске пака`);
  const offers = legacyOffers(overlayChoices(input.main, input.choices), packRoot);
  for (const role of latest) if (!offers.some(offer => offer.role === role)) throw new Error(`no older-model offer for ${role}`);
  const alias = role => offers.find(offer => offer.role === role).alias;
  const beforeTransport = input.main.orchestration?.transport;
  const options = { repo, packRoot, home, env, root, host, beforeTransport, transport: beforeTransport };
  if (!rewrite) {
    const values = Object.fromEntries(latest.map(role => [`models.roles.${role}.model`, alias(role)]));
    const saved = await checkedSettingsWrite(input, async () => {
      const { file, current, before, after } = choicePlan(input, values, { packRoot });
      const warnings = await checkChangedModels(before, after, options);
      // An alias goes into a new-shape main file only while every reader understands it.
      if (file === input.mainFile) {
        const readers = state();
        if (!readers.ok) throw waitError('записать', readers);
      }
      return () => { writeFileAtomic(file, current); return { file, latest, warnings }; };
    });
    if (!saved) throw refusedChange('файл настроек изменился после показа: покажи заново');
    return saved;
  }
  if (!isOldShape(input.main) && input.choicesBytes === null) throw refusedChange('файл уже нового вида: переписывать нечего');
  const plan = rewritePlan(input.main, input.choices, packRoot, choicesName(repo));
  for (const role of follow) {
    if (!plan.standard.some(entry => entry.role === role)) throw new Error(`${role} is not a role written with the standard model`);
    removeField(plan.after, `models.roles.${role}.model`);
  }
  await verifyPlan(plan.merged, plan.after, packRoot, input);
  for (const role of latest) plan.after.models.roles[role].model = alias(role);
  for (const role of latest) for (const host of HOSTS) roleRoute(role, plan.after, { host, packRoot });
  const output = serialize(plan.after);
  const saved = await checkedSettingsWrite(input, async () => {
    const warnings = await checkChangedModels(plan.merged, plan.after, { ...options, rewrite: true, transport: plan.after.orchestration?.transport });
    const inventory = collectReadersInventory({ repo, config: input.main, home, env, root, host });
    const readers = evaluateReaders(inventory);
    if (!readers.ok) throw waitError('переписать', readers);
    checkStageReaders(input.main, plan.after, { ...options, config: input.main, inventory });
    return () => {
      if (input.choicesBytes !== null) atomicJson(journal, { consent, repo, output: sha(output), choices: sha(input.choicesBytes), at: new Date().toISOString() });
      writeFileAtomic(input.mainFile, plan.after);
      if (input.choicesBytes !== null) {
        // Keep a concurrent editorial write, even from an editor that takes no lock.
        if (!sameSettingsBytes({ ...input, mainBytes: Buffer.from(output) })) {
          let current;
          try { current = fs.readFileSync(input.mainFile, 'utf8'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (current === output) writeFileBytesAtomic(input.mainFile, input.mainBytes);
          fs.rmSync(journal, { force: true });
          throw refusedChange('файл настроек изменился во время записи: покажи «было / станет» заново');
        }
        fs.rmSync(input.choicesFile); fs.rmSync(journal, { force: true });
      }
      return { file: input.mainFile, removedChoices: input.choicesBytes !== null, follow, latest, bytes: output.length, warnings };
    };
  });
  if (!saved) throw refusedChange('файл настроек изменился после показа: покажи «было / станет» заново');
  return saved;
}

// «нет»: remembered for this product and pack release; a later edit in the same release does not reopen the question.
export function settingsRefuse({ repo, offers, packRoot = OWN_ROOT, env = process.env, at = new Date().toISOString() }) {
  repo = path.resolve(repo);
  if (!offers?.length || offers.some(offer => offer !== 'rewrite' && !/^model:[a-z-]+$/.test(offer))) throw new Error('--offer rewrite|model:ROLE required');
  const config = readJson(configFile(repo)), product = productKey(config, repo), version = packVersion(packRoot);
  const file = path.join(stateRoot(env), REFUSALS_FILE);
  return withLockSync(`${file}.lock`, () => {
    const all = readRefusals(env), entry = ((all[product] ??= {})[version] ??= {});
    for (const offer of offers) entry[offer] = at;
    atomicJson(file, all);
    return { file, product, version, offers };
  });
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'check';
  const options = { offers: [], follow: [], latest: [] };
  try {
    while (argv.length) {
      const arg = argv.shift();
      if (arg === '--json') options.json = true;
      else if (arg === '--rewrite') options.rewrite = true;
      else if (['--repo', '--consent', '--root', '--offer', '--follow', '--latest', '--greptile', '--audience', '--security-review', '--branch-consent', '--host', '--roles'].includes(arg)) {
        const value = argv.shift();
        if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
        if (arg === '--offer') options.offers.push(value);
        else if (arg === '--follow' || arg === '--latest') options[arg.slice(2)].push(...value.split(',').filter(Boolean));
        else options[arg.slice(2)] = value;
      } else throw new Error(`unknown argument ${arg}`);
    }
    if (['greptile', 'audience', 'security-review', 'branch-consent'].some(key => options[key] !== undefined) &&
        (command !== 'apply' || options.greptile === undefined)) throw new Error('Greptile options require apply --greptile MODE');
    if ((options.host !== undefined || options.roles !== undefined) && command !== 'check') throw new Error('--host and --roles are check options');
    if (options.host !== undefined && !CHAT_HOSTS.includes(options.host)) throw new Error('--host must be claude-code, codex or antigravity');
    if (!options.repo || !['check', 'apply', 'refuse'].includes(command)) {
      console.log('Usage: settings-check.mjs [check] --repo DIR [--root STATE] [--json] [--host claude-code|codex|antigravity] [--roles ROLE,...]\n       settings-check.mjs apply --repo DIR --consent TOKEN [--rewrite] [--follow ROLE,...] [--latest ROLE,...]\n       settings-check.mjs apply --repo DIR --consent TOKEN --greptile MODE [--audience AUDIENCE --security-review ANSWER] [--branch-consent TOKEN]\n       settings-check.mjs refuse --repo DIR --offer rewrite|model:ROLE [--offer ...]');
      process.exitCode = 2;
    } else if (command === 'check') {
      // The check never stops a stage entry: a failure is one line and exit 0.
      try {
        const result = await settingsCheck({ repo: options.repo, root: options.root ? path.resolve(options.root) : null,
          sessionHost: options.host, roles: options.roles?.split(',').filter(Boolean) });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          for (const message of [...result.errors, ...(result.warnings ?? [])]) console.log(`Проверка настроек: ${message}`);
          if (result.text) console.log(result.text);
        }
      } catch (error) { console.log(`Проверка настроек не удалась: ${error.message}`); }
    } else if (command === 'apply') {
      const greptile = options.greptile === undefined ? undefined : { mode: options.greptile,
        ...(options.audience === undefined ? {} : { audience: options.audience }),
        ...(options['security-review'] === undefined ? {} : { securityReview: options['security-review'] }) };
      const result = await settingsApply({ repo: options.repo, consent: options.consent, rewrite: options.rewrite, follow: options.follow, latest: options.latest,
        greptile, branchConsent: options['branch-consent'], root: options.root ? path.resolve(options.root) : null });
      console.log(JSON.stringify(result));
    } else console.log(JSON.stringify(settingsRefuse({ repo: options.repo, offers: options.offers })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = ['SHOW_AGAIN', 'CHOICE_REFUSED'].includes(error.code) ? 3 : error.code === 'WAIT' ? 4 : 1;
  }
}
