# Шаблон журнала и старых реестров

Машинные форматы `mono:orchestrator` в `~/.mono/orchestrator/<product>/`. Записи `ledger.md` ведутся на английском (с сохранением «Решил сам:» / `решил сам` и строк «Среда:»); секреты запрещены.

## Запись журнала (`ledger.md`)

```text
## <YYYY-MM-DD>
- <ISO time> <ISSUE-KEY> started: <stage>, session `<название сессии>`
- <ISO time> <ISSUE-KEY> решил сам: <decision> (<one-line reason>)
- <ISO time> <ISSUE-KEY> user decision: <decision>
- <ISO time> <ISSUE-KEY> landed/deployed: <PR/SHA + evidence>
- <ISO time> blocker: <exact blocker and what is needed>
```

## Устаревшие файлы (только чтение)

Новые видимые сессии не пишут в `workers.json`, `control.json`, `attempts.json` и `reports/*.json`; они остаются на диске только для чтения истории прежних попыток (подробнее — `<корень>/references/worker-contract.md`).
