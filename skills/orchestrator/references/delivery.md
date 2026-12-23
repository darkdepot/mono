# Оркестрация: наблюдение, ревью, QA и выкладка

Часть политики `mono:orchestrator`. Читай, пока в `workers.json` есть записи, не разобраны отчёты, открыты ожидания или перед QA, слиянием и выкладкой.

## Ожидания со сроком и события сторожа

Единое правило: не заканчивай ход на «жду» без открытого ожидания со сроком через `scripts/orchestrator/wait.mjs`.

- **Агенты внутри сессии**: `wait.mjs open agent <id> --root <root> --report <путь> [--timeout-sec N]`; в задании агента укажи путь отчёта и финальную строку `<!-- mono:report-end -->`. Сообщение клиента «агент завершён» без этого файла и маркера ожидание не закрывает.
- **Процессы** (помощники `agent-launch.mjs`, опрос CI, QA, прогоны): `wait.mjs run <helper|ci|qa|live-run|other> <id> --root <root> [--timeout-sec N] -- <команда>`. Выход с любым кодом (включая обрыв сети) закрывает ожидание событием `EVENT:wait-done`.
- **Сроки и пробуждение**: сроки по умолчанию заданы в `wait.mjs` и настройках продукта, сон Mac в них не идёт. Срок значит «проверить», не «убить»; продлевай через `wait.mjs extend`, закрывай через `wait.mjs close`. Храни последний разобранный номер события `lastSeq` в `ledger.md` и всегда передавай `--since <seq>` и в `wait.mjs events --root <root> --since <seq>`, и в `wait.mjs until --root <root> --since <seq>` (без `--since` журнал перечитывается с нуля и старые события, включая `late-remark`, вернутся повторно).

Фоновый сторож запускается командой `node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono-agent-workflow/orchestrator/<product> --config <конфиг>` и печатает:
`<ISO time> EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|gate-ack|halt|idle|login-expiring|login-expired> <ISSUE-KEY|-> <detail>`

Сторож без модели сам не перезапускает исполнителей, не повторяет неизменное состояние, исключает сон Mac и отличает падение от законченного хода, отчёта, парковки и намеренной остановки (`stop.mjs` / `retire.mjs`). Он не блокирует `dispatch.mjs`, но будит по `waits.json` и `workers.json`.

