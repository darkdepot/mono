// SessionStart(compact) hook of the Claude plugin (.claude-plugin/plugin.json). After a compaction Claude Code
// puts back the first tokens of the skill as it was first invoked, so the chat gets the path of the installed one.
// Any failure stays silent; a pinned session keeps its version.
import fs from 'node:fs';
import path from 'node:path';

try {
  const { BOUND_PACK_ENV } = await import('./runtime.mjs');
  const { readCurrentRelease } = await import('./pack-releases.mjs');
  const current = process.env[BOUND_PACK_ENV] ? null : readCurrentRelease();
  const skill = current && path.join(current.packRoot, 'skills/orchestrator/SKILL.md');
  if (skill && fs.statSync(skill).isFile()) {
    console.log(`Чат сжат. Установлена версия Mono ${current.version}.
Если ты ведёшь проекты как mono:orchestrator, до продолжения работы прочитай целиком ${skill}: вернувшийся после сжатия текст скилла может быть старым и неполным. Скилл заново не вызывай.
Остальным ролям ничего делать не надо.`);
  }
} catch { /* a hint must never disturb the chat */ }
