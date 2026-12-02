#!/usr/bin/env node
// MONO-532 (U7, R9): the tester before merge is on by default. A product without a recipe gets one from the agent on its
// first delivery task: the agent reads the repository, checks the stand live on the host, then writes the recipe here.
// `status` says whether a recipe is needed, `write` records it through the one settings write helper (U9: the choices
// file while the main file is old shape) after checking under the same lock that there is still none and the tester is
// still on, `fail` records why it did not work this time. The product repository is written only by `write`; the
// attempts log lives in the orchestrator state root (qa/setup.json). Nothing is composed while the tester is off.
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, readJson, isMain } from './runtime.mjs';
import { CONFIG_FILE, readGateConfig, writeChoice } from './settings.mjs';
import { QA_SWITCHES, hasQaRecipe, qaBeforeMerge, qaRecipeSource, validateQaConfig } from './qa-recipe.mjs';
import { TESTER_LINES } from './qa-gate.mjs';

export const SETUP_LOG = 'qa/setup.json';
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

export function writeRecipe({ root, repo, recipe, at = new Date().toISOString() }) {
  checkPaths({ root, repo });
  need(object(recipe) && hasQaRecipe(recipe), 'the recipe must be a JSON object with the qa recipe fields');
  const extra = Object.keys(recipe).filter(key => [...QA_SWITCHES, 'seats'].includes(key));
  need(!extra.length, `the recipe carries ${extra.join(', ')}: the switches are the owner's and simulator seats the product's main file`);
  need(!skillsProduct(repo) || object(recipe.skills), 'a set of skills needs the skills check in its recipe (qa.skills); if it cannot run, record `fail --unsupported` with the reason');
  const config = readGateConfig(path.join(repo, CONFIG_FILE));
  validateQaConfig(recipe, config);
  const values = Object.fromEntries(Object.entries(recipe).map(([key, value]) => [`qa.${key}`, value]));
  const file = writeChoice(repo, values, { unless: merged => !qaBeforeMerge(merged) ? 'the tester is off (qa.beforeMerge: false); nothing is composed'
    : qaRecipeSource(merged) ? 'the product already has a recipe' : null });
  append(root, { at, outcome: 'written', file: path.relative(repo, file), mode: recipe.mode });
  return { written: file, line: `тестировщик настроен: рецепт ${recipe.mode} записан в ${path.relative(repo, file)}` };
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
      if (!['--root', '--repo', '--recipe', '--reason'].includes(key) || value === undefined) throw new Error(`invalid argument ${key}`);
      options[key.slice(2)] = value;
    }
    const result = command === 'status' ? setupStatus(options)
      : command === 'write' ? writeRecipe({ ...options, recipe: options.recipe ? readJson(options.recipe) : undefined })
        : command === 'fail' ? recordFailure(options) : null;
    if (!result) {
      console.log('Usage: qa-setup.mjs status --root STATE --repo CHECKOUT\n       qa-setup.mjs write --root STATE --repo CHECKOUT --recipe FILE\n       qa-setup.mjs fail --root STATE --repo CHECKOUT --reason TEXT [--unsupported]');
      process.exitCode = command === '--help' ? 0 : 2;
    } else console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
