# Оркестрация: ревью, QA и выкладка

Часть политики `mono:orchestrator`. Читай перед ревью, проверкой, слиянием и выкладкой, либо пока в `workers.json` есть уже начатые фоновые работы.

## Основной путь: видимые сессии, ревью и ожидание

- **Возврат и ожидание**: исполнитель доводит проверки GitHub до зелёных на `HEAD` и возвращает PR сообщением. Отдельного наблюдателя взамен сторожа нет: состояние живёт в Linear, PR и `ledger.md`. После сна, обрыва или конца лимита напиши той же сессии; если не отвечает — открой новую в той же ветке (`<корень>/references/workbench.md#видимые-сессии-ролей-основной-путь`).
- **Ревью на другой модели**: на открытый PR с зелёными проверками открой отдельную видимую сессию ревьюера (`mono:review code`) на модели другого семейства (`<корень>/references/workbench.md`). Только чтение, проверяет точный `HEAD`. Лимит прежний: 2 строгих круга и 1 `recheck-only` без новых блокеров, остаток — одной задачей в Triage. Блокируют только достижимые поломки (видимый сбой, неверный результат, потеря/порча данных, уязвимость); советы и новые ограничения не блокируют. Замечания возвращай в сессию исполнителя.
- **Живой прогон**: если основной сценарий проверяет управляющая сессия, прогони его на `HEAD`, опубликуй и перечитай «Живой прогон: ...» в задаче и запиши исход: `node '<корень>/scripts/orchestrator/qa.mjs' live-run --root <DIR> --issue <KEY> --head <SHA> --outcome passed|failed --report <comment URL> [--reason <текст>] [--replace]` (`--reason` обязателен при `failed` и `--replace`; для старых попыток по-прежнему `--pins`).

## Сверка экранов до ревью

Для задачи с утверждённым макетом и рецептом QA (кроме `qa.screenCheck: false` и `hostVerification: true`) запусти `mono:qa` в `given-version` на проверяемом `HEAD` (для мобильного стенда прямой задачи займи место без номера попытки: `sim-seats.mjs hold --config <конфиг> --kind pinned --issue <KEY> --head <SHA> --expectations <digest> --repo <копия> --continuation auto`, либо `--kind stand --issue <KEY> --launch <id>` без списка ожиданий):

1. Сохрани пункты: `qa.mjs screen-items --root <DIR> --issue <KEY> --head <SHA> --items <file> [--design <design.json>]` (привязка `--design` сохраняется вместе со списком; для уже начатых фоновых попыток — `--pins <pins>`, результат в `consumed/KEY-aN/screen-check/<head>.json`).
2. Запиши итог: `qa.mjs screen-check --root <DIR> --issue <KEY> --head <SHA> (--findings <file> | --outcome passed|mismatches [--replace --reason <текст>]) --report <link>` (сохранённый в `screen-items` макет подхватывается автоматически; повторный `--outcome` на том же `HEAD` требует `--replace --reason`).
3. Расхождения (`holds`/`blocked`) оформи комментарием «Изменение задачи» и верни исполнителю; при `passed` комментарий не пишется.
4. После двух неудачных кругов по одному экрану выбери исход (правка кода, обновление макета или допустимое отличие; при смене продукта или в проекте владельца спроси владельца). Принятие отличия или обновление макета запиши через `qa.mjs screen-accept --root <root> --issue <KEY> --screen <name> --point <state>/<point> --description <text> --decision accept|update-design --reason <text> [--link <URL>]`.

## Независимый QA до слияния

Рецепт берётся из `qa` в `<конфиг>` (+ `.agents/mono.choices.json`) или из `<!-- mono-qa product: NAME -->` в `<корень>/references/qa-recipes.md`. По умолчанию `qa.beforeMerge: true`: до слияния QA ждёт только задача с риском `risky` (не выпуск). Риск бери словом из строки «Риск:» раздела «Ревью-гейт» задачи и передавай в `qa.mjs prepare --pr <N> --risk <риск>` и в поле `risk` запроса `deploy.mjs` (если есть старая запись попытки и они расходятся, действует более строгий риск; без риска и старой записи слияние идёт как раньше, команда явно говорит, что риск не указан — перенеси задачу в проверку выпуска). При `qa.beforeMerge: false` слияние не ждёт QA; при `qa.enabled: false` QA не запускай нигде. Нет рецепта: после первой задачи выполни `qa-setup.mjs status` и спроси владельца один раз при безопасном тестовом месте (`<корень>/references/qa-recipes.md#согласие-владельца-qaenabled`).

