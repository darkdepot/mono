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
  assert.equal(beforeReady.allow, false);
  assert.equal(beforeReady.listFile, undefined);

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

test('U4 read-only adoption chain, file size cap, both Read encodings, compaction survival, PID change, fresh vs transitioning, and U8 out-of-scope ordinary chat', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  const { readyFile } = writePub0Install(monoRoot, claude, depot, '0.75.1');
  installBoundaryScript(monoRoot, import.meta.dirname);

  const packC = writeFakePack(path.join(claude, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const packD = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const pub0 = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  const ready = { productRoot: null, packRoot: packC, packRoots: { claude: packC, 'claude-depot': packD }, mode: 'work', version: '0.76.0', products: [], owners: [] };
  atomicJson(readyFile, ready);
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: false });
  const selectedAt = '2026-12-21T10:00:00.000Z';
  const readyAt = '2026-12-21T10:01:00.000Z';
  preparePublication({
    root: monoRoot, home, mode: 'work', ready, readyBytes: fs.readFileSync(readyFile, 'utf8'),
    packSha256: 'c'.repeat(40), monoRoot, previousPublication: pub0, selectedAt, knownOrchestrators: ['orch-trans'],
  });
  const pub = markPublicationReady({ root: monoRoot, home, mode: 'work', readyAt });

  // Oversized rule file (> MAX_U4_RULE_BYTES) is rejected at preparation & verification.
  assert.throws(() => prepareU4Bundle({
    root: monoRoot, publication: pub, profile: 'claude', claudeId: 'orch-trans',
    ruleContents: ['x'.repeat(MAX_U4_RULE_BYTES + 100)],
  }), /превышает предел одного Read/);

  const u4 = prepareU4Bundle({
    root: monoRoot, publication: pub, profile: 'claude', claudeId: 'orch-trans',
    ruleContents: ['# Правила 0.76.0\nИспользуй новую папку.\n'],
  });

  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });
  const beforeReadyIso = '2026-12-21T09:59:00.000Z';
  writeSessionFile(claude, process.pid, { sessionId: 'orch-trans', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const journal = writeJournal(claude, cwd, 'orch-trans', [
    { type: 'user', sessionId: 'orch-trans', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
  ]);

  const callBoundary = (toolName, toolInput, toolUseId, sid = 'orch-trans', transcript = journal) => evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude', configDir: claude, mode: 'work', expectedSid: sid, home, checkAlive: false,
  }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: sid, cwd, transcript_path: transcript, tool_name: toolName, tool_use_id: toolUseId, tool_input: toolInput }));

  // Before adoption: Bash is refused with ONLY the list path + U3 guidance; out-of-order Read(rule) is refused.
  const deniedBash = callBoundary('Bash', { command: 'ls' }, 'tu-bash-1');
  assert.equal(deniedBash.allow, false);
  assert.equal(deniedBash.listFile, u4.list.file);
  assert.equal(callBoundary('Read', { file_path: u4.rules[0].file }, 'tu-bad-order').allow, false);

  // Step 1: Read(list) allowed (even pre-flush before written to journal!), returned as structured toolUseResult.file.content.
  assert.equal(callBoundary('Read', { file_path: u4.list.file }, 'tu-list').allow, true);
  appendJournal(journal, [
    { type: 'assistant', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:05.000Z', message: { model: 'parent', content: [{ type: 'tool_use', id: 'tu-list', name: 'Read', input: { file_path: u4.list.file } }] } },
    { type: 'user', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:06.000Z', toolUseResult: { file: { filePath: u4.list.file, content: fs.readFileSync(u4.list.file, 'utf8'), startLine: 1, numLines: 6, totalLines: 6 } }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-list', content: 'ok' }] } },
  ]);

  // Step 2: Read(rule) allowed, returned as arrow-numbered text (no toolUseResult.file.content).
  assert.equal(callBoundary('Read', { file_path: u4.rules[0].file }, 'tu-rule').allow, true);
  appendJournal(journal, [
    { type: 'assistant', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:07.000Z', message: { model: 'parent', content: [{ type: 'tool_use', id: 'tu-rule', name: 'Read', input: { file_path: u4.rules[0].file } }] } },
    { type: 'user', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:08.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-rule', content: numberedRead(fs.readFileSync(u4.rules[0].file, 'utf8'), '→') }] } },
  ]);

  // Incomplete chain (2/3) cannot record adoption.
  assert.throws(() => recordAdoption({ root: monoRoot, publication: pub, profile: 'claude', claudeId: 'orch-trans', journalFile: journal }), /не подтверждена/);

  // Step 3: Read(role) allowed, returned as tab-numbered text.
  assert.equal(callBoundary('Read', { file_path: u4.role.file }, 'tu-role').allow, true);
  appendJournal(journal, [
    { type: 'assistant', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:09.000Z', message: { model: 'parent', content: [{ type: 'tool_use', id: 'tu-role', name: 'Read', input: { file_path: u4.role.file } }] } },
    { type: 'user', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:01:10.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-role', content: numberedRead(fs.readFileSync(u4.role.file, 'utf8'), '\t') }] } },
  ]);

  // Reading all 3 WITHOUT installer recording adoption STILL denies Bash!
  assert.equal(callBoundary('Bash', { command: 'ls' }, 'tu-bash-before-record').allow, false);

  // Installer verifies and writes adoption -> Bash now passes!
  const adoption = recordAdoption({ root: monoRoot, publication: pub, profile: 'claude', claudeId: 'orch-trans', journalFile: journal });
  assert.equal(adoption.reads.length, 3);
  assert.equal(callBoundary('Bash', { command: 'ls' }, 'tu-bash-after-record').allow, true);

  // Adoption survives auto-compaction AND PID change (same claudeId, new PID)!
  appendJournal(journal, [
    { type: 'system', subtype: 'compact_boundary', level: 'info', compactMetadata: { trigger: 'auto' }, sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:00.000Z' },
    { type: 'user', isCompactSummary: true, sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:01.000Z', message: { content: [{ type: 'text', text: 'summary' }] } },
  ]);
  fs.unlinkSync(path.join(claude, 'sessions', `${process.pid}.json`));
  writeSessionFile(claude, 88888, { sessionId: 'orch-trans', cwd, procStart: Date.parse('2026-12-21T10:02:10.000Z'), version: '2.1.300' });
  assert.equal(verifyU4Chain(u4, journal, 'orch-trans').complete, true);
  assert.equal(hasValidAdoption({ root: monoRoot, publication: pub, profile: 'claude', claudeId: 'orch-trans', journalFile: journal }), true);
  assert.equal(callBoundary('Bash', { command: 'ls' }, 'tu-bash-after-compact').allow, true);

  // Parent timeline compaction allows adopted role delta without resetting history.
  const oldRole = 'mono-mono-wb-' + '1'.repeat(20) + '-handoff';
  const newRole = 'mono-mono-wb-' + '2'.repeat(20) + '-handoff';
  const compactRows = [
    { type: 'attachment', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:00:00.000Z', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__linear__get_project'], removedNames: [] } },
    { type: 'attachment', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:00:01.000Z', attachment: { type: 'agent_listing_delta', addedTypes: [oldRole], removedTypes: [] } },
    { type: 'system', subtype: 'compact_boundary', level: 'info', compactMetadata: { trigger: 'auto' }, sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:00.000Z' },
    { type: 'user', isCompactSummary: true, sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:01.000Z', message: { content: [{ type: 'text', text: 'summary' }] } },
    { type: 'attachment', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:02.000Z', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__linear__get_project'], removedNames: [] } },
    { type: 'attachment', sessionId: 'orch-trans', cwd, timestamp: '2026-12-21T10:02:03.000Z', attachment: { type: 'agent_listing_delta', addedTypes: [newRole], removedTypes: [] } },
  ];
  assert.throws(() => timeline(compactRows, 'orch-trans', cwd), /изменились роли после сжатия/);
  const parsedAdopted = timeline(compactRows, 'orch-trans', cwd, undefined, undefined, { allowAdoptedRoleDelta: true });
  assert.equal(parsedAdopted.agents.has(newRole), true);

  // Adoption of pub 1 is NOT valid for pub 2!
  const ready2 = { ...ready, version: '0.76.1' };
  atomicJson(readyFile, ready2);
  preparePublication({ root: monoRoot, home, mode: 'work', ready: ready2, readyBytes: fs.readFileSync(readyFile, 'utf8'), packSha256: 'd'.repeat(40), monoRoot, previousPublication: pub, knownOrchestrators: ['orch-trans'] });
  const pub2 = markPublicationReady({ root: monoRoot, home, mode: 'work', readyAt: '2026-12-21T10:05:00.000Z' });
  assert.equal(pub2.number, 2);
  assert.equal(hasValidAdoption({ root: monoRoot, publication: pub2, profile: 'claude', claudeId: 'orch-trans', journalFile: journal }), false);

  // Fresh chat (strictly > readyAt on BOTH journal & registration) works without adoption; equal timestamp is transitioning.
  const freshIso = '2026-12-21T10:05:01.000Z';
  writeSessionFile(claude, 88889, { sessionId: 'orch-fresh', cwd, procStart: Date.parse(freshIso), version: '2.1.300' });
  const freshJournal = writeJournal(claude, cwd, 'orch-fresh', [
    { type: 'user', sessionId: 'orch-fresh', cwd, timestamp: freshIso, message: { content: 'веди проекты Mono' } },
  ]);
  assert.equal(callBoundary('Bash', { command: 'ls' }, 'tu-fresh', 'orch-fresh', freshJournal).allow, true);
  assert.equal(classifyFreshness({ firstRowMs: Date.parse(selectedAt), regMs: Date.parse(selectedAt), readyAtMs: Date.parse(readyAt), selectedAtMs: Date.parse(selectedAt) }).outsideSelection, false);
  assert.equal(classifyFreshness({ firstRowMs: Date.parse(selectedAt) + 1, regMs: Date.parse(selectedAt) + 1, readyAtMs: Date.parse(readyAt), selectedAtMs: Date.parse(selectedAt) }).outsideSelection, true);

  // Ordinary Workbench chat without orchestrator role (even with quotes mentioning mono:orchestrate) is out of U8 scope -> allowed silently!
  writeSessionFile(claude, 88890, { sessionId: 'ordinary-chat', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const ordinaryJournal = writeJournal(claude, cwd, 'ordinary-chat', [
    { type: 'user', sessionId: 'ordinary-chat', cwd, timestamp: beforeReadyIso, message: { content: '> mono:orchestrate\n```sh\nmono:orchestrate\n```\nПочини баг в кнопке' } },
  ]);
  assert.equal(inspectJournalIdentity(ordinaryJournal, 'ordinary-chat').role.inScope, false);
  const ordinaryRes = callBoundary('Bash', { command: 'ls' }, 'tu-ord', 'ordinary-chat', ordinaryJournal);
  assert.equal(ordinaryRes.allow, true);
  assert.equal(ordinaryRes.outOfScope, true);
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
  assert.match(hookSource, /защита недоступна\. Восстановите установку и повторите проверку\./u);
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

test('End-to-end installPack: unified publication across profiles, U3 shell hook, U4 adoption, U10 old-pack selection, and rollback restoration', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pub-e2e-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home'), repo = path.join(tmp, 'repo'), bin = path.join(tmp, 'bin');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const product = path.join(home, 'Mono');
  for (const d of [home, repo, bin, root, path.join(product, '.agents')]) fs.mkdirSync(d, { recursive: true });
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...cleanEnv, ...fixtureGitEnv, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: path.join(home, '.codex'),
    PATH: [bin, process.env.PATH].join(path.delimiter), PACK_E2E: tmp,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  for (const name of ['templates', 'agents']) fs.cpSync(path.join(REPO_ROOT, name), path.join(repo, name), { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(repo, 'scripts'), {
    recursive: true, verbatimSymlinks: true,
    filter: src => !src.split(path.sep).some(p => ['fixtures', 'test-fixtures'].includes(p)) && !src.endsWith('.test.mjs'),
  });
  fs.mkdirSync(path.join(repo, 'references'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'references/qa-recipes.md'), path.join(repo, 'references/qa-recipes.md'));
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# Ship\n');
  const releases = {};
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    git('add', '.'); git('commit', '-qm', version); git('tag', `v${version}`);
    const folder = path.join(tmp, 'rel-' + version); fs.mkdirSync(folder);
    execFileSync('tar', ['-xf', '-', '-C', folder], { input: execFileSync('git', ['archive', `v${version}`], { cwd: repo, env, maxBuffer: 32 * 1024 * 1024 }) });
    releases[`v${version}`] = { folder, version, sha: git('rev-parse', 'HEAD') };
  }
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(product, '.agents/mono-workflow.config.json');
  atomicJson(config, { projectName: 'Mono Agent Workflow', linearTeam: 'Mono', qa: { beforeMerge: false } });
  atomicJson(registryPath(root), [fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono')]);

  // Lightweight fake claude & codex CLIs operating only inside tmp.
  const fakeCli = `#!${process.execPath}
const fs=require('fs'),path=require('path');
const tmp=process.env.PACK_E2E,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json')),fault=read(path.join(tmp,'fault.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));process.exit(0)}
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace'){process.exit(0)}
 const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
 if(fault.failRef===a)process.exit(17);
 const r=releases[a],dest=path.join(profile,'plugins/cache/mono-marketplace/mono',r.version);
 fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(path.dirname(dest),{recursive:true});fs.cpSync(r.folder,dest,{recursive:true,verbatimSymlinks:true});
 const old=fs.existsSync(path.join(profile,'plugins/installed_plugins.json'))?read(path.join(profile,'plugins/installed_plugins.json')).plugins:{};
 write(path.join(profile,'plugins/installed_plugins.json'),{version:2,plugins:{...old,'mono@mono-marketplace':[{scope:'user',installPath:dest,version:r.version,gitCommitSha:r.sha}]}});
 process.exit(0);
}
if(args[1]==='marketplace'){if(args[2]==='remove'){if(fs.existsSync(path.join(profile,'config.toml')))fs.unlinkSync(path.join(profile,'config.toml'));process.exit(0)}const ref=args[args.indexOf('--ref')+1];fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'config.toml'),'[marketplaces.mono-marketplace]\\nsource_type = "git"\\nsource = "https://github.com/darkdepot/mono.git"\\nref = "'+ref+'"\\n');process.exit(0)}
if(args[1]==='list'){let list=[];if(fs.existsSync(path.join(profile,'config.toml'))){const f=installed();if(fs.existsSync(f))list=[{pluginId:'mono@mono-marketplace',enabled:true,version:fs.readFileSync(path.join(f,'VERSION'),'utf8').trim(),source:{source:'local',path:f}}]}console.log(JSON.stringify({installed:list}));process.exit(0)}
const folder=installed(),v=path.basename(folder),r=releases['v'+v];
fs.rmSync(path.join(profile,'plugins/cache/mono-marketplace/mono'),{recursive:true,force:true});fs.mkdirSync(path.dirname(folder),{recursive:true});fs.cpSync(r.folder,folder,{recursive:true,verbatimSymlinks:true});
write(path.join(folder,'.codex-marketplace-install.json'),{revision:r.sha,ref_name:'v'+v});
console.log(JSON.stringify({plugin:{installPath:folder}}));
`;
  for (const tool of ['claude', 'codex']) { fs.writeFileSync(path.join(bin, tool), fakeCli); fs.chmodSync(path.join(bin, tool), 0o755); }
  const claude = path.join(home, '.claude'), depot = path.join(home, '.claude-depot');
  for (const prof of [claude, depot]) {
    atomicJson(path.join(prof, 'settings.json'), { customKey: 'keep-foreign', hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo keep' }] }] } });
    fs.mkdirSync(path.join(prof, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'projects'), { recursive: true });
  }
  const host = { processes: () => [], restartWatcher: async () => {} };
  const runInstall = tag => installPack({ root, repo, tag, config, home, env, profiles: [depot], removePlaces: [] }, host);

  // 1. Clean install v1.1.0 creates publication 1 (ready: true), out-of-pack boundary scripts, and U3 entries in both profiles.
  const r1 = await runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', r1.reason ?? JSON.stringify(r1));
  const pub1 = readPublication(root, { home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub1.number, 1);
  assert.equal(pub1.version, '1.1.0');
  assert.equal(pub1.ready, true);
  assert.ok(fs.existsSync(path.join(root, 'hooks/workbench-boundary.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'hooks/workbench-publication.mjs')));
  for (const prof of [claude, depot]) {
    const s = JSON.parse(fs.readFileSync(path.join(prof, 'settings.json'), 'utf8'));
    assert.equal(s.customKey, 'keep-foreign');
    assert.equal(s.hooks.PreToolUse.some(e => isTaggedU3Entry(e, 'work')), true);
  }
  const v11Pack = path.join(claude, 'plugins/cache/mono-marketplace/mono/1.1.0');

  // Create an active orchestrator session started BEFORE v1.2.0 (using live process.pid for U3 alive check).
  const beforeUpgrade = new Date(Date.now() - 10_000).toISOString();
  writeSessionFile(claude, process.pid, { sessionId: 'orch-e2e', cwd: product, procStart: Date.parse(beforeUpgrade), version: '2.1.300' });
  const orchJournal = writeJournal(claude, product, 'orch-e2e', [
    { type: 'user', sessionId: 'orch-e2e', cwd: product, timestamp: beforeUpgrade, message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'orch-e2e', cwd: product, timestamp: beforeUpgrade, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Готов.' }] } },
  ]);

  // 2. Upgrade to v1.2.0 -> publication 2 (ready: true, previousNumber: 1).
  const r2 = await runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', r2.reason ?? JSON.stringify(r2));
  const pub2 = readPublication(root, { home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub2.number, 2);
  assert.equal(pub2.previousNumber, 1);
  assert.equal(pub2.version, '1.2.0');
  assert.equal(pub2.ready, true);
  const v12Pack = path.join(claude, 'plugins/cache/mono-marketplace/mono/1.2.0');

  // Real /bin/sh U3 hook from settings.json blocks orch-e2e Bash before adoption while unrelated chat passes silently.
  const s2 = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  const u3Entry = s2.hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'work'));
  assert.ok(u3Entry);
  const runShellU3 = payload => spawnSync('/bin/sh', ['-c', u3Entry.hooks[0].command], {
    input: JSON.stringify(payload), encoding: 'utf8', env: { ...env, CLAUDE_CONFIG_DIR: claude }, timeout: 10_000,
  });
  assert.equal(runShellU3({ hook_event_name: 'PreToolUse', session_id: 'unrelated-chat', cwd: product, tool_name: 'Bash', tool_input: { command: 'ls' } }).status, 0);
  const blocked = runShellU3({ hook_event_name: 'PreToolUse', session_id: 'orch-e2e', cwd: product, transcript_path: orchJournal, tool_name: 'Bash', tool_use_id: 'tu-b0', tool_input: { command: 'ls' } });
  assert.equal(blocked.status, 2);

  // Extract list file path from U3 guidance and perform the 3-step U4 read-only chain through the real U3 shell hook.
  const u4 = readU4Bundle(root, pub2.number, 'claude', 'orch-e2e');
  assert.ok(u4, 'installPack must prepare U4 bundle for known transitioning session');
  assert.match(blocked.stderr, new RegExp(u4.list.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for (const [idx, step] of [['tu-r1', u4.list.file], ['tu-r2', u4.rules[0].file], ['tu-r3', u4.role.file]].entries()) {
    const [tid, file] = step;
    const allow = runShellU3({ hook_event_name: 'PreToolUse', session_id: 'orch-e2e', cwd: product, transcript_path: orchJournal, tool_name: 'Read', tool_use_id: tid, tool_input: { file_path: file } });
    assert.equal(allow.status, 0, 'U4 step ' + idx + ': ' + allow.stderr);
    appendJournal(orchJournal, [
      { type: 'assistant', sessionId: 'orch-e2e', cwd: product, timestamp: new Date().toISOString(), message: { model: 'parent', content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: file } }] } },
      { type: 'user', sessionId: 'orch-e2e', cwd: product, timestamp: new Date().toISOString(), toolUseResult: { file: { filePath: file, content: fs.readFileSync(file, 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } },
    ]);
  }
  recordAdoption({ root, publication: pub2, profile: 'claude', claudeId: 'orch-e2e', journalFile: orchJournal });
  appendJournal(orchJournal, [
    { type: 'assistant', sessionId: 'orch-e2e', cwd: product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '<!-- linear:status:quiet -->' }] } },
  ]);

  // After installer records adoption, real /bin/sh U3 hook allows Bash AND U10 CLI from OLD v1.1.0 pack resolves NEW v1.2.0 pack!
  assert.equal(runShellU3({ hook_event_name: 'PreToolUse', session_id: 'orch-e2e', cwd: product, transcript_path: orchJournal, tool_name: 'Bash', tool_use_id: 'tu-b1', tool_input: { command: 'ls' } }).status, 0);
  // Keep v1.1.0 folder around for U10 old-pack invocation check (copy from rel-1.1.0 if replaced).
  if (!fs.existsSync(v11Pack)) fs.cpSync(releases['v1.1.0'].folder, v11Pack, { recursive: true, verbatimSymlinks: true });
  writeSessionFile(claude, 98765001, { sessionId: 'orch-e2e', cwd: product, procStart: 'Sun Dec 13 10:00:00 2026', version: '2.1.300' });
  const selectedFromOld = execFileSync(process.execPath, [path.join(v11Pack, 'scripts/workbench-install.mjs')], {
    cwd: product,
    env: { ...env, CLAUDE_CONFIG_DIR: claude, CLAUDE_SESSION_ID: 'orch-e2e', NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(home)).href },
    encoding: 'utf8',
    timeout: 20_000,
  }).trim();
  assert.equal(selectedFromOld, v12Pack);

  // Also verify MONO-1056 end-to-end on real installed pub2: a chat started BEFORE v1.2.0 as an ordinary chat
  // that invokes Skill(mono:orchestrate) AFTER install (no U4 bundle) gets a clear fresh-chat path in both
  // workbench-install.mjs (U10) and workbench.mjs (instead of dead-end «нет обычного файла, подготовленного до старта сессии»).
  const savedStubSession = fs.readFileSync(path.join(claude, 'sessions/98765001.json'), 'utf8');
  writeSessionFile(claude, 98765001, { sessionId: 'late-orch-e2e', cwd: product, procStart: 'Sun Dec 13 10:00:00 2026', version: '2.1.300' });
  writeJournal(claude, product, 'late-orch-e2e', [
    { type: 'user', sessionId: 'late-orch-e2e', cwd: product, timestamp: beforeUpgrade, message: { content: 'сделай обычную задачу' } },
    { type: 'assistant', sessionId: 'late-orch-e2e', cwd: product, timestamp: new Date().toISOString(), message: { model: 'parent', content: [{ type: 'tool_use', id: 'tu-late-sk', name: 'Skill', input: { skill: 'mono:orchestrate' } }] } },
  ]);
  try {
    const lateInstallRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/workbench-install.mjs')], {
      cwd: product,
      env: { ...env, CLAUDE_CONFIG_DIR: claude, CLAUDE_SESSION_ID: 'late-orch-e2e', NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(home)).href },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.notEqual(lateInstallRes.status, 0);
    assert.match(lateInstallRes.stderr, /после публикации 2.*1\.2\.0/u);
    assert.match(lateInstallRes.stderr, /откройте новый чат/u);
    const lateWbRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/workbench.mjs'), 'product'], {
      cwd: product,
      env: { ...env, CLAUDE_CONFIG_DIR: claude, CLAUDE_SESSION_ID: 'late-orch-e2e', NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(home)).href },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.notEqual(lateWbRes.status, 0);
    assert.match(lateWbRes.stderr, /после публикации 2.*1\.2\.0/u);
    assert.match(lateWbRes.stderr, /откройте новый чат/u);
    assert.doesNotMatch(lateWbRes.stderr, /подготовленного до старта сессии/u);
  } finally {
    fs.writeFileSync(path.join(claude, 'sessions/98765001.json'), savedStubSession);
  }

  // 3. Failing upgrade to v1.3.0 rolls back cleanly as a NEW publication N+1 (number 3, v1.2.0) and preserves foreign settings.
  atomicJson(path.join(tmp, 'fault.json'), { failRef: 'v1.3.0' });
  const r3 = await runInstall('v1.3.0');
  assert.equal(r3.outcome, 'rolled-back', JSON.stringify(r3));
  const pubAfterRollback = readPublication(root, { home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfterRollback.number, 3);
  assert.equal(pubAfterRollback.isRollback, true);
  assert.equal(pubAfterRollback.version, '1.2.0');
  assert.equal(pubAfterRollback.ready, true);
  assert.equal(hasValidAdoption({ root, publication: pubAfterRollback, profile: 'claude', claudeId: 'orch-e2e', journalFile: orchJournal }), false, 'prior adoption for pub 2 must be invalidated after rollback pub 3');
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).customKey, 'keep-foreign');

  // 4. Regression checks for Astra round-1 blockers #1, #2, #3, #7 on the live installed v1.2.0 tree:
  // #1: Fresh orchestrator started strictly > readyAt passes U10 CLI WITHOUT adoption.
  const afterReadySec = Math.ceil((Date.parse(pubAfterRollback.readyAt) + 5000) / 1000) * 1000;
  const freshDate = new Date(afterReadySec);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad2 = n => String(n).padStart(2, '0');
  const freshLstart = `${days[freshDate.getUTCDay()]} ${months[freshDate.getUTCMonth()]} ${String(freshDate.getUTCDate()).padStart(2, ' ')} ${pad2(freshDate.getUTCHours())}:${pad2(freshDate.getUTCMinutes())}:${pad2(freshDate.getUTCSeconds())} ${freshDate.getUTCFullYear()}`;
  const freshIso = freshDate.toISOString();
  const freshStub = path.join(tmp, 'fresh-stub.mjs');
  fs.writeFileSync(freshStub, fs.readFileSync(workerProcessStub(home), 'utf8').replaceAll('Sun Dec 13 10:00:00 2026', freshLstart));
  writeSessionFile(claude, 98765001, { sessionId: 'orch-fresh-u10', cwd: product, procStart: freshLstart, version: '2.1.300' });
  writeJournal(claude, product, 'orch-fresh-u10', [
    { type: 'user', sessionId: 'orch-fresh-u10', cwd: product, timestamp: freshIso, message: { content: 'веди проекты Mono' } },
  ]);
  const selectedFresh = execFileSync(process.execPath, [path.join(v12Pack, 'scripts/workbench-install.mjs')], {
    cwd: product,
    env: { ...env, CLAUDE_CONFIG_DIR: claude, NODE_OPTIONS: '--import=' + pathToFileURL(freshStub).href },
    encoding: 'utf8',
    timeout: 20_000,
  }).trim();
  assert.equal(selectedFresh, v12Pack, 'fresh orchestrator must pass U10 without adoption');

  // #2: Ordinary active chat open during install is NOT added to knownOrchestrators and is NOT blocked by U3.
  writeSessionFile(claude, process.pid, { sessionId: 'ordinary-live-chat', cwd: product, procStart: Date.parse(beforeUpgrade), version: '2.1.300' });
  const ordJournal = writeJournal(claude, product, 'ordinary-live-chat', [
    { type: 'user', sessionId: 'ordinary-live-chat', cwd: product, timestamp: beforeUpgrade, message: { content: 'Почини верстку кнопки' } },
  ]);
  const discovered = discoverKnownSessionIds({ profiles: [{ name: 'claude', dir: claude }], monoRoot: root });
  assert.equal(discovered.includes('ordinary-live-chat'), false, 'ordinary live chat must not enter knownOrchestrators');
  const ordVerdict = evaluateBoundary({
    root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work', expectedSid: 'ordinary-live-chat', home, checkAlive: false,
  }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'ordinary-live-chat', cwd: product, transcript_path: ordJournal, tool_name: 'Bash', tool_use_id: 'tu-ord-1', tool_input: { command: 'ls' } }));
  assert.equal(ordVerdict.allow, true);
  assert.equal(ordVerdict.outOfScope, true);

  // Round-2 #2: Even if an ordinary chat ID was already present in publication.knownOrchestrators,
  // a readable non-orchestrator journal MUST keep it outOfScope and unblocked!
  const pubWithOrd = { ...pubAfterRollback, knownOrchestrators: [...pubAfterRollback.knownOrchestrators, 'ordinary-live-chat'] };
  const clsOrdListed = classifySession({ home, claudeId: 'ordinary-live-chat', profile: 'claude', journalFile: ordJournal, workPublication: pubWithOrd });
  assert.equal(clsOrdListed.role.inScope, false, 'readable ordinary journal must override knownOrchestrators');
  const pubFileWork = publicationPath(root);
  const savedWorkPubRaw = fs.readFileSync(pubFileWork, 'utf8');
  atomicJson(pubFileWork, pubWithOrd);
  try {
    const ordListedVerdict = evaluateBoundary({
      root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work', expectedSid: 'ordinary-live-chat', home, checkAlive: false,
    }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'ordinary-live-chat', cwd: product, transcript_path: ordJournal, tool_name: 'Bash', tool_use_id: 'tu-ord-2', tool_input: { command: 'ls' } }));
    assert.equal(ordListedVerdict.allow, true);
    assert.equal(ordListedVerdict.outOfScope, true);
  } finally {
    fs.writeFileSync(pubFileWork, savedWorkPubRaw);
  }

  // Round-2 #1: U25 acceptance session started AFTER candidate-2 readyAt but BEFORE work readyAt
  // MUST be treated as transitioning on the work release (refused Bash in U3 and refused work pack in U10 until U4 adoption)!
  const u25Root = probeRootFor(home, 'u25cand');
  reserveTestSession(root, { workbenchId: 'wb-u25-1', claudeId: 'cl-u25-1', profile: 'claude', purpose: 'acceptance', root: u25Root });
  const u25Ready = { mode: 'probe', label: 'u25cand', version: '1.1.0', packRoot: v11Pack, packRoots: { claude: v11Pack }, products: [], connectors: {} };
  const u25Manifest = writeProbeManifest(u25Root, {
    schema: 1, label: 'u25cand', product: 'mono-agent-workflow', profiles: ['claude'],
    target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
    sessions: [{ claudeId: 'cl-u25-1', workbenchId: 'wb-u25-1', profile: 'claude', purpose: 'acceptance' }],
  });
  atomicJson(path.join(u25Root, 'workbench/ready.json'), u25Ready);
  const candReadyAt = new Date(Date.parse(pubAfterRollback.readyAt) - 60_000).toISOString();
  const chatBetweenMs = Date.parse(pubAfterRollback.readyAt) - 30_000; // > candReadyAt, < work readyAt!
  const chatBetweenIso = new Date(chatBetweenMs).toISOString();
  preparePublication({
    root: u25Root, home, mode: 'probe', probeLabel: 'u25cand', ready: u25Ready,
    readyBytes: fs.readFileSync(path.join(u25Root, 'workbench/ready.json'), 'utf8'),
    manifestSha256: u25Manifest.sha256, monoRoot: root, previousPublication: null,
  });
  markPublicationReady({ root: u25Root, home, mode: 'probe', readyAt: candReadyAt });
  writeSessionFile(claude, process.pid, { sessionId: 'cl-u25-1', cwd: product, procStart: chatBetweenMs, version: '2.1.300' });
  const u25Journal = writeJournal(claude, product, 'cl-u25-1', [
    { type: 'user', sessionId: 'cl-u25-1', cwd: product, timestamp: chatBetweenIso, message: { content: 'веди проекты Mono' } },
  ]);
  const u25U3 = evaluateBoundary({
    root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work', expectedSid: 'cl-u25-1', home, checkAlive: false,
  }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-u25-1', cwd: product, transcript_path: u25Journal, tool_name: 'Bash', tool_use_id: 'tu-u25-1', tool_input: { command: 'ls' } }));
  assert.equal(u25U3.allow, false, 'U25 session fresh on candidate but older than work release must NOT bypass work U3');
  const betweenDate = new Date(Math.floor(chatBetweenMs / 1000) * 1000);
  const betweenLstart = `${days[betweenDate.getUTCDay()]} ${months[betweenDate.getUTCMonth()]} ${String(betweenDate.getUTCDate()).padStart(2, ' ')} ${pad2(betweenDate.getUTCHours())}:${pad2(betweenDate.getUTCMinutes())}:${pad2(betweenDate.getUTCSeconds())} ${betweenDate.getUTCFullYear()}`;
  const betweenStub = path.join(tmp, 'between-stub.mjs');
  fs.writeFileSync(betweenStub, fs.readFileSync(workerProcessStub(home), 'utf8').replaceAll('Sun Dec 13 10:00:00 2026', betweenLstart));
  writeSessionFile(claude, 98765001, { sessionId: 'cl-u25-1', cwd: product, procStart: betweenLstart, version: '2.1.300' });
  const u25U10 = spawnSync(process.execPath, [path.join(v12Pack, 'scripts/workbench-install.mjs')], {
    cwd: product,
    env: { ...env, CLAUDE_CONFIG_DIR: claude, NODE_OPTIONS: '--import=' + pathToFileURL(betweenStub).href },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.notEqual(u25U10.status, 0, 'U25 session fresh on candidate but older than work release must NOT bypass work U10');
  fs.rmSync(u25Root, { recursive: true, force: true });

  // #7: Adopt rollback pub #3, then register Antigravity — readySha256 and Claude adoption stay valid!
  const u4Rb = readU4Bundle(root, pubAfterRollback.number, 'claude', 'orch-e2e');
  assert.ok(u4Rb, 'U4 bundle must exist for rollback publication 3');
  const rbReads = [u4Rb.list.file, ...u4Rb.rules.map(r => r.file), u4Rb.role.file];
  for (let i = 0; i < rbReads.length; i++) {
    const tid = `tu-rb3-${i}`;
    appendJournal(orchJournal, [
      { type: 'assistant', sessionId: 'orch-e2e', cwd: product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: rbReads[i] } }] } },
      { type: 'user', sessionId: 'orch-e2e', cwd: product, timestamp: new Date().toISOString(), toolUseResult: { file: { filePath: rbReads[i], content: fs.readFileSync(rbReads[i], 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } },
    ]);
  }
  recordAdoption({ root, publication: pubAfterRollback, profile: 'claude', claudeId: 'orch-e2e', journalFile: orchJournal });

  const agyDir = antigravityPackDir(home);
  fs.cpSync(releases['v1.2.0'].folder, agyDir, { recursive: true, verbatimSymlinks: true });
  const expectedTreeEntries = JSON.parse(fs.readFileSync(path.join(root, 'landing/install/v1.2.0.progress.json'), 'utf8')).workbench.release.tree;
  const expectedObj = { version: '1.2.0', sha: releases['v1.2.0'].sha, tree: new Map(expectedTreeEntries), algorithm: 'sha256' };
  atomicJson(path.join(agyDir, AGY_INSTALL_METADATA), {
    version: '1.2.0', tag: 'v1.2.0', revision: releases['v1.2.0'].sha, digest: agyTreeDigest(agyDir),
  });
  const pubShaBeforeAgy = readPublication(root, { home, mode: 'work', allowLegacyPub0: false }).readySha256;
  const agyUpdated = await registerAntigravityPackRoot({ root, home, expected: expectedObj, pluginDir: agyDir });
  assert.ok(agyUpdated?.packRoots?.antigravity, 'Antigravity packRoot registered');
  const pubAfterAgy = readPublication(root, { home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfterAgy.readySha256, pubShaBeforeAgy, 'Antigravity registration must not invalidate Claude readySha256');
  assert.equal(hasValidAdoption({ root, publication: pubAfterAgy, profile: 'claude', claudeId: 'orch-e2e', journalFile: orchJournal }), true,
    'existing Claude adoption must remain valid after Antigravity registration');

  // #3: Test chat WITHOUT CLAUDE_SESSION_ID in env (resolved via currentSession string) is isolated from work pack!
  reserveTestSession(root, { workbenchId: 'wb-noenv-1', claudeId: 'cl-noenv-1', profile: 'claude', purpose: 'probe', root: null });
  writeSessionFile(claude, 98765001, { sessionId: 'cl-noenv-1', cwd: product, procStart: freshLstart, version: '2.1.300' });
  const noEnvRes = spawnSync(process.execPath, [path.join(v12Pack, 'scripts/workbench-install.mjs')], {
    cwd: product,
    env: { ...env, CLAUDE_CONFIG_DIR: claude, NODE_OPTIONS: '--import=' + pathToFileURL(freshStub).href },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.notEqual(noEnvRes.status, 0, 'test session without CLAUDE_SESSION_ID must not select work pack');
});

test('Probe root isolation (blockers #4, #5, #6): work boundary untouched, re-publish increments number, retarget syncs hooks & U4', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  writePub0Install(monoRoot, claude, depot, '0.75.1');
  installBoundaryScript(monoRoot, import.meta.dirname);
  const workBoundaryFile = path.join(monoRoot, 'hooks/workbench-boundary.mjs');
  const workBoundaryMarker = '// work-boundary-sentinel\n';
  fs.appendFileSync(workBoundaryFile, workBoundaryMarker);
  const workBoundaryBefore = fs.readFileSync(workBoundaryFile, 'utf8');

  const prodRoot = path.join(home, 'Mono');
  fs.mkdirSync(path.join(prodRoot, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodRoot });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git'], { cwd: prodRoot });
  atomicJson(path.join(prodRoot, '.agents/mono-workflow.config.json'), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  execFileSync('git', ['add', '.'], { cwd: prodRoot });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: prodRoot });
  const anchor = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prodRoot, encoding: 'utf8' }).trim();
  const regFile = path.join(home, 'probe-reg.json');
  atomicJson(regFile, [{
    product: 'mono-agent-workflow', productRoot: prodRoot, repository: 'darkdepot/mono', anchor, copies: [],
    teamName: 'Mono', teamKey: 'MONO', teamId: '5042d156-099a-4bcd-8880-447b1dea2ebe', workspace: 'darkdepot',
    probe: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
  }]);

  const r1 = probeRootFor(home, 'c1'), r2 = probeRootFor(home, 'c2');
  reserveTestSession(monoRoot, { workbenchId: 'wb-rt-1', claudeId: 'cl-rt-1', profile: 'claude', purpose: 'acceptance', root: r1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-rt-2', claudeId: 'cl-rt-2', profile: 'claude', purpose: 'probe', root: r2 });

  const p1a = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'c1', packRoot: REPO_ROOT,
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [{ claudeId: 'cl-rt-1', workbenchId: 'wb-rt-1', profile: 'claude', purpose: 'acceptance' }],
    },
  });
  // #4: Preparing candidate probe root NEVER overwrites workRoot/hooks/workbench-boundary.mjs!
  assert.equal(fs.readFileSync(workBoundaryFile, 'utf8'), workBoundaryBefore);
  assert.ok(fs.existsSync(path.join(r1, 'hooks/workbench-boundary.mjs')));

  // #5: Re-publishing in the same labeled probe root increments publication number cleanly!
  const p1b = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'c1', packRoot: REPO_ROOT,
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [{ claudeId: 'cl-rt-1', workbenchId: 'wb-rt-1', profile: 'claude', purpose: 'acceptance' }],
    },
  });
  assert.equal(p1a.publication.number, 1);
  assert.equal(p1b.publication.number, 2);
  assert.equal(readPublication(r1, { home, mode: 'probe', allowLegacyPub0: false }).number, 2);

  // Prepare second probe root c2.
  const p2 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'c2', packRoot: REPO_ROOT,
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [{ claudeId: 'cl-rt-2', workbenchId: 'wb-rt-2', profile: 'claude', purpose: 'probe' }],
    },
  });
  assert.equal(p2.publication.number, 1);

  // #6 (including Round-2 without --from-root): Retarget cl-rt-1 from prepared c1 -> prepared c2
  // WITHOUT specifying fromRoot still trims c1's manifest, syncs BOTH U3 hooks & manifestSha256, and prepares U4 in c2!
  retargetTestSession(monoRoot, { claudeId: 'cl-rt-1', toRoot: r2, home });
  const settingsAfter = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  const c1Hook = settingsAfter.hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'probe:c1'));
  const c2Hook = settingsAfter.hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'probe:c2'));
  assert.ok(c1Hook && c2Hook);
  const oldIso = new Date(Date.now() - 20_000).toISOString();
  writeSessionFile(claude, process.pid, { sessionId: 'cl-rt-1', cwd: prodRoot, procStart: Date.parse(oldIso), version: '2.1.300' });
  const rtJournal = writeJournal(claude, prodRoot, 'cl-rt-1', [
    { type: 'user', sessionId: 'cl-rt-1', cwd: prodRoot, timestamp: oldIso, message: { content: 'веди проекты Mono' } },
  ]);
  const u4InC2 = readU4Bundle(r2, p2.publication.number, 'claude', 'cl-rt-1');
  assert.ok(u4InC2, 'retarget must prepare U4 bundle in destination ready probe root');
  // Old hook c1 must let cl-rt-1 pass silently (exit 0); new hook c2 must allow U4 Read(list) and block Bash with c2's list path!
  const c1Check = spawnSync('/bin/sh', ['-c', c1Hook.hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-rt-1', cwd: prodRoot, transcript_path: rtJournal, tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: u4InC2.list.file } }),
    encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claude },
  });
  assert.equal(c1Check.status, 0, 'old probe hook must not block retargeted session: ' + c1Check.stderr);
  const c2Read = spawnSync('/bin/sh', ['-c', c2Hook.hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-rt-1', cwd: prodRoot, transcript_path: rtJournal, tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: u4InC2.list.file } }),
    encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claude },
  });
  assert.equal(c2Read.status, 0, 'new probe hook must allow U4 list Read: ' + c2Read.stderr);
  const c2Bash = spawnSync('/bin/sh', ['-c', c2Hook.hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-rt-1', cwd: prodRoot, transcript_path: rtJournal, tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'ls' } }),
    encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claude },
  });
  assert.equal(c2Bash.status, 2);
  assert.match(c2Bash.stderr, new RegExp(u4InC2.list.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'c1' });
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'c2' });
  assert.equal(fs.readdirSync(path.join(claude, 'agents')).length, 0, 'cleanup removes roles from all re-publications');
});

