# Шаблон задания исполнителю

<!-- generator:start -->
Генератору: заполни плейсхолдеры по `skills/orchestrator/references/dispatch.md`, не смягчая правила скилла. Передавай точные факты, пути, хэши, критерии проверки и команду `scripts/verify-pack-state.mjs identity`. Для Codex прогони `scripts/orchestrator/spawn.mjs --pins {{spawn_request}}`; для Claude `scripts/runtime.mjs --role worker-claude --worktree {{worktree}} --base {{base}}`. Копируй `modelRoutes` из базового конфига без изменений. При `--preapply` добавь блок «Предприменённые изменения» с ревизией и таблицей путей/sha256.
<!-- generator:end -->

## Задание

- Issue: {{issue}} ({{title}})
- Скилл доставки: mono:delivery
- Попытка: {{attempt}}
- profile: {{profile}} (по умолчанию full; short: tiny/standard, critical null, afk true, openDecisions 0)
- pins: {{pins_file}} / {{pins_digest}} (неизменны; передавай `--pins {{pins_file}}` в `ship-pr.mjs check`)
- Gate request: {{gate_request}} (lock/pins/worktree/branch/base)
- Pack root: {{pack_root}}
- Runtime scripts: {{runtime_scripts}}
- Product: {{product}}
- evidenceRoot: {{evidence_root}} (вне корней записи исполнителя)
- workerWritableRoots: {{writable_roots}} (внутри корня оркестратора только `reports/`; скопируй в `capsule.writable_roots`)
- Сбор ревью: коллектор запускает `collect:true` вне песочницы; исполнитель только `collect:false`
- Round request: {{round_request}}
- Worktree/branch/base: {{worktree}} / {{branch}} / {{base}}
- Сессия исполнителя: `{{issue}}: mono-deliver` | Карточка: `{{issue}}: доставка`
- packVersion: `{{pack_version}}` | sourceCommit: `{{source_commit}}` | surfaceRevision: `{{surface_revision}}`

<!-- continuation:start -->
## Продолжение

Задачу уже начала попытка {{previous_attempt}}, ты продолжаешь её в той же рабочей копии и ветке.

- Прошлая модель исполнителя: {{previous_model}}
- Причина остановки: {{previous_reason}}
- Прошлый журнал (открыт на чтение, может быть большим: ищи по нему и читай конец): {{previous_log}}

Порядок начала:

1. Посмотри `git status`, `git log {{base}}..HEAD`, открытый PR ветки `{{branch}}` и комментарии задачи.
2. Разбери незакоммиченные правки: доведи их и закоммить либо явно объясни в отчёте, почему они не нужны.
3. Влей main (`git merge {{base}}`), если запуск не сделал этого сам, и работай дальше. Уже сделанное заново не пиши.

<!-- continuation:end -->
<!-- model-line:start -->
## Строка для итогов

Владелец должен видеть, на какой модели шла задача. В каждой публикации отчёта (`code`, `preflight`, `ship`) добавляй в поле `text` эту строку дословно, отдельной строкой; нового поля не заводи:

> {{model_line}}

<!-- model-line:end -->
<!-- landing:start -->
## Посадка

- Общие пути: {{landing_paths}}
- Каталог записей: {{landing_fragments}}
- Задача-релиз: {{landing_release}}

<!-- landing:end -->

<!-- host-verification:start -->
## Проверка на хосте

Закреплено `hostVerification: true`: коллектор проверяет закоммиченную голову на хосте до круга ревью (в Mono на macOS зелёный CI и точечные тесты покрывают обычные круги; релиз требует полной проверки). Не запускай полную проверку в песочнице и не паркуйся: прогони точечные тесты, отметь полную как `unverified` / `deferred` («проверка на хосте в круге ревью»), закоммить и запроси круг без `workerVerification`. При `verification failed on this head on the host` исправь по логу и запроси круг снова (при сбое среды повтори ту же голову со следующим номером сбора).

<!-- host-verification:end -->
<!-- ci-verification:start -->
## Проверка через CI

Закреплено `ciVerification` (`{{ci_verification_check}}`): коллектор ждёт зелёный CI на точной голове параллельно с ревью и пишет `verification.source` (`ci`, `host`, `worker`). Не запускай полную проверку и не передавай `workerVerification`: прогони точечные тесты, закоммить, запушь черновик PR и запроси круг. Без `hostVerification` запускай полную проверку и отправляй новый запрос с `workerVerification` только после отказа коллектора по fallback с указанием этой головы.

<!-- ci-verification:end -->
<!-- live-run:start -->
Для этой задачи закреплён `liveRun`: запроси ревью сразу после отчёта о коде. Прогон оркестратора идёт параллельно, Ship и слияние его не ждут; при провале чини в той же попытке.
<!-- live-run:end -->
<!-- screen-check:start -->
Закреплён `screenCheck: true`: живую сверку экранов выполнит хост до первого круга ревью; до отчёта хоста на текущем `head` отмечай экран `unverified` с причиной «сверка экранов на хосте».
<!-- screen-check:end -->
## Запрос сбора

Подставь закоммиченный SHA вместо `HEAD` в `head` и `collectionId` (и в `workerVerification.head`, если оно в шаблоне) и увеличивай номер сбора при повторе. В каталоге задания исполнителю открыты только `snapshot/design.json`, `snapshot/design/*.{png,json}` и `snapshot/predecessors/*`. Запускай `collect:false`; при exit 2 запиши `{"issue","attempt","request":<returned publishRequest>}` в файл запроса круга, один раз вызови `{{wait_round}}` напрямую на переднем плане (без обёрток, цепочек и опроса; Codex с пустым стандартным вводом и окном 30m, Claude чистым Bash, Antigravity ждёт уведомления), затем снова `collect:false`. Так же одиночно вызывай `ship-pr.mjs ready` (он же проверяет Ship и возвращает `prReport`).

