import './test-fixtures/orphan-guard.mjs';
// MONO-549 / MONO-1549 / MONO-1552: native `mono settings check|choose|greptile|rewrite`
// (old-shape rewrite, S8 crash recovery, models, single-agent notice, Greptile branch rules & rollback, concurrent lock race).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { CHOICES_FILE, CONFIG_FILE, packDefaults, readSettings, writeChoice, isOldShape } from './settings.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { latestDesignApproval } from './design-artifacts.mjs';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

const OWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeEnv = resolveNativeBin({ label: 'settings-check', direct: true });
const defaults = packDefaults();
const model = (role, family) => defaults.models.roles[role][family].model;
const owner = '00000000-0000-4000-8000-000000000001';
const pair = role => ({ producer: { role, engine: 'codex', model: model('worker-default', 'gpt') }, reviewer: { engine: 'codex', model: 'fixture' },
  riskClasses: ['tiny'], linearDecision: 'https://linear.app/fixture/issue/FIX-1#comment-1', by: 'fixture', date: '2026-11-27' });
const oldGpt = ['gpt', '6.2', 'sol'].join('-');
const oldClaude = ['claude', 'opus', '5'].join('-');
const oldGemini = ['gemini', '4', 'neon'].join('-');

const oldShape = (extra = {}) => ({
  schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
  artifactRoots: ['plans'],
  workflows: { implementation: null, ship: 'gstack ship', documentation: 'fixture docs workflow', reviewFeedback: 'compound-engineering:ce-resolve-pr-feedback' },
  prerequisites: { autoreviewHelper: true }, deployApproval: 'risky-only',
  issueOnlyLane: { enabled: true, ownerPrincipal: owner },
  orchestration: { delivery: { collectionTimeoutSec: 4500, confirmationTimeoutSec: 5400, evidenceLimitSec: 6000 } },
  models: {
    roles: {
      'worker-default': { engine: 'codex', model: model('worker-default', 'gpt'), effort: 'high' },
      'second-voice': { engine: 'codex', model: model('second-voice', 'gpt'), effort: 'high' },
      qa: { engine: 'claude', model: model('qa', 'claude'), effort: 'high' },
      autoreview: { engine: 'codex', model: oldGpt, effortByRisk: { tiny: 'low', standard: 'medium', deep: 'high', risky: 'high', riskyCritical: 'xhigh' } },
    },
    pairingAccepted: [pair('worker-default'), pair('worker-complex')],
  },
  ...extra,
});

function fixture(t, config = oldShape(), { greptileUnanswered = false } = {}) {
  if (!greptileUnanswered) config = { ...config, orchestration: { ...config.orchestration,
    ship: { greptile: { mode: 'none' }, ...config.orchestration?.ship } } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'product'), home = path.join(tmp, 'home'), state = path.join(tmp, 'state');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
  const env = { MONO_WORKFLOW_STATE_ROOT: state, HOME: home, CODEX_HOME: path.join(tmp, 'no-codex') };
  const options = { repo, env, root: path.join(state, 'orchestrator', 'fixture-product') };
  return { tmp, repo, home, state, env, options, read: () => JSON.parse(fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8')),
    bytes: () => fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8') };
}

function runMono(args, { env = {}, packRoot = REPO_ROOT, cwd = REPO_ROOT } = {}) {
  return spawnSync(nativeEnv.bin, ['settings', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env, MONO_PACK_ROOT: packRoot },
  });
}

function monoChoose(repo, values, { ifUnset = false, env = {}, packRoot = REPO_ROOT } = {}) {
  const args = ['choose', '--repo', repo];
  for (const [k, v] of Object.entries(values)) args.push('--set', `${k}=${JSON.stringify(v)}`);
  if (ifUnset) args.push('--if-unset');
  return runMono(args, { env, packRoot });
}

function monoCheckJson(repo, extraArgs = [], opts = {}) {
  const res = runMono(['check', '--repo', repo, '--json', ...extraArgs], opts);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function monoRewrite(repo, extraArgs = [], opts = {}) {
  return runMono(['rewrite', '--repo', repo, ...extraArgs], opts);
}

function monoRewriteJson(repo, extraArgs = [], opts = {}) {
  const res = monoRewrite(repo, extraArgs, opts);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

const effective = async config => {
  const summary = await effectiveSummary(OWN, config, null);
  for (const host of ['claude-code', 'codex']) {
    delete summary.models[host].autoreview; delete summary.efforts[host].autoreview; delete summary.pairings[host].autoreview;
    for (const route of Object.values(summary.models[host])) delete route.fingerprint;
  }
  return summary;
};
const rewriteOffer = result => result.offers.find(offer => offer.kind === 'rewrite');
const greptileOffer = result => result.offers.find(offer => offer.kind === 'greptile');

// --- Native `mono settings check` + `mono settings rewrite` (old-shape rewrite) ---

test('MONO-1552: scripts/settings-check.mjs is deleted and defaults carry fullSet', () => {
  assert.equal(defaults.fullSet, true);
  assert.equal(fs.existsSync(path.join(OWN, 'scripts/settings-check.mjs')), false);
});

test('«было / станет»: rewrite removes deprecated fields and pairs, keeps human text, runs hint from spaced repo, and preserves effective settings', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t, oldShape({ workflows: { ...oldShape().workflows, deploy: 'fixture deploy text: run the fixture release by hand' } }));
  const before = f.read();
  const result = monoCheckJson(f.repo, [], { env: f.env });
  const offer = rewriteOffer(result);
  assert.equal(offer.waiting, false);
  assert.match(result.text, /старого вида, всё работает\. Предлагаю обновить, было \/ станет/);
  assert.match(result.text, /убрать записи пар моделей \(2\)/);
  assert.match(result.text, /текст в выкатка \(workflows\.deploy\) остаётся/);
  assert.match(result.text, /Обновить\?/);
  assert.match(result.text, /bin\/mono settings rewrite --repo /);
  assert.doesNotMatch(result.text, /--consent|--branch-consent|refuse|settings-check\.mjs/);
  assert.equal(f.bytes(), JSON.stringify(before, null, 2) + '\n', 'check writes nothing');
  monoRewriteJson(f.repo, [], { env: f.env });
  const after = f.read();
  assert.equal(isOldShape(after), false);
  for (const field of ['prerequisites', 'deployApproval']) assert.equal(Object.hasOwn(after, field), false);
  assert.deepEqual(after.workflows, { documentation: 'fixture docs workflow', deploy: 'fixture deploy text: run the fixture release by hand' });
  assert.deepEqual(after.artifactRoots, ['plans']);
  assert.deepEqual(after.issueOnlyLane, { enabled: true, ownerPrincipal: owner });
  assert.deepEqual(after.orchestration, { delivery: { evidenceLimitSec: 6000 }, ship: { greptile: { mode: 'none' } } });
  assert.equal(Object.hasOwn(after.models, 'pairingAccepted'), false);
  assert.equal(Object.hasOwn(after.models.roles, 'autoreview'), false);
  assert.deepEqual(await effective(after), await effective(before));
  const again = monoCheckJson(f.repo, [], { env: f.env });
  assert.equal(rewriteOffer(again), undefined);
  assert.equal(again.text, '');

  // Rendered rewrite hint executes directly from inside a spaced product folder
  const spacedDir = path.join(f.tmp, 'my product');
  fs.mkdirSync(path.join(spacedDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(spacedDir, CONFIG_FILE), JSON.stringify(oldShape({ orchestration: { ship: { greptile: { mode: 'none' } } } }), null, 2) + '\n');
  const spacedCheck = monoCheckJson(spacedDir, [], { env: f.env });
  const m = /- «да» на обновление: (.+?)(\s+\[--follow .*\])?$/m.exec(spacedCheck.text);
  assert.ok(m, spacedCheck.text);
  const execHint = spawnSync('/bin/sh', ['-c', m[1]], {
    cwd: spacedDir,
    encoding: 'utf8',
    env: { ...process.env, ...f.env, MONO_BIN: nativeEnv.bin, MONO_PACK_ROOT: REPO_ROOT },
  });
  assert.equal(execHint.status, 0, execHint.stdout + execHint.stderr);
  assert.equal(isOldShape(JSON.parse(fs.readFileSync(path.join(spacedDir, CONFIG_FILE), 'utf8'))), false);
});

test('MONO-1505 / MONO-1552: mono settings rewrite rejects legacy flags --consent, --branch-consent, --latest, --greptile, --rewrite', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t);
  for (const args of [
    ['refuse', '--repo', f.repo],
    ['rewrite', '--repo', f.repo, '--consent', 'tok'],
    ['rewrite', '--repo', f.repo, '--branch-consent', 'tok'],
    ['rewrite', '--repo', f.repo, '--latest', 'worker-default'],
    ['rewrite', '--repo', f.repo, '--greptile', 'none'],
    ['rewrite', '--repo', f.repo, '--rewrite'],
  ]) {
    assert.notEqual(runMono(args, { env: f.env }).status, 0, args.join(' '));
  }
});