| Событие | Действие оркестратора |
| --- | --- |
| `deadline` (ожидание, `stallSec`, `ackWaitSec`) | Проверь PID + `procStart` и свежесть лога/отчёта. Если процесс завершился, разбери итог и перезапусти или запиши решение; если жив и работает, продли (`wait.mjs extend`). |
| `wait-done` | Проверь код выхода и отчёт; при обрыве опроса CI или помощника проверь реальное состояние (например, CI в GitHub) и продолжи. |
| `wake` | Сон Mac штатный (в сроки и попытки не идёт). Проверь список упавших из события и восстанови нужные попытки через `resume.mjs` или `dispatch.mjs`. |
| `late-remark` | Новое или отредактированное замечание бота на влитом PR за последние 14 дней (`late-remarks.json`). Заведи и перечитай задачу исправления в Linear, затем подтверди версию через `late-pr-remarks.mjs ack --root <root> --remark <id> --version <ver> --issue <KEY>` и обнови `lastSeq` в `ledger.md`. |
| `linear-sync` | Новые или оставшиеся записи в `<root>/reports/linear-outbox/` (первая пачка сразу, не чаще раза в 10 мин бодрствования, далее напоминание раз в час бодрствования): выполни `linear-sync.mjs pending --root <root>`, внеси обновления в Linear через MCP и подтверди через `linear-sync.mjs ack --root <root> --id <id...>`. Перед публикацией апдейта проверь в Linear, нет ли уже такого (если продукт ведут две машины). Апдейты, выпуски и закрытие проектов делай по `skills/deploy/references/project-update.md`, `skills/deploy/references/pack.md` и `templates/project-update.md`: не возвращай закрытые задачи в работу или ревью, бери статус ревью только среди состояний типа `started`, не завершай автоматически `Backlog`/`Paused`/`Canceled`, тематические проекты и проекты, где все задачи отменены. |
| `dead`, `failed`, `spawn-fail` | Проверь причину (`worker-deaths.json`) и продолжай попытку через `resume.mjs` по расписанию (1, 5, 15 мин, далее каждые 15). При повторе той же причины без коммита, отчёта или записи в Linear выбери выход (`resume.mjs`, `retire.mjs` + `dispatch.mjs --approach-changed` или `retire.mjs`) и запиши «Решил сам:». |
| `completed-without-report` | Ход завершён без отчёта (не зелёный и не парковка): прочитай последнюю фазу и продолжи ту же сессию через `resume.mjs` с требованием отчёта. |
| `long-command` | Предупреждение после 60 мин бодрствования команды или тишины без прогресса (сторож живых не убивает). Проверь прогресс; при зависании останови через `stop.mjs` и восстанови. |
| `report`, `phase`, `parked`, `green` | Сверь привязку к попытке и `verification_items` против каждой строки задачи. Для `parked` перечитай комментарий в Linear (за погибшего исполнителя напиши и перечитай сам в том же ходе) и реши или эскалируй. Для `green` проверь независимую проверку Ship и иди к QA/выкладке. |
| `gate-ack` | Только для старого пути `--gates`: при повторе после сбоя сначала проверь `consumed/` и `last_resume` в `workers.json`, и если ack уже закрыт или продолжение зарегистрировано, пропусти выполненные переходы и `resume.mjs`. Для нового ack вызови `accept.mjs ack --root <root> --issue <KEY> --attempt <N>` без `--readback`: при `blocked` плана нет, сообщи причину и остановись; при `applied` выполни переходы Linear из `ack-plan.json`, собери обратное чтение с `planDigest`, для `handshake=resume` сначала вызови `resume.mjs`, затем закрой ack через `accept.mjs ack ... --readback <файл>`. |
| `screen-check`, `live-run` | Выполни хостовую сверку экранов или живой прогон и запиши результат через `qa.mjs`. |
| `login-expiring`, `login-expired` | Сообщи владельцу, какой движок и профиль требуют входа. |
| `idle` | При простое >5 мин без активных задач запиши интервал и причину в `ledger.md`. |
| `warning`, `phase-rejected`, `halt` | Проверь состояние; предупреждение само по себе не отменяет ожидание и не паркует задачу. |

Пробуждения без изменений не пишут владельцу и в `ledger.md`. Живого и продвигающегося исполнителя не дёргай. Грязное дерево сохраняй при возобновлении потока (если поток не возобновляется, паркуй `needs-decision`, не сбрасывая изменения). Лестница восстановления: `resume.mjs` -> `retire.mjs --mode retry` + `dispatch.mjs` -> эскалация владельцу после исчерпания лестницы. Материальный дрейф переводи через `scope-drift-needs-handoff` в `mono:handoff`; собственный фрагмент релиза задачи (`<landing.changelog.fragmentDir>/<KEY>.md`) всегда в объёме задачи.

## Барьеры записей и коллектор

Исполнитель сам пишет и перечитывает отчёты, комментарии и статусы своей задачи в Linear. В задаче доставки оркестратор пишет только стартовые переходы старого пути `--gates` (последовательность `accept.mjs ack` в таблице выше), «Изменение задачи» (включая расхождения сверки экранов; при `passed` комментарий не нужен), «Живой прогон: ...», парковку за погибшего исполнителя и свои публикации QA.

Коллектор запускается с попыткой и ведёт круги ревью вне песочницы исполнителя. Остановившийся коллектор перезапускай командой `scripts/orchestrator/collector.mjs start --root <DIR> --issue <KEY> --attempt <N>` и смотри `reports/<KEY>-collector-a<N>.log`. Не отправляй `resume.mjs` исполнителю, пока он ждёт результат открытого круга.

## Круги ревью и доработка

