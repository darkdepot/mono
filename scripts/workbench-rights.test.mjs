import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BOUNDARY_HOOK_TIMEOUT_SEC,
  atomicJson,
  buildU12DeliveryBanEntry,
  isU12DeliveryBanEntry,
  monoStateRoot,
  removeU12DeliveryBanHook,
  retireTestSession,
  upsertU12DeliveryBanHook,
} from './workbench-publication.mjs';

const PROBE_PROJECT = { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' };
const PROJ_READ_INPUT = {
  entities: [{ type: 'Project', id: PROBE_PROJECT.project }],
  selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } },
};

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

  // Main test chat: allowed read (RetrieveEntities) exits 0; Linear write (PostComment) & any other mcp__ tool exit 2!
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__RetrieveEntities', tool_input: PROJ_READ_INPUT }).status, 0);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__PostComment', tool_input: { target: { type: 'Project', id: PROBE_PROJECT.projectId }, body: 'hi' } }).status, 2);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__linear__UpdateIssue', tool_input: {} }).status, 2);
  assert.equal(runBan({ session_id: 'test-s1', tool_name: 'mcp__github__create_pull_request', tool_input: {} }).status, 2);

  // Subagent helper carrying agent_id is STILL blocked by its chat's session_id!
  assert.equal(runBan({ session_id: 'test-s2', agent_id: 'sub-handoff-1', tool_name: 'mcp__linear__PostComment', tool_input: {} }).status, 2);
  assert.equal(runBan({ session_id: 'test-s2', agent_id: 'sub-handoff-1', tool_name: 'mcp__linear__RetrieveEntities', tool_input: {} }).status, 0);

  // Genuine work chat (even with test ID inside tool_input) exits 0 untouched!
  assert.equal(runBan({ session_id: 'work-chat-1', tool_name: 'mcp__linear__PostComment', tool_input: { session_id: 'test-s1', body: 'test-s1' } }).status, 0);

  // Broken jq / missing jq fails closed with exit 2.
  const brokenEntry = buildU12DeliveryBanEntry({ sessionIds: ['test-s1'], jqBin: '/nonexistent/jq' });
  assert.equal(spawnSync('/bin/sh', ['-c', brokenEntry.hooks[0].command], {
    input: JSON.stringify({ session_id: 'test-s1', tool_name: 'mcp__linear__RetrieveEntities' }), encoding: 'utf8',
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