test('AE2: a role written with the standard model stays pinned without --follow and follows the pack with --follow', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t);
  const result = monoCheckJson(f.repo, [], { env: f.env });
  assert.deepEqual(rewriteOffer(result).plan.standard.map(entry => entry.role), ['qa']);
  assert.match(result.text, /роли, записанные моделью, равной стандарту: .*; оставляю закреплёнными/);
  monoRewriteJson(f.repo, [], { env: f.env });
  assert.equal(f.read().models.roles.qa.model, model('qa', 'claude'));
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).sources['models.codex.qa.model'], 'product');

  const g = fixture(t);
  monoRewriteJson(g.repo, ['--follow', 'qa'], { env: g.env });
  assert.equal(Object.hasOwn(g.read().models.roles.qa, 'model'), false);
  const followed = readSettings({ file: path.join(g.repo, CONFIG_FILE) });
  assert.equal(followed.sources['models.codex.qa.model'], 'pack');
  assert.equal(followed.effective.models.codex.qa.model, model('qa', 'claude'));
  const again = monoRewrite(g.repo, ['--follow', 'worker-complex'], { env: g.env });
  assert.equal(again.status, 3);
  assert.match(again.stderr, /уже нового вида/);
});

test('S8: rewrite finishes an old-JS journal killed between main and choices and reclaims dead lock', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t);
  writeChoice(f.repo, { 'design.tool': 'wonder' });
  const shown = monoCheckJson(f.repo, [], { env: f.env });
  assert.match(shown.text, /перенести выборы из \.agents\/mono\.choices\.json/);
  writeChoice(f.repo, { 'qa.beforeMerge': false });
  const choicesBytes = fs.readFileSync(path.join(f.repo, CHOICES_FILE));
  const plan = rewriteOffer(monoCheckJson(f.repo, [], { env: f.env })).plan;
  const output = JSON.stringify(plan.after, null, 2) + '\n';
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const journal = path.join(f.state, 'settings', `rewrite-${digest(path.resolve(f.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ repo: f.repo, output: digest(output), choices: digest(choicesBytes) }));
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), output);
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(f.repo, '.agents/mono-workflow.settings.lock'), JSON.stringify({ pid: Number(dead.stdout), lockId: 'dead-writer' }));
  const resumed = monoRewriteJson(f.repo, [], { env: f.env });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.removedChoices, true);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  assert.equal(fs.existsSync(journal), false);
  const after = f.read();
  assert.equal(after.design.tool, 'wonder');
  assert.equal(after.qa.beforeMerge, false);
  assert.equal(isOldShape(after), false);

  // MONO-1552 r1: old JS journal without `main` when main != output refuses with code 3, deletes journal, leaves settings untouched;
  // non-object choices.qa (`settings choose --set qa=null`) and resolve_aliases conflict both refuse with code 1 and hide rewrite offer.
  const fDrift = fixture(t);
  writeChoice(fDrift.repo, { 'design.tool': 'wonder' });
  const driftMain = fDrift.bytes();
  const driftChoices = fs.readFileSync(path.join(fDrift.repo, CHOICES_FILE), 'utf8');
  const driftJournal = path.join(fDrift.state, 'settings', `rewrite-${digest(path.resolve(fDrift.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(driftJournal), { recursive: true });
  fs.writeFileSync(driftJournal, JSON.stringify({ repo: fDrift.repo, output: '0'.repeat(64), choices: digest(driftChoices) }));
  const driftRes = monoRewrite(fDrift.repo, [], { env: fDrift.env });
  assert.equal(driftRes.status, 3);
  assert.match(driftRes.stderr, /файлы настроек менялись после прерванной переписи.*bin\/mono settings check --repo /);
  assert.equal(fDrift.bytes(), driftMain);
  assert.equal(fs.readFileSync(path.join(fDrift.repo, CHOICES_FILE), 'utf8'), driftChoices);
  assert.equal(fs.existsSync(driftJournal), false);

  const fQaNull = fixture(t, oldShape({ qa: { mode: 'terminal', install: [], start: 'true', ready: { command: 'pwd', identity: 'x' }, data: { source: 'synthetic', description: 'x' }, forbiddenActions: ['none'] } }));
  assert.equal(monoChoose(fQaNull.repo, { qa: null }, { env: fQaNull.env }).status, 0);
  const qaMainBefore = fQaNull.bytes(), qaChoicesBefore = fs.readFileSync(path.join(fQaNull.repo, CHOICES_FILE), 'utf8');
  const qaChk = monoCheckJson(fQaNull.repo, [], { env: fQaNull.env });
  assert.equal(rewriteOffer(qaChk), undefined);
  assert.ok(qaChk.errors.some(e => e.includes('.agents/mono.choices.json') && e.includes('qa')), qaChk.errors.join('\n'));
  const qaRw = monoRewrite(fQaNull.repo, [], { env: fQaNull.env });
  assert.equal(qaRw.status, 1);
  assert.match(qaRw.stderr, /\.agents\/mono\.choices\.json.*qa/);
  assert.equal(fQaNull.bytes(), qaMainBefore);
  assert.equal(fs.readFileSync(path.join(fQaNull.repo, CHOICES_FILE), 'utf8'), qaChoicesBefore);

  const fAliasErr = fixture(t, oldShape({ models: { roles: { qa: { engine: 'claude', model: 'gpt-latest' } } } }));
  const aliasMainBefore = fAliasErr.bytes();
  const aliasChk = monoCheckJson(fAliasErr.repo, [], { env: fAliasErr.env });
  assert.equal(rewriteOffer(aliasChk), undefined);
  assert.ok(aliasChk.errors.some(e => e.includes('another family')), aliasChk.errors.join('\n'));
  const aliasRw = monoRewrite(fAliasErr.repo, [], { env: fAliasErr.env });
  assert.equal(aliasRw.status, 1);
  assert.match(aliasRw.stderr, /another family/);
  assert.equal(fAliasErr.bytes(), aliasMainBefore);
});

test('MONO-1552 r2: two concurrent rewrite retries under live lock never overwrite post-crash edit and return already-new after clean resume', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const spawnRewrite = (repo, env) => new Promise(resolve => {
    const child = spawn(nativeEnv.bin, ['settings', 'rewrite', '--repo', repo], {
      env: { ...process.env, ...env, MONO_PACK_ROOT: REPO_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });

  // Case A: crash + human edit to main; two concurrent retries wait on live lock -> BOTH exit 3 with drift message, neither touches main/choices
  const fA = fixture(t);
  writeChoice(fA.repo, { 'design.tool': 'wonder' });
  const origMainA = fA.bytes(), chBytesA = fs.readFileSync(path.join(fA.repo, CHOICES_FILE));
  const jA = path.join(fA.state, 'settings', `rewrite-${digest(path.resolve(fA.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(jA), { recursive: true });
  fs.writeFileSync(jA, JSON.stringify({ repo: fA.repo, main: digest(origMainA), output: '0'.repeat(64), choices: digest(chBytesA) }));
  const editedA = JSON.stringify({ ...fA.read(), design: { tool: 'figma' } }, null, 2) + '\n';
  fs.writeFileSync(path.join(fA.repo, CONFIG_FILE), editedA);
  const lockA = path.join(fA.repo, '.agents/mono-workflow.settings.lock');
  fs.writeFileSync(lockA, JSON.stringify({ pid: process.pid, lockId: 'live-test-holder', createdAt: new Date().toISOString() }));
  const pA1 = spawnRewrite(fA.repo, fA.env), pA2 = spawnRewrite(fA.repo, fA.env);
  await new Promise(r => setTimeout(r, 200));
  fs.rmSync(lockA);
  const [rA1, rA2] = await Promise.all([pA1, pA2]);
  assert.equal(rA1.status, 3, rA1.stderr);
  assert.equal(rA2.status, 3, rA2.stderr);
  assert.match(rA1.stderr, /файлы настроек менялись после прерванной переписи/);
  assert.match(rA2.stderr, /файлы настроек менялись после прерванной переписи/);
  assert.equal(fA.bytes(), editedA);
  assert.deepEqual(fs.readFileSync(path.join(fA.repo, CHOICES_FILE)), chBytesA);
  assert.equal(fs.existsSync(jA), false);

  // Case B: valid resume race under live lock -> one finishes (0, resumed: true), second sees already-new (3, «уже нового вида»)
  const fB = fixture(t);
  writeChoice(fB.repo, { 'design.tool': 'wonder' });
  const chBytesB = fs.readFileSync(path.join(fB.repo, CHOICES_FILE));
  const outB = JSON.stringify(rewriteOffer(monoCheckJson(fB.repo, [], { env: fB.env })).plan.after, null, 2) + '\n';
  const jB = path.join(fB.state, 'settings', `rewrite-${digest(path.resolve(fB.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(jB), { recursive: true });
  fs.writeFileSync(jB, JSON.stringify({ repo: fB.repo, main: digest(fB.bytes()), output: digest(outB), choices: digest(chBytesB) }));
  fs.writeFileSync(path.join(fB.repo, CONFIG_FILE), outB);
  const lockB = path.join(fB.repo, '.agents/mono-workflow.settings.lock');
  fs.writeFileSync(lockB, JSON.stringify({ pid: process.pid, lockId: 'live-test-holder-b', createdAt: new Date().toISOString() }));
  const pB1 = spawnRewrite(fB.repo, fB.env), pB2 = spawnRewrite(fB.repo, fB.env);
  await new Promise(r => setTimeout(r, 200));
  fs.rmSync(lockB);
  const [rB1, rB2] = await Promise.all([pB1, pB2]);
  const resultsB = [rB1, rB2].sort((a, b) => a.status - b.status);
  assert.equal(resultsB[0].status, 0, resultsB[0].stderr);
  assert.equal(JSON.parse(resultsB[0].stdout).resumed, true);
  assert.equal(resultsB[1].status, 3, resultsB[1].stderr);
  assert.match(resultsB[1].stderr, /файл уже нового вида: переписывать нечего/);
  assert.equal(fs.existsSync(path.join(fB.repo, CHOICES_FILE)), false);
  assert.equal(fs.existsSync(jB), false);
});

test('non-object choices, foreign choice fields, qa.seats, design parts, legacy filename, and failing configs during rewrite', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t);
  const choices = path.join(f.repo, CHOICES_FILE);
  for (const badChoices of [JSON.stringify([{ role: 'fixture' }]), 'null']) {
    fs.writeFileSync(choices, badChoices);
    const badChk = runMono(['check', '--repo', f.repo], { env: f.env });
    assert.equal(badChk.status, 0);
    assert.match(badChk.stdout, /Проверка настроек не удалась: .*is not a JSON object/);
    const badRw = monoRewrite(f.repo, [], { env: f.env });
    assert.equal(badRw.status, 1);
    assert.match(badRw.stderr, /is not a JSON object/);
    assert.equal(fs.existsSync(choices), true, 'broken choices file stays on disk');
  }
  fs.writeFileSync(choices, JSON.stringify({ issueOnlyLane: { ownerPrincipal: '00000000-0000-4000-8000-000000000002' } }));
  const foreign = monoCheckJson(f.repo, [], { env: f.env });
  assert.equal(rewriteOffer(foreign), undefined);
  assert.match(foreign.errors.join('\n'), /поля, которые пак сам не пишет \(issueOnlyLane\.ownerPrincipal\)/);

  fs.writeFileSync(choices, JSON.stringify({ design: { tool: 'wonder' } }));
  assert.match(monoCheckJson(f.repo, [], { env: f.env }).text, /удалить его: design\.tool = "wonder"/);

  // qa.seats in choices is never copied into main (refused when absent from main, preserved from main when already set there)
  fs.writeFileSync(choices, JSON.stringify({ qa: { seats: 3 }, design: { tool: 'wonder' } }));
  const seatsRefused = monoCheckJson(f.repo, [], { env: f.env });
  assert.equal(rewriteOffer(seatsRefused), undefined);
  assert.match(seatsRefused.errors.join('\n'), /итоговые настройки отличались бы от нынешних/);
  const fSeats = fixture(t, oldShape({ qa: { seats: 3 } }));
  fs.writeFileSync(path.join(fSeats.repo, CHOICES_FILE), JSON.stringify({ qa: { seats: 3 }, design: { tool: 'wonder' } }));
  monoRewriteJson(fSeats.repo, [], { env: fSeats.env });
  assert.deepEqual(fSeats.read().qa, { seats: 3 });
  assert.equal(fSeats.read().design.tool, 'wonder');

  // Rewrite folds choose-saved design.parts into main file without losing path/tool
  const web = { path: './web', tool: 'wonder', main: 'https://example.test/main', sandbox: 'https://example.test/sandbox' };
  const fp = fixture(t, oldShape({ design: { parts: { web: { path: web.path, tool: web.tool } } } }));
  const saved = monoChoose(fp.repo, { 'design.parts.web.main': web.main, 'design.parts.web.sandbox': web.sandbox }, { env: fp.env });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout.trim(), path.join(fp.repo, CHOICES_FILE));
  const shown = monoCheckJson(fp.repo, [], { env: fp.env });
  assert.equal(rewriteOffer(shown)?.waiting, false);
  assert.match(shown.text, /design\.parts\.web\.main/);
  monoRewriteJson(fp.repo, [], { env: fp.env });
  assert.equal(fs.existsSync(path.join(fp.repo, CHOICES_FILE)), false);
  assert.deepEqual(fp.read().design.parts, { web });
  assert.deepEqual(readSettings({ worktree: fp.repo }).effective.design.parts, { web });

  // Rewrite preserves existing validation failures
  const f2 = fixture(t, oldShape({ linearTeam: '<set team name>', issueOnlyLane: { enabled: '<set team name>', ownerPrincipal: '<set owner>' } }));
  assert.match(monoCheckJson(f2.repo, [], { env: f2.env }).text, /файл и сейчас не проходит проверку/);
  monoRewriteJson(f2.repo, [], { env: f2.env });
  assert.deepEqual(f2.read().issueOnlyLane, { enabled: '<set team name>', ownerPrincipal: '<set owner>' });

  // Missing --repo exits 2
  assert.equal(runMono(['rewrite'], { env: f.env }).status, 2);
});

test('U17: rewritten file takes later choices directly and passes project-config check', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t);
  monoRewriteJson(f.repo, [], { env: f.env });
  const written = writeChoice(f.repo, { 'design.tool': 'figma' });
  assert.equal(written, path.join(f.repo, CONFIG_FILE));
  const check = spawnSync(nativeEnv.bin, ['project-config', '--repo', f.repo, '--check'], { encoding: 'utf8', env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT } });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).effective.design.tool, 'figma');
  const legacy = JSON.parse(fs.readFileSync(new URL('./fixtures/design-gate/valid/comments-1.json', import.meta.url))).comments[1];
  const figma = { ...legacy, body: legacy.body.replace('paper=https://app.paper.design/file/demo', 'canvas=https://www.figma.com/design/FixtureKey0000000000000/Fixture-design?node-id=0-1').replace(' images=', ' tool=figma images=') };
  assert.equal(latestDesignApproval([figma]).fields.tool, 'figma');
  assert.equal(rewriteOffer(monoCheckJson(f.repo, [], { env: f.env })), undefined);
});