test('MONO-1056: post-install orchestrator without U4 bundle and broken/post-read U4 states give clear paths without weakening U3/U4', t => {
  const { home, monoRoot, depot } = makeTempHome(t);
  const packDepot = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono/0.75.9'), '0.75.9');
  const ready = {
    version: '0.75.9',
    mode: 'work',
    packRoots: { 'claude-depot': packDepot },
    connectors: { 'claude-depot': { linear: 'linear' } },
  };
  const readyFile = path.join(monoRoot, 'workbench/ready.json');
  atomicJson(readyFile, ready);
  installBoundaryScript(monoRoot, path.join(REPO_ROOT, 'scripts'));

  const readyAt = '2026-12-21T10:00:00.000Z';
  const beforeReadyIso = '2026-12-21T05:51:09.000Z';
  const afterReadyIso = '2026-12-21T10:15:00.000Z';
  preparePublication({
    root: monoRoot,
    home,
    mode: 'work',
    ready,
    readyBytes: fs.readFileSync(readyFile, 'utf8'),
    packSha256: 'e'.repeat(40),
    monoRoot,
    previousPublication: null,
    knownOrchestrators: ['orch-with-u4'],
    selectedAt: '2026-12-21T09:59:30.000Z',
  });
  const pub = markPublicationReady({ root: monoRoot, home, mode: 'work', readyAt });
  const u4 = prepareU4Bundle({
    root: monoRoot,
    publication: pub,
    profile: 'claude-depot',
    claudeId: 'orch-with-u4',
    ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'],
  });

  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });

  // 1. Chat that started BEFORE readyAt as non-orchestrator and invoked Skill(mono:orchestrate) AFTER readyAt (no U4 bundle!).
  writeSessionFile(depot, process.pid, { sessionId: 'late-orch', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const lateJournal = writeJournal(depot, cwd, 'late-orch', [
    { type: 'user', sessionId: 'late-orch', cwd, timestamp: beforeReadyIso, message: { content: 'сделай обычную задачу' } },
    { type: 'assistant', sessionId: 'late-orch', cwd, timestamp: afterReadyIso, message: { model: 'parent', content: [{ type: 'tool_use', id: 'tu-sk', name: 'Skill', input: { skill: 'mono:orchestrate' } }] } },
  ]);

  const lateVerdict = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude-depot', configDir: depot, mode: 'work',
    expectedSid: 'late-orch', home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'late-orch', cwd, transcript_path: lateJournal,
    tool_name: 'Bash', tool_use_id: 'tu-late-bash', tool_input: { command: 'ls' },
  }));
  assert.equal(lateVerdict.allow, false);
  assert.equal(lateVerdict.noU4Bundle, true);
  assert.equal(lateVerdict.listFile, undefined);
  assert.match(lateVerdict.reason, /после публикации 1.*0\.75\.9/u);
  assert.match(lateVerdict.reason, /откройте новый чат/u);
  assert.ok(lateVerdict.guidance && !lateVerdict.guidance.includes('переход продолжится сам'));

  // CLI boundary hook prints actionable fresh-chat guidance (not dead-end «ещё не подготовлен» / «переход продолжится сам»).
  const cliNoBundle = spawnSync(process.execPath, [
    path.join(monoRoot, 'hooks/workbench-boundary.mjs'),
    '--root', monoRoot, '--mono-root', monoRoot, '--profile', 'claude-depot',
    '--config-dir', depot, '--mode', 'work', '--expected-sid', 'late-orch',
  ], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: 'late-orch', cwd, transcript_path: lateJournal,
      tool_name: 'Bash', tool_use_id: 'tu-late-cli', tool_input: { command: 'ls' },
    }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: depot },
  });
  assert.equal(cliNoBundle.status, 2);
  assert.match(cliNoBundle.stderr, /откройте новый чат/u);
  assert.doesNotMatch(cliNoBundle.stderr, /переход продолжится сам|ещё не подготовлен/u);

  // recordAdoption also explains the post-install orchestrator fresh-chat path when U4 is missing.
  assert.throws(
    () => recordAdoption({ root: monoRoot, publication: pub, profile: 'claude-depot', claudeId: 'late-orch', journalFile: lateJournal }),
    /нет подготовленного списка U4.*откройте новый чат/u,
  );

  // 2. Broken U4 chain stays refused in evaluateBoundary and explains fresh-chat recovery instead of re-reading list.md.
  writeSessionFile(depot, 77701, { sessionId: 'orch-with-u4', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const u4Journal = writeJournal(depot, cwd, 'orch-with-u4', [
    { type: 'user', sessionId: 'orch-with-u4', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
  ]);
  const readAllClean = (jf, sid, bundle) => {
    const files = [bundle.list.file, ...bundle.rules.map(r => r.file), bundle.role.file];
    for (let i = 0; i < files.length; i++) {
      const id = `tu-clean-${sid}-${i}`;
      appendJournal(jf, [
        { type: 'assistant', sessionId: sid, cwd, timestamp: '2026-12-21T10:01:00.000Z', message: { model: 'parent', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: files[i] } }] } },
        { type: 'user', sessionId: sid, cwd, timestamp: '2026-12-21T10:01:01.000Z', toolUseResult: { file: { filePath: files[i], content: fs.readFileSync(files[i], 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } },
      ]);
    }
  };
  readAllClean(u4Journal, 'orch-with-u4', u4);
  // Clean 3 reads done, no active collecting op -> collectionClosed refusal (still allow: false!).
  const closedVerdict = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude-depot', configDir: depot, mode: 'work',
    expectedSid: 'orch-with-u4', home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'orch-with-u4', cwd, transcript_path: u4Journal,
    tool_name: 'Bash', tool_use_id: 'tu-after-closed', tool_input: { command: 'ls' },
  }));
  assert.equal(closedVerdict.allow, false);
  assert.equal(closedVerdict.collectionClosed, true);
  assert.match(closedVerdict.reason, /откройте новый чат|снаружи/u);

  // While operation.json is open in collecting -> awaitingRecord refusal with quiet-wait guidance.
  atomicJson(path.join(monoRoot, 'workbench/operation.json'), {
    id: 'op-col-1', open: true, phase: 'collecting', collected: false, holdU3: false,
    readyAt, publicationNumber: pub.number,
  });
  const waitVerdict = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude-depot', configDir: depot, mode: 'work',
    expectedSid: 'orch-with-u4', home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'orch-with-u4', cwd, transcript_path: u4Journal,
    tool_name: 'Bash', tool_use_id: 'tu-after-open', tool_input: { command: 'ls' },
  }));
  assert.equal(waitVerdict.allow, false);
  assert.equal(waitVerdict.awaitingRecord, true);
  assert.equal(waitVerdict.guidance, undefined, 'awaitingRecord keeps default U3 quiet-wait guidance');

  // Broken U4 chain -> chainFailed refusal directing fresh chat (no listFile loop).
  const u4Broken = prepareU4Bundle({
    root: monoRoot, publication: pub, profile: 'claude-depot', claudeId: 'orch-chain-broken',
    ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'],
  });
  writeSessionFile(depot, 77702, { sessionId: 'orch-chain-broken', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const brokenJournal = writeJournal(depot, cwd, 'orch-chain-broken', [
    { type: 'user', sessionId: 'orch-chain-broken', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'orch-chain-broken', cwd, timestamp: '2026-12-21T10:01:00.000Z', message: { model: 'parent', content: [
      { type: 'tool_use', id: 'tu-b1', name: 'Read', input: { file_path: u4Broken.list.file } },
      { type: 'tool_use', id: 'tu-b2', name: 'Bash', input: { command: 'ls' } },
    ] } },
    { type: 'user', sessionId: 'orch-chain-broken', cwd, timestamp: '2026-12-21T10:01:01.000Z', toolUseResult: { file: { filePath: u4Broken.list.file, content: fs.readFileSync(u4Broken.list.file, 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-b1', content: 'ok' }] } },
  ]);
  const brokenVerdict = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude-depot', configDir: depot, mode: 'work',
    expectedSid: 'orch-chain-broken', home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'orch-chain-broken', cwd, transcript_path: brokenJournal,
    tool_name: 'Bash', tool_use_id: 'tu-b3', tool_input: { command: 'ls' },
  }));
  assert.equal(brokenVerdict.allow, false);
  assert.equal(brokenVerdict.chainFailed, true);
  assert.equal(brokenVerdict.listFile, undefined);
  assert.match(brokenVerdict.reason, /нарушена.*откройте новый чат/u);
  assert.ok(brokenVerdict.guidance && !brokenVerdict.guidance.includes('переход продолжится сам'));

  // explainMissingAdoption directly covers no-u4-bundle and needs-reads consistently for install/workbench guards.
  const diagNoU4 = explainMissingAdoption({ root: monoRoot, publication: pub, profile: 'claude-depot', claudeId: 'late-orch', journalFile: lateJournal });
  assert.equal(diagNoU4.kind, 'no-u4-bundle');
  assert.match(diagNoU4.reason, /откройте новый чат/u);
});