Для ждущей задачи открой [отдельную видимую сессию QA](<корень>/references/workbench.md#отдельная-сессия-qa) (можно параллельно ревью после пуша PR, если `qa.earlyStart` не `false`); при необходимости передай личный выбор моделей через `--personal-roles` (старая запись попытки читается как раньше, иначе действует живой профиль). После подтверждённой публикации убери сессию в архив.

- **Баги**: слияние держат только `blocking` (возвращай в сессию исполнителя без «Изменения задачи»). `successor` не держат: после слияния `lists.separate` идут отдельными задачами, визуальные `lists.polish` ждут доводку.
- **Перепроверка после правки**: новый проход со своим списком (точка отсчёта — последняя сборка этой задачи с законченным полным проходом; разница — `qa.mjs release-scope` + `git diff` тестовых слияний; список: всё не `passed`, каждое изменение, соседнее и главный сценарий; целиком, если точки отсчёта нет, diff крупный или попадает под `risky`; `project` и доводка всегда целиком).
- **Повтор и пауза**: прогресс ведёт `qa.mjs progress start|step|pause|settle` (сон: `qa.mjs sleep-check`); перед слиянием обязателен `qa.mjs prepare`.

### Проверка выпуска

Один раз перед выпуском проверь всё изменённое с прошлого выпуска и соседние сценарии (при наличии рецепта):

1. **Состав**: `qa.mjs release-scope --root <root> --repo <копия> --from <прошлый тег> --to <SHA выпуска> [--risks <json|file>]` (рискованные и без записанного риска первыми; карту `--risks` `{"KEY":"tiny|standard|deep|risky"}` собери из строки «Риск:» раздела «Ревью-гейт» задач выпуска). Свяжи задачи с задачей выпуска (`isRelatedTo`); видео лежит в ней.
2. **Ожидания и проход**: 3–5 главных рисков, сквозной сценарий, «Готово, когда» и строки «QA пропустил» (`mode: given-version`, `purpose: release`, `scope: task`), первым пунктом готовность среды; затем обычный проход `mono:qa`.
3. **Решение и отчёт**: ошибки чини/убирай и перепроверяй; непроверенное изменённое допроверяй; рискованное непроверенное выпускать нельзя. В отчёте — что работает/сломано/не проверено, время прохода и строка `Решение: выпускаем|проверяем дальше, потому что <причина>`. В задаче починки пропущенной ошибки: `QA пропустил: <что>, <почему>, <какой тест теперь ловит>`.

### Хостовые входы QA

Только хост обновляет `<root>/qa/state.json`: прочитай `revision` (0 без файла), собери состояние задач из Linear и GitHub и запиши через `qa.mjs state-write --root <root> --file <state.json> --expect <revision>` (при exit 2 перечитай и повтори). Ожидания и отчёты сохраняй только через `qa.mjs publish` (при `qa.skills` сначала `scripts/skills-select.mjs`).

### Публикация QA

Через `scripts/orchestrator/qa.mjs` (`--root <state> --issue <KEY> --head <SHA> [--scope task|project]`):
1. Основной запуск — [отдельная сессия QA](<корень>/references/workbench.md#отдельная-сессия-qa) через `open` (вне Workbench: `launch-gpt` или помощник Claude).
2. Сохранение и закрытие: `publish --part report`, затем `progress settle` (для `no-behavior` проход закрывает сам отчёт).
3. Публикация любого вердикта: тело из `publication-body --launch-id <id>` и главное видео в задаче Linear, обратное чтение, скачивание видео и `confirm-publication --launch-id <id> --comment-id <id> --body-file <file> [--attachment-id <id> --downloaded-file <path>]`. Для закрытого прохода с видео неподтверждённая публикация остаётся долгом и слияние не держит (для `no-behavior` подтверждение нужно до слияния).

### Итоговый проход проекта и доводка

На последней невлитой задаче исполнения проекта помимо `task` QA нужен полный `project` QA (`heldIssues`/`finalIssue` в `qa/state.json`). Блокирующий баг идёт новой задачей в `heldIssues`, итоговый `project` QA — на последней удерживаемой задаче, затем слияние по порядку. Для метки `Доводка` замечания собирает `qa.mjs polish-remarks`; без правок кода закрывай `qa.mjs close-polish` на свежем SHA `main` (`main-final`; сохраняется строка «мобильный выпуск решает владелец»).

## Очередь на симулятор

Мобильный стенд занимает место через `scripts/sim-seats.mjs hold ... --continuation auto` (веб и терминал без очереди; для прямой проверки `given-version` без фоновой попытки используй `--kind pinned --issue <KEY> --head <SHA> --expectations <digest> --repo <копия>` или `--kind stand --issue <KEY> --launch <id>`). Запускай тестер только по `granted` (exit 0); в статусе печатай `sim-seats.mjs status` под «Очередь на симулятор:»; после завершения останови стенд и подтверди `sim-seats.mjs stopped --evidence ...`.

## Выкладка и закрытие

После чистого ревью другой моделью, зелёных проверок GitHub и пройденного QA на одном `head` (или `not-connected`) запускай `mono:deploy` в управляющей сессии (`<корень>/skills/deploy/SKILL.md`): опубликуй описание через `ship-pr.mjs body` (если ещё не обновлено последним действием), передай в `deploy.mjs merge --request <файл>` поля `pr` и `risk` без `workerAttempt`, пройди цели, выполни `outcome`, закрой задачу, архивируй сессии ролей и сообщи итог владельцу. Если PR уже слит мимо `mono:deploy`, запиши факт через `deploy.mjs merge --already-merged` и проведи `check`/`outcome` (если QA проверял прежний коммит Ship, скажи честно в итоге). Для уже начатых фоновых задач после закрытия сними попытку через `retire.mjs --mode closeout`.

## Для уже начатых работ (фоновый путь)

Разделы ниже относятся только к уже начатым попыткам в `workers.json`.

### Ожидания со сроком и события сторожа

Открывай ожидания через `wait.mjs open agent <id> --root <root> --report <путь>` (укажи агенту финальную строку `<!-- mono:report-end -->`) или `wait.mjs run <kind> <id> --root <root> -- <команда>` (выход закрывает ожидание событием `wait-done`); сроки по `stallSec`, сон не засчитывается, проверяй PID + `procStart`, храни `lastSeq` в `ledger.md` и передавай `--since <seq>`. Фоновый сторож: `node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono/orchestrator/<product> --config <конфиг>`. Формат событий:
`<ISO time> EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|halt|idle> <ISSUE-KEY|-> <detail>`

- Реакции: `deadline`/`long-command` — проверь PID + `procStart` и свежесть лога, продли (`wait.mjs extend`) или восстанови; `wait-done` — проверь код выхода и отчёт (при обрыве опроса CI сверь GitHub); `wake`/`dead`/`failed`/`spawn-fail`/`completed-without-report` — продолжай `resume.mjs` (ответ `waiting: true` значит, что исполнитель не запущен — повтори в `retryAt`), при `parked` (лимит/перегрузка) переходи на запасную модель (`dispatch.md`); `linear-sync` — `linear-sync.mjs pending`, примени в Linear и `ack`; `late-remark` — заведи задачу и `late-pr-remarks.mjs ack`; `green` — проверь Ship и иди к QA/выкладке; пустые пробуждения не пиши. Дрейф объёма уводи через `scope-drift-needs-handoff` в `mono:handoff`.

### Барьеры записей и коллектор

В уже начатых фоновых задачах исполнитель пишет свою задачу в Linear сам; оркестратор пишет старт (`In Progress` и `dueDate`), «Изменение задачи», «Живой прогон: ...», парковку за погибшего и свои публикации QA.

- Коллектор перезапускай через `collector.mjs start`; при `taskChange` запиши «Изменение задачи» в Linear и передай в `resume.mjs` (редакционная пометка — `task-change.mjs mark`); сбои `not-reviewed` по `environment` ждут паузу коллектора сами, по `review` — `reviewRetry: true` без `taskChange`; обнуление сбоя самого Mono — `rounds.mjs void`; ручной Greptile — `collector.mjs decide --decision call`; ответы на поздние замечания PR до слияния — `pr-publications.mjs reply`. Автослияние (`auto-merge.mjs`) работает при `orchestration.delivery.autoMerge: true`. Лестница восстановления: `resume.mjs` -> `retire.mjs --mode retry` + `dispatch.mjs` -> эскалация.