test('settings-check reference documents mono settings check, choose, greptile, rewrite and removes code 4 and settings-check.mjs', () => {
  const doc = fs.readFileSync(path.join(OWN, 'references/settings-check.md'), 'utf8');
  assert.match(doc, /`<pack-root>\/bin\/mono settings check --repo /);
  assert.match(doc, /bin\/mono settings choose --repo /);
  assert.match(doc, /bin\/mono settings greptile --repo /);
  assert.match(doc, /bin\/mono settings rewrite --repo /);
  assert.doesNotMatch(doc, /код `4`|`4` есть читатель|settings-check\.mjs/);
});

// --- Native `mono settings check`, `choose`, `greptile` ---

const liveRules = JSON.parse(fs.readFileSync(new URL('./fixtures/greptile-branch-rules-mono.json', import.meta.url)));

function makeFakeGh(tmp, state) {
  const binDir = path.join(tmp, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const stateFile = path.join(tmp, 'gh-state.json');
  const logFile = path.join(tmp, 'gh-calls.log');
  const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state));
  saveState();
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(ghPath, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'repo') {
  process.stdout.write(JSON.stringify({ nameWithOwner: state.repo, defaultBranchRef: { name: state.branch } }) + '\\n');
  process.exit(0);
}
const ref = encodeURIComponent(state.branch);
if (args[3] === \`repos/\${state.repo}/branches/\${ref}/protection\`) {
  const out = JSON.stringify(state.classic);
  process.stdout.write(out + '\\n');
  if (state.classic.status) {
    process.stderr.write(\`gh: \${state.classic.message} (HTTP \${state.classic.status})\\n\`);
    process.exit(1);
  }
  process.exit(0);
}
if (args[3] === \`repos/\${state.repo}/rules/branches/\${ref}\`) {
  if (state.unreadable) {
    process.stderr.write('gh: Forbidden (HTTP 403)\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify([state.rules]) + '\\n');
  process.exit(0);
}
process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n');
process.exit(1);
`, { mode: 0o755 });
  const calls = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];
  return { binDir, saveState, calls, pathEnv: `${binDir}:${process.env.PATH}` };
}

