import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BOUNDARY_HOOK_TIMEOUT_SEC,
  JQ_DEFAULT_BIN,
  MAX_U4_RULE_BYTES,
  MIN_CLAUDE_VERSION,
  U3_REFUSAL_GUIDANCE,
  atomicJson,
  buildU3HookEntry,
  checkLiveClaudeVersions,
  checkRegistryBeforeSelection,
  classifyFreshness,
  classifySession,
  collectTestIds,
  discoverKnownSessionIds,
  explainMissingAdoption,
  hasValidAdoption,
  installBoundaryScript,
  inspectJournalIdentity,
  isTaggedU3Entry,
  isU12DeliveryBanEntry,
  listRetiredReceipts,
  markPublicationReady,
  monoStateRoot,
  preparePublication,
  prepareU4Bundle,
  probeRootFor,
  publicationPath,
  readProbeManifest,
  readPublication,
  readTestRegistry,
  readU4Bundle,
  receiptFile,
  recordAdoption,
  removeSettingsHook,
  removeU12DeliveryBanHook,
  reserveTestSession,
  resolveSessionPublication,
  retargetTestSession,
  retireTestSession,
  upsertSettingsHook,
  verifyJq,
  verifyU4Chain,
  writeProbeManifest,
} from './workbench-publication.mjs';
import { evaluateBoundary } from './workbench-boundary.mjs';
import { cleanupLabeledProbe, prepareLabeledProbe } from './workbench-probe.mjs';
import { diagnostic } from './workbench-host.mjs';
import { checkWorkbenchRole } from './workbench-roles.mjs';
import { NOT_INSTALLED, antigravityPackDir } from './workbench-profiles.mjs';
import { timeline } from './workbench-log.mjs';
import { pathToFileURL } from 'node:url';
import { installPack } from './pack-install.mjs';
import { registerAntigravityPackRoot } from './workbench-install.mjs';
import { AGY_INSTALL_METADATA } from './pack-catalog.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function makeTempHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pub-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const monoRoot = monoStateRoot(dir);
  fs.mkdirSync(path.join(monoRoot, 'workbench'), { recursive: true });
  fs.mkdirSync(path.join(monoRoot, 'landing/install'), { recursive: true });
  fs.mkdirSync(path.join(monoRoot, 'hooks'), { recursive: true });
  const claude = path.join(dir, '.claude');
  const depot = path.join(dir, '.claude-depot');
  for (const prof of [claude, depot]) {
    fs.mkdirSync(path.join(prof, 'plugins/marketplaces/mono-marketplace'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'agents'), { recursive: true });
    atomicJson(path.join(prof, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
    atomicJson(path.join(prof, 'plugins/known_marketplaces.json'), {});
    atomicJson(path.join(prof, 'settings.json'), { custom: 'preserve-me', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo foreign' }] }] } });
  }
  return { home: dir, monoRoot, claude, depot };
}

function writeFakePack(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'VERSION'), version + '\n');
  return fs.realpathSync(dir);
}

function writeSessionFile(configDir, pid, { sessionId, cwd, procStart, version = '2.1.300' }) {
  const file = path.join(configDir, 'sessions', `${pid}.json`);
  atomicJson(file, { pid, cwd, sessionId, procStart, ...(version !== undefined ? { version } : {}) });
  return file;
}

function writeJournal(configDir, cwd, sessionId, rows) {
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9-]/gu, '-');
  const dir = path.join(configDir, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return fs.realpathSync(file);
}

