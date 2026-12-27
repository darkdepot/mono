#!/usr/bin/env node
// MONO-545 (U1, U2, U3, U9): the one reader of a product's settings. The pack's defaults live in one file
// (scripts/settings-defaults.json); the product file keeps only its explicit choices. The reader returns the raw
// file, the effective settings, where each value comes from (`pack` or `product`) and the deprecated fields it holds.
// Launch pins and gates keep reading the raw main file (baseModelConfig, deliveryConfig, shipBotChecks, shipBotMode in runtime.mjs
// go through here unchanged), so pins and fingerprints stay as they were.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { redactError, validateModels, validateLanding, withLockSync, workerTransportConflict, WORKER_ROLES, REVIEW_ROUND_ROLES, wholeConfigRole } from './runtime.mjs';
import { ciVerificationTargetRefusal } from './deploy-config.mjs';
import { qaRecipeSource } from './qa-recipe.mjs';
import { validateLinearEstimatesConfig, resolveEstimateScale } from './linear-estimates.mjs';
import { validateProjectLabelsConfig } from './project-labels.mjs';
import { currentProduct } from './mono-home.mjs';

export const SETTINGS_DEFAULTS_FILE = 'scripts/settings-defaults.json';
export const CONFIG_FILE = '.agents/mono.config.json';
export const CHOICES_FILE = '.agents/mono.choices.json';
// The main file and its choices file, the acting pair first (MONO-1253). Products keep the older name until they rename it.
const CONFIG_PAIRS = [[CONFIG_FILE, CHOICES_FILE], ['.agents/mono-workflow.config.json', '.agents/mono-workflow.choices.json']];
export const CONFIG_FILES = CONFIG_PAIRS.map(([main]) => main);
// The one order for a folder, a commit and GitHub: `has` answers for a name; the current name when neither is there.
export const configName = has => CONFIG_FILES.find(has) ?? CONFIG_FILE;
export const configFile = repo => path.join(repo, configName(name => fs.existsSync(path.join(repo, name))));
const isConfigName = file => typeof file === 'string' && CONFIG_FILES.some(name => path.basename(name) === path.basename(file));
// A settings path as given: under either name it means the file acting in that folder; any other path stays as it is.
export function settingsFile(file) {
  if (!isConfigName(file)) return file;
  // Only the name changes: a path through a link and `..` still means what it says.
  const beside = name => file.slice(0, -path.basename(file).length) + path.basename(name);
  const acting = beside(configName(name => fs.existsSync(beside(name))));
  return fs.existsSync(acting) ? acting : file;
}
export const sameSettingsFile = (a, b) => settingsFile(a) === settingsFile(b);
// A product settings path with no file under either name.
export const noSettingsFile = file => isConfigName(file) && !fs.existsSync(settingsFile(file));
// The product checkout a settings path belongs to; null for a copy elsewhere.
export const configRepo = file => isConfigName(file) && path.basename(path.dirname(file)) === '.agents' ? path.dirname(path.dirname(file)) : null;
// The choices file beside a main settings file; null for a copy under another name.
export const choicesFileOf = file => {
  const pair = CONFIG_PAIRS.find(([main]) => path.basename(main) === path.basename(file));
  return pair ? path.join(path.dirname(file), path.basename(pair[1])) : null;
};
const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SETTINGS_HOSTS = ['claude-code', 'codex'];
// Every program a lead chat may be open in.
export const CHAT_HOSTS = [...SETTINGS_HOSTS, 'antigravity'];
export const settingsHosts = (defaults = packDefaults()) =>
  CHAT_HOSTS.filter(host => Object.hasOwn(defaults.models?.hostFamilies ?? {}, host));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function parseJsonFile(text, file) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const loc = /\(line (\d+) column (\d+)\)/u.exec(error.message);
    const pos = /\bat position (\d+)/u.exec(error.message);
    const where = loc ? ` (строка ${loc[1]}, столбец ${loc[2]})` : pos ? ` (позиция ${pos[1]})` : '';
    throw new SyntaxError(`сломан JSON в файле ${file}${where}`);
  }
}
const readJson = file => parseJsonFile(fs.readFileSync(file, 'utf8'), file);

// The pack's defaults; `root` is a pack folder (the attempt's pack for its own routes).
export function packDefaults(root = OWN_ROOT) {
  return readJson(path.join(root, SETTINGS_DEFAULTS_FILE));
}
export function hasPackDefaults(root = OWN_ROOT) {
  return fs.existsSync(path.join(root, SETTINGS_DEFAULTS_FILE));
}

// MONO-528 (U1): the product id of dispatch pins and of the simulator seat queue, one function for both. Input is the
// parsed main settings file as dispatch reads it: `orchestration.dispatch.product`, else the slug of `projectName`;
// null when neither gives a slug (dispatch refuses that).
export function productId(config) {
  const explicit = config?.orchestration?.dispatch?.product;
  const product = explicit ?? (typeof config?.projectName === 'string'
    ? config.projectName.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '') : undefined);
  return typeof product === 'string' && /^[a-z0-9][a-z0-9-]*$/u.test(product) ? currentProduct(product) : null;
}