function greptileProduct(t, { withGreptileDir = true } = {}) {
  const f = fixture(t, { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'FP', languages: { linear: 'Russian', repo: 'English' } }, { greptileUnanswered: true });
  if (withGreptileDir) fs.mkdirSync(path.join(f.repo, '.greptile'), { recursive: true });
  const ghState = { repo: liveRules.repo, branch: liveRules.branch, classic: structuredClone(liveRules.classic), rules: structuredClone(liveRules.effectiveRules), unreadable: false };
  const gh = makeFakeGh(f.tmp, ghState);
  return { ...f, ghState, gh, env: { ...f.env, PATH: gh.pathEnv } };
}

test('mono settings check never stops a session and prints nothing for clean new-shape config', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t, { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } });
  const clean = runMono(['check', '--repo', f.repo], { env: f.env });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout, '');

  // Broken JSON: single line on stdout and exit 0
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), '{ broken');
  const broken = runMono(['check', '--repo', f.repo], { env: f.env });
  assert.equal(broken.status, 0);
  assert.match(broken.stdout, /^Проверка настроек не удалась: /);
});

test('MONO-1450 / MONO-1492: manual pins of older versions and all issueOnlyLane shapes pass check with no errors or offers', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  for (const lane of [
    { enabled: true, ownerPrincipal: owner },
    { enabled: false },
    { enabled: '<set team name>' },
    { ownerPrincipal: owner },
    { enabled: true, ownerPrincipal: '  ' },
    {},
  ]) {
    const f = fixture(t, {
      schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
      issueOnlyLane: lane,
      models: { roles: {
        'worker-default': { engine: 'codex', model: oldGpt, effort: 'high' },
        qa: { engine: 'claude', model: oldClaude, effort: 'high' },
        'stage-idea': { engine: 'antigravity', model: oldGemini, effort: 'high' },
      } },
    });
    assert.equal(isOldShape(f.read()), false, JSON.stringify(lane));
    const checked = monoCheckJson(f.repo, [], { env: f.env });
    assert.deepEqual(checked.offers, [], JSON.stringify(lane));
    assert.equal(checked.text, '', JSON.stringify(lane));
    assert.deepEqual(checked.errors, [], JSON.stringify(lane));
    const pc = spawnSync(nativeEnv.bin, ['project-config', '--repo', f.repo, '--check'], { encoding: 'utf8', env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT } });
    assert.equal(pc.status, 0, pc.stdout + pc.stderr);
    assert.doesNotMatch(pc.stdout + pc.stderr, /issueOnlyLane|Warning/);
  }
});

