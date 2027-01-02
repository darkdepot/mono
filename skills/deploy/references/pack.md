# Цель pack

Обычный PR пака → «влито, ждёт выпуска»; задача закрывается при слиянии.

**Релизный PR** (`releaseVerification`): запускай `scripts/pack-release.mjs verify` из копии самого релизного коммита, а не из установленной версии пакета (прежние версии пакета могут ожидать тесты, удалённые в новом выпуске) → QA (`<корень>/references/workbench.md#отдельная-сессия-qa`) проверяет `landing/release-verification/<tree>.json` → `publish`. В `CHANGELOG.md` перед первой `<!-- fragment: … -->` дай ≤7 строк простыми словами («Коротко»).

Обновляй через `bin/mono install <VERSION>` (или совместимую прокладку `scripts/pack-update.mjs enqueue`; `<корень>/references/install.md`). Передай полный JSON-ответ как `packResult` (`code`, `outcome`/`state`, `version`, `commit`, `places`, `selected`, `machines`, `installedEverywhere`). При нескольких машинах проверь `installedEverywhere: true` (или статус всех `machines`). Сбой → `stopped` (задача открыта); откат через `bin/mono rollback` → «откатили».

## Закрытие выпуска

При `projectUpdateAllowed: true` в копии `v<VERSION>` запусти `bin/mono changelog --worktree . --config .agents/mono.config.json --issues <VERSION>`, опубликуй по апдейту на проект (`project-update.md`; без открытых задач — сначала `Completed`, тематический не закрывай) и запиши статус по задачам в задачу выпуска.
