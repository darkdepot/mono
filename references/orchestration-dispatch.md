# Orchestration Policy: Dispatch

Часть политики `mono:orchestrate` (карта разделов в `references/orchestration.md`). Читай перед выдачей, запуском или продолжением исполнителя и пока у записи в реестре есть стартовые `gates` или необработанный gate-ack.

## Orchestration Mode Precedence

Применяй приоритет режимов из `references/worker-contract.md` (навык главнее по правилам, задание главнее по фактам) и барьеры записи из `references/orchestration-delivery.md`: исполнитель сам пишет и читает обратно свои записи Linear, а стартовые ходы применяются только после подтверждённого gate-ack. Никогда не сообщай о неприменённых ходах как о выполненных.

### Generated dispatch as audience adapter

Навыки этапов едины для всех моделей; адаптация под модель исполнителя делается в сгенерированном задании через `orchestration.workerAudience` (`gpt-worker` по умолчанию или `claude-5`):
- Задание может повторять и раскрывать факты (пути, команды, хеши, списки критериев), но не имеет права смягчать или переписывать правила навыка.
- Задание может перевести условный файл навыка в обязательное чтение, если условие уже выполнено, но не может отменить обязательный слой.
- Для `gpt-worker` инлайнятся подробные списки AFK-правил, причин парковки и скелеты отчётов; для `claude-5` достаточно ссылок на них, при этом все точные факты, пути и команды передаются полностью обеим аудиториям.

### Orchestrator dispatch command

