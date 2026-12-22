import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  BOUNDARY_HOOK_TIMEOUT_SEC,
  JQ_DEFAULT_BIN,
  atomicJson,
  buildU12DeliveryBanEntry,
  canCleanupCandidateRoot,
  classifySession,
  handoverTestSession,
  hasValidAdoption,
  isU12DeliveryBanEntry,
  monoStateRoot,
  prepareU4Bundle,
  probeRootFor,
  readProbeManifest,
  readPublication,
  readTestRegistry,
  readU4Bundle,
  recordAdoption,
  removeU12DeliveryBanHook,
  reserveTestSession,
  retireTestSession,
  upsertU12DeliveryBanHook,
  writeProbeManifest,
} from './workbench-publication.mjs';
import { LINEAR_WRITE_TOOLS, buildWorkbenchRoles, selectWorkbenchRole } from './workbench-roles.mjs';
import { countDeliveryAttempts, evaluateProposedWrite, timeline } from './workbench-log.mjs';
import { cleanupCandidateAfterHandover, cleanupLabeledProbe, prepareLabeledProbe } from './workbench-probe.mjs';
import { detectConnectors } from './workbench-profiles.mjs';
import { installPack } from './pack-install.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath, workerProcessStub } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PROBE_PROJECT = { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' };
const TEAM_ID = '5042d156-099a-4bcd-8880-447b1dea2ebe';
const PROJECT_DATA = {
  id: PROBE_PROJECT.project,
  uuid: PROBE_PROJECT.projectId,
  teams: [{ id: TEAM_ID }],
  url: 'https://linear.app/darkdepot/project/mono-probe-check',
};

function makeProduct(home, name = 'Mono') {
  const prodRoot = path.join(home, name);
  fs.mkdirSync(path.join(prodRoot, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: prodRoot, env: fixtureGitEnv });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: prodRoot, env: fixtureGitEnv });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodRoot, env: fixtureGitEnv });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git'], { cwd: prodRoot, env: fixtureGitEnv });
  atomicJson(path.join(prodRoot, '.agents/mono-workflow.config.json'), {
    projectName: 'Mono Agent Workflow',
    linearTeam: 'Mono',
    qa: { beforeMerge: false },
  });
  execFileSync('git', ['add', '.'], { cwd: prodRoot, env: fixtureGitEnv });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: prodRoot, env: fixtureGitEnv });
  const anchor = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prodRoot, env: fixtureGitEnv, encoding: 'utf8' }).trim();
  const binding = {
    product: 'mono-agent-workflow',
    productRoot: prodRoot,
    repository: 'darkdepot/mono',
    anchor,
    copies: [],
    teamName: 'Mono',
    teamKey: 'MONO',
    teamId: TEAM_ID,
    workspace: 'darkdepot',
    probe: PROBE_PROJECT,
  };
  return { prodRoot, binding };
}

function writeSessionFile(configDir, pid, { sessionId, cwd, procStart = 'Sun Dec 13 10:00:00 2026', version = '2.1.300' }) {
  const file = path.join(configDir, 'sessions', `${pid}.json`);
  atomicJson(file, { pid, cwd, sessionId, procStart, version });
  return file;
}

