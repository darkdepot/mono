# Форматы отчётов, реестра и журнала

Машинные форматы для `mono:orchestrate`. JSON-поля отчётов и реестра — по-английски (кроме дословных строк `verification_items[].item` из «Как проверить» и метки «Решил сам:» / `решил сам` в журнале). Секреты запрещены везде.

## Worker Report

Форматы фазовых капсул, запросов раундов, финальных отчётов `green`/`parked`, `verification_items` и словарь причин парковки описаны в `references/worker-contract.md` (Worker Report).

## Worker Registry

Путь: `~/.mono-agent-workflow/orchestrator/<product>/workers.json`. Ведут только команды оркестратора; исполнители файл не читают и не пишут.

```json
{
  "<ISSUE-KEY>": {
    "transport": "<codex-cli | claude-code-desktop | fallback>",
    "model_policy": {
      "role": "<selected worker role>",
      "model": "<resolved policy model id>",
      "effort": "<resolved policy effort>"
    },
    "model_launch": {
      "case": "<codex-cli | fallback | claude-code-desktop>",
      "model_parameter": "<exact id or runtime alias actually set, or null>",
      "effort_parameter": "<effort actually set, or null>",
      "effort_source": "<explicit | runtime-default | unknown>",
      "actual_model": null,
      "evidence": "<requested command parameters | runtime alias assumption | manually selected, actual model unverified>"
    },
    "thread_id": "<codex thread id, or null>",
    "worktree": "<absolute path>",
    "branch": "<branch>",
    "stage": "mono-deliver",
    "attempt": "<positive integer>",
    "product_name": "<product-language name for owner-facing statuses, or omitted>",
    "gates": ["<dispatched gate name>"],
    "packVersion": "<installed plugin packVersion>",
    "sourceCommit": "<optional plugin sourceCommit; omit when absent>",
    "surfaceRevision": <repeat the dispatch pin, integer>,
    "spawned_at": "<ISO 8601>",
    "last_activity_at": "<ISO 8601>",
    "log": "<absolute path to the worker's JSONL log, or null>",
    "pid": "<OS pid of the codex-cli background process, or null>"
  }
}
```

### Model provenance

Для каждого нового запуска записывай `model_policy` (намерение из политики) и `model_launch` (фактические параметры запуска, с JSON `null` для неизвестного):
- `codex-cli`: точные `model_parameter` и `effort_parameter`, `effort_source: "explicit"`, `actual_model: null`.
- `fallback`: алиас в `model_parameter`, `effort_parameter: null`, `effort_source: "runtime-default"`, `actual_model: null`.
- `claude-code-desktop`: неизвестные параметры `null`, `effort_source: "unknown"`, `actual_model: null`, в `evidence` — `"manually selected, actual model unverified"`.

Старые записи без этих полей не дозаполняй. При продолжении потока пины запуска сохраняются. Опциональное поле `product_name` хранит имя задачи на языке продукта для статусов владельцу; `gates` существует только на время стартового рукопожатия и снимается после подтверждённого потребления ack.

## Product Control

Путь: `~/.mono-agent-workflow/orchestrator/<product>/control.json`. Переходы делай только через `scripts/orchestrator/control.mjs`:

```json
{
  "state": "idle",
  "halt": false
}
```

`active` разрешает новые запуски, `draining` доводит только текущие, `idle` допустим только при пустом `workers.json`, `halt: true` запрещает запуск и продолжение, не трогая живые процессы.

## Ledger Entry

Путь: `~/.mono-agent-workflow/orchestrator/<product>/ledger.md`.

```text
## <YYYY-MM-DD>
- <HH:MM> <ISSUE-KEY> dispatched: <stage>, worker `<ISSUE-KEY>: <stage>`
- <HH:MM> <ISSUE-KEY> решил сам: <decision> (<one-line reason>)
- <HH:MM> <ISSUE-KEY> user decision: <decision>
- <HH:MM> <ISSUE-KEY> landed/deployed: <PR/SHA + evidence>
- <HH:MM> blocker: <exact blocker and what is needed>
```

Журнал ведёт только оркестратор, строго добавлением в конец. Рутинный опрос не записывай; `attempts.json` не сбрасывай.
