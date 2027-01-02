# Цели local и command

`paths`, `command`, `check` → `deploy.mjs local` (`surface: local`, поля `target`, `attempt`). `local` — одна машина; `command` — выпуск с любой машины с ключами (`<корень>/references/cloud-mac.md`, без ключей GitHub).

- **Контракт:** `install <commit>` сохраняет прошлую сборку и проверяет ключи (не печатая). `status` → JSON: `copyCommit`, `processCommit`, `startedAt`, `installing`, `restoring`.
- **Ход и откат:** `local` (`target`, `attempt`) гоняет `install`, `status`, read-only `check`: 1-я красная → пауза 5 с и повтор; 2 красные → `restore <commit>`, перепроверка и откат (таймауты 600/120 с). Заведи починку (`Прод на откате`, `output.md`) и привяжи через `rollback` с `repairIssue`. Починка (`fix`): `local` дважды (`awaiting-local-scenario` → зелёный `check` → `proven`).
- **При `stopped` и `command`:** `status` уже на коммите без записи → `install` пропускается. Запиши прошлую версию до `install`. Если исход установки неизвестен — дождись завершения по `status` и повтори `local`; если выпуск уже чужой (более новый) — не откатывай; откатывай (`restore <прежняя>`, `status`, `check` + `repairIssue`) только подтверждённо сломанную свою версию с известной прежней.
- **`deploy.lock`:** не удаляется сам; убедись, что процесс завершён, удали и повтори.
- **Цепочка:** `merge` → `local` (`target`, `attempt`) → `check` (`target`, `scenario`, `local`, `id: <processCommit>`, `green`/`unavailable` с `reason`/`who`) → `outcome`. `root` — вне репо.