```json
{{collection_request}}
```

## Договор цели

- Результат, критерии проверки и ограничения: см. разделы «Что сделать», «Как проверить» и «Ключевые контракты» / «Что не входит» в задаче ниже.
- Сохрани пункты раздела «Как проверить» дословно и по порядку в `verification_items` по `{{pack_root}}/references/worker-contract.md`.
- Смена подхода: {{approach_change}}
- При сбое проверки сообщай честно, без обхода.

## Среда запуска

- Транспорт: {{transport}} | Скилл доставки: {{delivery_skill}} (для `codex-cli` прочитай полностью)
- Конфиг продукта: `.agents/mono-workflow.config.json`
- Проверка пака: выполни команду ниже (одинарные кавычки, exit 0, `pack-state: identity verified`, не подменяй `SURFACE_REVISION`)
- Песочница: штатные настройки хоста (запись в `workerWritableRoots` выше, сеть включена), границы фаз сохраняются
- Отчёт: {{mailbox}}; запасной {{fallback}}

<!-- claude-delivery:start -->
### Особенности доставки в Claude Code

Начинай сразу (если явно не заданы старые `gates` под `resume`; `wait` не поддерживается). Запускай `node '{{pack_root}}/scripts/delivery-state.mjs' wait-round --request '<round request>'` на переднем плане, без фона и опроса. Не добавляй `echo "exit=$?"`: код уже в результате. При `permission_denied` повтори один раз чистую команду; только второй отказ ведёт к остановке с отчётом. Выход из черновика разрешает только зелёный `collect:false`; укажи отличия доставки в отчёте. Финальный ответ без отчёта попытки не зелёный и не парковка. Не печатай секреты.
<!-- claude-delivery:end -->

<!-- visible-session:start -->
### Видимая сессия Linear Workbench

Ты работаешь в сессии Workbench, а не в фоновом процессе. Для этой попытки правило ниже заменяет требования «на переднем плане» и «без фона» в этом задании и в `worker-contract.md`:

- `{{wait_round}}` запусти в фоне и закончи ход строкой `<!-- linear:status:waiting -->`: сессия продолжится, когда команда завершится. Если фоновую команду оборвал лимит времени, запусти её снова: повтор безопасен.
- Сессия открыта в другой папке. Команды выполняй в `{{worktree}}`, файлы читай и правь по абсолютным путям внутри неё.
- Скилл доставки прочитай целиком по пути `{{delivery_skill}}`, даже если `mono:delivery` нет в списке скиллов.
- Готовность оркестратор узнаёт из отчёта попытки: ответ в сессии его не заменяет. Не печатай секреты.
<!-- visible-session:end -->

```bash
{{identity_command}}
```

## Снимок контекста

Цепочка предшественников (полные отчёты открыты на чтение по `reportPath` в `snapshot/predecessors/`): {{chain_context}}
Дизайн (прочитай PNG/JSON из снимка до UI-кода, не копируй в worktree): {{design_context}}
Состав снимка: {{snapshot_note}}.

Запись утверждения:
{{approval}}

<!-- project-brief:start -->
- Бриф: {{project_brief}}
<!-- project-brief:end -->
- PRD: {{prd}}
- Tech Spec: {{spec}}
- Задача: {{issue_body}}
<!-- issue-only:start -->
- Issue-only marker: {{marker}}
- Verified label: {{label}}
- Scope fingerprint: {{fingerprint}}
- Issue-only config: {{issue_only_config}}
- Owner approval: {{owner_approval}}
<!-- issue-only:end -->
- Context seam: {{context_seam}}

## Фаза старта

Начинай сразу после проверки пака и `gate.mjs start --request {{gate_request}}`.
- Переходы: {{moves}}

## Договор AFK

Следуй `{{pack_root}}/references/worker-contract.md`: одна задача, без передачи работы дальше другим агентам и без вопросов пользователю (`AskUserQuestion` / `request_user_input*`, блокеры в почтовый ящик), отчёт перед остановкой. Ты единственный писатель отчётов, комментариев и статусов своей задачи в Linear MCP (`PostComment`/`EditComment`/`UpdateIssue`) с обратным чтением. Оркестратор пишет только стартовые `In Progress` и `dueDate`, «Изменение задачи», «Живой прогон: ...» и свои публикации QA.

## Почтовый ящик

- Отчёт попытки (один файл, пополняется по фазам через `delivery-state.mjs publish`): {{mailbox}}/{{issue}}-mono-deliver.json (запасной {{fallback}}/{{issue}}-mono-deliver.json), формат в `{{pack_root}}/references/worker-contract.md`.
- Пиши при завершении, блокере или остановке. Никогда не коммить `.orchestrator/`.

## Права и восстановление

- Разрешено: эта задача, её записи в Linear MCP, push/PR в `mono:ship`. Запрещено: чужие задачи, слияние, выкладка, закрытие, состояние оркестратора.
- При продолжении потока перечитай комментарий «Изменение задачи» по ссылке, повтори проверку пака и продолжи от последней капсулы. Записанный запрос круга сначала дождись; `request.collectionId=preflight-collect:HEAD:n` с ростом `n`. Смена риска или прав записи идёт новой попыткой на той же ветке.