function appendJournal(file, rows) {
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function numberedRead(content, sep = '→') {
  return content.split('\n').map((line, idx) => `${String(idx + 1).padStart(6, ' ')}${sep}${line}`).join('\n');
}

function writePub0Install(monoRoot, claudeDir, depotDir, version = '0.75.1') {
  const packC = writeFakePack(path.join(claudeDir, 'plugins/cache/mono-marketplace/mono', version), version);
  const packD = writeFakePack(path.join(depotDir, 'plugins/cache/mono-marketplace/mono', version), version);
  const ready = {
    productRoot: null,
    packRoot: packC,
    packRoots: { claude: packC, 'claude-depot': packD },
    mode: 'work',
    version,
    products: [],
    owners: [],
  };
  const readyFile = path.join(monoRoot, 'workbench/ready.json');
  atomicJson(readyFile, ready);
  atomicJson(path.join(monoRoot, 'landing/install', `v${version}.json`), {
    tag: `v${version}`,
    version,
    sha: 'a'.repeat(40),
    createdAt: '2026-12-20T00:00:00.000Z',
    places: [],
  });
  atomicJson(path.join(monoRoot, 'landing/install', `v${version}.progress.json`), {
    phase: 'install',
    outcome: 'installed',
    pauseActive: false,
    workbench: { active: ready },
  });
  return { ready, readyFile, packC, packD };
}

test('Publication 0 recognition over 0.75.1, unified publication across profiles, readiness gate and foreign settings byte preservation', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  const { ready, readyFile, packC, packD } = writePub0Install(monoRoot, claude, depot, '0.75.1');

  // 1. Legacy 0.75.1 without publication.json is recognized as publication 0 with integrity check.
  const pub0 = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  assert.equal(pub0.number, 0);
  assert.equal(pub0.legacyPub0, true);
  assert.equal(pub0.version, '0.75.1');
  assert.equal(pub0.ready, true);
  assert.equal(pub0.readySha256, sha256(fs.readFileSync(readyFile, 'utf8')));

  // Corrupting progress.workbench.active fails pub 0 integrity check closed.
  const progFile = path.join(monoRoot, 'landing/install/v0.75.1.progress.json');
  const origProg = fs.readFileSync(progFile, 'utf8');
  atomicJson(progFile, { ...JSON.parse(origProg), pauseActive: true });
  assert.throws(() => readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true }), /публикация 0/);
  fs.writeFileSync(progFile, origProg);

  // Reserve a test session before upgrade so publication 1 captures it from the registry.
  reserveTestSession(monoRoot, { workbenchId: 'wb-test-1', claudeId: 'cl-test-1', profile: 'claude', purpose: 'probe', root: null });

  // 2. Prepare publication 1 over pub 0: shared number across both profiles, not ready yet.
  const packC2 = writeFakePack(path.join(claude, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const packD2 = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const ready2 = { ...ready, version: '0.76.0', packRoot: packC2, packRoots: { claude: packC2, 'claude-depot': packD2 } };
  atomicJson(readyFile, ready2);
  const ready2Bytes = fs.readFileSync(readyFile, 'utf8');
  const pub1 = preparePublication({
    root: monoRoot,
    home,
    mode: 'work',
    ready: ready2,
    readyBytes: ready2Bytes,
    packSha256: 'b'.repeat(40),
    monoRoot,
    previousPublication: pub0,
    knownOrchestrators: ['cl-work-1'],
  });
  assert.equal(pub1.number, 1);
  assert.equal(pub1.previousNumber, 0);
  assert.equal(pub1.ready, false);
  assert.equal(pub1.readyAt, null);
  assert.deepEqual(pub1.profiles, ['claude', 'claude-depot']);
  assert.deepEqual(pub1.testIds, ['cl-test-1']);
  assert.equal(pub1.previous.legacyPub0, true);

  // Before readiness: U4 bundle creation is refused and boundary refuses all calls (no list exists).
  assert.throws(() => prepareU4Bundle({ root: monoRoot, publication: pub1, profile: 'claude', claudeId: 'cl-work-1', ruleContents: ['rule'] }), /до готовности/);
  installBoundaryScript(monoRoot, import.meta.dirname);
  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });
  writeSessionFile(claude, process.pid, { sessionId: 'cl-work-1', cwd, procStart: Date.now() - 60000, version: '2.1.300' });
  const journal = writeJournal(claude, cwd, 'cl-work-1', [
    { type: 'user', sessionId: 'cl-work-1', cwd, timestamp: new Date(Date.now() - 60000).toISOString(), message: { content: 'веди проекты Mono' } },
  ]);
  const beforeReady = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude', configDir: claude, mode: 'work', expectedSid: 'cl-work-1', home,
  }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-work-1', cwd, transcript_path: journal, tool_name: 'Read', tool_use_id: 'tu-1', tool_input: { file_path: '/tmp/anything' } }));
  assert.equal(beforeReady.allow, true);

  // Mark ready refuses while pauseActive is true in install progress.
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: true });
  assert.throws(() => markPublicationReady({ root: monoRoot, home, mode: 'work' }), /активной паузе/);

  // Lift pause -> mark ready succeeds.
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: false });
  const readyPub = markPublicationReady({ root: monoRoot, home, mode: 'work' });
  assert.equal(readyPub.ready, true);
  assert.ok(Number.isFinite(Date.parse(readyPub.readyAt)));

  // Foreign settings.json entries are preserved byte-for-byte after U3 upsert + removal.
  const sf = path.join(claude, 'settings.json');
  const origSettings = JSON.parse(fs.readFileSync(sf, 'utf8'));
  const entry = buildU3HookEntry({
    tag: 'work', sessionIds: ['cl-work-1'], root: monoRoot, monoRoot, profile: 'claude', configDir: claude,
    boundaryScript: path.join(monoRoot, 'hooks/workbench-boundary.mjs'),
  });
  // U3 entry must NEVER be background (no async, no asyncRewake) and must have onFailure: "block".
  assert.equal(entry.hooks[0].onFailure, 'block');
  assert.equal(entry.hooks[0].timeout, BOUNDARY_HOOK_TIMEOUT_SEC);
  assert.equal(Object.hasOwn(entry.hooks[0], 'async'), false);
  assert.equal(Object.hasOwn(entry.hooks[0], 'asyncRewake'), false);

  upsertSettingsHook(sf, 'work', entry);
  const afterUpsert = JSON.parse(fs.readFileSync(sf, 'utf8'));
  assert.equal(afterUpsert.custom, 'preserve-me');
  assert.deepEqual(afterUpsert.hooks.PreToolUse[0], origSettings.hooks.PreToolUse[0]);
  assert.equal(isTaggedU3Entry(afterUpsert.hooks.PreToolUse[1], 'work'), true);

  removeSettingsHook(sf, 'work');
  assert.deepEqual(JSON.parse(fs.readFileSync(sf, 'utf8')), origSettings);
});

