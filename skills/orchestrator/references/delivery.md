# Оркестрация: наблюдение, ревью, QA и выкладка

Часть политики `mono:orchestrator`. Читай, пока в `workers.json` есть записи, не разобраны отчёты, открыты ожидания или перед QA, слиянием и выкладкой.

## Ожидания со сроком и события сторожа

Не заканчивай ход на «жду» без открытого ожидания через `scripts/orchestrator/wait.mjs`:
- **Агенты внутри сессии**: `wait.mjs open agent <id> --root <root> --report <путь> [--timeout-sec N]`; укажи агенту путь отчёта и финальную строку `<!-- mono:report-end -->` (сообщение «агент завершён» без файла и маркера ожидание не закрывает).
- **Процессы** (`agent-launch.mjs`, опрос CI, QA, прогоны): `wait.mjs run <helper|ci|qa|live-run|other> <id> --root <root> [--timeout-sec N] -- <команда>` (любой выход закрывает ожидание событием `EVENT:wait-done`).
- **Сроки и журнал**: сроки заданы в `wait.mjs` и конфиге, сон Mac не засчитывается. Срок значит «проверить», не «убить»; продлевай через `wait.mjs extend`, закрывай через `wait.mjs close`. Храни `lastSeq` в `ledger.md` и всегда передавай `--since <seq>` в `wait.mjs events` и `wait.mjs until` (без `--since` журнал перечитается с нуля и повторит старые события, включая `late-remark`).

Фоновый сторож:
`node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono-agent-workflow/orchestrator/<product> --config <конфиг>`
Формат событий:
`<ISO time> EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|gate-ack|halt|idle> <ISSUE-KEY|-> <detail>`

Сторож без модели сам не перезапускает исполнителей, не повторяет неизменное состояние, исключает сон Mac, отличает падение от штатного финала (`stop.mjs`/`retire.mjs`) и не блокирует `dispatch.mjs`, но будит по `waits.json` и `workers.json`.

| Событие | Действие оркестратора |
| --- | --- |
| `deadline` (`stallSec`, `ackWaitSec`) | Проверь PID + `procStart` и свежесть лога/отчёта. Завершён: разбери итог и перезапусти или запиши решение; жив и работает: продли (`wait.mjs extend`). |
| `wait-done` | Проверь код выхода и отчёт; при сетевом обрыве опроса CI/помощника проверь реальное состояние (напр. CI в GitHub) и продолжи. |
| `wake` | Сон Mac штатный (в сроки не идёт). Восстанови упавшие попытки из списка через `resume.mjs` или `dispatch.mjs`. |
| `late-remark` | Новое/обновлённое замечание бота на влитом PR за 14 дней (`late-remarks.json`). Заведи и перечитай задачу, подтверди `late-pr-remarks.mjs ack --root <root> --remark <id> --version <ver> --issue <KEY>` (новые правки замечания остаются в `pending`), обнови `lastSeq` в `ledger.md`. |
| `linear-sync` | Записи в `<root>/reports/linear-outbox/` (первая пачка сразу, не чаще 10 мин, повтор раз в час бодрствования): вызови `linear-sync.mjs pending --root <root>`, примени в Linear через MCP (проверив отсутствие дубля апдейта) и подтверди `linear-sync.mjs ack --root <root> --id <id...>`. Апдейты и закрытие по `skills/deploy/references/project-update.md`, `skills/deploy/references/pack.md` и `templates/project-update.md`: не возвращай закрытые задачи, статус ревью бери из `started`, не завершай `Backlog`/`Paused`/`Canceled`, тематические и полностью отменённые проекты. |
| `dead`, `failed`, `spawn-fail` | Проверь `worker-deaths.json`, продолжай `resume.mjs` по расписанию (1, 5, 15, далее каждые 15 мин). Ответ `waiting: true` значит, что исполнитель не запущен: повтори команду в `retryAt`. При повторе той же причины без коммита, отчёта или записи в Linear выбери выход (`resume.mjs`, `retire.mjs` + `dispatch.mjs --approach-changed` или `retire.mjs`) и запиши «Решил сам:». |
| `completed-without-report` | Ход завершён без отчёта: прочитай последнюю фазу и продолжи ту же сессию через `resume.mjs` с требованием отчёта. |
| `long-command` | Предупреждение после 60 мин бодрствования без прогресса (сторож живых не убивает). Проверь прогресс; при зависании `stop.mjs` и восстанови. |
| `report`, `phase`, `parked`, `green` | Сверь привязку к попытке и `verification_items`. Для `parked` перечитай комментарий в Linear (за погибшего напиши сам в том же ходе) и реши или эскалируй. Для `green` проверь независимый Ship и иди к QA/выкладке. |
| `gate-ack` | Только для старого пути `--gates`: при повторе проверь `consumed/` и `last_resume`. Закрытый ACK пропусти. Если продолжение для этого ACK уже зарегистрировано, не повторяй переходы Linear и `resume.mjs`, закрой ACK по сохранённому плану с `--readback`. Для нового вызови `accept.mjs ack --root <root> --issue <KEY> --attempt <N>`: при `blocked` остановись с причиной; при `applied` выполни переходы из `ack-plan.json`, собери обратное чтение с `planDigest` (для `handshake=resume` сначала `resume.mjs`), закрой `accept.mjs ack ... --readback <файл>`. |
| `screen-check`, `live-run` | Проведи хостовую сверку экранов или живой прогон и запиши результат через `qa.mjs`. |
| `idle` | При простое >5 мин без активных задач запиши интервал и причину в `ledger.md`. |
| `warning`, `phase-rejected`, `halt` | Проверь состояние; предупреждение само не отменяет ожидание и не паркует задачу. |