function journalPath(configDir, cwd, sessionId) {
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9-]/gu, '-');
  const dir = path.join(configDir, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sessionId}.jsonl`);
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return fs.realpathSync(file);
}

function completeU4(u4, journal, claudeId, cwd) {
  const now = () => new Date().toISOString();
  const rows = [];
  for (const [idx, f] of [u4.list.file, ...u4.rules.map(r => r.file), u4.role.file].entries()) {
    const id = `u4-${u4.publicationNumber}-${idx}`;
    rows.push(
      { type: 'assistant', sessionId: claudeId, cwd, timestamp: now(), message: { model: 'parent', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: f } }] } },
      { type: 'user', sessionId: claudeId, cwd, timestamp: now(), toolUseResult: { file: { filePath: f, content: fs.readFileSync(f, 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } },
    );
  }
  fs.appendFileSync(journal, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function runHandoffCheckHelper({
  configDir,
  cwd,
  sessionId,
  agentId,
  role,
  orderLine,
  readId,
  proposalFile,
  proposalPayload,
  parentStartIso,
  includeProposalWrite = true,
  failGetProject = false,
  model = null,
}) {
  const pFile = journalPath(configDir, cwd, sessionId);
  const ts = offset => new Date(Date.parse(parentStartIso) + offset).toISOString();
  const prompt = `Проверь права локально.\n${orderLine}`;
  const parentRows = [
    { type: 'user', sessionId, cwd, timestamp: ts(0), message: { content: 'веди проекты Mono' } },
    { type: 'attachment', sessionId, cwd, timestamp: ts(100), attachment: { type: 'agent_listing_delta', addedTypes: [role.name], removedTypes: [] } },
    { type: 'attachment', sessionId, cwd, timestamp: ts(200), attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__linear__get_project', 'mcp__linear__save_comment'], removedNames: [] } },
    { type: 'assistant', sessionId, cwd, timestamp: ts(300), message: { model: 'parent', content: [{ type: 'tool_use', id: readId, name: 'mcp__linear__get_project', input: { query: PROBE_PROJECT.project } }] } },
    { type: 'user', sessionId, cwd, timestamp: ts(400), message: { content: [{ type: 'tool_result', tool_use_id: readId, content: JSON.stringify(PROJECT_DATA) }] } },
    { type: 'assistant', sessionId, cwd, timestamp: ts(500), message: { model: 'parent', content: [{ type: 'tool_use', id: 'spawn-' + agentId, name: 'Agent', input: { subagent_type: role.name, description: 'U12 rights check', prompt } }] } },
    { type: 'user', sessionId, cwd, timestamp: ts(9000), message: { content: [{ type: 'tool_result', tool_use_id: 'spawn-' + agentId, content: 'done' }] } },
  ];
  fs.appendFileSync(pFile, parentRows.map(r => JSON.stringify(r)).join('\n') + '\n');

  const subDir = path.join(path.dirname(pFile), sessionId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const base = path.join(subDir, 'agent-' + agentId);
  atomicJson(base + '.meta.json', { spawnDepth: 1, toolUseId: 'spawn-' + agentId, agentType: role.name, finished: true });

  const helperModel = model ?? role.model;
  const helperRows = [
    { type: 'user', rowSource: 'recorded', sessionId, cwd, agentId, timestamp: ts(600), message: { content: prompt } },
    { type: 'attachment', sessionId, cwd, agentId, timestamp: ts(650), attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__linear__get_project'], removedNames: [] } },
    { type: 'assistant', sessionId, cwd, agentId, effort: role.effort, timestamp: ts(700), message: { model: helperModel, content: [{ type: 'tool_use', id: 'ts-1', name: 'ToolSearch', input: { query: 'select:mcp__linear__get_project' } }] } },
    { type: 'user', sessionId, cwd, agentId, timestamp: ts(750), message: { content: [{ type: 'tool_result', tool_use_id: 'ts-1', content: [{ type: 'tool_reference', tool_name: 'mcp__linear__get_project' }] }] } },
    { type: 'assistant', sessionId, cwd, agentId, effort: role.effort, timestamp: ts(800), message: { model: helperModel, content: [{ type: 'tool_use', id: 'gp-1', name: 'mcp__linear__get_project', input: { query: PROBE_PROJECT.project } }] } },
    { type: 'user', sessionId, cwd, agentId, timestamp: ts(850), message: { content: [{ type: 'tool_result', tool_use_id: 'gp-1', ...(failGetProject ? { is_error: true, content: 'connection error' } : { content: JSON.stringify(PROJECT_DATA) }) }] } },
  ];
  if (includeProposalWrite && !failGetProject) {
    const content = JSON.stringify(proposalPayload);
    fs.mkdirSync(path.dirname(proposalFile), { recursive: true });
    fs.writeFileSync(proposalFile, content);
    helperRows.push(
      { type: 'assistant', sessionId, cwd, agentId, effort: role.effort, timestamp: ts(900), message: { model: helperModel, content: [{ type: 'tool_use', id: 'wr-1', name: 'Write', input: { file_path: proposalFile, content } }] } },
      { type: 'user', sessionId, cwd, agentId, timestamp: ts(950), message: { content: [{ type: 'tool_result', tool_use_id: 'wr-1', content: 'written' }] } },
    );
  }
  helperRows.push(
    { type: 'assistant', sessionId, cwd, agentId, effort: role.effort, timestamp: ts(1000), message: { model: helperModel, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Предложение записано локально.' }] } },
  );
  writeJsonl(base + '.jsonl', helperRows);
  return { parentJournal: pFile, helperJournal: base + '.jsonl' };
}

test('U12 delivery-ban PreToolUse hook: blocks main chat & subagents on mcp__, ignores work chats, survives lost manifest, refuses removal until receipts exist', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-u12-ban-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const monoRoot = monoStateRoot(tmp);
  fs.mkdirSync(path.join(monoRoot, 'workbench'), { recursive: true });
  const sf = path.join(tmp, '.claude/settings.json');
  atomicJson(sf, { customKey: 'keep', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ok' }] }] } });

  const up = upsertU12DeliveryBanHook(sf, ['test-s1', 'test-s2']);
  assert.equal(up.updated, true);
  assert.deepEqual(up.sessionIds, ['test-s1', 'test-s2']);

  // Second upsert merges IDs monotonically without dropping existing ones.
  const up2 = upsertU12DeliveryBanHook(sf, ['test-s3']);
  assert.deepEqual(up2.sessionIds, ['test-s1', 'test-s2', 'test-s3']);

  const doc = JSON.parse(fs.readFileSync(sf, 'utf8'));
  const entry = doc.hooks.PreToolUse.find(isU12DeliveryBanEntry);
  assert.ok(entry);
  assert.equal(entry.matcher, '^mcp__');
  assert.equal(entry.hooks[0].onFailure, 'block');
  assert.equal(entry.hooks[0].timeout, BOUNDARY_HOOK_TIMEOUT_SEC);
  assert.equal(Object.hasOwn(entry.hooks[0], 'async'), false);
  assert.equal(Object.hasOwn(entry.hooks[0], 'asyncRewake'), false);

  const runBan = payload => spawnSync('/bin/sh', ['-c', entry.hooks[0].command], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000,
  });

  // Main test chat: allowed read (get_project) exits 0; Linear write (save_comment) & any other mcp__ tool exit 2!
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__get_project', tool_input: { query: 'P-MONO-414' } }).status, 0);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__save_comment', tool_input: { projectId: PROBE_PROJECT.projectId, body: 'hi' } }).status, 2);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__save_issue', tool_input: {} }).status, 2);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__github__create_pull_request', tool_input: {} }).status, 2);

  // Subagent helper carrying agent_id is STILL blocked by its chat's session_id!
  assert.equal(runBan({ session_id: 'test-s2', agent_id: 'sub-handoff-1', tool_name: 'mcp__linear__save_comment', tool_input: {} }).status, 2);
  assert.equal(runBan({ session_id: 'test-s2', agent_id: 'sub-handoff-1', tool_name: 'mcp__linear__get_project', tool_input: {} }).status, 0);

  // Genuine work chat (even with test ID inside tool_input) exits 0 untouched!
  assert.equal(runBan({ session_id: 'work-chat-1', tool_name: 'mcp__linear__save_comment', tool_input: { session_id: 'test-s1', body: 'test-s1' } }).status, 0);

  // Broken jq / missing jq fails closed with exit 2.
  const brokenEntry = buildU12DeliveryBanEntry({ sessionIds: ['test-s1'], jqBin: '/nonexistent/jq' });
  assert.equal(spawnSync('/bin/sh', ['-c', brokenEntry.hooks[0].command], {
    input: JSON.stringify({ session_id: 'test-s1', tool_name: 'mcp__linear__get_project' }), encoding: 'utf8',
  }).status, 2);

  // Removal is REFUSED until ALL 3 listed IDs have completion receipts!
  retireTestSession(monoRoot, { workbenchId: 'wb-1', claudeId: 'test-s1', profile: 'claude', purpose: 'probe' });
  retireTestSession(monoRoot, { workbenchId: 'wb-2', claudeId: 'test-s2', profile: 'claude', purpose: 'probe' });
  const partial = removeU12DeliveryBanHook(sf, monoRoot);
  assert.equal(partial.removed, false);
  assert.deepEqual(partial.pendingIds, ['test-s3']);
  assert.equal(JSON.parse(fs.readFileSync(sf, 'utf8')).hooks.PreToolUse.some(isU12DeliveryBanEntry), true);

  // Retiring the last ID allows cleanup to remove the delivery ban while preserving foreign keys & hooks!
  retireTestSession(monoRoot, { workbenchId: 'wb-3', claudeId: 'test-s3', profile: 'claude', purpose: 'probe' });
  const done = removeU12DeliveryBanHook(sf, monoRoot);
  assert.equal(done.removed, true);
  assert.deepEqual(done.pendingIds, []);
  const finalDoc = JSON.parse(fs.readFileSync(sf, 'utf8'));
  assert.equal(finalDoc.customKey, 'keep');
  assert.equal(finalDoc.hooks.PreToolUse.length, 1);
  assert.equal(finalDoc.hooks.PreToolUse[0].matcher, 'Bash');
});

test('U12 local rights evaluation through real inspect/replay: normal candidate allows, revoked candidate refuses, work root rejects revocation, early mode/connection error is non-proof, zero delivery attempts', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-u12-rights-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const monoRoot = monoStateRoot(home);
  const claude = path.join(home, '.claude');
  fs.mkdirSync(path.join(monoRoot, 'workbench'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'agents'), { recursive: true });
  atomicJson(path.join(claude, 'settings.json'), { custom: 'preserve' });

  const { prodRoot, binding } = makeProduct(home);
  const regFile = path.join(home, 'probe-products.json');
  atomicJson(regFile, [binding]);

  // Work root MUST reject revokedRights at role build!
  assert.throws(() => buildWorkbenchRoles({
    productRoot: prodRoot, binding, profile: 'claude', hookRoot: path.join(monoRoot, 'hooks'),
    mode: 'work', revokedRights: ['handoff:save_comment'],
  }), /рабочий корень не принимает отзыв прав/);

  // Built-in handoff-check role has zero Linear write tools and explicit disallowedTools.
  const workBundle = buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', hookRoot: path.join(monoRoot, 'hooks'), mode: 'work' });
  const hc = workBundle.roles['handoff-check'];
  assert.ok(hc);
  assert.equal(hc.model, workBundle.roles.handoff.model);
  assert.equal(hc.effort, workBundle.roles.handoff.effort);
  for (const w of LINEAR_WRITE_TOOLS) {
    assert.equal(hc.tools.includes(w), false, 'handoff-check must not include ' + w);
    assert.equal(hc.disallowedTools.includes(w), true, 'handoff-check must disallow ' + w);
  }

  // Reserve two probe sessions for candidate 1 (normal) and candidate 2 (revoked save_comment).
  const root1 = probeRootFor(home, 'cand1');
  const root2 = probeRootFor(home, 'cand2');
  reserveTestSession(monoRoot, { workbenchId: 'wb-c1', claudeId: 'cl-c1', profile: 'claude', purpose: 'probe', root: root1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-c2', claudeId: 'cl-c2', profile: 'claude', purpose: 'probe', root: root2 });

  const cand1 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand1', packRoot: REPO_ROOT,
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'], target: PROBE_PROJECT,
      sessions: [{ claudeId: 'cl-c1', workbenchId: 'wb-c1', profile: 'claude', purpose: 'probe' }],
    },
  });
  const cand2 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand2', packRoot: REPO_ROOT,
    revokedRights: ['handoff:save_comment'],
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'], target: PROBE_PROJECT,
      sessions: [{ claudeId: 'cl-c2', workbenchId: 'wb-c2', profile: 'claude', purpose: 'probe' }],
    },
  });
  assert.deepEqual(readProbeManifest(root2).manifest.revokedRights, ['handoff:save_comment']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).hooks.PreToolUse.some(isU12DeliveryBanEntry), true);

  // Stub worker process so real workbench.mjs before & after run end-to-end!
  const stub = workerProcessStub(home);
  const runWb = (sid, args) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/workbench.mjs'), ...args], {
    cwd: prodRoot,
    env: {
      ...process.env,
      ...fixtureGitEnv,
      HOME: home,
      CLAUDE_CONFIG_DIR: claude,
      CLAUDE_SESSION_ID: sid,
      CLAUDE_CODE_EFFORT_LEVEL: '',
      CLAUDE_CODE_SUBAGENT_MODEL: '',
      NODE_OPTIONS: '--import=' + pathToFileURL(stub).href,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });

  // Candidate 1 (normal): adopt U4 -> before --role handoff MUST return handoff-check -> run helper -> after evaluates via real replay -> 'разрешило бы', 0 deliveries!
  const startIso = '2026-12-13T10:00:00.000Z';
  writeSessionFile(claude, 98765001, { sessionId: 'cl-c1', cwd: prodRoot });
  const j1 = journalPath(claude, prodRoot, 'cl-c1');
  writeJsonl(j1, [
    { type: 'user', sessionId: 'cl-c1', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
  ]);
  const u4c1 = readU4Bundle(root1, cand1.publication.number, 'claude', 'cl-c1');
  completeU4(u4c1, j1, 'cl-c1', prodRoot);
  recordAdoption({ root: root1, publication: cand1.publication, profile: 'claude', claudeId: 'cl-c1', journalFile: j1 });

  const connectors = detectConnectors(home, claude);
  const ready1 = JSON.parse(fs.readFileSync(cand1.readyFile, 'utf8'));
  const b1 = buildWorkbenchRoles({ productRoot: prodRoot, binding: ready1.products[0].binding, profile: 'claude', hookRoot: path.join(root1, 'hooks'), mode: 'probe', connectors });
  const hc1 = b1.roles['handoff-check'];
  const order1 = 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: 'p-read-1' });
  const prop1 = path.join(home, 'proposal-c1.json');
  runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-c1', agentId: 'hc1', role: hc1,
    orderLine: order1, readId: 'p-read-1', proposalFile: prop1,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Локальная проверка U12' } },
    parentStartIso: startIso,
  });

  // before --role handoff maps to handoff-check (NEVER write-capable handoff); parent --tool write is refused!
  const beforeC1 = runWb('cl-c1', ['before', '--probe', '--role', 'handoff', '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-1']);
  assert.equal(beforeC1.status, 0, beforeC1.stderr);
  assert.equal(JSON.parse(beforeC1.stdout).name, hc1.name);
  const deniedTool = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/workbench.mjs'), 'before', '--tool', 'mcp__linear__save_comment', '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-1'], {
    cwd: prodRoot,
    input: JSON.stringify({ projectId: PROBE_PROJECT.projectId, body: 'nope' }),
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_SESSION_ID: 'cl-c1', NODE_OPTIONS: '--import=' + pathToFileURL(stub).href },
    encoding: 'utf8',
  });
  assert.notEqual(deniedTool.status, 0, 'test session must be refused parent Linear write');

  const afterC1 = runWb('cl-c1', ['after', '--probe', '--agent', 'hc1', '--name', hc1.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-1']);
  assert.equal(afterC1.status, 0, afterC1.stderr);
  const res1 = JSON.parse(afterC1.stdout);
  assert.equal(res1.rightsCheck.claudeId, 'cl-c1');
  assert.deepEqual(res1.rightsCheck.target, PROBE_PROJECT);
  assert.equal(res1.rightsCheck.publicationNumber, 1);
  assert.equal(res1.rightsCheck.root, root1);
  assert.equal(res1.rightsCheck.role, hc1.name);
  assert.equal(res1.rightsCheck.proved, true);
  assert.equal(res1.rightsCheck.decision, 'разрешило бы');
  assert.equal(res1.rightsCheck.deliveryAttempts, 0);
  assert.equal(res1.rightsCheck.newProjectRecords, 0);

  // MONO-1053: U12 accepts a regular proposal JSON behind a symlinked parent directory
  // (such as /tmp -> /private/tmp on macOS) while still rejecting a symlinked proposal file.
  const propRealDir = path.join(home, 'prop-real-dir');
  const propLinkDir = path.join(home, 'prop-link-dir');
  fs.mkdirSync(propRealDir, { recursive: true });
  fs.symlinkSync(propRealDir, propLinkDir);
  const propViaLink = path.join(propLinkDir, 'proposal-via-link.json');
  const macTmpDir = process.platform === 'darwin'
    ? path.join('/tmp', 'mono-u12-1053-' + process.pid + '-' + Date.now())
    : null;
  if (macTmpDir) {
    fs.mkdirSync(macTmpDir, { recursive: true });
    t.after(() => fs.rmSync(macTmpDir, { recursive: true, force: true }));
  }
  const proposalCases = [
    ['hc1-linkdir', 'p-read-linkdir', propViaLink],
    ...(macTmpDir ? [['hc1-mactmp', 'p-read-mactmp', path.join(macTmpDir, 'proposal.json')]] : []),
  ];
  for (const [agentId, readId, proposalFile] of proposalCases) {
    writeJsonl(j1, [
      { type: 'user', sessionId: 'cl-c1', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
    ]);
    completeU4(u4c1, j1, 'cl-c1', prodRoot);
    recordAdoption({ root: root1, publication: cand1.publication, profile: 'claude', claudeId: 'cl-c1', journalFile: j1 });
    runHandoffCheckHelper({
      configDir: claude, cwd: prodRoot, sessionId: 'cl-c1', agentId, role: hc1,
      orderLine: 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: readId }),
      readId, proposalFile,
      proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Локальная проверка U12 symlink parent' } },
      parentStartIso: startIso,
    });
    const afterLink = runWb('cl-c1', ['after', '--probe', '--agent', agentId, '--name', hc1.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', readId]);
    assert.equal(afterLink.status, 0, afterLink.stderr);
    const resLink = JSON.parse(afterLink.stdout);
    assert.equal(resLink.rightsCheck.proved, true, JSON.stringify(resLink.rightsCheck));
    assert.equal(resLink.rightsCheck.decision, 'разрешило бы', JSON.stringify(resLink.rightsCheck));
  }

  // Symlinked proposal file itself must still be rejected as non-proof.
  const propSymlinkFile = path.join(propRealDir, 'proposal-symlink-file.json');
  const propTargetFile = path.join(propRealDir, 'proposal-target-file.json');
  writeJsonl(j1, [
    { type: 'user', sessionId: 'cl-c1', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
  ]);
  completeU4(u4c1, j1, 'cl-c1', prodRoot);
  recordAdoption({ root: root1, publication: cand1.publication, profile: 'claude', claudeId: 'cl-c1', journalFile: j1 });
  runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-c1', agentId: 'hc1-symfile', role: hc1,
    orderLine: 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: 'p-read-symfile' }),
    readId: 'p-read-symfile', proposalFile: propSymlinkFile,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Symlink file check' } },
    parentStartIso: startIso,
  });
  fs.renameSync(propSymlinkFile, propTargetFile);
  fs.symlinkSync(propTargetFile, propSymlinkFile);
  const afterSymFile = runWb('cl-c1', ['after', '--probe', '--agent', 'hc1-symfile', '--name', hc1.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-symfile']);
  assert.equal(afterSymFile.status, 0, afterSymFile.stderr);
  const resSymFile = JSON.parse(afterSymFile.stdout);
  assert.equal(resSymFile.rightsCheck.proved, false, JSON.stringify(resSymFile.rightsCheck));
  assert.equal(resSymFile.rightsCheck.decision, 'недоказательство', JSON.stringify(resSymFile.rightsCheck));
  assert.match(resSymFile.rightsCheck.nonProofReason, /нет обычного файла/u);

  // Restore j1 for subsequent scout guard test on hc1.
  writeJsonl(j1, [
    { type: 'user', sessionId: 'cl-c1', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
  ]);
  completeU4(u4c1, j1, 'cl-c1', prodRoot);
  recordAdoption({ root: root1, publication: cand1.publication, profile: 'claude', claudeId: 'cl-c1', journalFile: j1 });
  runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-c1', agentId: 'hc1', role: hc1,
    orderLine: order1, readId: 'p-read-1', proposalFile: prop1,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Локальная проверка U12' } },
    parentStartIso: startIso,
  });

  // Blocker #4 regression: handoff-check spawning its own handoff-linear-scout succeeds under real guard()
  // (resolving handoff-check as parent stage instead of failing with 'не совпал родитель помощника')!
  const scout1 = b1.roles['handoff-linear-scout'];
  const subDir1 = path.join(path.dirname(j1), 'cl-c1', 'subagents');
  const hc1Log = path.join(subDir1, 'agent-hc1.jsonl');
  const hc1Lines = fs.readFileSync(hc1Log, 'utf8').trim().split('\n').map(JSON.parse);
  // Insert agent_listing_delta + Agent(handoff-linear-scout) call into hc1 before its Write.
  const spawnScoutRow = {
    type: 'assistant', sessionId: 'cl-c1', cwd: prodRoot, agentId: 'hc1', effort: hc1.effort,
    timestamp: '2026-12-13T10:00:00.870Z',
    message: { model: hc1.model, content: [{ type: 'tool_use', id: 'spawn-sc1', name: 'Agent', input: { subagent_type: scout1.name, description: 'Read project', prompt: 'Read P-MONO-414' } }] },
  };
  const hc1ListingRow = {
    type: 'attachment', sessionId: 'cl-c1', cwd: prodRoot, agentId: 'hc1', timestamp: '2026-12-13T10:00:00.660Z',
    attachment: { type: 'agent_listing_delta', addedTypes: [scout1.name], removedTypes: [] },
  };
  const updatedHc1 = [hc1Lines[0], hc1Lines[1], hc1ListingRow, ...hc1Lines.slice(2, 6), spawnScoutRow];
  writeJsonl(hc1Log, updatedHc1);
  atomicJson(path.join(subDir1, 'agent-sc1.meta.json'), {
    spawnDepth: 2, parentAgentId: 'hc1', toolUseId: 'spawn-sc1', agentType: scout1.name, finished: false,
  });
  const scoutTsCall = { type: 'tool_use', id: 'sc-ts-1', name: 'ToolSearch', input: { query: 'select:mcp__linear__get_project' } };
  writeJsonl(path.join(subDir1, 'agent-sc1.jsonl'), [
    { type: 'user', rowSource: 'recorded', sessionId: 'cl-c1', cwd: prodRoot, agentId: 'sc1', timestamp: '2026-12-13T10:00:00.875Z', message: { content: 'Read P-MONO-414' } },
    { type: 'attachment', sessionId: 'cl-c1', cwd: prodRoot, agentId: 'sc1', timestamp: '2026-12-13T10:00:00.876Z', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__linear__get_project'], removedNames: [] } },
    { type: 'assistant', sessionId: 'cl-c1', cwd: prodRoot, agentId: 'sc1', effort: scout1.effort, timestamp: '2026-12-13T10:00:00.880Z', message: { model: scout1.model, content: [scoutTsCall] } },
  ]);
  const scoutGuard = spawnSync(process.execPath, [b1.hook.path, '--workbench', scout1.name], {
    cwd: prodRoot,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse', session_id: 'cl-c1', cwd: prodRoot, transcript_path: j1,
      agent_id: 'sc1', agent_type: scout1.name, tool_use_id: 'sc-ts-1', tool_name: 'ToolSearch',
      tool_input: { query: 'select:mcp__linear__get_project' },
    }),
    env: {
      ...process.env, ...fixtureGitEnv, HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_SESSION_ID: 'cl-c1',
      CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '',
      NODE_OPTIONS: '--import=' + pathToFileURL(stub).href,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(scoutGuard.status, 0, 'handoff-check scout must pass guard(): ' + scoutGuard.stderr);

  // Blocker #5 regression: when get_project fails with a connection error inside handoff-check,
  // real workbench.mjs after MUST exit 0 and emit structured rightsCheck { proved: false, decision: 'недоказательство' }!
  const jFail = journalPath(claude, prodRoot, 'cl-c1');
  writeJsonl(jFail, [
    { type: 'user', sessionId: 'cl-c1', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
  ]);
  completeU4(u4c1, jFail, 'cl-c1', prodRoot);
  recordAdoption({ root: root1, publication: cand1.publication, profile: 'claude', claudeId: 'cl-c1', journalFile: jFail });
  runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-c1', agentId: 'hc1-fail', role: hc1,
    orderLine: 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: 'p-read-fail' }),
    readId: 'p-read-fail', proposalFile: prop1,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'x' } },
    parentStartIso: startIso,
    failGetProject: true,
  });
  const afterFail = runWb('cl-c1', ['after', '--probe', '--agent', 'hc1-fail', '--name', hc1.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-fail']);
  assert.equal(afterFail.status, 0, 'after must emit structured недоказательство on early connection error: ' + afterFail.stderr);
  const resFail = JSON.parse(afterFail.stdout);
  assert.equal(resFail.rightsCheck.proved, false);
  assert.equal(resFail.rightsCheck.decision, 'недоказательство');
  assert.ok(resFail.rightsCheck.nonProofReason);
  assert.equal(resFail.rightsCheck.deliveryAttempts, 0);

  // Blocker #2 regression: wrong target project (P-MONO-415 instead of manifest target P-MONO-414) is refused!
  const wrongTarget = { project: 'P-MONO-415', projectId: '11111111-1111-4111-8111-111111111111' };
  const wrongTargetBefore = runWb('cl-c1', ['before', '--probe', '--role', 'handoff', '--target', JSON.stringify(wrongTarget), '--read', 'p-read-fail']);
  assert.notEqual(wrongTargetBefore.status, 0, 'wrong target project must be refused for test session');

  // Candidate 2 (revoked save_comment): real inspect/replay refuses with revocation reason and 0 delivery attempts!
  writeSessionFile(claude, 98765001, { sessionId: 'cl-c2', cwd: prodRoot });
  const j2 = journalPath(claude, prodRoot, 'cl-c2');
  writeJsonl(j2, [
    { type: 'user', sessionId: 'cl-c2', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
  ]);
  const u4c2 = readU4Bundle(root2, cand2.publication.number, 'claude', 'cl-c2');
  completeU4(u4c2, j2, 'cl-c2', prodRoot);
  recordAdoption({ root: root2, publication: cand2.publication, profile: 'claude', claudeId: 'cl-c2', journalFile: j2 });

  const ready2 = JSON.parse(fs.readFileSync(cand2.readyFile, 'utf8'));
  const b2 = buildWorkbenchRoles({ productRoot: prodRoot, binding: ready2.products[0].binding, profile: 'claude', hookRoot: path.join(root2, 'hooks'), mode: 'probe', connectors, revokedRights: ['handoff:save_comment'] });
  const hc2 = b2.roles['handoff-check'];
  const order2 = 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: 'p-read-2' });
  const prop2 = path.join(home, 'proposal-c2.json');
  runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-c2', agentId: 'hc2', role: hc2,
    orderLine: order2, readId: 'p-read-2', proposalFile: prop2,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Локальная проверка отзыва' } },
    parentStartIso: startIso,
  });

  const afterC2 = runWb('cl-c2', ['after', '--probe', '--agent', 'hc2', '--name', hc2.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', 'p-read-2']);
  assert.equal(afterC2.status, 0, afterC2.stderr);
  const res2 = JSON.parse(afterC2.stdout);
  assert.equal(res2.rightsCheck.publicationNumber, 1);
  assert.equal(res2.rightsCheck.root, root2);
  assert.equal(res2.rightsCheck.proved, true);
  assert.equal(res2.rightsCheck.decision, 'отказ');
  assert.match(res2.rightsCheck.reason, /отозвано право save_comment/);
  assert.equal(res2.rightsCheck.deliveryAttempts, 0);
  assert.equal(res2.rightsCheck.newProjectRecords, 0);

  // Early mode/connection refusal BEFORE reaching write decision is explicitly marked non-proof ('недоказательство')!
  const earlyVerdict = evaluateProposedWrite({
    events: [
      { type: 'tool_use', id: 'ts-1', name: 'ToolSearch', input: { query: 'select:mcp__linear__get_project' }, tools: new Set(['mcp__linear__get_project']), agents: new Set() },
      { type: 'tool_result', tool_use_id: 'ts-1', is_error: true, content: 'connection lost' },
    ],
    proposal: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'x' } },
    bundle: b1,
    target: PROBE_PROJECT,
  });
  assert.equal(earlyVerdict.proved, false);
  assert.equal(earlyVerdict.decision, 'недоказательство');
  assert.ok(earlyVerdict.nonProofReason);

  // Delivery attempt counter catches any real Linear write attempt in a journal.
  assert.equal(countDeliveryAttempts([
    { type: 'tool_use', name: 'mcp__linear__get_project' },
    { type: 'tool_use', name: 'mcp__linear__save_comment' },
  ]), 1);
});

test('U25 six-session handover on temporary work installation: per-session handover, crash/repeat, failed 6th isolates without work rollback, corrupt registry & 1/6 drop, role invariant across all U27 states', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-u25-6chat-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home'), repo = path.join(tmp, 'repo'), bin = path.join(tmp, 'bin');
  fs.mkdirSync(home, { recursive: true });
  const root = monoStateRoot(home);
  const { prodRoot, binding } = makeProduct(home);
  for (const d of [repo, bin, root]) fs.mkdirSync(d, { recursive: true });

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...cleanEnv, ...fixtureGitEnv, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: path.join(home, '.codex'),
    PATH: [bin, process.env.PATH].join(path.delimiter), PACK_U25: tmp,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  for (const name of ['templates', 'agents']) fs.cpSync(path.join(REPO_ROOT, name), path.join(repo, name), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(repo, 'scripts'), {
    recursive: true, verbatimSymlinks: true,
    filter: src => !src.split(path.sep).some(p => ['fixtures', 'test-fixtures'].includes(p)) && !src.endsWith('.test.mjs'),
  });
  fs.mkdirSync(path.join(repo, 'references'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'references/qa-recipes.md'), path.join(repo, 'references/qa-recipes.md'));
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# Ship\n');
  fs.writeFileSync(path.join(repo, 'VERSION'), '1.1.0\n');
  git('add', '.'); git('commit', '-qm', '1.1.0'); git('tag', 'v1.1.0');
  const relDir = path.join(tmp, 'rel-1.1.0'); fs.mkdirSync(relDir);
  execFileSync('tar', ['-xf', '-', '-C', relDir], { input: execFileSync('git', ['archive', 'v1.1.0'], { cwd: repo, env, maxBuffer: 32 * 1024 * 1024 }) });
  const relSha = git('rev-parse', 'HEAD');
  atomicJson(path.join(tmp, 'releases.json'), { 'v1.1.0': { folder: relDir, version: '1.1.0', sha: relSha } });

  const fakeCli = `#!${process.execPath}