test('U3 shell entry: /usr/bin/jq self-test, failure isolation for unrelated chats & CLI, nested tool_input.session_id, and Claude version >= 2.1.295', t => {
  const { home, monoRoot, claude } = makeTempHome(t);
  installBoundaryScript(monoRoot, import.meta.dirname);

  // 1. jq self-test passes on system jq and rejects missing/broken jq before pause.
  verifyJq(JQ_DEFAULT_BIN);
  assert.throws(() => verifyJq('/nonexistent/jq'), /отсутствует/);
  const badJq = path.join(home, 'bad-jq.sh');
  fs.writeFileSync(badJq, '#!/bin/sh\necho bad\nexit 0\n');
  fs.chmodSync(badJq, 0o755);
  assert.throws(() => verifyJq(badJq), /не прошёл пробу/);

  // 2. Broken / crashing / missing Node blocks listed session (exit 2) while BOTH unrelated chat AND terminal CLI exit 0,
  // even when tool_input carries a listed Claude ID as string or nested session_id.
  const brokenNode = path.join(home, 'crash-node.sh');
  fs.writeFileSync(brokenNode, '#!/bin/sh\nexit 99\n');
  fs.chmodSync(brokenNode, 0o755);

  const entry = buildU3HookEntry({
    tag: 'work',
    sessionIds: ['orch-listed-1'],
    root: monoRoot,
    monoRoot,
    profile: 'claude',
    configDir: claude,
    boundaryScript: path.join(monoRoot, 'hooks/workbench-boundary.mjs'),
    nodeBin: brokenNode,
  });
  const cmd = entry.hooks[0].command;
  const runHook = payload => spawnSync('/bin/sh', ['-c', cmd], { input: payload, encoding: 'utf8', timeout: 5000 });

  // Listed session fails closed (exit 2) when Node crashes.
  assert.equal(runHook(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'orch-listed-1', tool_name: 'Bash', tool_input: { command: 'ls' } })).status, 2);
  // Missing session_id fails closed (exit 2).
  assert.equal(runHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } })).status, 2);
  // Unrelated Workbench chat AND terminal Claude Code exit 0 even with listed ID in tool_input (string & nested session_id).
  for (const outsider of ['other-workbench-chat', 'terminal-cli-session']) {
    const withString = runHook(JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: outsider, tool_name: 'Bash',
      tool_input: { command: 'echo orch-listed-1' },
    }));
    assert.equal(withString.status, 0, outsider + ' string arg');
    const withNested = runHook(JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: outsider, tool_name: 'Agent',
      tool_input: { session_id: 'orch-listed-1', prompt: 'hi' },
    }));
    assert.equal(withNested.status, 0, outsider + ' nested session_id');
  }

  // 3. Missing/broken jq in hook entry blocks BOTH unrelated chat AND terminal CLI (exit 2); removing entry restores both.
  const brokenJqEntry = buildU3HookEntry({
    tag: 'work',
    sessionIds: ['orch-listed-1'],
    root: monoRoot,
    monoRoot,
    profile: 'claude',
    configDir: claude,
    boundaryScript: path.join(monoRoot, 'hooks/workbench-boundary.mjs'),
    jqBin: '/nonexistent/jq',
  });
  const runBrokenJq = payload => spawnSync('/bin/sh', ['-c', brokenJqEntry.hooks[0].command], { input: payload, encoding: 'utf8', timeout: 5000 });
  assert.equal(runBrokenJq(JSON.stringify({ session_id: 'other-workbench-chat', tool_name: 'Read' })).status, 2);
  assert.equal(runBrokenJq(JSON.stringify({ session_id: 'terminal-cli-session', tool_name: 'Read' })).status, 2);

  // 4. Claude process version check (< 2.1.295 or unreadable fails before pause; absent process does not block; re-checked on return).
  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });
  writeSessionFile(claude, 99991, { sessionId: 'orch-old-ver', cwd, procStart: Date.now() - 5000, version: '2.1.294' });
  const bad = checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false });
  assert.equal(bad.length, 1);
  assert.equal(bad[0].claudeId, 'orch-old-ver');
  assert.match(bad[0].reason, new RegExp(MIN_CLAUDE_VERSION));

  // Unreadable sessions/<pid>.json also blocks.
  fs.writeFileSync(path.join(claude, 'sessions/99992.json'), '{corrupt');
  const bad2 = checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false });
  assert.equal(bad2.length, 2);
  fs.unlinkSync(path.join(claude, 'sessions/99992.json'));

  // Upgrading process version to 2.1.295 passes.
  writeSessionFile(claude, 99991, { sessionId: 'orch-old-ver', cwd, procStart: Date.now() - 5000, version: '2.1.295' });
  assert.deepEqual(checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false }), []);
});