Пустые пробуждения не пишут владельцу и в `ledger.md`. Живого исполнителя не дёргай. Грязное дерево сохраняй при возобновлении (если поток не возобновляется, паркуй `needs-decision`, не сбрасывая изменения). Лестница восстановления: `resume.mjs` -> `retire.mjs --mode retry` + `dispatch.mjs` -> эскалация владельцу. Материальный дрейф уводи через `scope-drift-needs-handoff` в `mono:handoff`; свой фрагмент `<landing.changelog.fragmentDir>/<KEY>.md` всегда в объёме задачи.

## Барьеры записей и коллектор

При запуске `In Progress` и `dueDate` задаче ставит оркестратор; дальше исполнитель сам пишет и перечитывает свои отчёты, комментарии и статусы в Linear. Кроме этого оркестратор пишет в задаче доставки только стартовые переходы старого `--gates` (`accept.mjs ack`), «Изменение задачи» (включая расхождения сверки экранов; при `passed` комментарий не нужен), «Живой прогон: ...», парковку за погибшего исполнителя и свои публикации QA.

Коллектор запускается с попыткой и ведёт круги ревью вне песочницы исполнителя. Остановившийся коллектор перезапускай: `scripts/orchestrator/collector.mjs start --root <DIR> --issue <KEY> --attempt <N>` (лог `reports/<KEY>-collector-a<N>.log`). Не вызывай `resume.mjs`, пока исполнитель ждёт итог открытого круга.

## Круги ревью и доработка

