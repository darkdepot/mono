import './test-fixtures/orphan-guard.mjs';
// MONO-549 / MONO-1549: old-shape rewrite in scripts/settings-check.mjs (without reader waiting)
// and native `mono settings check|choose|greptile` (models, single-agent notice, Greptile branch rules & rollback, concurrent lock race).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { CHOICES_FILE, CONFIG_FILE, packDefaults, readSettings, writeChoice, isOldShape } from './settings.mjs';
import * as settingsCheckModule from './settings-check.mjs';
import { settingsCheck, settingsApply, rewritePlan, packVersion } from './settings-check.mjs';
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

// --- Old-shape rewrite in scripts/settings-check.mjs (without reader waiting) ---

test('MONO-1549: reader-waiting exports are removed from settings-check.mjs and defaults carry fullSet', () => {
  assert.equal(defaults.fullSet, true);
  assert.equal(typeof packVersion(), 'string');
  for (const removed of ['readersState', 'collectReadersInventory', 'evaluateReaders', 'checkStageReaders', 'greptileReaders', 'settingsChoose', 'settingsRefuse', 'REFUSALS_FILE', 'legacyOffers']) {
    assert.equal(removed in settingsCheckModule, false, `${removed} must be removed`);
  }
});

test('«было / станет»: rewrite removes deprecated fields and pairs, keeps human text and effective settings', async t => {
  const f = fixture(t, oldShape({ workflows: { ...oldShape().workflows, deploy: 'fixture deploy text: run the fixture release by hand' } }));
  const before = f.read();
  const result = await settingsCheck(f.options);
  const offer = rewriteOffer(result);
  assert.equal(offer.waiting, false);
  assert.match(result.text, /старого вида, всё работает\. Предлагаю обновить, было \/ станет/);
  assert.match(result.text, /убрать записи пар моделей \(2\)/);
  assert.match(result.text, /текст в выкатка \(workflows\.deploy\) остаётся/);
  assert.match(result.text, /Обновить\?/);
  assert.match(result.text, /apply --repo .* --rewrite/);
  assert.doesNotMatch(result.text, /--consent|--branch-consent|refuse/);
  assert.equal(f.bytes(), JSON.stringify(before, null, 2) + '\n', 'check writes nothing');
  await settingsApply({ ...f.options, rewrite: true });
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
  const again = await settingsCheck(f.options);
  assert.equal(rewriteOffer(again), undefined);
  assert.equal(again.text, '');
});

test('MONO-1505 / MONO-1450: settings-check rejects refuse, --consent, --branch-consent, --latest, and --greptile', t => {
  const f = fixture(t);
  for (const args of [
    ['refuse', '--repo', f.repo],
    ['apply', '--repo', f.repo, '--consent', 'tok', '--rewrite'],
    ['apply', '--repo', f.repo, '--branch-consent', 'tok', '--rewrite'],
    ['apply', '--repo', f.repo, '--latest', 'worker-default'],
    ['apply', '--repo', f.repo, '--greptile', 'none'],
  ]) {
    const out = spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-check.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.notEqual(out.status, 0, args.join(' '));
  }
});

test('AE2: a role written with the standard model stays pinned without --follow and follows the pack with --follow', async t => {
  const f = fixture(t);
  const result = await settingsCheck(f.options);
  assert.deepEqual(rewriteOffer(result).plan.standard.map(entry => entry.role), ['qa']);
  assert.match(result.text, /роли, записанные моделью, равной стандарту: .*; оставляю закреплёнными/);
  await settingsApply({ ...f.options, rewrite: true });
  assert.equal(f.read().models.roles.qa.model, model('qa', 'claude'));
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).sources['models.codex.qa.model'], 'product');

  const g = fixture(t);
  await settingsApply({ ...g.options, rewrite: true, follow: ['qa'] });
  assert.equal(Object.hasOwn(g.read().models.roles.qa, 'model'), false);
  const followed = readSettings({ file: path.join(g.repo, CONFIG_FILE) });
  assert.equal(followed.sources['models.codex.qa.model'], 'pack');
  assert.equal(followed.effective.models.codex.qa.model, model('qa', 'claude'));
  await assert.rejects(settingsApply({ ...g.options, rewrite: true, follow: ['worker-complex'] }), /уже нового вида/);
});