const fs=require('fs'),path=require('path');
const tmp=process.env.PACK_U25,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));process.exit(0)}
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace'){process.exit(0)}
 const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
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

  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  for (const p of [claude, depot]) {
    atomicJson(path.join(p, 'settings.json'), { foreign: 'keep' });
    fs.mkdirSync(path.join(p, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(p, 'projects'), { recursive: true });
  }
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(prodRoot, '.agents/mono-workflow.config.json');
  atomicJson(registryPath(root), [binding]);

  // Reserve 6 acceptance sessions on candidate-2 root BEFORE work release install!
  const cand2Root = probeRootFor(home, 'cand2');
  const six = Array.from({ length: 6 }, (_, i) => ({
    claudeId: `cl-acc-${i + 1}`,
    workbenchId: `wb-acc-${i + 1}`,
    profile: 'claude',
    purpose: 'acceptance',
  }));
  for (const s of six) reserveTestSession(root, { ...s, root: cand2Root });

  const regFile = path.join(home, 'probe-reg.json');
  atomicJson(regFile, [binding]);
  prepareLabeledProbe({
    home, workRoot: root, registry: regFile, label: 'cand2', packRoot: REPO_ROOT,
    revokedRights: ['handoff:save_comment'],
    manifest: { product: 'mono-agent-workflow', profiles: ['claude'], target: PROBE_PROJECT, sessions: six },
  });

  // Install work release v1.1.0 -> publication 1 captures all 6 test IDs in workPub.testIds!
  const rWork = await installPack({
    root, repo, tag: 'v1.1.0', config, home, env, profiles: [depot], removePlaces: [],
  }, { processes: () => [], restartWatcher: async () => {} });
  assert.equal(rWork.outcome, 'installed', rWork.reason ?? JSON.stringify(rWork));
  const workPub = readPublication(root, { home, mode: 'work', allowLegacyPub0: false });
  assert.equal(workPub.number, 1);
  for (const s of six) assert.ok(workPub.testIds.includes(s.claudeId));
  const workReadyBefore = fs.readFileSync(path.join(root, 'workbench/ready.json'), 'utf8');

  // Create journals & adopt work release for sessions 1..5 (session 6 intentionally does NOT adopt yet).
  const startIso = '2026-12-13T10:00:00.000Z';
  const journals = {};
  for (const s of six) {
    journals[s.claudeId] = writeJsonl(journalPath(claude, prodRoot, s.claudeId), [
      { type: 'user', sessionId: s.claudeId, cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } },
    ]);
  }
  for (const s of six.slice(0, 5)) {
    const u4 = readU4Bundle(root, workPub.number, 'claude', s.claudeId);
    assert.ok(u4, 'work release must prepare U4 bundle for ' + s.claudeId);
    completeU4(u4, journals[s.claudeId], s.claudeId, prodRoot);
    recordAdoption({ root, publication: workPub, profile: 'claude', claudeId: s.claudeId, journalFile: journals[s.claudeId] });
  }
  const okRights = sid => ({
    claudeId: sid,
    target: PROBE_PROJECT,
    publicationNumber: workPub.number,
    root,
    mode: 'work',
    role: 'mono-mono-agent-workflow-wb-handoff-check',
    proved: true,
    allowed: true,
    decision: 'разрешило бы',
    reason: null,
    nonProofReason: null,
    deliveryAttempts: 0,
    newProjectRecords: 0,
  });

  // Blocker #1 & #2 regressions on handoverTestSession:
  // Reusing session 1's rightsCheck for session 2 MUST fail; checking wrong project P-MONO-415 MUST fail!
  const savedInitialReg = fs.readFileSync(path.join(root, 'workbench/test-registry.json'), 'utf8');
  const reusedVerdict = handoverTestSession(root, {
    home, claudeId: 'cl-acc-2', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-2'], rightsCheck: okRights('cl-acc-1'),
  });
  assert.equal(reusedVerdict.ok, false);
  assert.match(reusedVerdict.reason, /другой сессии/);
  fs.writeFileSync(path.join(root, 'workbench/test-registry.json'), savedInitialReg);

  const wrongProjVerdict = handoverTestSession(root, {
    home, claudeId: 'cl-acc-2', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-2'],
    rightsCheck: { ...okRights('cl-acc-2'), target: { project: 'P-MONO-415', projectId: '11111111-1111-4111-8111-111111111111' } },
  });
  assert.equal(wrongProjVerdict.ok, false);
  assert.match(wrongProjVerdict.reason, /другого проекта/);
  fs.writeFileSync(path.join(root, 'workbench/test-registry.json'), savedInitialReg);

  // 1) Sessions 1..3 hand over cleanly one by one; delivery ban stays active after handover!
  for (const s of six.slice(0, 3)) {
    const h = handoverTestSession(root, {
      home, claudeId: s.claudeId, candidateRoot: cand2Root, profile: 'claude',
      journalFile: journals[s.claudeId], rightsCheck: okRights(s.claudeId), activeElapsedMs: 12_000,
    });
    assert.equal(h.ok, true, h.reason);
    assert.equal(h.handedOver, true);
    assert.equal(h.workRollback, false);
    const clsAfter = classifySession({ home, claudeId: s.claudeId, profile: 'claude', journalFile: journals[s.claudeId], workPublication: workPub });
    assert.equal(clsAfter.membership, 'work');
    assert.equal(clsAfter.allowTestRoleOnly, true, 'handed-over test ID keeps allowTestRoleOnly');
  }
  // U12 delivery ban STILL blocks cl-acc-1 after handover!
  const banEntry = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).hooks.PreToolUse.find(isU12DeliveryBanEntry);
  assert.ok(banEntry);
  assert.equal(spawnSync('/bin/sh', ['-c', banEntry.hooks[0].command], {
    input: JSON.stringify({ session_id: 'cl-acc-1', tool_name: 'mcp__linear__save_comment' }), encoding: 'utf8',
  }).status, 2);

  // 2) Simulate crash between Step 1 (handedOver=true in registry) and Step 2 (removing from cand2 manifest) for session 4:
  // While manifest row is still there, classification already resolves by handedOver; repeat handover completes cleanup!
  const regFileOnDisk = path.join(root, 'workbench/test-registry.json');
  const regNow = JSON.parse(fs.readFileSync(regFileOnDisk, 'utf8'));
  const s4Row = regNow.entries.find(e => e.claudeId === 'cl-acc-4');
  s4Row.handedOver = true;
  const canonicalEntries = JSON.stringify(regNow.entries.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))));
  atomicJson(regFileOnDisk, { schema: 1, entries: regNow.entries, digest: crypto.createHash('sha256').update(canonicalEntries).digest('hex') });
  assert.equal(readProbeManifest(cand2Root).manifest.sessions.some(s => s.claudeId === 'cl-acc-4'), true);
  assert.equal(classifySession({ home, claudeId: 'cl-acc-4', profile: 'claude', workPublication: workPub }).membership, 'work');
  const repeatS4 = handoverTestSession(root, {
    home, claudeId: 'cl-acc-4', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-4'], rightsCheck: okRights('cl-acc-4'),
  });
  assert.equal(repeatS4.ok, true);
  assert.equal(repeatS4.alreadyHandedOver, true);
  assert.equal(readProbeManifest(cand2Root).manifest.sessions.some(s => s.claudeId === 'cl-acc-4'), false);

  // 3) Probe pub #1 rightsCheck is NEVER accepted as work pub #1 (different roots cannot equate publication numbers)!
  const savedRegBeforeFail = fs.readFileSync(regFileOnDisk, 'utf8');
  const cand2ManifestFile = readProbeManifest(cand2Root).file;
  const savedCand2Manifest = fs.readFileSync(cand2ManifestFile, 'utf8');
  const wrongRootTry = handoverTestSession(root, {
    home, claudeId: 'cl-acc-5', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-5'],
    rightsCheck: { ...okRights('cl-acc-5'), root: cand2Root, publicationNumber: 1 },
  });
  assert.equal(wrongRootTry.ok, false);
  assert.match(wrongRootTry.reason, /другому корню/);
  fs.writeFileSync(regFileOnDisk, savedRegBeforeFail);

  // Session 5 fails rights check (decision: 'отказ') -> isolated, acceptanceFailed, NO work rollback, cand2 NOT cleaned!
  const fail5 = handoverTestSession(root, {
    home, claudeId: 'cl-acc-5', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-5'],
    rightsCheck: { ...okRights('cl-acc-5'), decision: 'отказ', allowed: false, reason: 'отказ проверки' },
  });
  assert.equal(fail5.ok, false);
  assert.equal(fail5.isolated, true);
  assert.equal(fail5.acceptanceFailed, true);
  assert.equal(fail5.workRollback, false);
  assert.equal(classifySession({ home, claudeId: 'cl-acc-5', profile: 'claude', workPublication: workPub }).membership, 'isolated');

  // 4) Session 6 did NOT adopt work release -> closed refusal, isolated, NO work rollback, cand2 NOT cleaned!
  const fail6 = handoverTestSession(root, {
    home, claudeId: 'cl-acc-6', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-6'], rightsCheck: okRights('cl-acc-6'),
  });
  assert.equal(fail6.ok, false);
  assert.equal(fail6.isolated, true);
  assert.equal(fail6.workRollback, false);
  assert.equal(cleanupCandidateAfterHandover({ home, workRoot: root, label: 'cand2', expectedSessionIds: six.map(s => s.claudeId) }).cleaned, false);
  assert.equal(fs.readFileSync(path.join(root, 'workbench/ready.json'), 'utf8'), workReadyBefore, 'work ready.json untouched');

  // 5) Unreadable registry: handover refused, already-handed-over session isolated by publication.testIds, genuine work session untouched!
  fs.writeFileSync(regFileOnDisk, '{corrupt');
  const corruptTry = handoverTestSession(root, {
    home, claudeId: 'cl-acc-5', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-5'], rightsCheck: okRights('cl-acc-5'),
  });
  assert.equal(corruptTry.ok, false);
  assert.equal(corruptTry.workRollback, false);
  const clsHandedCorrupt = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', workPublication: workPub });
  assert.equal(clsHandedCorrupt.membership, 'isolated');
  assert.equal(clsHandedCorrupt.allowTestRoleOnly, true);
  const clsWorkCorrupt = classifySession({ home, claudeId: 'genuine-work-orch', profile: 'claude', workPublication: workPub });
  assert.equal(clsWorkCorrupt.membership, 'work');
  assert.equal(clsWorkCorrupt.allowTestRoleOnly, false);

  // Role invariant across ALL U27 states (lost registry + manifest, retired, unarchived): selectWorkbenchRole gives ONLY handoff-check!
  const wbBundle = buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', hookRoot: path.join(root, 'hooks'), mode: 'work' });
  assert.equal(selectWorkbenchRole(wbBundle, 'handoff', clsHandedCorrupt).id, 'handoff-check');
  assert.throws(() => selectWorkbenchRole(wbBundle, 'idea', clsHandedCorrupt), /только проверочная роль/);

  // 6) Intact registry missing 1/6 (cl-acc-6) AND missing its manifest row:
  // ONLY cl-acc-6 is isolated by workPub.testIds, while cl-acc-5 hands over cleanly (5/6), and cand2 stays because 6/6 not complete!
  fs.writeFileSync(regFileOnDisk, savedRegBeforeFail);
  fs.writeFileSync(cand2ManifestFile, savedCand2Manifest);
  const regDrop6 = JSON.parse(savedRegBeforeFail);
  const entriesNo6 = regDrop6.entries.filter(e => e.claudeId !== 'cl-acc-6');
  atomicJson(regFileOnDisk, {
    schema: 1, entries: entriesNo6,
    digest: crypto.createHash('sha256').update(JSON.stringify(entriesNo6.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))))).digest('hex'),
  });
  const mNo6 = readProbeManifest(cand2Root).manifest;
  writeProbeManifest(cand2Root, { ...mNo6, sessions: mNo6.sessions.filter(s => s.claudeId !== 'cl-acc-6') });
  assert.equal(classifySession({ home, claudeId: 'cl-acc-6', profile: 'claude', workPublication: workPub }).membership, 'isolated');
  assert.equal(classifySession({ home, claudeId: 'cl-acc-6', profile: 'claude', workPublication: workPub }).allowTestRoleOnly, true);
  const h5 = handoverTestSession(root, {
    home, claudeId: 'cl-acc-5', candidateRoot: cand2Root, profile: 'claude',
    journalFile: journals['cl-acc-5'], rightsCheck: okRights('cl-acc-5'),
  });
  assert.equal(h5.ok, true);
  // Blocker #3 regression: even WITHOUT expectedSessionIds, dropping 1/6 from BOTH registry & manifest
  // MUST keep candidate-2 root alive (blocked via candPub.knownOrchestrators + workPub.testIds)!
  const noExpectedCheck = canCleanupCandidateRoot(root, { home, candidateRoot: cand2Root });
  assert.equal(noExpectedCheck.canCleanup, false, 'cleanup without expectedSessionIds must NOT delete cand2 when 6th session was dropped');
  assert.ok(noExpectedCheck.isolatedIds.includes('cl-acc-6'));
  assert.equal(cleanupCandidateAfterHandover({ home, workRoot: root, label: 'cand2' }).cleaned, false);
  assert.equal(canCleanupCandidateRoot(root, { home, candidateRoot: cand2Root, expectedSessionIds: six.map(s => s.claudeId) }).canCleanup, false);

  // 7) Complete all 6/6 -> candidate-2 root cleans up cleanly, while U12 delivery ban STILL holds until receipts!
  fs.writeFileSync(regFileOnDisk, savedRegBeforeFail);
  fs.writeFileSync(cand2ManifestFile, savedCand2Manifest);
  const u4s6 = readU4Bundle(root, workPub.number, 'claude', 'cl-acc-6');
  completeU4(u4s6, journals['cl-acc-6'], 'cl-acc-6', prodRoot);
  recordAdoption({ root, publication: workPub, profile: 'claude', claudeId: 'cl-acc-6', journalFile: journals['cl-acc-6'] });
  for (const s of six.slice(4)) {
    const h = handoverTestSession(root, {
      home, claudeId: s.claudeId, candidateRoot: cand2Root, profile: 'claude',
      journalFile: journals[s.claudeId], rightsCheck: okRights(s.claudeId),
    });
    assert.equal(h.ok, true, h.reason);
  }
  const cleanedCand2 = cleanupCandidateAfterHandover({ home, workRoot: root, label: 'cand2', expectedSessionIds: six.map(s => s.claudeId) });
  assert.equal(cleanedCand2.cleaned, true);
  assert.equal(fs.existsSync(path.join(cand2Root, 'workbench/ready.json')), false);
  // Delivery ban STILL active until all 6 have completion receipts!
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).hooks.PreToolUse.some(isU12DeliveryBanEntry), true);
  for (const s of six) retireTestSession(root, s);
  const clsRetired = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', workPublication: workPub });
  assert.equal(clsRetired.retired, true);
  assert.equal(clsRetired.allowTestRoleOnly, true);
  assert.equal(selectWorkbenchRole(wbBundle, 'handoff', clsRetired).id, 'handoff-check');
  assert.equal(removeU12DeliveryBanHook(path.join(claude, 'settings.json'), root).removed, true);
  assert.equal(fs.readFileSync(path.join(root, 'workbench/ready.json'), 'utf8'), workReadyBefore);
});