- **Предел кругов жёсткий**: 2 строгих круга через все попытки, затем 1 перепроверка исправлений (`recheck-only`, новых блокеров не открывает), затем слияние; остаток одной задачей в Triage на PR после слияния.
- **Блокирует только достижимая поломка**: видимый сбой или неверный результат, потеря/порча данных, уязвимость. «Можно строже», гипотетические тесты и новые ограничения не блокируют.
- **Новое обязательство (`taskChange`)**: запиши «Изменение задачи» в Linear словами, затем вызови `resume.mjs` с `taskChange` (ссылка комментария) и повтори текст и ссылку в файле продолжения. Смена риска, `critical` или прав записи требует новой попытки на той же ветке.
- **Уточнение без нового обязательства**: напиши комментарий с `Без нового обязательства: <причина>` и продолжи без `taskChange`. Чтобы пометить уже записанный `taskChange` редакционным, запиши и перечитай комментарий с `Без нового обязательства: <причина>`, `Обязательства: до и после одинаковы` и строкой `mono-task-change: editorial issue=<KEY> attempt=<n> entry=<номер> url=<ссылка> sha256=<sha256>`, сохрани свежие комментарии и запусти `task-change.mjs mark --request <json>`.
- **Парковка `not-reviewed twice in a row`**: при `environment: ...` восстанови среду (сон, нагрузка, сеть, вход; при 429/529 подожди 1, 5, 15 мин) и продолжи через `resume.mjs` с `reviewRetry: true` без `taskChange`; при `review: ...` исправь названную причину (правка кода даёт новый коммит, иначе `reviewRetry: true`). Повтор сбора никогда не оформляется как `taskChange`.
- **Размер** (`scripts/change-size.mjs`): пороги >1000 строк («больше XL»), >50 файлов и >2 изменений задачи только предупреждают.

### Живой прогон

Если основной сценарий проверяет только оркестратор, закрепляй `dispatch.mjs --live-run`. По `EVENT:live-run` прогони сценарий на указанной голове, опубликуй и перечитай «Живой прогон: ...» в задаче и запиши исход:
`node '<корень>/scripts/orchestrator/qa.mjs' live-run --pins '<dispatch/KEY-aN/pins.json>' --head '<SHA>' --outcome passed|failed --report '<comment URL>' [--reason '<текст>'] [--replace]`.
При провале исполнитель чинит в той же попытке; при сбое среды повтори прогон на той же голове.

### Решения по Greptile

В режиме on-demand (`orchestration.ship.greptile`) коллектор сам выбирает `call` или `skip` после чистого ревью. Вызывай вручную только ради конкретного нового риска до автоматического решения:
`node <корень>/scripts/orchestrator/collector.mjs decide --root <DIR> --issue <KEY> --attempt <N> --repo <OWNER/REPO> --pr <N> --head <SHA> --decision call --reason <TEXT>`.
Решение окончательно; Ship не ждёт ответа Greptile, пришедшие позже замечания уходят в поздние.

### Поздние замечания PR и после слияния

**До слияния** (после первого зелёного Ship): Deploy проверяет каждое новое или отредактированное замечание. Отвечай командой:
`node <корень>/scripts/pr-publications.mjs reply --root <ROOT> --issue <KEY> --attempt <N> --repo <OWNER/REPO> --pr <N> --remark <ID> --class safe|dangerous|fixed --reason <TEXT> [--head <SHA>]`.
`safe` закрывает замечание бота или внешнего автора (для человека с правом записи нужен ещё свежий Ship). При `dangerous` запиши ID в «Изменение задачи», возобнови исполнителя, доведи исправление до зелёного Ship и опубликуй `fixed --head <SHA>` (понизить `dangerous` до `safe` нельзя).

**После слияния**: сторож в фоновом режиме сам проверяет новые и отредактированные замечания ботов на PR, влитых за последние 14 дней (каждые 10 мин бодрствования через `scripts/late-pr-remarks.mjs`, журнал `<root>/late-remarks.json`), и шлёт `EVENT:late-remark <repo> <pr> <id> version=<ver>` без записей в Linear. Заведи и перечитай задачу исправления, затем подтверди точную версию командой `node '<корень>/scripts/late-pr-remarks.mjs' ack --root <root> --remark <id> --version <ver> --issue <KEY>` (новые правки замечания остаются в `pending`) и сохрани `lastSeq` в `ledger.md`.