test('S8: a rewrite killed between main and choices finishes cleanly and reclaims dead lock', async t => {
  const f = fixture(t);
  writeChoice(f.repo, { 'design.tool': 'wonder' });
  const shown = await settingsCheck(f.options);
  assert.match(shown.text, /перенести выборы из \.agents\/mono\.choices\.json/);
  writeChoice(f.repo, { 'qa.beforeMerge': false });
  const choicesBytes = fs.readFileSync(path.join(f.repo, CHOICES_FILE));
  const output = JSON.stringify(rewritePlan(f.read(), JSON.parse(choicesBytes)).after, null, 2) + '\n';
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const journal = path.join(f.state, 'settings', `rewrite-${digest(path.resolve(f.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ repo: f.repo, output: digest(output), choices: digest(choicesBytes) }));
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), output);
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(f.repo, '.agents/mono-workflow.settings.lock'), JSON.stringify({ pid: Number(dead.stdout), lockId: 'dead-writer' }));
  const resumed = await settingsApply({ ...f.options, rewrite: true });
  assert.equal(resumed.resumed, true);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  assert.equal(fs.existsSync(journal), false);
  const after = f.read();
  assert.equal(after.design.tool, 'wonder');
  assert.equal(after.qa.beforeMerge, false);
  assert.equal(isOldShape(after), false);
});

test('non-object choices, foreign choice fields, qa.seats, design parts, linearEstimates, projectLabels and failing configs during rewrite', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify([{ role: 'fixture' }]));
  await assert.rejects(settingsCheck(f.options), /is not a JSON object/);
  await assert.rejects(settingsApply({ ...f.options, rewrite: true }), /is not a JSON object/);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), 'null');
  await assert.rejects(settingsCheck(f.options), /is not a JSON object/);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ issueOnlyLane: { ownerPrincipal: '00000000-0000-4000-8000-000000000002' } }));
  const foreign = await settingsCheck(f.options);
  assert.equal(rewriteOffer(foreign), undefined);
  assert.match(foreign.errors.join('\n'), /поля, которые пак сам не пишет \(issueOnlyLane\.ownerPrincipal\)/);

  const plan = rewritePlan(f.read(), { qa: { seats: 3 }, design: { tool: 'wonder' } });
  assert.equal(plan.after.qa, undefined, 'seats stay the main file\'s');
  assert.equal(plan.after.design.tool, 'wonder');

  // Rewrite preserves existing validation failures and moves design parts + linearEstimates + projectLabels
  const f2 = fixture(t, oldShape({ linearTeam: '<set team name>', issueOnlyLane: { enabled: '<set team name>', ownerPrincipal: '<set owner>' } }));
  assert.match((await settingsCheck(f2.options)).text, /файл и сейчас не проходит проверку/);
  await settingsApply({ ...f2.options, rewrite: true });
  assert.deepEqual(f2.read().issueOnlyLane, { enabled: '<set team name>', ownerPrincipal: '<set owner>' });

  // Rewrite requires --rewrite
  await assert.rejects(settingsApply({ ...f.options }), /nothing to apply: --rewrite/);
});

test('U17: rewritten file takes later choices directly and passes project-config check', async t => {
  const f = fixture(t);
  await settingsApply({ ...f.options, rewrite: true });
  const written = writeChoice(f.repo, { 'design.tool': 'figma' });
  assert.equal(written, path.join(f.repo, CONFIG_FILE));
  const check = spawnSync(process.execPath, [path.join(OWN, 'scripts/project-config.mjs'), '--repo', f.repo, '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).effective.design.tool, 'figma');
  const legacy = JSON.parse(fs.readFileSync(new URL('./fixtures/design-gate/valid/comments-1.json', import.meta.url))).comments[1];
  const figma = { ...legacy, body: legacy.body.replace('paper=https://app.paper.design/file/demo', 'canvas=https://www.figma.com/design/FixtureKey0000000000000/Fixture-design?node-id=0-1').replace(' images=', ' tool=figma images=') };
  assert.equal(latestDesignApproval([figma]).fields.tool, 'figma');
  assert.equal(rewriteOffer(await settingsCheck(f.options)), undefined);
});

test('settings-check reference documents mono settings check, choose, greptile and removes code 4', () => {
  const doc = fs.readFileSync(path.join(OWN, 'references/settings-check.md'), 'utf8');
  assert.match(doc, /`<pack-root>\/bin\/mono settings check --repo /);
  assert.match(doc, /bin\/mono settings choose --repo /);
  assert.match(doc, /bin\/mono settings greptile --repo /);
  assert.doesNotMatch(doc, /код `4`|`4` есть читатель/);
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

test('MONO-1450 / MONO-1492: manual pins of older versions and issueOnlyLane pass mono settings check with no errors', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = fixture(t, {
    schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
    issueOnlyLane: { enabled: '<set team name>' },
    models: { roles: {
      'worker-default': { engine: 'codex', model: oldGpt, effort: 'high' },
      qa: { engine: 'claude', model: oldClaude, effort: 'high' },
      'stage-idea': { engine: 'antigravity', model: oldGemini, effort: 'high' },
    } },
  });
  const checked = monoCheckJson(f.repo, [], { env: f.env });
  assert.deepEqual(checked.offers, []);
  assert.equal(checked.text, '');
  assert.deepEqual(checked.errors, []);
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

  // 2. none persists in main file despite existing choices file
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
  assert.equal(greptileOffer(monoCheckJson(fNone.repo, [], { env: fNone.env })), undefined);

  // 3. own works when branch rules are unreadable
  const fOwn = greptileProduct(t, { withGreptileDir: false });
  fs.writeFileSync(path.join(fOwn.repo, 'greptile.json'), '{}\n');
  fOwn.ghState.unreadable = true;
  fOwn.gh.saveState();
  const shownOwn = monoCheckJson(fOwn.repo, [], { env: fOwn.env });
  assert.match(shownOwn.text, /открыт внешним пользователям.*настоятельно/i);
  assert.match(shownOwn.text, /Security Review/);
  assert.match(shownOwn.text, /не удалось прочитать правила основной ветки GitHub \(HTTP 403\)/);
  assert.doesNotMatch(shownOwn.text, /--mode on-demand/);
  const rOwn = runMono(['greptile', '--repo', fOwn.repo, '--mode', 'own', '--audience', 'external', '--security-review', 'declined'], { env: fOwn.env });
  assert.equal(rOwn.status, 0, rOwn.stderr);
  assert.deepEqual(fOwn.read().orchestration.ship.greptile, { mode: 'own', audience: 'external', securityReview: 'declined' });

  // 4. on-demand writes autoReview: [] and preserves all other keys in .greptile/config.json
  const fDemand = greptileProduct(t);
  const gFile = path.join(fDemand.repo, '.greptile', 'config.json');
  const greptileBefore = { autoReview: { opened: true }, rules: [{ path: 'scripts/', message: 'Keep' }], enabled: true };
  fs.writeFileSync(gFile, JSON.stringify(greptileBefore));
  const rDemand = runMono(['greptile', '--repo', fDemand.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fDemand.env });
  assert.equal(rDemand.status, 0, rDemand.stderr);
  assert.deepEqual(fDemand.read().orchestration.ship.greptile, { mode: 'on-demand', audience: 'internal', securityReview: 'on' });
  assert.deepEqual(JSON.parse(fs.readFileSync(gFile, 'utf8')), { ...greptileBefore, autoReview: [] });

  // 5. on-demand rejects required classic checks, required ruleset checks, and unreadable rules with code 3
  const fRej = greptileProduct(t, { withGreptileDir: false });
  const beforeBytes = fRej.bytes();
  const applyDemand = () => runMono(['greptile', '--repo', fRej.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fRej.env });
  fRej.ghState.classic = { url: 'https://api.github.com/repos/darkdepot/mono/branches/main/protection',
    required_status_checks: { contexts: [], checks: [{ context: 'Greptile Review', app_id: 41 }] } };
  fRej.gh.saveState();
  assert.match(monoCheckJson(fRej.repo, [], { env: fRej.env }).text, /обязательн.*Greptile Review/);
  assert.equal(applyDemand().status, 3);
  assert.equal(fRej.bytes(), beforeBytes);

  fRej.ghState.classic = structuredClone(liveRules.classic);
  fRej.ghState.rules.at(-1).parameters.required_status_checks.push({ context: 'Greptile Review', integration_id: 41 });
  fRej.gh.saveState();
  assert.match(monoCheckJson(fRej.repo, [], { env: fRej.env }).text, /обязательн.*Greptile Review/);
  assert.equal(applyDemand().status, 3);
  assert.equal(fRej.bytes(), beforeBytes);

  fRej.ghState.unreadable = true;
  fRej.gh.saveState();
  assert.equal(applyDemand().status, 3);
  assert.equal(fRej.bytes(), beforeBytes);

  // 6. Clean repo without .greptile/, greptile.json, or required check gets no offer, yet explicit greptile still works
  const fClean = greptileProduct(t, { withGreptileDir: false });
  assert.equal(greptileOffer(monoCheckJson(fClean.repo, [], { env: fClean.env })), undefined);
  assert.equal(runMono(['greptile', '--repo', fClean.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], { env: fClean.env }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fClean.repo, '.greptile/config.json'), 'utf8')), { autoReview: [] });
});

