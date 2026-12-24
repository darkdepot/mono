#!/usr/bin/env node
// MONO-1135: QA starts in a product only after the owner agrees. `status` says what is missing, `ask` records the one
// question, `answer` writes `qa.enabled` through the settings helper. After a yes the agent reads the repository, checks
// the stand live on the host and writes the recipe with `write` (under the settings lock: consent is there, a recipe is
// not); `fail` records why it did not work. The attempts log lives in the orchestrator state root (qa/setup.json).
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, readJson, isMain } from './runtime.mjs';
import { CONFIG_FILE, readGateConfig, writeChoice } from './settings.mjs';
import { QA_SWITCHES, hasQaRecipe, qaRecipeSource, validateQaConfig } from './qa-recipe.mjs';
import { withStateMutex } from './qa-mutex.mjs';
import { TESTER_LINES, testerMode } from './qa-gate.mjs';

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
// Every write reads the log again under the state mutex, so no writer puts back an older copy.
const append = (root, entry) => withStateMutex(root, () => {
  const value = log(root);
  value.attempts.push(entry);
  atomicJson(path.join(root, SETUP_LOG), value);
  return entry;
});
const need = (ok, message) => { if (!ok) throw new Error(`qa-setup: ${message}`); };
const checkPaths = ({ root, repo }) => {
  need(path.isAbsolute(root ?? '') && path.isAbsolute(repo ?? ''), 'absolute --root (orchestrator state) and --repo (product checkout) required');
  need(fs.existsSync(path.join(repo, CONFIG_FILE)), `${CONFIG_FILE} missing in ${repo}`);
};

export function setupStatus({ root, repo }) {
  checkPaths({ root, repo });
  const config = readGateConfig(path.join(repo, CONFIG_FILE));
  const mode = testerMode(config), recipe = qaRecipeSource(config);
  const tester = ['off', 'on-request', 'ask', 'setup'].includes(mode) ? mode : 'gate';
  const attempts = log(root).attempts, asked = attempts.findLast(row => row?.outcome === 'asked')?.at ?? null;
  return { tester, recipe, compose: tester === 'setup', ask: tester === 'ask' && !asked, asked, skills: skillsProduct(repo), last: attempts.at(-1) ?? null,
    line: tester === 'gate' ? 'тестировщик подключён' : TESTER_LINES[tester] };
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
  // The owner's consent and the missing recipe are checked again under the settings lock.
  const refusal = merged => testerMode(merged) === 'setup' ? null
    : qaRecipeSource(merged) ? 'the product already has a recipe' : `nothing is composed: ${TESTER_LINES[testerMode(merged)]}`;
  need(!refusal(config), refusal(config));
  const file = writeChoice(repo, values, { unless: refusal });
  append(root, { at, outcome: 'written', file: path.relative(repo, file), mode: recipe.mode });
  return { written: file, line: `тестировщик настроен: рецепт ${recipe.mode} записан в ${path.relative(repo, file)}` };
}

// MONO-1135: the one question to the owner. It needs a safe place to test in, so without one there is nothing to ask.
export function askOwner({ root, repo, checks, place, data, at = new Date().toISOString() }) {
  checkPaths({ root, repo });
  return withStateMutex(root, () => {
    const status = setupStatus({ root, repo });
    need(status.tester === 'ask', `no question needed: ${status.line}`);
    need(!status.asked, `already asked on ${status.asked}; a release does not wait for the answer`);
    for (const [key, value] of Object.entries({ checks, place, data }))
      need(typeof value === 'string' && value.trim() && !/[\r\n]/.test(value), `--${key} needs one line; without a safe test place QA stays off: record it with \`fail\``);
    append(root, { at, outcome: 'asked', checks: checks.trim(), place: place.trim(), data: data.trim() });
    return { question: `Включить независимую проверку (QA) для этого продукта? Что проверяется: ${checks.trim()}. Где: ${place.trim()}. На каких данных: ${data.trim()}. Боевые данные и аккаунты QA не меняет. Без ответа QA не запускается, выпуски его не ждут.` };
  });
}
export function recordAnswer({ root, repo, enabled, at = new Date().toISOString() }) {
  checkPaths({ root, repo });
  need(['true', 'false', true, false].includes(enabled), '--enabled true or false required');
  const value = String(enabled) === 'true', file = writeChoice(repo, { 'qa.enabled': value });
  append(root, { at, outcome: value ? 'agreed' : 'declined' });
  return { written: file, line: setupStatus({ root, repo }).line };
}

export function recordFailure({ root, repo, reason, unsupported = false, at = new Date().toISOString() }) {
  checkPaths({ root, repo });
  need(typeof reason === 'string' && reason.trim() && !/[\r\n]/.test(reason), 'one line of reason required');
  const status = setupStatus({ root, repo });
  need(['ask', 'setup'].includes(status.tester), `nothing to set up: ${status.line}`);
  append(root, { at, outcome: unsupported ? 'unsupported' : 'failed', reason: reason.trim() });
  return { line: `${unsupported ? 'тестировщик не поддерживается' : status.line}: ${reason.trim()}` };
}

if (isMain(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2), options = {};
  try {
    while (argv.length) {
      const key = argv.shift();
      if (key === '--unsupported') { options.unsupported = true; continue; }
      const value = argv.shift();
      if (!['--root', '--repo', '--recipe', '--reason', '--checks', '--place', '--data', '--enabled'].includes(key) || value === undefined) throw new Error(`invalid argument ${key}`);
      options[key.slice(2)] = value;
    }
    const result = command === 'status' ? setupStatus(options)
      : command === 'write' ? writeRecipe({ ...options, recipe: options.recipe ? readJson(options.recipe) : undefined })
        : command === 'fail' ? recordFailure(options)
          : command === 'ask' ? askOwner(options)
            : command === 'answer' ? recordAnswer(options) : null;
    if (!result) {
      console.log('Usage: qa-setup.mjs status --root STATE --repo CHECKOUT\n       qa-setup.mjs write --root STATE --repo CHECKOUT --recipe FILE\n       qa-setup.mjs fail --root STATE --repo CHECKOUT --reason TEXT [--unsupported]\n       qa-setup.mjs ask --root STATE --repo CHECKOUT --checks TEXT --place TEXT --data TEXT\n       qa-setup.mjs answer --root STATE --repo CHECKOUT --enabled true|false');
      process.exitCode = command === '--help' ? 0 : 2;
    } else console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
