#!/usr/bin/env node
// Old-shape product settings rewrite check and apply (moved to native in MONO-1552).
// Nothing is written by `check`. `apply --rewrite` writes only after the owner's «да»
// and only when a rewrite preserves effective settings.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicJson, isMain, readJson, stateRoot, withLockSync } from './runtime.mjs';
import { CHOICES_FILE, choicesFileOf, configFile, SETTINGS_DEFAULTS_FILE, SETTINGS_LOCK_OPTIONS, deprecatedFields, isOldShape, overlayChoices,
  modelChoiceRole, packDefaults, productId, readSettings, roleRoute, sameSettingsBytes, settingsLockFile,
  settingsSnapshot, SETTINGS_HOSTS as HOSTS, writeFileAtomic, writeFileBytesAtomic } from './settings.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { validateConfig } from './project-config.mjs';
import { ROLE_LABELS } from './settings-show.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The full-set marker (S12): a pack whose defaults file carries it reads a rewritten file. Later releases keep it (U17).
export const FULL_SET_MARKER = 'fullSet';
// Empty values that mean the same as an absent field; a rewrite drops them. Non-empty ones stay (R6).
const EMPTY_AS_ABSENT = ['artifactRoots', 'workflows.documentation', 'workflows.deploy', 'workflows.qa'];
const FIELD_LABELS = {
  'workflows.implementation': 'процесс разработки', 'workflows.ship': 'процесс Ship', 'workflows.reviewFeedback': 'процесс ответов на ревью',
  deployApproval: 'одобрение выкатки', 'prerequisites.autoreviewHelper': 'помощник ревью', 'orchestration.delivery.attemptCap': 'лимит попыток',
  'orchestration.delivery.collectionTimeoutSec': 'срок collectionTimeoutSec', 'orchestration.delivery.confirmationTimeoutSec': 'срок confirmationTimeoutSec',
  'models.roles.autoreview': 'прежний ревьюер (не запускается)',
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
const shellWord = value => /^[A-Za-z0-9_./:=,@+-]+$/.test(value) ? value : `'${String(value).replaceAll("'", `'\\''`)}'`;

export function packVersion(root = OWN_ROOT) {
  try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return null; }
}
export function hasFullSet(folder) {
  try { return readJson(path.join(folder, SETTINGS_DEFAULTS_FILE))?.[FULL_SET_MARKER] === true; } catch { return false; }
}

const settingsPackDigest = (root, version = packVersion(root)) =>
  sha(`${version}\n${fs.readFileSync(path.join(root, SETTINGS_DEFAULTS_FILE), 'utf8')}`).slice(0, 12);
function inputs(repo, packRoot) {
  const input = settingsSnapshot(repo);
  const version = packVersion(packRoot);
  const pack = settingsPackDigest(packRoot, version);
  return { ...input, pack, packRoot, version };
}
const sameSettingsInput = input =>
  sameSettingsBytes(input) && (!input.pack || input.pack === settingsPackDigest(input.packRoot));

const bare = route => { const { fingerprint, ...rest } = route; return rest; };

// U11: «было / станет». Choices written by the pack: design settings, QA settings, model selections, and the project label scheme.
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

async function comparable(config, packRoot) {
  const summary = await effectiveSummary(packRoot, config, null);
  for (const host of HOSTS) {
    delete summary.models[host].autoreview; delete summary.efforts[host].autoreview; delete summary.pairings[host].autoreview;
    for (const route of Object.values(summary.models[host])) delete route.fingerprint;
  }
  return JSON.stringify(summary);
}
function failures(config) { const out = []; validateConfig(config, out); return out; }
function readerView(main, choices, packRoot) {
  const { effective, errors } = readSettings({ config: main, choices, packRoot });
  const out = structuredClone(effective);
  for (const host of Object.keys(out.models ?? {})) { delete out.models[host].autoreview; for (const route of Object.values(out.models[host])) delete route.fingerprint; }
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

const choicesName = repo => path.relative(repo, choicesFileOf(configFile(repo)));
const productKey = (config, repo) => productId(config) ?? path.basename(repo);
const node = `node ${shellWord(path.join(OWN_ROOT, 'scripts', 'settings-check.mjs'))}`;

function render(result, repo, root) {
  const rewrite = result.offers.find(offer => offer.kind === 'rewrite');
  if (!rewrite) return '';
  const { plan } = rewrite, name = result.projectName ?? result.product;
  const repoArg = `${shellWord(repo)}${root ? ` --root ${shellWord(root)}` : ''}`;
  const lines = [`Настройки ${name} старого вида, всё работает. Предлагаю обновить, было / станет:`];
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
  lines.push('Модели, глубина, сроки, тестировщик и бот после обновления те же. Если пак стоит ещё на других компьютерах, сначала обнови его там. Обновить?');
  lines.push('', 'Для агента (владельцу не показывай): покажи текст выше владельцу как есть; ответ на каждый пункт даёт только он, ты за него не отвечаешь, оркестратор тоже.');
  lines.push(`- «да» на обновление: ${node} apply --repo ${repoArg} --rewrite${plan.standard.length ? ' [--follow <роли>, только по «да» на пункт о ролях, равных стандарту]' : ''}`);
  lines.push('- без ответа владельца ничего не запускай.');
  return lines.join('\n');
}

export async function settingsCheck({ repo, packRoot = OWN_ROOT, root = null } = {}) {
  repo = path.resolve(repo);
  if (!fs.existsSync(configFile(repo))) return { offers: [], waits: [], errors: [], text: '' };
  const input = inputs(repo, packRoot), defaults = packDefaults(packRoot);
  const product = productKey(input.main, repo);
  const result = { product, projectName: input.main.projectName ?? null, version: input.version,
    shape: isOldShape(input.main, defaults) ? 'old' : 'new', choicesFile: input.choicesBytes !== null, offers: [], waits: [], errors: [], warnings: [] };
  if (result.shape === 'old' || result.choicesFile) {
    try {
      const plan = rewritePlan(input.main, input.choices, packRoot, choicesName(repo));
      await verifyPlan(plan.merged, plan.after, packRoot, input);
      result.offers.push({ kind: 'rewrite', waiting: false, failing: failures(plan.merged), plan: { ...plan, merged: undefined, after: plan.after } });
    } catch (error) { result.errors.push(error.message); }
  }
  result.text = render(result, repo, root);
  return result;
}

function refusedChange(message) { return Object.assign(new Error(message), { code: 'SHOW_AGAIN' }); }

// S8: the rewrite journal. Before the main file is replaced, the consent and the digest of the exact new main file go
// to the state root; a rewrite stopped between the main file and the choices file is finished only when the main file
// is that very output and the choices file is the one shown.
const journalFile = (env, repo) => path.join(stateRoot(env), 'settings', `rewrite-${sha(path.resolve(repo)).slice(0, 16)}.json`);
function readJournal(file) {
  try { return readJson(file); } catch (error) { if (error.code === 'ENOENT') return null; throw new Error(`журнал переписи ${file} не прочитан: ${error.message}`); }
}
function reclaimDeadLock(lockFile) {
  if (!fs.existsSync(lockFile)) return;
  withLockSync(`${lockFile}.reclaim`, () => {
    let holder;
    try { holder = readJson(lockFile); } catch { return; }
    if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 || holder.pid === process.pid || typeof holder.lockId !== 'string') return;
    try { process.kill(holder.pid, 0); return; } catch (error) { if (error.code !== 'ESRCH') return; }
    const aside = `${lockFile}.dead-${crypto.randomUUID()}`;
    try { fs.renameSync(lockFile, aside); } catch { return; }
    let moved;
    try { moved = readJson(aside); } catch { moved = null; }
    if (moved?.lockId !== holder.lockId) { try { fs.linkSync(aside, lockFile); } catch { /* the path was taken meanwhile */ } }
    fs.rmSync(aside, { force: true });
  }, SETTINGS_LOCK_OPTIONS);
}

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

export async function settingsApply({ repo, rewrite = false, follow = [], packRoot = OWN_ROOT, env = process.env } = {}) {
  repo = path.resolve(repo);
  if (!rewrite) throw new Error('nothing to apply: --rewrite');
  const input = inputs(repo, packRoot), lockFile = settingsLockFile(input.mainFile), journal = journalFile(env, repo);
  if (input.choicesBytes !== null) {
    const record = readJournal(journal);
    if (record && sha(input.mainBytes) === record.output && sha(input.choicesBytes) === record.choices) {
      reclaimDeadLock(lockFile);
      return withLockSync(lockFile, () => {
        if (!sameSettingsInput(input)) throw refusedChange('файл настроек изменился во время записи: повтори проверку');
        fs.rmSync(input.choicesFile);
        fs.rmSync(journal, { force: true });
        return { file: input.mainFile, resumed: true, removedChoices: true };
      }, SETTINGS_LOCK_OPTIONS);
    }
  }
  if (!isOldShape(input.main) && input.choicesBytes === null) throw refusedChange('файл уже нового вида: переписывать нечего');
  const plan = rewritePlan(input.main, input.choices, packRoot, choicesName(repo));
  for (const role of follow) {
    if (!plan.standard.some(entry => entry.role === role)) throw new Error(`${role} is not a role written with the standard model`);
    removeField(plan.after, `models.roles.${role}.model`);
  }
  await verifyPlan(plan.merged, plan.after, packRoot, input);
  const output = serialize(plan.after);
  const saved = await checkedSettingsWrite(input, async () => () => {
    if (input.choicesBytes !== null) atomicJson(journal, { repo, output: sha(output), choices: sha(input.choicesBytes), at: new Date().toISOString() });
    writeFileAtomic(input.mainFile, plan.after);
    if (input.choicesBytes !== null) {
      if (!sameSettingsBytes({ ...input, mainBytes: Buffer.from(output) })) {
        let current;
        try { current = fs.readFileSync(input.mainFile, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (current === output) writeFileBytesAtomic(input.mainFile, input.mainBytes);
        fs.rmSync(journal, { force: true });
        throw refusedChange('файл настроек изменился во время записи: повтори проверку');
      }
      fs.rmSync(input.choicesFile); fs.rmSync(journal, { force: true });
    }
    return { file: input.mainFile, removedChoices: input.choicesBytes !== null, follow, bytes: output.length, warnings: [] };
  });
  if (!saved) throw refusedChange('файл настроек изменился во время записи: повтори проверку');
  return saved;
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'check';
  const options = { follow: [] };
  try {
    while (argv.length) {
      const arg = argv.shift();
      if (arg === '--json') options.json = true;
      else if (arg === '--rewrite') options.rewrite = true;
      else if (['--repo', '--root', '--follow'].includes(arg)) {
        const value = argv.shift();
        if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
        if (arg === '--follow') options.follow.push(...value.split(',').filter(Boolean));
        else options[arg.slice(2)] = value;
      } else throw new Error(`unknown argument ${arg}`);
    }
    if (!options.repo || !['check', 'apply'].includes(command)) {
      console.log('Usage: settings-check.mjs [check] --repo DIR [--root STATE] [--json]\n       settings-check.mjs apply --repo DIR --rewrite [--follow ROLE,...]');
      process.exitCode = 2;
    } else if (command === 'check') {
      try {
        const result = await settingsCheck({ repo: options.repo, root: options.root ? path.resolve(options.root) : null });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          for (const message of result.errors) console.log(`Проверка настроек: ${message}`);
          if (result.text) console.log(result.text);
        }
      } catch (error) { console.log(`Проверка настроек не удалась: ${error.message}`); }
    } else {
      const result = await settingsApply({ repo: options.repo, rewrite: options.rewrite, follow: options.follow });
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.code === 'SHOW_AGAIN' ? 3 : 1;
  }
}
