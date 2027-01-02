# Цели local и command

`paths`, `command`, `check` → `deploy.mjs local` (`target`). `local` — 1 машина; `command` — любая машина с ключами (`<корень>/references/cloud-mac.md`, без ключей GitHub).

- **Контракт:** `install <commit>` сохраняет прошлую сборку и проверяет ключи (не печатая). `status` → JSON: `copyCommit`, `processCommit`, `startedAt`, `installing`, `restoring`.
- **Ход и откат:** `local` гоняет `install`, `status`, read-only `check`: 1 красная → 5 с, повтор; 2 → `restore <commit>`, перепроверка, откат (таймауты 600/120 с). Заведи починку (`Прод на откате`, `output.md`), привяжи `rollback` (`target`, `repairIssue`). PR починки вливай той же `merge` с `--fix <ключ задачи починки>`; далее `local` дважды (`awaiting-local-scenario` → зелёный `check` → `proven`).
- **При `stopped` и `command`:** `status` уже на коммите без записи → без `install`. Запиши прошлую версию до `install`. Исход установки неизвестен — дождись завершения по `status` (не `installing` и не `restoring`), потом повтори `local`; выпуск уже чужой (более новый) — не откатывай; откатывай (`restore <прежняя>`, `status`, `check`, `repairIssue`) только подтверждённо сломанную свою версию с известной прежней.
- **`deploy.lock`:** не удаляется сам; убедись, что процесс завершён, удали и повтори.
- **Цепочка:** `merge` → `local` → `check` (`target`, `kind: scenario`, `surface: local`, `id: <processCommit>`, `attempt: 1|2`, `result: green|red|unavailable`, при `unavailable`: `reason`/`who`) → `outcome`. `root` — вне репо.