test('MONO-1228 / MONO-572: host detection under inherited CLAUDECODE and worker unavailable -> available transition', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  // 1. Without --host, MONO_WORKBENCH_CLIENT wins even with inherited CLAUDECODE=1
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX_|ANTIGRAVITY_|MONO_)/u.test(k)));
  const native = id => ({ provider: { id, endpoint: null, credentialEnv: null } });
  const scoutRepos = [['antigravity', { effort: 'none' }], ['claude', native('anthropic')]].map(([chat, scout]) =>
    [chat, fixture(t, { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', models: { roles: { scout } } })]);
  for (const [client, expectedChat] of [['antigravity', 'antigravity'], ['claude', 'claude']]) {
    for (const [chat, f] of scoutRepos) {
      const res = spawnSync(nativeEnv.bin, ['settings', 'check', '--repo', f.repo, '--roles', 'scout', '--json'], {
        encoding: 'utf8',
        env: { ...clean, ...f.env, MONO_PACK_ROOT: REPO_ROOT, CLAUDECODE: '1', MONO_WORKBENCH_CLIENT: client },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).errors.length === 0, chat === expectedChat, `${client} vs ${chat}: ${res.stdout}`);
    }
  }

  // 2. Worker unavailable under --available then available again
  const fw = fixture(t, { ...oldShape(), models: { roles: { 'worker-default': { model: 'claude-latest' }, 'worker-complex': { model: 'claude-latest' } } } });
  const unavail = monoCheckJson(fw.repo, ['--host', 'codex', '--available', 'codex'], { env: fw.env });
  assert.ok(unavail.errors.some(e => /worker-(?:default|claude): выбран Claude Code, но он не подключён.*models\.roles\.worker-default/.test(e)), unavail.errors.join('\n'));
  assert.ok(unavail.errors.some(e => /worker-complex: выбран Claude Code, но он не подключён/.test(e)), unavail.errors.join('\n'));
  const ready = monoCheckJson(fw.repo, ['--host', 'codex', '--available', 'claude,codex'], { env: fw.env });
  assert.deepEqual(ready.errors, []);
  assert.deepEqual(ready.delivery, { transport: 'claude-cli', ok: true });
});

test('Greptile check and apply with fake gh: slash branch, none, own, on-demand, required checks, unreadable rules, and MONO-1519 trigger matrix', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);

  // 1. Slash in default branch encodes ref properly in both endpoints
  const fSlash = greptileProduct(t);
  fSlash.ghState.branch = 'release/main';
  fSlash.gh.saveState();
  const shownSlash = monoCheckJson(fSlash.repo, [], { env: fSlash.env });
  assert.equal(greptileOffer(shownSlash)?.onDemandAvailable, true);
  assert.ok(fSlash.gh.calls().some(args => args[3] === 'repos/darkdepot/mono/branches/release%2Fmain/protection'));
  assert.ok(fSlash.gh.calls().some(args => args[3] === 'repos/darkdepot/mono/rules/branches/release%2Fmain'));
  assert.match(shownSlash.text, /settings greptile --repo .* --mode on-demand/);

  // 2. Partial pack (missing on-demand in greptileModes) hides offer and refuses apply without touching file
  const fPart = greptileProduct(t);
  const partialPack = path.join(fPart.tmp, 'partial-pack');
  fs.mkdirSync(path.join(partialPack, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(partialPack, 'VERSION'), '0.63.0\n');
  fs.writeFileSync(path.join(partialPack, 'scripts/settings-defaults.json'), JSON.stringify({ ...defaults, greptileModes: ['none', 'own'] }));
  const partBefore = fPart.bytes();
  assert.equal(greptileOffer(monoCheckJson(fPart.repo, [], { env: fPart.env, packRoot: partialPack })), undefined);
  assert.equal(runMono(['greptile', '--repo', fPart.repo, '--mode', 'none'], { env: fPart.env, packRoot: partialPack }).status, 1);
  assert.equal(fPart.bytes(), partBefore);

  // 3. none persists in main file despite existing choices file and stays silent after pack VERSION bump
  const fNone = greptileProduct(t, { withGreptileDir: false });
  fs.writeFileSync(path.join(fNone.repo, 'greptile.json'), '{}\n');
  const choices = path.join(fNone.repo, CHOICES_FILE), choicesBytes = '{ "design": { "tool": "none" } }\n';
  fs.writeFileSync(choices, choicesBytes);
  assert.ok(greptileOffer(monoCheckJson(fNone.repo, [], { env: fNone.env })));
  const rNone = runMono(['greptile', '--repo', fNone.repo, '--mode', 'none'], { env: fNone.env });
  assert.equal(rNone.status, 0, rNone.stderr);
  assert.deepEqual(fNone.read().orchestration.ship.greptile, { mode: 'none' });
  assert.equal(fs.readFileSync(choices, 'utf8'), choicesBytes);
  assert.equal(fs.existsSync(path.join(fNone.repo, '.greptile')), false);
  const bumpedPack = path.join(fNone.tmp, 'bumped-pack');
  fs.mkdirSync(path.join(bumpedPack, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(bumpedPack, 'VERSION'), '0.99.1\n');
  fs.writeFileSync(path.join(bumpedPack, 'scripts/settings-defaults.json'), JSON.stringify(defaults));
  assert.equal(greptileOffer(monoCheckJson(fNone.repo, [], { env: fNone.env, packRoot: bumpedPack })), undefined);

  // 4. own works when branch rules are unreadable and creates no .greptile/ directory
  const fOwn = greptileProduct(t, { withGreptileDir: false });
  fs.writeFileSync(path.join(fOwn.repo, 'greptile.json'), '{}\n');
  fOwn.ghState.unreadable = true;
  fOwn.gh.saveState();
  const shownOwn = monoCheckJson(fOwn.repo, [], { env: fOwn.env });
  assert.match(shownOwn.text, /открыт внешним пользователям.*настоятельно/i);
  assert.match(shownOwn.text, /внутренн.*меньше/i);
  assert.match(shownOwn.text, /Security Review/);
  assert.match(shownOwn.text, /не удалось прочитать правила основной ветки GitHub \(HTTP 403\)/);
  assert.doesNotMatch(shownOwn.text, /--mode on-demand/);
  const rOwn = runMono(['greptile', '--repo', fOwn.repo, '--mode', 'own', '--audience', 'external', '--security-review', 'declined'], { env: fOwn.env });
  assert.equal(rOwn.status, 0, rOwn.stderr);
  assert.deepEqual(fOwn.read().orchestration.ship.greptile, { mode: 'own', audience: 'external', securityReview: 'declined' });
  assert.equal(fs.existsSync(path.join(fOwn.repo, '.greptile')), false);

  // 5. on-demand writes autoReview: [], preserves other keys, and reads both protection & rulesets endpoints
  const fDemand = greptileProduct(t);
  const gFile = path.join(fDemand.repo, '.greptile', 'config.json');
  const greptileBefore = { autoReview: { opened: true }, rules: [{ path: 'scripts/', message: 'Keep' }], enabled: true };
  fs.writeFileSync(gFile, JSON.stringify(greptileBefore));
  assert.equal(greptileOffer(monoCheckJson(fDemand.repo, [], { env: fDemand.env }))?.onDemandAvailable, true);
  const rDemand = runMono(['greptile', '--repo', fDemand.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fDemand.env });
  assert.equal(rDemand.status, 0, rDemand.stderr);
  assert.deepEqual(fDemand.read().orchestration.ship.greptile, { mode: 'on-demand', audience: 'internal', securityReview: 'on' });
  assert.deepEqual(JSON.parse(fs.readFileSync(gFile, 'utf8')), { ...greptileBefore, autoReview: [] });
  assert.equal(fDemand.gh.calls().filter(args => args[3]?.endsWith('/protection')).length, 2);
  assert.equal(fDemand.gh.calls().filter(args => args[3]?.includes('/rules/branches/')).length, 2);

  // 6. on-demand rejects required classic checks, required ruleset checks, and unreadable rules with code 3 and creates no .greptile/config.json
  const fRej = greptileProduct(t, { withGreptileDir: false });
  const beforeBytes = fRej.bytes(), rejGFile = path.join(fRej.repo, '.greptile', 'config.json');
  const applyDemand = () => runMono(['greptile', '--repo', fRej.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fRej.env });
  for (const mutate of [
    () => { fRej.ghState.classic = { url: 'https://api.github.com/repos/darkdepot/mono/branches/main/protection', required_status_checks: { contexts: [], checks: [{ context: 'Greptile Review', app_id: 41 }] } }; },
    () => { fRej.ghState.classic = structuredClone(liveRules.classic); fRej.ghState.rules.at(-1).parameters.required_status_checks.push({ context: 'Greptile Review', integration_id: 41 }); },
    () => { fRej.ghState.unreadable = true; },
  ]) {
    mutate(); fRej.gh.saveState();
    assert.equal(applyDemand().status, 3);
    assert.equal(fRej.bytes(), beforeBytes);
    assert.equal(fs.existsSync(rejGFile), false);
  }

  // 7. MONO-1519 trigger matrix: clean (online & offline) -> no offer; explicit none/own/on-demand work; required rule without local files triggers offer
  const fClean = greptileProduct(t, { withGreptileDir: false });
  for (const unreadable of [false, true]) {
    fClean.ghState.unreadable = unreadable; fClean.gh.saveState();
    const res = monoCheckJson(fClean.repo, [], { env: fClean.env });
    assert.equal(greptileOffer(res), undefined);
    assert.equal(res.text, '');
  }
  fClean.ghState.unreadable = false; fClean.gh.saveState();
  assert.equal(runMono(['greptile', '--repo', fClean.repo, '--mode', 'none'], { env: fClean.env }).status, 0);
  const fCleanOwn = greptileProduct(t, { withGreptileDir: false });
  assert.equal(runMono(['greptile', '--repo', fCleanOwn.repo, '--mode', 'own', '--audience', 'external', '--security-review', 'declined'], { env: fCleanOwn.env }).status, 0);
  const fCleanDemand = greptileProduct(t, { withGreptileDir: false });
  assert.equal(runMono(['greptile', '--repo', fCleanDemand.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fCleanDemand.env }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fCleanDemand.repo, '.greptile/config.json'), 'utf8')), { autoReview: [] });
  const fRuleOnly = greptileProduct(t, { withGreptileDir: false });
  fRuleOnly.ghState.rules.at(-1).parameters.required_status_checks.push({ context: 'Greptile Review', integration_id: 41 });
  fRuleOnly.gh.saveState();
  const ruleOffer = greptileOffer(monoCheckJson(fRuleOnly.repo, [], { env: fRuleOnly.env }));
  assert.ok(ruleOffer);
  assert.equal(ruleOffer.onDemandAvailable, false);
});