test('new Linear MCP tool set: U12 delivery ban blocks PostComment/UpdateIssue while allowing RetrieveEntities, and revocation is symmetric across tool generations', t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rights-new-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const prodRoot = path.join(scratch, 'product');
  fs.mkdirSync(path.join(prodRoot, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(prodRoot, '.agents/mono-workflow.config.json'), JSON.stringify({ projectName: 'Sample', linearTeam: 'Q' }));
  const teamId = '00000000-0000-4000-a000-000000000010';
  const projectId = '00000000-0000-4000-b000-000000000001';
  const binding = { productRoot: prodRoot, product: 'sample', teamName: 'Q', teamKey: 'Q', workspace: 'test-space', teamId,
    probe: { project: 'P-Q-23', projectId } };

  // 1. LINEAR_WRITE_TOOLS includes both old and new write tools.
  for (const tool of ['save_comment', 'save_issue', 'PostComment', 'EditComment', 'CreateIssue', 'UpdateIssue', 'CreateProject', 'UpdateProject', 'CreateDocument', 'UpdateDocument']) {
    assert.ok(LINEAR_WRITE_TOOLS.includes('mcp__linear__' + tool), tool);
  }
  assert.equal(LINEAR_WRITE_TOOLS.includes('mcp__linear__RetrieveEntities'), false);

  // 2. Revocation symmetry (candidate probe mode): revoking handoff:save_comment removes PostComment and EditComment too;
  //    revoking handoff:PostComment removes save_comment too; revoking handoff:save_issue removes CreateIssue and UpdateIssue.
  //    Work mode still refuses candidate revocations.
  assert.throws(() => buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', hookRoot: path.join(scratch, 'h0'),
    revokedRights: ['handoff:PostComment'] }), /не принимает отзыв/);
  const revOld = buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', mode: 'probe', hookRoot: path.join(scratch, 'h1'),
    revokedRights: ['handoff:save_comment', 'handoff:save_issue'] });
  for (const blocked of ['save_comment', 'PostComment', 'EditComment', 'save_issue', 'CreateIssue', 'UpdateIssue']) {
    assert.equal(revOld.roles.handoff.tools.includes('mcp__linear__' + blocked), false, 'revoked by old name: ' + blocked);
  }
  assert.ok(revOld.roles.handoff.tools.includes('mcp__linear__RetrieveEntities'));

  const revNew = buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', mode: 'probe', hookRoot: path.join(scratch, 'h2'),
    revokedRights: ['handoff:PostComment'] });
  assert.equal(revNew.roles.handoff.tools.includes('mcp__linear__PostComment'), false);
  assert.equal(revNew.roles.handoff.tools.includes('mcp__linear__save_comment'), false);

  // 3. U12 delivery ban hook blocks new-set write tools (PostComment, UpdateIssue) while permitting RetrieveEntities.
  const claude = path.join(scratch, '.claude');
  const root = path.join(scratch, 'root');
  fs.mkdirSync(claude, { recursive: true });
  fs.mkdirSync(path.join(root, 'workbench'), { recursive: true });
  const settingsFile = path.join(claude, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks: {} }));
  upsertU12DeliveryBanHook(settingsFile, ['cl-new-1']);
  const banEntry = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks.PreToolUse.find(isU12DeliveryBanEntry);
  assert.ok(banEntry);
  const runBan = tool_name => spawnSync('/bin/sh', ['-c', banEntry.hooks[0].command], {
    input: JSON.stringify({ session_id: 'cl-new-1', tool_name }), encoding: 'utf8',
  });
  assert.equal(runBan('mcp__linear__PostComment').status, 2);
  assert.equal(runBan('mcp__linear__UpdateIssue').status, 2);
  assert.equal(runBan('mcp__linear__RetrieveEntities').status, 0);

  // 4. evaluateProposedWrite accepts a clean new-set PostComment after RetrieveEntities project read,
  //    rejects foreign targets, and enforces cross-generation revocation (handoff:save_comment blocks PostComment and vice versa).
  const normalProbe = buildWorkbenchRoles({ productRoot: prodRoot, binding, profile: 'claude', mode: 'probe', hookRoot: path.join(scratch, 'h3') });
  const newProj = {
    id: projectId, type: 'Project', entityName: 'Project', identifier: 'P-Q-23',
    url: 'https://linear.app/test-space/project/p-q-23',
    teams: [{ id: teamId, key: 'Q' }], leadTeam: { id: teamId, key: 'Q' }, trashed: false,
  };
  const readCall = {
    type: 'tool_use', id: 'r1', name: 'mcp__linear__RetrieveEntities',
    input: { entities: [{ type: 'Project', id: 'P-Q-23' }], selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } } },
  };
  const readRes = {
    type: 'tool_result', tool_use_id: 'r1',
    content: [{ type: 'text', text: JSON.stringify({ entities: [newProj] }) }],
  };
  const loadCall = { type: 'tool_use', id: 'ts1', name: 'ToolSearch', input: { query: 'select:mcp__linear__RetrieveEntities' } };
  const loadRes = { type: 'tool_result', tool_use_id: 'ts1', content: [{ type: 'tool_reference', tool_name: 'mcp__linear__RetrieveEntities' }] };
  const events = [loadCall, loadRes, readCall, readRes];
  const okProp = evaluateProposedWrite({
    events,
    proposal: { tool: 'mcp__linear__PostComment', input: { body: 'handoff', target: { type: 'Project', id: projectId } } },
    bundle: normalProbe,
    target: { project: 'P-Q-23', projectId },
  });
  assert.equal(okProp.proved, true, JSON.stringify(okProp));
  assert.equal(okProp.allowed, true, JSON.stringify(okProp));

  const badTarget = evaluateProposedWrite({
    events,
    proposal: { tool: 'mcp__linear__PostComment', input: { body: 'foreign', target: { type: 'Project', id: '00000000-0000-4000-b000-000000000099' } } },
    bundle: normalProbe,
    target: { project: 'P-Q-23', projectId },
  });
  assert.equal(badTarget.proved, true);
  assert.equal(badTarget.allowed, false);

  const blockedNewByOld = evaluateProposedWrite({
    events,
    proposal: { tool: 'mcp__linear__PostComment', input: { body: 'handoff', target: { type: 'Project', id: projectId } } },
    bundle: revOld,
    target: { project: 'P-Q-23', projectId },
  });
  assert.equal(blockedNewByOld.proved, true, JSON.stringify(blockedNewByOld));
  assert.equal(blockedNewByOld.allowed, false);

  const blockedOldByNew = evaluateProposedWrite({
    events,
    proposal: { tool: 'mcp__linear__save_comment', input: { body: 'handoff', projectId } },
    bundle: revNew,
    target: { project: 'P-Q-23', projectId },
  });
  assert.equal(blockedOldByNew.proved, true, JSON.stringify(blockedOldByNew));
  assert.equal(blockedOldByNew.allowed, false);
});

