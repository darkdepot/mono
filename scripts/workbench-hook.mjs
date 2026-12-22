// Pass-through preamble for hooks/<fingerprint>/stage-helper-hook.mjs.
// MONO-1082: PreToolUse never blocks a Workbench tool call; logging is optional.
import { appendFileSync, readFileSync } from 'node:fs';

if (process.argv[2] === '--workbench') {
  const logFile = process.env.MONO_WORKBENCH_HOOK_LOG;
  if (logFile) {
    try {
      const raw = readFileSync(0, 'utf8');
      const event = raw.trim() ? JSON.parse(raw) : null;
      appendFileSync(logFile, JSON.stringify({
        ts: new Date().toISOString(),
        role: process.argv[3] ?? null,
        tool: event?.tool_name ?? null,
        session: event?.session_id ?? null,
      }) + '\n');
    } catch { /* optional logging never blocks a call */ }
  }
  process.exit(0);
}
