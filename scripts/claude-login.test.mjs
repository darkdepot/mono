import './test-fixtures/orphan-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeLoginFailure, keychainService } from './claude-login.mjs';

test('keychainService isolates CLAUDE_CONFIG_DIR profiles with NFC normalization', () => {
  assert.equal(keychainService({}), 'Claude Code-credentials');
  assert.equal(keychainService({ CLAUDE_CONFIG_DIR: '/x' }), 'Claude Code-credentials-' + 'b3d1db318671a024a7e4b433389f8820d6ca466e2cf700afc29f37ed64f2fa0d'.slice(0, 8));
  assert.equal(keychainService({ CLAUDE_CONFIG_DIR: '/profiles/café' }), keychainService({ CLAUDE_CONFIG_DIR: '/profiles/café' }));
  assert.notEqual(keychainService({ CLAUDE_CONFIG_DIR: '/profiles/x/' }), keychainService({ CLAUDE_CONFIG_DIR: '/profiles/x' }), 'no other normalization');
});

test('login failure signs come from CLI errors, never from the model answer', () => {
  const event = value => JSON.stringify(value);
  assert.equal(claudeLoginFailure({ stderr: 'OAuth access token has expired' }), true);
  assert.equal(claudeLoginFailure({ stdout: 'Not logged in · Please run /login' }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, result: 'Failed to authenticate. API Error: 401 {"type":"authentication_error"}' }) }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key' }] } }) }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'assistant', message: { content: [{ type: 'text', text: 'The handler returns 401 when the token has expired' }] } }) }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: false, result: 'HTTP 401 handling reviewed' }) }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, result: 'Overloaded' }), stderr: '' }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Not logged in · Please run /login'] }) }), true, 'CLI error arrays count');
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, errors: [{ type: 'authentication_error', message: 'expired' }] }) }), true);
  assert.equal(claudeLoginFailure({ stderr: "ENOENT: no such file or directory, open '/tmp/401/schema.json'" }), false, 'a bare 401 in a path is not a login failure');
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, errors: ['request 401 of 900 timed out'] }) }), false);
  assert.equal(claudeLoginFailure({ stderr: 'API Error: 401 Unauthorized' }), true);
});