- **Лимит кругов жёсткий**: 2 строгих круга через все попытки, затем 1 `recheck-only` (новых блокеров не открывает), затем слияние; остаток одной задачей в Triage на PR после слияния.
- **Блокирует только достижимая поломка**: видимый сбой/неверный результат, потеря/порча данных, уязвимость. «Можно строже», гипотетические тесты и новые ограничения не блокируют.
- **Новое обязательство (`taskChange`)**: запиши «Изменение задачи» в Linear словами, вызови `resume.mjs` с `taskChange` (ссылка комментария) и повтори текст и ссылку в файле продолжения. Смена риска, `critical` или прав записи требует новой попытки на той же ветке.
- **Уточнение без нового обязательства**: комментарий с `Без нового обязательства: <причина>`, продолжение без `taskChange`. Чтобы пометить записанный `taskChange` редакционным: опубликуй и перечитай комментарий с `Без нового обязательства: <причина>`, `Обязательства: до и после одинаковы` и строкой `mono-task-change: editorial issue=<KEY> attempt=<n> entry=<номер> url=<ссылка> sha256=<sha256>`, сохрани свежие комментарии и вызови `task-change.mjs mark --request <json>`.
- **Парковка `not-reviewed twice in a row`**: при `environment: ...` почини среду (сон, нагрузка, сеть, вход; при 429/529 подожди 1, 5, 15 мин) и продолжи через `resume.mjs` с `reviewRetry: true` без `taskChange`; при `review: ...` исправь названную причину (правка кода даёт новый коммит, иначе `reviewRetry: true`). Повтор сбора никогда не оформляется как `taskChange`.
- **Размер** (`scripts/change-size.mjs`): пороги >600 строк (>1000 ещё и «больше XL»), >50 файлов и >2 изменений задачи только предупреждают.

### Живой прогон

Если основной сценарий проверяет только оркестратор, ставь `dispatch.mjs --live-run`. Прогон идёт параллельно с ревью и слияние не держит; если его итог нужен до слияния, заранее выключи автослияние (`orchestration.delivery.autoMerge: false`). По `EVENT:live-run` прогони сценарий на указанной голове, опубликуй и перечитай «Живой прогон: ...» и запиши исход:
`node '<корень>/scripts/orchestrator/qa.mjs' live-run --pins '<dispatch/KEY-aN/pins.json>' --head '<SHA>' --outcome passed|failed --report '<comment URL>' [--reason '<текст>'] [--replace]` (`--reason` обязателен при `failed` и `--replace`).
При провале исполнитель чинит в той же попытке; при сбое среды повтори на той же голове (если запись на этой голове уже есть, передай `--replace` и `--reason`).

### Решения по Greptile

В режиме `on-demand` (`orchestration.ship.greptile`) коллектор сам решает `call`/`skip` после чистого ревью. Ручной вызов только ради нового риска до авторешения:
`node <корень>/scripts/orchestrator/collector.mjs decide --root <DIR> --issue <KEY> --attempt <N> --repo <OWNER/REPO> --pr <N> --head <SHA> --decision call --reason <TEXT>`.
Решение окончательно; Ship не ждёт Greptile, поздние замечания уходят в поток после слияния.

### Поздние замечания PR и после слияния

- **До слияния** (после первого зелёного Ship): Deploy проверяет новые и отредактированные замечания. Ответ:
  `node <корень>/scripts/pr-publications.mjs reply --root <ROOT> --issue <KEY> --attempt <N> --repo <OWNER/REPO> --pr <N> --remark <ID> --class safe|dangerous|fixed --reason <TEXT> [--head <SHA>]`.
  `safe` закрывает замечание бота/внешнего автора (для человека с правом записи нужен ещё свежий Ship). При `dangerous` запиши ID в «Изменение задачи», возобнови исполнителя, доведи до зелёного Ship и опубликуй `fixed --head <SHA>` (понизить `dangerous` до `safe` нельзя).
- **После слияния**: сторож проверяет замечания ботов на PR за последние 14 дней (`scripts/late-pr-remarks.mjs`, каждые 10 мин бодрствования) и шлёт `EVENT:late-remark`; порядок обработки и `ack` см. в таблице событий выше.

## Сверка экранов до ревью

Для задачи с утверждённым макетом и рецептом QA (кроме `qa.screenCheck: false` и `hostVerification: true`) `dispatch.mjs` закрепляет `screenCheck`. По `EVENT:screen-check` запусти `mono:qa` в `given-version` на голове первого сбора (`<корень>/references/qa-claude-launch.md` для Claude; на симуляторе сначала займи место):

