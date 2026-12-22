import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;

// MONO-481: host verification runs worker code with host rights before the round, so it could rewrite the approved
// images or the host's screen check result. The default yields to hostVerification; an explicit true with it refuses.
export const SCREEN_HOST_CONFLICT = 'screenCheck and hostVerification cannot both be on: host verification runs worker code with host rights and could forge the screen check';
export const screenHostConflict = config => config?.qa?.screenCheck === true && config?.orchestration?.delivery?.hostVerification === true;

// MONO-532 (U7): the gate switches are not the recipe. A `qa` block holding only switches (for example the one line
// `"qa": {"beforeMerge": false}`) is valid and leaves the product without a recipe of its own.
export const QA_SWITCHES = ['beforeMerge', 'earlyStart', 'screenCheck'];
export const hasQaRecipe = qa => object(qa) && Object.keys(qa).some(key => !QA_SWITCHES.includes(key));
const PACK_DEFAULTS = fileURLToPath(new URL('./settings-defaults.json', import.meta.url));
// The tester before merge: the product's switch, otherwise the pack's default (on).
export function qaBeforeMerge(config) {
  const value = config?.qa?.beforeMerge;
  if (typeof value === 'boolean') return value;
  try { return JSON.parse(fs.readFileSync(PACK_DEFAULTS, 'utf8')).qa?.beforeMerge !== false; } catch { return true; }
}
// Parallel pre-merge QA: starts with review from the confirmed code report unless explicitly turned off.
export function qaEarlyStart(config) {
  const value = config?.qa?.earlyStart;
  if (typeof value === 'boolean') return value;
  try { return JSON.parse(fs.readFileSync(PACK_DEFAULTS, 'utf8')).qa?.earlyStart !== false; } catch { return true; }
}

export function validateQaConfig(qa, config = {}) {
  const need = (ok, message) => { if (!ok) throw new Error(`qa: ${message}`); };
  need(object(qa), 'must be an object');
  need(Object.keys(qa).every(key => ['mode', 'install', 'start', 'ready', 'data', 'forbiddenActions', 'skills', 'beforeMerge', 'earlyStart', 'screenCheck', 'seats'].includes(key)), 'unknown field');
  if (Object.hasOwn(qa, 'beforeMerge')) need(typeof qa.beforeMerge === 'boolean', 'beforeMerge must be boolean');
  // On by default: the tester starts in parallel with review from the confirmed code report; false turns it off.
  if (Object.hasOwn(qa, 'earlyStart')) need(typeof qa.earlyStart === 'boolean', 'earlyStart must be boolean');
  // MONO-481/506, on by default: a task with a mockup waits for the host's screen check before the first review round; false turns it off.
  if (Object.hasOwn(qa, 'screenCheck')) need(typeof qa.screenCheck === 'boolean', 'screenCheck must be boolean');
  if (screenHostConflict({ ...config, qa })) throw new Error(SCREEN_HOST_CONFLICT);
  if (!hasQaRecipe(qa)) return qa;
  need(['web', 'terminal', 'mobile'].includes(qa.mode), 'mode must be web, terminal or mobile');
  // MONO-528 (U1): the simulator seats the product's stand offers; absent is one seat. Only a mobile stand takes seats.
  if (Object.hasOwn(qa, 'seats')) {
    need(qa.mode === 'mobile', `seats applies only to mode mobile (web and terminal checks take no simulator seat); remove it for mode ${qa.mode}`);
    need(Number.isSafeInteger(qa.seats) && qa.seats >= 1, 'seats must be a whole number of simulator seats, 1 or more');
  }
  need(Array.isArray(qa.install) && qa.install.every(text), 'install must be an array of commands (empty when no installation is needed)');
  need(text(qa.start), 'start is required');
  if (qa.mode !== 'terminal') need(/\$(?:QA_PORT(?![A-Za-z0-9_])|\{QA_PORT\})/.test(qa.start), 'start must use the assigned $QA_PORT');
  need(object(qa.ready) && Object.keys(qa.ready).every(key => ['command', 'identity'].includes(key))
    && text(qa.ready.command) && text(qa.ready.identity), 'ready requires command and copy identity proof');
  need(object(qa.data) && Object.keys(qa.data).every(key => ['source', 'description'].includes(key))
    && ['read-only', 'synthetic', 'qaAuth', 'local-fixtures'].includes(qa.data.source) && text(qa.data.description), 'data requires source and description');
  if (qa.data.source === 'qaAuth') need(['cookie-import', 'test-account', 'owner-session'].includes(config.qaAuth), 'data source qaAuth requires qaAuth policy');
  need(Array.isArray(qa.forbiddenActions) && qa.forbiddenActions.length > 0 && qa.forbiddenActions.every(text), 'forbiddenActions must list external action restrictions');
  if (Object.hasOwn(qa, 'skills')) {
    const skills = qa.skills;
    need(object(skills) && Object.keys(skills).every(key => ['indexFile', 'hosts', 'perChange'].includes(key)), 'skills has unknown fields or is not an object');
    need(text(skills.indexFile) && skills.indexFile.endsWith('.json') && !/[\r\n]/.test(skills.indexFile), 'skills.indexFile must name a JSON index');
    need(Array.isArray(skills.hosts) && skills.hosts.length > 0 && skills.hosts.every(host => ['claude', 'codex'].includes(host))
      && new Set(skills.hosts).size === skills.hosts.length, 'skills.hosts must be unique supported hosts');
    need(typeof skills.perChange === 'boolean', 'skills.perChange must be boolean');
  }
  return qa;
}

