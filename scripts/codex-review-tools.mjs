import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const CODEX_REVIEW_TOOL_OVERRIDES = [
  '-c', 'features.apps=false', '-c', 'features.multi_agent=false', '-c', 'features.hooks=false',
  '-c', 'agents.enabled=false', '-c', 'tools.experimental_request_user_input.enabled=false', '-c', 'tools.update_plan.enabled=false',
  ...['plugins', 'remote_plugin', 'apps', 'multi_agent', 'multi_agent_v2', 'goals', 'image_generation', 'view_image', 'browser_use', 'computer_use',
    'in_app_browser', 'in_app_local_automation', 'memories', 'skill_search', 'skill_mcp_dependency_install', 'tool_suggest', 'sleep_tool', 'code_mode', 'code_mode_host'].flatMap(name => ['-c', `features.${name}=false`]),
];

export function decodeChildBytes(value) {
  try { return typeof value === 'string' ? value : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value ?? Buffer.alloc(0)); }
  catch { throw new Error('child process output unreadable: non-UTF8 stream'); }
}

export function readCodexModelCatalog({ cwd, env, bin = 'codex', bundled = true }) {
  const result = spawnSync(bin, ['debug', 'models', ...(bundled ? ['--bundled'] : [])], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) throw new Error('installed Codex model catalog unavailable');
  const source = decodeChildBytes(result.stdout);
  decodeChildBytes(result.stderr);
  let catalog;
  try { catalog = JSON.parse(source); } catch { throw new Error('installed Codex model catalog unreadable'); }
  if (!Array.isArray(catalog.models)) throw new Error('installed Codex model catalog unreadable');
  return catalog;
}

export function writeCodexReviewCatalog(model, { cwd, env }) {
  // Model metadata can override feature flags. Retain the native models and
  // instructions while disabling selectors that reopen tools.
  const catalog = readCodexModelCatalog({ cwd, env });
  if (!catalog.models?.some(entry => entry.slug === model)) throw new Error('native model missing from installed catalog');
  for (const entry of catalog.models) Object.assign(entry, { apply_patch_tool_type: null, experimental_supported_tools: [],
    tool_mode: 'direct', multi_agent_version: 'disabled', node_repl_disabled: true, supports_search_tool: false });
  const catalogFile = path.join(cwd, 'models.json');
  fs.writeFileSync(catalogFile, JSON.stringify(catalog));
  return catalogFile;
}
