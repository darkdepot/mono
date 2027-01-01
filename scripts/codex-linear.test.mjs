import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { orchestrationTools, toolConfigWarning } from './settings.mjs';
import { configParseDeath } from './legacy-workers.mjs';

test('the pack MCP list is the default, extend adds names, and replace keeps Linear', () => {
  const defaults = ['linear', 'context7', 'exa', 'figma', 'wonder', 'paper', 'playwright'];
  const names = config => orchestrationTools(config).map(tool => tool.name);
  const legacy = { allow: ['context7', 'product_docs'] };
  assert.deepEqual(names(), defaults);
  assert.deepEqual(names({ orchestration: { codex: { mcpServers: legacy } } }), [...defaults, 'product_docs']);
  assert.deepEqual(names({ orchestration: { tools: legacy } }), [...defaults, 'product_docs']);
  const both = { orchestration: { codex: { mcpServers: legacy }, tools: { allow: ['other', 'linear', 'other'], mode: 'replace' } } };
  assert.deepEqual(names(both), ['linear', 'other']);
  assert.match(toolConfigWarning(both), /orchestration\.codex\.mcpServers.*orchestration\.tools/);
});

test('Codex config failures retain their diagnosis', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-config-death-')));
  const root = path.join(scratch, 'root'), issue = 'MONO-901', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, JSON.stringify({ type: 'mono.launch', issue, attempt: 1 }) + '\n');
    fs.writeFileSync(log.replace(/\.jsonl$/, '.stderr.log'), 'Error loading config.toml: invalid transport in `mcp_servers.linear`\n');
    assert.equal(configParseDeath(log), true);
    fs.appendFileSync(log, JSON.stringify({ type: 'thread.started', thread_id: 't' }) + '\n');
    assert.equal(configParseDeath(log), false, 'a worker that started did real work');
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