// Assignment recipes may be prose from a host probe; never execute them here.
export function readQaRecipeFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size === 0) throw new Error('qa: recipe file must be a nonempty readable file');
  const recipe = fs.readFileSync(file, 'utf8');
  if (!recipe.trim()) throw new Error('qa: recipe file is empty');
  return recipe;
}

// Where the product's recipe comes from: its config `qa` block, or its explicit record in references/qa-recipes.md;
// null when the tester is not connected. Here (not in qa-gate.mjs) so polish-gate.mjs can read it without a cycle.
export const QA_REGISTRY = fileURLToPath(new URL('../references/qa-recipes.md', import.meta.url));
export function qaRecipeSource(config) {
  if (Object.hasOwn(config, 'qa')) { validateQaConfig(config.qa, config); if (hasQaRecipe(config.qa)) return 'config'; }
  const name = config.projectName;
  return typeof name === 'string' && name.trim() && !/[\r\n<>]/.test(name)
    && fs.readFileSync(QA_REGISTRY, 'utf8').split('\n').includes(`<!-- mono-qa product: ${name} -->`) ? 'registry' : null;
}
// MONO-528: the recipe's mode, from the config block or the `## <mode>: ...` section holding the registry record;
// null without a recipe or when the section names no mode.
export function qaRecipeMode(config) {
  const source = qaRecipeSource(config);
  if (source === 'config') return config.qa.mode;
  if (source !== 'registry') return null;
  return registryRecipeMode(config.projectName);
}

function registryRecipeMode(product) {
  const lines = fs.readFileSync(QA_REGISTRY, 'utf8').split('\n');
  const heading = lines.slice(0, lines.indexOf(`<!-- mono-qa product: ${product} -->`)).reverse().find(line => /^## /.test(line));
  return /^## (web|terminal|mobile):/.exec(heading ?? '')?.[1] ?? null;
}

export const GPT_DEFERRED_REASON = 'вынесено в отдельный проект';

export function gptQaModeRefusal(config) {
  const source = qaRecipeSource(config);
  const mode = source === 'config' ? config.qa.mode : source === 'registry' ? registryRecipeMode(config.projectName) : null;
  if (mode === 'web' || mode === 'mobile') return `тестирование на GPT для web и mobile ${GPT_DEFERRED_REASON}`;
  if (source === 'registry') return 'рецепт QA есть только в реестре пака, перенеси рецепт в конфиг продукта';
}