1. Сохрани пункты: `qa.mjs screen-items --pins <pins> --head <SHA> --items <file>`.
2. Запиши итог в `consumed/KEY-aN/screen-check/<head>.json`: `qa.mjs screen-check --pins <pins> --head <SHA> --findings <file> --report <link>` (без дизайн-снимка: `--outcome passed|mismatches`).
3. Расхождения (`holds`/`blocked`) оформи одним комментарием «Изменение задачи» и передай его ссылку в `--report`; при `passed` комментарий не пишется; при `continue`/`transient` круг ждёт.
4. После двух неудачных кругов по одному экрану выбери исход (правка кода, обновление макета или допустимое отличие; при смене продукта или в проекте владельца спроси владельца). При выборе правки кода верни расхождение исполнителю. Только принятие отличия или обновление макета запиши через `qa.mjs screen-accept --root <root> --issue <KEY> --screen <name> --point <id> --description <text> --decision accept|update-design --reason <text> [--link <URL>]`; для `update-design` обязательно передай `--link <URL>`.

## Независимый QA до слияния

Рецепт берётся из `qa` в `<конфиг>` (+ `.agents/mono-workflow.choices.json`) или из `<!-- mono-qa product: NAME -->` в `<корень>/references/qa-recipes.md`. По умолчанию `qa.beforeMerge: true`: до слияния QA ждёт только задача с риском `risky`; остальные вливай сразу, их проверит QA выпуска (строку «риск задачи не записан» перенеси в список проверки выпуска). При `qa.beforeMerge: false` слияние не ждёт QA, рецепт не составляй; если рецепт уже есть, запускай QA по запросу и один раз перед выпуском (в закрытии «тестировщик по запросу»). При `qa.enabled: false` QA не запускай нигде, включая сверку экранов и выпуск. Нет рецепта: слияние не ждёт, а после первой задачи доставки выполни `node <корень>/scripts/qa-setup.mjs status --root <root> --repo <продукт>`: владельца спрашивай один раз и только при безопасном тестовом месте, рецепт составляй после его «да» (`<корень>/references/qa-recipes.md#согласие-владельца-qaenabled`). Все случаи без ожидания возвращают `not-connected`.

Для ждущей задачи запускай `mono:qa` с ролью `qa` вне копии исполнителя (`<корень>/references/qa-claude-launch.md` или `<корень>/references/qa-gpt-launch.md`). По умолчанию (`qa.earlyStart: true`) старт идёт сразу после подтверждённого отчёта кода и пуша PR параллельно ревью (`false` ждёт зелёный Ship). Слияние требует зелёный Ship и зелёный QA на одном `head` (при `not-connected` достаточно зелёного Ship).

- **Баги**: слияние держат только `blocking` (возвращай в ту же сессию исполнителя обычным `resume.mjs` без «Изменения задачи» и новой попытки). `successor` не держат: после слияния `lists.separate` идут отдельными задачами, визуальные `lists.polish` ждут доводку.
- **Повтор и пауза**: новая сборка проверяется целиком, `expectedItems` не сужай. Прерванный проход продолжается на той же сборке по своим записям, закрытый повторяется с нуля. Прогресс и паузы (`limit|stand|refused|sleep|invalid`) ведёт `qa.mjs progress start|step|pause|settle` (сон: `qa.mjs sleep-check`). Проверка: `delivery-state.mjs qa-status`; перед слиянием обязателен `qa.mjs prepare`.

### Хостовые входы QA

Только хост обновляет `<root>/qa/state.json`: прочитай `revision` (0 при отсутствии файла) до чтения Linear и GitHub, собери свежее постраничное состояние задач и их голов/`merged_at` и запиши через `qa.mjs state-write --root <root> --file <state.json> --expect <revision>`. При конфликте (exit 2) перечитай `revision`, заново собери состояние из Linear и GitHub и запиши снова. Ожидания и отчёты (`task-expected.json`, `task-report.json`, `project-expected.json`, `project-report.json`) сохраняй только через `qa.mjs publish` (при `qa.skills` сначала `scripts/skills-select.mjs`). Ожидания фиксируются до прохода.