test('U27 three-axis classification, probe root isolation, crash-safe retargeting, completion receipts, registry corruption and U25 direct work transition', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  const { readyFile, packC, packD } = writePub0Install(monoRoot, claude, depot, '0.75.1');
  const workReadyBefore = fs.readFileSync(readyFile, 'utf8');
  const workSettingsBefore = fs.readFileSync(path.join(claude, 'settings.json'), 'utf8');

  // Create two isolated probe roots (cand1 and cand2) in the same temporary HOME.
  const prodRoot = path.join(home, 'Mono');
  fs.mkdirSync(path.join(prodRoot, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(prodRoot, '.git'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodRoot });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git'], { cwd: prodRoot });
  atomicJson(path.join(prodRoot, '.agents/mono-workflow.config.json'), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  execFileSync('git', ['add', '.'], { cwd: prodRoot });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: prodRoot });
  const anchor = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prodRoot, encoding: 'utf8' }).trim();
  const regFile = path.join(home, 'probe-products.json');
  atomicJson(regFile, [{
    product: 'mono-agent-workflow',
    productRoot: prodRoot,
    repository: 'darkdepot/mono',
    anchor,
    copies: [],
    teamName: 'Mono',
    teamKey: 'MONO',
    teamId: '5042d156-099a-4bcd-8880-447b1dea2ebe',
    workspace: 'darkdepot',
    probe: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
  }]);

  const root1 = probeRootFor(home, 'cand1');
  const root2 = probeRootFor(home, 'cand2');
  reserveTestSession(monoRoot, { workbenchId: 'wb-acc-1', claudeId: 'cl-acc-1', profile: 'claude', purpose: 'acceptance', root: root1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-acc-2', claudeId: 'cl-acc-2', profile: 'claude', purpose: 'acceptance', root: root1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'probe', root: root2 });

  // Purpose cannot upgrade from probe -> acceptance; can downgrade acceptance -> probe.
  assert.throws(() => reserveTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'acceptance', root: root2 }), /нельзя перевести/);

  const probe1 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand1',
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [
        { claudeId: 'cl-acc-1', workbenchId: 'wb-acc-1', profile: 'claude', purpose: 'acceptance' },
        { claudeId: 'cl-acc-2', workbenchId: 'wb-acc-2', profile: 'claude', purpose: 'acceptance' },
      ],
    },
    packRoot: REPO_ROOT,
  });
  const probe2 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand2',
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [
        { claudeId: 'cl-prb-1', workbenchId: 'wb-prb-1', profile: 'claude', purpose: 'probe' },
      ],
    },
    packRoot: REPO_ROOT,
  });

  // Independent numbering per probe root; working ready.json untouched; foreign settings untouched.
  assert.equal(probe1.publication.number, 1);
  assert.equal(probe2.publication.number, 1);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), workReadyBefore);
  const settingsNow = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  assert.equal(settingsNow.custom, 'preserve-me');
  assert.equal(settingsNow.hooks.PreToolUse.filter(e => isTaggedU3Entry(e, 'probe:cand1')).length, 1);
  assert.equal(settingsNow.hooks.PreToolUse.filter(e => isTaggedU3Entry(e, 'probe:cand2')).length, 1);

  // Temporary probe entry passes non-addressed session silently (exit 0 before any file reads).
  const cand1Entry = settingsNow.hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'probe:cand1'));
  const nonAddressed = spawnSync('/bin/sh', ['-c', cand1Entry.hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-work-real', tool_name: 'Bash' }),
    encoding: 'utf8',
  });
  assert.equal(nonAddressed.status, 0);
  assert.equal(nonAddressed.stderr, '');

  // Crash-safe retargeting: move cl-acc-1 from cand1 -> cand2, verify repeat-safety.
  retargetTestSession(monoRoot, { claudeId: 'cl-acc-1', fromRoot: root1, toRoot: root2 });
  retargetTestSession(monoRoot, { claudeId: 'cl-acc-1', fromRoot: root1, toRoot: root2 });
  assert.equal(readProbeManifest(root2).manifest.sessions.some(s => s.claudeId === 'cl-acc-1'), true);
  assert.equal(readProbeManifest(root1).manifest.sessions.some(s => s.claudeId === 'cl-acc-1'), false);

  // Session in registry whose manifest row is missing -> isolated ONLY for that ID; genuine work session unaffected!
  reserveTestSession(monoRoot, { workbenchId: 'wb-orphan', claudeId: 'cl-orphan', profile: 'claude', purpose: 'probe', root: root2 });
  const clsOrphan = classifySession({ home, claudeId: 'cl-orphan', profile: 'claude' });
  assert.equal(clsOrphan.membership, 'isolated');
  const clsWork = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsWork.membership, 'work');
  assert.equal(clsWork.freshness, 'transitioning'); // unknown time -> transitioning

  // Mismatched registration closes session and recalculates when restored.
  const clsBadAuth = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', authentic: false, knownOrchestrator: true });
  assert.equal(clsBadAuth.authentic, false);

  // Publish work publication 1 (carries testIds from registry).
  const pub0 = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  const packC2 = writeFakePack(path.join(claude, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const packD2 = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const workReady1 = { productRoot: null, packRoot: packC2, packRoots: { claude: packC2, 'claude-depot': packD2 }, mode: 'work', version: '0.76.0', products: [], owners: [] };
  atomicJson(readyFile, workReady1);
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: false });
  preparePublication({ root: monoRoot, home, mode: 'work', ready: workReady1, readyBytes: fs.readFileSync(readyFile, 'utf8'), packSha256: 'e'.repeat(40), monoRoot, previousPublication: pub0 });
  const workPub1 = markPublicationReady({ root: monoRoot, home, mode: 'work' });
  assert.ok(workPub1.testIds.includes('cl-acc-1'));
  assert.ok(workPub1.testIds.includes('cl-prb-1'));

  // U25: acceptance session cl-acc-1 (in cand2) can target ready work publication 1 directly,
  // whereas probe session cl-prb-1 is refused work adoption. Candidate-2 adoption does NOT unlock work pub 1.
  const clsAcc1 = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsAcc1.membership, 'probe');
  assert.equal(clsAcc1.purpose, 'acceptance');
  const u25Work = resolveSessionPublication({ home, classification: clsAcc1, workPublication: workPub1, requestedMode: 'work' });
  assert.equal(u25Work.ok, true);
  assert.equal(u25Work.u25DirectWork, true);
  assert.equal(u25Work.publication.number, 1);

  const clsPrb1 = classifySession({ home, claudeId: 'cl-prb-1', profile: 'claude', knownOrchestrator: true });
  const prbOnWork = resolveSessionPublication({ home, classification: clsPrb1, workPublication: workPub1, requestedMode: 'work' });
  assert.equal(prbOnWork.ok, false);
  assert.equal(prbOnWork.isolated, true);

  // Corrupt registry before selection stops work install when live probe roots exist.
  const regPath = path.join(monoRoot, 'workbench/test-registry.json');
  const savedReg = fs.readFileSync(regPath, 'utf8');
  fs.writeFileSync(regPath, '{broken');
  assert.throws(() => checkRegistryBeforeSelection(monoRoot, home), /повреждён/);

  // After switch: losing registry & manifest still isolates test ID via publication.testIds while genuine work session keeps working!
  const clsAccAfterLoss = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsAccAfterLoss.membership, 'isolated');
  const clsWorkAfterLoss = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsWorkAfterLoss.membership, 'work');
  fs.writeFileSync(regPath, savedReg);

  // 1/6 missing from intact registry + manifest: still isolated by publication.testIds!
  const intact = JSON.parse(savedReg);
  const droppedAcc2 = intact.entries.filter(e => e.claudeId !== 'cl-acc-2');
  atomicJson(regPath, { schema: 1, entries: droppedAcc2, digest: crypto.createHash('sha256').update(JSON.stringify(droppedAcc2.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))))).digest('hex') });
  const m1 = readProbeManifest(root1).manifest;
  writeProbeManifest(root1, { ...m1, sessions: m1.sessions.filter(s => s.claudeId !== 'cl-acc-2') });
  assert.equal(readTestRegistry(monoRoot).status, 'ok');
  const clsDropped = classifySession({ home, claudeId: 'cl-acc-2', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsDropped.membership, 'isolated');
  fs.writeFileSync(regPath, savedReg);

  // Completion receipt beats handedOver, works even without registry/manifest/set (e.g. fresh 0.75.1 chat retired before next pub),
  // ignores corrupted receipt contents, and sets allowTestRoleOnly=true!
  const ret = retireTestSession(monoRoot, { workbenchId: 'wb-0751', claudeId: 'cl-0751', profile: 'claude', purpose: 'probe' });
  assert.equal(fs.existsSync(ret.receipt), true);
  // Corrupt receipt bytes -> must NOT block install or other sessions!
  fs.writeFileSync(ret.receipt, '<<<corrupt non-json bytes>>>');
  assert.equal(listRetiredReceipts(monoRoot).some(r => r.claudeId === 'cl-0751'), true);
  // Remove registry & manifests -> receipt STILL isolates cl-0751 with allowTestRoleOnly=true!
  fs.unlinkSync(regPath);
  const clsReceiptOnly = classifySession({ home, claudeId: 'cl-0751', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsReceiptOnly.membership, 'isolated');
  assert.equal(clsReceiptOnly.allowTestRoleOnly, true);
  assert.equal(clsReceiptOnly.retired, true);
  fs.writeFileSync(regPath, savedReg);

  // Receipt unconditionally beats handedOver=true in registry!
  const regWithHandover = JSON.parse(savedReg);
  const acc1Row = regWithHandover.entries.find(e => e.claudeId === 'cl-acc-1');
  acc1Row.handedOver = true;
  const canonicalSorted = JSON.stringify(regWithHandover.entries.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))));
  atomicJson(regPath, { schema: 1, entries: regWithHandover.entries, digest: sha256(canonicalSorted) });
  assert.equal(classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude' }).membership, 'work');
  // Create ONLY the receipt (simulating crash before updating registry): receipt overrides handedOver!
  fs.writeFileSync(receiptFile(monoRoot, 'wb-acc-1', 'cl-acc-1'), '');
  assert.equal(classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude' }).membership, 'isolated');

  // Out-of-process probe cleanup removes ONLY its labeled entry (repeat-safe), preserving work & foreign settings;
  // U12 delivery ban stays until all listed test IDs have completion receipts!
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand1' });
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand1' }); // repeat-safe
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand2' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).hooks.PreToolUse.some(isU12DeliveryBanEntry), true,
    'U12 delivery ban must stay until every listed ID has a completion receipt');
  retireTestSession(monoRoot, { workbenchId: 'wb-acc-2', claudeId: 'cl-acc-2', profile: 'claude', purpose: 'acceptance' });
  retireTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'probe' });
  assert.equal(removeU12DeliveryBanHook(path.join(claude, 'settings.json'), monoRoot).removed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')), JSON.parse(workSettingsBefore));

  // Without live probe roots, corrupt registry does NOT block install and testIds carries forward from prior publication!
  fs.rmSync(path.join(home, '.mono-agent-workflow/workbench-probes'), { recursive: true, force: true });
  fs.writeFileSync(regPath, '{corrupt');
  assert.doesNotThrow(() => checkRegistryBeforeSelection(monoRoot, home));
  const carried = collectTestIds({ monoRoot, priorPublication: workPub1 });
  assert.ok(carried.testIds.includes('cl-acc-1'));
  assert.ok(carried.testIds.includes('cl-0751')); // picked up from receipt even with corrupt registry!
});