test('Greptile on-demand refuses with code 3 if main or .greptile/config.json changes during branch check', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  for (const target of ['main', 'greptile']) {
    const f = greptileProduct(t);
    const gFile = path.join(f.repo, '.greptile', 'config.json');
    const origG = '{\n  "autoReview": { "opened": true },\n  "keepMe": 42\n}\n';
    fs.writeFileSync(gFile, origG);
    const mutGhDir = path.join(f.tmp, `mut-gh-${target}`);
    fs.mkdirSync(mutGhDir, { recursive: true });
    const realGh = path.join(f.gh.binDir, 'gh');
    const mutTarget = target === 'main' ? path.join(f.repo, CONFIG_FILE) : gFile;
    fs.writeFileSync(path.join(mutGhDir, 'gh'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const r = spawnSync(${JSON.stringify(realGh)}, process.argv.slice(2), { encoding: 'utf8' });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (process.argv.slice(2)[3]?.includes('/rules/branches/')) {
  const cur = JSON.parse(fs.readFileSync(${JSON.stringify(mutTarget)}, 'utf8'));
  fs.writeFileSync(${JSON.stringify(mutTarget)}, JSON.stringify({ ...cur, editedConcurrently: true }, null, 2) + '\\n');
}
process.exit(r.status ?? 1);
`, { mode: 0o755 });
    const raceRes = runMono(['greptile', '--repo', f.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], {
      env: { ...f.env, PATH: `${mutGhDir}:${process.env.PATH}` },
    });
    assert.equal(raceRes.status, 3, raceRes.stderr);
    assert.match(raceRes.stderr, /изменился во время записи/);
    if (target === 'main') {
      assert.equal(f.read().editedConcurrently, true);
      assert.equal(fs.readFileSync(gFile, 'utf8'), origG);
    } else {
      assert.equal(JSON.parse(fs.readFileSync(gFile, 'utf8')).editedConcurrently, true);
      assert.equal(f.read().orchestration?.ship?.greptile, undefined);
    }
  }
});

test('MONO-581 / MONO-584 / MONO-645 / MONO-1484: choose and check handle model errors, warnings, stage roles without waiting, and legacy transport', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);

  // Scoped startup check reports family mismatch on requested role
  const f1 = fixture(t, { models: { roles: { 'worker-default': { effort: 'invalid' } } } });
  fs.writeFileSync(path.join(f1.repo, CHOICES_FILE), JSON.stringify({ models: { roles: { qa: { engine: 'claude', model: oldGpt, effort: 'high' } } } }));
  const chk1 = monoCheckJson(f1.repo, ['--host', 'codex', '--roles', 'qa'], { env: f1.env });
  assert.equal(chk1.errors.length, 1);
  assert.match(chk1.errors[0], /qa .*модель другой семьи/);

  // Stage role saves immediately without waiting for old readers (no code 4)
  const fStage = fixture(t, {});
  const rStage = monoChoose(fStage.repo, { 'models.roles.stage-research.model': 'sonnet' }, { env: fStage.env });
  assert.equal(rStage.status, 0, rStage.stderr);
  assert.deepEqual(fStage.read().models.roles['stage-research'], { model: 'sonnet' });

  // Same-family review pair & second-voice warnings, including Claude inside Antigravity
  const f2 = fixture(t, { models: { roles: { 'worker-default': { effort: 'invalid' } } } });
  const r2 = monoChoose(f2.repo, {
    'models.roles.code-review-checker.engine': 'claude',
    'models.roles.code-review-checker.model': 'sonnet',
    'models.roles.second-voice.model': 'claude-latest',
  }, { env: f2.env });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /code-review.*одна семья/u);
  assert.match(r2.stderr, /second-voice.*противовес той же семьи/u);
  const c2 = monoCheckJson(f2.repo, ['--host', 'claude-code', '--roles', 'code-review,code-review-checker,second-voice'], { env: f2.env });
  assert.deepEqual(c2.errors, []);
  assert.match(c2.warnings.join('\n'), /code-review.*одна семья/u);
  assert.deepEqual(monoCheckJson(f2.repo, ['--host', 'antigravity'], { env: f2.env }).errors, monoCheckJson(f2.repo, ['--host', 'claude-code'], { env: f2.env }).errors);

  const swapped = monoChoose(f2.repo, { 'models.roles.code-review.model': 'gpt-latest' }, { env: f2.env });
  assert.equal(swapped.status, 0, swapped.stderr);
  assert.doesNotMatch(swapped.stderr, /code-review.*одна семья/u);

  const inside = monoChoose(f2.repo, { 'models.roles.code-review.engine': 'antigravity', 'models.roles.code-review.model': 'claude-fixture-review' }, { env: f2.env });
  assert.equal(inside.status, 0, inside.stderr);
  assert.match(inside.stderr, /code-review.*одна семья/u);

  // Scoped check still reports unknown role and malformed models section
  const fUnk = fixture(t, { models: { roles: { qaa: { model: 'gpt-latest' } } } });
  assert.deepEqual(monoCheckJson(fUnk.repo, ['--roles', 'qa'], { env: fUnk.env }).errors, ['models: unknown role qaa']);
  const fBad = fixture(t, { models: { roles: {}, pairingAccepted: {} } });
  assert.ok(monoCheckJson(fBad.repo, ['--roles', 'qa'], { env: fBad.env }).errors.includes('models: pairingAccepted must be an array'));

  // Legacy orchestration.transport combinations: GPT alias, QA save + startup, worker effort/transport edits, rewrite with conflicting transport
  const gptQa = { engine: 'codex', model: model('qa', 'gpt'), effort: 'high' };
  for (const legacyTransport of ['claude-cli', 'agy-cli']) {
    const fAlias = fixture(t, { orchestration: { transport: legacyTransport }, models: { roles: { 'worker-default': { model: oldGpt } } } });
    const rAlias = monoChoose(fAlias.repo, { 'models.roles.worker-default.model': 'gpt-latest' }, { env: fAlias.env });
    assert.equal(rAlias.status, 0, rAlias.stderr);
    assert.doesNotMatch(rAlias.stderr, /orchestration\.transport/);
    assert.equal(fAlias.read().models.roles['worker-default'].model, 'gpt-latest');

    for (const role of ['worker-default', 'worker-complex']) {
      for (const explicit of [true, false]) {
        const ft = fixture(t, { orchestration: { transport: legacyTransport }, models: { roles: { [role]: explicit ? { model: 'gpt-latest' } : { effort: 'medium' } } } });
        const rQa = monoChoose(ft.repo, { 'models.roles.qa': gptQa }, { env: ft.env });
        assert.equal(rQa.status, 0, rQa.stderr);
        assert.doesNotMatch(rQa.stderr, /выбранная семья противоречит orchestration\.transport/);
        assert.deepEqual(monoCheckJson(ft.repo, [], { env: ft.env }).errors, []);
        assert.deepEqual(monoCheckJson(ft.repo, ['--roles', role], { env: ft.env }).errors, []);
      }
    }
  }
  const fEdit = fixture(t, { orchestration: { transport: 'claude-cli' }, models: { roles: { 'worker-default': { model: 'gpt-latest' }, 'worker-complex': { model: 'claude-latest' } } } });
  for (const vals of [
    { 'models.roles.worker-default.effort': 'medium' },
    { 'orchestration.transport': 'codex-cli' },
    { 'orchestration.transport': 'codex-cli', 'models.roles.worker-complex.model': 'gpt-latest' },
  ]) {
    const r = monoChoose(fEdit.repo, vals, { env: fEdit.env });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(fEdit.read().orchestration.transport, 'codex-cli');
  assert.equal(fEdit.read().models.roles['worker-complex'].model, 'gpt-latest');

  // Both worker transport orders & legacy worker-claude does not change delivery.transport
  const cli = { gpt: 'codex-cli', claude: 'claude-cli' };
  for (const [f0, f1] of [['gpt', 'claude'], ['claude', 'gpt']]) {
    const fo = fixture(t, { orchestration: { transport: null } });
    assert.equal(monoChoose(fo.repo, { 'models.roles.worker-default.model': `${f0}-latest`, 'models.roles.worker-complex.model': `${f1}-latest` }, { env: fo.env }).status, 0);
    const chk = monoCheckJson(fo.repo, ['--roles', 'qa'], { env: fo.env });
    assert.equal(chk.delivery.transport, cli[f0]);
    assert.equal(chk.complexDelivery.transport, cli[f1]);
  }
  const fLegacyW = fixture(t, { orchestration: { transport: 'codex-cli' }, models: { roles: { 'worker-claude': { model: 'sonnet' } } } });
  assert.equal(monoCheckJson(fLegacyW.repo, ['--roles', 'qa'], { env: fLegacyW.env }).delivery.transport, 'codex-cli');

  // Complex worker implicit Codex fallback table (Claude & Antigravity)
  const claudeWarn = 'сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Claude';
  for (const [orchestration, complex, expectWarn] of [
    [{}, undefined, true],
    [{}, { model: 'gpt-latest' }, false],
    [{}, { model: 'claude-latest' }, false],
    [{ transport: 'claude-cli' }, undefined, true],
  ]) {
    const fc = fixture(t, { orchestration, models: { roles: { 'worker-default': { model: 'claude-latest' }, ...(complex ? { 'worker-complex': complex } : {}) } } });
    const chk = monoCheckJson(fc.repo, ['--roles', 'qa'], { env: fc.env });
    assert.equal(chk.warnings.filter(l => l === claudeWarn).length, expectWarn ? 1 : 0);
  }
  const fAgy = fixture(t, { models: { roles: { 'worker-default': { model: 'gemini-latest' } } } });
  assert.ok(monoCheckJson(fAgy.repo, ['--roles', 'qa'], { env: fAgy.env }).warnings.includes('сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Antigravity'));

  // Rewrite with conflicting legacy transport, QA model migration, Claude route errors, local terminal recipe, linearEstimates & projectLabels (scheme + false + bad)
  const fConf = fixture(t, { ...oldShape(), orchestration: { transport: 'codex-cli' }, models: { roles: { 'worker-default': { engine: 'claude', model: 'opus' } } } });
  fs.writeFileSync(path.join(fConf.repo, CHOICES_FILE), '{"design":{"tool":"figma"}}\n');
  const repConf = monoRewriteJson(fConf.repo, [], { env: fConf.env });
  assert.equal(repConf.removedChoices, true);
  assert.doesNotMatch(repConf.warnings.join('\n'), /orchestration\.transport/);

  const fErr = fixture(t, oldShape({ models: { roles: { qa: { model: 'claude-latest', effort: 'invalid' }, 'stage-research': { model: 'claude-latest', effort: 'invalid' }, scout: { model: 'claude-latest', effort: 'invalid' } } } }));
  const errBefore = monoCheckJson(fErr.repo, ['--roles', 'qa,stage-research,scout'], { env: fErr.env }).errors;
  assert.equal(errBefore.length, 3);
  monoRewriteJson(fErr.repo, [], { env: fErr.env });
  assert.deepEqual(monoCheckJson(fErr.repo, ['--roles', 'qa,stage-research,scout'], { env: fErr.env }).errors, errBefore);

  const fRec = fixture(t, { ...oldShape(), projectName: 'Mono' });
  fs.writeFileSync(path.join(fRec.repo, CHOICES_FILE), JSON.stringify({ qa: { mode: 'terminal', install: [], start: 'exit 99', ready: { command: 'pwd', identity: 'fixture checkout' }, data: { source: 'synthetic', description: 'fixture' }, forbiddenActions: ['No external writes'] } }));
  const rRec = monoChoose(fRec.repo, { 'models.roles.qa': gptQa, 'models.roles.worker-default.model': 'gpt-latest', 'models.roles.code-review.model': 'gpt-latest' }, { env: fRec.env });
  assert.equal(rRec.status, 0, rRec.stderr);
  assert.equal(rRec.stdout.trim(), path.join(fRec.repo, CHOICES_FILE));
  assert.deepEqual(monoCheckJson(fRec.repo, ['--roles', 'qa,worker-default,code-review'], { env: fRec.env }).errors, []);
  monoRewriteJson(fRec.repo, [], { env: fRec.env });
  assert.equal(fRec.read().qa.mode, 'terminal');
  assert.deepEqual(fRec.read().models.roles.qa, gptQa);

  // linearEstimates & projectLabels validation in check + choose + rewrite (scheme and false)
  const fBadEst = fixture(t, { linearEstimates: { scale: 'points' } });
  assert.ok(monoCheckJson(fBadEst.repo, [], { env: fBadEst.env }).errors.some(e => /linearEstimates\.scale/.test(e)));
  const scheme = { group: { name: 'Area' }, labels: [{ name: 'Infra', description: 'Сборка и выпуск' }] };
  const fBadLbl = fixture(t, { projectLabels: { ...scheme, labels: [] } });
  assert.ok(monoCheckJson(fBadLbl.repo, [], { env: fBadLbl.env }).errors.some(e => /projectLabels\.labels/.test(e)));
  for (const projectLabels of [scheme, false]) {
    const fOld = fixture(t, oldShape());
    const beforeMain = fOld.bytes();
    assert.equal(monoChoose(fOld.repo, { 'linearEstimates.scale': 'custom' }, { env: fOld.env }).status, 3);
    assert.equal(fOld.bytes(), beforeMain);
    assert.equal(monoChoose(fOld.repo, { 'linearEstimates.scale': 'fibonacci', projectLabels }, { env: fOld.env }).status, 0);
    assert.deepEqual(monoCheckJson(fOld.repo, [], { env: fOld.env }).errors, []);
    monoRewriteJson(fOld.repo, [], { env: fOld.env });
    assert.deepEqual(fOld.read().linearEstimates, { scale: 'fibonacci' });
    assert.deepEqual(fOld.read().projectLabels, projectLabels);
    assert.equal(fs.existsSync(path.join(fOld.repo, CHOICES_FILE)), false);
  }
});

test('MONO-1549 review r1/r2: lossless refusal (1e999, 1e-999, >2^53 int with/without exp, lone surrogates), corrupted deprecatedFields, and runnable missing-config hint via CLI', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  for (const [raw, cmdArgs] of [
    ['{"design":1e999}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"custom":1e-999}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"a":1e999}\n', ['choose', '--set', 'a=1', '--if-unset']],
    ['{"big":9007199254740993}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"big":1234567890123456789012e0}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"note":"\\ud800"}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"\\ud800":"badkey"}\n', ['choose', '--set', 'design.tool=figma']],
    ['{"orchestration":1e999}\n', ['greptile', '--mode', 'none']],
  ]) {
    const f = fixture(t, {}, { greptileUnanswered: true });
    fs.writeFileSync(path.join(f.repo, CONFIG_FILE), raw);
    const res = runMono([cmdArgs[0], '--repo', f.repo, ...cmdArgs.slice(1)], { env: f.env });
    assert.equal(res.status, 1, `${raw}: ${res.stderr}`);
    assert.match(res.stderr, /mono\.config\.json/);
    assert.equal(f.bytes(), raw, `file must stay untouched for ${raw}`);
  }
  // Ordinary numbers (1.0, 1e3, 0e5, 0.1, 1.5e-7) are accepted without refusal
  const fNorm = fixture(t, {});
  fs.writeFileSync(path.join(fNorm.repo, CONFIG_FILE), '{"schemaVersion":1,"a":1.0,"b":1e3,"c":0e5,"d":0.1,"e":1.5e-7}\n');
  assert.equal(monoChoose(fNorm.repo, { 'design.tool': 'figma' }, { env: fNorm.env }).status, 0);
  // --set with 1e999, 1e-999, >2^53 int, or lone surrogate also fails with code 1
  const fSet = fixture(t, { schemaVersion: 1, projectName: 'F', linearTeam: 'F' });
  const beforeSet = fSet.bytes();
  for (const badSet of ['a=1e999', 'a=1e-999', 'a=9007199254740993', 'a=1234567890123456789012e0', 'a="\\ud800"']) {
    const r = runMono(['choose', '--repo', fSet.repo, '--set', badSet], { env: fSet.env });
    assert.equal(r.status, 1, badSet);
    assert.equal(fSet.bytes(), beforeSet);
  }
  // Corrupted deprecatedFields.warn in pack defaults refuses with code 1 and never writes into old main file
  const fOld = fixture(t, oldShape());
  const oldBytes = fOld.bytes();
  for (const badWarn of [{}, null, 12, ['deployApproval', null]]) {
    const badPack = path.join(fOld.tmp, `bad-pack-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(path.join(badPack, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(badPack, 'scripts/settings-defaults.json'), JSON.stringify({ ...defaults, deprecatedFields: { ...defaults.deprecatedFields, warn: badWarn } }));
    const r = monoChoose(fOld.repo, { 'design.tool': 'figma' }, { env: fOld.env, packRoot: badPack });
    assert.equal(r.status, 1, JSON.stringify(badWarn));
    assert.equal(fOld.bytes(), oldBytes);
  }
  // Missing config hint uses full <pack-root>/bin/mono path with quoted spaced repo and actually runs from the product folder
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-missing-hint-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const spaced = path.join(tmp, 'my product');
  fs.mkdirSync(spaced, { recursive: true });
  const miss = monoChoose(spaced, { 'design.tool': 'figma' });
  assert.equal(miss.status, 1);
  const match = /create it with (.+)$/m.exec(miss.stderr);
  assert.ok(match, `expected runnable hint in stderr: ${miss.stderr}`);
  assert.match(match[1], /bin\/mono project-config --repo '.*my product' --write$/);
  const execHint = spawnSync('/bin/sh', ['-c', match[1]], {
    cwd: spaced,
    encoding: 'utf8',
    env: { ...process.env, MONO_BIN: nativeEnv.bin, MONO_PACK_ROOT: REPO_ROOT },
  });
  assert.equal(execHint.status, 0, `hint failed from product dir: ${execHint.stdout}\n${execHint.stderr}`);
  assert.equal(fs.existsSync(path.join(spaced, CONFIG_FILE)), true);
});

test('MONO-1549 review r2: greptile on-demand with large choices file never overwrites concurrent main-file edit after .greptile write', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = greptileProduct(t);
  const mainFile = path.join(f.repo, CONFIG_FILE);
  const gFile = path.join(f.repo, '.greptile', 'config.json');
  const origG = '{"keep":1,"autoReview":{"opened":true}}\n';
  fs.writeFileSync(gFile, origG);
  const baseA = { ...f.read(), projectName: 'A' };
  fs.writeFileSync(mainFile, JSON.stringify(baseA, null, 2) + '\n');
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ bigPad: 'x'.repeat(4 * 1024 * 1024) }) + '\n');
  const tmpB = path.join(f.repo, '.agents', 'mono.config.json.b.tmp');
  fs.writeFileSync(tmpB, JSON.stringify({ ...baseA, projectName: 'B' }, null, 2) + '\n');

  const child = spawn(nativeEnv.bin, ['settings', 'greptile', '--repo', f.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], {
    env: { ...process.env, ...f.env, MONO_PACK_ROOT: REPO_ROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let done = false;
  const exitP = new Promise(resolve => child.on('close', code => { done = true; resolve(code); }));
  while (!done) {
    try {
      if (fs.readFileSync(gFile, 'utf8') !== origG) {
        fs.renameSync(tmpB, mainFile);
        break;
      }
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 1));
  }
  if (fs.existsSync(tmpB)) fs.renameSync(tmpB, mainFile);
  const code = await exitP;
  assert.equal(f.read().projectName, 'B', `concurrent edit B must never be reverted to A (exit=${code})`);
  if (code === 3) assert.equal(fs.readFileSync(gFile, 'utf8'), origG, 'rolled back .greptile/config.json on code 3');
});