### Публикация QA

Через `scripts/orchestrator/qa.mjs` (`--root <state> --issue <KEY> --head <SHA> [--scope task|project]`):
1. Запуск: `<корень>/references/qa-claude-launch.md`, `launch-gpt` или `open` (сессия владельца).
2. Сохранение: `launch-gpt` сохраняет сам; для Claude и владельца вызывай `publish --part report` и `progress settle`.
3. Публикация каждого вердикта (включая `failed` и `unverified`): тело из `publication-body --launch-id <id>`, видео/`.cast` в ресурсы задачи (для `no-behavior` без вложения). Для Claude продолжай того же помощника через `publication-claude-begin`.
4. Подтверждение: перечитай комментарий и скачай вложение через свой Linear, затем `confirm-publication --launch-id <id> --comment-id <id> --body-file <file> [--attachment-id <id> --downloaded-file <path>]` (при сбое остаётся «не опубликовано»).

### Итоговый проход проекта и доводка

Когда осталась ровно одна невлитая задача исполнения (без `Этап`), помимо её `task` QA нужен полный `project` QA на тестовом слиянии по всем R и AE PRD (`heldIssues` и `finalIssue` ведёт `qa/state.json`). Блокирующий баг становится новой утверждённой задачей от удерживаемой ветки; обе задачи остаются в `heldIssues`, итоговый `project` QA цепочки идёт на **последней** удерживаемой задаче после открытия PR всех задач цепочки, затем слияние по порядку.

Для доводки (метка `Доводка`) список замечаний собирает `qa.mjs polish-remarks`:
- Нужен PR: для нового размерного пакета не правь тело задачи и пакет; оцени доработку, поставь `estimate` в Linear (`scripts/linear-estimates.mjs`), запиши прогноз в комментарий и передай `--size-forecast <XS|S|M|L|XL>` в `dispatch.mjs`.
- Правок кода нет: прогони `task` и `project` QA в `main-final` на свежем SHA `main` и закрой через `qa.mjs close-polish --root <root> --config <config> --issue <KEY> --head <SHA> --repo <owner/name>` (exit 2 — ожидание, exit 1 — задача остаётся открытой; для нового пакета без PR очисти `estimate` и запиши «без прогноза, без PR»). Закрытие без проверенного мобильного релиза сохраняет строку «мобильный выпуск решает владелец».

## Очередь на симулятор

Мобильный стенд сначала занимает место через `scripts/sim-seats.mjs hold ... --continuation auto` (веб и терминал без очереди). Запускай тестер только по `granted` (exit 0) с ID тикета; exit 3 ничего не делай, exit 5 перечитай событие, exit 6 задача закрыта. В статусе владельцу печатай `sim-seats.mjs status` дословно под «Очередь на симулятор:». После паузы (`paused`/`stand-failure`) место возвращается и продолжение идёт с `--continuation auto`. Зависший в «ждёт подтверждения остановки» стенд останови по рецепту и подтверди `sim-seats.mjs stopped --evidence ...`.

## Выкладка и закрытие

После зелёного Ship и зелёного QA на одном `head` (или `not-connected`) запускай `mono:deploy` в этой же сессии (при `orchestration.delivery.autoMerge: true` по умолчанию коллектор сам вызывает `scripts/orchestrator/auto-merge.mjs` после зелёного Ship, CI и ревью с соблюдением `control.halt`, QA и жёстких границ; при `false` сливает `mono:deploy`). `mono:deploy` ведёт слияние (`deploy.mjs merge`), проверку версии, откат, закрытие задачи и апдейт проекта (обычные нерелизные `pack`/`none` закрываются сразу; при совпадении дерева с зелёным PR CI дублирующая проверка `main` пропускается; при `waiting-validation` повтори команду). После закрытия сними исполнителя через `retire.mjs --mode closeout` и сообщи итог владельцу.