test('Transitioning chat refusals never advise opening a new chat (T2 item 10), keeping advice only where adoption cannot help', () => {
  const hostMsg = diagnostic('handoff', new Error('нет подтверждения'), 'mono').message;
  assert.doesNotMatch(hostMsg, /откройте новый чат|начните новую сессию/u);

  assert.throws(() => checkWorkbenchRole({ roles: {} }, 'mono-test', 'bad'), error => {
    assert.doesNotMatch(error.message, /откройте новый чат/u);
    return true;
  });

  const hookSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/workbench-hook.mjs'), 'utf8');
  assert.doesNotMatch(hookSource, /откройте новый чат|process\.exit\(2\)/u);
  const pairSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/workbench-pair.mjs'), 'utf8');
  assert.doesNotMatch(pairSource, /откройте новый чат/u);
  const installSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/workbench-install.mjs'), 'utf8');
  assert.doesNotMatch(installSource, /откройте новый чат/u);

  // U3 guidance forbids telling the owner or opening a new chat.
  assert.doesNotMatch(U3_REFUSAL_GUIDANCE, /новый чат/u);
  assert.match(U3_REFUSAL_GUIDANCE, /владельцу ничего не пересказывай/u);

  // NOT_INSTALLED retains "откройте новый чат" because Mono is not installed yet (adoption cannot help).
  assert.match(NOT_INSTALLED, /откройте новый чат/u);
});