test('MONO-1266: mono settings check warns once when both config files exist', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-dual-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = { schemaVersion: 1, projectName: 'Dual Fixture', linearTeam: 'Dual', languages: { linear: 'Russian', repo: 'English' }, orchestration: { ship: { greptile: { mode: 'none' } } } };
  fs.mkdirSync(path.join(dir, '.agents'));
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify(base, null, 2));
  const oldFile = path.join(dir, '.agents/mono-workflow.config.json');
  fs.writeFileSync(oldFile, JSON.stringify({ ...base, projectName: 'Ignored Old' }, null, 2));

  const checked = monoCheckJson(dir, ['--roles', 'scout']);
  assert.deepEqual(checked.errors, []);
  const matching = checked.warnings.filter(line => line.includes('.agents/mono.config.json') && line.includes('.agents/mono-workflow.config.json'));
  assert.equal(matching.length, 1, checked.warnings.join('\n'));
  assert.match(matching[0], /не читается/);

  const cli = runMono(['check', '--repo', dir, '--roles', 'scout']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Проверка настроек:.*\.agents\/mono\.config\.json.*\.agents\/mono-workflow\.config\.json.*не читается/);

  fs.rmSync(oldFile);
  const single = monoCheckJson(dir, ['--roles', 'scout']);
  assert.equal(single.warnings.some(line => /оба файла настроек/.test(line)), false);
});

