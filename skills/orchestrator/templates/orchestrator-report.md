# Шаблоны отчётов, реестра и журнала

Машинные форматы `mono:orchestrator`. JSON отчётов исполнителя на английском (кроме `verification_items[].item` дословно из «Как проверить»). Записи `ledger.md` на английском с сохранением «Решил сам:» / `решил сам` и строк «Среда:». Секреты запрещены.

## Отчёт исполнителя

В прямых видимых сессиях исполнитель возвращает итог сообщением сессии оркестратора; прежние форматы капсул фаз, финальных отчётов `green`/`parked`, `verification_items` и словарь причин парковки для чтения старых файлов заданы в `<корень>/references/worker-contract.md` (Worker Report).

## Реестр исполнителей (workers.json)

Путь: `~/.mono/orchestrator/<product>/workers.json` (устаревший реестр: новые запуски в него не пишутся, сохраняется только на чтение старых записей, исполнители не трогают).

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
    "thread_id": "<worker session/thread id, or null>",
    "worktree": "<absolute path>",
    "branch": "<branch>",
    "stage": "mono-deliver",
    "attempt": "<positive integer>",
    "product_name": "<product-language name for owner-facing statuses, or omitted>",
    "packVersion": "<installed plugin packVersion>",
    "sourceCommit": "<optional plugin sourceCommit; omit when absent>",
    "surfaceRevision": <repeat the dispatch pin, integer>,
    "spawned_at": "<ISO 8601>",
    "last_activity_at": "<ISO 8601>",
    "log": "<absolute path to the worker's JSONL log, or null>",
    "pid": "<OS pid of the managed worker background process, or null>"
  }
}
```

### Происхождение модели

В сохранённых старых записях поля `model_policy` (намерение) и `model_launch` (факт, неизвестное как JSON `null`; для `transport` и `model_launch.case` также встречаются `claude-cli` и `agy-cli`) читаются так:
- `codex-cli` / `claude-cli` / `agy-cli`: точные флаги, `effort_source: "explicit"`, `actual_model: null` если не сообщена.
- `fallback`: псевдоним в `model_parameter`, `effort_parameter: null`, `effort_source: "runtime-default"`, `actual_model: null`.
- `claude-code-desktop`: неизвестные параметры `null`, `effort_source: "unknown"`, `actual_model: null`, `evidence: "manually selected, actual model unverified"`.

Старые записи не дозаполняй. `product_name` хранит имя задачи словами продукта для статусов. Новые запуски в `workers.json` не пишутся; реестр сохраняется только на чтение старых попыток.

## Управление продуктом (control.json)

Путь: `~/.mono/orchestrator/<product>/control.json` (устаревший файл, оставлен только на чтение для совместимости):

```json
{
  "state": "idle",
  "halt": false
}
```

В старом волновом режиме `halt: true` останавливал новые запуски (не трогая запущенных исполнителей), `state` (`active` | `draining` | `idle`) отражал режим волны, а тишина перед несовместимым обновлением требовала `state: "idle"` и пустой `workers.json`.

## Запись журнала (ledger.md)

Путь: `~/.mono/orchestrator/<product>/ledger.md`

```text
## <YYYY-MM-DD>
- <ISO time> <ISSUE-KEY> started: <stage>, session `<название сессии>`
- <ISO time> <ISSUE-KEY> решил сам: <decision> (<one-line reason>)
- <ISO time> <ISSUE-KEY> user decision: <decision>
- <ISO time> <ISSUE-KEY> landed/deployed: <PR/SHA + evidence>
- <ISO time> blocker: <exact blocker and what is needed>
```

Пишут оркестратор и его скрипты, без рутинного опроса; исполнители не трогают. В старых записях доставки сохраняется `stage: "mono-deliver"`, а `attempts.json` хранит историю старых попыток.