## Сверка экранов до ревью

Для задачи с утверждённым макетом в продукте с рецептом QA (кроме `qa.screenCheck: false` и `hostVerification: true`) `dispatch.mjs` закрепляет `screenCheck`. По `EVENT:screen-check` запусти `mono:qa` в `given-version` на голове первого сбора (`<корень>/references/qa-claude-launch.md` для Claude; на симуляторе сначала займи место).

1. Сохрани список пунктов: `qa.mjs screen-items --pins <pins> --head <SHA> --items <file>`.
2. Запиши итог в `consumed/KEY-aN/screen-check/<head>.json`: `qa.mjs screen-check --pins <pins> --head <SHA> --findings <file> --report <link>` (без дизайн-снимка: `--outcome passed|mismatches`).
3. Расхождения (`holds` / `blocked`) оформи одним комментарием «Изменение задачи» и передай его ссылку в `--report`; при `passed` комментарий не пишется; при `continue` / `transient` круг ждёт продолжения.
4. После двух неудачных кругов доработки одного экрана выбери исход (правка кода, обновление макета или допустимое отличие; при смене продукта или в проекте владельца спроси владельца). Принятие или обновление макета запиши через `qa.mjs screen-accept --root <root> --issue <KEY> --screen <name> --point <id> --description <text> --decision accept|update-design --reason <text> [--link <URL>]`.

## Независимый QA до слияния

Рецепт берётся из `qa` в `<конфиг>` (с наложением `.agents/mono-workflow.choices.json`) или из `<!-- mono-qa product: NAME -->` в `<корень>/references/qa-recipes.md`. Проверка включена по умолчанию (`qa.beforeMerge: true`); `false` отключает ожидание тестера («тестировщик по запросу», прогон по запросу и перед релизом), возвращая `not-connected`. Если рецепта нет, проверка тоже возвращает `not-connected` и слияние идёт с пометкой «тестировщик ещё не настроен», после чего оркестратор собирает рецепт (`<корень>/references/qa-recipes.md#recipe-setup-by-the-agent`).

Запускай `mono:qa` на хосте с ролью `qa` вне копии исполнителя (`<корень>/references/qa-claude-launch.md` или `<корень>/references/qa-gpt-launch.md`). По умолчанию (`qa.earlyStart: true`) запускай QA сразу после подтверждённого отчёта о коде и пуша PR, параллельно ревью (`false` ждёт зелёный Ship). Когда QA подключён, слияние требует зелёный Ship и зелёный QA на одном `head`; при `not-connected` (отключён или нет рецепта) достаточно зелёного Ship.

- **Баги**: слияние держат только `blocking` (отправляй в ту же сессию исполнителя обычным `resume.mjs` без «Изменения задачи» и новой попытки). `successor` не держат слияние: после слияния `lists.separate` заводятся отдельными задачами, а визуальные `lists.polish` ждут доводку.
- **Повтор и пауза**: со второго прохода заполняй `purpose`, `recipeDigest` (`qa.mjs digest`) и `recheck` (или `fullPass: {reason}`), не сужая `expectedItems` вручную. Прогресс и паузы (`limit|stand|refused|sleep|time-limit`) ведёт `qa.mjs progress start|step|pause|settle` (сон: `qa.mjs sleep-check`). Проверка состояния: `delivery-state.mjs qa-status`, перед слиянием обязателен `qa.mjs prepare`.

### Хостовые входы QA

Только хост обновляет `<root>/qa/state.json`: сначала прочитай текущий `revision` из `<root>/qa/state.json` (0, если файла нет) до чтения Linear и GitHub, собери свежее постраничное состояние задач проекта в Linear и их голов/`merged_at` в GitHub и запиши через `qa.mjs state-write --root <root> --file <state.json> --expect <revision>`. При конфликте (exit 2) перечитай `revision`, заново собери состояние из Linear и GitHub и запиши снова. Ожидания и отчёты (`task-expected.json`, `task-report.json`, `project-expected.json`, `project-report.json`) сохраняй только через `qa.mjs publish` (при `qa.skills` сначала `scripts/skills-select.mjs`). Ожидания фиксируются независимо до прохода.

