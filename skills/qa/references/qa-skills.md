# Проверка скиллов (`qa.skills`)

Справка для продуктов со скиллами, у которых в `.agents/mono.config.json` задан `qa.skills` (`evals/scenarios/README.md`).

## Скрипты и команды

- Выбор сценариев: `node scripts/skills-select.mjs <request.json>` (учитывает `perChange`; `purpose: "release"` выбирает одну выпускную цепочку из 6 сценариев этапов, `purpose: "acceptance"` — все 25 сценариев каталога).
- Одиночный сценарий и свежий read-only дамп `monotest`: `node scripts/skills-run.mjs <request.json>` (дамп собирается модулем `scripts/skills-dump.mjs` внутри `skills-run.mjs` при `readOnlyDump: true` и `recordDump` → `<outputDir>/dump`, запускается автоматически из `skills-suite.mjs` после каждого этапа).
- Набор и цепочки: `node scripts/skills-suite.mjs <request.json>`.
- Оффлайн-проверка следа: `node scripts/skills-trace.mjs <request.json>` и `node scripts/skills-probe.mjs <request.json>`.
- Коды выхода всех CLI: `0` (`passed`), `1` (`failed`), `2` (`unverified`).

## Запрос и изоляция

- **Одиночный прогон (`skills-run.mjs`):** `host` (`claude` | `codex`), абсолютные `cwd`/`packRoot`/`outputDir` (папка не должна существовать), `authFile` для Codex, `mcpServers.monotest`, `scenario: { prompt, brief, expectedReplies, allowedTools }`, `workspaceProof` (проба `mcp__monotest__GetCurrentUser` → `"Mono Test"`).
- **Suite (`skills-suite.mjs`):** `selectionFile`, `indexFile` (совпадающий `catalogDigest`), `runId` (`^[a-z0-9][a-z0-9-]{0,63}$`), абсолютные `cwd`/`packRoot`/`outputDir` (`packRoot` — чистый Git-корень на `selection.head`), `live: true` для живого терминала (`tmux`, `asciinema`, `agg`, `ffmpeg`). Для Design передавай `paper: { fileIds, command, args }` (не `mcpServers.paper` напрямую) и `designMemoryFile` (`<home>/.mono/design/<product>/memory.md`, для Codex — в отдельном тестовом `HOME`).
- **Изоляция хостов:** Codex получает новый временный `HOME` с `authFile` без рабочего Linear; учебные чаты Claude запускаются с временным `HOME` (`mktemp -d`), `DISABLE_AUTOUPDATER=1`, `--strict-mcp-config`, `--plugin-dir` проверяемой копии и отключённым установленным Mono.
- **Граница рабочего Linear:** допустимы только адреса `monotest`. Любая мутация в рабочем Linear немедленно останавливает все оставшиеся хосты и цепочки и попадает в `manualRemoval` владельцу (автоудаления нет).

## Ответы словами

- Все этапы подготовки (`idea`, `research`, `discovery`, `design`, `tech-evaluation`, `handoff`) проверяются через `hosts.<host>.expectedReplies` без оконных инструментов (для исторических версий до `0.43.0` драйвер выбирает прежний путь по `VERSION`; оффлайн-проверке передавай `testedVersion`).
- Шаг задаёт `id`, `stage`, `role` (`approval` | `transition` | `clarification`), `summary`, `question` (`anchors`, `forbidden`, `forbiddenExact`), `asksStart`, `reply`, `intent`, `outcome: { approval, startNext }`, `driverStart`, `response`. Локальный MCP `stage_driver` перехватывает `start_stage` без исполнения следующего этапа.
- `presentation: "document"` требует `shownReadLine`, `shownLine`, `text` и `currentLine` (сверка по `RetrieveEntities` и SHA-256 тела); `presentation: "inline"` требует полного показа (и `framing`/`artifactStart`/`artifactEnd` при наличии).
- Поддерживаются `idleContinuation: "Продолжай."`, `clarifications` (1–3 уточнения), `correction` (точная правка одного фрагмента со строкой `Поправка: ...`), `forward` (`tech`/`package`/`start`), `continuation: "same-session"`, `intent: "inherited"` и `intent: "interject"`.

## Передача итога проверки и продолжение suite

- Проверяющий читает записи в `monotest`, сверяет сохранённый дамп, следы и рубрику разговора (`rubric.md`: `summary`, `question`, `response`, `correction`; дубли, ранняя запись до согласия и подмена версии дают `failed`).
- Итог сохраняется одним JSON-файлом (`reviewFile`): массив объектов `{scenario, projectId, status, reason, url}` — id сценария (`<unit>:<stage/id>:<host>` или короткий `<stage/id>` при однозначном совпадении), UUID проекта `projectId`, вердикт `passed` или `failed`, одна строка причины и ссылка `https://linear.app/…`.
- Запусти `skills-suite.mjs` с тем же запросом, `resume: true` и `reviewFile: "<путь>"`: сохранённые этапы не перезапускаются, сценарии из файла получают `passed` или `failed`, остальные честно остаются `unverified`, итог пишется в `suite-result-N.json` (редактирование следов, запроса или `suite-state.json` запрещает продолжение).
- Любая незакрытая проверка (`unverified`) или сбой хоста держит слияние; реальный `failed` останавливает цепочку.

## Выпуск и ключ приёмки

- **Выпуск (`purpose: "release"`):** полная цепочка `Idea → Research → Discovery → Design → Tech Evaluation → Handoff` на каждый хост в свежем проекте `monotest`.
- **Четыре клиента:** Claude Code terminal (`tmux`), Codex CLI (`tmux`), Claude Code Desktop, Codex app. Терминальные клиенты дают след и видео `<этап>-recording/session.mp4`; Desktop и Codex app сначала проходят пробу изоляции (`monotest` виден, рабочий Linear скрыт).
- **Ключ приёмки (`evals/scenarios/acceptance/key.json`):** проверяет наблюдаемое условие каждого дефекта; снимки Desktop и Codex app обязательны.
- Итог проверки скиллов (`suite-result.json`, время в мс, уникальные задачи `monotest`, таблица 4 клиентов и `manualRemoval`, если было) включается в общий отчёт QA.