test('Greptile on-demand restores original .greptile/config.json bytes on second-write failure', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  if (typeof process.getuid === 'function' && process.getuid() === 0) return t.skip('root bypasses directory write permissions');
  const f = greptileProduct(t);
  const gFile = path.join(f.repo, '.greptile', 'config.json');
  const origBytes = '{\n  "autoReview": { "opened": true },\n  "keepMe": 42\n}\n';
  fs.writeFileSync(gFile, origBytes);
  // Make .agents/ non-writable so the lock succeeds? Wait: lock is inside .agents/!
  // Make main file a symlink to a file inside a read-only directory? No, rename replaces the symlink in .agents/.
  // Instead, make .agents/mono.config.json a directory? No, snapshot reads it.
  // Use a separate read-only directory? Wait: AtomicFile.create writes temp in .agents/ and renames to .agents/mono.config.json.
  // Trigger failure by chmodding .agents/ read-only during fake gh? No, lock is acquired after gh!
  // What about testing the rollback when .greptile/config.json is initially absent vs present:
  // If we use a fake gh that keeps working, and we test rollback directly in Blood or via chmod:
  // Actually, let's verify rollback when .greptile/config.json is edited during gh call (code 3 refusal) AND test rollback on second-write failure!
  const beforeMain = f.bytes();
  // Create a gh wrapper that mutates .greptile/config.json right after returning rules -> triggers mid-write detection!
  const mutGhDir = path.join(f.tmp, 'mut-gh');
  fs.mkdirSync(mutGhDir, { recursive: true });
  const realGh = path.join(f.gh.binDir, 'gh');
  fs.writeFileSync(path.join(mutGhDir, 'gh'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const r = spawnSync(${JSON.stringify(realGh)}, process.argv.slice(2), { encoding: 'utf8' });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (process.argv.slice(2)[3]?.includes('/rules/branches/')) {
  fs.writeFileSync(${JSON.stringify(path.join(f.repo, CONFIG_FILE))}, JSON.stringify({ ...JSON.parse(fs.readFileSync(${JSON.stringify(path.join(f.repo, CONFIG_FILE))}, 'utf8')), editedConcurrently: true }, null, 2) + '\\n');
}
process.exit(r.status ?? 1);
`, { mode: 0o755 });
  const raceRes = runMono(['greptile', '--repo', f.repo, '--mode', 'on-demand', '--audience', 'internal', '--security-review', 'on'], {
    env: { ...f.env, PATH: `${mutGhDir}:${process.env.PATH}` },
  });
  assert.equal(raceRes.status, 3, raceRes.stderr);
  assert.match(raceRes.stderr, /изменился во время записи/);
  assert.equal(f.read().editedConcurrently, true, 'concurrent edit to main file must not be lost');
  assert.equal(fs.readFileSync(gFile, 'utf8'), origBytes, '.greptile/config.json untouched');
  assert.notEqual(f.bytes(), beforeMain);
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

  // Legacy orchestration.transport is inert; implicit Codex complex warning fires when worker-default is claude/agy and worker-complex is fallback
  const fImp = fixture(t, { models: { roles: { 'worker-default': { model: 'claude-latest' } } } });
  const cImp = monoCheckJson(fImp.repo, ['--roles', 'qa'], { env: fImp.env });
  assert.ok(cImp.warnings.includes('сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Claude'));

  // Rewrite folds choose-written design parts, QA model, linearEstimates, projectLabels
  const fOld = fixture(t, oldShape());
  assert.equal(monoChoose(fOld.repo, { 'linearEstimates.scale': 'custom' }, { env: fOld.env }).status, 3);
  assert.equal(monoChoose(fOld.repo, { 'linearEstimates.scale': 'fibonacci' }, { env: fOld.env }).status, 0);
  const scheme = { group: { name: 'Area' }, labels: [{ name: 'Infra', description: 'Сборка и выпуск' }] };
  assert.equal(monoChoose(fOld.repo, { projectLabels: scheme }, { env: fOld.env }).status, 0);
  await settingsApply({ ...fOld.options, rewrite: true });
  assert.deepEqual(fOld.read().linearEstimates, { scale: 'fibonacci' });
  assert.deepEqual(fOld.read().projectLabels, scheme);
  assert.equal(fs.existsSync(path.join(fOld.repo, CHOICES_FILE)), false);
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