test('MONO-1521: mono settings check allows single-agent defaults, emits oneAgentNotice, keeps 2+ agent warnings, and refuses explicit missing agents', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const minimal = (roles = {}) => ({
    schemaVersion: 1, projectName: 'One Agent Fixture', linearTeam: 'OneAgent',
    languages: { linear: 'Russian', repo: 'English' },
    orchestration: { ship: { greptile: { mode: 'none' } } },
    ...(Object.keys(roles).length ? { models: { roles } } : {}),
  });

  for (const [available, sessionHost] of [['claude', 'claude-code'], ['codex', 'codex'], ['antigravity', 'antigravity']]) {
    const f = fixture(t, minimal());
    const checked = monoCheckJson(f.repo, ['--host', sessionHost, '--available', available], { env: f.env });
    assert.deepEqual(checked.errors, [], `${available}: unexpected errors`);
    assert.equal(checked.warnings.some(line => /одна семья|противовес той же семьи|сложная попытка пойдёт через Codex/.test(line)), false, `${available}: ${checked.warnings.join('\n')}`);
    assert.match(checked.oneAgentNotice, /Работаем с одним агентом/);

    const textRun = runMono(['check', '--repo', f.repo, '--host', sessionHost, '--available', available], { env: f.env });
    assert.equal(textRun.status, 0);
    assert.equal(textRun.stdout.trim(), checked.oneAgentNotice);
  }

  const sameFamily = fixture(t, minimal({
    'code-review': { engine: 'codex', model: 'gpt-latest', effort: 'high' },
    'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high' },
  }));
  const twoAgents = monoCheckJson(sameFamily.repo, ['--host', 'claude-code', '--available', 'claude,codex'], { env: sameFamily.env });
  assert.deepEqual(twoAgents.errors, []);
  assert.equal(twoAgents.oneAgentNotice, undefined);
  assert.ok(twoAgents.warnings.some(line => /code-review .* и code-review-checker .*: одна семья/.test(line)));

  const explicitMissing = fixture(t, minimal({ 'worker-default': { engine: 'codex', effort: 'high' } }));
  const failed = monoCheckJson(explicitMissing.repo, ['--host', 'claude-code', '--available', 'claude'], { env: explicitMissing.env });
  assert.ok(failed.errors.some(line => /worker-default: выбран Codex, но он не подключён.*models\.roles\.worker-default/.test(line)));
});

test('MONO-1549: concurrent race between native mono settings choose and JS writeChoice keeps every edit under shared settings lock', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t, { schemaVersion: 1, projectName: 'Race Fixture', linearTeam: 'Race', languages: { linear: 'Russian', repo: 'English' } });
  const spawnNative = (field, val) => new Promise((resolve, reject) => {
    const child = spawn(nativeEnv.bin, ['settings', 'choose', '--repo', f.repo, '--set', `${field}=${JSON.stringify(val)}`], {
      env: { ...process.env, ...f.env, MONO_PACK_ROOT: REPO_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`native ${field} exited ${code}: ${err}`)));
  });
  const spawnJs = (field, val) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `import { writeChoice } from ${JSON.stringify(path.join(OWN, 'scripts/settings.mjs'))}; writeChoice(${JSON.stringify(f.repo)}, { [${JSON.stringify(field)}]: ${JSON.stringify(val)} });`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`js ${field} exited ${code}: ${err}`)));
  });

  await Promise.all([
    spawnNative('design.tool', 'figma'),
    spawnJs('qa.beforeMerge', false),
    spawnNative('linearEstimates.scale', 'fibonacci'),
    spawnJs('orchestration.ship.botChecks', ['Greptile Review']),
    spawnNative('models.roles.qa.effort', 'medium'),
  ]);
  const saved = f.read();
  assert.equal(saved.design.tool, 'figma');
  assert.equal(saved.qa.beforeMerge, false);
  assert.equal(saved.linearEstimates.scale, 'fibonacci');
  assert.deepEqual(saved.orchestration.ship.botChecks, ['Greptile Review']);
  assert.equal(saved.models.roles.qa.effort, 'medium');
});