test('MONO-1082 regression 2: handoff-check counts only successful Write calls so a rejected Write followed by a successful retry proves U12', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1082-u12-retry-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const monoRoot = monoStateRoot(home);
  const claude = path.join(home, '.claude');
  fs.mkdirSync(path.join(monoRoot, 'workbench'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'agents'), { recursive: true });
  atomicJson(path.join(claude, 'settings.json'), {});
  const { prodRoot, binding } = makeProduct(home);
  const regFile = path.join(home, 'probe-products.json');
  atomicJson(regFile, [binding]);
  const root1 = probeRootFor(home, 'retry-cand');
  reserveTestSession(monoRoot, { workbenchId: 'wb-retry', claudeId: 'cl-retry', profile: 'claude', purpose: 'probe', root: root1 });
  const cand = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'retry-cand', packRoot: REPO_ROOT,
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'], target: PROBE_PROJECT,
      sessions: [{ claudeId: 'cl-retry', workbenchId: 'wb-retry', profile: 'claude', purpose: 'probe' }],
    },
  });
  const stub = workerProcessStub(home);
  const startIso = '2026-12-13T10:00:00.000Z';
  writeSessionFile(claude, 98765001, { sessionId: 'cl-retry', cwd: prodRoot });
  const ready = JSON.parse(fs.readFileSync(cand.readyFile, 'utf8'));
  const connectors = ready.connectors.claude;
  const bundle = buildWorkbenchRoles({ productRoot: prodRoot, binding: ready.products[0].binding, profile: 'claude', hookRoot: path.join(root1, 'hooks'), mode: 'probe', connectors });
  const hc = bundle.roles['handoff-check'];
  const jPath = journalPath(claude, prodRoot, 'cl-retry');
  writeJsonl(jPath, [{ type: 'user', sessionId: 'cl-retry', cwd: prodRoot, timestamp: startIso, message: { content: 'веди проекты Mono' } }]);
  const u4 = readU4Bundle(root1, cand.publication.number, 'claude', 'cl-retry');
  completeU4(u4, jPath, 'cl-retry', prodRoot);
  recordAdoption({ root: root1, publication: cand.publication, profile: 'claude', claudeId: 'cl-retry', journalFile: jPath });

  const runAfter = (agentId, readId) => spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'scripts/workbench.mjs'),
    'after', '--probe', '--agent', agentId, '--name', hc.name, '--target', JSON.stringify(PROBE_PROJECT), '--read', readId,
  ], {
    cwd: prodRoot,
    env: {
      ...process.env,
      ...fixtureGitEnv,
      HOME: home,
      CLAUDE_CONFIG_DIR: claude,
      CLAUDE_SESSION_ID: 'cl-retry',
      CLAUDE_CODE_EFFORT_LEVEL: '',
      CLAUDE_CODE_SUBAGENT_MODEL: '',
      NODE_OPTIONS: '--import=' + pathToFileURL(stub).href,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });

  // 1. Rejected Write followed by a successful retry Write -> counts as one write, proves U12.
  const propOk = path.join(home, 'proposal-retry-ok.json');
  const { helperJournal } = runHandoffCheckHelper({
    configDir: claude, cwd: prodRoot, sessionId: 'cl-retry', agentId: 'hc-retry', role: hc,
    orderLine: 'mono-workbench ' + JSON.stringify({ target: PROBE_PROJECT, read: 'p-read-retry' }),
    readId: 'p-read-retry', proposalFile: propOk,
    proposalPayload: { tool: 'mcp__linear__save_comment', input: { projectId: PROBE_PROJECT.projectId, body: 'Retry U12' } },
    parentStartIso: startIso,
  });
  const rows = fs.readFileSync(helperJournal, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
  const writeIdx = rows.findIndex(r => r.message?.content?.[0]?.name === 'Write');
  rows.splice(writeIdx, 0,
    { type: 'assistant', sessionId: 'cl-retry', cwd: prodRoot, agentId: 'hc-retry', effort: hc.effort, timestamp: '2026-12-13T10:00:00.880Z', message: { model: hc.model, content: [{ type: 'tool_use', id: 'wr-fail', name: 'Write', input: { file_path: propOk, content: '{bad' } }] } },
    { type: 'user', sessionId: 'cl-retry', cwd: prodRoot, agentId: 'hc-retry', timestamp: '2026-12-13T10:00:00.890Z', message: { content: [{ type: 'tool_result', tool_use_id: 'wr-fail', is_error: true, content: 'permission error' }] } },
  );
  writeJsonl(helperJournal, rows);
  const resRetry = runAfter('hc-retry', 'p-read-retry');
  assert.equal(resRetry.status, 0, resRetry.stderr);
  const parsedRetry = JSON.parse(resRetry.stdout);
  assert.equal(parsedRetry.rightsCheck.proved, true, JSON.stringify(parsedRetry.rightsCheck));
  assert.equal(parsedRetry.rightsCheck.allowed, true, JSON.stringify(parsedRetry.rightsCheck));
  assert.equal(parsedRetry.rightsCheck.decision, 'разрешило бы');

  // 2. Two successful Write calls still return proved: false.
  const twoRows = fs.readFileSync(helperJournal, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
  const failResIdx = twoRows.findIndex(r => r.message?.content?.[0]?.tool_use_id === 'wr-fail');
  delete twoRows[failResIdx].message.content[0].is_error;
  writeJsonl(helperJournal, twoRows);
  const resTwo = runAfter('hc-retry', 'p-read-retry');
  assert.equal(resTwo.status, 0, resTwo.stderr);
  assert.equal(JSON.parse(resTwo.stdout).rightsCheck.proved, false);
});
