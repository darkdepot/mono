# Цели local и command

`paths`, `command`, `check` → `deploy.mjs local` (`target`). `local` — одна машина; `command` — выпуск с любой машины с ключами (`<корень>/references/cloud-mac.md`, без ключей GitHub).

- **Контракт:** `install <commit>` сохраняет прошлую сборку и проверяет ключи (не печатая). `status` → JSON: `copyCommit`, `processCommit`, `startedAt`, `installing`, `restoring`.
- **Ход и откат:** `local` (`target`) гоняет `install`, `status`, read-only `check`: 1-я красная → пауза 5 с и повтор; 2 красные → `restore <commit>`, перепроверка и откат (600/120 с). Заведи починку (`Прод на откате`, `output.md`) и привяжи через `rollback` (`target`, `repairIssue`). PR починки после отката вливается той же `merge` с `--fix <ключ задачи починки>`; затем `local` дважды (`awaiting-local-scenario` → зелёный `check` → `proven`).
- **При `stopped` и `command`:** `status` на коммите без записи → `install` пропускается. Запиши прошлую версию до `install`. Исход неизвестен — жди `status` и повтори `local`; выпуск уже чужой — не откатывай; откатывай (`restore <прежняя>`, `status`, `check` + `repairIssue`) лишь подтверждённо сломанную свою версию с известной прежней.
- **`deploy.lock`:** не удаляется сам; убедись, что процесс завершён, удали и повтори.
- **Цепочка:** `merge` → `local` (`target`) → `check` (`target`, `kind: scenario`, `surface: local`, `id: <processCommit>`, `attempt: 1|2`, `result: green|red|unavailable`, при `unavailable` — `reason`/`who`) → `outcome`. `root` — вне репо.