### Публикация QA

Через `scripts/orchestrator/qa.mjs` (`--root <state> --issue <KEY> --head <SHA> [--scope task|project]`):
1. Запуск: `<корень>/references/qa-claude-launch.md`, `launch-gpt` или `open` (сессия владельца).
2. Сохранение: `launch-gpt` сохраняет сам; для Claude и владельца вызывай `publish --part report` и `progress settle`.
3. Публикация каждого вердикта (включая `failed` и `unverified`): тело из `publication-body --launch-id <id>`, видео/`.cast` в ресурсы задачи (разрешение владельца 07.12.2026; для `no-behavior` без вложения). Для Claude продолжай того же помощника через `publication-claude-begin`.
4. Подтверждение: перечитай комментарий и скачай вложение через свой Linear, затем вызови `confirm-publication --launch-id <id> --comment-id <id> --body-file <file> [--attachment-id <id> --downloaded-file <path>]`. При сбое остаётся «не опубликовано».

### Итоговый проход проекта и доводка

Когда осталась ровно одна невлитая задача исполнения (без `Этап`), помимо её `task` QA нужен полный `project` QA на тестовом слиянии по всем R и AE PRD (`heldIssues` и `finalIssue` ведёт `qa/state.json`). Блокирующий баг итогового прохода становится новой утверждённой задачей от удерживаемой ветки; обе задачи остаются в `heldIssues`, итоговый `project` QA цепочки исправлений выполняется на **последней** удерживаемой задаче (после открытия PR всех задач цепочки), затем задачи сливаются по порядку.

Для доводки (метка `Доводка`, проверка `polish-gate.mjs kind`) список замечаний собирает `qa.mjs polish-remarks`:
- Если нужен PR, для нового размерного пакета не правь тело задачи и пакет: оцени размер доработки по замечаниям QA, поставь `estimate` в Linear (`scripts/linear-estimates.mjs`), запиши прогноз в комментарий и передай `--size-forecast <XS|S|M|L|XL>` в `dispatch.mjs`.
- Если правок кода нет, прогони `task` и `project` QA в `main-final` на свежем SHA `main` и закрой через `qa.mjs close-polish --root <root> --config <config> --issue <KEY> --head <SHA> --repo <owner/name>` (для нового пакета без PR очисти `estimate` и запиши «без прогноза, без PR»). Закрытие проекта без проверенного мобильного релиза сохраняет строку «мобильный выпуск решает владелец».

## Очередь на симулятор

Каждый мобильный стенд на хосте сначала занимает место через `scripts/sim-seats.mjs hold ... --continuation auto` (веб и терминал без очереди). Запускай тестер только по `granted` (exit 0), передавая ID тикета; при exit 3 ничего не делай, при exit 5 перечитай событие, при exit 6 задача закрыта. В статусе владельцу печатай `sim-seats.mjs status` дословно под «Очередь на симулятор:». После паузы (`paused` / `stand-failure`) место возвращается и продолжение встаёт с `--continuation auto`. Зависший в «ждёт подтверждения остановки» стенд останови по рецепту и подтверди `sim-seats.mjs stopped --evidence ...`.

## Выкладка и закрытие

После зелёного Ship и зелёного QA на одном `head` (или `not-connected`, когда QA отключён или без рецепта) запусти `mono:deploy` в этой же сессии продукта (по умолчанию `orchestration.delivery.autoMerge: true`: коллектор запускает `scripts/orchestrator/auto-merge.mjs` после зелёного Ship, CI и ревью с соблюдением `control.halt`, QA и жёстких границ; при `false` слияние ведёт `mono:deploy`). `mono:deploy` отвечает за слияние (`deploy.mjs merge` с повторной проверкой ворот и QA), проверку версии, откат, закрытие задачи и апдейт проекта (обычные нерелизные `pack`/`none` закрываются сразу, а при совпадении дерева с зелёным PR CI дублирующая проверка `main` пропускается; при `waiting-validation` повтори ту же команду). После закрытия сними исполнителя через `retire.mjs --mode closeout` и сообщи итог владельцу.
