import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';

test('the fixture root inside the checkout is a *.noindex folder Spotlight skips', () => {
  const root = path.dirname(process.env.HOME);
  assert.equal(path.dirname(process.env.TMPDIR), root);
  if (path.basename(path.dirname(root)) !== '.worktrees') return; // verification temp or another OS
  assert.match(path.basename(root), /^v.+\.noindex$/);
});