Передавай в `scripts/orchestrator/dispatch.mjs` только [исполнительные задачи](lifecycle.md#задачи-этапов) — никогда задачи с меткой `Этап` (скрипт метки не проверяет).

Команда запуска: `scripts/orchestrator/dispatch.mjs --issue KEY --root DIR --config FILE --snapshot DIR`. Входные JSON-файлы и снимки держи вне грантов исполнителя и macOS user temp (например, в `~/.mono-agent-workflow/decisions` с правами `0700`, удаляя временные файлы после команды). Корень `--root` должен быть зарегистрирован в `~/.mono-agent-workflow/product-catalogs.json`.

Что готовит оркестратор в снимке до вызова `dispatch.mjs`:
- **Проектная задача:** `issue-KEY.md`, `approval.md` и `approval.json` (точный комментарий старта), `project-brief.md`, `prd.md`, `tech-spec.md` (для пакета — содержимое блока `mono-package`), `idea/project.json`, `idea/idea-records.json` (все страницы комментариев проекта), `issue-context.json` (`blockedBy`), для задач с U2-макетом — `design.json` со свежим дампом, для пакетов с исследованием — `research/document.json` и `research/document.md`. Для цепочных задач приложи `predecessors/<KEY>/code-report.json` (или legacy `.md`) и `merge.json` (если обещанный предшественницей код отсутствует в `main`, исполнитель паркуется с `scope-drift-needs-handoff`, а не переписывает его).
- **Задача без проекта (`issue-only`):** `issue-only.json` плюс свежие комментарии задачи в `--owner-comments`. Каждая строка `Решение владельца:` проверяется через `resolve-issue-context.mjs --verify-owner`. Для мелких починок из QA и выпусков по постоянному разрешению (`--release true`) передавай `--source-comments`.
- **Ветка и база:** `dispatch.mjs` сам подтягивает `origin/main`, создаёт `.worktrees/KEY` (или сверяет существующую рабочую копию), при необходимости вливает свежий `main` или передаёт конфликты исполнителю, проверяет ворота идеи/дизайна/исследования, собирает артефакты `dispatch/KEY-aN/`, запускает `spawn.mjs` и дописывает строку в `ledger.md`. При отказе до запуска попытка не тратится.

## Snapshot Markup Contract (U12)

`scripts/orchestrator/snapshot.mjs` сначала разбирает PRD и Tech Spec в дерево блоков, а затем выбирает только нужные определения (`A/F/R/AE/U` и их транзитивное покрытие `Покрывает …` / inline `;`) плюс обязательные общие разделы (`Кратко`, границы, риски, валидация, откат). Заголовки и блоки кода (` ``` ` / `~~~`) обрабатываются строго: внутри заборов определения и покрытие не читаются; `I<n>` служит границей, но не выбираемым ключом. Неизвестный ключ отказывает в выдаче; дубликаты или незакрытый забор сохраняют полные документы с пометкой `note`. Полный режим (`--full-snapshot`, `deep`/`risky`) передаёт документы целиком.

## Two-Phase Dispatch Handshake

**Ни один стартовый ход в Linear (перевод проекта в Delivery или активация задачи) не применяется до валидного gate-ack от исполнителя.** Исключение допустимо только по явному мандату владельца с записью в `ledger.md` («Решил сам:» его не заменяет).

Порядок:
1. Выдай задачу с до-стартовым снимком; запуск регистрирует попытку и стартовый список `gates`.
2. Исполнитель проходит стартовые проверки и пишет `reports/<ISSUE-KEY>-gate-ack-a<N>.json` (или резервный путь `<worktree>/.orchestrator/<ISSUE-KEY>-gate-ack-a<N>.json`):

```json
{
  "issue": "<ISSUE-KEY>",
  "phase": "gate",
  "gates": [
    { "gate": "<gate name>", "status": "pass | blocked", "evidence": "<one line>" }
  ],
  "status": "gates-passed | blocked"
}
```

3. На `gates-passed` проверь ack через `scripts/orchestrator/accept.mjs ack --root DIR --issue KEY --attempt N`, примени выданный план ходов в Linear, перечитай каждый ход и передай обратное чтение в `accept.mjs ack --readback FILE`.
4. `accept.mjs` и `scripts/orchestrator/consume-gate-ack.mjs` атомарно пишут приватную запись потребления в `<orchestrator-root>/consumed/<ISSUE-KEY>-gate-ack-a<N>.json`, переименовывают ack и снимают `gates` с записи реестра:

```json
{
  "issue": "<ISSUE-KEY>",
  "attempt": 1,
  "outcome": "applied | rejected | blocked"
}
```

5. На `blocked` дождись парного отчёта фазы, затем закрой ack как `blocked` и разбери отчёт по обычному пути. На `rejected` попытка завершена — нужна новая попытка, а не повторный пинок. Если рядом с `gates-passed` лежит отчёт фазы, сначала сверь поток и рабочую копию, чтобы не применить стартовые ходы дважды.

## Worker Transports

Приоритет выбора транспорта для новой попытки (из неизменного BASE):
1. Явный `orchestration.transport` в конфиге продукта.
2. Явный выбор семейства модели для роли попытки (`worker-default` / `worker-complex`): GPT → `codex-cli`, Claude → `claude-cli`, Antigravity → `agy-cli`. Конфликт с `orchestration.transport` останавливает запуск с ошибкой.
3. По умолчанию `codex-cli`.

Каждая попытка закреплена за установленным паком (`packVersion`, `surfaceRevision`, `sourceCommit`). При старте и продолжении исполнитель сверяет его командой `verify-pack-state.mjs identity` по правилам совместимости ([Versioning](install.md#compatibility)); при несовместимой ревизии нужна новая попытка.

Рабочую копию `.worktrees/<ISSUE-KEY>` держи на все фазы доставки. Выводить попытку из `workers.json` можно только через `node '<pack-root>/scripts/orchestrator/retire.mjs' --root <root> --issue <KEY> --attempt <N> --mode retry|closeout` (для `closeout` — после выкладки и закрытия в Linear со ссылкой `--closeout`, при откате — с `--repair`). Файлы `workers.json`, `attempts.json`, `control.json`, `consumed/`, `logs/` и `dispatch/` всегда остаются вне прав записи исполнителя (грант даётся только на worktree, Git-каталоги и `<root>/reports`).

### Worker model selection

Для обычного исполнителя выбирай [role:worker-default](model-policy.md#roles), для сложной задачи по своему суждению — [role:worker-complex](model-policy.md#roles) с записью причины в «Решил сам:». Пины модели и усилия бери через `spawn.mjs --pins` из BASE; при продолжении существующего потока пины не пересчитываются. Фиксируй `model_policy` и `model_launch` по `templates/orchestrator-report.md`.

- **`codex-cli`:** запуск через `scripts/orchestrator/spawn.mjs --request <json>`, продолжение через `scripts/orchestrator/resume.mjs --request <json>`. Список MCP-инструментов берётся из `orchestration.tools` (или резервно `orchestration.codex.mcpServers`); недоступные опциональные серверы фиксируются в `missingMcpServers` и не останавливают запуск. Добавить инструмент по просьбе владельца можно на продолжении через `addTool: {name, reason}`.
- **`agy-cli`:** управляемый запуск и продолжение через те же `spawn.mjs` / `resume.mjs` с маршрутом Antigravity; перед запуском проверяется включённый `linear` MCP.

### Claude worker transports

Для обычного Claude-исполнителя используй [role:worker-claude](model-policy.md#roles) (или маршрут Claude для `worker-default`), для сложного — [role:worker-complex](model-policy.md#roles) с причиной.

- **`claude-cli`:** управляемый запуск и продолжение через `spawn.mjs` / `resume.mjs` с подпиской Anthropic (`claude auth status`), тем же списком `orchestration.tools` и сгенерированными настройками под `managed-settings/`. Рукопожатие идёт в режиме stop/resume; ревью до PR собирает только внешний `collector.mjs`.
- **`claude-code-desktop`:** запуск через карточку задачи (платформа даёт рабочую копию), продолжение сообщением сессии с подтверждением владельца. Модель выбирает владелец вручную — в `model_launch` пиши `"manually selected, actual model unverified"`.
- **`fallback`:** фоновый субагент в текущей сессии; фиксируй алиас модели и `effort_source: "runtime-default"`. Если рантайм не поддерживает выбранную модель — сообщи о недоступном маршруте, не подменяй молча.

## Pre-application by mandate

Флаг `dispatch.mjs --preapply` применяет утверждённые байты манифеста под `.agents/` до стартовых ворот на чистом дереве, только если в конфиге задан `orchestration.preapply.mandate` (ссылка на комментарий владельца с мандатом). Манифест берётся из `# Предприменение` (для `issue-only`) или вложенного блока `Предприменение:` в покрытой единице `U` (`<путь>` + `sha256` + блок `text`). Исполнитель мандат не меняет и сверяет предприменение на старте.
