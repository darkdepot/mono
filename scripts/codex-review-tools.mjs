import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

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

function readCatalog({ cwd, env, bin }, bundled) {
  const result = spawnSync(bin, ['debug', 'models', ...(bundled ? ['--bundled'] : [])], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) return { missing: result.error?.code === 'ENOENT' };
  let source;
  try {
    source = decodeChildBytes(result.stdout);
    decodeChildBytes(result.stderr);
  } catch (error) { return { problem: error.message }; }
  try {
    const catalog = JSON.parse(source);
    if (Array.isArray(catalog?.models) && catalog.models.every(row => typeof row?.slug === 'string' && row.slug)) {
      return { catalog };
    }
  } catch {}
  return {};
}

function catalogLevels(catalog) {
  if (!Array.isArray(catalog?.models)) return null;
  const models = new Map();
  for (const entry of catalog.models) {
    if (typeof entry?.slug !== 'string' || !entry.slug || models.has(entry.slug) ||
        !Array.isArray(entry.supported_reasoning_levels)) return null;
    const levels = new Map();
    for (const level of entry.supported_reasoning_levels) {
      if (typeof level?.effort !== 'string' || !level.effort || levels.has(level.effort)) return null;
      levels.set(level.effort, level);
    }
    models.set(entry.slug, levels);
  }
  return models;
}

export function readCodexModelCatalog({ cwd = process.cwd(), env = process.env, bin = 'codex' } = {}) {
  const probe = { cwd, env, bin };
  const bundled = readCatalog(probe, true);
  const live = readCatalog(probe, false);
  let liveAvailable = false;
  if (live.catalog) {
    // Codex can silently print its bundled list with exit 0 when the live request fails.
    const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
    try {
      const cache = JSON.parse(decodeChildBytes(fs.readFileSync(path.resolve(cwd, home, 'models_cache.json'))));
      const levels = catalogLevels(live.catalog);
      liveAvailable = levels !== null && isDeepStrictEqual(levels, catalogLevels(cache));
    } catch {}
  }
  return { bundled: bundled.catalog, live: live.catalog, liveAvailable,
    missing: bundled.missing && live.missing, diagnostic: bundled.problem ?? live.problem };
}

export function seedCodexModelCache(sourceHome, isolatedHome) {
  const source = path.join(sourceHome, 'models_cache.json');
  // Carry the cache alongside the same account's auth, with a private copy for
  // Codex to refresh. The isolated role can still use the bundled list without it.
  try {
    if (fs.lstatSync(source).isFile()) {
      fs.copyFileSync(source, path.join(isolatedHome, 'models_cache.json'), fs.constants.COPYFILE_EXCL);
    }
  } catch {}
}

const supportsEffort = (row, effort) => Array.isArray(row?.supported_reasoning_levels) &&
  row.supported_reasoning_levels.some(level => level?.effort === effort);

function resolveCodexModel(catalogs, model, effort) {
  const { bundled, live, liveAvailable, missing, diagnostic } = catalogs;
  if (missing) return { problem: 'Codex не установлен' };
  if (!bundled && !liveAvailable) {
    const detail = diagnostic ? ` (${diagnostic})` : '';
    return { problem: `встроенный и живой списки моделей Codex недоступны${detail}. Проверь вход и версию Codex` };
  }
  const bundledRow = bundled?.models.find(row => row?.slug === model);
  const liveRow = liveAvailable ? live.models.find(row => row.slug === model) : undefined;
  const selected = liveRow ?? bundledRow;
  if (!selected) {
    if (!liveAvailable) return { problem: 'живой список недоступен, модели нет во встроенном списке Codex — обнови Codex' };
    return { problem: bundled ? 'модели нет ни во встроенном, ни в живом списке Codex' : 'модели нет в живом списке Codex' };
  }
  if (!supportsEffort(selected, effort)) {
    return { problem: `глубина ${effort} не поддерживается ${liveRow ? 'в живом' : 'во встроенном'} списке Codex` };
  }
  return { bundledRow, liveRow };
}

export function codexModelProblem(catalogs, model, effort) {
  return resolveCodexModel(catalogs, model, effort).problem;
}

export function codexLaunchCatalog(model, effort, probe) {
  const catalogs = readCodexModelCatalog(probe);
  const { bundledRow, liveRow, problem } = resolveCodexModel(catalogs, model, effort);
  if (problem) throw new Error(`Codex ${model} (${effort}): ${problem}`);
  if (!bundledRow) return catalogs.live;
  if (supportsEffort(bundledRow, effort)) return catalogs.bundled;
  return { ...catalogs.bundled, models: catalogs.bundled.models.map(row => row === bundledRow ? liveRow : row) };
}

export function writeCodexReviewCatalog(model, effort, { cwd, env }) {
  // Model metadata can override feature flags. Retain the native models and
  // instructions while disabling selectors that reopen tools.
  const catalog = codexLaunchCatalog(model, effort, { cwd, env });
  for (const entry of catalog.models) Object.assign(entry, { apply_patch_tool_type: null, experimental_supported_tools: [],
    tool_mode: 'direct', multi_agent_version: 'disabled', node_repl_disabled: true, supports_search_tool: false });
  const catalogFile = path.join(cwd, 'models.json');
  fs.writeFileSync(catalogFile, JSON.stringify(catalog));
  return catalogFile;
}
