// Read-only settings model checks.
// Pre-launch login gates, paid refreshes, and model allowlist refusals were removed (MONO-1081):
// Mono passes the configured model identifier to the host and lets the host surface login/model errors directly.
import { SHORT_CLAUDE_MODEL } from './runtime.mjs';

const HOST_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
export const isNativeRoute = route => route?.provider?.endpoint === null && route.credentialEnv === null &&
  ((route.engine === 'codex' && route.provider.id === 'openai') ||
   (route.engine === 'claude' && route.provider.id === 'anthropic') ||
   (route.engine === 'antigravity' && route.provider.id === 'google'));

// A model name the engine cannot run; null when they fit. Antigravity runs Claude too, by its full name.
export function modelMismatch(role, route) {
  if (!['claude', 'codex', 'antigravity'].includes(route?.engine)) return null;
  const engine = route.engine, model = String(route.model ?? ''), name = HOST_NAMES[engine];
  const exactShortClaude = SHORT_CLAUDE_MODEL.test(model);
  const shortClaude = exactShortClaude || /^(opus|sonnet|haiku)/u.test(model);
  if ((engine === 'claude' && (/^gpt-/u.test(model) || /^gemini-/u.test(model))) ||
      (engine === 'codex' && (/^claude-/u.test(model) || shortClaude || /^gemini-/u.test(model))) ||
      (engine === 'antigravity' && (/^gpt-/u.test(model) || exactShortClaude))) {
    return `${role} (${model}): модель другой семьи, выбран ${name}`;
  }
  return null;
}
export async function checkSettingsModels(routes = []) {
  return { errors: routes.map(([role, route]) => modelMismatch(role, route)).filter(Boolean), warnings: [] };
}
