# Цель pack

Обычный PR пака → «влито, ждёт выпуска»; задача закрывается при слиянии.

**Релизный PR** (`releaseVerification`): `scripts/pack-release.mjs verify` → QA (`<корень>/references/workbench.md#отдельная-сессия-qa`) проверяет `landing/release-verification/<tree>.json` → `publish`. В `CHANGELOG.md` перед первой `<!-- fragment: … -->` дай ≤7 строк простыми словами («Коротко»).

Обновляй через `scripts/pack-update.mjs enqueue` (`<корень>/references/install.md`; `waiting` — повторяй `outcome`, не закрывай). Передай полный `packResult`. При нескольких машинах жди `installedEverywhere: true` (`pack-update.mjs status`). Сбой → `stopped` (задача открыта); `rolled-back` → «откатили».

## Закрытие выпуска

При `projectUpdateAllowed: true` в копии `v<VERSION>` запусти `node scripts/changelog-assemble.mjs --worktree . --config .agents/mono.config.json --issues <VERSION>`, опубликуй по апдейту на проект (`project-update.md`; без открытых задач — сначала `Completed`, тематический не закрывай) и запиши статус по задачам в задачу выпуска.
