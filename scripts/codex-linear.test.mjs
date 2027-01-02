import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import { orchestrationTools, toolConfigWarning } from './settings.mjs';

test('MONO-1519: pack has no default MCP tools list, while legacy orchestration.tools and codex.mcpServers still parse', () => {
  const names = config => orchestrationTools(config).map(tool => tool.name);
  const legacy = { allow: ['context7', 'product_docs'] };
  assert.deepEqual(names(), []);
  assert.deepEqual(names({ orchestration: { codex: { mcpServers: legacy } } }), ['context7', 'product_docs']);
  assert.deepEqual(names({ orchestration: { tools: legacy } }), ['context7', 'product_docs']);
  const both = { orchestration: { codex: { mcpServers: legacy }, tools: { allow: ['other', 'linear', 'other'], mode: 'replace' } } };
  assert.deepEqual(names(both), ['linear', 'other']);
  assert.match(toolConfigWarning(both), /orchestration\.codex\.mcpServers.*orchestration\.tools/);
});
