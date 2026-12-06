#!/usr/bin/env node
// MONO-532 (U7, R9): the tester before merge is on by default. A product without a recipe gets one from the agent on its
// first delivery task: the agent reads the repository, checks the stand live on the host, then writes the recipe here.
// `status` says whether a recipe is needed, `write` records it through the one settings write helper (U9: the choices
// file while the main file is old shape) after checking under the same lock that there is still none and the tester is
// still on, `fail` records why it did not work this time. The product repository is written only by `write`; the
// attempts log lives in the orchestrator state root (qa/setup.json). Nothing is composed while the tester is off.
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, readJson, isMain, syncDir } from './runtime.mjs';
import { CONFIG_FILE, readGateConfig, writeChoice } from './settings.mjs';
import { QA_SWITCHES, hasQaRecipe, qaBeforeMerge, qaRecipeSource, validateQaConfig } from './qa-recipe.mjs';
import { TESTER_LINES, TESTER_DEFAULT_FILE, SETUP_LOG } from './qa-gate.mjs';
import { readConfigFile } from './settings.mjs';
import { confirmedShip } from './orchestrator/command-state.mjs';
import crypto from 'node:crypto';
import { validateQaCertificateAtInstall, reportWithQaCaptures } from './qa-certificate.mjs';
import { LEGACY_PUBLICATIONS, QA_KEY, QA_HEAD, reportPublicationDigests, requiresLaunch } from './qa-publication.mjs';
import { passClosedAtInstall } from './qa-progress.mjs';
import { withStateMutex, withTaskMutexes } from './qa-mutex.mjs';

export { SETUP_LOG };

function writeInstallRecord(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    atomicJson(temp, value);
    try { fs.linkSync(temp, file); } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    syncDir(path.dirname(file));
    if (JSON.stringify(readJson(file)) !== JSON.stringify(value)) throw new Error('read-back differs');
    return true;
  } finally { fs.rmSync(temp, { force: true }); }
}

// The attempts with a confirmed green Ship right now, read by the host from its registry (issue and head). These lists
// are what the earlier-order exceptions trust; a date a worker wrote never counts.
export function greenAttempts(root, confirm = confirmedShip) {
  let workers; try { workers = readJson(path.join(root, 'workers.json')); } catch { return []; }
  const rows = [];
  for (const entry of Object.values(workers && typeof workers === 'object' ? workers : {})) {
    try { const { report } = confirm(root, entry); rows.push({ issue: entry.issue, head: report.head }); } catch { /* not green */ }
  }
  return rows.sort((a, b) => a.issue.localeCompare(b.issue));
}

// The installation of the release that brings the default (pack-install.mjs, or `installed` after the manual install
// steps) records, once per product state root, the moment and whether the product had a recipe then, read from its
// main settings file as the earlier pack read it. An attempt green before that moment keeps the earlier order; a later
// install, a rollback or a reinstall never moves it. A file that cannot be read counts as connected (gated). One root
// failing does not stop the others; its error is returned and the next install writes it.
export function recordTesterDefault(entries, { version, at = new Date().toISOString(), confirm } = {}) {
  const written = [], errors = [];
  for (const { root, config } of entries) {
    try {
      const file = path.join(root, TESTER_DEFAULT_FILE);
      if (fs.existsSync(file)) continue;
      let connected = true;
      try { connected = Boolean(qaRecipeSource(readConfigFile(config))); } catch { /* fail closed: the gate stays */ }
      const value = { since: at, packVersion: version ?? null, connected, green: greenAttempts(root, confirm) };
      if (writeInstallRecord(file, value)) written.push(file);
    } catch (error) { errors.push(`${root}: ${error.message}`); }
  }
  return { written, errors };
}

function legacyPair(root, issue, head, scope, recipeSource) {
  const dir = path.join(root, 'qa', issue, head);
  const reportFile = path.join(dir, `${scope}-report.json`), expectedFile = path.join(dir, `${scope}-expected.json`);
  if (fs.lstatSync(path.join(dir, `${scope}-launch.json`), { throwIfNoEntry: false })
    || !fs.lstatSync(reportFile, { throwIfNoEntry: false })?.isFile()
    || !fs.lstatSync(expectedFile, { throwIfNoEntry: false })?.isFile()) return null;
  const bytes = fs.readFileSync(reportFile), report = JSON.parse(bytes);
  if (requiresLaunch(report)) return null;
  const expected = readJson(expectedFile);
  if (scope === 'project' && (expected.mode ?? 'ship') === 'ship' && !expected.shipCertificate) {
    const taskExpectedFile = path.join(dir, 'task-expected.json');
    if (fs.lstatSync(taskExpectedFile, { throwIfNoEntry: false })?.isFile())
      expected.shipCertificate = readJson(taskExpectedFile).shipCertificate;
  }
  const cert = validateQaCertificateAtInstall(reportWithQaCaptures(report, reportFile),
    { mode: 'ship', recipeSource, ...expected, issue, head, scope }, path.dirname(dir));
  return passClosedAtInstall(root, issue, head, scope, bytes, cert)
    ? reportPublicationDigests(report, bytes) : null;
}