function positive(value, fallback, name) {
  value = value ?? fallback;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid ${name}`);
  return value;
}
export function dispatchVerification(config) {
  const verification = config?.orchestration?.dispatch?.verification;
  if (!object(verification) || typeof verification.command !== 'string' || !verification.command.trim() ||
      !Array.isArray(verification.args) || verification.args.some(arg => typeof arg !== 'string')) return null;
  return { command: verification.command, args: [...verification.args] };
}

export function validateCiVerification(value) {
  if (value === undefined || value === null) return null;
  const field = 'orchestration.delivery.ciVerification';
  if (!object(value)) throw new Error(`${field} must be an object {check, waitSec} or null`);
  const unknown = Object.keys(value).filter(key => !['check', 'waitSec'].includes(key));
  if (unknown.length) throw new Error(`${field} may only contain check and waitSec (unknown: ${unknown.join(', ')})`);
  if (typeof value.check !== 'string' || !value.check.length || value.check.trim() !== value.check || /[\u0000-\u001f\u007f]/.test(value.check)) {
    throw new Error(`${field}.check must be a trimmed nonempty string without control characters`);
  }
  if (typeof value.waitSec !== 'number' || !Number.isFinite(value.waitSec) || value.waitSec <= 0) {
    throw new Error(`${field}.waitSec must be a positive number`);
  }
  return { check: value.check, waitSec: value.waitSec };
}

// Delivery timings: the product's orchestration.delivery over the pack's defaults.
export function deliveryConfig(source, packRoot = OWN_ROOT) {
  const root = typeof source === 'string' ? readConfigFile(source) : source ?? {};
  const configured = root?.orchestration?.delivery;
  if (configured !== undefined && !object(configured)) throw new Error('orchestration.delivery must be an object');
  const config = configured ?? {}, pack = packDefaults(packRoot).delivery;
  // confirmationTimeoutSec, collectionTimeoutSec, attemptCap (MONO-505) and ackWaitSec (MONO-1163) no longer exist; older configs may still carry them.
  const ciVerification = validateCiVerification(config.ciVerification === undefined ? pack.ciVerification : config.ciVerification);
  const result = {
    collectionRetries: config.collectionRetries ?? pack.collectionRetries,
    quietSec: positive(config.quietSec, pack.quietSec, 'quietSec'),
    evidenceLimitSec: positive(config.evidenceLimitSec, pack.evidenceLimitSec, 'evidenceLimitSec'),
    pollSec: positive(config.pollSec, pack.pollSec, 'pollSec'),
    stallSec: positive(config.stallSec, pack.stallSec, 'stallSec'),
    hangSec: positive(config.hangSec, pack.hangSec, 'hangSec'),
    // The product's full verification needs the host (for example the process table): the collection runs it.
    hostVerification: config.hostVerification ?? pack.hostVerification,
    // C11=A: opt-in isolated APFS verification volume + DARWIN_USER_TEMP_DIR write grant on macOS (for Swift builds).
    hostVerificationDarwinUserTemp: config.hostVerificationDarwinUserTemp ?? pack.hostVerificationDarwinUserTemp ?? false,
    // Release step runs the full verification on the host for the released commit before publication/install.
    releaseVerification: config.releaseVerification ?? pack.releaseVerification ?? false,
    // Review round takes full verification from CI on the exact head when releaseVerification and release-step targets allow it.
    ciVerification,
    // MONO-1101: auto-merge confirmed green Ship + green CI PRs directly from the host collector (default true; opt-out false).
    autoMerge: config.autoMerge ?? pack.autoMerge ?? true,
  };
  if (!Number.isSafeInteger(result.collectionRetries) || result.collectionRetries < 0)
    throw new Error('invalid collectionRetries');
  if (typeof result.hostVerification !== 'boolean') throw new Error('orchestration.delivery.hostVerification must be true or false');
  if (typeof result.hostVerificationDarwinUserTemp !== 'boolean') throw new Error('orchestration.delivery.hostVerificationDarwinUserTemp must be true or false');
  if (typeof result.releaseVerification !== 'boolean') throw new Error('orchestration.delivery.releaseVerification must be true or false');
  if (typeof result.autoMerge !== 'boolean') throw new Error('orchestration.delivery.autoMerge must be true or false');
  if (result.releaseVerification && !dispatchVerification(root)) {
    throw new Error('orchestration.delivery.releaseVerification requires orchestration.dispatch.verification ({command, args})');
  }
  if (result.ciVerification) {
    if (!result.releaseVerification) {
      throw new Error('orchestration.delivery.ciVerification requires orchestration.delivery.releaseVerification: true');
    }
    const targetRefusal = ciVerificationTargetRefusal(root.deploy);
    if (targetRefusal) throw new Error(targetRefusal);
  }
  return result;
}

export const isMcpServerName = name => typeof name === 'string' && /^[A-Za-z0-9_-]+$/u.test(name);

const LINEAR_RECORD_URL = /^https:\/\/linear\.app\/[\w-]+\/[\w-]+\/[^\s<>/?#]+(?:\/[^\s<>/?#]+)*(?:#[\w-]+)?$/u;

export function smallFixPermission(config) {
  const settings = config?.orchestration?.smallFixes;
  if (settings === undefined) return undefined;
  if (!object(settings)) throw new Error('orchestration.smallFixes must be an object');
  const { permission } = settings;
  if (permission !== undefined && (typeof permission !== 'string' || !LINEAR_RECORD_URL.test(permission)))
    throw new Error('orchestration.smallFixes.permission must be a full Linear record URL');
  return permission;
}

export function releasePolicy(config) {
  const settings = config?.orchestration?.releases;
  if (settings === undefined) return undefined;
  if (!object(settings)) throw new Error('orchestration.releases must be an object');
  const { permission, includeSmallFixes = false } = settings;
  if (permission !== undefined && (typeof permission !== 'string' || !LINEAR_RECORD_URL.test(permission)))
    throw new Error('orchestration.releases.permission must be a full Linear record URL');
  if (typeof includeSmallFixes !== 'boolean')
    throw new Error('orchestration.releases.includeSmallFixes must be true or false');
  return { permission, includeSmallFixes };
}

export function releasePermission(config) {
  return releasePolicy(config)?.permission;
}

export function toolConfigWarning(config) {
  const orchestration = config?.orchestration;
  if (orchestration?.tools !== undefined && orchestration.codex?.mcpServers !== undefined)
    return 'orchestration.codex.mcpServers is ignored because orchestration.tools is set';
}

export function duplicateConfigWarning(repo) {
  if (typeof repo !== 'string' || !repo || !CONFIG_FILES.every(name => fs.existsSync(path.join(repo, name)))) return null;
  return `в продукте лежат оба файла настроек: действует ${CONFIG_FILE}, а ${CONFIG_FILES[1]} не читается`;
}

export const toolUrlDigest = url => crypto.createHash('sha256').update(url).digest('hex');
export function pinToolAddress({ url, ...tool }) {
  return typeof url === 'string' ? { ...tool, urlDigest: toolUrlDigest(url) } : tool;
}

export function orchestrationTools(config = {}, packRoot = OWN_ROOT) {
  const { tools, codex } = config.orchestration ?? {};
  if (tools === undefined && codex !== undefined && !object(codex)) throw new Error('orchestration.codex must be an object');
  const policy = tools === undefined ? codex?.mcpServers : tools;
  const field = tools === undefined ? 'orchestration.codex.mcpServers' : 'orchestration.tools';
  const pack = packDefaults(packRoot);
  const defaults = pack.tools ?? pack.codex.mcpServers.map(name => ({ name }));
  if (policy === undefined) return defaults;
  if (!object(policy)) throw new Error(`${field} must be an object`);
  if (!Array.isArray(policy.allow)) throw new Error(`${field}.allow must be a list`);
  const { allow, mode = 'extend' } = policy;
  if (mode !== 'extend' && mode !== 'replace') throw new Error(`${field}.mode must be extend or replace`);
  const byName = new Map((mode === 'extend' ? defaults : [{ name: 'linear' }]).map(tool => [tool.name, tool]));
  for (const item of allow) {
    const tool = typeof item === 'string' ? { name: item } : item;
    if (!object(tool) || Object.keys(tool).some(key => !['name', 'url'].includes(key)))
      throw new Error(`${field}.allow must be a list of strings or {name, url} entries`);
    if (!isMcpServerName(tool.name)) throw new Error(redactError(`${field}.allow has invalid name ${JSON.stringify(tool.name)}`));
    const { name, url } = tool;
    if (url !== undefined && (typeof url !== 'string' || !/^https?:\/\/\S+$/u.test(url) || !URL.canParse(url) || name === 'playwright'))
      throw new Error(`${field}.allow has an invalid URL for ${name}`);
    const definition = defaults.find(tool => tool.name === name && tool.command);
    if (url !== undefined || !byName.has(name)) byName.set(name, definition ?? tool);
  }
  return [...byName.values()];
}

// Bots Ship waits for: the product's orchestration.ship.botChecks, otherwise the pack's.
export function shipBotChecks(config = {}, packRoot = OWN_ROOT) {
  const checks = config.orchestration?.ship?.botChecks === undefined ? packDefaults(packRoot).reviewBots.ship : config.orchestration.ship.botChecks;
  if (!Array.isArray(checks) || checks.some(name => typeof name !== 'string' || !name.trim() || name !== name.trim()) ||
      new Set(checks).size !== checks.length) throw new Error('orchestration.ship.botChecks must be a list of unique bot names');
  return [...checks];
}

export const GREPTILE_MODES = Object.freeze(['none', 'own', 'on-demand']);
export function shipBotMode(config = {}) {
  const greptile = config.orchestration?.ship?.greptile;
  if (greptile === undefined) return null;
  const field = 'orchestration.ship.greptile';
  if (!object(greptile)) throw new Error(`${field} must be an object`);
  if (!GREPTILE_MODES.includes(greptile.mode)) throw new Error(`${field}.mode must be none, own or on-demand`);
  const fields = greptile.mode === 'none' ? ['mode'] : ['mode', 'audience', 'securityReview'];
  if (Object.keys(greptile).some(key => !fields.includes(key)))
    throw new Error(`${field} in mode ${greptile.mode} may only contain ${fields.join(', ')}`);
  if (greptile.mode !== 'none') {
    if (!['external', 'internal'].includes(greptile.audience)) throw new Error(`${field}.audience must be external or internal`);
    if (!['on', 'declined'].includes(greptile.securityReview)) throw new Error(`${field}.securityReview must be on or declined`);
  }
  return greptile.mode;
}

export function greptileModeAtBase(mode, readConfig) {
  if (mode !== 'own') return mode;
  const config = readConfig();
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('base Greptile settings must be a JSON object');
  return Array.isArray(config.autoReview) && config.autoReview.length === 0 ? 'on-demand' : mode;
}

// The product file (or another settings file) at an immutable commit; `missing` is returned when it is absent.
// The main and the choices file go by the name this commit has, whatever the checkout holds.
export function readBaseConfig(worktree, base, file = CONFIG_FILE, missing = {}) {
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('models: immutable base commit required');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1' });
  const git = args => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'advice.graftFileDeprecated=false', ...args], { cwd: worktree, env, encoding: 'utf8' });
  const pair = CONFIG_PAIRS[0].indexOf(file);
  if (pair >= 0) {
    const names = git(['ls-tree', '--name-only', '--full-tree', base, '--', ...CONFIG_FILES]).split('\n');
    file = CONFIG_PAIRS[CONFIG_FILES.indexOf(configName(name => names.includes(name)))][pair];
  }
  if (!git(['ls-tree', base, '--', file]).trim()) return missing;
  return parseJsonFile(git(['show', `${base}:${file}`]), file);
}
// Raw product file by path: what gates and comparisons use (no overlay, no defaults).
export function readConfigFile(file) {
  return readJson(settingsFile(file));
}

const has = (value, dotted) => {
  let at = value;
  for (const key of dotted.split('.')) {
    if (!object(at) || !Object.hasOwn(at, key)) return false;
    at = at[key];
  }
  return true;
};
const getPath = (value, dotted) => dotted.split('.').reduce((at, key) => object(at) ? at[key] : undefined, value);
const FIELD = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);
const DESIGN_TOOLS = ['paper', 'wonder', 'figma'];
const DESIGN_PART_KEY = /^[A-Za-z0-9_-]+$/;

export function validateDesignConfig(design) {
  if (design === undefined) return;
  if (!object(design)) throw new Error('design: design must be an object');
  if (Object.hasOwn(design, 'tool') && !DESIGN_TOOLS.includes(design.tool))
    throw new Error(`design: design.tool must be one of: ${DESIGN_TOOLS.join(', ')} (omitted: the Design stage asks once)`);
  if (!Object.hasOwn(design, 'parts')) return;
  if (!object(design.parts)) throw new Error('design: design.parts must be an object');
  for (const [key, part] of Object.entries(design.parts)) {
    const field = `design.parts.${key}`;
    if (!DESIGN_PART_KEY.test(key) || UNSAFE.has(key)) throw new Error(redactError(`design: invalid design.parts key ${JSON.stringify(key)}`));
    if (!object(part)) throw new Error(`design: ${field} must be an object`);
    for (const name of Object.keys(part)) {
      if (!['path', 'tool', 'main', 'sandbox'].includes(name)) throw new Error(`design: unknown field ${field}.${name}`);
    }
    if (Object.hasOwn(part, 'path') && (typeof part.path !== 'string' || !part.path.trim()))
      throw new Error(`design: ${field}.path must be a nonempty string`);
    if (Object.hasOwn(part, 'tool') && !DESIGN_TOOLS.includes(part.tool))
      throw new Error(`design: ${field}.tool must be one of: ${DESIGN_TOOLS.join(', ')}`);
    for (const name of ['main', 'sandbox']) {
      if (!Object.hasOwn(part, name)) continue;
      const link = part[name];
      if (typeof link !== 'string' || !/^https:\/\/[^/\\\s][^\\\s]*$/i.test(link) || !URL.canParse(link))
        throw new Error(`design: ${field}.${name} must be an HTTPS URL`);
    }
  }
}

function fieldPath(dotted) {
  const keys = typeof dotted === 'string' && FIELD.test(dotted) ? dotted.split('.') : null;
  if (!keys || keys.some(key => UNSAFE.has(key))) throw new Error(redactError(`choice: invalid field ${JSON.stringify(dotted)}`));
  return keys;
}
function setPath(target, dotted, value) {
  const keys = fieldPath(dotted);
  let at = target;
  for (const key of keys.slice(0, -1)) {
    // A choice names a whole value; it never edits inside a list or replaces a list or text with an object.
    if (Object.hasOwn(at, key) && at[key] !== null && !object(at[key])) throw new Error(`choice: ${dotted} goes inside a value that is not an object`);
    if (!Object.hasOwn(at, key) || at[key] === null) at[key] = {};
    at = at[key];
  }
  at[keys.at(-1)] = value;
}

// U2: deprecated fields the file still carries; `warn` fields get one warning line each in the config check,
// `silent` ones are accepted quietly, `humanText` ones are deprecated but stay through a rewrite.
export function deprecatedFields(config, defaults = packDefaults()) {
  const found = [];
  for (const kind of ['warn', 'silent', 'humanText'])
    for (const field of defaults.deprecatedFields[kind]) if (has(config, field)) found.push({ field, kind });
  return found;
}
// MONO-566: the one list of top-level sections a product settings file may carry (the choices file overlays the
// main one, so both share it). Deprecated fields stay known through their own list. A section not here is reported
// as a warning with a close known name, never a failure; reading the settings ignores it as before.
export const KNOWN_SECTIONS = Object.freeze(['schemaVersion', 'projectName', 'linearTeam', 'languages', 'artifactRoots',
  'workflows', 'orchestration', 'models', 'qa', 'landing', 'deploy', 'design', 'linearEstimates', 'projectLabels', 'issueOnlyLane', 'ideaGate', 'researchGate',
  'discoveryGate', 'polishGate', 'qaAuth', 'prerequisites', 'deployApproval', 'landWorkflow']);
function editDistance(left, right) {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    row = next;
  }
  return row[right.length];
}
// The known name the unknown one most likely meant: the same name in another case, or (from 4 characters) one at
// edit distance 2 or less; the closest wins, a tie goes to the first in the list. Null without one.
export function suggestSection(name, known = KNOWN_SECTIONS) {
  const lower = name.toLowerCase();
  let best = null, bestDistance = Infinity;
  for (const candidate of known) {
    const distance = editDistance(lower, candidate.toLowerCase());
    if (distance === 0) return candidate;
    if (name.length >= 4 && distance <= 2 && distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  return best;
}
// A field name for one output line: a name with a control character (a line break) is shown quoted.
export const sectionLabel = field => {
  const safe = redactError(field);
  return /[\u0000-\u001f\u007f]/.test(safe) ? JSON.stringify(safe) : safe;
};
// Unknown top-level sections of the main file (`config`) and of the choices file (`choices`), each file on its own.
export function unknownSections(config, choices = null, defaults = packDefaults()) {
  const known = [...KNOWN_SECTIONS];
  for (const kind of Object.values(defaults.deprecatedFields ?? {}))
    for (const field of kind) if (!known.includes(field.split('.')[0])) known.push(field.split('.')[0]);
  const found = [];
  for (const [file, value] of [['config', config], ['choices', choices]])
    if (object(value)) for (const field of Object.keys(value))
      if (!known.includes(field)) found.push({ field, file, suggestion: suggestSection(field, known) });
  return found;
}
// S1: the old shape carries a deprecated field other than the human-text ones; the pack then writes its own
// choices to the choices file and leaves the main file as it is.
export function isOldShape(config, defaults = packDefaults()) {
  return deprecatedFields(config, defaults).some(entry => entry.kind !== 'humanText');
}

// Choices overlay the main file before anything is resolved: objects merge, any other value replaces.
export function overlayChoices(main, choices) {
  if (!object(choices)) return main;
  const merge = (left, right) => {
    if (!object(left) || !object(right)) return structuredClone(right);
    const out = structuredClone(left);
    for (const [key, value] of Object.entries(right)) {
      if (UNSAFE.has(key)) throw new Error(`choices: invalid field ${JSON.stringify(key)}`);
      out[key] = merge(Object.hasOwn(left, key) ? left[key] : undefined, value);
    }
    return out;
  };
  return merge(main ?? {}, choices);
}

const familyOfEngine = (defaults, engine) => Object.entries(defaults.models.families).find(([, value]) => value === engine)?.[0] ?? null;
export const TRANSPORT_ENGINES = { 'codex-cli': 'codex', 'claude-cli': 'claude', 'agy-cli': 'antigravity', 'claude-code-desktop': 'claude', fallback: 'claude', codex: 'codex', claude: 'claude', antigravity: 'antigravity', kimi: 'kimi', pi: 'pi' };
export function modelChoiceRole(models, overrides, role, engine) {
  if (engine !== models.families.claude || overrides?.[role]?.model !== undefined) return role;
  const legacy = Object.keys(models.roles).find(name => models.roles[name].legacyFor === role);
  return legacy && overrides?.[legacy]?.model !== undefined ? legacy : role;
}
export function roleScope(config, role, defaults = packDefaults().models) {
  const overrides = config?.models?.roles;
  if (!object(overrides)) return config;
  const scoped = Object.fromEntries(Object.entries(overrides)
    .filter(([name]) => name === role || defaults.roles[name]?.legacyFor === role));
  return { ...config, models: { ...config.models, roles: scoped } };
}
export function readMergedConfig(file) {
  const raw = readConfigFile(file);
  const choices = choicesBeside(file);
  return { raw, choices, merged: overlayChoices(raw, choices) };
}
// U3: `gpt-latest` / `claude-latest` follow the pack's model for that role and family. The alias names the family
// (pinned by the product); an explicit engine of another family is a config error; without one the alias sets it.
export function resolveAliases(config, packRoot = OWN_ROOT) {
  const defaults = packDefaults(packRoot), aliases = [];
  const roles = config?.models?.roles;
  if (!object(roles) || !Object.values(roles).some(route => object(route) && Object.hasOwn(defaults.models.aliases, route.model)))
    return { config, aliases };
  const resolved = structuredClone(config);
  for (const [role, route] of Object.entries(resolved.models.roles)) {
    if (!object(route) || !Object.hasOwn(defaults.models.aliases, route.model)) continue;
    const family = defaults.models.aliases[route.model], engine = defaults.models.families[family];
    const named = route.transport !== undefined ? TRANSPORT_ENGINES[route.transport] : route.engine;
    if (route.transport === undefined && typeof route.engine === 'string' && route.engine.toLowerCase() === 'gpt' && defaults.models.roles[role]?.gpt)
      throw new Error(redactError(`models: ${role}: unsupported engine/transport (для моделей GPT вместо "gpt" укажите engine: "codex")`));
    if (named !== undefined && named !== engine) throw new Error(redactError(`models: ${role}: ${route.model} names the ${family} family; engine ${named} is another family`));
    const pack = defaults.models.roles[role]?.[family];
    if (!pack) throw new Error(redactError(`models: ${role}: the pack has no ${family} model for this role`));
    aliases.push({ role, alias: route.model, family, model: pack.model });
    route.model = pack.model;
    if (route.transport === undefined) route.engine = engine;
    if (role === 'autoreview') { if (route.effortByRisk === undefined) route.effortByRisk = { ...pack.effortByRisk }; }
    else if (route.effort === undefined && pack.effort !== null) route.effort = pack.effort;
  }
  return { config: resolved, aliases };
}

function readChoices({ file, worktree, base, choices }) {
  if (choices !== undefined) return choices;
  if (base) return readBaseConfig(worktree, base, CHOICES_FILE, null);
  return file || worktree ? choicesBeside(file ?? configFile(worktree)) : null;
}

// MONO-532 (U7, U9): what the tester gates read: the main file with the `qa` of the choices file laid over it (the
// switch and a recipe the pack wrote), so a choice written while the main file is old shape reaches the gates.
// Everything else stays the main file's, and so do the declared simulator seats (MONO-528).
export function withQaChoices(raw, choices) {
  if (!object(choices?.qa)) return raw;
  const { seats, ...qa } = choices.qa;
  // The same deep overlay as the settings reader, so both see one recipe.
  return { ...raw, qa: overlayChoices({ qa: object(raw?.qa) ? raw.qa : {} }, { qa }).qa };
}
// The choices beside a main settings file; null without them (a copy such as cap4.local has none).
export function choicesBeside(file) {
  const choicesFile = choicesFileOf(settingsFile(file));
  return choicesFile && fs.existsSync(choicesFile) ? readJson(choicesFile) : null;
}
export function readGateConfig(file) {
  return withQaChoices(readConfigFile(file), choicesBeside(file));
}

// One route per role and host with the product's choices and aliases resolved.
export function roleRoute(role, config, { host = 'codex', packRoot = OWN_ROOT, reviewerRole } = {}) {
  const { config: resolved } = resolveAliases(config, packRoot);
  const routes = validateModels(resolved, { packRoot, host, ...(reviewerRole ? { reviewerRole } : REVIEW_ROUND_ROLES.includes(role) ? { reviewerRole: 'code-review' } : {}) });
  if (!Object.hasOwn(routes, role)) throw new Error(`models: unknown role ${role}`);
  return routes[role];
}

// U1: the reader. Input: a settings file by path (its copies too), a worktree with an optional immutable `base`,
// or a parsed `config`. A sibling choices file overlays the main one (U9) unless `overlay` is false.
export function readSettings({ file, worktree, base, config, choices, overlay = true, packRoot = OWN_ROOT } = {}) {
  const defaults = packDefaults(packRoot);
  const raw = config ?? (file ? readConfigFile(file) : base ? readBaseConfig(worktree, base) : (() => {
    const main = configFile(worktree);
    return fs.existsSync(main) ? readJson(main) : {};
  })());
  const chosen = overlay ? readChoices({ file, worktree, base, choices }) : null;
  const merged = overlayChoices(raw, chosen);
  const errors = [], effective = {}, sources = {};
  const source = field => has(merged, field) && getPath(merged, field) !== null ? 'product' : 'pack';
  const section = (name, compute) => { try { effective[name] = compute(); } catch (error) { errors.push(redactError(error.message.startsWith(`${name}:`) ? error.message : `${name}: ${error.message}`)); } };
  let aliases = [];
  section('models', () => {
    const hosts = settingsHosts(defaults);
    if (merged.models !== undefined) {
      const shape = object(merged.models?.roles) ? { models: { ...merged.models, roles: {} } } : { models: merged.models };
      validateModels(shape, { packRoot, host: hosts[0] ?? 'codex' });
      if (object(merged.models?.roles)) {
        for (const name of Object.keys(merged.models.roles)) {
          if (!Object.hasOwn(defaults.models.roles, name)) errors.push(redactError(`models: unknown role ${name}`));
        }
      }
    }
    const aliasByRole = new Map();
    const out = {};
    for (const host of hosts) {
      // Roles checked on the whole models.roles at launch (workers and review) resolve on the full config;
      // stages and helpers resolve from their own slice (plus legacyFor), so one broken role stays isolated.
      const routes = {};
      for (const role of Object.keys(defaults.models.roles)) {
        const whole = wholeConfigRole(role);
        const scoped = whole ? merged : roleScope(merged, role, defaults.models);
        try {
          const resolved = resolveAliases(scoped, packRoot);
          for (const entry of resolved.aliases) aliasByRole.set(entry.role, entry);
          routes[role] = roleRoute(role, resolved.config, { host, packRoot, ...(whole ? { reviewerRole: 'code-review' } : {}) });
        } catch (error) {
          const message = redactError(error.message);
          routes[role] = { error: message };
          errors.push(`models: ${host} ${role}: ${message.replace(/^models: /, '')}`);
        }
      }
      out[host] = routes;
      for (const role of Object.keys(routes)) {
        if (routes[role].error) continue;
        for (const field of ['engine', 'model', 'effort']) {
          const choiceRole = field === 'model' ? modelChoiceRole(defaults.models, merged.models?.roles, role, routes[role].engine) : role;
          const alias = aliasByRole.get(choiceRole);
          sources[`models.${host}.${role}.${field}`] = alias && field !== 'effort'
            ? (field === 'engine' ? 'product' : 'pack')
            : field === 'engine' && has(merged, `models.roles.${role}.transport`) ? 'product'
              : source(`models.roles.${choiceRole}.${field === 'effort' && role === 'autoreview' ? 'effortByRisk' : field}`);
        }
      }
    }
    aliases = [...aliasByRole.values()];
    return out;
  });
  section('delivery', () => {
    const value = deliveryConfig(merged, packRoot);
    for (const key of Object.keys(value)) sources[`delivery.${key}`] = source(`orchestration.delivery.${key}`);
    return value;
  });
  section('reviewBots', () => { sources.reviewBots = source('orchestration.ship.botChecks'); return shipBotChecks(merged, packRoot); });
  section('landing', () => { sources.landing = source('landing'); return validateLanding(merged); });
  sources['qa.beforeMerge'] = source('qa.beforeMerge');
  // MONO-528 (U1): the product's simulator seats, from the main file as the QA host and the seat queue read the recipe
  // (a choices file never changes them); no field is the pack's one seat (an older pack's defaults have no qa section).
  sources['qa.seats'] = has(raw, 'qa.seats') && raw.qa.seats !== null ? 'product' : 'pack';
  // MONO-532 (U7): the switch is the product's when set, otherwise the pack's (on); an older pack's defaults have none.
  effective.qa = { beforeMerge: typeof merged.qa?.beforeMerge === 'boolean' ? merged.qa.beforeMerge : defaults.qa?.beforeMerge !== false,
    seats: raw.qa?.seats ?? defaults.qa?.seats ?? 1 };
  try { effective.qa.recipe = qaRecipeSource(merged); } catch (error) { effective.qa.recipe = null; errors.push(`qa: ${error.message}`); }
  // MONO-531 (U8): no pack default for the mockup tool; unset means the Design stage asks once and records the answer.
  // A pack whose defaults lack `design.askOnce` (before MONO-531) defaulted to Paper, so a comparison shows that.
  section('design', () => {
    validateDesignConfig(merged.design);
    sources['design.tool'] = source('design.tool');
    const tool = merged.design?.tool ?? (defaults.design?.askOnce === true ? null : 'paper');
    const parts = merged.design?.parts;
    return parts === undefined ? { tool } : { tool, parts };
  });
  section('linearEstimates', () => {
    const scale = resolveEstimateScale(merged, defaults);
    sources['linearEstimates.scale'] = source('linearEstimates.scale');
    return { scale };
  });
  // MONO-1217: no pack default; a product without the section has no project labels at all.
  if (merged.projectLabels !== undefined) section('projectLabels', () => validateProjectLabelsConfig(merged.projectLabels));
  section('rules', () => {
    for (const [key, field] of [['ideaSince', 'ideaGate.since'], ['researchSince', 'researchGate.since']])
      sources[`rules.${key}`] = source(field);
    return {
      ideaSince: merged.ideaGate?.since ?? defaults.rules.ideaSince,
      researchSince: merged.researchGate?.since === undefined ? defaults.rules.researchSince : merged.researchGate.since,
    };
  });
  return { raw, choices: chosen, merged, effective, sources, aliases, deprecated: deprecatedFields(raw, defaults),
    unknown: unknownSections(raw, chosen, defaults), shape: isOldShape(raw, defaults) ? 'old' : 'new', errors };
}

// The replacement keeps an existing file's permissions; a new file gets the umask's.
export function writeFileAtomic(file, value) {
  writeFileBytesAtomic(file, JSON.stringify(value, null, 2) + '\n');
}
export function writeFileBytesAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : null;
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', mode ?? 0o666);
  try {
    try {
      if (mode !== null) fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) { fs.rmSync(temp, { force: true }); throw error; }
}
// The helper for pack-written choices (design settings, tester switch, recipe, a model). Design parts and choices
// for an old-shape config go to the choices file; otherwise into the main file. A choices file that already exists
// keeps taking choices (it overlays the main file, so a choice
// written under it would not show); only the rewrite merges it into the main file. Under a lock and atomic, so
// concurrent writers keep both choices. Returns the written file; the product commits it its usual way.
// `unless(merged)` (MONO-532) runs under the same lock on the main file with the choices laid over it; a text it
// returns refuses the write (for example «the recipe appeared meanwhile»).
// The lock every write of a product's settings takes (writeChoice); Deploy holds it from its last settings read through
// the merge (MONO-532). Lock order there: deploy.lock, the QA mutexes, this lock, launch.lock; a writer takes this one alone.
export const SETTINGS_LOCK_OPTIONS = { tries: 100, delayMs: 20 };
export function settingsLockFile(mainFile) {
  return isConfigName(mainFile) ? path.join(path.dirname(mainFile), 'mono-workflow.settings.lock') : null;
}
function settingsBytes(file) {
  try { return fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export function settingsSnapshot(repo) {
  const mainFile = configFile(repo), choicesFile = choicesFileOf(mainFile);
  const mainBytes = settingsBytes(mainFile), choicesBytes = settingsBytes(choicesFile);
  if (mainBytes === null) throw new Error(`choice: ${CONFIG_FILE} missing; create it with project-config.mjs --write`);
  const main = parseJsonFile(mainBytes, mainFile), choices = choicesBytes === null ? null : parseJsonFile(choicesBytes, choicesFile);
  if (!object(main)) throw new Error(`${path.relative(repo, mainFile)} is not a JSON object`);
  if (choicesBytes !== null && !object(choices)) throw new Error(`${path.relative(repo, choicesFile)} is not a JSON object; fix it by hand first`);
  return { mainFile, choicesFile, mainBytes, choicesBytes, main, choices };
}
export function sameSettingsBytes({ mainFile, choicesFile, mainBytes, choicesBytes }) {
  const same = (expected, actual) => expected === null ? actual === null : actual !== null && expected.equals(actual);
  return same(mainBytes, settingsBytes(mainFile)) && same(choicesBytes, settingsBytes(choicesFile));
}
export function choicePlan(input, values, { unless, packRoot } = {}) {
  if (!object(values) || !Object.keys(values).length) throw new Error('choice: nothing to write');
  for (const field of Object.keys(values)) fieldPath(field);
  const { main, choices, mainFile, choicesFile } = input;
  const partChoice = Object.keys(values).some(field => field === 'design.parts' || field.startsWith('design.parts.'))
    || (object(values.design) && Object.hasOwn(values.design, 'parts'));
  const intoChoices = partChoice || choices !== null || isOldShape(main, packDefaults(packRoot));
  const before = overlayChoices(main, choices);
  const refused = unless?.(before);
  if (refused) throw Object.assign(new Error(`choice: ${refused}`), { code: 'CHOICE_REFUSED' });
  const current = structuredClone(intoChoices ? choices ?? {} : main);
  for (const [field, value] of Object.entries(values)) setPath(current, field, value);
  const after = intoChoices ? overlayChoices(main, current) : current;
  if (partChoice) validateDesignConfig(after.design);
  if (Object.keys(values).some(field => field === 'linearEstimates' || field.startsWith('linearEstimates.'))) {
    try { validateLinearEstimatesConfig(after.linearEstimates); }
    catch (error) { throw Object.assign(new Error(`choice: ${error.message}`), { code: 'CHOICE_REFUSED' }); }
  }
  if (Object.keys(values).some(field => field === 'projectLabels' || field.startsWith('projectLabels.'))) {
    try { validateProjectLabelsConfig(after.projectLabels); }
    catch (error) { throw Object.assign(new Error(`choice: ${error.message}`), { code: 'CHOICE_REFUSED' }); }
  }
  return { file: intoChoices ? choicesFile : mainFile, current, before, after };
}

// The main file supplies the transport and both files supply the role overrides.
export function workerChoiceWarnings(before, after, { packRoot, beforeTransport, transport }) {
  const conflicts = ['worker-default', 'worker-complex']
    .map(role => workerTransportConflict(after, role, { packRoot, transport: transport ?? null }))
    .filter(Boolean);
  if (!conflicts.length) return [];
  const workerChanged = (beforeTransport ?? null) !== (transport ?? null) ||
    WORKER_ROLES.some(role => !isDeepStrictEqual(before.models?.roles?.[role], after.models?.roles?.[role]));
  if (workerChanged) throw new Error(conflicts.join('; '));
  return conflicts.map(conflict => conflict + '. Исполнитель не запустится до исправления настроек.');
}

export function writeChoice(repo, values, { unless } = {}) {
  const main = configFile(repo);
  if (!fs.existsSync(main)) throw new Error(`choice: ${CONFIG_FILE} missing; create it with project-config.mjs --write`);
  return withLockSync(settingsLockFile(main), () => {
    const { file, current } = choicePlan(settingsSnapshot(repo), values, { unless });
    writeFileAtomic(file, current);
    return file;
  }, SETTINGS_LOCK_OPTIONS);
}

function parseValue(text) {
  try { return JSON.parse(text); } catch { return text; }
}
export function modelRolesInChoice(values) {
  return Object.entries(values).flatMap(([field, value]) => {
    if (field === 'models') return Object.keys(value?.roles ?? {});
    if (field === 'models.roles') return Object.keys(value ?? {});
    return field.startsWith('models.roles.') ? [field.split('.')[2]] : [];
  });
}
// runtime.mjs imports this module, so its isMain is not ready at this module's top level.
// The command runs after this module is evaluated: the delivery check imports modules that import this one (MONO-572).
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) setImmediate(async () => {
  const [command, ...argv] = process.argv.slice(2);
  try {
    const options = {}, sets = {};
    while (argv.length) {
      const key = argv.shift(), value = argv.shift();
      if (key === '--if-unset') { options['if-unset'] = true; if (value !== undefined) argv.unshift(value); continue; }
      if (!key?.startsWith('--') || value === undefined) throw new Error(`invalid argument ${key}`);
      if (key === '--set') {
        const at = value.indexOf('=');
        if (at < 1) throw new Error('--set requires FIELD=VALUE');
        sets[value.slice(0, at)] = parseValue(value.slice(at + 1));
      } else options[key.slice(2)] = value;
    }
    if (command === 'role') {
      if (!options.role || !CHAT_HOSTS.includes(options.host ?? 'codex')) throw new Error('role requires --role ROLE [--host claude-code|codex|antigravity] [--config FILE]');
      const merged = options.config ? readSettings({ file: path.resolve(options.config) }).merged : {};
      console.log(JSON.stringify(roleRoute(options.role, merged, { host: options.host ?? 'codex' })));
    } else if (command === 'choose') {
      if (!options.repo) throw new Error('choose requires --repo DIR --set FIELD=VALUE');
      const roles = packDefaults().models.roles;
      for (const role of modelRolesInChoice(sets)) {
        if (roles[role]?.legacyFor) throw Object.assign(new Error(`choice: ${role} is a legacy role; use ${roles[role].legacyFor}`), { code: 'CHOICE_REFUSED' });
      }
      // MONO-531 (U8): --if-unset writes nothing when a field already has a value (main file or choices); the
      // refusal names that value, so a second Design session keeps the first answer instead of replacing it.
      const unless = options['if-unset'] ? merged => {
        const taken = Object.keys(sets).filter(field => has(merged, field) && getPath(merged, field) !== null);
        return taken.length ? `already set: ${taken.map(field => `${field}=${JSON.stringify(getPath(merged, field))}`).join(', ')}` : null;
      } : undefined;
      const { settingsChoose } = await import('./settings-check.mjs');
      const { file, warnings } = await settingsChoose({ repo: options.repo, values: sets, unless });
      for (const warning of warnings) console.error(`Проверка настроек: ${warning}`);
      console.log(file);
    } else {
      console.log('Usage: settings.mjs role --role ROLE [--host claude-code|codex|antigravity] [--config FILE]\n       settings.mjs choose --repo DIR --set FIELD=VALUE [--set ...] [--if-unset]\n       (compare old and new effective settings: settings-compare.mjs)');
      if (command !== '--help') process.exitCode = 2;
    }
  } catch (error) { console.error(error.message); process.exitCode = error.code === 'CHOICE_REFUSED' ? 3 : error.code === 'WAIT' ? 4 : 1; }
});
