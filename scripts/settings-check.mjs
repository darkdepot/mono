#!/usr/bin/env node
// MONO-549 (U10, U11, U16): the one check a session with a person runs at its start (orchestrator session start and
// the entry of every stage that talks to a person). It notices an old-shape settings file and roles pinned to an older
// model name, and prints what to propose: «было / станет» for the rewrite and a separate item for each older model.
// Nothing is written by `check`. `apply` writes only after the person's «да», only what was shown (the consent binds
// the bytes of the main file and of the choices file and the pack version), only while every reader of the file is
// confirmed to read the new shape (U10), and only when the effective settings stay the same. `refuse` remembers a «нет»
// per product and pack release in the state root, so the question does not come back before the next release.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicJson, isMain, processTable, readJson, stateRoot, withLockSync } from './runtime.mjs';
import { CHOICES_FILE, CONFIG_FILE, SETTINGS_DEFAULTS_FILE, SETTINGS_LOCK_OPTIONS, deprecatedFields, isOldShape, overlayChoices,
  packDefaults, productId, roleRoute, settingsLockFile, writeChoice, writeFileAtomic } from './settings.mjs';
import { claudeProfiles, cwdOf, installed, pluginCopies } from './pack-install.mjs';
import { attemptState } from './orchestrator/command-state.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { validateConfig } from './project-config.mjs';
import { ROLE_LABELS } from './settings-show.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTS = ['claude-code', 'codex'];
// The full-set marker (S12): a pack whose defaults file carries it reads a rewritten file. Later releases keep it (U17).
export const FULL_SET_MARKER = 'fullSet';
export const REFUSALS_FILE = 'settings/refusals.json';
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
function defaultsTime(folder) {
  try { return fs.statSync(path.join(folder, SETTINGS_DEFAULTS_FILE)).mtimeMs; } catch { return 0; }
}

// The two inputs a consent binds (S8) and the pack release that shows the plan.
function inputs(repo, packRoot) {
  const mainFile = path.join(repo, CONFIG_FILE), choicesFile = path.join(repo, CHOICES_FILE);
  const mainBytes = fs.readFileSync(mainFile), choicesBytes = fs.existsSync(choicesFile) ? fs.readFileSync(choicesFile) : null;
  const version = packVersion(packRoot);
  const pack = sha(`${version}\n${fs.readFileSync(path.join(packRoot, SETTINGS_DEFAULTS_FILE), 'utf8')}`).slice(0, 12);
  return { mainFile, choicesFile, mainBytes, choicesBytes, main: JSON.parse(mainBytes), choices: choicesBytes === null ? null : JSON.parse(choicesBytes),
    version, consent: `${sha(mainBytes).slice(0, 12)}.${choicesBytes === null ? 'none' : sha(choicesBytes).slice(0, 12)}.${pack}` };
}

