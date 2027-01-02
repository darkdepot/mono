# Цели local и command

`paths`, `command`, `check` → `deploy.mjs local` (`surface: local`). `local` — одна машина; `command` — выпуск с любой машины с ключами (без своего Mac — `<корень>/references/cloud-mac.md`, без ключей GitHub).

- **Контракт:** `install <commit>` сохраняет прошлую сборку и проверяет ключи (не печатая). `status` отдаёт JSON: `copyCommit`, `processCommit`, `startedAt`, реальные `installing`, `restoring`.
- **Ход и откат:** `local` гоняет `install`, `status`, read-only `check`: после 1-й красной ждёт 5 с и повторяет; 2 красные → `restore <commit>`, перепроверка и откат (`install`/`restore` 600 с, `status`/`check` 120 с). При откате — полная задача починки (`Прод на откате`, `output.md`). Починка (`fix`): `local` дважды (`awaiting-local-scenario` → зелёный `check` → `proven`).
- **`command`:** `status` уже на коммите без записи → `install` пропускается. Запиши прошлую версию до `install`: при `stopped` или с другой машины откатывай напрямую `restore <прежняя>`, `status`, `check` + починка.
- **`deploy.lock`:** не удаляется сам; убедись, что процесс завершён, удали файл и повтори.
- **Цепочка:** `merge` → `local` → `check` (`scenario`, `local`, `id: <processCommit>`, `green` или `unavailable` с `reason`/`who`) → `outcome`. `root` — постоянная папка вне репо.