function scanLegacyPublications(root, issues, recipeSource) {
  const passes = {};
  for (const issue of issues) for (const row of fs.readdirSync(path.join(root, 'qa', issue), { withFileTypes: true })) {
    if (!row.isDirectory() || !QA_HEAD.test(row.name)) continue;
    for (const scope of ['task', 'project']) {
      try {
        const pair = legacyPair(root, issue, row.name, scope, recipeSource);
        if (pair) passes[`${issue}/${row.name}/${scope}`] = pair;
      } catch { /* Missing or invalid evidence does not qualify for the exception. */ }
    }
  }
  return { version: 1, passes };
}

// A first install can consult this view while holding the gate's state and task
// mutexes. Only the successful install step records a snapshot on disk.
export function legacyPublicationsAtAdmission(root, issues, recipeSource) {
  const file = path.join(root, LEGACY_PUBLICATIONS);
  if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.lstatSync(`${file}.started`, { throwIfNoEntry: false })) return undefined;
  return scanLegacyPublications(root, issues, recipeSource);
}

export function recordLegacyQaPublications(entries) {
  const written = [], errors = [];
  for (const { root, config } of entries) {
    const file = path.join(root, LEGACY_PUBLICATIONS), boundary = `${file}.started`;
    try {
      if (fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      let recipeSource;
      try { recipeSource = qaRecipeSource(readGateConfig(config)); } catch { /* saved expectations may name the recipe source */ }
      const created = withStateMutex(root, () => {
        if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
        // If the first scan was interrupted, the original set is unknown.
        // Seal an empty exception rather than admitting a later report.
        if (!writeInstallRecord(boundary, { version: 1 })) return writeInstallRecord(file, { version: 1, passes: {} });
        const qa = path.dirname(file);
        const issues = fs.readdirSync(qa, { withFileTypes: true }).filter(row => row.isDirectory() && QA_KEY.test(row.name)).map(row => row.name).sort();
        return withTaskMutexes(root, issues, () => writeInstallRecord(file, scanLegacyPublications(root, issues, recipeSource)));
      });
      if (created) written.push(file);
    } catch (error) {
      errors.push(`${root}: ${error.message}`);
      // Record the failed boundary even if the state mutex could not be opened.
      try { writeInstallRecord(boundary, { version: 1 }); }
      catch (boundaryError) { errors.push(`${root}: cannot preserve first QA snapshot boundary: ${boundaryError.message}`); }
    }
  }
  return { written, errors };
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A set of skills (like Red or the pack itself): its recipe must carry the skills check (`qa.skills`).
export function skillsProduct(repo) {
  const dir = path.join(repo, 'skills');
  try { return fs.readdirSync(dir, { withFileTypes: true }).some(row => row.isDirectory() && fs.existsSync(path.join(dir, row.name, 'SKILL.md'))); }
  catch { return false; }
}
function log(root) {
  try { const value = readJson(path.join(root, SETUP_LOG)); return Array.isArray(value?.attempts) ? value : { attempts: [] }; }
  catch { return { attempts: [] }; }
}
function append(root, entry) {
  const value = log(root);
  value.attempts.push(entry);
  atomicJson(path.join(root, SETUP_LOG), value);
  return entry;
}
const need = (ok, message) => { if (!ok) throw new Error(`qa-setup: ${message}`); };
const checkPaths = ({ root, repo }) => {
  need(path.isAbsolute(root ?? '') && path.isAbsolute(repo ?? ''), 'absolute --root (orchestrator state) and --repo (product checkout) required');
  need(fs.existsSync(path.join(repo, CONFIG_FILE)), `${CONFIG_FILE} missing in ${repo}`);
};

export function setupStatus({ root, repo }) {
  checkPaths({ root, repo });
  const config = readGateConfig(path.join(repo, CONFIG_FILE));
  const recipe = qaRecipeSource(config), on = qaBeforeMerge(config);
  const tester = !on ? 'on-request' : recipe ? 'gate' : 'setup';
  const last = log(root).attempts.at(-1) ?? null;
  return { tester, recipe, compose: tester === 'setup', skills: skillsProduct(repo), last,
    line: tester === 'setup' ? TESTER_LINES.setup : tester === 'on-request' ? TESTER_LINES['on-request'] : 'тестировщик перед вливанием подключён' };
}

export function writeRecipe({ root, repo, recipe, at = new Date().toISOString(), confirm }) {
  checkPaths({ root, repo });
  need(object(recipe) && hasQaRecipe(recipe), 'the recipe must be a JSON object with the qa recipe fields');
  const extra = Object.keys(recipe).filter(key => [...QA_SWITCHES, 'seats'].includes(key));
  need(!extra.length, `the recipe carries ${extra.join(', ')}: the switches are the owner's and simulator seats the product's main file`);
  need(!skillsProduct(repo) || object(recipe.skills), 'a set of skills needs the skills check in its recipe (qa.skills); if it cannot run, record `fail --unsupported` with the reason');
  const config = readGateConfig(path.join(repo, CONFIG_FILE));
  validateQaConfig(recipe, config);
  const values = Object.fromEntries(Object.entries(recipe).map(([key, value]) => [`qa.${key}`, value]));
  const line = file => `тестировщик настроен: рецепт ${recipe.mode} записан в ${path.relative(repo, file)}`;
  // A setup stopped between the recipe and its finished entry is completed by the retry (its intent already counts).
  const open = openIntent(root);
  if (open && qaRecipeSource(config)) {
    append(root, { at, outcome: 'written', id: open.id, file: open.file ?? null, mode: open.mode, green: open.green, completed: true });
    return { written: null, completed: true, line: 'тестировщик настроен: запись прошлой настройки завершена' };
  }
  need(qaBeforeMerge(config), 'the tester is off (qa.beforeMerge: false); nothing is composed');
  need(!qaRecipeSource(config), 'the product already has a recipe');
  // The intent with the attempts green now goes first, so they keep the earlier order whatever stops after it.
  const id = crypto.randomUUID(), green = greenAttempts(root, confirm);
  append(root, { at, outcome: 'writing', id, mode: recipe.mode, green });
  let file;
  try {
    file = writeChoice(repo, values, { unless: merged => !qaBeforeMerge(merged) ? 'the tester is off (qa.beforeMerge: false); nothing is composed'
      : qaRecipeSource(merged) ? 'the product already has a recipe' : null });
  } catch (error) {
    if (error.code === 'CHOICE_REFUSED') append(root, { at, outcome: 'refused', id, reason: error.message });
    throw error;
  }
  append(root, { at, outcome: 'written', id, file: path.relative(repo, file), mode: recipe.mode, green });
  return { written: file, line: line(file) };
}

// The last intent with no finished or refused entry after it (a setup stopped between its writes).
function openIntent(root) {
  const attempts = log(root).attempts;
  const intent = attempts.findLast(row => row?.outcome === 'writing');
  return intent && !attempts.some(row => row?.id === intent.id && row.outcome !== 'writing') ? intent : null;
}

export function recordFailure({ root, repo, reason, unsupported = false, at = new Date().toISOString() }) {
  checkPaths({ root, repo });
  need(typeof reason === 'string' && reason.trim() && !/[\r\n]/.test(reason), 'one line of reason required');
  const status = setupStatus({ root, repo });
  need(status.compose, `nothing to set up: the tester is ${status.tester === 'gate' ? 'already connected' : 'off'}`);
  append(root, { at, outcome: unsupported ? 'unsupported' : 'failed', reason: reason.trim() });
  return { line: `${unsupported ? 'тестировщик не поддерживается' : TESTER_LINES.setup}: ${reason.trim()}; повторю на следующей задаче доставки` };
}

if (isMain(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2), options = {};
  try {
    while (argv.length) {
      const key = argv.shift();
      if (key === '--unsupported') { options.unsupported = true; continue; }
      const value = argv.shift();
      if (!['--root', '--repo', '--recipe', '--reason', '--config', '--version'].includes(key) || value === undefined) throw new Error(`invalid argument ${key}`);
      options[key.slice(2)] = value;
    }
    const result = command === 'status' ? setupStatus(options)
      : command === 'write' ? writeRecipe({ ...options, recipe: options.recipe ? readJson(options.recipe) : undefined })
        : command === 'fail' ? recordFailure(options)
          : command === 'installed' ? (() => {
            need(path.isAbsolute(options.root ?? '') && path.isAbsolute(options.config ?? ''), 'installed needs absolute --root and --config');
            const recorded = recordTesterDefault([{ root: options.root, config: options.config }], { version: options.version ?? fs.readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim() });
            const publication = recordLegacyQaPublications([{ root: options.root, config: options.config }]);
            const errors = [...recorded.errors, ...publication.errors];
            if (errors.length) throw new Error(`qa-setup: ${errors.join('; ')}`);
            return { written: recorded.written, legacyPublications: publication.written };
          })() : null;
    if (!result) {
      console.log('Usage: qa-setup.mjs status --root STATE --repo CHECKOUT\n       qa-setup.mjs write --root STATE --repo CHECKOUT --recipe FILE\n       qa-setup.mjs fail --root STATE --repo CHECKOUT --reason TEXT [--unsupported]\n       qa-setup.mjs installed --root STATE --config FILE   (after installing the release, once per product)');
      process.exitCode = command === '--help' ? 0 : 2;
    } else console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