// U10: who reads the product file. Every installation of the plugin (Claude profiles of this home, the Codex home and
// the profiles of the attempts' pack folders), every project copy (mono@mono-dev or a project install of this
// product), every open session of the product and every attempt of its registry that has not landed must read the new
// shape: their pack folder's defaults file carries the full-set marker. An open session counts once it started after
// the last of those folders was installed (the loaded skill can then only come from one of them, as fresh() in
// pack-install.mjs checks a fresh session); a session that started earlier, or whose start or folder is unknown, is
// waited for. The session running this check is confirmed by its own pack root. Other computers are not polled.
export function readersState({ repo, config, home = os.homedir(), env = process.env, root = null, host = {} } = {}) {
  const h = { processes: processTable, cwdOf, installed, profiles: claudeProfiles, copies: pluginCopies, attemptState, ...host };
  const waits = [], readers = [];
  const wait = text => { if (!waits.includes(text)) waits.push(text); };
  const check = (folder, what, version, at) => {
    if (!folder || !path.isAbsolute(folder) || !fs.existsSync(folder)) return wait(`${what}: папка пака недоступна (${folder ?? 'не указана'})`);
    if (!hasFullSet(folder)) return wait(`${what}: пак ${version ?? 'неизвестной версии'} читает только старый вид файла; обнови его до этой версии`);
    readers.push({ what, folder, version: version ?? null, at: Math.max(Date.parse(at ?? '') || 0, defaultsTime(folder)) });
  };
  // The product's registry: attempts that have not landed, and the profiles of their pack folders.
  const product = productId(config);
  const registryRoot = root ?? (product ? path.join(stateRoot(env), 'orchestrator', product) : null);
  let workers = {};
  if (registryRoot && fs.existsSync(path.join(registryRoot, 'workers.json'))) {
    try { workers = readJson(path.join(registryRoot, 'workers.json')); if (!object(workers)) throw new Error('not an object'); }
    catch (error) { wait(`реестр попыток ${registryRoot} не прочитан: ${error.message}`); workers = {}; }
  }
  const claudeDirs = new Set([path.join(home, '.claude')]);
  try { for (const dir of h.profiles(home)) claudeDirs.add(dir); } catch (error) { wait(`профили Claude не прочитаны: ${error.message}`); }
  for (const [key, entry] of Object.entries(workers)) {
    const at = typeof entry?.packRoot === 'string' ? entry.packRoot.indexOf(`${path.sep}plugins${path.sep}cache${path.sep}`) : -1;
    if (at > 0) claudeDirs.add(entry.packRoot.slice(0, at));
    let state;
    try { state = h.attemptState(registryRoot, entry, config).state; } catch { state = 'active'; }
    if (state === 'landed') continue;
    const name = `${entry?.issue ?? key} a${entry?.attempt ?? '?'}`;
    if (typeof entry?.packRoot !== 'string' || !fs.existsSync(entry.packRoot) || !hasFullSet(entry.packRoot))
      wait(`незавершённая попытка ${name} на паке ${entry?.packVersion ?? 'неизвестной версии'}: дождаться её вливания или остановки`);
  }
  // (a) installations of the plugin.
  const claudePlaces = [...claudeDirs].filter(dir => fs.existsSync(dir));
  for (const place of claudePlaces) {
    let entries;
    try { entries = h.installed({ kind: 'claude', place }, env); } catch (error) { wait(`установка Claude в ${place} не прочитана: ${error.message}`); continue; }
    for (const row of entries) check(row.installPath, `установка Claude в ${place}`, row.version, row.lastUpdated);
  }
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, '.codex'));
  const codexPlaces = [];
  if (fs.existsSync(codexHome)) {
    try {
      for (const row of h.installed({ kind: 'codex', place: codexHome }, env)) check(row.installPath, `установка Codex в ${codexHome}`, row.version, null);
      codexPlaces.push({ kind: 'codex', place: codexHome });
    } catch (error) {
      let mentions = false;
      try { mentions = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').includes('mono-marketplace'); } catch { /* no config */ }
      if (mentions) wait(`установка Codex в ${codexHome} не прочитана: ${error.message.split('\n')[0]}`);
    }
  }
  // (b) project copies of this product (or user-wide development copies) and open sessions of the product.
  let copies = [];
  try { copies = h.copies(claudePlaces, codexPlaces, env); } catch (error) { wait(`копии плагина не прочитаны: ${error.message}`); }
  const inside = (file, dir) => typeof file === 'string' && (file === dir || file.startsWith(dir + path.sep));
  for (const copy of copies) if (!copy.projectPath || inside(path.resolve(copy.projectPath), repo) || inside(repo, path.resolve(copy.projectPath)))
    check(copy.installPath, `копия плагина ${copy.plugin}${copy.projectPath ? ` в ${copy.projectPath}` : ''}`, copy.version, copy.lastUpdated);
  let rows = [];
  try { rows = h.processes(); } catch (error) { wait(`список открытых сессий не прочитан: ${error.message}`); }
  const ancestors = new Set();
  for (let pid = process.pid, guard = 0; pid > 1 && guard < 64; guard++) { ancestors.add(pid); pid = rows.find(row => row.pid === pid)?.ppid ?? 0; }
  const places = [repo];
  try {
    for (const line of execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n'))
      if (line.startsWith('worktree ')) places.push(path.resolve(line.slice(9)));
  } catch { /* not a git checkout: the folder alone */ }
  const installedAt = Math.max(0, ...readers.map(row => row.at));
  for (const row of rows) {
    const command = /(?:^|[\s/])(claude|codex)(?:\.(?:js|mjs))?(?:\s|$)/.exec(row.command ?? '')?.[1];
    if (!command || row.state?.startsWith('Z') || ancestors.has(row.pid)) continue;
    let cwd;
    try { cwd = h.cwdOf(row.pid); } catch { wait(`сессия ${command} (pid ${row.pid}): папка не читается; дождаться её закрытия`); continue; }
    if (!places.some(dir => inside(path.resolve(cwd), dir))) continue;
    if (!Number.isFinite(row.procStartEpoch) || row.procStartEpoch <= installedAt)
      wait(`открытая сессия ${command} (pid ${row.pid}) в ${cwd} начата до обновления пака: дождаться её закрытия`);
  }
  return { ok: waits.length === 0, waits, readers, root: registryRoot };
}

const familyOf = (defaults, engine) => Object.entries(defaults.models.families).find(([, value]) => value === engine)?.[0] ?? null;
const bare = route => { const { fingerprint, ...rest } = route; return rest; };

// R7, AE5: a role pinned (by the product) to a name in the pack's list of older names for its role and family gets a
// separate offer to follow the pack with the family's alias. A name outside the list is the product's choice.
export function legacyOffers(config, packRoot = OWN_ROOT) {
  const defaults = packDefaults(packRoot), offers = [];
  for (const [role, route] of Object.entries(config?.models?.roles ?? {})) {
    if (role === 'autoreview' || !object(route) || typeof route.model !== 'string' || Object.hasOwn(defaults.models.aliases, route.model)) continue;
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
export function rewritePlan(main, choices, packRoot = OWN_ROOT) {
  const defaults = packDefaults(packRoot), merged = overlayChoices(main, choices), after = structuredClone(merged), removed = [];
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
    if (!object(route) || typeof route.model !== 'string' || Object.hasOwn(defaults.models.aliases, route.model)) continue;
    const without = structuredClone(after);
    delete without.models.roles[role].model;
    try {
      if (HOSTS.every(host => JSON.stringify(bare(roleRoute(role, after, { host, packRoot }))) === JSON.stringify(bare(roleRoute(role, without, { host, packRoot })))))
        standard.push({ role, model: route.model });
    } catch { /* a role that does not resolve is not offered */ }
  }
  return { merged, after, removed, pairs, humanText, kept, standard, choices: choices !== null && choices !== undefined };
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
async function verifyPlan(before, after, packRoot) {
  if (await comparable(before, packRoot) !== await comparable(after, packRoot)) throw new Error('после переписи итоговые настройки отличались бы от нынешних; перепись не предлагается');
  const known = new Set(failures(before)), added = failures(after).filter(text => !known.has(text));
  if (added.length) throw new Error(`после переписи файл не прошёл бы проверку: ${added.join('; ')}`);
  if (isOldShape(after, packDefaults(packRoot))) throw new Error('после переписи файл остался бы старого вида');
}

export function readRefusals(env = process.env) {
  try { const value = readJson(path.join(stateRoot(env), REFUSALS_FILE)); return object(value) ? value : {}; } catch { return {}; }
}
const productKey = (config, repo) => productId(config) ?? path.basename(repo);

const node = `node ${JSON.stringify(path.join(OWN_ROOT, 'scripts', 'settings-check.mjs')).replace(/^"(.*)"$/, (match, inner) => /\s/.test(inner) ? match : inner)}`;
function render(result, repo) {
  const lines = [], name = result.projectName ?? result.product, rewrite = result.offers.find(offer => offer.kind === 'rewrite');
  const models = result.offers.filter(offer => offer.kind === 'model');
  const repoArg = JSON.stringify(repo).replace(/^"(.*)"$/, (match, inner) => /\s/.test(inner) ? match : inner);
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
    if (plan.choices) lines.push(`- перенести выборы из ${CHOICES_FILE} в основной файл и удалить его;`);
    if (plan.kept.length) lines.push(`- оставить: ${plan.kept.map(label).join(', ')};`);
    for (const entry of plan.humanText) lines.push(`- текст в ${label(entry.field)} остаётся: «${String(entry.text).slice(0, 120)}»; предлагаю перенести его туда, где его читают люди (например, README продукта);`);
    if (plan.standard.length) lines.push(`- отдельно: роли, записанные моделью, равной стандарту: ${plan.standard.map(entry => `${roleLabel(entry.role)} (${entry.model})`).join(', ')}; оставляю закреплёнными, скажи, если перевести их на «следует за паком»;`);
    if (rewrite.failing.length) lines.push(`- файл и сейчас не проходит проверку (${rewrite.failing.join('; ')}); перепись этого не меняет;`);
  }
  for (const offer of models) lines.push(`${rewrite && !rewrite.waiting ? '- отдельно: ' : `${models.length > 1 || rewrite ? '- ' : ''}`}роль «${roleLabel(offer.role)}» закреплена как ${offer.model}, пак для этой роли выпускает ${offer.packModel}; предлагаю перейти на ${offer.alias} (следует за паком). Без «да» по этому пункту остаётся как есть.${offer.waiting ? ` Записать можно будет после: ${result.waits.join('; ')}.` : ''}`);
  if (!lines.length) return '';
  if (models.length && !rewrite) lines.unshift(`Модели ${name}: пак выпустил модели новее закреплённых.`);
  if (rewrite && !rewrite.waiting) lines.push('Модели, глубина, сроки, тестировщик и бот после обновления те же. Если пак стоит ещё на других компьютерах, сначала обнови его там. Обновить?');
  const ready = models.filter(offer => !offer.waiting);
  lines.push('', 'Для агента (владельцу не показывай): покажи текст выше владельцу как есть; ответ на каждый пункт даёт только он, ты за него не отвечаешь, оркестратор тоже.');
  if (rewrite && !rewrite.waiting)
    lines.push(`- «да» на обновление: ${node} apply --repo ${repoArg} --consent ${result.consent} --rewrite${rewrite.plan.standard.length ? ' [--follow <роли>, только по «да» на пункт о ролях, равных стандарту]' : ''}${ready.length ? ' [--latest <роли>, только по «да» на их пункты]' : ''}`);
  if (ready.length) lines.push(`- «да» на модель без обновления файла: ${node} apply --repo ${repoArg} --consent ${result.consent} --latest ${ready.map(offer => offer.role).join(',')} (только роли с «да»)`);
  if ((rewrite && !rewrite.waiting) || ready.length)
    lines.push(`- «нет»: ${node} refuse --repo ${repoArg} ${[...(rewrite && !rewrite.waiting ? ['--offer rewrite'] : []), ...ready.map(offer => `--offer model:${offer.role}`)].join(' ')} (только отклонённые пункты); вопрос вернётся со следующим выпуском пака`);
  lines.push('- apply сверяет файлы заново: изменились после показа — покажи заново; без ответа владельца ничего не запускай.');
  return lines.join('\n');
}

// The check: read only. Returns what to propose and what to wait for.
export async function settingsCheck({ repo, packRoot = OWN_ROOT, home, env = process.env, root = null, host } = {}) {
  repo = path.resolve(repo);
  if (!fs.existsSync(path.join(repo, CONFIG_FILE))) return { offers: [], waits: [], errors: [], text: '' };
  const input = inputs(repo, packRoot), defaults = packDefaults(packRoot);
  const product = productKey(input.main, repo), refused = readRefusals(env)[product]?.[input.version] ?? {};
  const result = { product, projectName: input.main.projectName ?? null, version: input.version, consent: input.consent,
    shape: isOldShape(input.main, defaults) ? 'old' : 'new', choicesFile: input.choicesBytes !== null, offers: [], waits: [], errors: [], refused: Object.keys(refused) };
  let readers = null;
  const confirm = () => readers ??= readersState({ repo, config: input.main, home, env, root, host });
  if ((result.shape === 'old' || result.choicesFile) && !refused.rewrite) {
    try {
      const plan = rewritePlan(input.main, input.choices, packRoot);
      await verifyPlan(plan.merged, plan.after, packRoot);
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
  result.text = render(result, repo);
  return result;
}

function refusedChange(message) { return Object.assign(new Error(message), { code: 'SHOW_AGAIN' }); }
const includes = (whole, part) => object(part) ? object(whole) && Object.entries(part).every(([key, value]) => includes(whole[key], value)) : JSON.stringify(whole) === JSON.stringify(part);

// After the person's «да»: `rewrite` (the shown plan), `follow` (roles equal to the standard that follow the pack from
// now on), `latest` (roles with an older model that move to the family's alias). Each list needs its own «да».
export async function settingsApply({ repo, consent, rewrite = false, follow = [], latest = [], packRoot = OWN_ROOT, home, env = process.env, root = null, host } = {}) {
  repo = path.resolve(repo);
  if (!rewrite && !latest.length) throw new Error('nothing to apply: --rewrite and/or --latest ROLE');
  if (follow.length && !rewrite) throw new Error('--follow goes with --rewrite');
  const input = inputs(repo, packRoot), [, shownChoices, shownPack] = String(consent ?? '').split('.');
  const lockFile = settingsLockFile(input.mainFile);
  if (input.consent !== consent) {
    // S8: a rewrite stopped between the main file and the choices file is finished by the same consent: the main file
    // is new shape and already carries every choice of the unchanged choices file.
    const current = input.choicesBytes === null ? 'none' : sha(input.choicesBytes).slice(0, 12);
    if (rewrite && input.choicesBytes !== null && current === shownChoices && input.consent.split('.')[2] === shownPack &&
        !isOldShape(input.main, packDefaults(packRoot)) && includes(input.main, input.choices)) {
      withLockSync(lockFile, () => {
        if (inputs(repo, packRoot).consent !== input.consent) throw refusedChange('файл настроек изменился во время записи: покажи «было / станет» заново');
        fs.rmSync(input.choicesFile);
      }, SETTINGS_LOCK_OPTIONS);
      return { file: input.mainFile, resumed: true, removedChoices: true };
    }
    throw refusedChange('файл настроек изменился после показа: покажи «было / станет» заново');
  }
  const offers = legacyOffers(overlayChoices(input.main, input.choices), packRoot);
  for (const role of latest) if (!offers.some(offer => offer.role === role)) throw new Error(`no older-model offer for ${role}`);
  const alias = role => offers.find(offer => offer.role === role).alias;
  const state = () => readersState({ repo, config: input.main, home, env, root, host });
  if (!rewrite) {
    if (!isOldShape(input.main) && input.choicesBytes === null) {
      const readers = state();
      if (!readers.ok) throw Object.assign(new Error(`записать пока нельзя, дождаться: ${readers.waits.join('; ')}`), { code: 'WAIT' });
    }
    const file = writeChoice(repo, Object.fromEntries(latest.map(role => [`models.roles.${role}.model`, alias(role)])),
      { unless: () => inputs(repo, packRoot).consent !== consent ? 'файл настроек изменился после показа: покажи заново' : null });
    return { file, latest };
  }
  if (!isOldShape(input.main) && input.choicesBytes === null) throw refusedChange('файл уже нового вида: переписывать нечего');
  const plan = rewritePlan(input.main, input.choices, packRoot);
  for (const role of follow) {
    if (!plan.standard.some(entry => entry.role === role)) throw new Error(`${role} is not a role written with the standard model`);
    removeField(plan.after, `models.roles.${role}.model`);
  }
  await verifyPlan(plan.merged, plan.after, packRoot);
  for (const role of latest) plan.after.models.roles[role].model = alias(role);
  if (latest.length) for (const role of latest) for (const host of HOSTS) roleRoute(role, plan.after, { host, packRoot });
  // U10 again right before the write.
  const readers = state();
  if (!readers.ok) throw Object.assign(new Error(`переписать пока нельзя, дождаться: ${readers.waits.join('; ')}`), { code: 'WAIT' });
  withLockSync(lockFile, () => {
    if (inputs(repo, packRoot).consent !== consent) throw refusedChange('файл настроек изменился после показа: покажи «было / станет» заново');
    writeFileAtomic(input.mainFile, plan.after);
    if (input.choicesBytes !== null) fs.rmSync(input.choicesFile);
  }, SETTINGS_LOCK_OPTIONS);
  return { file: input.mainFile, removedChoices: input.choicesBytes !== null, follow, latest, bytes: serialize(plan.after).length };
}

// «нет»: remembered for this product and pack release; a later edit in the same release does not reopen the question.
export function settingsRefuse({ repo, offers, packRoot = OWN_ROOT, env = process.env, at = new Date().toISOString() }) {
  repo = path.resolve(repo);
  if (!offers?.length || offers.some(offer => offer !== 'rewrite' && !/^model:[a-z-]+$/.test(offer))) throw new Error('--offer rewrite|model:ROLE required');
  const config = readJson(path.join(repo, CONFIG_FILE)), product = productKey(config, repo), version = packVersion(packRoot);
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
      else if (['--repo', '--consent', '--root', '--offer', '--follow', '--latest'].includes(arg)) {
        const value = argv.shift();
        if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
        if (arg === '--offer') options.offers.push(value);
        else if (arg === '--follow' || arg === '--latest') options[arg.slice(2)].push(...value.split(',').filter(Boolean));
        else options[arg.slice(2)] = value;
      } else throw new Error(`unknown argument ${arg}`);
    }
    if (!options.repo || !['check', 'apply', 'refuse'].includes(command)) {
      console.log('Usage: settings-check.mjs [check] --repo DIR [--root STATE] [--json]\n       settings-check.mjs apply --repo DIR --consent TOKEN [--rewrite] [--follow ROLE,...] [--latest ROLE,...]\n       settings-check.mjs refuse --repo DIR --offer rewrite|model:ROLE [--offer ...]');
      process.exitCode = 2;
    } else if (command === 'check') {
      // The check never stops a stage entry: a failure is one line and exit 0.
      try {
        const result = await settingsCheck({ repo: options.repo, root: options.root ? path.resolve(options.root) : null });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          if (result.text) console.log(result.text);
          for (const error of result.errors) console.log(`Проверка настроек: ${error}`);
        }
      } catch (error) { console.log(`Проверка настроек не удалась: ${error.message}`); }
    } else if (command === 'apply') {
      const result = await settingsApply({ repo: options.repo, consent: options.consent, rewrite: options.rewrite, follow: options.follow, latest: options.latest,
        root: options.root ? path.resolve(options.root) : null });
      console.log(JSON.stringify(result));
    } else console.log(JSON.stringify(settingsRefuse({ repo: options.repo, offers: options.offers })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.code === 'SHOW_AGAIN' ? 3 : error.code === 'WAIT' ? 4 : 1;
  }
}
