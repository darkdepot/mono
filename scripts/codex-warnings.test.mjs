import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexTurnFailed } from './runtime.mjs';

// The two startup notices Codex 0.179.0 printed on every run on 23.12.2026 (MONO-1113).
const chronicleWarning = { type: 'item.completed', item: { id: 'item_0', type: 'error', severity: 'warning',
  message: 'Under-development features enabled: chronicle. Under-development features are incomplete and may behave unpredictably. To suppress this warning, set `suppress_unstable_features_warning = true` in /tmp/codex-home-code-review/config.toml.' } };
const marketplaceWarning = { type: 'item.completed', item: { id: 'item_2', type: 'error', severity: 'warning',
  message: 'Codex could not update marketplace `shop`: git ls-remote marketplace source failed with status exit status: 128: git@github.com: Permission denied (publickey).\r\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.' } };
const answer = '{"completed":true,"reviewedFiles":["scripts/greptile-ship.mjs"],"findings":[],"separateIssues":[],"simplifications":[]}';
const started = { type: 'thread.started', thread_id: '01a2a119-c65d-7bc0-ab84-bd25633ce574' };
const final = { type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text: answer } };
const completed = { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } };

test('MONO-1113: Codex warning items (chronicle, marketplace refresh) do not fail a completed turn', () => {
  const events = [started, chronicleWarning, { type: 'turn.started' }, marketplaceWarning, final, completed];
  assert.equal(codexTurnFailed(events), false);
});

test('MONO-1113: real Codex failures still fail the turn', () => {
  const errorItem = { type: 'item.completed', item: { id: 'item_3', type: 'error', message: 'stream disconnected' } };
  const failedTurn = { type: 'turn.failed', error: { message: 'Selected model is at capacity.' } };
  const topError = { type: 'error', message: 'Selected model is at capacity.' };
  for (const bad of [errorItem, failedTurn, topError]) {
    assert.equal(codexTurnFailed([chronicleWarning, bad]), true);
  }
});
