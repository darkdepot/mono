# Changelog

All notable changes to Mono Agent Workflow are documented in this file.

This project follows Semantic Versioning. Breaking workflow or adapter contract changes require a major version bump after `v1.0.0`; before `v1.0.0`, they must be called out explicitly in release notes.

## [Unreleased]

## [0.85.0] - 2026-12-24

<!-- fragment: MONO-1121 sha256:d028e7f82497fef5abbec1c8d53c8fc8d891825a5a906c3e58d265a722381ba7 -->
- Shared plugin roles in `agents/` (`mono:idea`, `mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:issue`, `mono:qa` alongside `mono:{linear,code,web}-scout`) replace per-product `~/.claude*/agents` role generation in both Workbench and regular Claude Code, removing `handoff-check` and old per-product templates; updates safely archive unchanged `mono-*-wb-*.md` files matching `workbench/agent-files.json` into `~/.mono-agent-workflow/archive/agent-files/<date>/` without deleting files or touching modified, foreign, or `workers.json`-referenced entries (MONO-1121)

<!-- fragment: MONO-1125 sha256:871ef0c99ad9bb8f7d63ef5cc779d642258ae2961074badb007ad2a63742afb8 -->
- Исполнитель ведёт один пополняемый отчёт попытки `reports/<KEY>-mono-deliver.json` вместо четырёх (с запасным чтением старых `phase-*.json` для незавершённых попыток и учётом единого отчёта в `wave-cost` и `chain-snapshot`) (MONO-1125).

<!-- fragment: MONO-1126 sha256:926245980ff87534f1a4e25d6d785a1373d4a855a72fb2f2d4404252c3c498ca -->
- Сокращены чтения и записи Linear: узкое обратное чтение статуса и `updatedAt` после записи, однократное чтение проекта/брифа/PRD на этап, отказ от новых служебных задач с меткой `Этап` (решения в комментарии на проекте при сохранении работы начатых проектов), сверка брифа и `idea-gate.mjs verify` только по машинному блоку без побайтного сравнения прозы, а также добавлены примеры узких запросов нового Linear MCP в `references/linear-links.md` (MONO-1126)

<!-- fragment: MONO-1127 sha256:150cd0cd5aa1b44fb954251ac3ba3c2fc824ebddf5ac3597f7559e9c72396a4f -->
- Проверка настроек (`settings-check.mjs`) собирает снимок читателей один раз и делает один запрос списка плагинов Codex вместо до 6, а при медленном или не отвечающем Codex выдаёт предупреждение вместо отказа (MONO-1127).
- Поиск квитанций ревью (`review-rounds.mjs`, `gate.mjs`) сужает чтение `evidenceRoot/history` по дате `pins.json` попытки (с запасом 60 с и проверкой `max(mtime, ctime)` и жёстких ссылок), пропускает обход `sourceReceipts` для попытки `a1`, объединяет проход `attemptContext` и не перечитывает историю при сверке `contractDigest` (MONO-1127).
- Защищённое хранилище (`decision-storage.mjs`) в `workerGrants` и `localGrantStamp` собирает права и проверки попыток только с живых записей `workers.json` и их `pins.json`, а из остальных `dispatch/*/pins.json` дочитывает только существующие на диске `evidenceRoot` для защиты каталогов доказательств (MONO-1127).

<!-- fragment: MONO-1141 sha256:7c582e37fdaa6040382f65e8eed89ee5bc1fb9d7b3950634f2cf20dcd80660bc -->
- Упрощён отчёт о скорости `scripts/speed-report.mjs`: меряет только агентское время двумя отдельными числами — подготовку по проекту (от `mono-idea: approved` до готового пакета, без запасного отсчёта от создания проекта и без пакетов, которые вёл владелец) и выполнение каждой задачи (от передачи исполнителю по `DISPATCHED` или `Issue.startedAt` до слияния PR, иначе «нет данных», с медианой и самой долгой в итоге), без длительности всего пакета, PR/день и разбивки по шагам; добавлен фильтр `--project` (MONO-1141)

<!-- fragment: MONO-1147 sha256:d2e06396fa996c9f973c13724218dafa390e5371faa59a01cb2c3db5478386d6 -->
- Исправлены остатки ревью и уточнена автономность оркестратора: повтор срочного замечания бота сохраняет `lastCheckedHead` для проверенного коммита, серьёзные старые `P0`/`P1` без отметки опасности получают `must-file`, проверка известного класса опасности сведена в одну функцию, удалены обещания второго прохода проверяющего из `HANDBOOK.md`, тест живого коллектора ждёт выхода процесса до уборки, а оркестратор не путает чужие сообщения со стопом в любое время суток и автономно решает обратимые вопросы после ухода владельца (MONO-1147)

<!-- fragment: MONO-1148 sha256:226d892df6889f659c64f166110d8308ea75d4fe995bfe85d36345b62f5598a4 -->
- В скилле оркестратора разграничены обрыв команды средой при входящем отчёте агента или служебном событии и настоящий стоп владельца, а также закреплено правило не завершать ход блокирующим вопросом, когда владелец ушёл (MONO-1148)

<!-- fragment: MONO-1149 sha256:7d9a6e0a340105c41337f4f326a0423e8be273c9faed9c14c481ddec7c5bc385 -->
- Открытый чат оркестратора в начале хода сверяет установленную версию через `scripts/pack-releases.mjs current` со своей `<корень>/VERSION` и при выходе новой версии без вопроса владельцу перечитывает `mono:orchestrator` в том же чате (живые исполнители доживают на своей версии), обновлены указания про новый чат для Claude в README, `references/install.md` и `HANDBOOK.md`, а в скилле оркестратора закреплены запрет писать кому-либо кроме владельца, ответственность за работу продукта после выкатки и перед закрытием проекта (откат или починка сломанной выкладки без мониторинга между выкатками) и разграничение пробных записей на проде с откатом и выкладкой исправлений (MONO-1149)

<!-- fragment: MONO-1150 sha256:9a8472de3441a152e5bd6cf9b4711d718d666b94f5f3ee5fb88ad692d17b6a0e -->
- Откат упавшего сайта на Vercel (`scripts/deploy.mjs rollback`) теперь работает без браузера со входом Vercel при двух красных быстрых проверках домена подряд: откатывает на сборку до слияния и перепроверяет домен (при успехе сообщает без просьбы дать браузер; если домен остался красным, честно сообщает, что откат не помог, и не прыгает между сборками; одна красная проверка отката не вызывает; `return` без браузера остаётся прежним) (MONO-1150)

<!-- fragment: MONO-1151 sha256:398675d4a056236810e53ee175e4ea93cf1bbb317bc1aafeb8b4b75e1e0e75cd -->
- Заданы 6 обязательных вех апдейтов проектов, право вести статус/срок/апдейт в том же ходе для сессии проекта и оркестратора, один апдейт на проект в выпуске с закрытием завершённых проектов (включая закрытие последней задачи без выкладки) и перевод отложенных проектов в `Backlog` со снятием `targetDate` (MONO-1151)

## [0.84.0] - 2026-12-24

<!-- fragment: MONO-1121 sha256:4fa1890e7d0056fe3c3ecf1c3278f094f6bd0bc3918e4faf7c54b364f0de5817 -->
- Удалили неиспользуемые модули перехода чатов Workbench (`workbench-transition.mjs`, `workbench-transition-profile.mjs`, `workbench-pair.mjs`) и 4 шарда их тестов, убрали пиннинг `st_dev`/`st_ino` и мёртвые холодные импорты, ускорили `workbench.mjs host` и сжали `references/workbench.md` (MONO-1121)

<!-- fragment: MONO-1124 sha256:593c4923c15c24ddfdde51d9f513877c6870cae8f3b2986c33ae4654ce6f5f9c -->
- Команда `scripts/orchestrator/prepare-snapshot.mjs` для сборки снимка короткого пути старта из сырых ответов Linear MCP с самопроверкой воротами `dispatch` и перечень отсутствующих файлов при `read-failed` в `dispatchIdea` (MONO-1124).

<!-- fragment: MONO-1125 sha256:6e2d7bc050b77c609fd3173829d77ffa8ef6f92f3f8e35bf712f75902a394038 -->
- Сокращены задание исполнителю (`dispatch.md`) и выход PR: убраны дубли разделов и служебных блоков, `project-brief.md` при наличии PRD и громоздкие машинные поля из `chain_context` (с доступом к `snapshot/predecessors/*`); удалён форматный парсер `validateShipCertificate` (для старых записей оставлено короткое чтение `PR: #N`), `gate.mjs ship` возвращает готовый `prReport`, `ship-pr.mjs ready` совмещён с проверкой Ship на одном снимке GitHub (`ship: green|pending|fail`), а шаблон `collection_request` включает `workerVerification`, когда у продукта нет `hostVerification`/`ciVerification` (MONO-1125).

<!-- fragment: MONO-1133 sha256:ed6282c26602a50140fc9c806985de98c7df9581ef53b2889eb793b27bec094d -->
- Переведены на русский и сокращены стартовые и общие справки (`settings-check`, `orchestration`, `artifact-rules`, `linear-links`, `lifecycle`, `second-voice`, `repair-machine`, `delivery`), шаблоны артефактов (`project-update`, `issue`, `prd`, `tech-spec`, `project`) и крупные справки этапов (`issue/decisions`, `issue/run`, `idea/record`); правила `questioning.md` и `artifact-quality.md` перенесены в `orchestration.md` и `review-rubric.md`, а из графа чтения `mono:issue` убран `HANDBOOK.md` (MONO-1133).

<!-- fragment: MONO-1136 sha256:ac1be93a5e6fd9d8da046ab140428e550b14ba4db32f10945b7b6d584094e180 -->
- Отключать фоновую уборку `spawnHousekeepBackground` при `MONO_HOUSEKEEP_BACKGROUND=0` в тестовом окружении, чтобы отсоединённый `housekeep.mjs` не писал `housekeep.log` в удаляемый временный каталог и не вызывал `ENOTEMPTY` (MONO-1136).

<!-- fragment: MONO-1139 sha256:fb71b6e7ecef63153a19ec552830f48b82eeb76fa06ce81ff95092715ea49642 -->
- Сократили набор ролей Workbench с 36 до 9 на продукт (единая роль `design`, разведчики из плагина `mono:{linear,code,web}-scout` на `sonnet`/`medium`, строитель Discovery как задание без отдельной роли), оставили при установке три последних набора `-wb-` на продукт и убрали публикацию `mono-e2e-*` (MONO-1139)

<!-- fragment: MONO-1143 sha256:2f5219a98efc6ad64a1a80aafe7d94fecd86deca66852e49a3f03a9109b87627 -->
- Добавлено общее правило выбора самого простого рабочего решения (`references/simplicity.md`) со ссылками из этапов и шаблонов; сомнение больше не поднимает класс риска и размер проекта, а таблица состояний и намеренная поломка в тестах требуются только для прав, денег, данных пользователей и необратимых действий (MONO-1143)

<!-- fragment: MONO-1144 sha256:ad76d91ed7edbbbd8960fa1b463f6d575008238e6ff2535f7fdf753a7d090921 -->
- В код-ревью снята презумпция опасности: `danger` со значением `null`, `undefined` или без отметки считается неопасным и закрывается при молчании ревьюера даже на том же коммите; слияние блокируют только доказанные сбои с конкретным путём (потеря данных, дыра безопасности, ошибка с деньгами/на проде, поломка основного сценария), а отказ от замечания без реального случая принимается через сообщение коммита, включая пустой (MONO-1144)

<!-- fragment: MONO-1145 sha256:f81a8e25e24ee544c30ea12ee37630be4078b8e299dca98c0b11c6063b9f46d9 -->
- Идею обсуждают и разгоняют в сессии оркестратора, после чего одним вопросом утверждают описание и выбирают ведущего («Ведёт оркестратор.» с `consent=start` или «Ведёт владелец.» с `consent=defer`), а исследование, требования, техрешение и нарезка (или короткий пакет) всегда идут в одной отдельной сессии проекта с возможностью сменить ведущего посреди пути в той же сессии (MONO-1145).

## [0.83.0] - 2026-12-24

<!-- fragment: MONO-1124 sha256:efba8c9daf09a9f1bf66bcf168e435efdd70b8ed4b76ec324b4e44c3bec0ec0e -->
- Пропуск Tech Evaluation по умолчанию (`next=handoff` с одной строкой причины; запуск только при открытом техническом выборе, необратимом изменении или явном запросе), быстрый повторный вход в Design и Tech Evaluation после правки PRD, перевод проверки длины и формулировок `research-draft` в предупреждения (`warnings`, выход `0`) и очистка остатков обязательной перепроверки `by=orchestrator` (MONO-1124).

<!-- fragment: MONO-1133 sha256:3ed4d6c8275a6c9ca05f938d1768b22abc908eeaeb0b0ccfc760e4d1ae530314 -->
- Справки доставки (`worker-contract`, `review-admission`, `readiness-gates`, `landing`, `execution-quality`, `human-friendly-output`, `model-policy`, `issue-only-lane`) переведены на русский язык и сокращены без потери правил, `ui-implementation.md` влит в `skills/implementation/SKILL.md`, обязательное чтение `mono:delivery` уменьшилось с 17 до 5 файлов; удалена неиспользуемая папка `references/rationale/` и сокращён до короткого русского оглавления `references/artifact-contracts.md`; односкилловые справки и шаблоны `review`, `ship` и `qa` переведены, сокращены и перенесены в папки своих скиллов (MONO-1133).

<!-- fragment: MONO-1136 sha256:e9fb2f4e2fa521fc3b76099c9a7e8a4a75e4a46acf0c8a9cb2fc0b44083a0d9d -->
- Отключён фоновый `git maintenance run --auto` и `gc.auto` в `verificationEnv` (`scripts/verify.mjs`) и изолированных git-помощниках тестов, чтобы фоновые записи в `.git` не сбивали проверки свежести и удаление временных каталогов в CI (MONO-1136).

## [0.82.0] - 2026-12-23

<!-- fragment: MONO-1120 sha256:72ffbf6788a33ae64efc068b2a56c16ac03e7ba5b60d1f2fa55fc205fdbcdc15 -->
- Ускорен CI и убраны ложные падения без потери покрытия: из `scripts/validate-workflow.mjs` удалены повторные прогоны тестовых файлов из `verify.mjs` (`landing-behavior`, `model-consumers-*`, `record-readback`), `validateReadme` перенесён внутрь секций (1 запуск вместо N+1), а `validateModelPolicyFixtures`, `ae6` и `ae6-reworded` ускорены за счёт in-process проверок (сокращение с 10 до 3 шардов без удаления кейсов); в `scripts/verify.mjs` подключены 6 ранее пропущенных тестовых файлов (`fast-review-auto-merge`, `skills-continuation`, `model-routes`, `orphan-guard`, `codex-warnings`, `decision-home`) с автоподхватом новых `scripts/*.test.mjs`, расшардированы `workbench-transition.test.mjs` (4 шарда) и `workbench-agent-prune.test.mjs` (3 шарда), `agent-launch` сжат с 25 до 4 шардов, убран дубль `retired-adapters`, а веса и список тяжёлых юнитов обновлены по свежим замерам; починен и сужен режим `docs-only` (`validate.yml` получил fail-closed pre-job `scope` с однократным решением `--scope` и `if: always()` в `validate`, лёгкий режим открыт только для `docs/`, `plans/` и `changelog.d/`, `scripts/ci-wait-parts.mjs` требует успешный `scope`, а `scripts/gate.mjs` сверяет распознанный `scope` с diff PR), переведён checkout на `fetch-depth: 1` (и `2` на PR ради родителя мерж-коммита без истории и тегов, с точечным `git fetch --no-tags --unshallow` только на одной машине с выделенным юнитом `code-review-real`; `release.yml` сохранил `fetch-depth: 0`), `codeql.yml` переведён на еженедельное расписание и ручной запуск (CodeQL не обязателен в правилах `main`), а в `scripts/claude-worker.test.mjs` устранена причина флака `ENOTEMPTY` — teardown теперь завершает только процессы, запущенные самим тестом (по PID с проверкой реального `procStart`, без поиска по пути в командной строке), ждёт их выхода без подавления ошибок и только потом удаляет каталог (MONO-1120).

<!-- fragment: MONO-1124 sha256:949c0e0a0192a47ead570ad8cd503d4024b1090c00e1b1610548209185f852cb -->
- Одно согласие владельца на идею (`mono-idea: approved ... consent=start`) ведёт проект через Research, PRD, при необходимости Design и Tech Evaluation и нарезку до старта задач без повторных вопросов; «да, но позже» записывается как `consent=defer` и держит старт до явного возобновления; согласие и старт проверяет одна функция `evaluateIdeaConsent` в `scripts/idea-gate.mjs` на всех путях (поздняя пауза или отзыв владельца и отменённый проект останавливают старт, свежесть идеи проверяется один раз при записи старта), Research останавливает проект только при `outcome=hold`; проекты и старты, записанные прежними версиями, продолжаются без новых вопросов (MONO-1124).

<!-- fragment: MONO-1133 sha256:ca3ad651a8f7b222736b4b96e1067a41e16af66161551988caf8c069cc9fdb24 -->
- Все скиллы пака переведены на русский язык, приведены к единому формату `SKILL.md` и сокращены с 18 до 15 с переименованием глагольных имён в существительные (`mono:check` и `mono:code-review` -> `mono:review`, `mono:preflight` -> `mono:delivery`, `mono:orchestrate` -> `mono:orchestrator`, `mono:deliver` -> `mono:delivery`, `mono:implement` -> `mono:implementation`); промпты и схемы `scripts/code-review.mjs` перенесены в `scripts/code-review/`, обязательный круг ревью кода перед слиянием и совместимость с задачами и записями, начатыми на 0.81.0 и раньше, сохранены (MONO-1133).

## [0.81.0] - 2026-12-23

<!-- fragment: MONO-1118 sha256:d5b8d9de6bd1607f4ce6d40bf9b51243ea8447b643f5206e24a759333525d1f8 -->
- Синхронизация Linear (`scripts/linear-sync.mjs`) переведена с прямых GraphQL-запросов по `LINEAR_API_KEY` на локальную очередь неизменяемых файлов `<root>/reports/linear-outbox/<id>.json` (id по событию, задаче и хэшу содержания без времени, атомарная запись без перезаписи, `ack` удаляет прочитанные файлы, `pending` сортирует по времени и группирует по задаче с указанием последнего действующего события и всех id группы, пропуск записей с битым JSON или неверными типами полей, без сети и без общей папки в `$HOME`): `launch.mjs` создаёт папку очереди без блокировки при сбое и передаёт попытку, `ship-pr.mjs` передаёт попытку в ревью, `deploy.mjs` берёт PR из привязки Ship и пишет слияние/итог без дубля с `auto-merge.mjs`, `pack-release.mjs` пишет выпуск только при отсутствии активной выкладки (иначе его пишет подтверждённый `deploy outcome`), `retire.mjs` и суточная сверка в `watch-workers.mjs` пишут свои события, а при неизвестном корне печатается одна готовая инструкция; сторож шлёт пачку `EVENT:linear-sync <n> pending` сразу (не чаще раза в 10 минут бодрствования для новых записей) и напоминает раз в час бодрствования, пока папка не пуста; оркестратор читает `pending` на `resume` и по событию через Linear MCP, убраны лишние экспорты из `scripts/speed-report.mjs`, и `changelog-assemble.mjs` ограничивает повтор ключа секцией `## [Unreleased]` до точного заголовка `## [X.Y.Z] - ГГГГ-ММ-ДД` (MONO-1118).

<!-- fragment: MONO-1122 sha256:dfa99e04cf8773a3502b03642a428262b2bb74e0ef6753234c3a55e1659cbca7 -->
- Сокращён стартовый контекст сессий и убрана лишняя обвязка: удалён собственный механизм сжатия Mono (`skills/orchestrate/templates/compact-instructions.md`, `skills/orchestrate/templates/orchestrator-compaction-hook.sh`, настройка `PreCompact` и `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, проверки `validateCompactionContract`) с сохранением восстановления оркестратора после сжатия из Linear, `ledger.md`, `workers.json` и `events.jsonl`; в `AGENTS.md` правило про `HANDBOOK.md` ограничено случаями изменения описанного в нём поведения; генерация глобального хука `mono-workbench-u3` убрана из пака, а `scripts/pack-install.mjs` при установке снимает точные прежние записи Mono (`mono-workbench-u3` и `PreCompact`) из профилей `~/.claude*` с бэкапом, проверкой параллельных правок и сохранением прав через `fchmod`, и нейтрализует выпущенные копии `defer-auto-compaction.sh` в `~/.mono-agent-workflow/orchestrator/*/hooks/` без правки файлов в репозиториях продуктов; `scripts/read-budget.mjs` переведён на предупреждения без падений на превышении объёма и формулировках и пропускает файл состояния `ledger.md`. Запись `PreCompact` в настройках продукта теперь можно удалить вручную, она безвредна (MONO-1122).

<!-- fragment: MONO-1131 sha256:14ac9d1093471fb56d6b18c2f544aa9409e0ebc0d895174a9fe54a3c7339b638 -->
- Сторож установки (`scripts/workbench-agent.mjs`) больше не убивает живой установщик за медленный шаг: все пороги шагов в `scripts/pack-install.mjs` и `scripts/workbench-agent.mjs` (включая `AGENT_COMMAND_TIMEOUT_S`) подняты до 10 минут через общие константы `INSTALLER_STEP_LIMITS_S` / `INSTALLER_STEP_WARN_TIMEOUT_S` и при превышении пишут предупреждение в журнал операции и `stderr`, а восстановление или откат запускаются только при гибели процесса (с проверкой `procStart` в `isOperationProcessDead`) или отсутствии прогресса (обновления записи операции или `installer-heartbeat.json`) в течение 30 минут бодрствования (`INSTALLER_NO_PROGRESS_TIMEOUT_S`) — та же проверка без прогресса и завершение группы по `procStart` применяются к ожидаемому дочернему откату `op.child`, чтобы зависший дочерний процесс не удерживал замок; во время долгого отката агент обновляет `pulse.json` по unref-таймеру раз в 10 с, при перезапуске ждёт живой `op.child`, при `killGroupFn -> killed: false` откладывает восстановление до следующего тика с дедупликацией предупреждения не чаще раза в минуту на шаг и причину только в журнал агента без дубля в `stderr`, аварийный откат переиспользует временный bare-репо (`tempRepo`) и фактически использованный очищенный от учётных данных и секретных query-параметров `packSource` (при `--repo` `MONO_PACK_SOURCE` не сохраняется, токен при откате берётся из окружения); устранён дедлок ESM top-level `await` (код 13) при динамическом импорте `scripts/pack-update.mjs` из CLI `scripts/pack-install.mjs`, `--mode rollback` (включая `--detach --mode rollback` до создания операции) и пропуск admission опираются на единое фактическое состояние отката (без него — итог `nothing-to-rollback`, закрытие открытой операции и без пометки чужих журналов `superseded`), исходные причина и шаг отката сохраняются отдельно (`rollbackOrigin`, `rollbackIntent.originalReason`/`originalStep`), а `stderr` дочерних процессов редактируется от секретов (включая query-параметры подписей) до обрезки и пишется в журнал операции с ограничением 2 МиБ со сдвигом (MONO-1131).

<!-- fragment: MONO-1132 sha256:8cbf9130a6d6c9681110677d2b569145f14bc03acd1004b47e70a2d1f9ea4e91 -->
- Исправлены ошибки в инструкциях и справках скиллов: выправлены неверные параметры Linear MCP (`lead`/`assignee` как объекты с UUID, `initiative`, `estimate: {points}`, `RetrieveEntities` `selectByType`, пагинация `offset`/`hasMore` и приоритет `Medium`), битые якоря и пути, фактические расхождения текстов со скриптами, а также убраны остатки ручных сертификатов и снятых обязательных ворот (`mono:check`, предзаписного `mono:review`, второго мнения, `route`, лимитов кругов, ручных списков инструментов, предпроверок моделей и логинов, прежних стен Workbench) при сохранении обязательного круга ревью кода перед слиянием; в связке Ship, QA, выкладки и оркестратора (`ship-certificate.mjs`, `qa-certificate.mjs`, `qa-gate.mjs`, `qa-progress.mjs`, `qa-publication.mjs`, `orchestrator/qa.mjs`, `orchestrator/command-state.mjs`, `delivery-state.mjs`, `qa-gpt-launch.mjs`, `deploy.mjs`, `orchestrator/auto-merge.mjs`, `pack-install.mjs`) введена единая привязка Ship через `shipBinding` с проверкой `repo`/`pr`/`prReport` без ручного сертификата (MONO-1132).

## [0.80.0] - 2026-12-23

<!-- fragment: MONO-854 sha256:2e1e80364223a9727d3ab347bd32db5ec4c397851c19a1d0fe3b4d6613738fd9 -->
- Сторож (`watch-workers.mjs`) в постоянном режиме раз в 10 минут бодрствования читает новые и отредактированные замечания ботов к PR, влитым за последние 14 дней (начиная с `firstStartedAt`), через `scripts/late-pr-remarks.mjs` и ограниченный журнал `late-remarks.json`, шлёт `EVENT:late-remark <repo> <pr> <id> version=<ver>` с лимитом на тик и пакетной записью в `events.jsonl` и одно общее предупреждение при сбое `gh`/сети, а `late-pr-remarks.mjs ack --remark <id> --version <ver> --issue <key>` подтверждает конкретную версию замечания с обратным чтением; ручное правило «Late bot feedback» удалено из правил оркестратора (MONO-854).

<!-- fragment: MONO-857 sha256:55747b0ebe5c99ac87af85e40c477be5262722ad393ce862be7836f0ff5293d2 -->
- Скилл оркестратора, его собственные справки и шаблоны перенесены внутрь `skills/orchestrate/` и переписаны по-русски без дублирования логики скриптов и сторожа (MONO-857)

<!-- fragment: MONO-916 sha256:5548fc08db4c0b9e275d3b1ee3e98c898276c56f05b018c3ff4f87fac121837d -->
- В публичных примерах `UPGRADING.md` (раздел «Как установить с общей папкой агентов») имя профиля `~/.claude-work` заменено на нейтральное `~/.claude-second`, а ключ задачи `--issue MONO-902` — на заполнитель `--issue "<ISSUE-KEY>"` (MONO-916).

<!-- fragment: MONO-1112 sha256:31010bb66552807c692ce08dcf907d32f5f24b0c4443e82728d358738fd8c76d -->
- При сбое DNS во время POST вызова Greptile (`publishGreptileCall`) отметка `pending` снимается и вызывается `onRefused`, чтобы следующий проход мог опубликовать вызов, а сетевые сбои после отправки сохраняют `pending` (MONO-1112).

<!-- fragment: MONO-1115 sha256:3c80a9e41d3f8c79d44aa14c0b1279c48f6f470c98aaedcd7392224511074b13 -->
- В тесте `scripts/wait-round-quiet.test.mjs` живой сборщик останавливается и завершается до ручной записи синтетического раунда, что устраняет гонку с падением `launch pins digest mismatch` и очисткой временной папки (MONO-1115).

<!-- fragment: MONO-1116 sha256:850e721a13474fdbb99c7bc156bd96092ad6e3e81782fd36c7c7ab526f9146a8 -->
- Публикация Workbench (`publishWorkbench` в `scripts/workbench-install.mjs`) после переключения и проверки новой публикации обновляет постоянный журнал хэшей `workbench/agent-files.json` (сохраняемый через переустановки и архивацию) и под неблокирующей блокировкой корней проб переносит устаревшие более 3 дней файлы ролей `mono-<product>-wb-<hash>-*.md` (для старых наборов без отметки отсчёт начинается с первого прохода с окном 1 день) и наборы продуктов, убранных из `workbench/products.json`, в архив `~/.mono-agent-workflow/archive/agent-files/<date>/<profile>/` с сохранением текущей публикации, цели отката и активных проб, очисткой архивных дат старше 30 дней и пропуском `EXDEV` без удаления (MONO-1116).

<!-- fragment: MONO-1117 sha256:e07aa98bbd43d046b12a4dba57cd4df64d7fc9383894959a23ce75fd920636b9 -->
- Добавлен неблокирующий скрипт уборки локального состояния `scripts/housekeep.mjs` с режимом `--dry-run`, одиночным замком `housekeep.lock` (PID, время старта и лимит 6 ч), очисткой остатков `.trash.noindex` на старте, общим порогом 7 дней по полной глубине и проверкой cwd живых процессов через `lsof` для всех категорий включая `verify-wt`, сопоставлением снятия по задаче и номеру попытки, поиском грязных git-репозиториев на любой глубине без `node_modules` и `.git`, безопасным фоновым запуском с обработкой ошибок spawn, созданием копий в `*.noindex` и маркера `.metadata_never_index`, а также удалением симлинка `monotest/codex-home/auth.json` и отчётом путей с токенами и PEM (MONO-1117).

<!-- fragment: MONO-1118 sha256:f3edd20d708b3f49c89c1794c56661e4d7218d6e0ad4f1b5beea14151d6d76b5 -->
- Добавлен модуль автоматической синхронизации Linear (`scripts/linear-sync.mjs`) на общем GraphQL-клиенте из `scripts/speed-report.mjs` (`LINEAR_API_KEY`) без новых ворот и блокировок (при сбое только предупреждение): запуск попытки (`launch.mjs`) переводит задачу и проект в работу и выставляет даты, выход PR из черновика (`ship-pr.mjs ready`) переводит задачу в `In Review` при наличии статуса в команде, автослияние (`auto-merge.mjs`) и закрытие выкладки (`deploy.mjs`) переводят задачу в `Done`, публикуют короткий продуктовый апдейт проекта и завершают проект при закрытии всех задач, снятие с отменой (`retire.mjs --mode cancel --reason`) отменяет задачу с комментарием причины, выпуск (`pack-release.mjs` и закрытие релизной выкладки в `deploy.mjs`) публикует один апдейт версии со списком задач, а сторож (`watch-workers.mjs`) раз в сутки бодрствования запускает сверку без модели с итогом одной строкой в журнал (MONO-1118).

<!-- fragment: MONO-1119 sha256:8ef7785541396b7c8df82cf43e141c1b79c0571269797d1271fd176bc03cd2be -->
- Убрана лишняя фоновая работа в стороже, сборщике и рантайме: чтение `pmset -g log` выполняется только при скачке часов или изменении `sysctl kern.sleeptime`/`kern.waketime` с кэшированием событий сна и повтором при ошибках `pmset` через 30 с в `qa-sleep.mjs`, `watch-workers.mjs`, `wait.mjs` и `delivery-state.mjs`, добавлено кэширование по `stat` для чтения истории квитанций (`issuePasses`, `spentRounds`, `receiptHistoryEntries`) и `dispatchEvidenceRoots`/`hostVerificationInRoot` вне `launch.lock`, проверки живости одного PID (`waitForRound`, `stop.mjs`, `retire.mjs`, `lockTreeDead`) переведены на лёгкий вызов `ps -p` без полного `processTable()` с `python3`, удалён неиспользуемый поток `collector-alive-worker.mjs` и отключён `fsync` на эфемерных пульсах, пустые тики цикла `collector.mjs` и `auto-merge.mjs` пропускают лишние блокировки, перезаписи `collection-running.json` и пересканы с привязкой кэша к HEAD отчёта, опрос CI идёт раз в 3 с в первые две минуты после пуша и на первых двух повторах регистрации workflow и далее раз в 30 с бодрствования (`CI_EVENT_FAST_POLL_MS` / `CI_EVENT_POLL_MS`), в `agy-cli.mjs` сохранён инкрементальный курсор лога с проверкой `dev`/`ino`/размера и 4 КиБ границ (и разовой полной проверкой перед терминальным статусом), а в `runtime.mjs` кэшируются метаданные процесса и загрузки и устранены повторные tmp+fsync при ретраях `withLockSync` (MONO-1119).

<!-- fragment: MONO-1129 sha256:fa407bb47876d0c2df4ad2503067534f85e8ef631bc66c5b3b4d0cec3a9fff4c -->
- Уборка `scripts/housekeep.mjs` теперь охватывает все прямые подпапки `orchestrator/<продукт>/hostcheck*` (включая `hostcheck-mini`, с учётом префикса в `skipDirNames`) и удаляет в их корне файлы `*.log`, `*.sh`, `*.txt` старше 7 дней по общему правилу (MONO-1129).

## [0.79.1] - 2026-12-23

<!-- fragment: MONO-1113 sha256:f07ce47faf80325049dbffdb23489769afa69afdf7a291498b43565566b73c19 -->
- Ревью Mono и запуск ролей на Codex больше не считают провалом предупреждения Codex (события `item.type: "error"` с `severity: "warning"`, например «Under-development features enabled» и сбой обновления маркетплейса): общая проверка `codexTurnFailed` в `scripts/runtime.mjs` для `scripts/code-review.mjs` и `scripts/agent-launch.mjs`; ошибка без пометки предупреждения, `turn.failed`, верхнеуровневое `error`, отсутствие финального ответа или `turn.completed` и ненулевой код выхода по-прежнему проваливают ход (MONO-1113).

## [0.79.0] - 2026-12-23

<!-- fragment: MONO-1105 sha256:6153b0f69a1a10aaf7af46ff9b41d35462f758620020009888340d4b05c77f99 -->
- Временные папки тестов на macOS называются `*.noindex`, поэтому Spotlight не индексирует тысячи короткоживущих файлов фикстур во время прогонов (MONO-1105).

<!-- fragment: MONO-1107 sha256:b3e7a9eb6cb3350fe7d1e1bbd1eebc2869d542d9a20ca091d45c1cf5a8e2861d -->
- Установщик пакета на macOS читает аргументы процессов пакетно в формате `readSystemArgv` и снова находит и перезапускает работавших сторожей с их аргументами (MONO-1107).

<!-- fragment: MONO-1109 sha256:198e010c5304e9ddbd7fc15e03780773471a2a0c0577e686884eea146860f2e2 -->
- Транспорты `agy-cli` и `claude-cli` запускаются и возобновляются с `--dangerously-skip-permissions`, выдавая фоновому работнику полные права хоста (включая Linear MCP и команды оболочки) без правки локальных настроек машины (MONO-1109).

<!-- fragment: MONO-1110 sha256:384139dc1533066b60c181b4aa497a9eab42f79f069a84390688508ad3c1fcc9 -->
- Автослияние из сборщика проверяет пройденную квитанцию ревью Mono на точный head через общую `approvedReviewHead` и при её отсутствии запускает круг ревью вместо слияния или зависания; скилл доставки требует круг ревью обязательно (MONO-1110).

## [0.78.0] - 2026-12-23

<!-- fragment: MONO-1101 sha256:e907965bb6d2f93434c551d8a9044d6f894566335813f7f3c7751180447640df -->
- Cut review round time (single-pass review dropping serial `code-review-checker` and `remark-check` passes, `GROUP_DIFF_BYTES` 200 KB → 700 KB, `GROUP_CONCURRENCY` 2 → 8, reviewer session reuse via `codex exec resume`/`claude --resume` with delta-only prompts, parallel CI+review for all `ciVerification` repos and CI-fix pushes, preserving finished reviews and `reviewGroupStore` on red CI, batched diff and GraphQL reads) and auto-merge green approved PRs via `scripts/orchestrator/auto-merge.mjs` (`collector.mjs`, `ship-pr.mjs ready --auto-merge`, `deploy.mjs merge --no-wait-landing`) (MONO-1101)

<!-- fragment: MONO-1102 sha256:e76ffa04c286db05ef3b81c1e7f17612659755b90ee1871eaa17f12984a874f6 -->
- Overlapped CI and review with 3-second polling for every `ciVerification` repository by removing the `darkdepot/mono` hardcode (`isMonoCiReview`) and serial `waitCiBeforeCollection`, removed product-wide `hostRunsInProgress` freezes from dispatch and `beginCollection`, and parallelized host verification with review using warm Seatbelt APFS volumes, reused Git checkouts, and once-per-boot sandbox probes (MONO-1102).

## [0.77.0] - 2026-12-23

<!-- fragment: MONO-1106 sha256:47520ac13eda2b78b9498da8dd5a6cdf1e4eba929ab332b457bfa220a31e78b7 -->
- Removed the stale `Claude refuses a write grant` pattern and `scripts/claude-worker.test.mjs` from the host-only macOS checks in `scripts/gate.mjs` (`MAC_TESTS`), so release verification and macOS review no longer fail with «no passing macOS test» after MONO-1081 removed that test (MONO-1106).

<!-- fragment: MONO-721 sha256:e8a8fde55bba70422677199043b0514b9ad01ecd049a14ca6e72a477141b7cb6 -->
Комментарий публикации тестировщика (`formatQaPublication` / `publication-body`) теперь начинается с понятной строки итога по `verdict` и счётчикам пунктов сертификата (без `excluded`, у `no-behavior` все счётчики равны нулю), а неизменённые блоки отчёта и сертификата убраны ниже в свёрнутый раздел `>>> **Для агента**` … `>>>`; `verifyQaCommentPublication` по-прежнему принимает и ранее подтверждённые комментарии в прежнем виде.

<!-- fragment: MONO-847 sha256:533bbc67e0a0f310602a6443455f0952abaad59866960ccf641d59b3a62cbe8e -->
- Сторож (`watch-workers.mjs`) отличает настоящее падение от законченного хода, ожидания решения и намеренной остановки (`stop.mjs` / `retire.mjs`), снимает зависших без продвижения 60 минут бодрствования (`EVENT:hung`), шлёт `EVENT:long-command` без снятия для долгих команд и не повторяет события без смены состояния (MONO-847).

<!-- fragment: MONO-848 sha256:ecbaee7eca0de8aa0c3c556dfcf54640dac4668cb5ab3ac44ce5a657c6d4bf61 -->
- Добавлена команда `scripts/orchestrator/wait.mjs` (`open`, `close`, `extend`, `run`, `events`, `until`), журнал ожиданий `waits.json`, последовательный `events.jsonl`, щедрые сроки бодрствования в `scripts/settings-defaults.json` и переход `watch-workers.mjs` на `EVENT:deadline` / `EVENT:wait-done` без бесконечных ожиданий (MONO-848).

<!-- fragment: MONO-849 sha256:61c84d6b2b11fd3529ce01a8f86462197f788c144ba590c1268dcd526fc16ada -->
- Сторож (`watch-workers.mjs`) и `scripts/qa-sleep.mjs` исключают сон Mac (включая `DarkWake`) из всех сроков, продвижения и простоя, читают заряд и питание из `pmset -g batt`, а после пробуждения при работе в полёте шлют одно событие `EVENT:wake` с интервалом, причиной, зарядом и упавшими без сжигания попыток и перезапуска задним числом (MONO-849).

<!-- fragment: MONO-1040 sha256:32cd75ef6c07c79b841a28dbdeb7ab1c4f9584717497d767f992d1223007a3af -->
- MONO-1040: в образце записи одобрения задачи без проекта (`skills/issue/references/decisions.md`) добавлена строка `Отпечаток: <полный отпечаток показанного тела>` и явное правило писать строки отпечатка, решения, старта и `Owner principal:` вне блоков кода и цитат (свёрнутый раздел `>>>` допустим, блок кода в нём нет); в `scripts/validate-workflow.mjs` добавлен пин `Отпечаток:` на шаг `issue-start:approval-comment`, а в `scripts/orchestrator-commands.test.mjs` — тест на отказ при отпечатке только в блоке кода и приём на обычной строке.

<!-- fragment: MONO-1065 sha256:8bd907168e8c29df01a59eacb71689cf9eb0262bb207e41a17354e0ffca8437c -->
- Removed legacy snake_case Linear MCP tool compatibility code, documentation, templates, fixtures, and parity tests (`scripts/linear-tools.mjs` alias/legacy tables, `scripts/linear-parity.test.mjs`, `scripts/test-fixtures/legacy-window-records.mjs`, legacy Codex Linear MCP probe fixtures, and legacy `skills-records-live3` fixtures), leaving only current PascalCase host-native Linear MCP tools (`RetrieveEntities`, `PostComment`, `CreateProject`, `UpdateProject`, `CreateDocument`, `UpdateDocument`, `CreateIssue`, `UpdateIssue`, etc.) across Mono scripts, skills, and tests (MONO-1065).

<!-- fragment: MONO-1081 sha256:39bd4b4ebf5fc8a4dafc9c5e2c16864986e3f21385183baf041d1d3aba07d818 -->
- Launch Claude, Codex, and Antigravity workers, helpers, and reviewers with normal host session settings without Mono-added sandboxes, tool/MCP/network/directory overrides, forced approval modes, model allowlists, or pre-launch login/MCP probes (MONO-1081).

<!-- fragment: MONO-1090 sha256:aa28b3f3cc212d4cb2b45acee3ccc28fecb4edfacf3ed1fecd96d897cddf1efa -->
- Remove U3/U4/U5/U11 adoption ceremony, П5 Codex launch blocks, Deploy open-chat waiting, global product locks, installer `halt`, holder polling, mass watcher restarts (restarting only long-running watchers already running before install with their exact argv, ignoring `--once`), first-install QA task-dir locking, stale unfinished-journal refusals, Workbench unfinished-journal entry locks, queued update bootout on busy operations, and Codex deferral on the side-by-side store path; publish installs to `~/.mono-agent-workflow/releases/current.json` (restoring or removing `current.json` on rollback), install Codex immediately via `mono-entry` with zero `codex` CLI calls whenever the store path is active, respect `MONO_BOUND_PACK_ROOT` in Workbench, preserve `halt: true` unconditionally, and clean up only exact installer-recorded launchd agents without touching `~/Library/LaunchAgents` (MONO-1090).

<!-- fragment: MONO-1100 sha256:7d9205627aabeda2230ceacec81cea95cccad0b00b82738b6d207546fb3c9076 -->
- Add read-only `scripts/speed-report.mjs` weekly speed report for idea→package, task start→merged, merged PRs/day, and per-step breakdown with 3 slowest steps (MONO-1100)

<!-- fragment: MONO-1103 sha256:1fd93108a01556786a4d4774f187501d97951bb2d8e9b55caa10fc0754a59c79 -->
- Ускорен путь вливания в `deploy.mjs` и параллельный pre-merge QA: удалена глобальная сериализация вливаний по `openOthers`, снята блокировка `launch.lock` и повторные чтения GitHub перед `gh pr merge`, обычные запуски `kind: "pack"` и `kind: "none"` закрываются сразу при вливании, повторная пост-вливная проверка `main` пропускается при совпадении дерева с зелёным PR CI, а `qa.earlyStart` включён по умолчанию (параллельно ревью при сохранённом `qa.beforeMerge: true`) (MONO-1103).

<!-- fragment: MONO-1104 sha256:3aa41748b102fcd2e7a781800a3d118b7f17982508e3c3bb1dd593ed58434e54 -->
- Прерванный прогон тестов больше не продолжает писать на диск: каждый тестовый файл сам завершается, как только пропал запустивший его `node --test` или оболочка вокруг него, а копии пакета в фикстурах делаются клонами APFS вместо полной перезаписи (MONO-1104).

## [0.76.0] - 2026-12-22

<!-- fragment: MONO-690 sha256:bd8076cabb0827fe45c6346f24df835e44cbf1817629a800e5504f22160c11b9 -->
- Allow the orchestrator to approve and launch a release Issue under `orchestration.releases.permission` when every commit and `changelog.d` fragment since the previous release tag belongs to previously owner-approved tasks (with explicit `includeSmallFixes` boundary, `releaseVerification` preserved, and morning-report listing) (MONO-690).

<!-- fragment: MONO-713 sha256:124ba8fb0fc7da64e523b830dcbc6f02a2b332d8cfdd20d5fcecf901adac53f3 -->
- Hardened four load-sensitive / shallow-clone tests for full pack verification: waited for a positive integer PID and raised signal teardown windows to 30 s in `scripts/claude-login.test.mjs`, taught the synthetic `ps` stub in `scripts/claude-worker.test.mjs` to answer `processTable()` queries consistently without invoking real `ps`, raised probe startup/turn budgets to 120 s in `scripts/wall-claude-probe.test.mjs`, and moved the `MONO-580` baseline config/defaults snapshots into `scripts/test-fixtures/mono-580-source-{config,settings-defaults}.json` so `scripts/settings.test.mjs` passes in shallow clones without `git show` (MONO-713).

<!-- fragment: MONO-718 sha256:54b064102963545fcc4cc8ccd1dff08af6ee063c7ccd4c8f9af9d04b8c783b6c -->
- Documented and instructed Second Voice (`scripts/agent-launch.mjs`, `references/orchestration-stages.md`, `references/second-voice.md`, `HANDBOOK.md`) that `diff` exit code 1 is a normal "differences found" result rather than a tool failure, treating only exit code > 1 or real launch/execution failures as errors (MONO-718).

<!-- fragment: MONO-738 sha256:ac3adbc74651bd9a669be17ef4399ae6cfd7eeb960b76cc9351f9ea64a5efcdb -->
- Stopped forcing `sandbox_mode="workspace-write"` in `scripts/transports/codex-cli.mjs` so Codex workers inherit the host's native sandbox mode and can write `.agents/` when merging `main`; deferred conflicting launch merges in `scripts/orchestrator/launch-merge.mjs`, `scripts/orchestrator/dispatch.mjs`, and `scripts/gate.mjs` to the worker instead of refusing launch, and removed the manual-merge ban from the dispatch docs (`references/orchestration-dispatch.md`, `templates/orchestrator-dispatch.md`, `HANDBOOK.md`) (MONO-738).

<!-- fragment: MONO-852 sha256:d975fd2f689a1280764403d9306e1fe03dd376e1ff6a10c96e3719a8683a3902 -->
- Add `scripts/orchestrator/control.mjs` to manage `control.json` states (`active`/`resume`, `draining`/`pause`, `idle`, `halt`/`stop`, `status`) with atomic write and read-back verification (MONO-852)

<!-- fragment: MONO-1043 sha256:d70f8f79989e428deb251dcf152be1f1a041ef031fa59d79b87f2b3a5dade739 -->
- Made the detached verification child test in `scripts/code-review.test.mjs` event-driven (`fs.watch` + atomic signal/reply files, 180 s safety watchdog, and `t.after` child PID cleanup) instead of polling with a 15 s cap, so slow macOS volume detaches no longer trigger spurious `ENOENT` failures (MONO-1043).

<!-- fragment: MONO-1044 sha256:e4ec744a56f3c7b3dfe7515604b8bb22f6274d2e2875e560e15153ea7555e9f2 -->
- Cleared the 30-second timeout timer in `scripts/review-rounds.test.mjs` once `leakedExited` resolves so the `MONO-716 stopHostGroup` test exits immediately instead of holding Node open for 30 seconds (MONO-1044).

<!-- fragment: MONO-1053 sha256:8c61aa33695484b9f3b52d8efedaab0c1f8d90edfa844641be758437250b440a -->
- Canonicalized the parent directory of the U12 `handoff-check` proposal file via `fs.realpathSync(path.dirname(targetFile))` in `scripts/workbench.mjs` so valid regular JSON proposals written under `/tmp` on macOS (`/tmp` -> `/private/tmp`) are accepted while symlinked proposal files remain rejected (MONO-1053).

<!-- fragment: MONO-1060 sha256:c30db26a776d457c6b65fb0fb8435c4a2cb27c3c82cb22339d880ff8f0a828e6 -->
- Cached U4 journal verification results by `(path, dev, ino, size, mtimeNs, ctimeNs, manifest)` in `scripts/workbench-agent.mjs` (`collectPublicationAdoptions`) so the U4 collection loop skips re-reading unchanged journals on every 500 ms poll while still re-verifying immediately on any journal change or new journal file (MONO-1060).

<!-- fragment: MONO-1061 sha256:b77b9b8cc87ab3aab1172dd90e07cf84de71b33d80575d1141372df029e3c65e -->
- Raised the `sysctl` timeout in `readMonotonicClock` (`scripts/workbench-operation.mjs`) to 15 s, added retry support for `readyAt` clock capture (`scripts/pack-install.mjs`, `scripts/workbench-holders.mjs`), and backfilled missing `readyClock`/`baseClock` readings once the clock recovers (`scripts/workbench-agent.mjs`, `scripts/workbench-operation.mjs`) so a one-off clock glitch at `readyAt` never hangs Workbench collection (MONO-1061).

<!-- fragment: MONO-1073 sha256:f3090ee364fedc6c5b64917c0724dd2b39af9e32521dbcc02a5c8956c4891b48 -->
- Accelerated pack release verification (`scripts/pack-release.mjs verify`) under 3 min via full green GitHub CI provenance + parallel host-only checks (no silent full re-run, no shared host-slot queue, runnable from Workbench chats), split heavy `workbench` tests in `scripts/verify.mjs`, made local `scripts/validate-workflow.mjs` fast (~6 s `--fast` / auto-fast on doc-only diffs, parallel shard fan-out for full local runs), folded in PR #697 hotspot optimizations, and fixed `workbench-rollback` T4.7 Terminal `/usr/bin/login`, Mac Mini 15/25 watcher `SIGTERM` race, `remark-check` startup race, and `--collect` stdout flush truncation (MONO-1073).

<!-- fragment: MONO-1074 sha256:950e671370ed9fd73324f1ed8400624671b93e6956e226e77c544e541e9fbf40 -->
- Excluded retired and closed attempts (`retired.json`, `retired/`, completed `retire-plan.json`, superseded/landed attempts, and unregistered attempts whose rounds are all terminal) from review-round holder scans in `scripts/workbench-holders.mjs`, `scripts/pack-install.mjs`, and `scripts/verify-pack-state.mjs`, narrowed Claude `preLockFolders` to installed and target versions and scoped `packRoot` before scanning `collections/`, and tightened review-holder and `lockTreeDead` liveness checks to require a live PID matching its recorded start time (or recorded command when start time is unavailable) with epoch-aware group ownership so reused PIDs/PGIDs of unrelated programs never stall installation (MONO-1074).

<!-- fragment: MONO-1075 sha256:9e238e5f0ba484c92d2530d03ba82ce9f497599e9f1a96289b564a391029f2bc -->
- Enforced a hard code-review round limit with no exceptions (2 strict rounds + 1 `recheck-only` pass that cannot open new blockers, then merge with remaining/new items filed in one Triage issue), removed the dangerous-findings / `gate-bypass` round-extension code and prose, and tightened blocker criteria to reachable breakage only (MONO-1075).
- Added `scripts/orchestrator/rounds.mjs` (`next`/`show`) and unified stage-approval countercheck and pre-write package review rules (`mono:check`, Second Voice, Handoff) on a hard 2-round limit per subject where a new text version does not reset the count and the stage lead decides after round 2 with recorded reason and disagreement (MONO-1075, MONO-851).

<!-- fragment: MONO-1077 sha256:cea17e926ed9a68873ae6625faaefb3a7d85eab47800ced4eee86dd4594aaee1 -->
- Rewrote `AGENTS.md` around the owner's no-new-restrictions / speed-first policy, real repo anti-patterns, and December 2026 context-engineering practices; Claude Code (v2.1.277+) and Antigravity read `AGENTS.md` natively, so the repo keeps no `CLAUDE.md` (a `CLAUDE.md` would stop Claude Code from reading `AGENTS.md` directly); updated broken `HANDBOOK.md` anchors and the `validate-workflow.mjs` heading pin (MONO-1077).

<!-- fragment: MONO-1078 sha256:7028c4cd4ad4e1470ff1a13cf1d890b8562912291808bc502d6a1793822e8fde -->
- Started review immediately in parallel with the latest GitHub `validate` CI run (`push` matching `head^{tree}` or `pull_request` verifying `head` merged with a base-branch commit) on Mono `ciVerification` attempts (`isMonoCiReview` + `watchPinnedCiCheck` in `scripts/gate.mjs`, `scripts/code-review.mjs`, and `scripts/orchestrator/collector.mjs`), without reserving a host-run or falling back to full host verification before review, failing fast by aborting review on red/mismatched CI and keeping wait on missing CI responses (MONO-1078).

<!-- fragment: MONO-1079 sha256:9a8e9875c3dc8f300719c898107770efe27d7bb4ec669036893e30e366999a59 -->
- Removed process-ancestry admission (`ps`/`lsof`/`codesign` chain, Developer ID verification, signature cache, trusted-directory/profile-name/HOME location gates, and chat-origin refusals in `verify.mjs`, `skills-run.mjs`, `skills-suite.mjs`, `workbench-probe.mjs`, and `workbench-transition-profile.mjs`); `workbench-host.mjs` now selects the host adapter and session directly from passed context while process-ownership checks before signaling foreign processes remain intact (MONO-1079).

<!-- fragment: MONO-1080 sha256:a624eff017bfe944a5ea5079f0c54dc8f2ba190eacb2d8e4c9044fed8e75e3bc -->
- Roles (scouts, stages, QA, issue, and Workbench bundles) now inherit host tools directly without Mono `tools`/`disallowedTools` lists, Linear tool-name checks (`render`, `launch-claude`, `requireTools`, `missingLinearTools`), or role-based Linear entity/field filters (MONO-1080, closes MONO-720).

<!-- fragment: MONO-1082 sha256:e86617919bd94d4db1cca11def4a85500a91ac141e1d03eb7f70344baafac077 -->
- Removed synchronous Workbench `PreToolUse` per-call admission (`workbench-hook.mjs`, `workbench.mjs guard`, and generated role `PreToolUse` hooks), blocking full journal replay, mandatory readback ordering, `ToolSearch` schema-loading order checks, and stage poisoning after a rejected/failed tool call; session journal reading and hook logging are now optional and prior errors, new tools, or unfamiliar profile names no longer lock the next turn (MONO-1082, closes MONO-1076).

<!-- fragment: MONO-1083 sha256:0fcc40619dc538fd41bbfc7abbd32130cf2c70854393a261729ba118216bfa99 -->
- Allowed `mono:orchestrate` to prepare a short task package (short decision plus execution Issues with goal, dependencies, expected outcome, and criteria) directly in one session without mandatory separate stage agents or the rigid Idea → Research → Discovery → Tech → Handoff chain; made Second Voice and independent counterchecks opt-in, and dropped mandatory separate `mono:review` and `mono:check` gates before writing or starting work while keeping the owner's explicit stop (MONO-1083).

<!-- fragment: MONO-1084 sha256:a0839aef22763c3a8f9111fd904aaadb64dcce2d0f5e49ffc2e14e858a5eaba0 -->
- Direct worker start without mandatory watcher PID/pulse, two-phase ACK handshake, `control.state` admission, stale-PID blocking, or the `maxParallelWorkers` cap; locks only per-attempt local writes with zero network calls under lock, keeping explicit owner `control.halt` (closes MONO-850) (MONO-1084)

<!-- fragment: MONO-1085 sha256:4ed53c96fca1059b015b523665809aa290e44735d97bcd9d0a7236fdbcce4fc0 -->
- Make Preflight optional, build the Ship report directly from the PR without a second admission or manual certificate, remove Greptile waiting and per-PR network locks, and evaluate the latest check event per check name on `HEAD` without a second checks polling loop (MONO-1085)

<!-- fragment: MONO-1086 sha256:a970e856340ff93a01b3bb0b2a3ef8f538300d7607bb525f7d58c5b209633bfe -->
- Replaced fixed sleeps and short polling deadlines in `collector-alive`, `MONO-717`, `remark-check`, and `watcher-launch` tests (`scripts/test-fixtures/ready-barrier.mjs`, `scripts/remark-check.test.mjs`, `scripts/pack-install.test.mjs`, `scripts/watcher-launch.test.mjs`) with a shared event-driven ready/file/close barrier, synthetic clock grace checks, 60-second emergency child timeouts, and `finally` cleanup, and hardened `readRegularJson` (`scripts/remark-check.mjs`), `awaitCollectorReady` (`scripts/orchestrator/collector.mjs`), and `inspectBenchRoot` / `cleanupAbandonedBenchRoot` (`scripts/verify-pack-state.mjs`) against atomic-rename `nlink=0`, mid-`execve` live-argv, and post-`SIGTERM` mid-exit argv races (MONO-1086).

<!-- fragment: MONO-1087 sha256:9a14c68b008958128f931050365be4f4ea40d771fddaa37fd31fe5ce0eb2c999 -->
- Replace the 600 s wall-clock abort in the review and Second Voice runners with an 1800 s no-progress stall notification, and remove mandatory `host-slots` waiting on the review path (MONO-1087)

<!-- fragment: MONO-1088 sha256:c8148d211dea93bcc652a1a69903b0c018d8b96876d16cc3e8ef057b19e39eb3 -->
- Added `scripts/pack-update.mjs` and `pack-install.mjs --background` for on-demand background pack updates via macOS user-domain `launchd` (`gui/<uid>`, temporary `0600` plist, `bootstrap` + `kickstart` without `-k`), eliminating Terminal windows, 20 s sleeps, shared Codex warmup and separate admission passes while coalescing duplicate requests and deferring Codex cleanly while ChatGPT runs (MONO-1088).

<!-- fragment: MONO-1089 sha256:cd340fe98126efb6f9356fde00cff3bd2747106d68d56e796a406ed3aa6c3847 -->
- Added side-by-side immutable Mono releases (`scripts/pack-releases.mjs`), decoupled plugin entrypoint versions from bundle `VERSION`, and connected Codex/ChatGPT (`scripts/codex-entry.mjs`), Claude profiles (`~/.claude`, `~/.claude-depot`, custom profiles preserving user/project scopes), and Antigravity (`scripts/host-entry.mjs`) to side-by-side releases without plugin rewrites, restarts, or mandatory model `fresh` calls while refusing real `agy` under a temporary `HOME` and tolerating Claude's `.orphaned_at` marker (MONO-1089).

<!-- fragment: MONO-1091 sha256:e3b703859aad585070d2eafb66e92c50d44dcfae899358ecfe3d9ba9a3d1e04f -->
- Сократили тексты навыков `mono:idea`, `mono:initiative` и `mono:research` (и вынесли примеры и шаблоны разведки Idea в условное чтение), убрав микроменеджмент общения и обязательные церемонии разведчиков при сохранении контрактов записи и решений владельца (MONO-1091).

<!-- fragment: MONO-1092 sha256:a1cb6e01042294639a3a0df1b10dbe824ceda6dd88988183e46266ab877f9c1a -->
- Сократили тексты навыков `mono:discovery`, `mono:design` и `mono:tech-evaluation` (и вынесли `examples.md` Discovery и Tech Evaluation в условное чтение), убрав микроменеджмент общения и повторы при сохранении контрактов утверждения, дизайн-памяти и решений владельца (MONO-1092).

<!-- fragment: MONO-1093 sha256:fae02e90d236cbc85515f116d29e341ad6ada7bed4b91a605da5a2e3cfcdae86 -->
- Сократили тексты навыков `mono:handoff` и `mono:issue` (и вынесли `examples.md` Handoff в условное чтение), убрав повторы диалоговых правил и встроенные примеры при сохранении границ PR, правил оценки размера, маркера `issue-only` и решений владельца (MONO-1093).

<!-- fragment: MONO-1094 sha256:bfa6278022f72d41e3793dd2ded8573fecafe54b0d7333ad3ae7ea4f6179aa2d -->
- Сократили тексты навыков `mono:qa`, `mono:deploy` и `mono:code-review`, убрав повторы фаз, шаблонов и дублирующее описание ограничений транспортов при сохранении контрактов доказательств, сертификатов, отката и жёстких границ (MONO-1094).

<!-- fragment: MONO-1095 sha256:45393321a6620bac6b5f0f61d44b366ce7b088d4adbc4dd237e9e6c395f9b230 -->
- Сократили тексты навыков `mono:review` и `mono:check`, убрав повторы и шаблонные формулировки при сохранении режимов, границ без мутаций и лимита двух раундов (MONO-1095).

<!-- fragment: MONO-1096 sha256:665642c3c6722091d57c397dd40d4fbfd9303ab5f9e75bf2b6ddcbd6fdc0b4e2 -->
- Cut duplicated and verbose instructions in `implement`, `deliver`, `preflight`, and `ship` skills on top of `MONO-1085` and restore the Deploy config block owner-consent note in `skills/deploy/SKILL.md` (MONO-1096)

<!-- fragment: MONO-1097 sha256:d6e5384e1287f59a5c3c8d39bfbdbe77bb8ae3d66884c2b25051ec4724de262a -->
- Cut duplicated reference prose from `skills/orchestrate/SKILL.md` and move detailed file schemas and weekly-pass protocol from `.claude/skills/session-audit/SKILL.md` into `.claude/skills/session-audit/references/` (MONO-1097)

## [0.75.9] - 2026-12-22

<!-- fragment: MONO-994 sha256:9a4a93fcbdd7608c22b8aef5a7ff4428be614f96770aa9a713ce1c9e13dba846 -->
- Unified Workbench forward and rollback readiness order in `scripts/pack-install.mjs`: place state classification (`returned`/`still-new`/`mixed`), login check before fresh-session calls on reconciled mixed places (`«нужен вход»`), mandatory fresh-session verification for retained profiles on rollback, zero-replacement post-decision crash resume, and strict pause/lock preservation on incomplete rollback (MONO-994).
- Added Live Codex П4 (`--codex-outside-workbench`) and П5 (`--codex-incompatible-with-prior`) support across `scripts/pack-install.mjs`, `scripts/workbench-install.mjs`, `scripts/workbench-publication.mjs`, and `scripts/orchestrator/launch.mjs`: Codex upgrades only after collection closes with zero Codex processes (otherwise `«Codex отложен»`), watchers use the explicit verified Claude Mono tree (`watcherPackRoot`), and incompatible deferred Codex worker launches are refused (MONO-994).
- Updated `scripts/deploy.mjs` and `skills/deploy/references/pack.md` to read operation state by `operationId` (`waiting`, `collecting`, closed `collected` -> «выкатили и проверили», closed `rolled-back` -> «откатили», closed `not-installed`/missing -> `stopped`) without prematurely closing open releases (MONO-994).

<!-- fragment: MONO-1068 sha256:30fab896ae4e6e11e1cfa9032a9f951fee24b5e2666be755073ea5626d8442a3 -->
- Added dual support for both Linear MCP tool generations (legacy `snake_case` and new `PascalCase` tools such as `RetrieveEntities`, `SearchEntities`, `PostComment`, `EditComment`, `Create*`/`Update*`, `List*`, and file upload tools) across Workbench, stage/scout/QA/worker role allow-lists, record verification, rollback recovery, and polish/initiative/idea gates, preserving exact rights and validation parity with the previous tool set (MONO-1068).
- Updated stage, scout, QA, and check instructions to name the required `selectByType` fields for `RetrieveEntities` reads (including `Project` `identifier`/`url`/`teams`/`createdAt`/`content`, `Issue` `identifier`/`project`/`team`/`url`/`relations`/`comments`, `Document` `parent`/`url`/`body`/`updatedAt`, and `Initiative` `content`), with actionable refusals naming missing selection fields (MONO-1068).

<!-- fragment: MONO-1070 sha256:92c59afc3e42bd9349e037e572d6844b422c76e8b2a7fe845947c121215ba7e8 -->
- Added the `issue` Workbench role and a creating-mode standalone Issue path (`{"create":true,"projectId":null}`) so `mono:issue` can verify the registered team, create one projectless Issue in that team across both Linear MCP tool sets with old-set parity, read it back by UUID with `selectByType`, complete its stage records in the same session, and return the key and UUID for `targets.standaloneIssueIds` registration while Delivery (`dispatch.mjs`) and other roles remain gated until registration (MONO-1070).

## [0.75.8] - 2026-12-21

<!-- fragment: MONO-908 sha256:1cb21973c84e50ff6feef20ee12c2c8043e69d6c6c7c0b64bd71bd03e612232e -->
Проверка на macOS поддерживает изолированный том APFS и `DARWIN_USER_TEMP_DIR` для Swift по опции `orchestration.delivery.hostVerificationDarwinUserTemp` (C11=A), хранит данные ревью и перечень каталогов продуктов отдельно (S9) и проверяет замечания PR без правки кода через сборщик на хосте с потоком признака жизни `collector-alive.json` (U16).

<!-- fragment: MONO-923 sha256:1405eb18f734f0033e227769470671d51571a191e35ee60af5ce4d7a42334908 -->
- Добавлена локальная проверка прав Handoff (U12) на каждой публикации корня проб и рабочего корня: проверочная роль `handoff-check` без инструментов записи Linear (с `disallowedTools`), отдельный нефоновый запрет доставки `PreToolUse` на `^mcp__` (`onFailure: "block"`, без чтения манифеста и без срока, снимается только после квитанций завершения всех его ID) и оценка описания `save_comment` через настоящий путь `inspect`/`replay` с правами рабочей роли проверяемого комплекта (и пометкой `недоказательство` при раннем отказе режима/подключения).
- Подготовка корня проб принимает отзыв прав кандидата (`revokedRights`, запрещённый для рабочего корня), а передача по U25 переводит приёмочные сессии по одной только после принятия рабочей публикации, ожидаемого разрешения U12 и нуля доставок, изолируя провал без рабочего отката и удерживая корень кандидата 2 до передачи всех шести.

<!-- fragment: MONO-924 sha256:552dc3a691519d91cef252712a4840daf2f7da5b9ba5d87154a4caf3c854befd -->
### Workbench operation boundary (U5), unified rollback as publication N+1 (U6), U11 selection, and in-chat adapter recovery (MONO-924)

- Added `scripts/workbench-operation.mjs` (also installed out-of-pack alongside `workbench-boundary.mjs`) providing the atomic `linkSync` machine operation record (`workbench/operation.json`), single-writer checks, concurrent-launch refusal with open operation ID, crash-recovery decision table, and detached installer launch (`pack-install.mjs --detach`, `--operation-status <id>`).
- Implemented U5 operation-boundary waiting before locks/pause/hold (including 30-minute active-time holder reporting on the U2 `sysctl` monotonic clock without force-killing calls, process-less non-holding, and single helper receipt acceptance by order ID) and reverse U5 hold-first waiting on rollback.
- Implemented U11 pre-switch selection and post-switch verification (Probe 25 strict `>` boundary, same-Claude-ID new-PID recognition, U27 test-ID exclusion via publication `testIds` even when registry/manifests are missing, and entry ban from first lock through `readyAt` with 0.75.1 `progress.outcome` ordering).
- Implemented U6 unified rollback as new publication `N+1` (restoring all places and fresh-session checks before switching `ready.json` last, preserving previous files/mtimes, carrying forward `testIds`, atomic `RENAME_SWAP` + verified-copy fallback for publication 0 / Probe 41), probe-root read-only baseline rollback with U9 controlled-fault handling vs probe termination, and U6 in-chat adapter recovery verifying adapter SHA-256 and rejecting revoked rights before writes.
- Added comprehensive test coverage in `scripts/workbench-rollback.test.mjs` and updated `references/install.md` and `HANDBOOK.md`.

<!-- fragment: MONO-992 sha256:509529d1226e91a4ae59731f8232752e82bb037345f0ff3172b4504dab7120e6 -->
- MONO-992: Add temporary user-domain `launchd` operation agent (`scripts/workbench-agent.mjs`), proven-death lock creation/reclaim and gapless `pack-install.lock` handoff (`scripts/runtime.mjs`), process-group login probe timeout (`scripts/login-preflight.mjs`), read-only dead-operation process return across U3/entry/guard/task-change (with narrow releasing Mono orchestrator recovery after `readyAt`), and post-pause 0.75.1 role-entry re-check (`scripts/pack-install.mjs`).

<!-- fragment: MONO-993 sha256:24605cede71d9c1f761dcd314110db4bf292b9015f118e681b2dcc6c387d813c -->
- **T6 (MONO-993):** Closed product launches until the atomic decision in `operation.json`, added final under-lock verification (files/records SHA-256 + lock IDs first, holders last) and ordered ban release (Mono `halt` then per-product `launch.lock` -> `dispatch.lock`) with generation verification and post-outcome crash/mismatch recovery (`scripts/workbench-holders.mjs`, `scripts/pack-install.mjs`, `scripts/workbench-agent.mjs`).
- Added M3 in-flight review-round holder detection (independent of worker liveness), M2 pack-directory process detection (cwd, relative paths, symlinks, `-e`, `--mcp-config`) with strict PID+start exemptions and descendant/group model checks, and M1 direct-launcher refusal (`launchesClosed`) across `agent-launch.mjs`, `orchestrator/qa.mjs`, `qa-gpt-launch.mjs`, `code-review.mjs --request`, and `code-review-eval.mjs` (leaving sandboxed `ship-pr.mjs check` unchanged).

<!-- fragment: MONO-1056 sha256:7decb0a9ada3b3f77c1682ca865d183d912a5908e09edd6e33b843261e8424d5 -->
- Временный `launchd`-агент (`scripts/workbench-agent.mjs`) в режиме сбора (`collect`) автоматически проверяет завершённые цепочки U4 через `verifyU4Chain` и записывает принятие публикации через `recordAdoption`, закрывая `operation.json` после принятия всех выбранных сессий и оставляя нарушенные цепочки в отказе (MONO-1056).
- Чаты, ставшие оркестратором после установки (без подготовленного пакета U4), а также чаты с нарушенной цепочкой U4 или закрытым сбором получают понятный путь продолжения работы вместо тупиковой блокировки в U3, `workbench-install.mjs` и `workbench.mjs`.

## [0.75.7] - 2026-12-21

<!-- fragment: MONO-601 sha256:97247ad72389c909a9960285004a246f5139d67f76cfbe27c91eecbc4b32996c -->
В `verifyModelPins` (`scripts/gate.mjs`) исключение проверки первого хоста (`claude-code`) для `second-voice` теперь перехватывается до проверки второго хоста (`codex`): при совпадении второго хоста проверка проходит, а при отказе имя и причина ошибки первого хоста сохраняются и не маскируются вторым хостом.

<!-- fragment: MONO-602 sha256:433f1c811decbd7cd53e55954163f0f4dc8e7437714cea510333c81f9f7d4fb7 -->
В `scripts/runtime.mjs` роль `second-voice` на хосте Codex с точным именем модели Claude (или родным провайдером `anthropic`) без явного `engine` теперь сохраняет семью Claude вместо переключения на Codex.

<!-- fragment: MONO-603 sha256:7fd4ebdba913727dbd751a6605a76a231d4c90a627ac44f0e3e720010e871939 -->
- **MONO-603**: `retire.mjs --mode closeout` при отсутствии или незакрытой записи выкладки для коммита Ship объясняет причину и подсказывает готовые команды `deploy.mjs merge --already-merged` и `deploy.mjs outcome` для дозаписи уже влитого PR; при несовпадении головы влитого PR с сертификатом Ship `deploy.mjs merge` отказывает с причиной и не создаёт запись выкладки.

<!-- fragment: MONO-626 sha256:50eee7476934145f60fe8d885e21632299873e480ff1cf25bfd5b3742a61a280 -->
Проба каналов пропускает записи пространства имён MCP-сервера без действия (`mcp__server`) и больше не принимает имя сервера за вызываемый инструмент канала.

<!-- fragment: MONO-655 sha256:5ebc28461acd6591aa6019c08961bc885a8e752eafc599ee31562ebe7bc9aac6 -->
Снимок прежних проходов QA при установке и допуске теперь учитывает контекст доводки из состояния хоста (задача, проект и переносимая обязанность доводки), чтобы годные прежние пары без явного поля `polish` не получали «не опубликовано».

<!-- fragment: MONO-716 sha256:ed7631293c520fef48d723dd46cf4ae6a07ddccf61ed3605f3fee065122111eb -->
Закрытие роли ревьюера (`scripts/code-review.mjs`) и `stopHostGroup` (`scripts/review-rounds.mjs`, `scripts/gate.mjs`, `scripts/orchestrator/retire.mjs`) теперь сверяют принадлежность группы процессов и эпоху старта перед отправкой `SIGKILL`, не посылая сигнал в пустую, переиспользованную, чужую или неподтверждённую группу, а хостовая проверка и тестовые фикстуры `bin/codex` убирают за собой отсоединённые дочерние процессы во временном каталоге.

<!-- fragment: MONO-717 sha256:71158daec340be86fc4745d82d6efcf4bd87203be68399e6f2a76f9531771f6a -->
Корни стендов сравнения моделей (`mono-bench-*`) в каталоге продуктов считаются активными для покоя установки и проверки держателей только при живом не-сторожевом процессе, живом замке или нечитаемом состоянии (`scripts/verify-pack-state.mjs`, `scripts/pack-install.mjs`); проверка не считает вышедшие, зомби (`Z`) и переиспользованные между снимком `ps` и чтением `argv` процессы живыми, сохраняя fail-closed для живых и нечитаемых процессов. При установке выпуска `pack-install.mjs` останавливает оставшихся сторожей и удаляет брошенные папки `mono-bench-*`, чтобы они не держали обновление.

<!-- fragment: MONO-731 sha256:c0fcc99b4b2026d0c1eaa96c17d10010400c2c41fd3d4601cf25b8e1c76b62fc -->
Сверка экранов Paper подтверждает объектный токен с соседним полем `*_token` у совпавшего текста и сохраняет замечания при реальных расхождениях объекта или имени токена.

<!-- fragment: MONO-792 sha256:4c4fd4dbbde54635e7344a931e9c7e027036c82755d6232087ba96bbf57418bf -->
Ship сверяет версию замечания Greptile с GitHub и передаёт проверяющему каждый срочный ответ целиком. Перенос строки больше не завышает простой, а сбой повторного сбора не скрывает уже проверенное исправление на прошлой версии.

<!-- fragment: MONO-796 sha256:cb1c5d0989edd9837088a3d1bd9c2827b2f0279563dafbc364b9359c5188f968 -->
Правила доставки в справочнике, навыке самопроверки, допуске к ревью и жизненном цикле теперь совпадают с кодом: проверяющий подключается на быстром и строгом пути не только для P0/P1 рискованной задачи, но и для срочных замечаний любых ботов на PR (в управляемой попытке с Greptile по вызову или после эскалации проверкой замечаний) и серьёзных замечаний PR из изменения задачи.

<!-- fragment: MONO-816 sha256:08d9f1500c9c97964b53dc6e858cb1016fc7fb069c155e78c6ec0af6cd0cf894 -->
В режиме `given-version` для QA в Linear Workbench цель задачи сверяется родителем до запуска за пределами сессии проверяющего, режим сохраняется в записи запуска, а доступ помощника к чтению Linear (включая `get_issue`, `list_comments` и `ToolSearch` для `mcp__linear__`) блокируется до отдельного подтверждённого хода публикации после итоговой сверки отчёта, при сохранении прежней сверки в обычном режиме.

<!-- fragment: MONO-828 sha256:448529d39d9433ae033d06050d9d66f241adea4afd664b31fd5d00b1d123984d -->
В Linear Workbench проверки следующего действия помощника и итоговой сверки (`parentReads` и `outside`/`verifyParent`) теперь учитывают ответы `save_document` и `save_project` у оркестратора: смена проекта документа или команды проекта останавливает запись и завершение, не выдавая новых разрешений и не мешая согласованным ответам и другим объектам.

<!-- fragment: MONO-829 sha256:fc55da09b5aa612c77cae1ddf82832965d7076a917ae63db975ec36df3f57c25 -->
В Linear Workbench `replay` (`scripts/workbench-log.mjs`) теперь учитывает запоздавшие ответы начатых до нового поручения записей Linear (`save_issue`, `save_document`, `save_project`): при конфликте привязки к проекту или команде следующая запись запрещается, при этом старая запись не выдаёт новых разрешений, а согласованные ответы и чужие задачи не мешают работе.

<!-- fragment: MONO-831 sha256:073697ca50eb194bb4f6fcd2f7cae29f8e50aa434e3ea7c4d3ab33d07966daeb -->
Установщик Workbench проверяет путь `CODEX_HOME` на символьные ссылки и совпадение с каноническим адресом в списке мест до первой записи, чтобы повторная установка через ссылку на ту же папку Codex не записывала расходящиеся пути в журнал и описание комплекта.

<!-- fragment: MONO-832 sha256:c15ef097620ea9b1f5dc4f8a2c0bdcda6c989223460d43ef40d6bd4b15f3a67b -->
Установщик сверяет направление прерванного обновления по сохранённому журналу, поэтому прерванный возврат к прежней версии после замены всех плагинов (в том числе между публикациями ролей или сразу после смены `ready.json`) завершается без запроса ключа QA, а для новых выпусков и повышений версии требование допуска QA сохраняется.

<!-- fragment: MONO-834 sha256:f0e34251847e1193c0dc3ad01be935cae23c83d47685e5184e113e671179e142 -->
Откат установки Mono в Workbench теперь восстанавливает сохранённые настройки `settings.json` и `plugins/known_marketplaces.json` у Claude-профилей без пользовательской копии (включая профили только с проектной копией) после сбоя обновления источника или установки пользовательской копии, сохраняя последующие ручные правки и останавливаясь при неустранимом конфликте.

<!-- fragment: MONO-836 sha256:385d3cfacb09ad43464c8029bc4f488e9322e8f6ed38948ee22697fc3e4d003c -->
При продолжении прерванной установки Mono с `--remove-place` подтверждённое исключение исчезнувшего дополнительного профиля теперь применяется одинаково к списку мест установки и сохранённому составу Workbench (`progress.workbench.places`, `agents` и незавершённая публикация комплекта), сохраняя запрет на молчаливое исключение и удаление обязательных профилей или Codex.

<!-- fragment: MONO-845 sha256:149a28c72796eb6b0a53f27ecbf8f90a83ff4366e62d43eb75bcf96acb33031e -->
Страницы вики в `docs/` обновлены под новый макет: главная названа «Mono», этапы и Workflow получили английские названия, а у 14 карточек главной добавлено необязательное поле `tagline`. Программа ночной синхронизации (`scripts/wiki-sync/program.js`) переносит `tagline` в поле Tagline коллекции Framer и требует его наличия на сайте; отпечаток `program.sha256`, проверка `docs-check.mjs`, тесты и HANDBOOK обновлены.

<!-- fragment: MONO-866 sha256:dcbbacdb120764feff83e15ebd75fb8dbe3d2f161d46e626da10a81a320d0565 -->
Защита от повторного платного вызова Greptile на PR теперь сохраняет вызов при восстановлении после потерянного ответа GitHub, ведёт историю вызовов без `pins` и в режимах `own`/`botChecks`, а также читает историю вызовов из каталогов доказательств прежних попыток того же корня оркестратора.

<!-- fragment: MONO-869 sha256:69714c14f311e1c4b5dd267263d70afa0e2aa3b8572f027af8cfa5b6cf9b3042 -->
Находки ревью одного PR, которые надо завести после вливания, теперь попадают в Triage не больше чем двумя задачами: дыры в защите денег, безопасности или данных идут одной задачей с высоким приоритетом, остальное идёт списком во второй. Раньше каждая находка становилась отдельной задачей.

<!-- fragment: MONO-874 sha256:644d4c164e7e577405389cf404b2939b414334a69ad766727a0a0a755671d17f -->
Откат установки Mono в Workbench теперь удаляет созданную установщиком запись `mono-marketplace` (и пустой `extraKnownMarketplaces` или `settings.json`, если их не было до установки), сохраняя сторонние правки владельца и останавливаясь с проверяемым путём восстановления при неустранимом конфликте.

<!-- fragment: MONO-877 sha256:7aec235e4b90794965575112eb5d4102cfa60d666da0540c04d52e777d71a5bf -->
`workbench.mjs product` на старте нового чата ждёт первичной загрузки каталога встроенного Linear в журнале до 8 с (с повторной сверкой процесса и комплекта) и отличает её от отзыва уже загруженных инструментов или потери после сжатия.

<!-- fragment: MONO-887 sha256:f9a685691b0316dc38fca234eff7a2c7df0b18593b3ecbcc02af27a91a515dd2 -->
Mono включил у себя проверку круга через CI той же версии (`orchestration.delivery.ciVerification: {"check": "validate", "waitSec": 900}`) при включённых `hostVerification: true` и `releaseVerification: true`.

<!-- fragment: MONO-901 sha256:49263f865e35ba102461496decc171075af13c138607969f2e0d8aa362bc1c27 -->
Установка Linear Workbench теперь работает на машине без постоянной копии репозитория Mono (без `--config` и при необходимости без `--repo`, с получением проверенного тега во временном bare-репозитории и `productRoot: null` в `ready.json`) и поддерживает профили Claude в любой папке через `--profile DIR` или машинный файл `workbench/profiles.json` с детерминированными именами `claude-dir-<slug>-<hash>` в `ready.profileDirs` и полными проверками U10. Откат на выпуски `0.75.x` и `0.74.0` сохраняет их прежний формат и останавливается до изменений, если на машине нет копии Mono или подключён профиль вне `~/.claude*`.

<!-- fragment: MONO-903 sha256:0ecfe07e954d68adb4752d5907162fc4e5b1ed6f52fb11db2b65f39464fd30e7 -->
Повторная полная установка Mono до публикации (`scripts/pack-install.mjs`, `scripts/workbench-install.mjs`) больше не сбрасывает `progress.workbench.agents`: она сохраняет исходную папку ролей `agents` (и исходную идентичность каталога) каждого профиля из первой записи установки, поэтому смена ссылки или подмена каталога до повтора отклоняются, а пустые каталоги, созданные на первой попытке, по-прежнему могут быть пересозданы по прежнему пути.

<!-- fragment: MONO-905 sha256:dbb8e7c8c51cb126a1c04676381cdd001eb4c2cc79baa21a836643bdd7de2ff2 -->
Уборка пробной установки Workbench (`publishProbe` / `restoreWorkbench`) сохраняет в журнале пробы исходные физические папки ролей профилей и очищает созданные файлы в них даже после перенаправления или замены ссылки `agents`, сохраняя проверку границ профилей Claude.

<!-- fragment: MONO-906 sha256:5f649232824bfd0de13c2fce5c8fccc630329f06c938befdad1c2d2f069a8e4c -->
Рабочие сессии Workbench, проверка хоста, защита `PreToolUse` и частные пробы теперь приводят `HOME` к реальному пути, поэтому открытие домашней папки через символьную ссылку или псевдоним пути больше не блокирует запуск и работу в Workbench.

<!-- fragment: MONO-910 sha256:f9dca9db252c88cd5a127515c4290e57d7ef95f129919222f453568ff4d2e7a1 -->
Команда `scripts/idea-gate.mjs design` получила штатный флаг `--design-dir <абсолютный путь>` с проверкой симлинков до указанного корня дизайна, а `scripts/design-gate.test.mjs` и `scripts/test-fixtures/design-gate.mjs` переведены на вызов реального `idea-gate.mjs` без копирования и правки исходного текста.

<!-- fragment: MONO-911 sha256:85579456f965a4b1f4afba74e66f272c05d492cd4046333bf8ecf78b12a29d84 -->
- Clarified Discovery rules and release-scenario brief so visual layout/overflow choices at `design=needed` stay with Design and unambiguous briefs proceed straight to PRD approval, and added bounded rubric-verified pre-approval `clarifications` support to the text-mode skill runner and verifier (`MONO-911`).

<!-- fragment: MONO-921 sha256:2a077c8a3e75b9628e104ebf3ee7dbb66b9cbf8bad626c6176f6b4d081b6e216 -->
В двух выделенных чатах Linear Workbench выбранного профиля оркестратор может проверить переход открытого чата Mono на новые правила только чтением (U4) и подтверждением пары помощников в одном 60-секундном окне активного времени по часам macOS, с проверкой тишины до конца хода и независимой уборкой. Шаг `workbench` в `scripts/verify.mjs` автоматически подключает новые тесты `scripts/workbench-*.test.mjs` без дублирования `workbench-roles.test.mjs`.

<!-- fragment: MONO-922 sha256:a4ff6a55a117710b5d7bfce09fd741685db1b0204480b54e9e89d3628003ae43 -->
- Добавлена единая публикация Workbench для всех профилей (`publication.json` и распознавание публикации 0 для 0.75.x), классификация сессий по трём осям U27 с перечнем, квитанциями завершения, изолированными корнями проб и набором тестовых ID, а также постоянная внепакетная граница U3 (`PreToolUse` с `/usr/bin/jq` и проверкой версии процесса Claude >= 2.1.295).
- Переходящий открытый оркестратор Workbench принимает новую публикацию цепочкой чтений U4 перед первым действием и продолжает работу в том же чате через выбор активной версии U10, без совета открыть новый чат и с сохранением цепочки после сжатия и смены PID.

<!-- fragment: MONO-932 sha256:2993c4fc41b1799cb07064d54ea6aa50346e8a112d1b470d241298096cb82666 -->
Прямой запуск сценария Claude через `scripts/skills-run.mjs` (`runScenario` и `runClaude`) отказывает из чата Workbench до создания `outputDir` и старта, как `scripts/skills-suite.mjs` и `scripts/verify.mjs`; правило запуска проверок скиллов Claude вне Workbench добавлено в `references/qa-skills.md`.

<!-- fragment: MONO-980 sha256:55707e96115850c0e0065eb724cb833501081db1aa62d97d79f917639783e7bc -->
Проверка записи и следов Idea теперь принимает справочное чтение соседнего проекта только после полученного ответа `get_project` своего проекта и предшествующей записи этого проекта, отклоняя параллельные или опережающие чтения. В инструкции записи Idea явно указано дожидаться ответа своего `get_project` до вызова соседнего.

<!-- fragment: MONO-1021 sha256:8cb7912f8e7e5eb955f46da98ea21cb8a06f7fa05cdf462989bbbedcce327b18 -->
Проверка следа этапов при восстановлении несохранённой правки теперь учитывает отступ из пробелов и таба по правилу таб-стопа CommonMark (4 колонки), отклоняет нормализованное совпадение, если отличающаяся часть попадает в код, и объединяет соседние строки кода с отступом в один кодовый спан для многострочной буквальной замены с `replace_all`.

<!-- fragment: MONO-1027 sha256:1e210b9c927fb27b75aa6b362f12eb2a560d10e5e6e4a2df47050b7b1de1b3ed -->
Ревью кода блокирует вливание только реальными дефектами обычной работы (потеря/порча данных, неверный результат, дыра в безопасности, воспроизводимый обход ворот). Редкие крайние случаи идут в неблокирующий раздел «В отдельную задачу» (`separateIssues` с «Почему нужно» после самопроверки «точно ли нужно» и уходят в Triage без ручной работы), предложения по упрощению — в «Можно проще» (`simplifications`), а повторные круги проверяют только прежние блокеры.

<!-- fragment: MONO-1032 sha256:ac34b794b97bd7e8bcd954dd4fae42617158d5ce5b8a901272586cfb60622190 -->
Защита Workbench (`scripts/workbench-host.mjs`, `scripts/workbench.mjs`, `scripts/workbench-log.mjs`) переносит нагрузку без ложных отказов: тайм-аут чтения процесса повторяется до двух раз в бюджете 25 с (4 с / 6 с на команду, 8 с ожидания журнала отдельно от чтения процессов), подтверждённый результат `codesign --verify` кэшируется на 60 с по PID, времени старта, живому `CDHash` и идентичности исполняемого файла на диске (любое изменение или подмена снова требует полной проверки), а отказ `PreToolUse` из-за тайм-аута нагрузки больше не откатывает и не ломает уже сделанные шаги этапа.

<!-- fragment: MONO-1035 sha256:abb9a719bf2ef12a2ab2d3a6d439080cb5d5b975537c182b4fd831e9e1988008 -->
Убраны настенные проверки времени и тесные таймауты в тестах проверки пакета (`skills-run`, `qa-gpt-launch`, `workbench-session.fixtures`, `review-rounds`, `claude-worker`, `delivery-runtime`, `gate`, `wall-*-probe`, `landing-*`, `agent-launch`, `worktree-fingerprint`), а `stopClaudeStartup` (`scripts/orchestrator/launch.mjs`) теперь пережидает временный `EPERM` macOS при остановке группы процессов до проверки `stopHostGroup`, чтобы прогоны на машине не падали под нагрузкой.

<!-- fragment: MONO-1036 sha256:5eb58229c82ccdcc8590fcca884c2e37f1bffec69a47171c57d3996f41fe110f -->
Защита Workbench (`scripts/workbench.mjs`, `scripts/workbench-log.mjs`, `scripts/workbench-host.mjs`) разбирает журнал родительской сессии инкрементально с последнего обработанного смещения через приватный кэш (`~/.mono-agent-workflow/workbench-cache/journal-*.json`, `0600`/`0700`, не симлинк), привязанный к пути, сессии, рабочей папке, `dev`/`ino`, смещению и SHA-256 уже разобранного префикса; подмена файла, обрезка или правка уже разобранной части автоматически возвращают полный разбор с начала файла с теми же отказами.

<!-- fragment: MONO-1037 sha256:0202976996e8e0642adb505736920cded0655421888823ef57dfa25dba86c284 -->
`ship-pr.mjs ready` и сборщик раундов (`collector.mjs`) ждут проверки CI до 60 минут, пока они в очереди или выполняются (`ciVerification.waitSec` в Mono поднят до `3600`), сразу останавливаются на красном итоге и выдают отдельный отказ через 10 минут, если проверки вообще не появились.

<!-- fragment: PACKPUSH-20261221 sha256:a2abe20d6bfac142e915b22904636addf4b66d3063b175e87afcba233a62b11f -->
`scripts/pack-release.mjs publish` при отправке тега (`git push`) больше не сбрасывает пользовательский `credential.helper` через `GIT_CONFIG_GLOBAL=/dev/null` и всегда ставит `GIT_TERMINAL_PROMPT=0` (плюс неинтерактивные флаги и таймаут 120 с), чтобы при отсутствии учётных данных завершаться сразу с ошибкой вместо зависания на запросе логина.

<!-- fragment: SKILLSFLK-20261221 sha256:00af4f23307d4319d1b01d9184d484fa1b7da7d514997f5f3c921096156b1c5e -->
Проверка `seed without PRD` в `scripts/skills-catalog.test.mjs` нормализует путь временного каталога перед поиском `PRD` и детерминированно запускается в каталоге `path-with-PRD`, устраняя случайные падения CI при совпадении имени каталога `mkdtempSync`.

## [0.75.6] - 2026-12-21

<!-- fragment: MONO-633 sha256:278c4e3bbba67c97ac2a06ac184b6f3c95cb4824997b0c6be14c7a0f58921ebd -->
Ship при решении не звать Greptile или режиме `none` исключает из ожидания все проверки приложения Greptile (по приложению, а не только по имени `Greptile Review`), поэтому красная или ожидающая `Greptile Security Review` больше не держит окно ожидания и не блокирует `evaluateShip`.

<!-- fragment: MONO-634 sha256:14f91ba77b2171bff7d5341e286a851f65f0abc202cf0a1e8e9d6127cfaa946b -->
Deploy и `isBotCheck` определяют необязательность проверок приложения Greptile для каждой проверки по её приложению, а не группировкой по имени, поэтому красная проверка Greptile больше не блокирует Deploy при наличии одноимённой зелёной проверки другого приложения.

<!-- fragment: MONO-659 sha256:a0699d2448f0f79c00bed4eb49bdb97e9a31f61a9e003af7a5c142c4c926ee4e -->
Исправлена самоблокировка восстановления в `beginCollection` (`scripts/review-rounds.mjs`): после `GateAlive` (`owner: null`) или гибели сборщика та же попытка с тем же `collectionId` возвращает владение своей записью `collection-running.json` с сохранением живой группы ворот, не давая кругу ждать самого себя и продолжая блокировать чужие попытки до остановки группы.

<!-- fragment: MONO-714 sha256:9d5b763bc30f3640adeb2bf7075743dd8aa57ca5fe35a03d620e38992d660219 -->
Ускорена и стабилизирована проверка установленного плагина Codex (`scripts/pack-catalog.mjs`, `scripts/pack-install.mjs`, `scripts/workbench-install.mjs`): запросы `codex plugin list` теперь сужаются флагом `--marketplace` (с автоматическим откатом на полный список, если CLI не поддерживает флаг), а таймаут чтения поднят со 120 до 300 секунд с прежним однократным повтором.

<!-- fragment: MONO-725 sha256:bf5224177ca4d4828731b8491ccc17a41d4855deeb64aa740b5dd6cdaa02836b -->
Повторная публикация итога Ship запасным путём без `--root` находит подтверждение прежнего зелёного итога в доверенном корне оркестратора после проверки его изоляции от разрешённых для записи корней и сверки с `workers.json` и `pins.json`.

<!-- fragment: MONO-739 sha256:06375a71966b602727ca973b39c6bedd7a6d44a6412a205d2574fc8b84df8b2c -->
При чтении обязательных проверок ветки в `readShipSnapshot` Ship теперь пропускает правила из неактивных наборов (`evaluate`/`disabled`) и проверки наборов правил, которые GitHub фактически не применяет на PR (PR `CLEAN`/`UNSTABLE` и все проверки CI завершены, а старой проверки нет среди запусков), сохраняя их список в `rules.unenforcedChecks`; если же обязательная проверка реально требуется, но отсутствует среди завершённых запусков CI, причина ожидания прямо называет это.

<!-- fragment: MONO-777 sha256:2cb46d1c753809595155e3a1cfb90df867163fc4a80908e5c7057501620e104c -->
Исправлена блокировка починки красного `main` открытой выкаткой прежней задачи: `deploy.mjs merge` пропускает исправляющую задачу с записанным `landing-guard corrective` на тот же красный SHA, а прежняя выкатка после зелёного исправляющего коммита закрывается штатно по этому исправлению (`correctedBy`) и не зависает.

<!-- fragment: MONO-817 sha256:66706914b36a228cc66bdbc0a194489020f8c9e62cafff72fc3ccf847a7f37a8 -->
Роль Handoff в Workbench согласована с правилами проверки и готовности: пакет из нескольких задач `tiny` может пропустить рекомендательную проверку только при зафиксированной причине в заметках пакета и «Ревью-гейт» задач, а обязательные проверки (включая одиночные задачи любого риска и `standard`/`deep`/`risky`) остаются обязательными.

<!-- fragment: MONO-824 sha256:a1ac68547aa55c10ac5a4b399f67bc4255598378fcab27525c6ff2ced5066448 -->
В Linear Workbench сразу после создания задачи через `save_issue` разрешена загрузка схемы `mcp__linear__get_issue` через `ToolSearch` для обязательного обратного чтения, без ослабления запрета на посторонние схемы, подмену номера, преждевременные записи и завершение.

<!-- fragment: MONO-826 sha256:1ada04208c01b6b545c8c0a49012b8d15f5524f6fe8a02295fa3e64fff877d20 -->
Проверка загрузки видео QA (`checkReport` / `checkUpload`) теперь учитывает независимые ответы `list_comments` оркестратора: при обнаружении дубля, изменённого текста или вложенного комментария отчёта QA подготовка, передача PUT и прикрепление видео останавливаются, а догрузка недостающего видео к единственному корректному отчёту по-прежнему разрешена.

<!-- fragment: MONO-827 sha256:084a02fa789dd211e56c84751daed6c795418d82efdb0633dfc5208cced85d14 -->
Проверка обратного чтения публикации QA (`verifyReadback`) теперь учитывает повторные чтения `list_comments` оркестратора как по UUID, так и по номеру назначенной задачи: исчезнувший, изменённый, дублированный или незавершённый отчёт при повторном чтении по номеру останавливает подтверждение.

<!-- fragment: MONO-830 sha256:09c06fa0a647716e1c7711f683ed781bb2bc88a5588bb00fa71330abd13aea25 -->
Проверка обратного чтения публикации QA (`verifyReadback`) теперь отделяет завершённые параллельные чтения `get_issue` и `list_comments` из прежних поручений от доказательств текущего поручения, сохраняя проверку незавершённых и параллельных чтений текущего поручения, привязки вложения и независимого чтения оркестратора.

<!-- fragment: MONO-858 sha256:e81213868c112a241b37500338df513fc13888f432935f431b3f9d9f88d3f43d -->
В Linear Workbench потеря встроенных инструментов `mcp__linear__*` при автоматическом сжатии контекста теперь фиксируется как разрыв подключения и останавливает работающего помощника до записи так же, как их явное удаление.

<!-- fragment: MONO-859 sha256:9da9459e6de181ac128a55552740e1fef45bd422f03094e05e21ba855634d907 -->
Отказ чтения `list_comments` по соседней задаче больше не блокирует закрытие публикации QA (`publication-claude-end`), а `publication-claude-begin` предварительно проверяет ту же историю родителя, чтобы не открывать ход при невосстановленной ошибке по целевой задаче.

<!-- fragment: MONO-860 sha256:50ef90667b65e3425eb9a27cbf3e6d25a8fac069a32bd5113b32acebaab55d6f -->
Проверка состава проектной QA теперь сверяет текущий коммит и проект каждого участника между `tasks` и `projects` при записи состояния, публикации ожиданий, запуске проверки и чтении ворот, отклоняя устаревший коммит удержанной задачи без изменения файлов.

<!-- fragment: MONO-861 sha256:956d8872f6525b2f9641380b5a64deea35d29112b419e9f82811d36613d6a40e -->
В Linear Workbench проверки `state-write`, `publish --part expected` и `launch-claude` теперь перечитывают журнал текущей сессии Claude уже под блокировками QA, поэтому противоречащий ответ Linear о смене проекта участника, пришедший за время ожидания блокировки или проверки модели, отклоняет запись состояния, сохранение ожиданий и запуск прохода.

<!-- fragment: MONO-862 sha256:5db2a25ba5963cef8f73656ff7d3a7a419969853b521e7e51cb0838da2e6c1fd -->
При снятии попытки `retire.mjs` теперь проверяет принадлежность существующей рабочей копии репозиторию через общий каталог и двусторонние ссылки Git перед использованием резервного каталога `.orchestrator`, не трогая файлы подменённого репозитория и сохраняя штатную архивацию из своей копии и при отсутствующей папке.

<!-- fragment: MONO-883 sha256:7303a7fbe62f276d94b9d022bcd60684d3aaca709a7f2fedac23e82866df0e12 -->
- Добавлена граница выбора `orchestration.delivery.ciVerification` (`pack`/`local` при включённой `releaseVerification`, отказ для `vercel` и `none`-only) и пин `ciVerification` на попытку из BASE; выключение `releaseVerification` запрещено при включённом CI или незавершённых попытках с пином CI.

<!-- fragment: MONO-884 sha256:6a121d7d85b4f5db28b341b28164145f7d8c9496739ce9acddddee0b882dd918 -->
- Проверку головы для всех читателей доставки (`collector.mjs`, сбор, быстрый путь, ворота, история, `task-change.mjs` и восстановление) теперь судит одна функция `judgeHeadVerification` в `scripts/gate.mjs`, а в попытках с пином CI квитанция несёт `verification.source` (`host`, `ci` или `worker` только при записанном запасном пути на этой голове). Согласованы правила исполнителя для пина CI в договоре исполнителя, `skills/deliver/`, `skills/preflight/` и шаблоне задания.

<!-- fragment: MONO-885 sha256:3efdd2812759735f305f8730c01c5f36b4e5decf1ef6d68732c21ee4af32437d -->
В попытках с пином `orchestration.delivery.ciVerification` сборщик до регистрации сбора ждёт итог CI точного коммита, освобождая слот машины и сохраняя срок от первого наблюдения без продления при перезапуске; при зелёном CI круг идёт без проверки на машине (`verification.source: "ci"`), при красном или отменённом CI отказывает без траты круга, а при `skipped`, `neutral`, истечении срока или двухминутном молчании API переходит на запасной путь с перепроверкой красного CI поверх результата машины. При выходе из черновика `ship-pr.mjs ready` в попытках с пином CI ждёт обязательные проверки до 10 минут и оставляет PR в черновике при красной, идущей или отсутствующей обязательной проверке.

<!-- fragment: MONO-886 sha256:1249a3a52b0d1943e37ae46e519f9b2fcbe8c4254780572f245117816dbed838 -->
Mono включил у себя проверку выпуска (`orchestration.delivery.releaseVerification: true`) с командой полной проверки `node scripts/verify.mjs` в `orchestration.dispatch.verification`.

<!-- fragment: MONO-888 sha256:e4f54baabce44d80cd7bf190e6c246b4d36c2e26788ab01e26082b7754307db9 -->
Исполнители в `codex-cli`, `claude-cli` и `agy-cli` ждут круг ревью и выход PR из черновика одной прямой командой без обёрток и лишнего опроса (`codex-cli` запускается и возобновляется с 30-минутным окном `background_terminal_max_timeout=1800000`). Сборщик пишет пульс в `collector-heartbeat.json`, а `wait-round` сам завершается с причиной при смерти сборщика дольше 60 секунд бодрствования после пульса или по пределу `evidenceLimitSec + ciVerification.waitSec`.

<!-- fragment: MONO-904 sha256:3408d55909ff48cc9765c2c60da0955107664ae82d7782ded8ddfb566c18bcd2 -->
Установщик пака вычисляет список исключённых мест до разбора истории и пропускает исключённые профили, чтобы прошлый исключённый профиль (в том числе по ссылке на действующий) никогда не вытеснял рабочий профиль Claude или Codex.

<!-- fragment: MONO-930 sha256:32e58898e3b421dfb5d7e7a4a28f4443fa15b4123cbad41fd054a62287c836da -->
Проверка следа этапов засчитывает верный повтор правки документа после «Patch failed, nothing was saved», когда Linear хранит ссылки в угловых скобках `<URL>`, автоссылками или с процентным кодированием и обратное чтение подтверждает ожидаемый текст.

<!-- fragment: MONO-979 sha256:bd7080de2b75deb636711fbd3e35db5e9c3a93a750b9dc33939a650497283f12 -->
Исправлена проверка следа Idea при справочном чтении соседнего проекта: `scripts/skills-records.mjs` и `scripts/linear-readback.mjs` принимают карточки соседних проектов из подтверждённых `get_project`-ответов следа (с проверкой `uuid`, ключа и `href`) при сверке записи брифа и `idea-gate verify`, продолжая отклонять неподтверждённые или подменённые карточки.

<!-- fragment: MONO-981 sha256:66f027a6c2c19dc6330b6b23ba7ade75aa5beee8a0b8c1ec6f382ca9fcf21e6e -->
Проверка брифа Idea теперь всегда сверяет положение карточки текущего проекта (в том числе без `--reference-read`) и отказывает с `brief-mismatch`, если карточка своего проекта перенесена в другое место текста.

<!-- fragment: MONO-982 sha256:91a4cd90ae2a44800a2182e2e0c439e46e6b43f2e2fd3e517a95abce07528f03 -->
Проверка брифа Idea (`scripts/idea-gate.mjs`) больше не выдаёт ложный отказ `brief-mismatch`, когда после блока кода (заборного, в цитате, в списке или с отступом) стоит перевод строки CRLF и дальше идёт текст или другой блок; при этом внутренние переводы строк и одиночный `\r` в конце файла по-прежнему проверяются строго.

<!-- fragment: MONO-1017 sha256:13b32244af8ecc4d77ad792a5396321e706435461be7c1a2b072c8216d74eeb8 -->
Если локальный `install` завершился с ошибкой, а `status` недоступен, сообщает `installing`/`restoring` или показывает чужую завершённую сборку без доказанного авторства, `deploy.mjs local` сразу останавливается и не откатывает чужую установку (в том числе при повторе команды).

## [0.75.5] - 2026-12-21

<!-- fragment: AGYORCH-20261221 sha256:a6dde1023b369e7d9ea4bc2692e74e9489f14db2e764280935ab02dd613b58b3 -->
- Оркестратор Mono теперь запускается из сессии Antigravity в Linear Workbench: проверки комплекта, продукта и запуска исполнителей используют процесс Antigravity, `ANTIGRAVITY_CONVERSATION_ID` и установленный пакет `~/.gemini/config/plugins/mono` с `.mono-agy-install.json`, не обращаясь к `~/.claude`. Установка с `--antigravity` или `--antigravity-only` регистрирует этот путь в `workbench/ready.json` под ключом `packRoots.antigravity`, сохраняя работу путей Claude и Codex без изменений.

<!-- fragment: AGYTASKCHANGE-20261221 sha256:a29122f1f87e19934000a37e5d6179b011fd2e5482002441575e65348d179343 -->
Возобновление `agy-cli` с `taskChange` теперь записывает ожидающую запись в `task-changes.json` ещё под `launch.lock`, после чего `confirmStartup` переводит её в подтверждённую или удаляет при отказе запуска без удержания `launch.lock` на время ожидания `init`. Параллельная хост-проверка, снявшая снимок в окне между освобождением `launch.lock` и приходом `init`, принимает такое подтверждение или снятие и больше не бракует и не отправляет `task-changes.json` в карантин.

<!-- fragment: FLAKYTIMEOUT-20261221 sha256:352a33a1d123eded022b4df4d87a030516c8c7e4fb07674de12edf9c9fed7580 -->
Тест повторных таймаутов `codex plugin list --json` при проверке установки пака больше не зависит от реального таймаута 500 мс и стабильно проходит под высокой нагрузкой CPU.

<!-- fragment: MONO-736 sha256:33f8402e9aa19bcb317a6d1296cb9ef12ebd71f884cca7e3b6100f1c03a571f7 -->
Ревьюер, проверяющий и проверка замечаний к PR теперь получают закреплённый список `ls-tree` (`binaryObjects`: путь, режим, тип, размер и SHA-1 объекта) для всех двоичных файлов коммита без передачи их содержимого, чтобы не писать ложные замечания об отсутствии PNG и других двоичных файлов.

<!-- fragment: MONO-879 sha256:727795c2c2f13168e57c499495b2f8d9649e88481c9a91aa476bb83ca3fc3716 -->
Сбор разбора сессий (`session-audit collect`) больше не падает на длинных сессиях и больших отчётах, распознаёт три новых вида служебных записей Claude (`api-request-route`, `agent-setting`, `denial-counts`) и пишет рядом с `map.json` отчёт `collect-report.json` с прочитанными сессиями и пропущенными файлами с причиной.

<!-- fragment: MONO-880 sha256:eee2c4f4824acb949456a6c71aab4738380ede46316f08d0dac31729f71cd8cf -->
В скилл разбора сессий добавлена команда `measure --product <имя> --from <дата> --to <дата>`, которая считает пять метрик доставки и долю кэша из сырых сессий (включая `.jsonl.zst`), журналов сборщика, квитанций, записей проверки выпуска и ответов GitHub, сохраняет наблюдения для воспроизводимых повторов и формирует раздел недельного отчёта.

<!-- fragment: MONO-881 sha256:03ddf5d7b06c71d7d483ac137d3d630147acb947c244a4236765582a39c8a19a -->
Выпуск и установка пака при включённой настройке `orchestration.delivery.releaseVerification` требуют зелёную полную проверку на машине для дерева коммита (`scripts/pack-release.mjs`) и зелёный статус GitHub `mono/release-verification` даже при выключенных воротах тестировщика. Пока ключ выключен, выпуск и установка идут как раньше.

<!-- fragment: MONO-882 sha256:2af06fa8cf6384975c6f1989c1e42d645df40fdbdf60fcb41017127030bb2fbc -->
Выкатка цели `local` при включённой проверке выпуска (`orchestration.delivery.releaseVerification`) гоняет или сверяет зелёную запись полной проверки до намерения `install` (вне срока 600 с), не вызывает рецепт без неё и возвращает прежнюю сборку с остановкой, если рецепт поставил более поздний коммит без своей зелёной записи.

<!-- fragment: MONO-889 sha256:3cf91e63bc2620518998a00a3ae141b670842b3f5350ebcf8ae8401ab5e4adfc -->
Упавший живой прогон на чистой голове теперь снимает заморозку `postCleanFreeze` (исправление проходит полный круг), а перепроверка замечаний PR (`remark-check`) возвращает явный вес `P0–P3` и признак вреда (данные, деньги, безопасность, необратимость) со сведением наибольшего веса и любого вреда по группам.

<!-- fragment: MONO-933 sha256:a28790bb8cb16cc94a9dd7c4e1ae9be991f9770b49543766be899e268e15b686 -->
Большой ответ `list_comments`, который Claude Code сохраняет в файл (`<persisted-output>`), больше не блокирует навсегда помощника QA, этапы и оркестратор в Workbench: хук и обратное чтение распознают такой ответ и просят перечитать комментарии с первой страницы меньшими страницами через `limit`, а инструкции QA задают постраничное чтение заранее.

<!-- fragment: MONO-975 sha256:83bc6ee795b5608b084ba2b80a263c59e546a1b9525210b8ba042f12dd68579d -->
Зафиксирован пропуск живой пробы шкалы футболок Linear на команде Mono (включение шкалы требует ручной настройки команды в Linear); последующее внедрение оценок использует таблицу по схеме API с явной пометкой этого ограничения.

<!-- fragment: MONO-976 sha256:f3be8be74dcd2cc55f4a820a2ddef74d454a5a99e21ef8cf371e192614a8653b -->
Handoff перешёл на нарезку задач по независимым проверяемым целям (причина `цель`, потолок около 1000 строк с тестами, без лимита в три задачи) с прогнозом размера футболкой (`XS`–`XL`) в записи пакета, теле задачи и итоге, а размер проекта в Discovery больше не зависит от числа задач.

<!-- fragment: MONO-977 sha256:6771779b8bb3b332d94f655c1a78b6ae07c34bc8999dc49be9e12fda4fc95114 -->
Подсчёт размера изменений после работы переведён на единый модуль `scripts/change-size.mjs` (с учётом переименований и тестов, без lock-файлов, снимков, сгенерированного и двоичных), порог предупреждения поднят до 1000 строк («больше XL»), 50 файлов и более двух смен задачи раздельно без остановки попытки, а прогноз и факт отображаются в строке ревью и в итоговом комментарии при вливании.

<!-- fragment: MONO-978 sha256:f40d2bde5006c7b782f8f12a67f8069e04d8b3255cde2e255358900dc9e147b1 -->
Добавлена настройка шкалы оценок `linearEstimates.scale` (нужна только при другой шкале; без неё — футболки `tshirt`), раздельная запись и обратное чтение оценок Linear при нарезке и для новых задач `доводка` после QA (`dispatch.mjs --size-forecast`), а при закрытии доводки без PR — без оценки с пометкой «без прогноза, без PR». Для работы шкалы владелец вручную включает оценки футболками в настройках команд Zeni и Whispr в Linear (и в команде Mono для живой пробы; ограничение пропущенной пробы — в `scripts/fixtures/linear-estimate-probe/README.md`); откат выполняется установкой предыдущего выпуска пака.

<!-- fragment: MONO-983 sha256:a307090ccaa4a5ad25f21526780efb92940306063320a5246406d618d64539e2 -->
Проверка свежести описания Idea (`idea-gate.mjs verify` и `check --mode fresh --dump`) теперь распознаёт карточки соседних проектов по справочным чтениям `--reference-read` и карточку текущего проекта по `project.json`, поэтому номер другого проекта в описании больше не даёт ложный `stale` и не останавливает этап вопросом к владельцу.

<!-- fragment: MONO-1016 sha256:e36b1ed2ae2ab202844a613f1781ad2f38ebbb5b1c5b7c75f10b576a1a1d9a08 -->
Повреждённые файлы сессий аудита теперь участвуют в общем графе группировки и родителей без попадания в `map.json`, поэтому субагенты и дочерние процессы аудита не утекают в карту, а их resume-копии не раздваивают родителя; повреждённые и сжатые `.zst` родители Codex-форков вне окна сохраняют дедупликацию скопированных событий и попадают в `collect-report.json`.

<!-- fragment: PROCPROBE-20261221 sha256:33e3edfe7ae6a57d6703777316f2afa02a218f7f59ebeefc6338143e289c8cd2 -->
Установщик Mono на macOS теперь один раз повторяет неудачное чтение команд процессов через `python3`-зонд, чтобы разовый сбой зонда не останавливал установку статусом `waiting` («process commands unavailable»). При повторном сбое зонда или недоступности команды отдельного процесса установка по-прежнему безопасно переходит в ожидание без чтения небезопасного вывода `ps`.

## [0.75.4] - 2026-12-20

<!-- fragment: AGYINSTALL-20261220 sha256:4077d2097291e76e9075a09123951707f580b2424ccc4b806386ff162eb91cf3 -->
Mono можно поставить в Antigravity: отдельный шаг установки `--antigravity` (после Claude и Codex) или `--antigravity-only` кладёт пакет в общий каталог `agy` и Antigravity App, проверяет вход, сверяет файлы с тегом и проверяет новую сессию. Этот шаг не влияет на установку и откат Claude и Codex. Обновляется и откатывается только копия, которую поставил сам установщик; ручную копию он не трогает и объясняет, что сделать.

## [0.75.3] - 2026-12-20

<!-- fragment: AGYWORKER-20261220 sha256:85bdabf1c4c7591c10d1618922c6a8a703d6083e4bf888fc3751ddf8ce72882c -->
Оркестратор может запускать исполнителя в Antigravity (Gemini Neon) так же, как в Codex и Claude: запуск, ожидание подтверждения старта, возобновление и наблюдение за живостью работают через `agy`, а записи исполнителя в Linear засчитываются как признак жизни. Отказ на старте больше не залипает: успешный запуск снимает прежний отказ у любого исполнителя, а подтверждение старта не принимается, пока старт отклонён.

## [0.75.2] - 2026-12-20

<!-- fragment: CISHARD-20261220 sha256:1a9ce84defb2f670bfca15d9756bb3cad13375fa5837a0b90461375b24a2aa59 -->
Проверки CI на GitHub для круга ревью идут параллельно на 12 частях: круг ревью с проверками занимает около 2 минут вместо 6. Проверки CI, тесты на Mac и ревью модели в круге запускаются одновременно, а квитанция привязывается к текущему договору в момент записи.

<!-- fragment: GREPTILE-20261220 sha256:8d591f65b589d7d6814fa46bc7cf37a5810adb696b335f29ec59ce4f4d17636d -->
Ship ждёт замечаний Greptile 5 минут вместо 30. После первого чистого круга объём ревью замораживается для этой головы: новый круг открывает только опасная находка, красная проверка CI или замечание владельца, а уже закрытые замечания больше не держат круги открытыми.

<!-- fragment: REVIEWPAIR-20261220 sha256:865ec0173a84f9589fbaccd7a6d5e3b9316013b956a2e347fcaffd46efdc99e3 -->
Сужена классификация `gate-bypass` до подтверждённого проверяющим P0/P1-обхода с воспроизведением (пропуск непроверенного или падающего кода во вливание либо подделка доказательств); неподтверждённые `gate-bypass` переклассифицируются в обычные замечания и со второго круга уходят в наследники, а `data` и `security` остаются строгими. Удалены лишний зонд границ Codex и повторный проход первого круга; пара ревью по умолчанию переведена на Claude Opus → Codex.

## [0.75.1] - 2026-12-20

<!-- fragment: HOST-20261220 sha256:145bb60a4691f7319f091bbb68b33c27bffbe1b73ea4ad3825a34d63ec4e191e -->
Mono runs host checks for independent issues in parallel, with separate review slots. On macOS, ordinary rounds can combine GitHub validation with focused host tests. Releases retain full verification. Local checks can retry failed units from a report.

<!-- fragment: MONO-907 sha256:cf92700797057a78edec71354b2f46656ceebe5c1181b893386be95036860555 -->
После самообновления Linear Coding Worker запуск, продолжение и снятие попыток в Workbench работают без перезапуска службы, пока macOS подтверждает подпись живого процесса. Если подпись подтвердить не удалось, Mono останавливает команду до изменений и подсказывает, какую службу перезапустить.

<!-- fragment: MONO-913 sha256:db3ebcbb28f08e6b4f7bf92ec0223d60e6ff95abd19be364e690ba9db98691d9 -->
Установщик проверяет новую сессию по той копии Mono, которую она загрузила: Claude по событию запуска в своём профиле, Codex по пути навыка в папке кэша нужной версии. Ошибка проверки коммита называет место, обе версии и оба коммита. Профиль Claude можно оставить на прежней версии через `--remove-place`: установщик его не читает и не меняет, а позже профиль добавляется повторной установкой того же выпуска.

<!-- fragment: MONO-927 sha256:3753219253625630b7827eab76fb795b150c88dbeec60eaa45723994c9f5d0cf -->
Если связанное дерево Git потеряло файл `.git` и родительский процесс Claude недоступен, Workbench останавливает запись QA и подсказывает, что проверить. Mono сверяет обратные ссылки из зарегистрированной копии и при неоднозначном результате тоже останавливает запись.

<!-- fragment: MONO-931 sha256:a2a00a00271b0fcbd8167691f05a823b91c9f4c3864da6d794812ac97219a7f5 -->
Idea готовит комментарий утверждения только после сверки записанного брифа и проекта с ответами Linear. Для карточек других проектов команда проверяет номер, UUID и ссылку по отдельным чтениям. Если текст, код, архив или привязка расходятся, команда объясняет причину и сохраняет прежние файлы.

<!-- fragment: MONO-990 sha256:8717aaecc662194730ec739b35044ae4515f84ce1e220155d13de681cc7839c6 -->
Проверка Mono и сценарии Claude сразу объясняют, почему их нужно запускать вне Workbench. Тестировщик может публиковать отчёт после сжатия чата, когда восстановлены инструменты. Этапы и разведчики Linear проверяют порядок загрузки. Уточнены правила Research, Discovery и статусов задач этапов. Проверка Design на Codex использует архив тестового запуска и различает отсутствие и изменение файлов.

<!-- fragment: MONO-991 sha256:1c1b36564e3af9186427649ac84693223a6bfac3bdf7fa85b51d93d654e34d71 -->
При обновлении и откате Mono убирает прежний источник Codex перед добавлением нового. Установщик и проверка выпуска одинаково сверяют коммит копии и при отказе показывают место и обе версии. В очереди Mac уборка записи завершённого процесса больше не освобождает место, которое уже заняла другая проверка.

<!-- fragment: REVIEW-20261220 sha256:6c5e7f7901fafe3907ac1c50804217d12438015e12a0abeda78c6879e07fb6a1 -->
Круги строгого ревью считаются по задаче сквозь попытки на той же ветке и риске, а не сбрасываются при новой попытке. После второго круга открытые неопасные замечания переходят в обязательные последующие задачи и ворота пропускают сборку; дополнительный круг вызывает только опасная находка, указание владельца или незелёная проверка. Устаревшие замечания CI с прошлых коммитов снимаются, когда их проверка зелёная на текущей голове.

## [0.75.0] - 2026-12-16

<!-- fragment: MONO-870 sha256:feb66941f77e5a6de83a993321015e605db2c31d4a82dd102a752c258e0cb35c -->
При задержке macOS в Linear Workbench Mono один раз заново проверяет процесс. Если время истекло, сообщение укажет причину. Запуск помощника и запись в Linear не повторяются.

<!-- fragment: MONO-900 sha256:e7160db8f042ecb336435f0741c819b10fb83f013069debdc9f32262877511da -->
Mono в Linear Workbench работает на любом компьютере с копией Mono и с любым числом профилей Claude в `~/.claude` и `~/.claude-<имя>`. Профиль чата определяется по папке его настроек, имена подключений дизайна и поиска берутся из настроек профиля. Без установки чат сообщает, что Mono для Workbench на этой машине не установлен. Для перехода с 0.74.0 нужна [полная установка](UPGRADING.md#обновление-до-0750) и новые чаты.

## [0.74.0] - 2026-12-15

<!-- fragment: MONO-791 sha256:240b10b07c5be9bb6626bdc50f51c381ff02c861cc773391909bf33b1f613605 -->
Пока на хосте сохранена история PR, Ship помнит принятый автоматический вызов Greptile и сохраняет отсчёт ожидания при новых коммитах и попытках. Изменение или удаление комментария вызова не запускает вторую платную проверку. Для нового коммита её можно отдельно запросить вручную.

<!-- fragment: MONO-840 sha256:9dc4047a6e77e8ddea65bd905b0b525acddfc22c0ad45f38040b1c1bfa46b584 -->
Проверка опубликованной страницы вики считает каждый блок кода один раз. Из копий для разных размеров экрана она учитывает первый вариант `ssr-variant` в текстовом слое и пропускает остальные. Отпечаток программы обновлён.

<!-- fragment: MONO-841 sha256:b828855b66f92ac651cd78eacf830adf5f17b7ede3889462f18c494db564dbc9 -->
В новых чатах Linear Workbench оба профиля Claude выбирают роли по проверенной копии репозитория. Перед обновлением с 0.73.0 зарегистрируйте продукты вне чата и выполните общую установку для обоих профилей.

## [0.73.0] - 2026-12-14

<!-- fragment: MONO-780 sha256:2144bcc631afa8aaf8019d249aa8f4528d7643df06c606e6859878c769932fad -->
После первого чистого ревью сборщик сам решает, звать ли Greptile по запросу. Ship учитывает прежние вызовы в том же PR и показывает время ожидания в минутах.

<!-- fragment: MONO-790 sha256:b68df632fd6e8fb60786bb49ddc901421b82cd4228a89e5103129915cb6bf438 -->
В проверке AE12 ранние отказы при подготовке файлов проверяются параллельно на отдельной установленной копии. Откат, повторные попытки и восстановление по-прежнему используют общую историю Git.

<!-- fragment: MONO-797 sha256:a127347c2db13bbf9f4dcbf9d55aec84af70f2ba7b2faa33d50e7ae83529a23b -->
Проба без записи показала, что агент переносит программу вики из репозитория во Framer без изменений. Результаты сохранены в `scripts/fixtures/wiki-delivery-probe/README.md`. Саму пробу заменила рабочая программа.

<!-- fragment: MONO-798 sha256:cef64b94111f8669a96d077e55a8dfe600d6419d37472d4a80aa738b906635a6 -->
В `docs/` появились 20 страниц о Mono. Проверка сверяет числа, таблицы и списки источников с репозиторием, отмечает изменившиеся источники и отклоняет неподдерживаемую разметку.

<!-- fragment: MONO-799 sha256:29f74bf0a657a4fc205e1aa8159f9ae2f7a5c19f90412a3609b9d7e4f7c8968b -->
Программа вики превращает страницу в поля записи сайта и HTML, сохраняет блоки кода и считает элементы. При неизвестной разметке она указывает страницу с ошибкой.

<!-- fragment: MONO-800 sha256:e190d5bd4c39fa54da71cc59edb308db0c932fc737a572df216b578cf3e8b383 -->
При отдельном запуске во Framer программа проверяет свой отпечаток, читает страницы из GitHub и публикует изменения. Перед заменой она проверяет черновик и сохраняет копию для восстановления. Удалять запись можно только после подтверждения удаления файла в GitHub. Неверный порядок стартовой страницы останавливает работу. Перед первой записью программа один раз ищет служебные черновики и копии с отметкой времени в пределах десяти минут от начала проверки. Если они есть, она останавливается. Одновременные запуски могут пропустить друг друга, поэтому запускайте программу по очереди.

<!-- fragment: MONO-801 sha256:8047852c19e452f549f7e808bad4b3104603d57f99313fe2c1087e2cd7386766 -->
На опубликованных страницах программа сверяет число заголовков, таблиц, строк таблиц и блоков кода, текст первого абзаца, ячеек и блоков кода. На стартовой странице она ищет оставшиеся ссылки на записи, удалённые за этот запуск. При расхождении возможна одна повторная публикация, оставшиеся ошибки попадают в отчёт. Новые страницы добавляются в порядке чтения. Для агента автоматизации Linear есть инструкция в `scripts/wiki-sync/agent-instruction.md`.

<!-- fragment: MONO-808 sha256:310b853f15ec33d44640b1c3a97ecdb76e4f3a95a9c2c14488ca2cc5115b797e -->
Для Claude и Claude Depot в Linear Workbench появились отдельные роли Mono с разными именами, точными правами и режимом проверки только на чтение.

<!-- fragment: MONO-809 sha256:07eddc86b09f75eb27f41a20431b52cbe1a4f8781766b1fb29c2bf12ab65ba8a -->
Workbench проверяет роль, модель, усилие и цель в Linear перед работой, а после вызова сверяет результат с той же сессией.

<!-- fragment: MONO-810 sha256:cc4566fb731ded9722dc64a1f961d5ba5606489342661f45d31c7861ae00c13b -->
Установщик Mono готовит и проверяет роли обоих профилей вместе. Прерванную установку можно продолжить. При откате он удаляет только свои неизменённые файлы ролей и хуков. Перед обновлением сохраните настройки маркетплейса отдельно. Ручная смена тега может быть потеряна при откате.

## [0.72.0] - 2026-12-13

<!-- fragment: MONO-682 sha256:a45759ab0e3f6075a64d85108317c950808c50c97aaa83f36dbbb360e0576f27 -->
GitHub гоняет проверки пака частями на нескольких машинах. Итоговая проверка `validate` ждёт все части и падает, если часть красная, отменена, пропущена, отсутствует или относится к другому коммиту или плану. `node scripts/verify.mjs` по-прежнему запускает всё локально и получил `--list`, `--machine <i>/<n>` и `--collect`.

<!-- fragment: MONO-735 sha256:d7edc86d8a77d5ed203d450426d2d28b694bfcc75e386b0f90c1b28db62f337b -->
Все роли GPT по умолчанию работают на gpt-6.3-astra с прежней глубиной. Нужен Codex CLI 0.177.3 или новее. Продукт, закрепивший прежнее умолчание, может перейти на `gpt-latest` и дальше следовать за паком.

<!-- fragment: MONO-745 sha256:a42d6269448e395e4726f9343b7d531a6f6bf1c5408edd771ec547be188206e6 -->
Самые тяжёлые проверки пака разбиты по отдельным тестам на процессы. GitHub раскладывает их на 12 машин, локальный запуск на доступные ядра. Разбитая проверка падает, если её части видели разный набор тестов или какой-то тест прошёл не ровно один раз.

<!-- fragment: MONO-746 sha256:7935fe6002ba1b6ffce75e13337102ff7f8b122d8d601837e1c680a120e9b584 -->
`scripts/validate-workflow.mjs` работает именованными разделами. CI делит их на восемь процессов по весу и доказывает, что каждый раздел прошёл ровно один раз. Частичные режимы вроде `--handbook-only` не изменились.

<!-- fragment: MONO-749 sha256:086bf9ec520d9e92163fd3dd310d851638b04c2cc9900431c168f365d6c0b86a -->
Второй голос на GPT сохраняет ответ, если команда внутри его проверки завершилась с ненулевым кодом, например пустой поиск. Незавершённые команды и сломанные инструменты по-прежнему отклоняются. Проверка определения агента называет недостающий `--definition` или шаблон пака без модели и глубины вместо ошибки пути.

<!-- fragment: MONO-753 sha256:845f2b5ace1177357d1903417bd3c025022d2746d54e86b47c3b35f48bc2b1e1 -->
`deploy.mjs merge` после вливания читает проверку `validate` на main раз в 5 секунд вместо 30, поэтому зелёный main виден через секунды. Предел 8 минут и защита вливания не изменились.

<!-- fragment: MONO-754 sha256:1c5cae8d364bf57403796181349b4d84247234271bf6adb264c6b5106eac9aa3 -->
Тесты вливания копируют общий репозиторий-заготовку и отвечают на запросы о процессах без отдельного запуска Node.

<!-- fragment: MONO-755 sha256:b0e21d0de9f0fd3f4d4cfac6cc8c867aaaf5fc5871db765b83bd7cfce0fd1413 -->
Двенадцать частей проверки идут на стандартных машинах GitHub Ubuntu ARM64, тесты песочницы Linux обязательны в CI.

<!-- fragment: MONO-757 sha256:50c6e79bb8948bbbfabf9c2f35d03b3efdbc2f5bfce83165f95a229a79bec3ed -->
Исходное и переписанное дерево документов проверяются отдельно, проверки потребителей моделей не зависят от изменений правил, каждая заготовка сборщика идёт отдельным тестом.

<!-- fragment: MONO-758 sha256:af4d42e04b24b38616e96c41cdbeb7f78f6c4634c1489b3e7fd5eb9806fc194b -->
Заготовки выкатки поднимают поддельные ответы GitHub и Vercel один раз на процесс, сохраняя отдельный вызов CLI на каждый запрос.

<!-- fragment: MONO-760 sha256:19d7c3c63cac7136fa0c58edcefb061b9c6c38a1219c4adbeca3cd54c4f33f49 -->
Тесты установленного Ship и исполнителя начинают с настоящей собранной квитанции и запускаются независимо.

<!-- fragment: MONO-761 sha256:a370081feb628c6d4333f4fd377b94f4bb5413ff571bd9d2461254e85941aeae -->
Тесты установки Claude и пака используют лёгкие заготовки данных о процессах, сохраняя проверки процессов и групп.

<!-- fragment: MONO-762 sha256:3cab3ad6b37562e2def9b0e631c6203a9516298ed3ca84aba02e8c14c41eb790 -->
CI распределяет части тестов по измеренному времени и запускает до трёх групп на машину.

<!-- fragment: MONO-763 sha256:bef330d1139ff3e7c18c543f7e3121a944e42ea2c4707483d172a9b597d6f5df -->
Проверка берёт закешированный на машине Node 22 после проверки полноты, версии и архитектуры; без кеша работает закреплённая установка.

<!-- fragment: MONO-764 sha256:53f3a61feceed0460c6da3f25a0be830974f862a0bdecd4f1cb25d6a23e015a6 -->
Каждое дерево AE6 прогоняет восемь случаев хуков помощника один раз и сверяет результаты при каждом изменении документа.

<!-- fragment: MONO-766 sha256:60905a64c93e561506a78865407547f105ae1c658dcf0406fa6067e5e163801a -->
Тест замены пака ждёт, пока запись отзыва закроет результат, прежде чем его читать.

<!-- fragment: MONO-767 sha256:418d74be15fe7459ef5c6f126e15908701ee980394b6be08da1bcb00cbd4f5af -->
Тесты запуска наблюдателя и оркестратора читают данные о процессах без отдельного запуска Node на каждый ответ.

<!-- fragment: MONO-769 sha256:615b7a56095e0ee860fc6f0864dd03c67a067155ca016ea480c5e4a1ccf710a6 -->
Проверка оставляет запас для вложенных тестовых процессов на самых загруженных машинах и делит сценарии наблюдателя на две части.

<!-- fragment: MONO-770 sha256:474ea259ef32da1a90c17540476fc1eb6fbd91137d435650e7948357ab40ce46 -->
Итоговая проверка опрашивает чаще, когда заканчиваются последние части, в пределах прежнего бюджета запросов GitHub.

<!-- fragment: MONO-773 sha256:f0c3e9e3aba80cb0c54c1473eba8fed1adbe2d256ec25ef9e6976dce67e7856d -->
Сценарии установленного оркестратора запускаются независимо, тесты ревью разделены на семь частей с отчётами покрытия.

<!-- fragment: MONO-774 sha256:4e09f58d6e708dd74b42a385d521baa9ff7f4eaca6e2295352fcdc3897d6915f -->
Независимые заготовки гейтов и вливания идут параллельно в отдельных папках состояния, каждый отчёт части проверяется.

<!-- fragment: MONO-775 sha256:35fb504eccbbd0fd47490dcb46e982795c8343eacfe9fcf6e2131d030912989d -->
Заготовки выкатки и Ship готовят адрес сокета один раз, сохраняя отдельные процессы команд и запасной путь.

<!-- fragment: MONO-776 sha256:3848efbc4abf4f4e94b363f3d58e3f32fc20ec4fbb7df75a409ad157084503f3 -->
Тесты установки, проверки Codex и наблюдателя разнесены на большее число процессов на тех же машинах, веса обновлены по времени GitHub.

<!-- fragment: MONO-778 sha256:1540e25030fadca69340901b161f6c2dc2d5dcfde00256fd8673aaa2751ecb63 -->
Проверка сверяет закешированный Node 22, пока Git забирает код; установка Node остаётся запасным путём.

<!-- fragment: MONO-781 sha256:8896795b02ddb5b03fd29d944097f8b805e859375b20a0bb669f540150772737 -->
Группы тестов, запускающие несколько процессов Node, раскладываются на машины со свободной ёмкостью.

<!-- fragment: MONO-783 sha256:b2cfb5f9b2325af7ba4064a1592a87adb46e8416feaf173509092841b0d6e5e6 -->
Запуски тестировщика, места симулятора и сценарии исполнителя Claude разбиты на более короткие группы, тесты параллельности остались целыми.

<!-- fragment: MONO-786 sha256:d8bce9503bc235d3944efee62ef25f9475c7b88dc4477e52ac828973900cb586 -->
Все 88 проверок распределены по 12 машинам по измеренному времени PR и main.

<!-- fragment: MONO-788 sha256:933939396b807c06514f2e12e172434a0d4419beb9f4edb855a77fba73b6c47e -->
Выгрузка для ревью кода читает мелкие закреплённые объекты Git пачками, проверяет каждый и по-прежнему пишет большие файлы прямо на диск.

## [0.71.1] - 2026-12-12

<!-- fragment: MONO-710 sha256:563429a10fa4f0fb7728b863100f201c001ff6408beda74b66d9a056cd7d5864 -->
Собственные настройки Mono переведены на текущий вид файла. Обычный и сложный
исполнители и второй голос GPT работают на gpt-6.3-astra. Greptile по вызову
отмечен как обслуживающий внешних пользователей без Security Review.

<!-- fragment: MONO-733 sha256:3777d69d081d32099c211cd02f0dcb1c17a356e03dc7159bd55cbe0cd3ed7019 -->
Ревьюер кода Mono работает на gpt-6.3-astra. В собственных настройках Mono
не осталось моделей GPT ниже 6.3.

<!-- fragment: MONO-741 sha256:05535123b422b0045987d7d13ac0c1429b4d6b78913db6bbb6212490deae9c8e -->
Таблица процессов читается, когда системный процесс работает с отрицательным
uid, например `nobody` (-2) на macOS. Такая строка больше не останавливает
сборщик проверок.

## [0.71.0] - 2026-12-12

<!-- fragment: MONO-708 sha256:20993036b4f2f694106cd6de6c8f7dc7ef59b612da773de39acd3dbbc0457c67 -->
Задание тестировщика на GPT и таймаут процесса Codex получают одинаковый
остаток времени прохода, рассчитанный после рецепта и проверки списка моделей.

<!-- fragment: MONO-722 sha256:0109d33d1f22cc14c7d6ba1874116629ea0379a8303815b702933fc966b762ef -->
При остановке помощника Claude Code или Codex журнал называет сигнал.
Диагностический журнал исполнителя Claude также записывает сигнал.

<!-- fragment: MONO-723 sha256:c420c940a063cf968a321f6561bef464b6983e0f7c4a6a72ca5f2fbbe00e4887 -->
Сверка Paper показывает расхождение токена у текста без пары, даже если
тот же токен подтверждён значением у другого текста.

<!-- fragment: MONO-729 sha256:9dde807155a9db92e9cbc1520b6dfe2101eb71df38041b62e3de1cc8e94437b5 -->
Проверка настроек и запуски принимают модели из встроенного списка и живого
списка аккаунта Codex. Если модель есть в обоих списках, допустимые глубины
проверяются по живому списку.

## [0.70.0] - 2026-12-12

<!-- fragment: MONO-597 sha256:3e603822638a1d7d05f8f0face874c3ba1ce85ba2bb5d7ee62666dd19a806ddf -->
В самом Mono Greptile запускается по вызову. Автоматические ревью отключены.

<!-- fragment: MONO-656 sha256:a0a098d40cdf56ecd0986955ed2515dc4ffa536899bb07d7e629cb232449a83f -->
При сверке экранов Paper объектный токен, используемый только группами, подтверждается, если в
сборке есть равный безымянный объект разметки. Изменённые и отсутствующие значения по-прежнему
задерживают вливание.

<!-- fragment: MONO-657 sha256:25619b8bb3984f4323917d480f305f24bbc7d6930fd6af11b7584530cede7b40 -->
Допуск QA на Claude под оркестратором требует итоговой сверки модели того же помощника по
журналу с полным отчётом. Повторная сверка снимает подтверждение до нового обратного чтения
публикации.

<!-- fragment: MONO-660 sha256:7928f47cb280d51839afeaed5782ee13b4462a4b211d4a9e8888906e0d9bc591 -->
При снятии попытки Mono пропускает группы ревьюера, все живые процессы которых доказанно чужие.
Для процессов, которые задерживают снятие, Mono показывает PID, время старта и команду. Для
закрытых ролей фиксируется время наблюдения пустой группы.

<!-- fragment: MONO-662 sha256:51722729bdf06f0f30b4f256d2179863586bbde1a4545d38e1298b8a18c011b4 -->
Проверка на машине восстанавливает свою квитанцию головы и сохранённые режимы папок. Изменённая,
пропавшая или новая чужая квитанция головы проваливает проверку. Изменённая или новая копия
чужой квитанции, если она сохранилась, уходит в карантин. Preflight и Ship берут итог ревью из
истории закреплённого сбора.

<!-- fragment: MONO-667 sha256:15e27fe86699123d9137ec81faee8074c525c60ff68b3391d3a0f2bf3a0c0218 -->
Проверка допуска к установке на macOS пропускает системные процессы других пользователей с
нечитаемой командой. После таймаута списка плагинов Codex Mono повторяет запрос один раз. Для
соседнего корня без `control.json` проверка объясняет, как восстановить допуск.

<!-- fragment: MONO-669 sha256:fc1c4a304f4293ce86a724ace93d71d709fb9d6e82adccabee97eb07013cbfbd -->
Тестировщик на GPT и Claude под оркестратором сам публикует сохранённый отчёт, сертификат и
главное видео в Linear. Оркестратор сверяет публикацию перед допуском. При сбое тестировщик
продолжает с недостающих записей.

<!-- fragment: MONO-673 sha256:45b364704ebbb55d3070bd2c601ba3236db2597137d31f8eef70283dfbdb2621 -->
Перед вливанием Mono перечитывает замечания к проверенной версии PR. Открытые замечания
задерживают вливание. При сбое чтения Mono сообщает причину и ждёт повторного запуска.

<!-- fragment: MONO-684 sha256:fb5ff0b0e96f78e7053a2210ac606e14c51020913c8ff8ed69c4ee6c80c03f7d -->
В заданиях доставки показываются начало в UTC, прошедшее время, попытка и круг. В заданиях
помощников доступны время и номер прохода в зависимости от роли. Из окон доказательств,
подтверждения и тишины Ship вычитается сон машины по журналу питания. При недоступном журнале
Mono сообщает, что использует календарное время.

<!-- fragment: MONO-685 sha256:86da392f3c3821a7cbedf90272093d792841170b6614f3685c3fcf1a3b4460e8 -->
Источником делегированной мелкой починки может быть неопасное замечание, отмеченное в ревью для
задачи-наследницы. Квитанция названной попытки должна подтверждать ключ замечания, его заголовок
и файл.

<!-- fragment: MONO-703 sha256:913b5dc0d585cd7306d02e3d3424bce1f1222bf7e273b93c19166432ec4b3928 -->
Запуск переиспользует байты манифеста, уже присутствующие и в базе запуска, и во влитой голове
задачи. Справочник перечисляет записи оркестратора в задаче и сроки проверки процесса и журнала
во время ожидания.

<!-- fragment: MONO-711 sha256:eea62f97ce2e1ee6f249885c2455e4658757ab956fbf4f354250130751e2b5ff -->
Настройки отклоняют явный выбор GPT для этапов и разведчика, а также GPT QA для web и mobile с
причиной «вынесено в отдельный проект». Перепись проверяет и ранее сохранённые выборы. При
отказе оба файла остаются прежними. Для GPT QA с рецептом только в реестре пак просит перенести
терминальный рецепт в конфиг продукта и влить его в main.

## [0.69.0] - 2026-12-11

<!-- fragment: MONO-496 sha256:b8ae02e8beb9ca6573ed04b6f579d1ccab82877c5eb0722867fc12edb365cf92 -->
Стенд этапов сверяет ссылку на проект с идентификатором проекта прогона. Метки по ID сверяются по исходным страницам меток команды и пространства Linear или по чтению этапа перед записью.

<!-- fragment: MONO-618 sha256:9ab0e2f5ba0b3290ad987db2092cf0175ef025f03416f058635c2547b4ce761d -->
Исполнитель Codex получает инструменты из общего списка продукта и запускает браузер с изолированным профилем. По просьбе владельца инструмент можно добавить на одну попытку вместе с её продолжениями.

<!-- fragment: MONO-668 sha256:fb8cc7de6051925741a474fc0b8c30ef758749a31e6c25f5cf2ffe9e6d53e3d0 -->
Когда в одном корне оркестратора идёт проверка на машине, сборы других попыток ждут. При завершении проверки Mono восстанавливает доступ владельца к защищённым файлам, возвращает изменённые квитанции из снимка и помещает новые квитанции в карантин. Если часть данных всё ещё нельзя прочитать или восстановить, проверка завершается ошибкой и остаётся открытой для восстановления. Квитанции с одинаковым идентификатором сбора различаются по закреплениям попыток.

Если недоступная квитанция для коммита относится только к другой попытке по истории того же каталога доказательств, она перестаёт блокировать проверку на машине и редакционные изменения задачи. Если квитанция снова читается, проверка сверяет её со снимком истории побайтово. При редакционном изменении задачи Mono берёт квитанции из истории и проверяет соответствующую изменяемую копию на расхождения.

Ворота и сборщик сохраняют исходный снимок проверки в памяти. Изменение файла состояния проверки вызывает отказ. Mono восстанавливает защищённые данные из исходного снимка.

Песочница операционной системы ограничивает запись команды путями из справочника. Снимок защищает историю квитанций и файлы управления попытками, которые он охватывает.

<!-- fragment: MONO-676 sha256:e84c115960b195f102af039d64508c2d7601fff4b85460aff7d915cfe2f0c29d -->
Если Ship стал зелёным во время проверки другой попытки на машине, наблюдатель сообщает о готовности к выкладке после записи истории Ship. Поздние замечания отсчитываются от исходной публикации.

<!-- fragment: MONO-677 sha256:03eca367841aaa5ce4e76247fb3ba4b0c7efde24fce870eb942b364dafd16056 -->
- Mono восстанавливает прерванную публикацию ответа на позднее замечание в PR без повторной отправки уже опубликованного ответа. Сторож учитывает сбои Codex до старта потока и останавливает попытку при повторе той же причины без прогресса.

<!-- fragment: MONO-678 sha256:9f78ce063cbf81a63326e5743a011dc357ed7c96466f711ec83356891a1ce258 -->
- При повторных сбоях исполнителя Mono учитывает как прогресс записи через коннектор Claude, подтверждённые обратным чтением, и распознаёт чтение задачи по UUID при совпадении её ключа. Уточнены предупреждения о ревью и ожидании доказательств. Тест подтверждает, что превышение бюджета чтения даёт предупреждение без отказа проверки.

<!-- fragment: MONO-680 sha256:53c477b019c45d6eec90dc9a0de070ad4340d6abfcf833e2bc6988c093693f2a -->
Исполнитель, агент этапа и тестировщик могут отметить сбой среды в отчёте и продолжить работу. Оркестратор записывает отметки в журнал и раз в неделю показывает повторяющиеся проблемы и их число.

<!-- fragment: MONO-681 sha256:226cb54ad72465088c031fd1c7f6bf0b4de1cc447eaa08005b8f7e730bbf195a -->
Оркестратор может утверждать мелкие починки из подтверждённых отчётов тестировщика по разрешению владельца и перечисляет их в утреннем отчёте. Встречная проверка утверждения занимает до двух кругов.

<!-- fragment: MONO-683 sha256:9c6b35a81e2b4b3638d7ef8aba260c7c848124f4d8ca61baf668ce6a5136bdb1 -->
Исполнитель Claude получает общий список инструментов продукта, веб-поиск по подписке и браузер с изолированным профилем. Запуск называет отсутствующие подключения и останавливается до регистрации попытки, если найденный сервер не подключился или появился чужой.

<!-- fragment: MONO-691 sha256:b1a42cabb2c1fb6bce502228baa2894285b9c3c67e230ad2fd6728c981d84d11 -->
- С флагом `--live-run` ревью может идти одновременно с живым прогоном основного сценария на машине оркестратора. Ship ждёт записанный результат на текущем коммите.

<!-- fragment: MONO-692 sha256:576adeac93cc85e6581b7004ecf3a2517675406aa5b2cb890ad4ec2a00117ea0 -->
- Свежее согласие владельца перекрывает более раннее утверждение мелкой починки оркестратором. Подтверждённый блок QA годится как основание для мелкой починки и в комментарии с другими примерами. Новый ответ на позднее замечание в PR может заменить прежний, если установлено, что прежний ответ не был отправлен, а замечание изменилось или удалено. Справочник отделяет встречную проверку утверждения от ревью пакета перед записью. Тест отложенного сообщения Ship дожидается завершения прохода сторожа.

## [0.68.1] - 2026-12-10

<!-- fragment: MONO-688 sha256:e1f4939e33712d556560b24414ad0be424566c4e974d3098d1eb666e57df84be -->
- Проверка на машине и шаги полной проверки Mono больше не наследуют служебные пути работающего оркестратора и идентификатор попытки.

## [0.68.0] - 2026-12-10

<!-- fragment: MONO-623 sha256:36fcd7fc5fb3d45c700aa746aae3c1899820a76b9ecfe8c00154374ff3e64873 -->
- После двух строгих кругов незакрытые замечания вызывают предупреждение. По открытым замечаниям, которые допускают вливание, обязательны задачи-наследники. Открытые `gate-bypass`, `security` и `data` требуют исправления и нового круга в той же попытке. Красные проверки и незакрытые поздние замечания к PR по-прежнему блокируют вливание.
- Оркестратор сохраняет подтверждённые ответы на поздние замечания рядом с пинами попытки. Опасное замечание требует проверенного исправления и ответа с SHA зелёной головы Ship.
- После смерти исполнителя оркестратор продолжает ту же попытку по времени сторожа. Повтор той же причины без прогресса останавливает попытку для решения оркестратора. Порог числа попыток, просроченные окна доказательств, подтверждения и чтения, застой ревью или QA и перерасход бюджета чтения дают предупреждения.

<!-- fragment: MONO-663 sha256:21d6f91c12072794ed680fa013b2ccc668ed90d392a7b11edb7da0ac87155c65 -->
- Полная проверка на машине выполняется в песочнице записи операционной системы. До перехода продукта с такой проверкой на новую версию его полная проверка должна пройти в песочнице. Продуктам на SwiftPM нужны `swift --disable-sandbox` внутри песочницы и шаблон `mktemp` внутри `TMPDIR`. Путь Linux ещё не проверен в живой доставке.

## [0.67.0] - 2026-12-09

<!-- fragment: MONO-583 sha256:36bc3e1930a07600d5086059618fc5b45ca7589d5ac501b47f50859da5448133 -->
- Ревьюер кода и проверяющий могут работать на моделях одной семьи. При сохранении Mono предупреждает об этом, а в отчёте пишет «одна семья». Подмена модели останавливает ревью.
- Второе мнение запускается на модели роли `second-voice` в свежей сессии. При совпадении семьи с автором заключение получает пометку «противовес той же семьи». Блокер или отсутствие заключения останавливают утверждение оркестратором и обязательную запись пакета. После блокера нужно новое `approve` на исправленной версии.

<!-- fragment: MONO-584 sha256:1be033833ecc105d6891cf8812735ed04229c2199551843d06625b9e59992e32 -->
- Если транспорт не задан явно, Mono выбирает Codex или Claude по семье роли обычного или сложного исполнителя. Проверка настроек проверяет оба транспорта, если их используют разные роли. Противоречие явно заданного транспорта и выбранной семьи отображается как ошибка для затронутого исполнителя и блокирует новую попытку. Начатые попытки сохраняют закрепления запуска.

<!-- fragment: MONO-585 sha256:e48f66027ba463f1d4476e573394352d2150fa48bb5d9be096ffbac7c44a214d -->
- `qa.mjs launch-gpt` запускает терминального тестировщика на модели и усилии роли `qa`. Пак записывает рецепт main на хосте, Codex проверяет собранные результаты, оркестратор публикует отчёт и запись через действующие ворота QA.
- Пак завершает группу процессов терминального рецепта и отклоняет отчёт GPT, если в ходе остались незавершённые команды.

<!-- fragment: MONO-639 sha256:5c47fc7cf891c6119f26b4d0949df918a668a31664f41e6e1643b67a7e9e7bbf -->
- QA сопоставляет тексты Paper и сборки по содержимому, включая текст из свойств компонентов. Расхождения в стилях сопоставленного текста могут блокировать вливание по действующим правилам сверки.

<!-- fragment: MONO-641 sha256:a4773ca245f8ca459ae95828cb42da011ea234500d1999fdea632b4b97a2849b -->
- Ручная проверка сертификата QA вычисляет недостающие отпечатки снимков в памяти. При сохранении отчёта хост закрепляет отпечатки для закрытия прохода и допуска к вливанию.

<!-- fragment: MONO-644 sha256:23c292c9751535ff70c0bd3592d20c6e589787ee41164e122073bbc484e8723f -->
- Второе мнение в Codex запускается с выключенными помощниками, как ревьюер кода. При вызове помощника Mono отклоняет заключение и останавливает утверждение оркестратором и обязательную запись пакета до успешной повторной проверки.

<!-- fragment: MONO-645 sha256:589cd5ce4ab68348b239f46960dba02052ef49a27eed5b048667e242dc5335a9 -->
- Чтобы сохранить изменение роли исполнителя или транспорта, нужно устранить все их противоречия. При сохранении других ролей Mono предупреждает о существующем конфликте, а при запуске показывает ошибку для затронутого исполнителя.

<!-- fragment: MONO-646 sha256:d8bb5a356680ef153bd11b54f2e362605c3b7fe3690839b05bc8771feb4db9f9 -->
- Новая попытка останавливается, если явно заданный транспорт противоречит выбранной семье роли. Ошибка называет роль, модель и транспорт. Совместимый маршрут применяет усилие из настроек, а начатая попытка сохраняет закреплённый маршрут.

<!-- fragment: MONO-647 sha256:0b72fad9a77f32c0c4cfc4dc02c92003839b97d1fa9c749ed2265fcf65735b25 -->
- После проверенной установки оркестратор публикует «Выкладку» по каждой вошедшей задаче с определённым проектом. При повторе он использует найденную публикацию. Комментарий к задаче выпуска содержит исход по каждой задаче, кроме самой задачи выпуска.

<!-- fragment: MONO-649 sha256:e56f7707f8dab1bf017559ccfc41e0ef0f3f9e5810e3c7f11558188e91cb0001 -->
- Уточнили в справочнике, как Mono отмечает совпадение семей у ревьюера и проверяющего кода и у автора и второго мнения.
- Тест публикации Greptile получает отдельное имя репозитория на каждый запуск, чтобы параллельные проверки не делили блокировку.

<!-- fragment: MONO-650 sha256:b7c057b24e99790911726564cfa03aa147007c599b5c8484b14390d691f94700 -->
- Для допуска новых проходов к вливанию и выпуску QA требует подтверждённую публикацию в Linear. Подтверждение связывает запуск, сохранённый отчёт, сертификат и главное видео, если оно требуется. Завершённые проходы, попавшие в снимок при установке, сохраняют свой итог.
- Deploy перепроверяет QA перед новым действием выпуска, включая повтор установки и первую выкладку после отката. Это касается и открытых запусков Deploy со старой версии. Откат и подтверждение уже выполненных действий доступны.
- Установщик из проверенной копии тега проверяет допуск выпуска до замены версий. Продукты с рецептом QA и включённым `qa.beforeMerge` передают ключ задачи выпуска. Откат доступен без допуска QA.

<!-- fragment: MONO-651 sha256:d1e9e2bf774bd3d5a1d8b96671815ac7ceb8cb93b374191a48de702a1da498f9 -->
- Тестировщик на Claude под оркестратором запускается на модели и усилии роли `qa`. Mono проверяет модель по записи помощника, а оркестратор публикует итог с главным видео. В сессии владельца расхождение модели или усилия останавливает проход с подсказкой.

<!-- fragment: MONO-666 sha256:7f22d1838f7b7d42851ac3d718279ef21aa31c845ea6f6660b00d2792ec713a8 -->
- На macOS тестировщик GPT завершает остановку терминального рецепта, если система отвечает `EPERM`, а в группе остались только зомби или она пуста. Если в группе ещё есть живой процесс, ошибка указывает номер группы.
- Справка `spawn.mjs --help` описывает выбор транспорта по конфигу и модели и перечисляет роли каждого транспорта.

## [0.66.0] - 2026-12-06

<!-- fragment: MONO-610 sha256:6847d2dcf93b2244b3be570cd9f01f06c1a465d75e1b00ecffd58656c7dc024a -->
- MONO-610: Design готовит рабочий файл и песочницу части, переносит утверждённые
  экраны на места прежних и сохраняет PNG с составом из рабочего файла.
  При отмене Design сверяет прежний вид и места экранов перед восстановлением.

<!-- fragment: MONO-611 sha256:57d396b1cb2ee2eb6387095eb7ab3e0856eae27d935b26740c1ccd4d74fe2864 -->
- MONO-611: Справки Design описывают работу с библиотеками, перенос и снятие
  состава для Figma, Wonder и Paper с учётом возможностей каждого инструмента.
  При работе в Figma Design проверяет тариф до рисования. Для Wonder описаны
  обновление библиотек на месте, ручная сборка компонентов по коду и проверенный
  путь сохранения PNG в Codex. В Figma проверены импорт компонента
  опубликованной библиотеки и перенос между страницами.

<!-- fragment: MONO-612 sha256:3c43c7e2e6a5c42530d7cb118be690ca05c38925864f3745f93c20016c85e41c -->
- MONO-612: Ранняя сверка и итоговый QA проверяют состав и вид утверждённых
  экранов. Видимое отличие держит вливание, шум остаётся в отчёте. Принятые
  отличия учитываются на новых сборках и в доводке. После двух кругов сверки экрана
  исход выбирает оркестратор или владелец.

<!-- fragment: MONO-615 sha256:0161209b5416fea325a1409d439b4843f8dab0714c369bd78e783e0e000b5156 -->
- MONO-615: Одноразовая проба проверяет доступность каналов сообщений и платежей
  при текущих и предложенных правах ролей Mono.

<!-- fragment: MONO-616 sha256:c6a41816f35039c4fe841d6805087efb24f0fbffc60103e403984cec68832e7f -->
- MONO-616: Одноразовая проба судьи в Claude Code проверяет доступные каналы до
  передачи задания и сохраняет образцы результатов по сценариям.

<!-- fragment: MONO-617 sha256:c5429cca79ea3c30bc8770b5a8a351a2ba0651e66aa430790ffa0478b5f06c26 -->
- MONO-617: Одноразовая проба судьи в Codex охватывает старт, возобновление,
  вызовы инструментов, запуск исполнителя и ревьюера, а также сбой самого судьи.

<!-- fragment: MONO-632 sha256:ffc2f1d6f03adb4414600f27571c5a600152c9340eabd9e834a4eaf397388f33 -->
- MONO-632: Ship оставляет PR в черновике, если перед выходом из него обнаруживает в PR другой коммит, и сообщает оба SHA.

<!-- fragment: MONO-642 sha256:104c7cc4e4a5bf2cf1ec105a319aeac0119fe110896729c49dcacb45897f2601 -->
- MONO-642: Делегированные этапы и разведчики используют модель и усилие из
  настроек. Перед вызовом Mono проверяет модель и вход, после запуска сверяет
  модель и записанное усилие. Устаревшее определение требует пересборки и новой
  сессии. Недоступная модель, неподтверждённый вход и невыпущенный вид
  разведчика останавливают вызов.
- Кодовый CLI-разведчик читает историю Git и ищет PR без терминала. Ошибка
  инструмента останавливает разведчика. В Codex проверяется ход помощника,
  включая незавершённые команды и прямые вызовы MCP и веба без результата.
  Отдельная команда поиска без совпадений проходит при коде 0.

## [0.65.0] - 2026-12-05

<!-- fragment: MONO-596 sha256:5871a1b3f288e414e44079d8eabd66cbb3e3fd23f0e751f019d503545f38d2b2 -->
- В режиме по вызову Ship вызывает Greptile по решению ведущего, ждёт ответ для SHA вызова и указывает число вызовов в сертификате Ship. Проверка безопасности Greptile носит рекомендательный характер.

<!-- fragment: MONO-608 sha256:84fce41fe4ad967494402d6325eda17414feca3d5446c760ed119eeee14cf49d -->
- Рабочий файл и песочница каждой части продукта хранятся в настройках Mono. Design переносит старые ссылки из памяти один раз и удаляет их после проверки сохранённых значений.

<!-- fragment: MONO-628 sha256:9d247d045142b1912451938d7b012293d807871ec497fa804f68a5d727d6c82c -->
- MONO-628: ручные строки в журнале больше не прерывают запись вливания или закрытие установки. Повтор после сбоя добавляет недостающую строку один раз и сохраняет ручные записи.

<!-- fragment: MONO-629 sha256:5d9d33f0ed870cae22a7bbd8d84de490a2888704e68ed900239aa664fe38f847 -->
- MONO-629: оркестратор может отметить последнее активное уточнение задачи как редакционное. Если его ещё не проверяли в ревью, чистая квитанция для прежнего набора обязательств снова действует на той же голове и закреплённой базе.

## [0.64.0] - 2026-12-05

<!-- fragment: MONO-579 sha256:c35166d799df5af153bce650fe9b34403c419d8e8560b29902ba68a30e8eac9a -->
- MONO-579: добавлена повторяемая проба прав GPT для этапа и трёх видов разведчиков, включая продолжение разговора и проверку свежести журнала процесса.

<!-- fragment: MONO-580 sha256:7437e363577e2b8db582c740ef5aaed592b28915889e7c794dfcb6d6459af5e7 -->
- MONO-580: настройки показывают модели шести этапов, для которых по умолчанию используется Claude. Маршруты Claude и GPT собраны в одном файле умолчаний. Прежние настройки маршрутов и закреплённые маршруты остаются читаемыми.

<!-- fragment: MONO-581 sha256:de6fe5c2476deb43e397ce3ac14d6be1f5ccc994d1f7d454e502eb4e0b5b5708 -->
- MONO-581: Mono проверяет изменённые маршруты моделей до сохранения через `choose` и `apply`. При старте этапа ошибки проверки показываются, этап продолжается. До MONO-584 изменённые выборы для `worker-default` и `worker-complex` должны совпадать по семье модели с транспортом исполнителя. Явный выбор GPT для этапов и разведчиков закрыт.

<!-- fragment: MONO-595 sha256:38218f87262da084637fdb05c267ad0272eda7311d22ad12289b5cac5e32e6d8 -->
- MONO-595: выбор Greptile хранится в `orchestration.ship.greptile`. В этом выпуске доступны режимы `none` и `own`. В режиме `none` Ship пропускает ожидание и вызов Greptile. Вопрос о выборе режима пока скрыт.

<!-- fragment: MONO-607 sha256:a188b10a1b61f17aef402a1549a3964e41de21f0a97dc3cf0a96fe46ded0fd33 -->
- MONO-607: в справке Wonder записали проверенный способ пересобрать экран на прежнем месте, сохранить старый на Archive и снять PNG с составом для сверки.

<!-- fragment: MONO-609 sha256:ac6f5b18851fb277723dea2587df9e7b097f5bc3add8e991078dda77366b623c -->
- MONO-609: JSON состава экрана учитывается вместе с PNG при расчёте отпечатка утверждённого дизайна и попадает в снимок задачи. У старых папок с одними PNG отпечаток прежний.

<!-- fragment: MONO-627 sha256:27b361571b485e0db6d551a47940310950a7faaf77ebe9ae5e7c024b1894cf96 -->
- MONO-627: исполнитель Codex при запуске и продолжении получает только серверы MCP из разрешённого списка. Продукт может дополнить или заменить список, при этом Linear остаётся в нём. Пак применяет ограничения флагами конкретного запуска.

## [0.63.0] - 2026-12-04

<!-- fragment: MONO-572 sha256:12a8c68e92929ff1fccdf9d44d0ab7ff85a8cb4ca09096425be0556eb7f76706 -->
Исполнитель на Claude теперь ведёт задачу наравне с Codex: сам пишет комментарии и статусы своей задачи в Linear и читает их обратно. До регистрации попытки запуск выбирает сервер `linear` пользователя в Claude Code или коннектор «claude.ai Linear»; если нет ни того ни другого, запуск отказывает с понятной причиной, попытка не тратится. Исполнитель видит только этот сервер и только шесть инструментов: чтение задачи, комментариев и статусов, `save_comment` и `save_issue`. Остальные коннекторы, веб и хуки по-прежнему закрыты, проверка старта сверяет сервер и шесть нужных инструментов. Новый инструмент Linear не ломает старт: вызвать его исполнитель не может, режим прав отклоняет вызов. Транспорт исполнителя, который на этом компьютере не может вести задачу, отклоняется при сохранении настроек и называется в проверке настроек, а не при первом запуске.

<!-- fragment: MONO-577 sha256:2ad066e088c30afec9587417d26aa5f050b239272491699d82a1a0727ab0367d -->
Исполнитель на Claude больше не теряет попытку на привычке дописывать к команде проверки `echo "exit=$?"`: такую строку Claude Code в режиме dontAsk отклоняет даже в песочнице. Теперь исполнитель не печатает код выхода отдельной командой, отклонённую команду один раз повторяет дословно в простом виде и останавливается только на повторном отказе нужной команды, называя её в отчёте, а не «все команды». Запуск отказывает до регистрации попытки, если рабочая копия или другая папка для записи лежит во временной папке Claude (например `/private/tmp/claude-501`), куда песочница исполнителя писать не может; попытка не тратится.

## [0.62.0] - 2026-12-04

<!-- fragment: MONO-558 sha256:3acf8a78489f92d7a25b43b890b61a167d71d33ae7b7bb42020383c42ca43974 -->
Записи этапов начинаются с фразы для человека. Idea, PRD, Design, Tech Evaluation, пакет, старт, согласие наперёд и инициатива пишутся в две зоны: сверху что утверждено и нужно ли что-то от владельца, на виду строки решения, снимок идеи, страница техлида или пакет, последним свёрнутый блок «Для агента» с машинными строками. `idea-gate.mjs record` собирает запись Idea целиком вместе со строками решения из файла `--decision` (без него, для сессий на прежних шагах, запись выходит без этих строк); этап публикует её без правок. Проверка записи техлида принимает страницу до и после машинной строки. Текст машинных строк прежний, старые записи действительны.

<!-- fragment: MONO-559 sha256:b5f2a2c1912761ce95fa8e680925c29f9577c9d2330605611091cff17c2291ed -->
Комментарий исполнителя о завершении, сертификаты Preflight и Ship и комментарий закрытия выкладки начинаются с фразы для человека: что случилось и нужно ли что-то от владельца. Служебные поля (`phase_result=`, `head=`, `worktree=`, команды, ядро сертификата) уходят в свёрнутый блок «Для агента» в конце. Проверка сертификата Ship читает поля как раньше и принимает старые блоки без свёртки; сертификат QA не меняется.

<!-- fragment: MONO-560 sha256:6908f3bdbe6edd7781d428496faf364971ed7ec8f353976ed0353764f8bd111a -->
Перед публикацией текста для людей этапы, Ship, выкладка, оркестратор и исполнитель получают подсказки о тексте. Подсказка замечает служебное в первой строке уведомления, предложения длиннее 30 слов, коды, хэши и пути в части для людей, пустые разделы, резкую речь и канцелярит. Она только советует и всегда завершается успешно: текст правят один раз и публикуют, проверки готовности её не читают. Замечание о резкой речи не повторяет фразу, а оставшееся замечание к апдейту проекта идёт в отчёт сессии. Скрипт: `scripts/prose-check.mjs`.

<!-- fragment: MONO-561 sha256:e412d198726a991e221afd390058ec2bba6c0da7c2a30dad48bbbcd94c6dace5 -->
Задача и документы начинаются понятно. Шаблон задачи открывается разделом «Коротко»: два-три предложения о том, что изменится и зачем; разделы о текущем и желаемом поведении и шагах воспроизведения пишутся только для ошибок и производительности, «Что не входит» обязателен всегда. PRD и Tech Spec начинаются с «Кратко» без кодов, требование до трёх предложений, решение до пяти, коды якорем в начале строки, источники внизу. Исследование по форме, выигравшей пробу: наверху главный результат и находки, совет одной строкой «**Совет: …**» в конце «Для Discovery». Проверка черновика Исследования и Discovery находят совет и там, и в «Кратко» прежних документов; готовый документ или документ «фактов не хватило» без совета по-прежнему отклоняется. Требования в шаблоне PRD пишутся пунктами `- R<n>.`, а «Покрытие PRD/Spec» задачи называет и примеры приемки своих требований, чтобы снимок задачи их взял. Существующие задачи и документы не переписываются.

<!-- fragment: MONO-562 sha256:58921e470eabea2e02c061a1af3a0c6d9d9cb92eed62a7322a592060a478dedf -->
Заголовок PR называет одно изменение и вместе с ключом задачи укладывается в 70 знаков; команда открытия PR дописывает ключ один раз и предупреждает о длинном заголовке, не останавливая работу. Описание PR, строку проверок и ключ задачи, которые дописывает команда описания, Ship пишет на языке Linear продукта: для английского Linear это `Checks: … passed · Issue: …`, без настройки остаётся русский, для языка, на котором у пака нет слов, английский. Ответ в обсуждении PR начинается с того, что изменилось, хэш коммита стоит в конце; тема коммита называет суть правки на языке репозитория, без «review round N». PR пака, которые оркестратор открывает или правит вне Ship, публикуются той же командой описания по той же форме.

## [0.61.0] - 2026-12-04

<!-- fragment: MONO-557 sha256:6e95325ba15c99a17d8c7f81806011148fd6e0d16d1fcbeda3c1bf3f063afbe8 -->
Новый гайд письма `references/writing.md`: этапы Idea, Research, Discovery, Design, Tech Evaluation, Handoff, задача без проекта, инициатива и оркестратор читают его перед текстом для людей в Linear и на GitHub. В гайде общие правила, форма каждого вида текста (описание проекта, бриф, Исследование, PRD, Tech Spec, описание задачи, комментарий, запись этапа, апдейт, PR, ответ в обсуждении PR, коммит) с парами «было / стало» и правило делового пересказа слов владельца. Исполнитель гайд не читает: его бюджет чтения не вырос, `human-friendly-output.md` только называет гайд путём.

<!-- fragment: MONO-566 sha256:64dd3ffadb1f9d1fb97751534ab55cdb08fb08da45bdc0f63b407fd4d8dcc10d -->
Проверка настроек продукта (`project-config.mjs --check`) предупреждает о неизвестном разделе верхнего уровня в файле настроек и в файле выборов и подсказывает похожее известное имя: `Warning: unknown field QA (did you mean qa?)`. Проверка по-прежнему проходит. `settings-show` показывает те же разделы в блоке «Неизвестные разделы» и в поле `unknown` вывода `--json`.

<!-- fragment: MONO-567 sha256:724c1115fed02a3f5aef3a066981b702ab9002346dab211c64f84788bcaa8cda -->
Проверки задачи без проекта понимают строку «Решение владельца: …» наравне с прежней «Владелец: ответил «…»»: одобрение с ней проходит `--verify-owner`, а проверка старта перед диспатчем видит в ней решение владельца, в том числе поздний отказ или отсрочку. Строка считается только с начала строки, вне заборов, цитат и HTML-комментариев; обычная фраза о владельце в заметке решением не считается. Прочие условия допуска прежние, старые одобрения проходят как раньше. Правила записи пока не меняются.

<!-- fragment: MONO-568 sha256:f62a78e4fe2134c8e6454df4e8ab1996505d46941b342a83a814886fd6e26672 -->
Ответ владельца попадает в Linear деловым пересказом, а не цитатой. В записях согласия этапов, старта работ, передачи оркестратору, согласия наперёд и одобрения задачи без проекта вместо строки «Владелец: ответил «…»» стоит одна строка «Решение владельца: …» с решением, его границами и условиями; в остальных текстах пересказ идёт обычной фразой. Правило с образцами (согласие с условием, резкий отказ, жалоба) в справке разговора с владельцем; договор проекта поправлен явно (PC-016, PC-019). Стенд этапов проверяет строку решения по якорям сценария, а запись под согласием наперёд повторяет строку решения согласия байт в байт рядом со ссылкой. Старые записи с цитатой остаются действительными для всех проверок. Разговор с владельцем в чате не меняется.

<!-- fragment: MONO-569 sha256:681aa51cd503b5f80e10c46f3fbe1c205b88d02fbdb9b6e0f810fa6e42422343 -->
Правила вкуса, их копии в задачах и архив брифа звучат по-деловому. Новое правило вкуса Design записывает деловой формулировкой без резких слов владельца; Handoff, mono:issue и шаблон задачи переносят правило с резким источником пересказом с тем же смыслом, «верно / неверно» и весом. В архиве прежнего описания в «Отброшено» брифа резкое место заменяет пересказ в квадратных скобках, обратное чтение Idea сверяет архив с этой копией; договор проекта поправлен явно (PC-013). Перед публикацией писатель сам находит цитаты владельца, мат, оценки, капс и эмоции и пересказывает их, работа не ждёт. Существующие файлы памяти, старые задачи и прежние архивные записи брифов не меняются.

## [0.60.0] - 2026-12-03

<!-- fragment: MONO-528 sha256:902538dd2f0f69ad4ed4abd3fcd8c895a068e6eb26d66cb645fee3f0e208278e -->
Продукт объявляет, сколько мест на симуляторах даёт его стенд (`qa.seats`, только для мобильных проверок; без поля одно место, как раньше), и каждая проверка на симуляторе идёт через общую очередь мест машины: хост берёт место до запуска тестировщика или сверки экранов, а тестировщик отмечает начало и конец работы на симуляторе и возвращает место только подтверждённой остановкой своего прогона. Пока проверка ждёт место, она не начата: попытка, круг ревью и лимит прохода не тратятся, а владелец видит в статусе строку, кто занимает места и какая проверка следующая. Повтор события поднимает стенд один раз, продолжение после паузы ждёт по своему времени. Веб и терминал идут без очереди.

<!-- fragment: MONO-531 sha256:5f7583bab3b7830fd8ce74e3d45ce1bff168f32d1fc0bcd90a8b66656a902deb -->
Инструмент макетов больше не подставляется молча: если `design.tool` продукта пуст и владелец не назвал инструмент в задаче, этап Design один раз спрашивает «Paper, Wonder или Figma» со своим советом и запоминает ответ (или инструмент, названный в первой задаче) общим помощником записи настроек `settings.mjs choose --if-unset`; при старом основном файле выбор попадает в файл выборов, основной не меняется. Следующая задача открывается в выбранном инструменте без вопроса; в делегированном проекте отвечает оркестратор с причиной. Figma стала третьим инструментом наравне с Paper и Wonder: справка `skills/design/references/figma.md` через подключённый коннектор Figma, снимки PNG через `get_screenshot` со скачиванием сразу, запись утверждения `tool=figma` со ссылкой на страницу задачи. Показ настроек пишет «Инструмент макетов: не выбран, этап Design спросит один раз».

<!-- fragment: MONO-532 sha256:fce853ed65ca9a079570a6c10fd837cfbc42fc87c4bc6b358349ccd961b325e2 -->
Тестировщик перед вливанием теперь включён по умолчанию у продуктов, которые пак умеет запускать (веб, терминал, мобильное приложение). Нет рецепта проверки: задача вливается с пометкой «тестировщик ещё не настроен», а оркестратор после вливания составляет рецепт по репозиторию, проверяет стенд вживую и записывает его; не вышло — называет причину строкой и пробует снова на следующей задаче. Набор скиллов обязательно получает проверку скиллов, иначе «не поддерживается» с причиной. Выключить тестировщик перед вливанием можно одной строкой `"qa": {"beforeMerge": false}` без причины и без рецепта: тогда он работает по запросу и перед выпуском. PR, ставшие зелёными до установки этого выпуска, вливаются в прежнем порядке. Список ботов ревью, которых узнаёт выкатка, теперь берётся только из умолчаний пака.

<!-- fragment: MONO-545 sha256:7aa38c2f8c53d3df37c75c32b4150a67970e93cf18d555509838253b829b4750 -->
Стандартные настройки пака теперь в одном файле умолчаний, а все места пака читают настройки продукта через один читатель; итог для продуктов прежний: те же модели, глубина, сроки, тестировщик и бот ревью. Устаревшие поля в файле продукта дают предупреждение, а не отказ. Новый продукт получает короткий файл только со своим выбором. Свой выбор пак при старом файле пишет в отдельный файл рядом, не трогая основной. Значение `figma` для макетов принимается заранее. Добавлена команда сравнения итога настроек между версиями пака.

<!-- fragment: MONO-546 sha256:32c2101e1adf68070a61f1d58af4ebdbe9849fc455d7fa0f2b6266af5fd7990c -->
Новая команда `node scripts/settings-show.mjs --repo <продукт>` показывает итоговые настройки продукта: каждое значение, во что разрешается псевдоним модели, и следует ли оно за паком или закреплено продуктом (у роли отдельно для семьи и для модели). Устаревшие поля и старые имена моделей с моделью, которую выпускает пак, идут отдельным блоком; `--json` даёт то же для программ. С `--to` или `--to-ref` команда показывает, что сменится в другой версии пака, если в ней есть файл умолчаний. `project-config.mjs --show` печатает то же.

<!-- fragment: MONO-547 sha256:1f35a8706f5510b0c10ed59d9c2ce6b85f85de5c0a6229b799f1fcd6341754e7 -->
Задачи без проекта (`mono:issue`) доступны у любого продукта без настройки: `issueOnlyLane.enabled` больше ничего не выключает и принимается молча. Утверждает владелец: заданный `issueOnlyLane.ownerPrincipal`, иначе пользователь Linear сессии, где идёт согласие. Комментарий одобрения несёт строку `Owner principal: <id>`, и любая сессия проверяет автора командой `resolve-issue-context.mjs --verify-owner`; одобрение оркестратора и чужого автора старта не даёт. Прежние одобрения без строки проходят при заданном `ownerPrincipal` и верном авторе.

<!-- fragment: MONO-548 sha256:062da46589d07adda3f6036f17bc88602f5ec2d03e514c04c698c266374c954c -->
Модель роли задаётся именем (закреплена продуктом) или `gpt-latest` / `claude-latest` (следует за моделью пака для этой роли); ревьюер кода и проверяющий двигаются отдельно. Запуск берёт основной файл и файл выборов с одной базы, в пины пишет имя модели; начатая попытка до конца идёт на своих моделях и коде своего пака, а `configDigest` остаётся по основному файлу. Записи пар `models.pairingAccepted` больше не нужны и ничего не решают; ревьюер кода и проверяющий из разных семей проверяются до запуска. До регистрации попытки запуск сверяет модели с каталогом установленного Codex и со списком Claude в паке и отказывает без расхода попытки; отказ установленного Claude Code при первом запуске роли распознаётся как причина среды (`cause=model`), следующая попытка не считается. Встроенные боты ревью берутся из файла умолчаний. Запуск задачи без проекта заново сверяет автора согласия по свежему чтению комментариев (`--owner-comments`).

<!-- fragment: MONO-549 sha256:e776013cc18d2bc82b74c03ffa3628e939ee690ef534f632a9dd2df03f639daa -->
Старый файл настроек продукта агент замечает в начале сессии оркестратора и на входе каждого этапа с человеком (`scripts/settings-check.mjs`): показывает «было / станет» и переписывает только после «да» владельца. Уходят только перечисленные устаревшие поля и записи пар моделей, файл выборов вливается в основной; пути к материалам, процесс документации и текст человека остаются, роли, равные стандарту, остаются закреплёнными отдельным пунктом. Перепись атомарна, согласие связано с обоими файлами и выпуском пака, итоговые настройки до и после совпадают. Перепись предлагается, только когда все установки, проектные копии, открытые сессии продукта и незавершённые попытки на паке с признаком полного набора (`"fullSet": true` в файле умолчаний), иначе агент называет, чего дождаться. Роль, закреплённая за старым именем модели из списка пака, получает отдельное предложение перейти на `gpt-latest` / `claude-latest`. Отказ помнится по продукту и выпуску пака до следующего выпуска.

<!-- fragment: MONO-564 sha256:fc4df2142fff93cd572580de1cae1e67b0319ead34b23e31827ec24c02bac804 -->
Проверка конфига продукта больше не падает на обычном тексте с угловыми скобками, например на инструкции `--run-id <own id>` в правилах тестировщика: отказ про незаполненную заглушку остаётся только для поля, значение которого целиком равно заглушке, которую вставлял генератор конфига (`<set team name>`, `<set language>` и ещё две), с прежней строкой отказа.

## [0.59.0] - 2026-12-02

Правила доводки тестировщика (задача доводки, `kind`, пункты с видом) в этом выпуске выключены: момент выпуска `POLISH_RULES_DEFAULT_SINCE` не задан, и все пакеты идут по прежним правилам, пока его не задаст отдельная задача или сам продукт в `polishGate.since`. Ниже «момент выпуска» значит этот момент.

<!-- fragment: MONO-511 sha256:24b7a3a9933be861a963598ab5417ddebdce175ab0a17634f6caf82dd1c8b30d -->
Согласие наперёд больше не обрывается из-за того, что в проекте больше трёх задач: после снятия потолка задач этот пункт убран и из правил разговора с владельцем. Согласие по-прежнему кончается на необратимом, деньгах, данных пользователей и других прежних поводах.

<!-- fragment: MONO-516 sha256:a864a002ef7b91f40a0bc92828767dbc4ba8b2d1c0ef065c4f58ff2ef3177a4e -->
Истёкший вход в Claude или Codex больше не останавливает задачу на часы посреди работы. Перед запуском и продолжением исполнителя пак проверяет вход каждой программы, которая понадобится ревью и проверке замечаний, причём в том профиле, где она будет работать, в том числе во втором профиле Claude. Если вход в Claude истекает, пак один раз обновляет его сам; если вход всё равно потерян, запуск сразу отказывает с подсказкой, в какой профиль и какой командой войти, и попытку не тратит. Вход по API-ключу вместо подписки тоже считается непригодным. Во время работы сторож раз в час проверяет входы снова и один раз сообщает, когда вход начал сбоить или истёк. Заодно исправлено, почему второй профиль Claude раньше не обновлялся сам: пак не умел читать его вход и не обновлял его.

<!-- fragment: MONO-518 sha256:306b586496f371cca5cd9fcf09f610ff4096bf50bb3587817cb730cc3ce6b2bf -->
Исполнитель больше не останавливается на Ship из-за записи выпуска. Своя запись задачи в каталоге записей выпуска (например `changelog.d/<KEY>.md`) теперь всегда в границах задачи: ревью не считает её выходом за договор, общие пути посадки её не блокируют, а диспатч прямо пишет исполнителю, что её можно править без правки задачи. Чужие записи и остальной каталог по-прежнему вне границ. Продуктов без каталога записей выпуска это не касается.

<!-- fragment: MONO-520 sha256:1842e3179920d7bc1ee87d41ed51d4fce6574e6c15c626836213a9f817bce866 -->
Отказ тестировщика перед вливанием больше не оставляет занятый прогон и привязанную починку: Deploy проверяет тестировщика до записи прогона и привязки починки, при отказе отвечает «не вливаю» без записи прогона, и следующая сборка того же PR вливается обычным путём. Четыре списка тестировщика («проверено и прошло», «держит», «в доводку», «не проверено стендом») видны в проверке ворот и при отказе, сохраняются рядом с проверенной сборкой и доходят до итога выкатки. Сертификат понимает пункты макета с видом: держат действия, значения, состояния и пункты задачи, провал вида становится замечанием в доводку, а вид или состояние, которых стенд не умеет показать, идут с пометкой и вливание не держат. Пока хост не пишет вид пунктов, проверка идёт по прежним правилам.

<!-- fragment: MONO-521 sha256:540ba331b5a7d17521c6ef5252b434402f06ef9741772d230bcba4b6745e6bb8 -->
Сверка экранов до ревью умеет идти по закреплённому перечню пунктов: у каждого вида, действия, значения и состояния свой исход, держат только действия, значения, состояния, прямо названные правки вида и пункт, до которого не дойти из-за сломанного перехода, а замечания вида копятся до доводки и первый круг ревью не держат. Пункт без исхода, пропущенный режим или сбой стенда дают «нужно продолжение»: раунд ждёт, и повторная сверка той же сборки проверяет только недоделанное. Проход тестировщика, оборванный лимитом, падением стенда или сном машины, продолжается с первого пункта без результата, а не начинается заново; пока он не закрыт своим сертификатом, вливание ждёт. Сон хоста определяется по журналу питания. Для живых задач ничего не меняется, пока хост не начнёт передавать вид пунктов.

<!-- fragment: MONO-522 sha256:50a74c7e05b4e026cdeb1a847af6ec14fb03dd3090725f24e0a222e01adc019f -->
В проекте с макетом последней идёт одна задача доводки: её финальная проверка сверяет все артборды 1 в 1, вид там держит, «не проверено стендом» проверяется снова, и у каждого открытого замечания есть исход. Если править нечего, доводка и проектная проверка идут на текущем main и закрывают задачу без PR; проект закрывается с четырьмя списками строкой «мобильный выпуск решает владелец». Без проекта после вливания задачи с открытыми замечаниями вида доводку заводит `mono:issue`. Новые правила тестировщика включаются только для пакетов с макетом, записанных не раньше момента выпуска, или после ремонта с доводкой, и для задач без проекта, запущенных после выпуска; начатые проекты продуктов остаются на прежних правилах.

<!-- fragment: MONO-526 sha256:a86476fc530c6a684f74e40f3e8cd09ff8f0dccb43e2df40075f543a5e35ee31 -->
Появилась очередь мест для проверок на симуляторе на машину: проверка получает место, только если свободны место её продукта и место машины, а ждущие идут по времени запроса. До подъёма стенда место освобождается отменой или смертью сессии оркестратора, после подъёма только подтверждённой остановкой именно этого прогона, поэтому выход процесса больше не отдаёт место с живым стендом. Каждый шаг пишется в журнал с временем UTC: запрос, выдача, подъём, начало и конец проверки, остановка с пиком загрузки и вердикт. Пока очередь никто не вызывает: машина по умолчанию даёт одно место, и продукты работают как раньше.

<!-- fragment: MONO-527 sha256:31a73d3e5eb593ebe4e63254d11a276f00345e8b8c6e080859b4187fdaeeb503 -->
Пока проверка ждёт места на симуляторе, одна строка говорит, какая задача ждёт, сколько мест её продукта и машины занято и кем и какая она в очереди; подвисшая остановка видна отдельной строкой с прогоном и временем. Испытание мест на заданное число временно задаёт предел машины, пока жив процесс испытания и не вышел срок: прерывание, падение или срок сами возвращают число из `machine.json`, а сам файл не меняется. По журналу испытания сводка считает время до последнего вердикта, пересечение проверок, ожидания, пик загрузки, минимум памяти и долю прогонов без вердикта из-за стенда. Пока очередь никто не вызывает, для продуктов ничего не меняется.

<!-- fragment: MONO-529 sha256:a998afb18af26f1f3f34f2ba4b7ecb6ea1da22657addac3be07f9729a0e272f6 -->
Пакеты, нарезанные до выпуска (ожидания без `kind`), снова ведут себя как в 0.58: файла продолжения прохода у них нет и ворота его не читают, отчёт с режимом пункта не отклоняется, наследник вида заводится отдельной задачей. Deploy перечитывает тестировщика прямо перед вливанием и до `gh pr merge` не даёт хосту начать или закрыть проход; починку привязывает только к сборке, которая вливается, а невлитая сборка того же PR уступает следующей. Файлы продолжения и `remarks.json` одной задачи пишутся по одному под мьютексом SQLite. Тесты момента выпуска проверяют оба состояния, выпуск меняет только константу. В UPGRADING описан порядок отката на 0.58, `qa.mjs rollback-check` перечисляет проходы, которые ещё держат ворота. Хост пишет `qa/state.json` только через `qa.mjs state-write`: Deploy держит это состояние одним снимком от последней проверки тестировщика до вливания. Вторая часть: проектный проход последней сборки цепочки после доводки держит вид, так что ремонт не закрывает проект с проваленным видом. Закрытое замечание снимает только свою находку (ошибка, сборка, проход), а не другую на том же пункте. Доводка нужна только продукту с подключённым тестировщиком; при `beforeMerge: false` её PR вливается без тестировщика, а закрывается она на main через `close-polish`. `kind` включает только полная запись старта, проверка пакета требует в выгрузке все его задачи. Перечень сверки экранов можно сохранить заново после обновления снимка макета на той же сборке. `polish-remarks` останавливается без источников и без `gate.json` источника; Deploy пишет `gate.json` и для PR, влитого до него, и для вливания без тестировщика. `sleep-check` без журнала питания читает шаги названного прохода. `close-polish` держит мьютекс задачи доводки; `kind --dump` требует `project.json` выгрузки.

Третья часть: запись `qa/state.json` сравнивает ревизию, и опоздавшее обновление больше не возвращает старый состав проекта; ожидания и отчёты тестировщика хост публикует через `qa.mjs publish` под мьютексом задачи. Проект не закрывается с находкой вида в `lists.polish`, повтор `close-polish` решает о закрытии проекта по текущему составу и сверяет вершину main под замком. Шаги прохода называют его номер, поздний шаг заменённого прохода отклоняется. Новая находка сверки на пункте с закрытым замечанием открывает своё. При вливании без тестировщика решение и исход прохода хранятся раздельно, и итог получает его списки. Старые сертификаты без `kind` с `pass: 0` и `standGap: false` принимаются, время записи пакета со смещением читается, старт с чужим `sha256` заголовка или без записи отклоняется. Порядок отката перечисляет незаконченные доводки и открытые замечания.

Четвёртая часть: подтверждённое вливание всегда сдвигает ревизию `qa/state.json`, и только оно: если запись состояния упала или ответ слияния потерян, Deploy не сообщает о вливании при включённых воротах и не закрывает запуск, а следующий `merge` по уже влитому PR сдвигает ревизию с временем вливания из GitHub. При `beforeMerge: false` итог тестировщика хранится по проходам задачи и проекта: ожидающий или не сохранённый проход не стирает строки законченного, и итог Deploy получает их списки.

Пятая часть: старый проект не получает правил доводки из одной метки `Доводка` или из отсутствия файла ожиданий, нужен положительный признак. Повтор `merge` по влитому PR больше не стирает строки уже записанного `gate.json`, а отчёт тестировщика, опубликованный после вливания без ворот, `outcome` подхватывает сам. Продукт без тестировщика или без ворот перед вливанием не копит долг записи `qa/state.json` и не держит следующий PR; погашение долга принимает записанное вливание и после смены блока `deploy`. `rollback-check` показывает в `separate` строки наследников у вливаний без закрытия. Старый сертификат без `kind` с полем `remarks` любого вида принимается, строка `excluded` со ссылкой на задачу не заводится повторно. В UPGRADING убрана установка порога: 0.59.0 выходит с правилами доводки выключенными.

<!-- fragment: MONO-541 sha256:a6327d09848988066ce0e54cef31f07b4bcf235c3cd86ac7190aaccb7af6b72c -->
Правила, которые читают исполнитель задачи и выкладка, стали короче без потери обязанностей: у правил чтения исполнителя снова есть запас около 10 КБ до потолка, у выкладки около 1,3 КБ. Настройка и история переехали в справочник, там же формат блоков выкладки и договор местного скрипта установки. Полная проверка пака теперь показывает обе строки бюджета: сколько занято, потолок и остаток.

<!-- fragment: MONO-542 sha256:e63d7f2323c6623f354f2030c68a5ba0a0361c51edd7b41b7ab28a0e815e1cf4 -->
Попытку задачи теперь снимает одна команда вместо ручной правки реестра: она останавливает процессы именно этой попытки, переносит её отчёты в архив попытки, пишет квитанцию и убирает запись последней, а счётчик попыток и логи остаются на месте. Снятие под новую попытку возможно только пока у задачи нет открытой или влитой выкладки, снятие после выкладки только по закрытой версии, а после отката с ключом починки. Прерванное снятие доводится той же командой, без ручного удаления замков. Выкладка управляемой задачи вливает только запрос текущей попытки с её зелёным Ship, поэтому опоздавший запрос снятой попытки больше не вольёт PR.

<!-- fragment: MONO-543 sha256:998423657430e8c48501913a7b5e0d40637bc65c8facd75e5a44f45ada565da8 -->
Новая попытка на уже существующей ветке задачи сама добавляет свежий main одним коммитом слияния, руками вливать больше не нужно. Если это опасно (конфликт с main с названием файлов, несохранённая работа, игнорируемый файл на пути слияния, коммиты на сервере, которых нет локально, недоступный сервер, не задан автор коммитов, ветка занята другой копией, настройки репозитория запускают программы при слиянии), запуск останавливается с причиной, ничего не меняет и попытку не тратит; отказ уже после слияния возвращает ветку как была, а если вернуть нельзя, прямо говорит, почему слияние оставлено. Ревью новой версии видит в файле, который меняли и задача, и main, только изменения задачи и отмену её прежних правок.

## [0.58.0] - 2026-11-28

<!-- fragment: MONO-512 sha256:0d5a47fe8f8289c3d166c52d86076665181b4646982f293348f0efb9e542270a -->
Ревью стало короче и дешевле. У любой задачи теперь не больше двух кругов ревью на попытку, дополнительного круга после третьего больше нет: если и второй круг не сошёлся, оркестратор сам выбирает выход (влить готовое и вынести остальное в отдельные задачи, перенести замечания в наследники или сменить подход), а не просит ещё круг. Проверяющий второй модели теперь перепроверяет только серьёзные замечания (P0 и P1) рискованных задач; в остальных задачах замечания ревьюера идут как есть, а мелкие (P2 и ниже) и замечания по старому коду уходят в наследники без перепроверки. Вес и происхождение замечания теперь отмечает сам ревьюер. Команда дополнительного круга при возобновлении исполнителя удалена.

## [0.57.0] - 2026-11-28

<!-- fragment: MONO-502 sha256:99c115cd1e12b861de612fd9bb43e7850bcebdd65f8547f80d44f109c4cffa5e -->
Ревью больше не начинается с нуля после правки задачи и после новой попытки на той же ветке. Раньше каждая правка задачи и каждая новая попытка заново читали всю правку, и первый круг снова находил десятки замечаний, хотя внутри попытки ревью уже сходилось. Теперь такой круг читает только изменения с последней проверенной головы, открытые замечания, файлы, названные в тексте правки, и файл, переписанный больше чем наполовину. Новая попытка забирает замечания и проверенную голову прошлой, а счёт кругов начинает заново. После вливания main в ветку изменения из main в круг не попадают, а файл, который сама ветка вернула к прежнему виду, остаётся в круге. Повтор сбора на той же голове больше не требует правки задачи: после исправления причины хватает повтора ревью.

<!-- fragment: MONO-503 sha256:b4477645403c96c2470ad9e7563ae5074323fe195441c747144e074e7354f8e5 -->
Задачу теперь держат только серьёзные баги тестировщика. Каждый баг в отчёте помечен: блокирующий (не выполнен пункт «Готово, когда», сломалось то, что раньше работало, данные, безопасность, падение) или наследник (всё остальное, включая мелкие расхождения с макетом). Блокирующий баг исполнитель чинит на той же ветке без изменения задачи и без новой попытки. Наследники вливание не держат и после него становятся отдельными задачами. Со второго прохода по задаче тестировщик проверяет только упавшее, экраны затронутых мест и короткий дымовой набор, остальное переносится из прошлого прохода. Полный прогон снова допускается только с записанной причиной, полный список на последних воротах один раз. У прохода есть лимит: перепроверка 60 минут, полный проход 120. Что не успели, отмечается непроверенным с причиной.

<!-- fragment: MONO-504 sha256:9d8d6a4c51f64cd91dab66459b26fa14c54b3a04b47ab3b8f1259b34bdfd5ad3 -->
Сбой среды больше не тратит ни круг ревью, ни попытку. Перегрузка модели, лимит запросов и сетевой сбой в ревью считаются сбоем среды: круг не тратится, вторая попытка роли ждёт минуту, а повтор после паузы идёт без правки задачи. Сторож теперь пишет, от чего умер исполнитель: перегрузка, лимит, сеть или иное. Исполнитель, умерший от перегрузки, лимита или сети, продолжается в той же попытке после пауз 1, 5 и 15 минут, дальше каждые 15, пока причина в среде. Если после такой смерти или после несовместимого обновления пака, которое не даёт продолжить прежнюю, всё же открывается новая попытка, она записывается отдельно и в лимит попыток не идёт.

<!-- fragment: MONO-505 sha256:d3dc6c7b500971371137390b7ad15f983fbba711ca1b30fee6328890d19b6dd0 -->
Лимит попыток больше не поднимается: у задачи не больше трёх засчитанных попыток, команды подъёма нет, а прежний файл подъёмов и настройка `attemptCap` в конфиге не учитываются, поэтому задача, у которой уже три засчитанные попытки или больше, следующую не получит. Новая попытка нужна только при критичном дефекте или со сменой подхода: после несошедшегося ревью или проваленной проверки тестировщика без блокирующего бага и без замечания P0/P1 запуск с тем же подходом отклоняется, пока не названа смена подхода одной строкой. Если блокирующих замечаний и багов не становится меньше два прохода подряд, один и тот же блокер вернулся дважды или правка вышла за размер, запуск тоже отклоняется, а оркестратор сам выбирает выход и пишет «Решил сам:»: влить готовое (за флагом, если неполно) и остаток отдельными задачами, вынести замечания в наследников, отложить или сменить подход; владельцу только сообщение, без вопроса. Задача теперь размером с один экран или сценарий, около 400 строк или 25 файлов, а потолок в три задачи на проект снят. Если правка выросла в полтора раза сверх этого или задачу правили больше двух раз, строка ревью говорит «oversized»: влить готовое и разделить остаток.

<!-- fragment: MONO-506 sha256:851016ff48862c3124be038c90f000b254cf7dc888360723bf00cf187bcd56f6 -->
Задачи с макетом теперь сами проходят сверку экранов до первого круга ревью: включать её больше не нужно, выключить можно явным `qa.screenCheck: false`, а там, где включена проверка на машине, сверка тихо уступает без ошибки. Когда владелец сказал работать без него, оркестратор сам решает технические и обратимые вопросы с записью «Решил сам», а вопрос владельцу шлёт обычным сообщением, не открывая окно вопроса, и не останавливает работу. Модели ролей меняются только между волнами, не посреди идущих попыток. Веб-проверки больше не берут и не ждут замок стенда: он нужен только проверке на симуляторе.

<!-- fragment: MONO-507 sha256:9c85a2d3cbe709eb9b67e5fec63e857b1be96f8b077841a238c5df1cbedb676d -->
Тяжёлая работа на машине теперь идёт в общей очереди для всех оркестраторов: одновременно работают не больше двух ролей ревью или проверок на машине (число меняется через `MONO_HOST_SLOTS`). Остальные ждут своей очереди, и это ожидание не съедает время роли и не превращается в «не проверено». Место, занятое упавшим процессом, освобождается само при следующем запросе.

<!-- fragment: MONO-509 sha256:8c892e3f8512c5a007189da3f2eb909c9ef7cfff0ed79021c004b140c7035ea0 -->
Исполнитель Codex теперь работает и тогда, когда Linear подключён в Codex только как встроенное приложение, без отдельного сервера linear. Перед запуском пак сам смотрит, как подключён Linear: есть рабочий сервер, значит пишет через него, как раньше; нет сервера, значит через встроенное приложение Linear и только комментарии и статусы. Если Linear не подключён, не авторизован или запись в него выключена настройками, запуск отказывает с понятной причиной и попытку не тратит. Продолжение идёт тем же путём, что и запуск. Исполнитель, упавший при чтении настроек Codex до старта, в лимит попыток больше не идёт.

## [0.56.0] - 2026-11-27

<!-- fragment: MONO-498 sha256:60592c50d6bf067fb67fd7ecab69ea7dade9c642b9448d923525abad54bec498 -->
Модели пака переведены на новое поколение: исполнитель Codex (обычный и сложный) и помощник идеи на gpt-6.2-sol, второе мнение для работы Claude на gpt-6.2-astra, роли Claude (запасной исполнитель, второе мнение для работы Codex, проверка находок ревью) на claude-opus-5-5. Ревьюер кода остаётся на gpt-6.1-sol (MONO-499): на gpt-6.2-sol ревью большой правки выдало 121 замечание против примерно 13 и не состоялось. Сила рассуждения прежняя, разведчики Codex остаются на gpt-6-luna. Новые модели GPT на подписке работают начиная с Codex CLI 0.172.0: на более старом CLI запуск отказывает с `model_not_in_accessible_catalog`.

<!-- fragment: MONO-500 sha256:e633cef6d1873588756a0f0b0b61048db8f139f11b4af0e6eadaf43f8829ff74 -->
Круг ревью с большим числом замечаний больше не падает на проверяющем. Раньше все замечания уходили проверяющему одним вызовом, и на 121 замечании круг обрывался на пределе размера входа, а задача вставала. Теперь проверяющий получает замечания частями, до 16 за раз (замечания одной папки вместе), по две части одновременно, и каждый вызов укладывается в 10 минут. Ответы частей собираются в один круг, как будто проверяющий ответил одним вызовом. Если одна часть дважды не ответила, круг не засчитывается и ничего из него не записывается. Объединение одинаковых замечаний работает внутри одной части: одна ошибка, попавшая в две части, считается дважды. Круг до 16 замечаний идёт как раньше.

## [0.55.0] - 2026-11-26

<!-- fragment: MONO-481 sha256:3ed6016f291e94dbcf91c1e1db194494fa6e2d47a36817fb7420a8da7a92c170 -->
Продукт может включить сверку экранов с макетом до первого круга ревью: оркестратор сверяет экраны на компьютере владельца, а расхождения по отступам, иконкам и цветам уходят исполнителю, пока попытка жива; по умолчанию выключено.

<!-- fragment: MONO-482 sha256:929e3e61ee73f045a8ed54de284627b59f53ee659e39f778de5f0870ef8f8cbf -->
Когда у рискованной задачи кончились три круга ревью, а потом пришла правка (баги тестировщика, замечание бота, красный CI, изменение задачи) или осталась одна находка, оркестратор даёт один дополнительный круг в той же попытке вместо новой попытки; круг дают только без поднятого риска, работы вне задачи и открытого замечания владельца, и второй раз в попытке его не дают.

<!-- fragment: MONO-483 sha256:4c91c042d930043633e37ad3d8095964bda367bf4f608868a21f0dd9a6b6098e -->
Если ревью дважды не состоялось из-за среды (ревьюер не уложился по времени, компьютер уснул, пропала сеть, вход не поднялся), оркестратор восстанавливает среду и продолжает исполнителя повтором ревью, без «Изменения задачи»; в квитанции видно причину, нагрузку компьютера и был ли сон.

<!-- fragment: MONO-485 sha256:53fd43ad5800ae81877568e64fae5200deaee772f175a4a28a305bfc76a26def -->
Если владелец, утверждая PRD без дизайна, макет или страницу техлида, прямо говорит готовить дальше, проверять и передавать в работу, в его разговоре Tech Evaluation и Handoff больше не переспрашивают: показывают итог для сведения и пишут записи от его имени со ссылкой на это согласие. Новое слово владельца по существу, правка PRD или макета, пункт его списка в Handoff, непустое «Тебе решить», отзыв или новый разговор останавливают цепочку: этап сначала записывает отзыв, потом задаёт обычный вопрос. Старт работ по такому согласию проходит проверку доставки так же, как старт по показанному итогу. Стенд этапов проверяет такие записи по согласию из более ранних этапов той же цепочки; добавлены сценарии `handoff/forward-chain` и `tech-evaluation/forward-stop`.

<!-- fragment: MONO-488 sha256:314762de383d623ee56d19b6afe97b417b99624d823825cc24bd62838e406845 -->
Когда ревью дважды не состоялось из-за самой работы, строка остановки называет настоящую причину (испорченный или неполный ответ ревьюера, неполное покрытие, одна семья моделей, нечитаемые файлы, CLI не запустился) и просит проверить вход только при сбое входа.

<!-- fragment: MONO-490 sha256:70cbc65491cfa4033d6202f539885b73159d7497ba27260392f25aac37acd7b2 -->
Лишняя попытка для задачи теперь записанный шаг, а не локальный конфиг: оркестратор добавляет по одной попытке, только когда лимит задачи исчерпан, и с причиной; выше шести попыток нужны дословные слова владельца. Общий лимит берётся из конфига продукта в основной ветке и не выше шести, а другой лимит в локальном конфиге игнорируется с предупреждением. Каждое добавление помнит лимит, который оно дало, поэтому смена конфига в основной ветке не отменяет уже записанные. Все добавления хранятся рядом со счётчиком попыток и видны в отказе запуска и в выводе `attempt-cap.mjs show`.

Для обновления: после установки задачи, у которых попыток уже больше общего лимита (например, задачи на 7–9 попытках, поднятые локальным конфигом), перестают запускаться, пока для них не записано добавление: `node '<pack-root>/scripts/orchestrator/attempt-cap.mjs' raise --root <корень оркестратора> --config <конфиг продукта> --issue <KEY> --reason <почему>`. Каждый вызов добавляет одну попытку и проходит только при исчерпанном лимите; выше шести попыток нужен ещё `--owner-words <дословные слова владельца>`, поэтому задаче на 9 попытках, чтобы получить десятую, нужно по вызову на каждую попытку от общего лимита до десяти, и каждый вызов выше шести со словами владельца.

<!-- fragment: MONO-491 sha256:21bc23a5f90f2976a7821f43599693a01749dd8b7ec9291dbb784cc58e6f6bde -->
Когда ревьюер сообщает об одной ошибке дважды разными словами, а проверяющий объединил эти сообщения, ворота считают её одной открытой находкой: рискованная задача с одной настоящей ошибкой после третьего круга получает дополнительный круг, а строки ворот не завышают число открытых находок; разные ошибки и старые записи считаются как раньше. Строка дополнительного круга теперь пишется «round 4 of 4, extra» без вложенных скобок.

<!-- fragment: MONO-492 sha256:7f1dbae7f036c0a6d3533fb2d51a7a61fb7d1eb8c9df59f16606909871c53514 -->
Стенд этапов умеет три новых хода. Этап может пройти шаг без вопроса и без ответа драйвера, если сценарий прямо объявил такой шаг: согласие записано раньше. Необъявленный пропуск вопроса падает, как раньше. Сценарий с продолжением в той же сессии передаёт свой разговор следующему этапу, как в сессии владельца: Design идёт отдельно, а Tech Evaluation и Handoff продолжаются в разговоре Discovery; цепочку от Discovery до Handoff можно задать в самом сценарии. Сценарий может в заданной точке отправить настоящее сообщение владельца, например поправку посреди цепочки, даже если этап ничего не спросил. Оба хоста, Claude Code и Codex, поддерживают продолжение.

<!-- fragment: MONO-493 sha256:e48650dac3146e3f7d6397bd57f93aecd597fb6fdc3440d5296682421cd2c8f2 -->
Стенд этапов чинит три сбоя продолжения в той же сессии. Этап, продолженный в разговоре прошлого этапа, теперь может начать следующий этап по списку своего прогона: раньше Tech Evaluation после Discovery видела только Design и не могла начать Handoff. Драйвер получает список текущего прогона только при запуске, из конфига прогона, и этап не может его переписать файлом; каждый вызов сверяется с этим списком, а схема инструмента знает только общий словарь этапов, одинаковый во всех прогонах. Ответ сценария без разрешения на старт больше не добавляет в список пустое значение. Повтор отклонённой записи документа Linear засчитывается, когда повтор делает те же правки, что и отклонённая запись, с той же целью и тем же текстом, с учётом того, что Linear пишет маркер списка «- » как «* », а свежее чтение документа это подтверждает; добавленные при повторе правки засчитываются только после такого чтения. Совпадение текста где-то в документе больше не считается доказательством.

<!-- fragment: MONO-494 sha256:13c0adb7ce914012f90f7196532c73e8c419abc8c833a9c7a45581cb00686dff -->
Большая правка теперь ревьюится мелкими частями, около 200 КБ текста правки, файлы одной папки вместе, и по две части одновременно. В каждой части есть карта всей правки: все изменённые файлы с числом добавленных и удалённых строк и заголовками изменённых мест. Готовые части сохраняются на компьютере оркестратора: если одна часть дважды не уложилась в 10 минут, круг не засчитывается, а следующий сбор на той же версии проверяет только недостающие части. Круг засчитывается, только когда покрыты все части; смена версии, задачи или нарезки начинает заново. Проверяющий со второго круга читает правки после прошлого круга и места замечаний, а не всю правку. Предел одного вызова остаётся 10 минут, и квитанция называет его при обрыве. Сохранение готовых частей выключено, если хоть одна задача продукта включила проверку на компьютере оркестратора: тогда каждый сбор проверяет все части заново.

## [0.54.0] - 2026-11-25

<!-- fragment: MONO-476 sha256:e431ecee79abc488573adb2c764576bdbf2208d7b9a1996f148a15c0396b4173 -->
Вход Claude обновляется сам: перед каждой проверкой Claude на машине и каждые пять минут, пока идёт волна, поэтому ревью и проверка PR больше не падают посреди работы из-за истёкшего входа. Если вход всё же истёк, ответ называет причину «вход Claude истёк или не найден», вход обновляется один раз и роль повторяется один раз; удачный повтор не считается «не проверено».

<!-- fragment: MONO-477 sha256:2f763170520cabab9ac543b910ab494bebf671b16ed2b7491a0cd1e59c8b8c12 -->
В репозитории mono появился скилл проекта «Разбор сессий» (не часть пака). По словам «разбери сессии» он строит карту недели: каждая сессия Mono за неделю учитывается один раз с продуктом, видом, пометкой прогона, версиями пака и связями, рядом источники обязательного слоя и счётчики. Выжимка любой сессии показывает только новое с прошлого разбора, цена прохода считается в токенах. Возобновлённые и ответвлённые сессии не считаются дважды, данные пишутся только в отдельный корень вне репозиториев и пака.

<!-- fragment: MONO-478 sha256:cefd4824c1eb4dc3d1eabf137fef0f7aff1b655cb681b35d5bc8cb75b4c84d44 -->
Скилл «Разбор сессий» теперь проходит неделю целиком. Он читает журналы оркестраторов, отчёты и реплики владельца, открывает сессии по сигналам и три наугад в пределах бюджета. Каждая находка сверяется с исходной сессией, повторы склеиваются с прошлыми находками и их задачами. В Linear попадают один отчёт недели и до пяти задач в Triage, без цитат, путей и чужих ключей. Если находка зависит от того, что владелец видел на экране, итог просит её подтвердить. Повтор после сбоя продолжает тот же план и не создаёт дублей. Граница разбора сдвигается только после того, как все записи подтверждены.

<!-- fragment: MONO-479 sha256:bb2b414911982981ca5c320be7afda3151d7b7c932eb71a0d841ce1bd0af5043 -->
- Разбор сессий: бюджет прохода выставлен по первому живому проходу 25.11.2026 — 90 минут и 3,5 млн токенов (MONO-479).

<!-- fragment: MONO-480 sha256:d0b51bdbefe089737813d1ae03bfd8426af4b07e0ba80056b1e848135a4bb282 -->
Разбор сессий кладёт отчёт недели документом команды Mono и проверяет при записи, что он в ней; тестировщик в сессии оркестратора больше не делает её тестовым прогоном, рабочие деревья одного репозитория считаются одним продуктом, бюджет прохода считает только сам проход без чтения кэша, отчёт отдельно называет открытые сессии и сигналы, а строки выжимки несут ключ события для указателя.

<!-- fragment: MONO-484 sha256:9b337cdc2921dcc83620ad46a2589176b3c2a99dcfd25552db8d164e32438f8f -->
После исправления по багам тестировщика повторная проверка идёт только по упавшему и задетому правкой, остальное переносится с доказательствами прошлой проверки и видно в отчёте; продукт может включить ранний старт тестировщика до конца ревью.

<!-- fragment: MONO-486 sha256:8a9ca3c67d2fe0301e6a1dc818d56204661ef90e389925666815b35c51eff14e -->
Ревью большой правки больше не падает на лимите входа Codex: ревьюер проходит её по группам файлов (большой файл по частям), каждый изменённый файл по-прежнему проверяется, вход проверяющего урезается до участков замечаний, а причина сбоя движка видна в квитанции.

## [0.53.4] - 2026-11-24

<!-- fragment: MONO-473 sha256:7db283e9dbf4e4bb389eb0f85b107aa1134292133c2113ba505300fa94642aa7 -->
Инструкция установки признаёт место Codex проверенным и тогда, когда Codex ставит Mono из git-клона без служебного файла метаданных: коммит берётся из самого клона и сверяется с тегом выпуска.

<!-- fragment: MONO-474 sha256:8580d1716198a57d44a1429c18cc2488af4ca9c7fa5bcf7158a8f261c854c24e -->
Продукт без настроек выкатки больше не стоит с зелёным PR: Deploy вливает его после всех прежних проверок и честно пишет «выкатили, не проверено» с причиной. Веб-выкатка, чей адрес сборки закрыт входом, получает «выкатили и проверили», когда быстрая проверка и сценарий задачи прошли на домене прода. Выкатка без своей проверки (например, мобильная) считается проверенной, только когда сценарий прошёл на той версии, которую влили.

## [0.53.3] - 2026-11-24

<!-- fragment: MONO-470 sha256:8004c5301029dfd5ff93f5a2fc5ce67f6ba9e89112a3d1c4ba365fa3bf1101ef -->
Выкатка после вливания сама дожидается проверки main до 8 минут, поэтому обычно хватает одного вызова вместо опроса каждые полминуты. Журнал оркестратора пишет строку, только когда что-то изменилось; одинаковые причины «не проверено» в итоге больше не повторяются; выход Vercel CLI из аккаунта назван прямо («войди и повтори»); локальный откат не трогает установку, если её уже сменили.

<!-- fragment: MONO-471 sha256:4aa91864699dfdf026792fe9f53309dcc122fab3cab7c7208680584ac96d5a33 -->
Инструкции выкатки пака описывают выпуск так, как он идёт на деле: обычная задача закрывается при вливании, перед выпуском обязателен тестировщик, выпуск ставится обычным обновлением плагина в каждом профиле Claude Code и в Codex со сверкой с тегом и свежим запуском, а отдельный установщик стал необязательным. Из инструкций убраны устаревший переход и внутренние коды, и выкатка читается быстрее.

## [0.53.2] - 2026-11-23

<!-- fragment: MONO-312 sha256:1c3092001064dbdb3dc82f1429e951437f9156f91ffa60c54fcb1c3d43d92496 -->
Проверка этапов теперь замечает запуск другого этапа без разрешения владельца и в сценариях, где следующий этап не задан. Повтор текущего этапа, вызовы помощников и возобновление по прежним доказательствам работают как раньше.

<!-- fragment: MONO-321 sha256:4725381a78aa87a7501d05ee1918b8a6f6400ec9719c0b71692d6b2d0c74dde7 -->
- Пустая строка, которую Linear вставляет между абзацем и списком, больше не требует повторного утверждения идеи. Изменение текста по-прежнему требует нового утверждения; отпечатки существующих записей сохраняются.

<!-- fragment: MONO-331 sha256:11708696a910df08ba6cf32f67c5d44c62e65a8d94493983c04a76783aaf87c6 -->
Проверка показа документа при обсуждении, отказе или откладывании теперь отклоняет запись из другого проекта. Свои документы и комментарии проекта по-прежнему проходят проверку.

<!-- fragment: MONO-332 sha256:ea6ea9cd9858a43669b9da5e8b2479b37f4b8227ea87e4418f24b9054f4ca980 -->
Тесты теперь проверяют, что «да» на уточняющий вопрос не разрешает записать утверждение: случайное отключение этого запрета обнаруживается и для Claude, и для Codex.

<!-- fragment: MONO-456 sha256:822e639a7eedfa5f527e1a8798c7233cad2020a90299eac16923ef51bc58f0e6 -->
- Этапы до Handoff: команды второй модели работают вне git; Discovery и Handoff собирают дамп из своих чтений и выполняют проверки до перехода. Оркестратор разрешает больше трёх задач без лишнего обращения к владельцу; старт Research обходится без лишней второй модели. Research и Handoff ждут вторую модель на переднем плане.

<!-- fragment: MONO-463 sha256:18ee5d445f18f1511f63434d4d97758f76820005bd29c9c1580031b589432952 -->
Полная проверка пака больше не оставляет висящие фейковые codex и сборщики, когда её прерывают или тест падает: заглушки сами выходят вместе с тестом, а сторож каждого теста добивает процессы его временного каталога. Новый тест проверяет, что ни один процесс теста его не переживает.

<!-- fragment: MONO-465 sha256:9f9b3d89561302b788fcd101067d246f4533b35439c0ba9b771f4eef946976ea -->
Handoff ставит Ready только по строкам `PASS` проверки пакета и задач и ждёт вторую модель на переднем плане, без фонового запуска.

<!-- fragment: MONO-466 sha256:7a6bae015bee60b5c524bded201c16ec1f38e300cb6b7dcce60b2fa27692ee9e -->
Handoff перед Ready сам выдаёт отчёт проверки пакета и задач по шаблону со строкой статуса на каждый режим и ставит Ready только при `PASS` обоих.

<!-- fragment: MONO-467 sha256:e6f376f88049d3459ff40671d2b037182402d3ebcefc78731a3e339e7ea80928 -->
Handoff выдаёт отчёт проверки отдельным сообщением до записи Ready и ставит Ready следующим шагом.

<!-- fragment: MONO-468 sha256:239ebabec16b0f8d86427c01e73ca96f651743df8228113c10f79fad9c60bbea -->
Handoff зовёт вторую модель отдельным вызовом на переднем плане, без опроса через sleep; в фон уходит только проверяющий.

## [0.53.1] - 2026-11-22

<!-- fragment: MONO-432 sha256:90d59700f9f502bbc77b5712fc315fb6016a9f4cee471e7c1df9178827eca193 -->
Задача без проекта проверяется резолвером с черновым маркером ещё до показа владельцу. Если в «Ревью-гейте» указаны разные классы и маркер с ними не совпадает, отказ перечисляет классы по старшинству без повторов и просит оставить один. Выбор старшего класса и правила допуска не меняются.

<!-- fragment: MONO-436 sha256:b95c5d420c63111f265b75c1e853ec3cd8af7f933dc475b93fb7d4cd9bba0fa1 -->
Задача с вложенной копией другой задачи больше не получает ложный отказ из-за одинаковых заголовков: снимок и критерии приёмки берутся из разделов самого документа. Вложенные заголовки в PRD и Tech Spec также не мешают сборке снимка; настоящие дубликаты и отсутствие обязательных разделов по-прежнему останавливают запуск.

<!-- fragment: MONO-457 sha256:3d2243e88fad0f397b03396750a4a31490a1c55871ee83e36a52d4e21408b108 -->
Полная проверка продукта, которой нужна информация о процессах (сам Mono), больше не останавливает исполнителя Codex: с настройкой `orchestration.delivery.hostVerification: true` (читается с BASE и закрепляется в пинах попытки) круг ревью сам гоняет её на хосте вне песочницы до ревью, результат и путь к журналу лежат в квитанции круга, красная голова не тратит круг и не зовёт ревьюеров, а исполнитель просит круг без `workerVerification`. Если после прогона рабочая копия, голова или квитанции этой попытки отличаются от снимка до него, сбор проваливается. У Mono настройка включена.

<!-- fragment: MONO-458 sha256:cb91db8e77164b4b06efa8b16a6111e78d8353a7c85d8e2d109f96b2733cd606 -->
Наблюдатель сам будит оркестратора, когда исполнитель встал или закончил. На стоянку (parked, blocked, нужно решение, нужен владелец или человек, сбой) приходит отдельное событие `EVENT:parked` с причиной, следующим шагом и фазой, на зелёный ship приходит `EVENT:green`. Событие повторяется каждые `--repeat-sec`, пока попытку не возобновили, не начали новую или не сняли задачу из реестра. Обычный переход к preflight событием не считается, прежние события остаются.

<!-- fragment: MONO-459 sha256:76258ae701f2e8c532941b386a94c46c86ddc92d41446fa09509eacf21e092a3 -->
Замечание бота на PR, которое требует правки кода (P1 или принятый P2), и упавшая проверка CI больше не останавливают исполнителя в Ship: он чинит в той же сессии, проходит круг ревью по правилам своего пути (на быстром пути правку подтверждает его полная проверка, а при `hostVerification` проверка на хосте), отвечает в ветке замечания, закрывает её и снова проходит ворота Ship. Оркестратору не нужно ни отвечать на стоянку, ни писать «Изменение задачи». Стоянка в Ship осталась для решений (спор о сути замечания, работа вне задачи или выше риском, исчерпанные круги строгого пути) и для недоступной среды и истёкших сроков.

<!-- fragment: MONO-460 sha256:3a6be5dc34e377ad0d446cddbece418f7ff3a12754de94ea97e17396743a64ea -->
Исполнитель Codex больше не видит встроенные приложения ChatGPT: в Linear он пишет только через подключённый сервер `linear`, где комментарии и статусы заранее разрешены. Без этого он мог выбрать встроенный коннектор Linear, на который заранее данные разрешения не распространяются.

<!-- fragment: MONO-462 sha256:b8eb49c293b4b9c6615965512afc23312a457de3cc4ef70d1d53340b0b0001a0 -->
Проверка на хосте (`hostVerification`) теперь идёт в отдельной чистой копии ровно закоммиченной головы запроса рядом с журналом проверки, а не в рабочей копии исполнителя: незакоммиченная правка, положенная во время прогона и убранная до его конца, больше не делает красную голову зелёной. Копия удаляется после прогона, а после упавших ворот её убирает восстановление сборщика. В копии только закоммиченные файлы: продукт, которому нужны `node_modules` или другие неотслеживаемые входы, ставит их в своей команде проверки. Копия это отдельный репозиторий: настройки, хуки, фильтры и выборочная выгрузка рабочего репозитория исполнителя на неё не действуют, веток и remote в ней нет. Квитанция записывает голову прогона, и проверка на хосте засчитывается только на этой голове; квитанции проверки на хосте без головы требуют нового сбора.

## [0.53.0] - 2026-11-21

<!-- fragment: MONO-449 sha256:a3d98aabbfb5649f19088d1c370de4216bf9fb9c607c46b8b2335007261605ba -->
Живая проба показала, что исполнитель Codex из своей песочницы пишет в Linear через MCP: комментарий и статус задачи записываются и читаются обратно байт в байт. С флагами исполнителя того времени запись отклонялась, пока при запуске пишущие инструменты Linear не отмечены как заранее одобренные; MONO-450 добавил эти отметки в запуск. Образцы и флаги лежат в `scripts/fixtures/codex-linear-mcp-probe/`.

<!-- fragment: MONO-450 sha256:bbd718a263dca5bdfb601445375d6269369291311cc4d4bb78dfb30e2b9d4502 -->
Исполнитель сам пишет в Linear отчёты, комментарии и статусы своей задачи через Linear MCP и читает каждую запись обратно; очереди записей и подтверждения каждой записи оркестратором больше нет, `accept.mjs report` и адаптер Linear удалены. Оркестратор в обычной доставке пишет только стартовый переход по рукопожатию и комментарий «Изменение задачи», а за умершего без комментария исполнителя пишет комментарий о стоянке. Запуск исполнителя Codex заранее одобряет только `save_comment` и `save_issue`. Доставку на исполнителе Claude диспатч теперь отклоняет: у него нет Linear MCP. Протокол несовместим с прежним (`surfaceRevision` 6): установка только в покое всех продуктов.

<!-- fragment: MONO-451 sha256:e50c9feda7ec0db972364172a270690d58d62c0152d6d39f269b00df2965b6c7 -->
Сборщик кругов ревью запускается вместе с попыткой и сам берёт запрос круга, который исполнитель пишет файлом `reports/<KEY>-round-a<N>.json` и ждёт командой `delivery-state.mjs wait-round`; хода оркестратора перед кругом больше нет. Очередь сбора, `confirmations/`, окна `confirmationTimeoutSec` и `collectionTimeoutSec` (в конфигах игнорируются) и подпись квитанций удалены: доверие держит корень доказательств вне путей записи исполнителя. Круги ведёт журнал сборщика `consumed/<KEY>-a<N>/rounds/`: новый круг только после результата прежнего, один идентификатор сбора никогда не берёт другой запрос, результат привязан к своему запросу, а отказанный круг не держит вливание. `accept.mjs amend`, `pins.v<n>.json` и `pinsVersion` удалены: изменение задачи — комментарий «Изменение задачи» в задаче и возобновление той же сессии (`resume.mjs` со ссылкой в `taskChange`, слова и ссылка комментария в файле возобновления), этот текст читает ревью; смена риска или доступов — новая попытка на той же ветке. Протокол остаётся `surfaceRevision` 6: установка только в покое всех продуктов вместе с MONO-450.

<!-- fragment: MONO-454 sha256:28bca621f46dc3e802ed7db190744cdbf079f8994a52112038622c1360d21d75 -->
Правила исполнителя и справочник приведены к выпущенным изменениям: `mono:deliver` ведёт круг ревью через файл запроса сборщику и `delivery-state.mjs wait-round` вместо удалённых подтверждений; справочник и правила больше не называют оркестратора единственным писателем Linear (исполнитель пишет сам, оркестратор только стартовые переходы и «Изменение задачи»); убраны упоминания подписи квитанций, поправок и окна подтверждения, исправлены значения настроек доставки по умолчанию.

<!-- fragment: MONO-455 sha256:9e15654e992b8e436d75b6e9b840dbbc13fe5bfe7caf73319e8c448ee14ad54b -->
После «Изменения задачи» быстрый путь получает один круг ревью на изменённую задачу, даже если его круг уже потрачен и голова не менялась; этот круг читает всё изменение целиком, а не только правки. Строгий путь как раньше: круг по новому запросу в пределах трёх. Сборщик больше не застревает «во внимании», когда остановка зависшей проверки на macOS отвечает EPERM за уже завершившуюся группу; для этого случая добавлен регрессионный тест `retry-stuck-gate-eperm`.

## [0.52.0] - 2026-11-21

<!-- fragment: MONO-438 sha256:30960fb3df443b6204c9bba33d639d9d7dd93aa7439412d9a82fbdf3f6e9ccfa -->
Этап mono:initiative переписан с нуля по ресерчу лучших практик: сначала честно говорит, задача это, проект или инициатива; настоящую инициативу разгоняет вместе с владельцем и оформляет в шести частях; после согласия нарезает на проекты, каждый с готовой пользой, без деления по слоям. Убраны вторая модель, выбор «модели» и многоступенчатые сверки; формат записи утверждения, проверка `idea-gate.mjs initiative` и контракт проекта карты прежние.

<!-- fragment: MONO-442 sha256:1bacbbe3b3580b9f033208720b221e33575436c1830e627b58dc665b7c8b5c95 -->
- Ship новой попытки ждёт бота не дольше 30 минут после первого полностью зелёного обязательного CI; исправления и перезапуск срок не сбрасывают. Пустой список ботов отключает ожидание. Сертификат сообщает исход бота, Deploy сохраняет блокировки CI и владельца, а оркестратор подбирает поздние P1/P2 и снимает ожидание старых попыток.

<!-- fragment: MONO-443 sha256:0a9809d442f65b76938f30a2d48da7c347e4536757646982d2f7138d7c278b17 -->
Путь задаёт изменение: обычная задача проходит один круг ревью, дальше исполнитель правит, гоняет полную проверку и итоговая голова проходит Preflight по его проверке с кодом 0 (`workerVerification`), без нового круга и стоянки. Строгий путь (`risky`: установщик, доставка, выкладка и выпуск, прод-скрипты, данные и миграции, безопасность, публичный API, ворота проверки) идёт до трёх кругов, и прежняя опасная находка больше не уходит в наследники. Правка поведения получает живой прогон основного сценария до ревью. `ROUND_LIMIT` остаётся 3, начатые раньше попытки идут по своим закреплённым воротам.

<!-- fragment: MONO-444 sha256:de5d0a6d3383235f8f4ba7f65eea614dffdb7201867fc3fe630235cf87012329 -->
Публикация PR больше не проверяет описание (ни форму, ни правдивость отдельной ролью), а сбор больше не повторяет проверку продукта в песочнице. Полную проверку гоняет исполнитель и присылает её итог с запросом сбора; квитанция новой попытки проходит только при его коде 0 на той же версии. Начатые раньше попытки идут по своим закреплённым правилам.

<!-- fragment: MONO-446 sha256:6cc65c2ddf7b0ace21e5bef4bb85ee5772dd35a34f9a5cdb485504785c3fd42c -->
Новый режим «веди до Handoff»: владелец говорит это один раз, и оркестратор ведёт проект через все этапы до Handoff без его ответов, показывая итог каждого этапа. Старт работ остаётся за владельцем: Handoff приносит вопрос о старте. Если фраза сказана в сессии этапа без оркестратора, этап записывает её в комментарий проекта, и оркестратор подхватывает проект при восстановлении и выходе из ожидания. Поправка владельца словами открывает этап заново. Договор проекта (PC-019) изменён явно, его отпечаток обновлён.

<!-- fragment: MONO-447 sha256:0273c29fa1ff79774bd8efb7d36af540203ee187c3dec74ff93ca1dcee0a9d10 -->
В цепочке оркестратора каждую версию PRD, макета и страницы техлида проверяет одна встречная проверка другой моделью перед утверждением; вторая модель внутри этапов там не запускается, проверка пакета Handoff до записи остаётся. Правки только по формулировке не открывают новый круг при любом размере проекта. PRD и Tech Spec держат до 15 КБ: предел строкой в Discovery и Tech Evaluation, справки и шаблоны короче.

## [0.51.0] - 2026-11-20

<!-- fragment: MONO-259 sha256:33df607e376c9ec56dd3c96a0b43605d73d060780d7a4ab6dd6e5238b4223de4 -->
Проверка утверждения инициативы сравнивает актуальные описание и решение с согласием владельца; переименование проекта карты и строка «Заведён» не отменяют согласие. Ссылки Linear пишутся по общей справке: проект и задача голым идентификатором, документ и инициатива ссылкой с точным названием.

<!-- fragment: MONO-260 sha256:614c1aa9ce89521d7038950eb9abc383c3e52e50859324de7ee72ab49cb899dc -->
Добавлен этап mono:initiative: от сырой идеи или черновой инициативы к утверждённой модели и карте проектов в Idea. Зарегистрированы русский разговор, бюджет чтения, сценарии и явное исключение проекта карты в контракте проекта. Любая правка после показа требует нового согласия; повтор восстанавливает недостающие проекты и зависимости без дублей.

<!-- fragment: MONO-261 sha256:80b8744d8bbd887497dcb329c9ccb1e4b90d9bb6bcadec19d3db6bb6e6f576e7 -->
### Изменено

- Idea учитывает цель, выбранную модель и карту связанной инициативы как контекст, сохраняя рамку и утверждение по словам владельца. Признанная владельцем принадлежность записывается через `addInitiatives` с обратным чтением; проекты карты сохраняют исходное тело в брифе Linear с обратным чтением до замены, в том числе при восстановлении после сбоя.
- Описание Idea называет маршрут нескольких проектов в Initiative; добавлены сценарии связи, подтверждения и обычного пути, контекст инициативы остаётся условным чтением.
- Новый проект, признанный пунктом карты, сохраняет номер и ссылку на инициативу в брифе для повторного входа без дубля и получает приоритет пункта при создании.

<!-- fragment: MONO-330 sha256:be1eaf7334c40983e3abf3333efcf0502032d46403214a3f45b141c6710bd9f5 -->
Убраны личные данные владельца из записанной пробы ответов Claude в PR: пути и профиль GitHub заменены согласованными заглушками. Контрольные суммы пересчитаны после замены; исходные отпечатки журналов и проверки связей ответов сохранены.

<!-- fragment: MONO-355 sha256:72f5fec9cf96285e89162cfd3938f8a558331f3dea8e7dbd4ca112c9d01ede24 -->
Размер проекта — небольшой, средний или большой — определяется признаками: числом задач, открытым техническим выбором, изменением правил, записей, договорённостей между этапами, данных и выпуска, ценой отката, необратимостью и участием нескольких продуктов. Research называет предварительный размер и признак, Discovery утверждает их с PRD и показывает этапы впереди. Старые записи сохраняют свой маршрут; рост до нарезки возвращает в Discovery, понижение требует повторного утверждения PRD.

<!-- fragment: MONO-356 sha256:0da526ac97b2998a56cebcd8bb6a89d960df30e2fee6fab6a633e3790a235a95 -->
Проект на одну задачу получает короткую запись нарезки и один обязательный круг обоих проверяющих при любом риске. Поправки по формулировке не открывают новый круг; блокирующие находки по сути перепроверяются точечно и отклоняются только опровержением. Встречная проверка PRD, страницы техлида и старта у делегированного проекта на одну задачу принимает только названные поправки по формулировке без нового круга, с привязкой к исправленной версии.

<!-- fragment: MONO-424 sha256:5cc8e978f354252ef5f5bddbe9ba35471acc50d163300798a635dc996be76675 -->
Уточнены справки `mono:check`: расположение файлов, владельцы правок, состав выгрузки Tech Spec, хеш записи пакета и проверка задач без проекта. Запрещённые состояния задачи явно обозначены как FAIL; условия прохождения проверок не изменены.

<!-- fragment: MONO-434 sha256:41fce74ace747deb66b37012ed582b6980702da1129ffdb59268c8bde9103ddd -->
### Исправлено

- Отметка «бот ревью недоступен» отказывает до регистрации новой поправки или при повторе подготовленной, но ещё не доставленной поправки, если она отменила бы уже пройденный круг на неизменённом коде и следующий круг был бы последним либо лимит уже исчерпан. Причина отказа подсказывает доступные варианты; пройденный круг остаётся доступен для повторного Preflight.

## [0.50.0] - 2026-11-16

<!-- fragment: MONO-333 sha256:f9f63116ea91ef575994db83f9687334a08e61aff703aab99cf4c169244d58c7 -->
Примеры этапа Idea задают вопрос так же, как Discovery и Handoff: совет с причиной, довод против и цена других вариантов словами, затем один вопрос. Старая форма «Вопрос: «…»» со списком ярлыков ушла, и проверка пака не пустит её обратно ни в один русский этап. Файл примеров стал меньше, правила разговора не менялись.

<!-- fragment: MONO-359 sha256:d97ec34059f25e7674ff40268b627317b9a56e75a333b82b15e19e538ab10076 -->
Проверка пака замечает выпавшую справку этапа: если файл из `skills/<этап>/references/` не упомянут в списках чтения своего SKILL.md (напрямую или через другую справку того же этапа), проверка краснеет и называет этап и файл. Путь, который справка этапа велит прочитать, тоже обязан существовать. Тексты этапов не менялись.

<!-- fragment: MONO-410 sha256:0d2f18fdd410e3908fb6d372bec68cb9b17801ab0bef8b78e2111587823a4772 -->
Запуск задач и поправки больше не закрепляют неиспользуемый набор ревью:
сняты `reviewDataset`, `reviewDatasetVersion` и `reviewDatasetDigest`, проверки
версии и архива. Ревью получает прежние входы: задачу, поправки и дифф.
Старые попытки с закреплёнными пинами, квитанции и повтор поправок совместимы;
ограничения установки и отката описаны в UPGRADING.
При совпадении старых поправок по оставшимся аргументам повтор восстанавливает
уже доставленную поправку или возвращает последнюю завершённую без изменения
состояния. Неоднозначность незавершённых поправок по-прежнему отклоняется.

<!-- fragment: MONO-412 sha256:24a2c64f37b8bba2ee15b4ae1af09153639f1929cfb90b21fcf87f7030fe9b23 -->
Справка по жизненному циклу больше не пересказывает правила пересобранных этапов (Idea, Research, Discovery, Design, Tech Evaluation, Handoff, Implement, Ship): у каждого осталась короткая строка со ссылкой на свой скилл. Общее осталось на месте и собрано в начале: порядок этапов и статусы проекта в Linear, цепь записей с командой `route`, бриф на входе этапа, задачи этапов, ремонт пакета, задача, Preflight, Deploy и оркестрация. Форматы записей одобрения PRD, дизайна и техлида живут только у их авторов. Справка уменьшилась с 39 до 19 КБ; правила этапов не изменились.

<!-- fragment: MONO-414 sha256:b98431f63689239aa596a30dee7b434a4fde82442702322509f072c7fbca19ed -->
mono:check переписан на русском в формате новых этапов и добавлен в список русских этапов. Правила режимов вынесены в две справки, которые читаются только для своего режима: до работы (idea, discovery, design, tech, handoff, repair) и для работы и выпуска (delivery, issue, pre-ship, project-config). Повторы того, что этапы проверяют своими командами, и дублирующий список «жёстких FAIL» убраны; условия PASS, FAIL и BLOCKED на месте. Режим post-ship убран вместе с прежним Deploy: новый Deploy его не вызывает, режимов теперь 10. Обязательное чтение check падает с 33 до 10 КБ, вместе с файлом своего режима 20–24 КБ; delivery по проекту читает обе справки, около 33 КБ.

<!-- fragment: MONO-420 sha256:ceb42c2b5c048c6b006b165e46758569bf9c9a528405d13c30a07f7f9fc30580 -->
Русский этап `mono:issue`: короткий итог со ссылкой, согласие со стартом или
на потом, отзыв и восстановление прерванной записи. Оркестратор передаёт слова
владельца дословно и возвращает не начатые задачи в этап. Машинная запись и
резолвер прежние; именованные копии состояний проверяют порядок разрешения.

После живого прогона: обязательные отдельные шаги чтения из Linear, сверки автора
и отпечатка перед маркером и проверки готовности после него. Пак ловит пропуски
и перестановку шагов; дата владельцу локальная, исполнение читается после старта.

Повторный прогон: команды извлечения живого тела из JSON get_issue перед
отпечатком проверяются паком; каждое новое «да» повторяет полный цикл.
Даты и «вчера»/«сегодня» учитывают часовой пояс владельца.

После восстановления отдельная проверка задачи обязательна даже при свежем
маркере; потерянный ответ при снятой метке требует закрыть старое разрешение
до нового показа. Заморозка явно начинается с готового сертификата Preflight.

<!-- fragment: MONO-421 sha256:5631478b9ef2a11ac9bafe0d898bd16d587d0ceb7e6c3cc6f50ec4155d0760dc -->
Added sanitized Vercel probe responses and the working production-deployment
request for Deploy. The captures preserve rollback/promote alias moves, staged
deployments, null rollback targets, required GitHub repo IDs and the protected
deployment URL's CLI/browser access limits.

<!-- fragment: MONO-422 sha256:a5d33aa732dc5f8bee3f6f1697e5ee3eb8cdaee10ba1a2fee286613f961aa28d -->
Выпуск пака устанавливается одной командой во все найденные профили Claude и Codex: с закреплением тега, сверкой установленных файлов, проверкой скилла в свежей сессии и возвратом прежних версий при сбое. Повтор после обрыва сохраняет исходные версии и паузу; итог перечисляет держателей, сессии для перезапуска и локальные копии. Первый запуск создаёт отсутствующее состояние только своего продукта. Повтор завершённой установки того же тега принимает новые профили и CODEX_HOME с отдельными неизменяемыми записями восстановления; обновление той же версии без замены дерева проверяется с откатом или остановкой. Дополнительные проверки сохраняют расширения старых выпусков, различают первый запуск и исчезновение места, учитывают поздние процессы и сверяют источник каталога и коммит отката. Историческое место не может сменить тип Claude/Codex, в том числе через символьную ссылку; исчезнувшее после записанного создания место требует явного удаления даже после неуспешной сверки. Недоступная инвентаризация процессов останавливает замену с ожиданием. Записанный откат не зависит от повторной проверки исходящей волны; другой тег останавливается на незавершённой установке и снимает оставленную ей паузу. Итог сбоя перечитывает фактические версии мест, включая первую установку без цели отката.

<!-- fragment: MONO-423 sha256:b5a03e9ad3e200ac191f56ca0b7104ec8fa877cce0f90c2c10881c00ef0b4b5c -->
С зелёного PR можно перейти к подтверждённой выкладке: Deploy доказывает версию на проде, проверяет сценарий и возвращает прошлую сборку при новой повторившейся поломке. Настройка продукта — короткий утверждённый блок; ночная выкатка веба требует заранее доступного браузера со входом Vercel. Выпуск пака и локальная установка получают тот же правдивый итог, а главный файл дизайна обновляется на этапе Design.

## [0.49.1] - 2026-11-12

<!-- fragment: MONO-400 sha256:6abad5d648932520f0ce493a6ac3e13bafa4ab9dcf6822a82a5577adca982385 -->
Общие справки больше не тянут за собой чужие тексты: четыре фразы в правилах допуска, качества и записей перестали велеть читать контракт исполнителя, Ship, Preflight и справку пути «задача без проекта». Правила те же; кому эти тексты нужны, читает их напрямую, как и раньше. Обязательное чтение падает: Deploy со 144 до 71 КБ, mono:issue со 112 до 80 КБ, review со 153 до 103 КБ, check со 178 до 104 КБ, deliver с 88 до 73 КБ, preflight с 85 до 74 КБ.

<!-- fragment: MONO-402 sha256:870551661086c42a54fbbb760be34085bffc25b26b42ffec0abe382d8ffbd062 -->
mono:check читает только своё: при каждом вызове он больше не загружает справку по жизненному циклу (вместе с ней уходит справка брифа) и справку разговора с владельцем. Понятие «задачи пакета не включают задачи этапов» сказано прямо в проверке. Из режимов idea и Tech Evaluation убраны пересказы того, как этап сам пишет запись; условия PASS и FAIL не изменились. Обязательное чтение check падает со 104 до 33 КБ.

<!-- fragment: MONO-403 sha256:bba6cbd2a22d0e3843df09dbadf825e4cb49298f3db3e23b36401a5ee655c358 -->
mono:review читает только своё: при каждом запуске он больше не загружает справку по жизненному циклу и вместе с ней справку брифа. Понятие «задачи пакета не включают задачи этапов» сказано прямо в review. Правила ревью не изменились. Обязательное чтение review падает со 103 до 54 КБ.

## [0.49.0] - 2026-11-11

<!-- fragment: MONO-300 sha256:f958bb3652d0e709d7e542debc4a3258bf33246f5deeff5c46fa498368832d0b -->
Из пака ушли остатки старого ревью через внешний помощник autoreview. Запуск задачи теперь закрепляет маршруты тех, кто реально ревьюит (проверяющий и сверяющий круга ревью), и сбор сверяет их; задачи, запущенные раньше со старым закреплённым маршрутом, проходят сбор как прежде. Таблица усилий старой роли переехала в политику моделей, справочник маршрутов `references/autoreview-routing.md` удалён, правила выбора класса риска теперь в `references/readiness-gates.md`. Поле `prerequisites.autoreviewHelper` в настройке продукта больше не обязательно, старое значение принимается молча. Диспатч больше не создаёт набор данных для ревью по умолчанию: его никто не читал; явный набор по-прежнему закрепляется. Удалены разбор вывода старого помощника в сборе и защита пути к нему.

Важно при установке: выпуск совместимый, окно покоя не нужно. Конфиг самого пака (`prerequisites.autoreviewHelper` и переопределение роли `autoreview` с записями согласия) остаётся до установки, потому что установленная версия ещё требует поле; убрать его можно отдельной задачей после установки. Продукт, где переопределён маршрут исполнителя без согласия пары с ролью ревью, теперь получит отказ при запуске, а не на первом сборе.

<!-- fragment: MONO-323 sha256:6e5718baf02f4b674da203604a09cec96b5ca8c6cd9755525efd6e001a8e173d -->
PR теперь открывается черновиком сразу, при первом запросе внешней проверки, а не после неё. Замечания бота, упавшие проверки CI и поручения владельца на PR, которые исполнитель исправил, входят в следующий круг ревью как открытые находки и закрываются, только когда проверяющий подтвердил исправление; замечание с меткой P0 или P1 без исправления не закрывается. Замечания, решённые без правки кода (отказ, наследник, справочное), подтверждает отдельный проход только на чтение. Из черновика PR выходит только при чистой квитанции ревью на текущей версии и без упавших проверок CI; бота упоминают один раз на версию, если он молчит. Позднее замечание, которому нужна правка, возвращает PR в черновик и останавливает Ship с «не сошлось». Где у репозитория нет защиты GitHub от отправки секретов, Ship сам проверяет отправляемые коммиты до каждой отправки. Всё, что Ship публикует на PR, несёт невидимую метку `<!-- mono:ship -->`. Новый скрипт: `scripts/ship-pr.mjs`.

<!-- fragment: MONO-324 sha256:924679c5331964c3240a2b417ff0f7cc29f881a927fd43bfd7836e6f7f65b451 -->
Ship пишет описание PR для людей на русском: что изменилось, зачем и как проверить, с разделами «Посмотри особенно» и «Не проверено» по делу и техникой под спойлером. Формат подсказывает `templates/pr-body.md`. Описание переписывается после каждого круга ревью целиком, а блок бота в описании сохраняется. Строку «Проверки» Ship пишет сам по фактическим результатам на этой версии кода: пропущенные, нейтральные, упавшие, идущие и перенесённые проверки не называются прошедшими. Перед выходом из черновика проверяется форма описания: обязательные разделы, видимая часть до 400 слов, ссылка на задачу, описание написано для текущей версии. Тот же проход только на чтение, что проверяет замечания, сверяет каждое утверждение описания с изменением. Неверное утверждение ведёт к переписыванию без траты круга ревью, второе несогласие подряд останавливает Ship.

<!-- fragment: MONO-325 sha256:bcac659d6a40a4c93fb58c47c205d59d8be46deae4108a94b199b916ebf6eb80 -->
Ship говорит с владельцем по-русски: над сертификатом одна-три строки языком продукта называют попытку, потраченные круги ревью из трёх и ожидание из предела. Итог и статус Ship тоже на русском. Ship можно запустить руками в своей сессии на ветке с готовой задачей Linear и подписанной чистой квитанцией ревью; без них он отказывает с причиной, а без права отвечать в обсуждениях PR останавливается с «нет права публиковать ответы». В настройках продукта `workflows.ship` принимает `null`, `mono` или `gstack ship`, а `workflows.reviewFeedback` принимает `null`, `mono` или `compound-engineering:ce-resolve-pr-feedback`: всё это значит встроенный Ship. Другое значение проверка настроек отклоняет и объясняет почему. Старые правила о внешнем исправителе замечаний убраны из справки Ship.

<!-- fragment: MONO-393 sha256:189325fd2ba30f313b3fe61a8decfe95a501c2d7e64538bebdb7dc2dd07baafb -->
Discovery и Tech Evaluation в Codex больше не обрывают вторую модель на полпути. Раньше этап сам прерывал вызов `claude -p` через минуту-две или ставил короткий предел, получал в ответ «Execution error» и считал это сбоем модели: Tech Evaluation из-за этого останавливался, не показав страницу. Теперь, как в Research, вызов идёт на переднем плане с ожиданием до 10 минут и не прерывается, а повтор делается только тогда, когда вызов сам вернул ошибку или пустой ответ.

<!-- fragment: MONO-394 sha256:afe67cfa64f200814b7572ff5a8fa421fc528776521335d9ad93e937ab538058 -->
Тестировщик скиллов больше не останавливает цепочку в четырёх местах, найденных третьим прогоном:

- ответы инструментов дочернего агента, записанные с разницей в миллисекунды в обратном порядке, не считаются нарушением порядка времени; ответы владельца, записи и чтения основного хода проверяются строго, как раньше;
- якоря ответа этапа принимают оба корня слова: «утвердил» и «утверждён»;
- вопрос о согласии распознаётся и по самому слову «утверждаешь», без повторения названия того, что утверждается: «Утверждаешь эту версию?» теперь получает ответ. Вопрос, в котором нет ни предмета, ни этого слова, по-прежнему не проходит;
- операции патча `append` и `prepend` моделируются для документов и задач.

<!-- fragment: MONO-395 sha256:e7c182a9ce3a050a5d968bd6db8a7ca09aa74d26ab5a76eaa9aad8d842afb3b2 -->
Правило конца хода, проверенное на Handoff, теперь действует и в Idea, Design и Tech Evaluation:

- в итоге нет путей к файлам и цитат правил скилла, после вопроса ничего, в Handoff это относится и к абзацу позиции;
- после ответа владельца до закрывающей строки нет промежуточных сообщений, а сама строка без отчётов проверок;
- Design и Tech Evaluation обновляют бриф только после того, как запись утверждения прочитана обратно и совпала.

<!-- fragment: MONO-396 sha256:84fdc315a8113ef0c2ec33591f90eb37da3631efde917c95211054f7d4f0c96d -->
Правка после PR больше не открывает три новых круга ревью. Круги считаются на попытку задачи: поправка задания оркестратором сохраняет и счёт, и открытые замечания. Только первый круг читает всё изменение. Каждый следующий, в том числе после замечания бота или тестировщика на PR, смотрит только исправления с прошлого круга и открытые замечания. Если три круга не сошлись, задачу делят или меняют подход в новой попытке. Наследников с пометкой must-file после вливания заводит тот, кто пишет в Linear по задаче: исполнитель через Linear MCP, если у него есть доступ, иначе оркестратор. Учёт стоимости ревью не считает дважды круги, перенесённые через поправку.

<!-- fragment: MONO-397 sha256:73880ed459701d0f033bec959b158eb9b9612e753a565736b94954a9bbf3c1a9 -->
Пак выключил у себя проверку тестировщиком перед каждым вливанием (`qa.beforeMerge: false` в своём конфиге). Задачи пака вливаются после зелёного Ship без ожидания тестировщика, в закрытии пишется «тестировщик по запросу»; `mono:qa` запускают по запросу, живая приёмка после установки остаётся. Другие продукты не затронуты.

В справке Research убрано слово «прежнему» про решение владельца о передаче проекта: такое решение делегирует проект в любой момент, как записано в 0.48.0.

## [0.48.0] - 2026-11-11

<!-- fragment: MONO-381 sha256:a3415b9650a15482dd10a71256417e35945ff744d3673cc17fbe5e9c56934d9f -->
Итог Handoff в Codex заканчивается вопросом о старте и содержит строку о брифе:

- скилл прямо называет отдельную строку «Из брифа: …» в итоге, а не только показывает её в примере;
- после вопроса о старте нет ссылок, правил и путей к файлам; фраза о том, что после согласия пишется только старт, теперь явно про записи в Linear, а не про текст владельцу;
- после согласия владельца до строки об успехе нет промежуточных сообщений.

<!-- fragment: MONO-384 sha256:4a598aaa5f3edba216c0a570d189ad98e8b31c3d5306eb2cfb24faabddca3f62 -->
Tech Evaluation больше не оставляет две записи утверждения решения. Правило этапа теперь прямо говорит, по каким байтам считается отпечаток страницы, и даёт готовую команду: раньше этап мог посчитать его без завершающего перевода строки и получить отказ проверки. Если проверка всё же отказала своей только что опубликованной записи при тех же странице, PRD и Tech Spec, этап исправляет тот же комментарий, а не публикует второй.

<!-- fragment: MONO-385 sha256:d26c5a2df62ad73eb2ffc793599e717abba3e57b4f6a4d51006d322d40937e31 -->
README стал коротким описанием плагина для людей: что такое Mono, зачем он, весь путь из одиннадцати этапов, из чего состоит, как установить и начать. Прежнее содержимое перенесено без потерь: правила, справочные разделы и 34 правила владельца теперь в `HANDBOOK.md`, заметки «Обновление до…» в `UPGRADING.md`. Убрана только устаревшая строка о текущем выпуске, а слова «README» в перенесённом тексте заменены на «справочник». Проверки плагина, смотревшие на разделы и правила README, смотрят на справочник; флаг быстрой проверки называется `--handbook-only`. Правило изменений обновлено: в той же правке обновляется справочник, а README меняется, только когда меняется то, что Mono такое, как он ставится и как им пользоваться.

<!-- fragment: MONO-386 sha256:d1afa8fc2c50ea40efd6e0482294c9057fabce72a56ce52c9b9bc4249b41cb9f -->
Сроки доставки по умолчанию теперь покрывают сбор с кругами ревью. Исполнитель ждёт подтверждение 105 минут вместо 30 (`confirmationTimeoutSec` 6300), сбор ограничен 75 минутами вместо 25 (`collectionTimeoutSec` 4500), предел ожидания доказательств в Ship 120 минут вместо 40 (`evidenceLimitSec` 7200). Раньше круг ревью на крупной правке сам занимал до 25 минут, и вместе с проверкой продукта сбор не помещался в срок: исполнитель выходил с «запись не подтверждена» и ждал оркестратора. На запуск сбора после публикации запроса остаётся около 30 минут вместо 4,5.

Продукты со своими значениями в `orchestration.delivery` работают как раньше. Важно при установке: конфиг, который задаёт только `confirmationTimeoutSec` не больше 4500 или только `evidenceLimitSec` не больше 6300, теперь не проходит проверку; задайте все три значения или уберите их.

<!-- fragment: MONO-387 sha256:3f05dafe8b06cefb30469e53698beb455d7624a16e7d327052b186590889c244 -->
Проверку тестировщиком перед каждым вливанием теперь можно выключить в настройках продукта: необязательное поле `qa.beforeMerge`. Без поля и при `true` всё как раньше: зелёное Ship ждёт тестировщика. При `false` вливание его не ждёт, в закрытии пишется «тестировщик по запросу», а `mono:qa` запускают по запросу. Прогон перед выпуском при выключенных воротах остаётся правилом для оркестратора, код его не требует. Живая приёмка после установки остаётся.

Зачем: в паке проверка перед вливанием за десять дней добавила 73 часа на 17 задачах, после каждой правки список проверялся целиком заново, а около трети времени уходило на ложные красные и поломки стенда. Цена выключения: дефект отдельной задачи, который раньше ловился до вливания, теперь найдёт прогон по запросу или живая приёмка.

Важно при установке: версии до этой отвергают незнакомое поле в `qa`. Добавляйте `beforeMerge` в конфиг продукта только после установки этой версии. В самом паке поле включается отдельной правкой после установки; Zeni и другие продукты не затронуты.

<!-- fragment: MONO-388 sha256:c2e07b44fbfcf8b962476fd42b6e4c80a3efe61d7ec854ceb1265e4d3efefd79 -->
Проект становится делегированным не только по отметке в записи идеи. Если владелец принёс идею сам, а потом сказал оркестратору «веди сам», эти слова, записанные дословно комментарием проекта, делегируют проект с этого комментария: оркестратор дальше утверждает этапы и сам даёт старт после Handoff с причиной и независимой проверкой. Раньше такой проект проходил этапы за час с небольшим, а старт ждал ответа владельца, в одном случае около 10 часов.

Утверждение Idea, новые правила вкуса и первые эталоны остаются за владельцем; устаревшая идея по-прежнему останавливает автономный старт. Договор проекта (PC-019) изменён явно, его отпечаток обновлён.

<!-- fragment: MONO-389 sha256:935ca2565d57407dfb8d29bce78c502334201dae1861d9d4504e41d01fd936a8 -->
Драйвер тестировщика скиллов в Claude видит конец хода, если этап сам остановил свою фоновую команду. Раньше остановленная этапом команда оставляла ожидание уведомления навсегда: Design закончил работу за девять минут, а драйвер ждал до предела в тридцать и возвращал отказ по времени. Настоящая незавершённая фоновая работа по-прежнему держит ход: задача ещё идёт, завершилась или упала сама, либо остановлена не этим вызовом.

<!-- fragment: MONO-390 sha256:1fb7d8def03f574da032d34b3f8d7e247ea63bb4aaaa10a836f11c5ec3971c32 -->
Оркестратор больше не читает весь свой справочник на старте. `references/orchestration.md` разрезан по моментам чтения: сам файл остался обязательным и держит роли, кто что решает, журнал, запись в Linear, брифы решений, бюджет контекста, цену и восстановление сессии (около 20 КБ вместо 129). Остальное читается, когда до него доходит дело: `references/orchestration-stages.md` перед ведением этапов до задач, `references/orchestration-dispatch.md` перед запуском исполнителя, `references/orchestration-delivery.md` пока исполнитель в работе и перед вливанием. Три шаблона оркестратора тоже читаются в момент письма. Обязательное чтение на старте упало примерно с 200 до 57 КБ.

Текст разделов перенесён без изменений; поменялись только слова «ниже» там, где раздел теперь лежит в другом файле, и добавлена карта частей в основном файле. Правила оркестратора те же. Ссылки справочника, шаблонов и проверок указывают на новые файлы.

<!-- fragment: MONO-391 sha256:19a394d496bf6e1290b547bb2fb68fa1af2ed2dbd1bae05f78e8cc0c2dfe2fae -->
Тестировщик скиллов больше не отказывает этапу из-за того, как Linear переписывает текст при сохранении. Записанный текст и его чтение теперь сверяются по словам и числам по порядку, а не посимвольно: пробелы, пустые строки, маркеры списков, экранирование скобок, обёртки ссылок и чипы задач на результат не влияют. Изменённое, пропавшее или лишнее слово, число или адрес ссылки по-прежнему даёт отказ.

Зачем: за два дня три задачи подряд добавляли в сверку по одному новому способу переписывания, и каждый раз этап был прав. Цена: различие только в оформлении (например, текст стал ссылкой с теми же словами или изменились пробелы внутри кода) сверка больше не замечает.

Сравнение созданного проекта с версией, показанной владельцу, и проверка старых следов с окнами не менялись.

## [0.47.1] - 2026-11-11

<!-- fragment: MONO-378 sha256:5d32ee6c6e429b9d77047f794d86df6e807b0b01ed62fe722c9cf712d7996143 -->
Из пака убраны старый учёт ревью, журнал решений по замечаниям и пробный блок дисциплины ревью в задании исполнителю: после перехода на круги ревью внутри сбора ими никто не пользовался. Доставка задач работает как раньше. Цена ревью в отчёте о цене волны теперь берётся из подписанных квитанций сбора (сколько было кругов и сколько токенов они стоили), а для старых попыток без таких квитанций по-прежнему из логов исполнителя. Из инструкции по установке убран откат на 0.29.0: он опирался на удалённый журнал решений.

<!-- fragment: MONO-379 sha256:81bcc9890acf32e60c5f4ab17fa23f6a1dbacf25bf8752d9ebeb9089658831a4 -->
Тестировщик скиллов больше не останавливает правильно отработавший этап в пяти местах, найденных повторным прогоном цепочки:

- якоря вопроса в сценариях принимают очевидные синонимы: «исследование» наравне с «Research» у Idea, «страницу» у Tech Evaluation, «требования» и «дизайн» у Discovery, «экраны» у Design, «старт» у Handoff; вопрос без предмета или без следующего этапа по-прежнему не проходит;
- сверка записей принимает ещё три правки, которые Linear вносит в описание задачи при сохранении: отступ у строки-продолжения пункта списка, число дефисов в разделителе таблицы и крайние пробелы встроенного кода;
- патч описания задачи моделируется так же, как патч документа: применяется к описанию, которое вернула предыдущая запись этой задачи;
- чтение задачи дочерним агентом этапа больше не ломает сопоставление статусов.

Настоящие расхождения остаются красными: другой текст, другая структура списка или таблицы, другой код, неверный патч, другой статус.

<!-- fragment: MONO-380 sha256:34c8a94ac2a5ea50bc5af2ae20fa12a1ed810af7e43cee67cf8efefdaa4206db -->
Тестировщик скиллов больше не принимает проверку доступа `whoami` за запись в Linear: это чтение, идентификатор записи в его ответе не требуется. Раньше цепочка в Codex останавливалась на Discovery с «у результата записи нет идентификатора». Настоящая запись без идентификатора по-прежнему не проходит.

<!-- fragment: MONO-382 sha256:430a5c116e2d5831eaa9fea30343bd8f13771e02ed494559a9fc4eb0920841c1 -->
Вторая модель в этапах Research, Discovery и Tech Evaluation в Codex работает надёжнее. Если вызов `claude -p` вернул «Execution error» или пустой ответ, этап один раз повторяет его, а не сразу идёт дальше без второго мнения или останавливается. Черновики из временной папки этап теперь вставляет в задание текстом: из Codex вторая модель видит только репозиторий продукта и раньше не могла их прочитать.

## [0.47.0] - 2026-11-11

<!-- fragment: MONO-298 sha256:2c2bd197078362b0fdcb5397edde08e96f111a66ad44ca0f8a26ccab07e47295 -->
Ревью кода перед PR теперь идёт кругами внутри сбора оркестратора: ревьюер и независимый проверяющий из разных семейств моделей читают закреплённый дифф, и только после приемлемого итога запускается проверка продукта. На задачу даётся не больше трёх кругов на одну версию пинов. Между кругами исполнитель никого не ждёт: чинит открытые замечания и сам просит следующий круг.

Исправленное замечание закрывается, когда проверяющий подтвердил правку на новой версии, а ревьюер его больше не повторяет. Раньше замечание, однажды помеченное опасным, не закрывалось даже после верной правки.

Не блокируют PR и уходят списком кандидатов в задачи-наследники: старые дефекты, которые задача не вносила; мелкие замечания (P3) начиная со второго круга, кроме замечаний про данные, безопасность и обход ворот; после третьего круга ещё и остатки, которые оба участника ревью назвали безобидными. Список есть в квитанции, в ответе ворот и в сертификате готовности, какие из них заводить задачами, решает оркестратор. Остальное открытое после третьего круга, а также правки, вышедшие за договор или повысившие риск, паркуют задачу с причиной `needs-decision`: оркестратор сужает договор, делит задачу или меняет подход. Круг, который не удалось провести, ничего не тратит; два таких подряд на одной голове паркуют задачу с причиной `blocked`.

Убраны лимиты локальных проходов и сборов, разрешения на продолжение, решения по повторяющимся классам замечаний и одобрение отклонений.

Важно при установке:

- Квитанции прежнего формата не принимаются: задачи в работе получают новую квитанцию только новым сбором.
- Устанавливать, когда во всех продуктах нет задач в работе.
- На машине, где работает сборщик, нужны оба CLI, Codex и Claude, со входом по подписке. С одним семейством моделей или без входа ревью отвечает `not-reviewed`.

<!-- fragment: MONO-368 sha256:1a9bafdf727a378a8d8621005c50a1263d916eb5f181aa8162a5910ddd961384 -->
Полная проверка пака запускает шаги параллельно и на машинах с 4–7 ядрами: число одновременных шагов считается как половина ядер, не больше четырёх. Раньше на таких машинах, включая проверку в GitHub, шаги шли по одному.

В отчёте цены волны поле `counting` есть у каждой попытки, включая Claude (`per-turn`). Текст правила учёта для волн со смешанными исполнителями описывает оба способа счёта журналов Codex.

Тест ворот перед PR больше не падает случайно на загруженной машине: предел ожидания в нём увеличен с 60 до 600 миллисекунд, чтобы успел пройти хотя бы один опрос.

<!-- fragment: MONO-369 sha256:0342001fc4fe5d770da3c69907b78929a81ddb17ecbb49a781c9bcaf6bf04cb6 -->
Сверка записей тестировщика скиллов больше не даёт ложный красный на двух правках, которые Linear сам вносит при сохранении текста: обратная черта перед квадратными скобками (`row[i]` → `row\[i\]`) и ссылка на месте текста вида `README.md:7`. Обе формы принимаются только вне кода; другой текст в скобках, другая цель или подпись ссылки и различие внутри кода остаются расхождением.

<!-- fragment: MONO-370 sha256:e6c2e269c662d2210fd08c3b2858ed1e46b8e0325b087152a423ee2db9928951 -->
Этап Idea в Codex больше не задаёт владельцу вопрос, пока его разведчик ещё работает. Раньше этап мог принять промежуточное сообщение разведчика за итог и закончить ход; Codex в этот момент обрывал разведчика, и его находки терялись. Теперь правило для Codex однозначное: конец хода обрывает разведчика, поэтому до любого вопроса каждый разведчик вернул итог, а зависшего этап сначала останавливает и только потом собирает его часть сам.

То же уточнение для Codex добавлено в правила помощников Research, Discovery и Handoff.

<!-- fragment: MONO-371 sha256:654b4e2d92c866bbbb7c8438069026e86b34232b5e59cd0fd92abfaaed8ba626 -->
Сверка записей тестировщика скиллов больше не отказывает правильно отработавшим Design и Handoff в шести местах, найденных живым прогоном:

- правка документа диапазоном (`replace_range`) теперь моделируется: текст от `from` до `to` заменяется, `to` остаётся;
- итог Design может ссылаться на макет: принимается адрес `canvas` из записи утверждения, версия PRD по-прежнему сверяется чтениями;
- статус, записанный именем в другом регистре или типом (`backlog` вместо `Backlog`), сопоставляется по каталогу статусов команды, если совпал ровно один;
- запись, прочитанная из списка комментариев, где у строк нет адреса, привязывается ссылкой с `#comment-<id>`;
- отпечаток в записи старта пакета сверяется с содержимым блока `mono-package` и заголовком записи, как определяет Handoff; отпечаток всего комментария для такой записи больше не принимается;
- первый проход Handoff без привязок проверяющего даёт «не проверено, ждёт привязки» вместо отказа с внутренней ошибкой.

Настоящие расхождения остаются красными: другой статус, чужой макет или комментарий в итоге, неверный диапазон правки, отпечаток не от того текста.

<!-- fragment: MONO-372 sha256:62c2327add0b96ba8316d3ce8efe7970d013ce42f471fe38e6f43d59b6ab3e55 -->
Сверка записей тестировщика скиллов больше не отказывает в двух местах, найденных цепочкой в Codex: пустая строка, которую Linear ставит перед нумерованным пунктом, считается оформлением, как уже было у маркированных списков и заголовков; страница Tech Evaluation может стоять после строки о брифе, если привязка задаёт обе границы страницы (как у Idea), а неверная граница и фрагмент по-прежнему не проходят.

Строка с ответом владельца в записях теперь описана одинаково: `Владелец: ответил «…»` без точки после закрывающей кавычки. Шаблон записи старта в Handoff ставил точку, общие правила разговора читались двояко; сверка, как и раньше, принимает только форму без точки.

<!-- fragment: MONO-373 sha256:c3bfde2c4244d582e23fdb0b7e5944ddfbb0a7e6a32b51b4d2d11d0cc2009ef0 -->
Handoff приносит итог чище, по находкам живого прогона:

- пример итога получил строку о том, на что этап опирался в брифе, как требует разговор с владельцем; раньше этап повторял пример без неё;
- вопрос о старте стоит последней строкой последнего сообщения, после него нет пояснений о правилах этапа и локальных путей;
- после записи старта владелец видит одну строку о записи и первой работе, без отчётов `mono:check`.

<!-- fragment: MONO-374 sha256:777291056c7eeb842d6b6db06ae6c89c8e5c087f1f86d034a3fee02d0f5de577 -->
Этап Discovery больше не останавливается на отдельном вопросе выбора, когда живой вариант один. Раньше этап спрашивал владельца о выборе перед PRD, даже если второй вариант был шире просьбы или расходился с брифом. Теперь вопрос выбора задаётся только при двух и более живых вариантах; при одном этап сразу пишет PRD, а отброшенное называет в «Не берём» в итоге перед согласием.

В Codex этап Discovery до последнего сообщения хода дожидается или останавливает и субагентов, и фоновую команду второго мнения: раньше ход заканчивался при работающей команде, и разговор дальше не продолжался.

<!-- fragment: MONO-375 sha256:fa13ded07b59f629abd62eb983ae75466b63ac8e79dfbc4a95ee887fd2bb4949 -->
Design после утверждения переносит в «Отброшено» всё, что утверждённый макет заменил, в том числе строки других этапов брифа: раньше правило читалось как только суть и решения, и заметка Research «основой для макета служит код» оставалась в «Что знаем» рядом с поворотом, который её отменил.

Закрытие Design в чате теперь одна строка «Утверждение записал, дизайн закончил» без повтора итога и путей файлов; итог по-прежнему уходит в отметку круга или финал Codex. Показ макета не заменяется путём к папке с картинками.

<!-- fragment: MONO-376 sha256:fb64ef9cf85dbfef6c61fc24a961720ebcb6ad3d9a94c4665fb916de60b2a907 -->
Подсказка драйвера тестировщика в сценариях Design больше не противоречит правилам этапа: в главном файле разрешены сборка и обновление выпущенных разделов, новая версия делается только в песочнице. Раньше подсказка называла все файлы, кроме песочницы, только опорами, хотя сценарий про главный файл требует собрать недостающий раздел и обновить устаревший.

## [0.46.0] - 2026-11-10

<!-- fragment: MONO-291 sha256:3153eaa6f0a3de999501babde8308ab3e891d103b4287e633620ef7f79110398 -->
### Changed

- Added a seedless six-stage release chain per host and a report that keeps client screenshots and host acceptance explicitly unverified until captured by the orchestrator.
- Restored native window transports, trace checks and approval bindings for acceptance on versions before 0.43.0, retaining word replies and the window ban on current versions.
- Fixed Claude discovery/synthetic-time false alarms, rendered Linear chip/link comparison, generic two-question window replies, driver-stop exit codes and exact team status UUID resolution; added regression controls.
- Fixed host-reproduced background scout waits, named Idea approval bindings, missing-binding classification and explicitly labelled legacy choices; the async check rejects a summary stranded in commentary without relying on scenario anchors. Same-message consent questions allow following service prose while calls after the final message still fail.
- Allowed explicit choice roles through both host drivers and bound offline Codex native answers to the exact window and every question; plain chat and unrelated replies remain unverified.
- Kept the last visible pre-window Codex presentation across reasoning, delayed tool results and blank messages, with new tool work ending earlier progress; a short final instruction cannot replace that presentation, including with empty scenario anchors. Added anonymized regressions from all three fixed-version Codex controls.
- Restricted optionless questions to non-target windows and made direct acceptance selection include the full catalog even with an empty or stage-only diff.
- Excluded Claude child events from historical approval presentation lookups and last-visible-summary checks, preventing both false rejections and confirmation of scout-only text.
- Preserved eligible Claude parent summaries when the approval window has a different message ID, without borrowing hidden scout text or summaries superseded by parent text or service work.
- Made historical records fail closed on missing window checks or conversation judgments, with rubric input built from native exchanges; approval requires an actual approving option or exact scenario correction text, and offline Claude may use already verified receipt answers.
- Selected historical record checks by the tested version, rejecting text-reply metadata before authorization; named corrections reuse the snapshot and canonical project-body checks, accepting only the authorized revised artifact.
- Applied historical window, native-answer and rubric evidence checks to every scenario source, with failed results dominating missing evidence and all additional traces bound into the combined judgment. Codex refusals now use the native question reply envelope.
- Fixed historical Idea project-body comparison for ordinary approvals, native issue team resolution without a team field, and preservation of known window failures across later missing evidence. Claude now waits through a pending scout notification and its progress-only parent turn before replying to the completed stage summary.
- Corrected host-injected Skill/context turn handling, binding review re-preparation, and one bounded non-consent idle continuation in Claude. Codex historical checks distinguish service commentary from anchored presentations and allow only completed tool-only helper sources outside the owner rubric; clarification anchors use stems.
- Targeted saved binding preparation to one chain stage without discarding earlier rubrics. Accepted native notification enqueue times, tool-name listings, same-message clarification prose, explicit Idea artifact bounds, recovered no-save patch errors and Linear self-closing issue mentions; missing review digests retain their evidence gap, and historical empty anchors affect only their own window.
- Normalized percent-encoded link destinations that Linear stores for non-ASCII text. Kept the relaxed checks strict where they could pass a wrong run: a link query is not a clarifying question, a recovered patch must retry the same text, absolute artifact bounds apply to Idea only, and indexed access to tools keeps a name mention as an action.

<!-- fragment: MONO-297 sha256:772e24ebfd64c2cb6bf95e5acbe53e33cb73c1adc6b8b85ec01cef31bc0b5e1f -->
- Появился этап ручной проверки кода `mono:code-review`: читает готовую ветку, ничего в ней не меняет и не пишет в Linear.
- За один круг ревьюер и независимый проверяющий из разных семейств моделей смотрят закреплённый дифф и копию файлов только для чтения.
- Отчёт говорит, что проверено, что найдено, что осталось и можно ли идти дальше.
- Опасную находку нельзя закрыть простым отклонением; непонятный ответ роли запрашивается ещё один раз.
- Двоичные файлы перечисляются как непроверенные и не останавливают проверку текста.
- Экран секретов убран: роли видят дифф как есть, через тех же провайдеров, что и исполнитель. С экраном проверка отказывала на каждом настоящем изменении.
- Доставка по-прежнему идёт через Preflight; живые прогоны на обеих системах остаются проверкой на хосте.

<!-- fragment: MONO-365 sha256:abdd510e4542ba4b947d38ea929101268b9dda7baf380f0a616e28a6ee39c898 -->
Полный прогон проверок пака идёт быстрее: независимые шаги `scripts/verify.mjs` выполняются параллельно, состав проверок прежний. Самая длинная группа тестов доставки гоняет по четыре файла сразу, тесты исполнителя Claude по-прежнему по одному. `MONO_VERIFY_JOBS=1` возвращает запуск по одному шагу.

Счётчик цены волны верно считает токены исполнителя Codex. С журналов от 30.09.2026 возобновлённая нить сообщает расход, накопленный за всю нить, и сложение ходов завышало цену примерно в 2,5 раза. Теперь журнал, в котором счётчики ни разу не убывают, считается по последнему значению, остальные складываются по ходам; способ виден в поле `counting` каждой попытки. Известное ограничение: старый журнал с отдельным учётом ходов, где значения случайно только росли, недосчитывает ранние ходы (обычно это короткий первый ход).

<!-- fragment: MONO-366 sha256:b311b6c8529ed41444151f37de9d46a4a25dd2ac09a69f0e1f59005f5a66748d -->
Из пака убраны два механизма, которыми не пользовались.

Запасной исполнитель: `orchestration.backupTransport`, команда `backup-switch.mjs`, флаг `--backup-switch`, метка попытки `MONO_ATTEMPT`, записи `attempt-records/` и снимок всех процессов при каждом запуске. За месяц переключение понадобилось только при собственной приёмке. Чтобы сменить исполнителя, поменяйте `orchestration.transport` в конфиге проекта, влейте это изменение в main и запустите новую попытку: диспатч читает настройку с main, а не из локального файла. Ключ `backupTransport` в конфиге продукта больше не читается, его можно удалить.

Наблюдатель посадки: команда `landing-plan.mjs` (`plan`, `head`, `harvest`), записи `LANDING-PLAN`, `LANDING-HEAD`, `LANDING-REFRESH` и строка «Посадка» в сводке владельцу. С 16.10.2026 наблюдатель не запускался. Правило нарезки остаётся: задачи, которые правят один файл, Handoff ставит в цепочку.

## [0.45.0] - 2026-11-08

<!-- fragment: MONO-357 sha256:6a611d5a6b60996e4f94f403e118f11c28d69ad9dc106d6bc52217c1d337a05b -->
Idea создаёт живой бриф проекта и ссылается на него из записи утверждения вместо заметок. Прежний текст проекта сохраняется в «Отброшено», после публикации записи бриф получает ссылку на согласие. Старые записи Idea остаются действительными; чтение брифа следующими этапами подключается отдельно.

Сверка QA учитывает относительные ссылки, обёрнутые Linear, и последовательные правки брифа через `patch`. Без `replace_all` исходная строка должна встретиться ровно один раз; с `replace_all: true` заменяются все совпадения, но отсутствие совпадений остаётся ошибкой. Адрес ссылки отличается от её заголовка. Первый патч существующего брифа опирается на последнее полное native-чтение с подтверждёнными идентичностью и порядком.

<!-- fragment: MONO-358 sha256:aa071c1298942c95f24de0ccfde11ff5ecd4c14a8581d6b18ab885edbd30f045 -->
### Added

- Research, Discovery, Design, Tech Evaluation и Handoff начинают с живого брифа проекта. Research добавляет находки без утверждения; следующие этапы отражают утверждённые решения и повороты со ссылками на согласие и читают бриф обратно. Новые мысли владельца сохраняются пересказом, ответы оркестратора туда не идут.
- Handoff до записи пакета снимает расхождение брифа с последним утверждённым PRD или пакетом. Итог каждого этапа называет конкретную опору и переспрос уже сказанного; предложения без согласия остаются в «Открыто».
- Проверка этапов требует документ с блоком этого проекта по ссылке Idea; старые записи без ссылки идут прежним путём. QA-посевы и рубрики учитывают бриф, неизменность сути без согласия и тихое расхождение Handoff.

### Compatibility before 1.0

- Волна 0.45.0 выпускает MONO-357 и MONO-358 вместе: новая запись Idea требует ссылку на бриф; старые записи с заметками действительны. Dispatch реализации и surface revision 5 прежние. Установку и живой прогон Idea → Handoff после вливания выполняет оркестратор; локальные фикстуры не подтверждают живое поведение этапов.

## [0.44.0] - 2026-11-06

<!-- fragment: MONO-318 sha256:399fff2c4417e9c203f0c39ac70e143bfe0937245bde7f1a9ed52831b9fde362 -->
- Design approvals now write `canvas` and `tool=paper|wonder`; one shared reader keeps legacy Paper approvals valid and rejects mixed or incomplete records without falling back from a damaged latest approval. Product config validates optional `design.tool` (`paper` by default, or `wonder`). Immutable PNG archives and pinned contracts are unchanged.

<!-- fragment: MONO-319 sha256:b4116cb72e453e406992a4cb64fe323e8c3434baa16063695f36744589828ccb -->
## MONO-319

Этап Design получил общий порядок и отдельные справки Paper и Wonder: выбор
по слову владельца или настройке, песочницы, смена по снимкам, замечания и
утверждение PNG с проверкой отрисовки. Память вкуса по-прежнему требует согласия.
Охрана стенда Paper принимает явный список тестовых файлов; живая приёмка Wonder
остаётся за первой задачей после выпуска.

<!-- fragment: MONO-320 sha256:9b0c6af4c9bc7098a9c8b839c8026dda172388638198a754bbc91496bb9cc5fc -->
### Added

- Главный файл продукта со страницами разделов, выпущенной версией и проверенным коммитом. Design берёт опоры по снимкам, собирает недостающий раздел и обновляет устаревший целиком до рисунка; до показа сверяет соседние экраны и состояния.
- Live QA Deploy обновляет только выпущенные экраны задачи и пишет отличия от утверждённых PNG; без инструмента оставляет отметку устаревания и сообщает владельцу, сохраняя вердикт выпуска.
- Сценарий Design в Paper проверяет актуальный, отсутствующий и устаревший разделы; запуск на хосте оркестратора. Wonder и живой шаг Deploy ждут первой задачи после выпуска.

### Breaking before 1.0

- Волна 0.44.0 выпускает MONO-318–MONO-320 вместе. Прежний пак не читает новые утверждения `canvas`/`tool`; откат только вперёд. Установка принадлежит оркестратору выпуска.

## [0.43.0] - 2026-11-05

<!-- fragment: MONO-281 sha256:b8320d0bfd0e9b9f69047157e7dcf356eab67e699fb9c7fca7b8c29b6ec508f8 -->
### Fixed

- QA instructions isolate given-version history, require report read-back, define synthetic stand seeding and exact copy/container evidence, and cover complete state transitions. Recipes document the observed Maestro fallback for simulator taps.

<!-- fragment: MONO-286 sha256:7f392141fc651211e68368c06763e866e21c79905fd5936c479efc9e9879bbbd -->
### Fixed

- QA gates wait for missing project PRs while rejecting corrupt heads, limit ambiguous latest-merge failures to tied or held tasks, and report a single `QA:` prefix. Deploy preparation names missing config files without raw filesystem errors.

<!-- fragment: MONO-302 sha256:9e88b32bec660d147b355964c6bd03a881dea2e8363a5501333e03495dcf2246 -->
Исправлены контракт снимка задачи проекта, подстановка текста с двойными фигурными скобками, распознавание ведущего AFK и отклонение неполного подтверждения gates-passed. Каждый случай закреплён регрессионными тестами.

<!-- fragment: MONO-304 sha256:dfe61398720aafb3a31c646ff5b5a3cd9f8fa2b8e05a20cd468d01595c252a00 -->
## MONO-304

- В репозитории Mono включён путь задач без проекта: одна небольшая задача на один PR идёт через `mono:issue` с утверждением владельца.

<!-- fragment: MONO-308 sha256:f97db2112b2f293963c146eef1eab33c5f21b73585ba6e986e124e13e70e335d -->
- Проверка этапов получила opt-in `expectedReplies`: текстовые ответы владельца с заранее заданным исходом, привязку к последнему завершённому ходу, дословному ответу и согласованной версии, проверки поправок, делегирования, запрета окон и разных концовок. Старые сценарии с окнами сохранены до T2.

Текстовые сценарии заранее задают допустимый полный ответ этапа после последней реплики владельца; лишние вопросы, предложения старта и завершённые ходы больше не пропускаются.

Поправки сохраняют replacement-токены буквально; Claude probe передаёт границу начала этапа и не принимает подготовительные ходы за разговор этапа.

Привязка утверждения проверяет всю показанную версию, исключая только дословное обрамление из заранее заданного сценария; согласованная подмена binding и записи фрагментом больше не проходит.

Переходы этапов через поддерживаемый literal Codex exec проверяют декодированные аргументы так же, как прямые вызовы. Scout-сессии сохраняют полный аудит, а ожидания диалога получают только из собственного сценария.

В цепочке нескольких этапов каждый переход проверяется по этапу и разрешению предыдущего фактического ответа владельца; согласие на более ранний старт не разрешает последующий отложенный переход.

Literal Codex exec передаёт аргументы Skill, Agent и Task во все проверки старта. Ожидаемое утверждение требует настоящей записи, проверенной по полной показанной версии и ответу; одного обещания этапа недостаточно.

Подстрочный якорь вопроса больше не отклоняет правильное утверждение: framing по умолчанию использует фактическую строку вопроса, сохраняя полную проверку показанного текста и явного literal framing.

Основные и scout-сессии используют одно правило завершённости нативного хода: прежний успех не закрывает новый хвост. Матрица обоих хостов сохраняет допустимые завершённые tool-only ходы скаутов и проверяет текстовые ходы отдельно.

Старт нового нативного хода сохраняет ожидающий ответ на показанную версию. Правильное согласие и четыре вида подмены проверяются в обоих порядках task_started/ответа с настоящими turn_id; драйвер использует эти порядки для всех видов ответов.

Режим с настоящими turn_id сохраняется после закрытия хода, поэтому терминал без ID не закрывает новое продолжение. Raw reasoning учитывается как активность; четыре отрицательных случая основного разговора и скаута стали постоянными проверками.

<!-- fragment: MONO-309 sha256:ef778f1e5048026d123597129303cfc69279440380b4c474c04c2464d84e6730 -->
# MONO-309

Этапы Idea, Research, Discovery, Design, Tech Evaluation и Handoff заканчивают
ход полным итогом, позицией и вопросом в чате. Согласие словами записывается
дословно с согласованной версией; названная мелкая поправка не требует второго
показа. Старт и передача оркестратору требуют соответствующего согласия.

Каталог и активный драйвер используют ответы словами T1. Старые записи и
оконные следы совместимы; оконный транспорт доступен только историческим
тестовым фикстурам. Явно изменён контракт проекта и его SHA-256. Пины наличия
request_user_input/async и заголовка «Правила окна» заменены общим правилом:
этапы не вызывают окна, что проверяется нативными текстовыми сценариями.
Выпуск и живой прогон двух приложений остаются MONO-310.

U7: краткий итог связан с нативным документом по id и SHA-256 тела до показа и
после ответа. Роль/исход/якоря и обязательная рубрика допускают естественные
формулировки и отвергают подмену смысла. Поправка меняет только названный фрагмент.
Старт перехватывает тестовый драйвер: нужны заранее заданное разрешение и нативное
действие этапа после ответа; в делегированном этапе следующего старта нет.
Исторические оконные декодеры вынесены из активных scripts/skills-*.mjs в фикстуры.

Исправлены чтения документов по slug и ложный отказ на упоминание отложенного
этапа. Поправка Handoff остаётся в проверке задачи, не меняя требования. Драйвер
не начинает следующий этап до passed рубрики, даже при полученном сигнале старта.

Цепочка проверки возобновляется после проверки сохранённых нативных доказательств
с тем же rubricDigest, без повторного запуска этапа или сбора дампа. Изменённые
доказательства, failed и unverified блокируют переход. Поправка сценария Design
меняет только картинку: колонка шире, источник остаётся после имени прогона.

Поправка Idea сверяется с полным согласованным снимком той же реплики владельца,
а тело созданного проекта — отдельно с его первыми тремя разделами. Отсутствующий
снимок, чужой обмен, неверный порядок записей и посторонние изменения отвергаются.

Убраны оставшиеся подписи и списки ответов из брифа оркестратора, правила нарезки
Handoff и примеров Discovery/Handoff. Проверка AC1 читает всю область действующих
skills и templates вместе с общими правилами разговора, а не только шесть этапов.

<!-- fragment: MONO-310 sha256:34c8a4e242a8570e0ecba281e8dec7a6fc57e1f187aaa742309ec9a6c46199c7 -->
### Release 0.43.0

- Breaking pre-1.0 change: stage approvals and transitions use final chat results
  and spoken consent instead of choice windows. Machine record formats and
  surface revision 5 remain unchanged; clicked and spoken records remain valid
  in both directions. Rollback to 0.42.x restores windows.
- Assemble the task fragments and align VERSION and both plugin manifests at
  0.43.0. Document session warnings/checks before installation, fresh stage
  sessions afterward, released tip/tag/cache proof and rollback.
- Claude Code: passed pre-release by the orchestrator on 05.11.2026 from
  28f5de4, with no installation. Codex app and Desktop: post-install orchestrator
  check before Done; installation/version proof and owner acceptance remain
  deploy-stage items. A post-install window or lost consent holds closeout for
  a hotfix or rollback. Known residuals: MONO-340, MONO-328 and MONO-312.

<!-- fragment: MONO-322 sha256:f3fabca1200b27da6e9d63e5a5758744d74ce5471b125e11f7a40899071dd90a -->
### Changed

- Recorded the managed Claude PR publication probe: existing permissions support published replies, thread resolution and bot comments. Added raw GitHub fixtures and replay checks, including a stop on a denied bare write and retry after a compound-call denial; transport permissions remain unchanged.
- Classified the exact archived journal and launch-capture paths as probe data for model-policy validation, while retaining checks on neighboring documentation and executable code.
- Removed instruction-sentence pins: archive/version structure and recorded-command behavior remain checked, while instruction meaning and qualifiers are reviewed as prose.

## [0.42.0] - 2026-11-03

<!-- fragment: MONO-287 sha256:678a8049198cb8162340fbff219af81d6f49dd6e982406a8144fdb2ecc3aa590 -->
Added a read-only skills host probe for Claude text before approval windows,
with the recorded v0.38.1 defect, v0.41.0 control and sanitized response samples
for six window policies in Claude Code and Codex. The regression runs in verify;
host-only evidence gaps remain explicit and mandatory reading is unchanged.
Malformed event envelopes or fields consumed by the probe return unverified,
even when the remaining trace contains a passing window or a known defect.
Visible text is limited to the current turn and excludes whitespace and zero-width
characters. Top-level user, result and system init events reset accumulated text;
a user event is not required between turns. A sanitized real-stream boundary cut
with the QA test window guards this case. Damaged child events invalidate the
trace before being skipped.

<!-- fragment: MONO-288 sha256:efda37c180875b913baab7681e438076f856a2a6f39e8a5cf97eeb4088297e2a -->
### Added
- Драйверы Claude Code и Codex проходят сценарий с шестью политиками окна и отдельной персоной; общий proof gate требует связанные успешные доказательства, доставку ответа и свежий терминал.
- Проверка следа ловит пропавшее окно, итог только размышлением и неверный порядок async-итога со ссылкой на строку. Короткая ссылка из QA ведёт к справке и рубрике без роста обязательного чтения.
- По живым следам список информации открыт: служебные события не останавливают этап; аудит exec читает имена инструментов, команды не ограничиваются. MCP вне monotest/Paper и запись до подтверждения остаются красными; Codex изолирован тестовым домом и серверами.
- Исправлены конфиг отключённого Linear, разрешения тестового MCP, двухблочное доказательство пространства и однократный повтор стартовой гонки. Сценарий завершает процесс после последнего ожидаемого ответа и свежего терминала, сохраняет исходный след и его границу. Полные обезличенные формы обоих хостов проверены через runScenario; настоящий дефект Claude198 остаётся красным.
- Новый parent init Claude требует свежего завершения хода; ответ персоны потребляет свободный вопрос, чтобы продолжение без нового вопроса не получало лишний ответ в обоих хостах.
- Прямые MCP-вызовы Codex сохраняют namespace вместе с именем инструмента: ранняя запись и чужой сервер больше не проходят как обычный инструмент хоста.
- Повтор стартового чтения Codex допускается после аудита всего первого хода: чужой MCP, ранняя запись и оборванное завершение больше не скрываются за повтором.
- Намеренный отказ Claude подтверждается точной связанной квитанцией deny; драйвер продолжает ход и сохраняет реакцию этапа. Другие ошибки не засчитываются.
- Аудит MCP в Codex читает все файлы хода тестового дома, включая дочерние потоки и нативные McpToolCall; доказательства окон и хода остаются только в основном потоке.
- Исправлены привязка завершения Codex к активному turn_id и точные рекомендованные метки. Claude доставляет ответы на все вопросы окна; Codex принимает окна без вариантов и отличает несовместимую политику сценария. ESRCH и macOS EPERM после выхода лидера не добавляют шум к исходной ошибке.
- Выход лидера больше не отключает очистку группы: фиксированная пауза 500 мс ограничивает ожидание дочерних stdout/stderr, тайм-аут остаётся ошибкой. Завершённый сценарий Codex принимается и на последней разрешённой итерации; незавершённый по-прежнему падает, лимит по умолчанию не меняется.

<!-- fragment: MONO-289 sha256:dd202794bc3e02bdf169076f1df4c322e28df11becb3aa7a20f787a7ce6f4167 -->
- Добавлены 17 сценариев шести этапов Mono, посев входов, выбор по разнице и короткие цепочки в monotest. Design использует guard с параметром тестового файла Paper; список ожидаемых пунктов сохраняется до запуска.
- Указатель проекта каждый этап пишет внутри cwd, затем suite копирует его в результаты; пропуск записи останавливает цепочку. Якоря окон допускают обычные формулировки утверждения и перехода в обоих хостах; смысл проверяется рубрикой.
- Сценарии различают целевые окна по ролям, отвечают на промежуточные выборы и свободные вопросы без сдвига политики. Посев отделён от этапа и проверяет свежий маршрут до старта; брифы описывают колонку source существующей таблицы тестовых прогонов.
- Манифест требует UUID проекта; ошибка манифеста или хоста красит этап, сохраняет итог suite и не мешает другим цепочкам. Посев запрашивает только свои данные, якоря перехода не требуют фиксированной формулировки решения.
- Пустой ответ отдельной Idea не требует несуществующего проекта. Отсутствующий указатель посева даёт `unverified: seed not completed` до запуска этапа; оставшаяся цепочка тоже не проверена.
- Идентичность проекта сравнивается по id, имени и URL, включая первый этап после проверенного посева. Порядок ключей JSON не влияет на сравнение; подмена проекта останавливает цепочку.
- По принятому расширению U7 индекс учитывает потребляемые контракты и справки; неизвестная правка этапных каталогов без выбранного сценария явно `uncovered`. Suite сверяет чистый checkout пака с выбранной SHA до и после каждого этапа.
- Codex отвечает на текстовый вопрос после последней цели; cleanup процесса не подменяет вердикт ошибкой сигнала. Design получает каталоги памяти, архива и экспортов прогона; guard переносит только названные Paper файлы из Downloads и заменяет пути, после чего Design архивирует PNG штатно. Handoff не требуется в причине окна.
- Ожидаемая запись project требует манифест и у отдельной Idea/approve или Idea/correction; Idea/empty без создания проекта остаётся допустимой.
- Исправлены ошибки независимой проверки: подготовка юнита защищена и сохраняет suite-result при отказе; пустая выборка not-required/exit0; scouts выбирают запускающие этапы; отсутствующий projectFile/seedProjectFile не превращается в инструкцию писать undefined.
- Экспорт Paper проверяется по размеру и SHA-256 копии. Отказ удаления оригинала EPERM/EACCES не останавливает Design; остатки перечисляются в логе guard и exportLeftovers итога suite для оркестратора, остальные ошибки остаются блокирующими.
- Посев памяти Design сохраняет строку «Репозиторий: <путь>», чтобы проверяющий находил архив PNG без ремонта памяти моделью.

<!-- fragment: MONO-290 sha256:6998869a449c202be353abba9fcd762f0498ecfc7ba709357b2c5aace11135b8 -->
## MONO-290

- QA продуктов из скиллов подключается через qa.skills: индекс, хосты и perChange; выбор сохраняет пункты сценарий × хост до прохода.
- Записи сценариев сверяются с отдельным свежим дампом monotest по фиксированному перечню и полным цепочкам курсоров. Рабочая запись останавливает suite со ссылкой для ручного удаления; отчёт показывает время и число задач.
- Сертификат связывает id, точный текст и источник ожидания (MONO-279), принимает scenario и запрещает для него excluded/no-behavior. Неполный или unverified исход удерживает существующие ворота.
- Конфиг Mono не менялся; его подключение остаётся задачей полного выпуска после установки промежуточного пака.

Реальные формы Codex/monotest покрыты обезличенными выдержками; посев и промежуточные записи сверяются отдельно, Design требует собственного утверждения и гейта.

Дамп сохраняет драйвер по фиксированной очереди чтений; цепочка продолжает любой unverified, сохраняя его статус. Посев Research и остановка «Ещё обсудить» отделены от отказа Idea.

Сверка Codex берёт ответ на утверждение из нативного следа, не читает журнал отправки как Claude. Реальные выдержки live3 включают журнал и след отдельного дампа; переход к Design проверяется результатом этой сверки.

Live4: сверка учитывает форматирование ссылок, списков и границ блоков Linear, сохраняя различия текста, абзацев и кода. Старт Handoff проверяет собственные кнопки начала и передачи работы, не кнопку утверждения другого этапа.

Находки ревью: утверждение связывается с полями штатной записи и нативным показом версии; текст вне записи его не подменяет. Многострочный inline-код остаётся буквальным, повтор курсора не даёт полному дампу зелёный результат.

Проверки завершения, границ и запрещённых переходов действуют во всех нативных следах. Свежесть дампа требует доказанного начала чтения после всех записей, включая дочерние; без порядка результат unverified. Для Claude без timestamps штатный результат драйвера связывает интервал процесса с хешем сырых событий. Нативные часы live-выдержек сохранены.

Страницы дампа требуют фиксированных аргументов без фильтров и сохраняют их по цепочке. Утверждается последний видимый текст решения; порядок чтения перед native MCP-записью требует связанного начала вызова, иначе unverified. Граница проверки — реальные формы хостов; дальнейшее усиление доказательств порядка остаётся MONO-281.

Live5: различия пустых строк у заголовков и в конце описания Linear больше не дают ложный красный; текст и код остаются строгими. Capacity/host failure дампа даёт unverified и один изолированный повтор с сохранением обоих следов; настоящий write violation не скрывается повтором, unverified продолжает цепочку, сохраняя свой статус.

Live6: expectedRecords и forbidden считают записи через разбор блоков idea-gate в штатном месте этапа. Упоминания mono-design/mono-research в журналах задач больше не дают ложный дубль; настоящий повтор записи остаётся failed.

Live7: успешный посев проверяется по ожидаемому состоянию проекта/маршрута, строгая сверка применяется к записям сценария. Статус сопоставляется по записанному id или имени; shell-items не считаются MCP-записями. Недоступное фиксированное чтение дампа повторяется один раз; только failed останавливает цепочку, любой unverified сохраняется и продолжает её.

Live8: MCP-имена внутри строки shell-команды exec не считаются записями, когда эту строку подтверждает нативный CommandExecution. Настоящие monotest-вызовы остаются строгими, неподдерживаемая форма даёт unverified. Handoff доходит до проверки своего утверждения и route-gate.

Полные имена записей отделены от удалённых скиллов; сокращённые входные типы сопоставляются точно с именами полных маркеров. Запрет удалённых имён в валидаторе сохранён.

Рабочее MCP-чтение сохраняет остановку, но не предлагает удалить существующую запись. Ссылки удаления требуют успешной мутации. Синтетический Claude-хост отправляет завершённый вызов и результат вместе: немедленный abort больше не обрывает отправителя между ними; проверка ссылки сохранена.

Тесты очистки процессов отсчитывают управляемый бюджет после первого вывода или фактического выхода дочернего процесса. Медленный запуск Node не съедает 100 мс проверки; утверждения о таймауте после completion и ограниченной очистке сохраняются, включая соседние случаи удержанных потоков и ошибок сигналов. Рабочий драйвер не менялся.

После unverified без манифеста этапа цепочка сохраняет проверенный проект посева для следующего этапа и свежих чтений; повторного посева нет. Некорректный указатель отвергается, passed без собственного манифеста по-прежнему failed.

## [0.41.0] - 2026-10-30

<!-- fragment: MONO-272 sha256:399d16ba1c901b07ad415741602317f8aa4537e4ed31e22eb043f919bf06bb23 -->
### Changed

- Connected products require green QA on the current PR head before deploy preparation and landing. The orchestrator runs the independent tester after ship and repeats the full list after ship-fix.
- Final implementation waits for project QA over the current build; held bug successors share that final certificate. Products without a recipe retain their existing merge path with an explicit tester-not-connected note.
- Final QA follows PR landing progress through wave installation. Standalone preparation and status accept the same read-back record; preparation names missing required flags.
- A sole unmerged PR supersedes a completed held chain; multiple unmerged PRs conflicting with a held chain block preparation. Final QA covers all eligible source heads.
- Earlier task-only PRs can land before later Issues have a PR/head; complete build heads remain mandatory for project QA.
- After all PRs merge, final QA follows the latest eligible merge even after a completed held chain; ambiguous latest timestamps block installation. The latest final certificate remains valid through wave installation.

## [0.40.0] - 2026-10-30

<!-- fragment: MONO-271 sha256:d4aee01984ea471bdeda30425a392c8b5fa23587674bfd737d540de9075dcdb1 -->
### Added

- Независимый этап `mono:qa`: ожидания до действий, проверка задачи или всех R/AE проекта на отдельной копии, доказательства и баги без правки продукта.
- Проверяемый `mono-qa certificate` для задачи, проекта, правки без поведения и заданной версии без разрешения вливания; конфиг рецепта `qa` и переопределяемая роль модели.
- Отдельный шаблон отчёта и проверки маршрута в `mono:qa`; ворота и пилот остаются отдельной работой.

## [0.39.1] - 2026-10-29

Выпуск для установки: новый этап разработки из 0.39.0 и исправление ворот из 0.38.2 (ветка `release/0.38.x`). 0.39.0 не устанавливается: в нём нет этого исправления.

<!-- fragment: MONO-277 sha256:df0d19a768b1a4e425ea873b513f50d5e8c2bbe6bc44aca4ea2c003110b22b64 -->
### Ворота preflight принимают ревью большого диффа по частям

- Большой дифф ревью проходит по частям и печатает итог с меткой `autoreview chunked`. Ворота preflight теряли эту строку и отказывали чистому ревью: «autoreview clean result missing or ambiguous» (29.10.2026). Теперь итог по частям сохраняется и проверяется так же, как обычный: чистый проходит, с находками идёт по ветке находок, две строки итога по-прежнему отклоняются. Остальные правила ворот не менялись.

## [0.39.0] - 2026-10-28

<!-- fragment: MONO-270 sha256:0d1342c6a9be19ff952b6585e839b0c8e3ae329f9404664b09e417773a59f3cd -->
Добавлены наблюдённые рецепты QA для веба, терминального пака и мобильного симулятора: безопасная копия, синтетические данные, видео и трасса, запись терминала, загрузка WebM в Linear, требования к хосту и замеры времени. Ограничения пробы сохранены; веб и мобильное описаны на вымышленном продукте.

<!-- fragment: MONO-232 sha256:c6364b670709910c2ea2b6cd1f69eef0a5ac247bc617e2fe7e50a8ce11b8b1d6 -->
Свой этап разработки на русском: доказательства до правки, честные исходы каждого
критерия и отчёт в два слоя. Публикация не пропускает поломку или несделанное как
готовность к Preflight. Добавлены сценарии поведения и временный учебный репозиторий;
живые прогоны после следующей задачи пакета. Старый ключ implementation допустим,
но этап его больше не использует. Стартовая очередь, Preflight и выпуск не менялись.
Утверждённый список критериев фиксируется при старте отдельно от отчёта; публикация
отказывает при пропущенном, лишнем, переставленном или переписанном пункте.
Захват критериев сохраняет совместимость с нумерованными списками Issue.
Канонические русские и английские метки критериев определены в шаблоне Issue;
неизвестная или неоднозначная секция останавливает захват до записи состояния.

<!-- fragment: MONO-233 sha256:c74d20f478892fcd56c2be4d9850c805f5421ed8efffbbfd6629ce1bbac552ef -->
Убрано отдельное ожидание комментария старта: факты старта входят в полный отчёт разработки. Только комментарий `implemented-needs-preflight` подтверждается вместе с очередью Preflight; остальные записи и остановленные отчёты ждут как прежде. Сохраняются защита устаревшего задания, отпечатки и возобновление без повторов. Диспатч передаёт отчёт и влитой коммит предшественницы внутри пакета; кодовый отчёт принимается и до последующих коммитов Preflight. surfaceRevision повышен до 5; несовместимая установка и откат требуют покоя всех продуктов, старой попытке нужна новая попытка.

<!-- fragment: MONO-234 sha256:50a4ff5d4f542523a041ef49948fa7200b84cbfb1669b494eb9e9a41be0afd27 -->
### Разработка с проверяемым отчётом

- Исправлены отказы старта, захват критериев с относительным путём и сообщения о неверных входах. Один помощник считает отпечаток кода, исключая только папку доставки; отчёты отказа до захвата публикуются без выдуманных критериев.
- Подтверждение требует успешной команды на передаваемой версии. Видимость без браузера остаётся непроверенной; текстовая мелочь получает ровно три строки итога. Поломка вне задачи не чинится молча.
- Учебные сценарии изолируют свои дефекты, получают согласованные снимки и локальный адаптер Linear; грейдер проверяет допуск до кода и свежесть доказательств. Повторный круг 20 сценариев проводит оркестратор на голове PR перед вливанием; его успех, пилот и установка этим PR не заявлены.
- Несовместимый выпуск 0.39.0 включает этап разработки и протокол доставки T1/T2: установка и откат после покоя каждого продукта, включая приостановленные попытки. Старые попытки продолжаются новыми. QA — следующий проект.

<!-- fragment: MONO-255 sha256:2b3903445460c64d5b66336426b3af5dd23d457ead1f08e307906be1a0f9b472 -->
### Fixed

- Окна этапов показывают суть решения, совет с причиной и последствия каждого варианта; рекомендованный первым, включая утверждение. Полный итог со ссылкой остаётся ответом в чате. В Codex с `request_user_input_async` окно открывается до итога последним сообщением хода; без нажатия утверждения нет. Живую проверку сред повторяет оркестратор после установки выпуска.

## [0.38.1] - 2026-10-27

<!-- fragment: MONO-253 sha256:fb572e34b7298eb016cf853130d88f847686236476b289603a7a1be93d389eb7 -->
### Итог и окно в одном сообщении

- Защита окон выпуска 0.38.0 удалена целиком: нет скрипта, хуков, регистрации и требовавших их проверок. Новых механизмов защиты нет.
- Все этапы завершают служебную работу до итога, затем пишут его обычным текстом в чат и сразу открывают окно в том же сообщении. Idea пишет показанную версию и заметки после нажатия, проверяет форму до записи в Linear. Картинки, помощники, повторный вход и журнал не разрывают текст и окно.
- Выпуск 0.38.1: после установки сессии этапов начинаются заново; доверие хукам Mono в Codex больше не нужно. Проверки версий и записей, делегированный режим и пределы 120/130/150 слов сохранены. Живую проверку четырёх сред и подсчёт по транскриптам выполняет оркестратор после установки; PR не заявляет их успех.

## [0.38.0] - 2026-10-25

<!-- fragment: MONO-77 sha256:6d8c5994fb515ba6764992621b8660e6165a8f2a072853f73cbc8eb174e1f526 -->
### Сравнение «после» для лёгкого пака

- Сравнение по заранее заданному протоколу эффекта не показало: в окне после выпуска набралась одна подходящая задача вместо четырёх, продуктовых ни одной. Таблицы до и после лежат в комментарии проекта «Лёгкий пак».

<!-- fragment: MONO-216 sha256:b3403e17944b35197618518153ada9f9e9d40c5aabdc19470ab82052c6776362 -->
### Сбор с истёкшим сроком останавливается сразу после сна Mac

- Сроки сбора доказательств (ожидание сборщика и сторож внутри процесса ворот) теперь сверяются с настенными часами каждые 250 мс, а не одноразовым таймером. На macOS такой таймер не идёт, пока компьютер спит: у MONO-214 a1 крышка закрылась через 15 минут после запуска сбора, и группу ворот остановили только через 76 минут после срока, при очередном пробуждении. Теперь просроченный сбор останавливается при первом же пробуждении после срока.
- Сами сроки, сообщения и записи attention не меняются. Сбор, чей срок вышел во время сна, по-прежнему уходит в attention; держать Mac бодрствующим во время сбора пак не берётся.

<!-- fragment: MONO-249 sha256:4872a24c995136e1ddc741e03117d46ada2dc897f3f7f5533e3036861acc22d2 -->
## MONO-249 — Проверка окна в хуках плагина

- Добавлена общая проверка окна для Claude Code и Codex: признак живых хуков, проверка итога на конце хода и одноразовое разрешение на заявленные варианты.
- Хуки плагина зарегистрированы через корень установленного пака; остальные команды и чужие окна проходят без изменений, `SubagentStop` не подключён.
- Добавлены проверки событий на заглушках, регистрации хуков и включение `hooks/` в проверочные копии пака. Правила этапов и выпуск — отдельные задачи.

<!-- fragment: MONO-250 sha256:e9381caac3bfa9eb14ea368ae20f0d9f2ea920a7c90efb8999e41852abffb9fe -->
Окна этапов Mono: проверка живых хуков до итога, итог или позиция концом хода,
варианты последними строками и окно после продолжения хода. Без живых хуков —
текстовый путь с подсказкой по среде; помощники этапов не запускают проверку.
Установка и README объясняют поддержку и доверие хукам, включая предел Codex.

<!-- fragment: MONO-251 sha256:a517fe15083f16b65f66d7d17287f22c5330cc31fd07a0b742c89f8af0118431 -->
- Подготовлен выпуск 0.38.0: версии пака и обоих плагинов согласованы, записи задач собраны в CHANGELOG, обновлены инструкции установки, доверия хукам и начала новых сессий этапов. При недоступных или выключенных хуках, в том числе в Codex, этапы используют текстовый путь.
- По решению оркестратора 8dab8cc4 от 25.10.2026 живая проверка четырёх сред проводится оркестратором после установки. Этот PR не заявляет её успех; проект остаётся открытым до записи результатов и среза первого живого прогона.

## [0.37.0] - 2026-10-23

<!-- fragment: MONO-239 sha256:bb442ade525c16f6dc0a7ab136a01e79671dec00abd2589e06025f54379606a5 -->
- Этапы используют один разговор для владельца и делегированного оркестратора: свои записи Linear, явный переход, отметка делегирования и проверка перед утверждением оркестратором. Handoff предлагает «Передать оркестратору» и не пропускает Tech Evaluation при обычном/крупном PRD без маршрута. Добавлены шаблон ограниченного агента этапа, хук его разведчиков и проверки запуска второй модели без подключений владельца.

<!-- fragment: MONO-240 sha256:68ab9e3fdccc7566c3ca3eb5200cec1cd9038f87c3d40a448fd62acb5f64d678 -->
- Пять этапов до реализации кончаются коротким итогом и одним окном: утверждение можно совместить со стартом следующего этапа или отложить старт. Записи и проверки после нажатия проходят молча; смена версии требует нового показа, неудачная запись останавливает переход.
- Страница техлида ограничена 130 словами, Research учитывает пределы документа до черновика, Handoff ставит Ready после отдельных проверок пакета и задач.

<!-- fragment: MONO-241 sha256:46fdc0d5efd9f2bdae9ca0999e65dd71d01cff65d64820228e7e276fb25eb45e -->
### Changed
- Discovery reads the idea, Research, product data and code before its first message, asks only unresolved questions one at a time, and presents short alternatives with a recommendation and an example on the owner’s data. Existing PRD approval, routing, builder check and stage ending stay intact.

<!-- fragment: MONO-242 sha256:95afff04d367cb6d55762759a8ce46e636232eec00d1c8b4ce913c1fd149307e -->
- Дизайн показывает макет картинкой в чате и заканчивается подтверждённой записью без окна следующего этапа. В проекте владельца Claude Code родитель ждёт файл-отметку круга, затем проверяет запись и предлагает следующий этап; в Codex владелец возвращается сам, у агента оркестратора результат возвращается концом хода.
- В Paper у задачи одна страница наверху, имя и иконка обновляются вместе; «✓» отмечает утверждение, новые версии с подписью идут сверху внутри страницы, прежние узлы и PNG неизменяемы. Отдельной страницы «Утверждено» нет.
- Подготовлен выпуск 0.37.0. После установки этапы начинают в новых сессиях; живую проверку трёх идей у владельца и в делегированном проекте проводит оркестратор до закрытия проекта.

## [0.36.0] - 2026-10-22

<!-- fragment: MONO-221 sha256:fb446293de97ec5aa7045ccadacfe1e8534bda84afd828fb66e947d8666cd4ee -->
Общие инструкции Mono сокращены и приведены к текущему порядку работы: пакет ведёт оркестратор, реализацию — воркеры, старт даёт владелец. Удалены устаревшие планы, заметки проверок и инструмент сравнения ревьюеров, чтобы агенты читали действующие правила и не искали удалённые материалы. Служебные файлы macOS исключены из Git.

<!-- fragment: MONO-223 sha256:4213ba4349eaa2246411d0245d03a5686778c771e5908e7bc829502b114096a8 -->
### Changed

- Prepared Tech Evaluation routing and effective page/PRD/Tech Spec approval checks in MONO-223; MONO-224 and MONO-228 activate the released stages and the final Design/size route.
- Explicit contract change approved by the owner on 21.10.2026: Tech Evaluation owns new short Tech Specs after page approval; Project routing and both contract SHA-256 fingerprints updated. Handoff consumes approved decisions; page changes return to Tech Evaluation, after start through class 3 repair.
- Added `idea-gate.mjs tech` raw Linear-response fixtures and verification. Owner-led and orchestrator-led approvals, deferred PRD items and legacy paths remain distinct. Snapshot delivery remains unchanged.

Validation pins: removed the eight mandatory Tech Spec section headings because sections are conditional; retained the populated decision/estimate skeleton. New record markers are listed machine tokens; script behavior is covered by named tech-gate fixtures. No agent-rule sentence pins were added.

- Approval selection now uses one fence/marker scanner for PRD and Tech records, tolerates surrounding text and blank/trailing whitespace, orders by creation time, and rejects a damaged newest record rather than falling back. Table fixtures cover both record kinds.

<!-- fragment: MONO-224 sha256:2728259265046f53b8c060f963682dd7203236f2132559643e92d0f73d997048 -->
Новый этап `mono:tech-evaluation`: одно решение техлида, проверка на настоящих
случаях помощником и другой моделью, одна страница на утверждение и короткий
Tech Spec. После нужного Design обычный и крупный проект идут в этап, мелочь
в Handoff; повторное утверждение PRD пересчитывает дизайн, затем размер. Уточнены повторный вход из Handoff,
отложенный пункт через Discovery без второй карточки и итог оркестратора
«Техлид решил за тебя:». Добавлены примеры и evals срабатывания. Выпуск относится
к MONO-225, живой прогон после установки — к MONO-229.

<!-- fragment: MONO-225 sha256:ae8c2d333dc73357dc8784bb6cce268d0652c52283e2a988cd06b844098150d3 -->
### Design и Tech Evaluation выпущены вместе

- Выпуск 0.36.0 включает активные Design и Tech Evaluation: после Discovery нужен Design по записи PRD, затем Tech Evaluation или Handoff по размеру. Для Design должен быть открыт Paper; оркестратор выбирает и утверждает с причиной, первый набор эталонов подтверждает владелец.
- Версии обоих плагинов равны VERSION. README и инструкция обновления описывают маршрут, установку и границу отката: после первой записи нового формата только исправление вперёд.
- Перед ship проверки Claude выполняет оркестратор; живой прогон всей цепочки с владельцем перенесён после установки в MONO-229, находки выходят patch-выпуском.

<!-- fragment: MONO-227 sha256:e8bd9642325135ac55c3e35075d8a0271ca6bc74b1e1e73a961c09be33341d2e -->
Русский этап Design (подготовка MONO-227, включение MONO-228 в этом выпуске): память вкуса и продукта, эталоны,
работа в Paper по размеру задачи, проверка картинок и неизменяемая запись
утверждения. Проверка route проверяет закрытые словари цепи до пропуска этапов;
tech больше не скрывает неизвестный маршрут ответом no-record. Команда design
и привязка tech к дизайну проверяются на включённых временных фикстурах.
MONO-228 включил этап и новый формат; старые записи сохраняют прежний путь до повторного утверждения PRD.
Добавлены правила передачи макета техлиду и Handoff, бюджет чтения и evals;
общий выпуск 0.36.0 относится к MONO-225, живой прогон после установки — к MONO-229. Контракты не менялись.
Негодная запись техлида не запирает вход в её исправление: входы выше по цепи
проверяются отдельно, а следующие этапы ждут новой годной записи и проверки цепи.
В новой цепи прямой Handoff не требует прежнюю запись техлида; старый путь
по-прежнему проверяет существующую запись.
Отсутствие `next=` при `design=not-needed` допускается только после прежнего
утверждения PRD без этого поля; первая запись и прежний маршрут дают `bad-record`.
Вызовы route выполняются и без записи PRD, до послаблений старого пути:
записи Design и поле design в tech больше не обходят проверку через
старый одобренный пакет. Сам старый путь после pass сохранён.

<!-- fragment: MONO-228 sha256:a714adae85f8d807203c6aada773057c5b74e0d366b696df512772666138a133 -->
### Added

- Design теперь включён по одной записи PRD: Discovery решает дизайн, затем
  размер при каждом утверждении; проект идёт через нужные Design и Tech
  Evaluation в Handoff. Старые записи сохраняют путь до повторного утверждения.
- Оркестратор ведёт Design сам по памяти продукта и утверждает с причиной;
  первый набор эталонов подтверждает владелец, пока остальные проекты идут.
- UI-задачи получают правила вкуса текстом и конкретную версию PNG через
  снимок диспатча; Live QA сравнивает экраны с ней до показа владельцу.

### Changed

- PC-001 явно включает решение о дизайне и цепь записей; отпечаток контракта
  проекта обновлён. Убраны прежние правила UX-чекпоинта с выбором владельца.
- Повторное утверждение PRD требует обновления нижних записей; новый маршрут
  проходит этапы заново. Откат допустим до первой записи нового формата,
  после неё — исправление вперёд. Общий выпуск 0.36.0 делает MONO-225,
  живой прогон после установки — MONO-229.
- Design может заменить свою повреждённую запись после отдельной проверки
  входов и утверждения макета; полная цепь до успешной перепроверки остаётся FAIL.

## [0.35.1] - 2026-10-21

<!-- fragment: MONO-218 sha256:51ce9c318ec9319d1efbc82ecdd6813dd52554a96d7a203961bc556f6a88ae47 -->
### Этапы после первого живого прогона

- Утверждение только того, что видно: PRD на утверждение приходит сообщением с сутью, «Решил сам» и ссылкой, а правка PRD из Handoff с «Было / Стало»; окно стоит под этим сообщением.
- Детали PRD, которые всплыли при сборке, Discovery сначала проверяет у похожих продуктов и в нашем коде и приносит предложения с источниками; спрашивает только то, что меняет результат для владельца.
- Меньше служебных строк: перед первым действием одна простая фраза, содержательный старт после чтения, дальше этапы пишут, когда есть находка, вопрос или итог, а записи в Linear, проверки и помощники идут молча. Весь текст владельцу на его языке, без внутренних названий шагов.
- Idea при уже существующем проекте берёт рамку из слов владельца в разговоре, старые документы только справка; названный известный приём сначала смотрит у похожих продуктов.
- Handoff показывает финал и итог двумя сообщениями. Правила стали короче: запреты заменены образцами, обязательное чтение каждого этапа не выросло.

## [0.35.0] - 2026-10-20

<!-- fragment: MONO-210 sha256:92f8b10effa1d42dd49b7f13a01cceac5add9957e31593e530b88abf8db35f40 -->
### Idea и старт исследования

- Idea: описание утверждается только кнопкой «Утвердить» в окне вопроса («Утвердить» / «Ещё обсудить»), в любом режиме, и у оркестратора тоже. Слова в чате продолжают разговор. В Codex окно `request_user_input_async`; окна нет, утверждения нет и запись не делается. Машинная запись `mono-idea: approved` не меняется; строка `verify` об устаревшей версии теперь «Нужно новое утверждение».
- Idea: первое сообщение двумя абзацами, сроков и строк ожидания нет, будильник разведчиков снят. У разведчиков жёсткий предел итога, обязательная первая строка для владельца и запрет на непроверенные слова об охвате.
- Idea заканчивается отдельным финалом (проект, ссылка, статус Idea, команда) и окном «Начать исследование» / «Ещё обсудить» с планом от Research (`skills/research/references/plan.md`). Исследование начинает только владелец, кнопкой или словами; проект до этого в Idea. Заметки записи несут блок «Что всплыло в разговоре».
- Research: вход проверяется только чтением, затем перевод из Idea в Discovery с обратным чтением и только потом задача этапа. Свой план первым действием, без сроков, финал отдельно, затем окно «Начать <следующий этап>» в сессии владельца; оркестратор начинает следующий этап сам.
- Новый общий `references/owner-dialog.md`: механика окон выбора, утверждения и перехода в Claude Code и Codex, читается по условию. Воркерам в задании названы запрещённые инструменты вопросов.
- После Research новый проект идёт в Discovery; исключение определяется наличием одобренного старого пакета (`mono:check discovery`, Old path), такой проект идёт в Handoff (PC-001, PC-014, описание Handoff, lifecycle, оркестратор).
- Явная правка контракта проекта: PC-001, PC-013, PC-014; новый отпечаток в `scripts/validate-workflow.mjs`, Research стал проверяемым потребителем контракта.

<!-- fragment: MONO-211 sha256:301ae2ec7c71a998f1f3e79857b7435f6545d308c7ccaec01be5e23158c7403c -->
### Research как продакт и читаемый документ

- Research звучит как продакт с картиной: старт 1-2 строками (что исследую целиком, чьи решения учитываю, где проверяю сомнение владельца), итог по каждому вопросу плана 2-3 строками по мере готовности, неожиданное сразу, между вызовами текста нет. Вопросов владельцу нет, сроков нет.
- Сомнение владельца из разговора на Idea становится пунктом плана его словами и получает ответ в финале и в документе или становится неизвестным с проверкой.
- Документ «Исследование» читается сверху вниз: «Кратко» по фразе на каждый вопрос идеи, совет с опорой на найденное, по находке на вопрос с выводом в заголовке, коды фактов только в строках «Откуда:», даты с годом. Новая проверка `idea-gate.mjs research-draft` считает пределы до записи и по обратному чтению; проверка перед запуском работы и блок `mono-research` не меняются.
- Условная справка оркестратора для Research; финал отдельным сообщением, затем переход к следующему этапу: после Research новый проект идёт в Discovery; исключение определяется наличием одобренного старого пакета.

<!-- fragment: MONO-212 sha256:f1a8192780c0654a0f3e166531fa1d855e6284ad91de2754cb1e40f40f27c4de -->
### Discovery как продакт, который ищет решение вместе с владельцем

- Этап Discovery пересобран с нуля. Первое сообщение несёт свой взгляд: спор с постановкой, сильную версию идеи и один открытый вопрос про реальный случай, без пересказа и «Верно понял?». Дальше разговор по одному вопросу с догадками и позицией на каждый ответ; опасение владельца разбирается по причине, а не превращается в настройку; техника решается агентом строкой «Решил сам:».
- Два-три решения отличаются тем, что получит владелец; рекомендованное показывается на настоящем прошлом проекте до выбора. PRD короткий (до 10 требований, около двух страниц).
- Утверждение PRD только кнопкой «Утвердить» / «Ещё обсудить»; финал отдельным сообщением, затем «Начать Handoff» / «Ещё обсудить» в сессии владельца, у оркестратора Handoff начинается сам. Сроков и строк ожидания нет.
- Запись утверждения `mono-prd: approved`, проверка `mono:check discovery`, контракты и шов с Handoff не меняются. Новая скелетная проверка обязательного чтения Discovery в `validate-workflow.mjs`; шаблон PRD короче.
- Вход Discovery: после Research новый проект идёт в Discovery; исключение определяется наличием одобренного старого пакета (`mono:check discovery`, Old path): такой проект без явной просьбы владельца в этап не входит, ничего не пишется, дальше Handoff. В сессии владельца до первой записи в Linear этап проверяет, что окно вопроса есть; нет окна: стоп без записей. У оркестратора Discovery идёт сам и утверждает PRD своей записью `by=orchestrator`, как и раньше.

<!-- fragment: MONO-213 sha256:833aa7e5ced187254bde81f2974d85716a391f0d77d0c2da7a68732620488563 -->
### Handoff без Tech Spec: общие правила и контракты

- Работу начинает только владелец: кнопка «Начать работу» или слово «начинаем» после итога Handoff, в любом режиме. Оркестратор старт не даёт; Ready ставится после записи пакета, задач и проверки, до слова владельца, и сам работу не разрешает.
- Вместо Tech Spec на проекте одна запись пакета (комментарий проекта): версии входов, сверка, общие решения `U`, «Решил сам», граф задач. Воркер получает её в слоте `tech-spec.md`, запись старта владельца стоит на месте прежнего одобрения пакета (`approval_status=approved`, ссылка на «Исследование», `by=owner`). Старт привязан к версии записи, которую он назвал; правки классов 1-2 держат его цепочкой, класс 3 требует нового старта. Правка PRD после старта ждёт остановки задетых исполнителей. Скрипты доставки не менялись; одобренная дельта корпуса доставки в тесте +210 байт.
- Нарезка: одна задача по умолчанию, вторая и третья только по причине `too-big`, `shared-base` или `probe`, больше трёх только с ответом владельца. Задачи с общими местами идут цепочкой, внешний сервис требует живых образцов или пробы первой задачей.
- PRD пишет и правит только Discovery, Handoff никогда. Старый путь определяется по записям, а не по дате: это только одобренный пакет прежнего Handoff без записи «да» на PRD; `discoveryGate.since` маршрут больше не меняет. Такие пакеты во всех классах ремонта сохраняют Tech Spec и прежний формат одобрения.
- Явная правка контрактов: проект (PC-005, PC-008, PC-009, PC-014, PC-015, PC-016), задача (IS-001, IS-007, IS-008, IS-009, IS-013, IS-015, IS-017, IS-018, IS-023, IS-026, IS-028, IS-033), Tech Spec (TS-003, TS-004, TS-010, TS-011, TS-018, TS-019, TS-026: новый Tech Spec в этом выпуске не создаётся), PRD (PR-001, PR-003, PR-004, PR-024); новые отпечатки в `scripts/validate-workflow.mjs`.

<!-- fragment: MONO-214 sha256:4d76c10a76133b36f76a0bf989d2c33d2069d7f890cc7772b54f07df7b1d8788 -->
### Handoff как тимлид

- Этап Handoff пересобран на русском. Тимлид берёт только утверждённое (проект, «Исследование», PRD, позже Tech Spec и дизайн), сверяет, сам смотрит в код одним разведчиком в фоне и режет работу на задачи. PRD и Tech Spec он не пишет.
- Вопрос владельцу только когда выбор меняет то, что получит пользователь, что не входит, или ведёт к необратимому, потере данных или цене: простыми словами, 2-4 варианта со следствием, рекомендованный первым. Нужна правка PRD: Discovery правит её в том же касании с окном «Утвердить», Handoff продолжает с того же места. Остальное в «Решил сам» с причиной.
- Свой план в списке задач, старт 1-2 строками, итоги только с находкой, ни одного срока. Финал отдельным сообщением, затем итог (что делаем, задачи по строке, «Решил сам», что сверено) с окном «Начать работу» / «Ещё обсудить».
- Черновик записи пакета и задач до первой записи в Linear смотрят проверяющий и вторая модель другой семьи (в сессии владельца по механике Discovery). Ремонт по записи пакета; старые одобренные пакеты чинятся по прежним правилам, шаги ремонта переехали в условную справку.
- Под оркестратором Handoff идёт сам после Discovery и сам решает конфликты без денег, данных и необратимого; итог с «Начать работу» не держит другие волны, работу начинает только владелец.
- Handoff в списке русских этапов, обязательное чтение три файла (`SKILL.md`, `run.md`, `examples.md`) до 20 480 байт и новая скелетная проверка в `validate-workflow.mjs`; фикстуры «русский этап из списка» перенесены на `mono:issue`; прозовые пины Handoff в `lint-mono-artifacts.mjs` сняты. Набор evals срабатывания Handoff.

<!-- fragment: MONO-215 sha256:f5b9178d3b2213965ac138398193209a2a8efeaa7a5e940f2688b99e77dd796b -->
### Выпуск и обновление

- Выпуск 0.35.0: новые Idea, Research, Discovery и Handoff. Утверждение везде только кнопкой «Утвердить» в окне вопроса (Claude Code `AskUserQuestion`, Codex `request_user_input_async`); без окна утверждения нет. Исследование и работу начинает только владелец.
- Handoff без Tech Spec и без отдельного «да» на пакет: одна запись пакета комментарием проекта, Ready до слова владельца, итог с «Начать работу». Скрипты доставки не менялись.
- После Research новый проект идёт в Discovery; исключение определяется наличием одобренного старого пакета (пакет прежнего Handoff без «да» на PRD), отсечки по дате больше нет, `discoveryGate.since` маршрут не меняет.
- Явная правка контрактов проекта, PRD, Tech Spec и задачи. Версии плагинов согласованы; README и инструкция установки описывают обновление. Форматы совместимы, общая quiescence не требуется.
- Проверки Claude (`claude plugin validate . --strict`, `/skill-doctor`) и evals срабатывания перед PR выполняет оркестратор и включает результат в PR.

## [0.34.1] - 2026-10-19

<!-- fragment: MONO-209 sha256:e2621f02fe41d3afe6aa64f9b3746d139c3701f4b9acacdc26d2e60914baa0c5 -->
### Выпуск и обновление

- Выпуск 0.34.1: Discovery необязателен до новой версии этапа, отсечка снова спящая (`2099-12-31`). После Research основной путь — Handoff по старому пути; Discovery запускается только явной командой владельца. Продукт может включить его раньше через `discoveryGate.since` в `.agents/mono-workflow.config.json`.
- Исправлены маршруты по умолчанию в Research, проверке и оркестраторе, примеры и документация. Старый путь также открыт проекту без PRD, одобрения пакета и записи «да» PRD, если текущая дата UTC строго раньше действующей отсечки; существующие даты PRD/пакета, проверка Research и правила записей «да» не меняются. Сам Discovery и контракты сохранены.
- Форматы совместимы, общая quiescence не требуется; обычные условия Plugin Updates сохраняются, текущие попытки продолжаются на сохранённом `packRoot`.
- Проверки Claude (`claude plugin validate . --strict`, `/skill-doctor`) перед PR выполняет оркестратор и включает результат в PR.

## [0.34.0] - 2026-10-18

<!-- fragment: MONO-183 sha256:952ceeacdf0666622546f27cc01be0682fcaabe139f4cde94e54c020a5f15540 -->
# MONO-183

- Added one stage-task definition, role assignment and Russian task template; package membership, repair and dispatch consumers link to it.
- Research finds or creates its own task first, records its log there and closes it on completion or refused entry.
- Handoff sets Ready after approved package and passing check; Delivery Start accepts Ready, with legacy/missing-status Discovery fallback, and class 3 repair removes Ready.

<!-- fragment: MONO-184 sha256:5ae53eb79356f5a6560838ab280de0c8d52e42791fc2b4294b7b6ba5baec2da1 -->
# MONO-184

- Add Russian Discovery from approved draft v6: product solutions, explicit choice, version-bound PRD yes, tiny and close/defer paths, owner and orchestrator modes.
- Make Discovery the PRD owner before package approval; keep approved PRD read-only in Handoff, with explicit legacy path and independent Research checks.
- Update approved PRD/Project contracts and parity fingerprints, configuration validation, orchestration policy and activation eval cases.
- Invalidate the Handoff entry check when its inputs change; reread the approved PRD immediately before accepting package approval and return to Discovery on a version mismatch.

<!-- fragment: MONO-186 sha256:95d1e40e7f4dd1114dad287302d2d3858836fbf4fa173f2a203cb88a9d5e2ee5 -->
### Выпуск и обновление

- Выпуск 0.34.0 включает Discovery: решения, явный выбор и PRD с «да» на показанную версию в режиме владельца или оркестратора. Отсечка старого пути Handoff — 20.10.2026 (`2026-10-20`, 00:00 UTC), первый полный день UTC после последнего ожидаемого дня выпуска по d-002; при поздней установке продукт может сдвинуть её вперёд через `discoveryGate.since`. Handoff получает утверждённый PRD на чтение, задачи этапов не входят в набор задач реализации, Ready ставится после проверенного пакета.
- Версии плагинов согласованы; README и инструкция установки описывают обновление, поздний переход продукта, задачи с меткой `Этап` и поведение без Ready. Форматы совместимы, общая quiescence не нужна; сохранены обычные условия Plugin Updates и исходный `packRoot` текущих попыток.
- Проверки Claude на полном наборе Idea, Research и Discovery до PR, установка обоих хостов и живая приёмка после вливания принадлежат оркестратору; их результат фиксируется отдельно от локальных проверок пака.

<!-- fragment: MONO-201 sha256:6b8d1d315c0169c13bad7f7c7ad6a08a8d4266a8514927881c2908ae496beb07 -->
Исправлена проверка записи «да» в Idea: `record` сохраняет комментарий без завершающих переводов строки, а `verify` допускает их срезание Linear. Любые другие различия в тексте по-прежнему отклоняются; формат записи, снимок, отпечаток и проверка запуска работы не меняются.

<!-- fragment: MONO-203 sha256:b48b3d59e7719fabc8fe5c729ed9e95468e914f8c99665851520923ef1196c6f -->
Этап Idea ведёт разговор как менеджер проекта у основателя: первое сообщение сразу пересказывает идею словами владельца и называет срок, план из 3-4 шагов словами идеи, ни одного ожидания без строки статуса (в Claude Code его держит фоновый будильник). Разведчики работают в фоне, первая находка и ранний вопрос о маршруте приходят до итога по коду; картина связной речью без подписей, варианты с ценой один раз в карточке и свой выбор, агент прямо говорит, если делал бы иначе. Название проекта до «да», в Linear до «да» ничего не пишется, после «да» одна строка, финал и сразу исследование: «да» на описание включает его старт. Запись готовится, пока владелец читает описание; показанная версия становится одобренной только после «да». `record --notes` работает и до «да» и предупреждает о длинном тире и путях, которых нет на ветке из ссылки; вне репозитория отвечает `"paths":"unchecked"`. `verify` принимает выгрузку только нужных полей и комментарии без тела, если это не запись «да». Формат записи, снимок, отпечаток и проверка запуска работы не меняются.

## [0.33.0] - 2026-10-18

<!-- fragment: MONO-175 sha256:c0247603f8b3bbd1b8af508fea7479cf3d763712ef9b4e1c6140c31b17706147 -->
### Added

- Research snapshot validation before dispatch attempt registration: the package approval must name the document, its `mono-research` fence must match the Project and carry an allowed outcome and required reason. Extra fields remain compatible with the live Linear probe.
- Optional `researchGate.since` UTC cutoff; projectless Issues and earlier approvals pass without `research/`. The default remains dormant at `2099-12-31` until MONO-178.
- CLI, configuration and dispatch fixtures, including unchanged live-probe fence bytes and refusal without attempt consumption.

<!-- fragment: MONO-177 sha256:6c01b7d47aae5f1aefb33328edf20f8b7499c0439b1257bbe86abd1a2660cf68 -->
- MONO-177: add the Russian Research stage, web scout, raw-Linear fresh idea check and routing from Idea through Research to Handoff; carry Research unknowns and document references into package approval; expose the dormant Research cutoff for text-stage references.

<!-- fragment: MONO-178 sha256:de810c117f13be5762f15df3b27a08d67fb538ff3cc13c57d464ade319527eac -->
### Выпуск и обновление

- Выпуск 0.33.0 включает Research после Idea: факты, документ «Исследование» и совет без вопросов владельцу. Проверка Research включена с `2026-10-19` (00:00 UTC), первого полного дня UTC после выпуска; пакеты, одобренные раньше, и задачи без проекта проходят без исследования. `researchGate.since` позволяет сдвинуть отсечку для продукта.
- Версии плагинов согласованы; README и инструкция установки описывают совместимость форматов и прежний порядок Plugin Updates. Текущие попытки продолжаются на сохранённом `packRoot`; общая quiescence не требуется.
- Проверки покрывают границу UTC, отказ `research-missing`, проход с документом и `not-required`, включая dispatch без переопределения даты. Проверки Claude до PR и установка с живой приёмкой после вливания принадлежат оркестратору.

## [0.32.1] - 2026-10-18

<!-- fragment: MONO-187 sha256:1cc17d84c18c4f60e40858e19ac45893d020c8896fb0acca717cf662c84ad733 -->
### Added

- Idea recording and read-back CLI: `record` prepares the three-section Project body and approval comment; `verify` consumes raw Linear project/comment pages and checks the exact expected comment before reporting «Готово». Notes remain outside the fingerprint.
- Read-only plugin agents `linear-scout` and `code-scout`, plus a host-aware `scout` model role and `helper --host` CLI; `idea-helper` remains unchanged.
- Byte-preserved live Linear probes from Claude Code and Codex, manifest checks, and recording/verification regression scenarios.

### Changed

- Accepted PR #186 fixes: `record` refuses extra sections or preamble before writing; `verify` requires actual request cursors in separate `comments-N.request.json` files and checks the full cursor chain without altering raw responses. Regression cases cover an extra section and a skipped, renumbered middle page. MONO-188 must instruct the Idea agent to save each request cursor alongside its response.
- Project template uses second-level headings, with three body sections in Idea and scope sections added by Handoff. Explicit contract change: PC-001 routes existing Idea Projects to `mono:idea`; PC-005/PC-013 define the three-section body and preserve old scope in approval notes. Contract SHA-256: `7f3faa082fcd224b9e1eb4ddb8ee7726e9f0d01b69dc1796f515b2e73fad4a62`; both direct consumers remain checked.
- Workflow validation checks the scouts' known frontmatter fields and host efforts. Pin classification: no editorial sentence pins removed; commands, closed codes and agent field names are machine tokens, agent instructions stay in prose with field/body skeleton checks. Only the named, manifest-checked captured Linear files are excluded from executable model-policy scanning; their historical discussion is fixture data.
- Offset the scout documentation within model policy: delivery reading is 98,341 bytes, below the original 98,366-byte corpus and the unchanged 98,373-byte regression guard. No test limits or expectations changed.
- Include plugin agents in shared, model-policy and document-schema scratch copies so the same agent checks run against complete package fixtures.

<!-- fragment: MONO-188 sha256:ea937774d5569f75a2a459a4036f49871184597262c3ec348b20ada9c049d2d6 -->
### Changed

- Rebuilt Idea from the approved Russian v7 draft: parallel source scouts, one meaning question at a time, owner yes to the shown description, verified recording before status changes, and Research next. The orchestrator runs Idea itself and shows its reasoned answers for owner approval.
- Made Idea checks consume `verify`, kept writing/recovery in the skill's own reference, and resolved script paths from the package root. Package validation uses the shared `scripts/russian-stages.mjs` list (Idea first) for Russian read tiers, the first-AGENTS exemption and conditional Project-contract reads, with explicit package-root and skill-local references; mandatory Idea reading is limited to about 20 KB.
- The next stage is Research (`mono:research`); while that skill is absent from the installed pack, the next step is `mono:handoff`. Research's follow-up removes this temporary fallback.
- A returned Project with unchanged description sections keeps its body, package and status; the owner approves all four sections, including Unknowns drawn from description and scout facts. A Project without those sections follows the normal stage: preserve its old text in notes and write the approved body, changing status only from Idea. Notes carry a one-line fact plus source link for Research.
- Added 10 positive and 6 negative Claude plugin activation evals, three runs at threshold 0.8. The orchestrator runs Claude-only checks on the final head; live stage behavior acceptance follows release 0.32.1.
- Corrected returned descriptions update the approved body only before package approval; packaged Projects stop before recording and route the body correction through Handoff artifact repair. Explicitly count both scout tasks: the four-file mandatory Idea corpus is 20,441 bytes (limit 20,480), with an actual file-set/byte-total fixture.
- Aligned the orchestrator fallback and Idea check/lifecycle return branches; unchanged returns prepare scout notes before recording. An Idea Project with a verified approval record resumes interrupted status completion without another owner yes only when the current request neither changes nor adds to the idea. Changed input follows the normal updated-description/owner-yes path.
- Codex scouts now read their own definition files first (without frontmatter), from absolute paths supplied by Idea; Claude plugin agents retain their own definition loading. Definition paths are pinned only in the subagent launch skeleton, outside the four-file Idea input set. The actual-set fixture enforces this ownership and the unchanged 20,480-byte cap.

<!-- fragment: MONO-189 sha256:faee696979dd3a1b95bdd1a8cebe0a2fbcdd739f45700582cd28ba652dadac46 -->
### Выпуск и обновление

- В 0.32.1 проверка записи «да» включена: отсечка по умолчанию `2026-10-18` (00:00 UTC). Запуск и сертификат без записи разрешены только проектам, созданным и с одобренным пакетом строго до отсечки. Проверки покрывают границу даты, отказ без записи и прохождение с записью, включая dispatch.
- Обновление сохраняет каталоги живых попыток; перед заменой — `before-update` по всем продуктам. `models.roles.scout` добавляется только после установки 0.32.1 везде; `idea-helper` сохранён до отдельной задачи после 0.34.0.
- Откат — закреплённый `v0.32.0` из маркетплейса после удаления переопределения `scout` и проверки ролей старым пакетом. `ideaGate.since` меняет классификацию, но не пины и receipt; попытка перезапускается.

## [0.32.0] - 2026-10-17

<!-- fragment: MONO-170 sha256:6e34dc285af768b4afd7778b96ef6db7c95261d28c4933a92d745aa9d68903f1 -->
- Add the snapshot-only idea gate with canonical text fingerprints, fresh/approved checks, project-bound approval cutoff handling, issue-only seam acceptance, configurable headings and live Linear regression fixtures. Integration gates and the release cutoff are deferred to the following Issues.
- Known limitation (d-004): inline code spanning multiple source lines in an idea section refuses `unsupported-format`; single-line inline code remains literal.

<!-- fragment: MONO-171 sha256:0d58ebe26947f7c59c54e535a96928b15437f4dd7a1b383cfa43aa571f625949 -->
### Changed

- Require a project-matching approved idea and verified package approval before orchestrator dispatch; refusals do not consume attempts. Preserve issue-only and pre-0.32.0 attempt compatibility.
- Pin the saved idea, selected record and canonical artifact digest through collection requests, signed preflight receipts and ship verification; amendments and resumes retain the original binding.

<!-- fragment: MONO-172 sha256:a1663cf7905417a2f78cc057acac6d53362d51dec0f6104015e72c9911e7f5c5 -->
### Changed

- Rebuild `mono:idea` in Russian: linked facts from a host-selected `idea-helper`, at most three meaning questions, explicit owner approval recorded and read back, then a verified move to Discovery.
- Require idea-gate checks at idea/discovery, handoff and implementation boundaries; migrate old discovery and refreshed ideas through the package approval touch.
- Add host-specific `idea-helper` policy defaults and project overrides with fixtures preserving other role routes; keep rebuilt-stage prose Russian and machine tokens English.

<!-- fragment: MONO-173 sha256:522652c3f7ac2c171f14e30656b532fada8671f36989f492a4fa4c6087855df1 -->
### Выпуск и обновление

- В 0.32.0 проверка записи «да» спит: отсечка `2099-12-31` позволяет проектам с одобренными пакетами запускаться и получать сертификат без записи идеи. Этап Idea уже пишет запись; проверку по умолчанию включит следующий выпуск. Продукт может включить её раньше через `ideaGate.since`.
- Сохранять `packRoot` старых попыток; выполнять `before-update` по всем продуктам перед заменой каталога. Чтение старых receipt не переносит попытку, а `ideaGate.since` меняет только классификацию.
- Добавлять `models.roles.idea-helper` только после установки 0.32.0 везде. Для отката сохранить и убрать переопределение во всех затронутых конфигах, проверить штатные роли старым пакетом и установить закреплённый `v0.31.1` из маркетплейса.

<!-- fragment: MONO-182 sha256:8e747eece861db6ca5c1b3c5b0913adc357d9cee420f1b4f09544edfb2c0f6e6 -->
- Use English stage names Idea and Research in the Russian Idea skill; keep ordinary research wording, workflow rules and required reading unchanged.

## [0.31.1] - 2026-10-17

<!-- fragment: MONO-165 sha256:1ba7194435ad93272f01929f9ac7db282955574d26e0c0d56b3707f1e5a6fba0 -->
- MONO-165: allow only tool-specific extra cache objects during release-tree comparison: Codex `.git/` and a regular `.codex-marketplace-install.json` with the full tag revision, and Claude Code `.in_use/`. Preserve comparison of every released path, type, executable mode, content hash and symlink target; reject all other differences.

<!-- fragment: MONO-166 sha256:4fdd8b7912323550a3309e211b789a5b40c0ad07211c2520b84271c76c0ccbad -->
### Security

- Limit validation CI to read-only repository contents, pin its GitHub Actions to
  full commits, and disable persisted checkout credentials.
- Check for GitHub Actions updates weekly through one Dependabot group.
- Document supported versions and private vulnerability reporting in SECURITY.md.

<!-- fragment: MONO-167 sha256:637aeec8034d75e56aa3832ee14c55c3abe82d0c0848d5f1faff5d99a0ad3631 -->
### Fixed

- Reject invalid issue keys before exported review-ledger reads, class-stop writes,
  and CLI decision-record reads. Keep `^[A-Z][A-Z0-9]*-[1-9][0-9]*$` unchanged;
  additionally quote the two interpolated regular-expression prefixes.
- Pass the collector timeout fixture's lock path as a Node process argument.
- Scan original line segments when removing comments from issue context, so a
  closed comment cannot synthesize an opener that hides a following marker.
  Cover both an ordinary line and the suffix after a multiline comment closes.

### CodeQL triage (MONO-167)

Numbers refer to `darkdepot/mono` GitHub code-scanning alerts, inspected on
2026-10-16. No alert is dismissed by this PR; the orchestrator owns closeout.
The CI permissions alert belongs to the separate CI issue.

| GitHub alert | Rule | Location | Disposition and evidence |
| --- | --- | --- | --- |
| #2 | `js/incomplete-multi-character-sanitization` | `resolve-issue-context.mjs`, comment-closing line suffix in `contentTokens` | **исправлено**. Input: `<!-- prior line` followed by `--><!<!-- x -->--` and a valid marker. Consumer: marker/section scans over visible tokens. Expected: the original comment closes; the next marker remains recognized. The scanner examines original segments once; the regression compares the complete context with the valid-marker result. |
| #3 | `js/incomplete-multi-character-sanitization` | `resolve-issue-context.mjs`, ordinary line in `contentTokens` | **исправлено**. Input: `<!<!-- x -->--` before a valid marker. Consumer: marker/section scans. Expected: removing the closed inner comment must not create comment state and hide the next marker. The regression compares route, approval and complete acceptance/verification oracle; baseline comparison also checks exit codes and fingerprints. |
| #4 | `js/incomplete-multi-character-sanitization` | `resolve-issue-context.mjs`, `isSubstantiveText` | **неприменимо**. Input: criterion, verification-step or section text, including fenced examples and comment-only placeholders. The sole result is a Boolean letter/digit test; consumers decide whether content is substantive. No stripped string reaches an HTML renderer or another comment parser. Expected: `<!-- TODO -->` and `<!<!-- x -->--` alone are not substantive; visible letters/digits count. Residual delimiter punctuation has no letters/digits and cannot execute or hide later lines. Existing empty/comment-only criterion and section fixtures exercise this contract; full resolver baseline comparison preserves their results. |
| #5 | `js/incomplete-multi-character-sanitization` | `validate-workflow.mjs`, `markdownHeadings` | **неприменимо**. Input: tracked Markdown from README and linked documentation. Consumer: `forEachMarkdownLine`, then anchored heading extraction, title/slug checks and link addressability. Expected: closed comments contribute no headings; visible headings retain their titles/slugs. This is structure validation, not HTML sanitization. `<!<!-- x -->--` leaves punctuation that matches no heading; the consumer neither reparses comments nor renders HTML. The heading-comment fixture and unchanged README checks verify the boundary. |
| #6 | `js/incomplete-multi-character-sanitization` | `validate-workflow.mjs`, README Owner Rules extraction | **неприменимо**. Input: tracked README Markdown. Consumer: `documentSection`, then anchored rule-ID/link/target validation. Expected: closed commented-out rules contribute no entries; visible Owner Rules remain checkable. Residual delimiters cannot become an anchored heading or rule. No HTML rendering or second comment scan occurs. The owner-rule-comment fixture feeds a residual opener to the actual section consumer and verifies that a following visible rule remains visible; README is unchanged. |
| #7 | `js/bad-code-sanitization` | `orchestrator-commands.test.mjs`, collector startup timeout | **исправлено**. Input: temporary lock-file path. Consumer: detached `node -e` fixture. The program is constant; the path is a separate argv value read through `process.argv[1]`. Startup timeout still terminates the child before it can create a late lock. |
| #8 | `js/regex-injection` | `decisions.mjs`, dataset version filename matching | **исправлено**. Inputs: CLI and exported journal/dataset APIs. `journalFile` already checks the unchanged key pattern before filesystem access on every path to version matching. Added early CLI validation before reading a decision record and literal regex quoting. Invalid-key scenarios trap filesystem access for all exported journal/dataset entry points and check every CLI command. Existing valid dataset reuse/versioning expectations are unchanged. |
| #9 | `js/regex-injection` | `review-ledger.mjs`, `belongs` | **исправлено**. Inputs: CLI plus exported `readLedgerSources`. Added key validation before its first evidence access, and before exported class-stop access; added literal regex quoting in `belongs`. CLI, `buildReviewLedger`, adjudication and withholding already validate keys. Scenarios trap evidence access for invalid keys and preserve valid receipt filename matching. |

No CommonMark compatibility or HTML sanitization guarantee is introduced. Existing
marker examples are compared against the original resolver for complete stdout,
stderr and exit code, including route, marker recognition, fingerprints and oracle.
Only the two documented synthetic-opener inputs may differ. Existing expectations
and contract fingerprints are unchanged; no machine-token pin was removed.

<!-- fragment: MONO-169 sha256:1bb1898e1b93ca066d769186a326533ca192f5166147056a8fb4b15b628f6f74 -->
### Fixed

- Replace fixed watcher-event startup sleeps with bounded output polling in the between-scan continuation regression. Confirm a completed scan and its delivered output before expiring the fixed continuation window; retain writer identity, the consumed acknowledgement and the quiet log when changing only `consumedAt`. Watcher behavior and clocks are unchanged.

<!-- fragment: MONO-181 sha256:5909236ad9ddfaa71c2ccd2b82036134b645b2097ce0be52debf341bee040409 -->
## MONO-181 — Quiet monitoring during commands and no-change wakeups

- Defer ordinary stall alerts for a live writer with outstanding Codex command executions or Claude Bash calls, tracking parallel commands independently. The fixed 60-minute allowance starts on watcher observation, resets on watcher restart, and emits one marked stall at expiry. Dead writers and protocol deadlines keep their existing behavior.
- Require continuous watcher-output monitoring throughout the wave; periodic wakeups are a recorded degradation. False alarms, already-consumed reports and empty wakeups produce no owner message or routine ledger entry; actual monitoring recovery and healing remain recorded.
- Continue bounded log catch-up without waiting for regular interval ticks, so quiet history does not delay ordinary stall alerts by one interval per chunk. Retain only a bounded prefix and file position for unfinished records; completed records still use native JSON parsing to match command IDs after large output.

### Known limitations

- The 60-minute ceiling is a best-effort diagnostic, not a precise execution deadline. Observation, bounded log scans and watcher restarts can affect its timing; no command timestamp is recovered from the journal. A hung command that keeps writing heartbeat/progress events still has a fresh log and remains outside this change.
- When one command ends and another starts between watcher scans, the later command can inherit the earlier observation time or already-alerted state. Its ceiling alert may therefore be early or absent until observation resets. This is accepted as part of the best-effort timing diagnostic; ordinary no-command stalls, dead-writer checks and protocol deadlines remain required.

## [0.31.0] - 2026-10-16

<!-- fragment: MONO-159 sha256:41d1020d1b4c597e68c979ab1fdba94d3a8f6705bd85ae3a448761facf608be2 -->
- Emit watcher events for every changed phase report and select confirmation waits by publication time. Record an atomic persistent-watcher pulse each tick, preserve it during one-shot scans, and require a fresh, live matching observer before worker launch or resume, without consuming attempts on refusal.
- Prepare the evidence directory and immutable default review dataset at dispatch; preserve existing archives, digests and explicit dataset versions. Document session restart and observer supervision boundaries.
- Recheck the observer in the shared locked launch path, record possible amendment delivery only at the actual spawn boundary, and clear it on failed process creation. Refusals remain retryable while indeterminate launches retain duplicate-launch protection. Reuse sparse immutable dataset histories without creating v1 beside later versions.
- Wait for the interrupted resume process to exit before removing its fixture lock; retain the dead-holder and unchanged-lock proofs, including delayed child teardown.

<!-- fragment: MONO-160 sha256:ad91b9d8c4e66a6118a680f374aa0fd6bb9660591c6390ee832db39cd4ebc41c -->
- Bound collection runs and retries to the attempt's publication deadline; terminate and verify process groups, preserve retry counts, and recheck class/cap without another admission.
- Reconcile signed receipts without rerunning reviews; retry project verification once with both outputs signed, preserving sandbox and head/base refusals.
- Pin collection timeout/retry settings, align Mono's confirmation window, and remove fresh executable startup timing from short confirmation fixtures.
- Isolate process-table observers from the gate group so successful collection/reconciliation clears its watchdog; cover self-observing telemetry and collector death.

<!-- fragment: MONO-161 sha256:731bac27d0aa0f69897a3e4bf4b12bcabb5c9ff484667378270702ea26245f35 -->
# MONO-161

- Unblock mixed confirmation queues: reuse verified same-attempt confirmations without applying their writes again, and collect after all new connector writes have present observations in the active report session.
- Reject collection identifier reuse for another report at publication and mailbox acceptance; keep lost-response retries idempotent.
- Return one `accept report` response object and identify the violated observation-time boundary.

<!-- fragment: MONO-162 sha256:b4de2d1904ef28f0cf17ccb3a3575bc2b87dc1ebdf232668e2c8ac079a66305b -->
- Validate green ship certificates at publication with the same issue/head/PR check used for landing; landing still requires confirmation.
- Pin required PR bot checks from `orchestration.ship.botChecks` (default Greptile Review). Only an orchestrator `accept amend --bot-unavailable` decision for the current task attempt can waive unavailable bot evidence; worker policy cannot weaken it.
- Document authorized ship fixes using the next named ship-gate attempt and a new state file in the same task attempt, preserving prior state without changing evidence windows or review strictness.

<!-- fragment: MONO-163 sha256:3ca31f71baf6f8cc058f0b8891fee8a57a72a6a73b85a12b86922b8b750538c5 -->
- Release 0.31.0: a **breaking pre-1.0 minor** because worker launch and resume
  now refuse with `watcher-required` without a fresh live watcher. Activate only
  after cross-product quiescence; each product's orchestrator confirms its own
  state. After installation and cache verification, restart each watcher from
  the new version before the first launch or resume.
- Decision journals, signed receipts and surface revision 4 remain unchanged
  from 0.30.1. New `watcher.json` and collection retry files are ignored by
  0.30.1. Open attempts finish on their original pinned `packRoot`; do not replace
  a used folder. A staged cache can coexist until activation. Roll back to
  0.30.1 in both tools after outgoing attempts finish, preserving evidence,
  dispatch pins and history and restarting the old watcher.
- Operator settings: `orchestration.delivery.collectionTimeoutSec` defaults to
  1500 seconds, `collectionRetries` to 1 and `confirmationTimeoutSec` to 1800;
  configure before dispatch with `collectionTimeoutSec < confirmationTimeoutSec
  < evidenceLimitSec`. One deadline covers collection through confirmation.
- Required PR bots come from pinned `orchestration.ship.botChecks` (default
  `["Greptile Review"]`). Only the orchestrator may record an outage for the
  current attempt with `accept.mjs amend --bot-unavailable "<reason>"`; workers
  cannot disable the requirement. Review strictness is unchanged.

<!-- fragment: MONO-164 sha256:028e5c3ef074bc0116846c784f2b3e5f1b2850f2e179a9986244068eb207de53 -->
- Keep denied process-group probes unknown while waiting for the collector watchdog within the existing deadline; require group, leader and descendant termination, and preserve the primary failure separately from cleanup diagnostics.
- Make collection retry telemetry propagate non-ESRCH probe errors; cover refusal to retry live or unverified groups, real surviving descendants with watchdog termination disabled, and cleanup failures that must not mask the scenario assertion.

## [0.30.1] - 2026-10-15

<!-- fragment: MONO-157 sha256:1f7f4b0e4bcdc92473c616f48e400980326efeaf1fa68c611b046fca4995b9b8 -->
- Recheck repeated review keys/classes when replaying an unexecuted collection admission and immediately before collection; preserve completed receipt reconciliation without a reviewer rerun.
- Add named late-class/key replay, direct-execution and completed-collection fixtures, plus the rollback procedure for a separate 0.29.0 journal view and fresh clean review.

<!-- fragment: MONO-158 sha256:b283489eebebe94bc8eb2967d26f0c8d1077423afde75b582e5a55e0588d99b7 -->
- Release 0.30.1 with the repeated-class collection admission fix and journal
  rollback procedure; assemble the task records and align the pack, plugin and
  README release versions.

## [0.30.0] - 2026-10-15

<!-- fragment: MONO-152 sha256:34004798a8f49983eddccec56da88fb010d50a7ae7100e81ac2aa3b008aab653 -->
# MONO-152

- Accept completed review findings through exact, evidence-backed orchestrator
  declines; re-read revocations for preflight and ship without rewriting receipts.
- Review committed worker bytes, list approved declines in readiness certificates,
  and count decline events separately from reviewer executions.

<!-- fragment: MONO-153 sha256:1c8e08ef60580be4e7e311245f6bb628e04f39a59c9c5f3fe19bf417b36a3e96 -->
- Stop repeated finding keys or recorded classes before another review collection; orchestrator class decisions resume the same withheld request. Require bounded whole-class fixes or verified behavior limits, and keep workers within simple Issue-scoped mechanisms.
- Preserve class stops for symlinked worktrees and pinned Issue identities; share the withheld-history lock across admission and manual recording.

<!-- fragment: MONO-154 sha256:52aae8978207cdef1e8c3312aed9de1b3ae44b606094a7fcefe8336646e68e60 -->
Review limits now park automation after two blocking external reviews or two local
passes. Chain counters survive commits, attempts and orchestrator-authorized
successors. Bounded continuation decisions use atomic, idempotent reservations;
they never admit unresolved defects.
Collections require pinned requests and correlated admission. Unpinned legacy
collections are refused. All pending admissions count on reservation and recheck.
Local stops withhold the
queue until continuation; a clean second pass keeps the normal collection flow.
Receipt issue/pins identity preserves chain counts across worktree changes;
anonymous historical receipts are ignored by scope decision.
Stable local pass IDs prevent cumulative reports in new attempts or successors
from counting earlier passes again. Internal-pass ledger events retain clean or
findings outcomes.

<!-- fragment: MONO-155 sha256:491721d58b03794029eb244b13b544be0d3cb6841bde5365af6f321563128a42 -->
- Pin the external autoreview helper source and installation proof; test current upstream status/report output through clean and approved-decline gates.
- Split expected changes above roughly 1,000 lines in critical paths during handoff; retain the worker reading ceiling and existing model policy.

<!-- fragment: MONO-156 sha256:700b1970853175d021d64eebbe56fd562744a7bf2d3aea830902e315949a422c -->
- Release 0.30.0 with evidence-backed review declines, repeated-class stops,
  bounded review automation and current autoreview compatibility; assemble the
  task records and align the pack, plugin and README release versions.
- **Incompatible update:** review journal and collection admission formats change.
  Install 0.30.0 only under cross-product quiescence: stop launches and have each
  product's orchestrator confirm idle control and an empty worker registry before
  cut-over, then restart sessions. See [Quiescence](references/install.md#quiescence).

## [0.29.0] - 2026-10-13

<!-- fragment: MONO-148 sha256:b6018a13929b4edcb1cd26694605774daebf0f097fc5550b980e9313616b2736 -->
### Added

- Publish GitHub release pages from the version tag's changelog section after validating the pack and both plugin versions; existing pages remain unchanged.
- Document installation and updates from main for users without an orchestrator, including moving a tag-pinned Codex marketplace to main and the possibility of merged, unreleased changes.

### Fixed

- Correct Codex marketplace upgrade guidance while preserving the orchestrator machine's release-tag, update-condition and installed-cache verification procedure.

<!-- fragment: MONO-149 sha256:c8d8a709e6ca197ad00e37af5a679c63683020ee58f9eb0771c16f11d0554c79 -->
### Changed

- The orchestrator runs on its owner-selected launch model and reports the authoritative model or «не удалось определить» without a policy verdict. Second Voice independence and other role routes remain unchanged (MONO-149).

<!-- fragment: MONO-151 sha256:b5a43dcc3a60c6283332fc10aa6ee820e7aa87e1ecbf5fe85d2402f6a1e68619 -->
- Release 0.29.0 with the owner-selected orchestrator launch model, automated GitHub release pages and user plugin-update guidance; assemble the task records and align the pack, plugin and README release versions.

## [0.28.0] - 2026-10-12

<!-- fragment: MONO-142 sha256:cfbbc9b6faa59c4a254a78475e31000f8ff704a08ac341d42781a71683fab19c -->
- Named Claude Code as this repository's backup worker while keeping Codex as the primary; switching requires the orchestrator's decision for a documented reason.

<!-- fragment: MONO-143 sha256:d1f5d047cf89913a79d585b27aff93232c2821d4d84948b6a3c12901e266fd60 -->
- Isolate the managed Claude CLI config test from the repository's backup worker setting, preserving the validator and explicit primary/backup pair checks.

<!-- fragment: MONO-145 sha256:c9ad4bd37fcbd3f0902c1d0e40065ce70dd05b13e7d0788d0e6f873cbfb7b78b -->
- Isolate launch fixtures from the repository's backup worker setting, preserving launch behavior and explicit backup route tests.

<!-- fragment: MONO-146 sha256:919a50b1a937e45ad5946b1e37fc15348c9bc67fe248e582fc72d6c4677c7210 -->
### Fixed

- Backup worker switching now ignores unrelated host processes and other tasks' collectors while refusing live remnants identified by captured groups, ancestry, an inherited per-attempt marker or exact attempt paths. Retained snapshots and stop proofs remain mandatory; unavailable marker reads without another trace are counted in launch evidence under the accepted residual risk.

<!-- fragment: MONO-147 sha256:060f5d7ddd74c327946a279d5e96848641800a50d612d042888c89a0b9d9d26c -->
- Release 0.28.0 with the repository's named backup worker, isolated configuration and launch fixtures, and previous-attempt process ownership checks; assemble the wave's task records and align the pack, plugin and README release versions.

## [0.27.0] - 2026-10-11

<!-- fragment: MONO-132 sha256:d98a01fa8cbf8de93478200f31db63efd66092c91cc446b5c43dea196cb04cf4 -->
- Document how a product chooses its delivery worker with one setting, how Claude Code differs from Codex and a worked selection/return example, state the Claude Code installation requirements, and return this repository's own worker to Codex.

<!-- fragment: MONO-133 sha256:1cfe2a7ab5a4d299d818adc99279fd10fd871a85e0b8395ab43c44120954d8de -->
- Allow projects to name a backup Codex or Claude Code worker. The orchestrator can open one new attempt only for subscription exhaustion or persistent provider refusal after recovery, with pinned journal evidence, unchanged reviewer and rights, quiesced and stopped previous processes, reconciled process ownership (including detached descendants) and the existing gates and attempt limit.

<!-- fragment: MONO-134 sha256:b72ec7963990877d0066da941b6494cfea041246616392d74984ba6e5df4d6b9 -->
- Release 0.27.0 with the worker-choice guide, the return of this repository to Codex, the backup worker and managed Claude Code permission fixes; assemble the final wave's task records and align the pack, plugin and README release versions.

<!-- fragment: MONO-139 sha256:a16a271c0a717858d7605dc8e6c18ddb270488e996e984420462b41d228b612b -->
### Changed

- Re-enable Claude Code for this repository's second acceptance attempt on installed release 0.26.0; the orchestrator pre-applied the transport setting, and README now identifies the second acceptance window (MONO-139).

<!-- fragment: MONO-140 sha256:9a4f7bc24eb52482b4d257d7d720e14e787d626871e23f3e07996c25f067c0b0 -->
- Keep the managed-worker journal identity hint out of the credential-redaction fixture's child process, so the full pack verification is green inside a managed Claude Code worker; the instance marker stays covered by the existing startup-ack and same-session resume test (MONO-140).

<!-- fragment: MONO-141 sha256:ce571ad1e9f9a10333313ece00aceece190a057e8882c1a0f8cbd3c002190ea8 -->
- Explicitly allow the GitHub CLI `gh api` command family and direct Read access to the two pinned pack and skills roots in managed Claude Code launch and resume settings, keeping credential, write and web-tool restrictions unchanged. Real permission acceptance remains pending the orchestrator's post-release probe (MONO-141).

## [0.26.0] - 2026-10-11

<!-- fragment: MONO-131 sha256:dd7d472d9b2d63ecb3dd653d4b628aa9864db7acc26ec546f93e31f041972d2a -->
- Select Claude Code for this repository's acceptance window through the orchestrator-pre-applied transport setting, and name the temporary selection in README.

<!-- fragment: MONO-136 sha256:713d8ac761c79af15e26d04af68b7182d23cff746b5c0b25b67ba0059ce9847e -->
- Return this repository to the Codex worker on main by the orchestrator (emergency return under the owner mandate after the live acceptance parked on Claude Code sandbox defects); README wording stays with the acceptance task.

<!-- fragment: MONO-137 sha256:606a8954a69c66f937220b21109c545643d9a56e503ee19b451108fd86fb7e2b -->
- Preserve Claude Code sandbox proxy parameters only for gate base-branch fetches with the existing managed-worker hint; keep all other Git environment filtering unchanged.
- Skip nested macOS sandbox host proofs under that compatibility hint and isolate Claude launch fixtures from real GitHub credential paths, with launch/resume and environment regression coverage.

<!-- fragment: MONO-138 sha256:59f1a906b8a148b8aca63031e6681442c0036bc8562f5ccc344ba5e1e5dd1a95 -->
- MONO-138: release 0.26.0 with the Claude Code sandbox fixes and the emergency return of this repository to Codex; assemble the interim wave's task records and align the pack, plugin and README release versions.

## [0.25.0] - 2026-10-06

<!-- fragment: MONO-127 sha256:96c657b85ab2bf3e8decd63ba96a452c790b2dad2851a453b12e21a07b5a8f92 -->
- Extract the worker transport seam with one `codex-cli` implementation for launch/resume, startup identity, waiting-command proof, liveness and usage. Keep Codex delivery behavior and existing attempt records unchanged.
- Report missing worker usage as unavailable and interrupted attempts as incomplete; mark their wave totals incomplete instead of treating absent usage as a measured zero.

<!-- fragment: MONO-128 sha256:cdb6cc0b859ddc20243a86732beb1914126132a4431a1dcbaaf533f770be0c85 -->
- Add managed Claude Code launch and resume with pinned sessions, subscription-login checks, canonical write grants, closed settings and connector sources, restricted network tools, credential-safe logs, and explicit startup refusals. Existing Codex delivery remains the default; full Claude delivery follows separately.

<!-- fragment: MONO-129 sha256:732d7248a1c0494b26a9279782045dba63409f64e550aa1d838f877aa9d0abd2 -->
Managed Claude Code delivery now supports stop/resume startup acknowledgement,
foreground phase and collection waits, attempt-correlated reports, watcher
liveness and completion without a report, and honest per-turn token accounting.
Dispatch, launch records and ready certificates disclose external-only committed
review and the startup difference; credential values must never be printed.
Codex delivery behavior is preserved. Live confirmation and collection probes
remain the orchestrator's closeout verification.

<!-- fragment: MONO-130 sha256:9ad1558aecfd51b8720512750c25f5612ed149062835694acd60a74b2b38989b -->
- MONO-130: release 0.25.0 with managed Claude Code workers, assemble the wave's task records, align pack and plugin versions, and update the README's supported worker transports.

<!-- fragment: MONO-135 sha256:617f6074f75ec7ae69a443cb42d108f4c5c98b858256fb6f86e047ae10f12e4d -->
- On macOS, allow sealed collection verification to write under the resolved Darwin user temp root so SwiftPM and Apple tools work with `swift test --disable-sandbox`. Reject overlap with protected evidence, orchestrator, skills, pack and helper paths; retain the evidence write-denial probe and private `TMPDIR`.
- Isolate macOS autoreview's private results under `~/.mono-agent-workflow/review-tmp`, outside verification and worker write grants, with no Darwin grant. Cover surviving verification descendants with portable and real sandbox fixtures; preserve a known non-clean review after denied artifact writes. The existing shared worktree exposure is unchanged.
- Add portable grant/overlap/receipt fixtures and explicit host-only macOS atomic-write and SwiftPM proofs. Stabilize existing collection fixture timing while retaining HTTP-error, pending and deadline assertions. Other platforms and receipt/contracts are unchanged.

## [0.24.0] - 2026-10-05

Breaking: the local installer is removed; use the marketplace plugin and calls such as `/mono:idea` instead of the old `mono-*` skill names. Existing task stages and certificate markers remain compatible.

<!-- fragment: MONO-121 sha256:ea3ccfbe6ee2c632ba55ab44ca4dbe0f1e2a6feb3d019e21ef09227b2b09dd53 -->
### Changed

- Mono now uses only the repository-shaped plugin layout. Installation and compatibility share a short guide; deployment requires plugin proof in both tools and a completed machine migration.

### Removed

- Retired local installation code, its identity state and operational checks. Delivery fixtures use isolated plugin trees; compatible continuation, update protection and product-repository cleanup checks remain.

<!-- fragment: MONO-122 sha256:7d2468db7141fa2bc3bf4287a54358b6f657bdf0ee5e109e0aa4b6c51c47e041 -->
### Changed

- Renamed all eleven skill directories and names for plugin calls such as `/mono:idea`, `/mono:ship`, and `/mono:review`. Updated current instructions, paths, pack checks, and four explicitly revised artifact contract fingerprints.
- Kept persisted stages, certificate markers, issue-only markers, attempt/session names, temporary prefixes, product config/state paths, and historical records compatible with their existing values.

<!-- fragment: MONO-123 sha256:0963e80c9c5f58c0a4431081a6bd3518a81f5ec22ffc325cc06e654a0d85d973 -->
- MONO-123: release 0.24.0 with the retired installer and plugin skill names, assemble the wave's task records, and align pack and plugin versions.

## [0.23.0] - 2026-10-03

<!-- fragment: MONO-117 sha256:e0905d65c4ffb9fe830bbe911f5968ce8ae22d80dbfe9d4a66155049bf9151af -->
- Allow worker resume and start gates after compatible pack updates by comparing only `surfaceRevision`; incompatible surfaces name a new attempt as recovery.
- Emit `phase-rejected` watcher events for foreign phase-report identity while preserving strict report-to-task matching through a shared identity-field constant.

<!-- fragment: MONO-118 sha256:ec7bae64df40330fed34a000df8ffc4f9c2935f6aebd9226627a3bf0dfa56d14 -->
- Package Mono as a Claude Code and Codex plugin alongside the legacy installer. Pin each attempt to its pack folder, separate external review helpers, and check all products before an update replaces a folder in use.

<!-- fragment: MONO-119 sha256:02a09593e95d8bf79f81c7010f076eae3661d2fbcc42bd53ee4e6350cb6c43de -->
- Prepare the one-time migration from the local installer to plugins in Claude Code and Codex. Document per-product migration conditions, exact legacy cleanup, release-tip source checks, updates that wait for attempts using replaced folders, and installation proof by version and tag before wave close.

<!-- fragment: MONO-120 sha256:d00b78036364c944f49b73aa71dff43049ce614b95712b7c2e7f50069f83a2c2 -->
- MONO-120: prepare release 0.23.0 for the first plugin installation and machine migration, assemble accumulated task records, preserve an empty Unreleased section, and align pack and plugin versions.

<!-- fragment: MONO-124 sha256:55817bb51b251b51c4f25d56b5a8561663d3cc72e8d2058c7df8230b6ef06a33 -->
- List registry entries without a pack root as unknown before plugin updates, continue checking other products, and retain refusals for blocking attempts or invalid registry data.

<!-- fragment: MONO-125 sha256:dc259df4fc5c9ddd288947030726d5ca715db094c7a6a932b74cb0d76d96e007 -->
- Install and update Mono from the GitHub marketplace repository: Claude Code refreshes the marketplace and plugin, while Codex pins each release tag through re-registration. Verify each installed version cache against the landing tip's Git tree before closing the wave or resuming tasks; document migration rollback from a Git checkout at the first migration release.

<!-- fragment: MONO-126 sha256:210f698d799796439c97025a11dd6379a297e611498bdf977358e9a06087f5ac -->
- Select the skill-pack deploy live pass by machine installation state: check the legacy installer before migration, use plugin installation proof after both tools migrate with clean recorded skills roots, and block closeout for incomplete migration.

## [0.22.0] - 2026-10-03

<!-- fragment: MONO-107 sha256:6a043c0974110d08f39cc16fd00982feb8e790b6ac6276fcb61a654406aa67ad -->
- MONO-107: assemble task changelog records in key order during release, preserve
  existing notes, preview without writes, and recover interrupted assembly using
  per-record SHA-256 markers. Mono task branches now leave records in changelog.d;
  CHANGELOG.md and VERSION are reserved for the orchestrator's release task.

<!-- fragment: MONO-108 sha256:c530a0e86e3c275ef3bf041bde8e3f6d8f2eda06535fb7b685eebf8a5d6d23db -->
- MONO-108: require successful validation of the exact landing commit before the next ordinary merge or installation; report pending and failed checks with a fixed deadline and record an explicit exception for a corrective Issue.

<!-- fragment: MONO-109 sha256:83d6c3149270c08c1f6a44e400f47ad306153b206786090a5bc2627a1edb6321 -->
- MONO-109: install the pack once at wave end, after all registered tasks have
  landed and their workers stopped. Preserve merged-task records through failed
  installation and close each task with proof its merge is in the installed version.

<!-- fragment: MONO-110 sha256:d7ac0e1b51dc6ed4d78d23e55b2ea48240da9aae1ffab17ff8a2011b631dd870 -->
- MONO-110: add an advisory landing observer, deduplicated PR head and force-push accounting, and shared scheduling rules for parallel task waves.

<!-- fragment: MONO-111 sha256:1989c2826dd723074dcea89498afce0c228bc12bf26ea0a6a59d0b64da109fc7 -->
- Clarify fresh-attempt liveness checks: verify the registry PID and process start time instead of searching process arguments for a transport thread ID.

<!-- fragment: MONO-112 sha256:9f8673fc8a7ce4f5f2d10ca12e06a714f9950fb31dabb15c11bb3921685e8ef2 -->
- Orchestrator command test fixtures track their own live worker PIDs, retire completed launches, and wait for process exit during cleanup, including resumed workers. Regression checks cover delayed termination and a child exiting before readiness.

<!-- fragment: MONO-113 sha256:f33c5e935577a7631ed96d01b8e194df3326680103d9776023bdaa99b09217ff -->
- MONO-113: document a timed landing-policy onboarding walkthrough, migration of
  shared release edits, staged configuration and version choices for products
  that release every merge.

<!-- fragment: MONO-114 sha256:463df2c65dc2fea0654b1bfadbbeda3e557631a7cdab7d96d344eaad34e03669 -->
- MONO-114: prepare release 0.22.0 from accumulated task records, preserve an
  empty Unreleased section, and update the canonical pack version.

<!-- fragment: MONO-116 sha256:ea25f9bdab96657ef8ddc2b0a967e3f36221787e256d71bf8e5897c69c064e3a -->
Landing records now accept green ship certificates whose PR field contains a number (with optional `#`), GitHub URL, or matching number and URL, including slash, comma and Markdown-link forms. Conflicting numbers, repositories and unrelated text are refused without changing pending installation records or the landing ledger.

- MONO-106: validate optional landing policy, reject task edits to shared paths
  before review using immutable base policy and merge-base diffs, and reserve a
  single pinned release task. Add dispatch landing facts, a config example and
  one canonical operator reference. Mono's own policy remains unconfigured.

- MONO-105: admit amended collection requests by their pins.file version without
  a phase-report version field; stale bound requests name the full expected path.
  Clear the conservative launch marker only for the identified pre-spawn refusal
  of a live wait worker after locked state checks, restore grants and allow the
  same prepared retry after exit. Preserve uncertain-launch evidence, prior
  admissions, legacy behavior, receipt contracts and U14 attention keys.

- MONO-103: complete the first live `.agents/` pre-application check under the
  owner's mandate (AE12). The orchestrator committed this repository's delivery
  confirmation window change from 1800 to 1200 seconds before start gates; the
  worker verified and preserved the config and aligned the test pin. Pack behavior
  is unchanged.

- MONO-104: replace pre-application tables with path/sha256 list items; accept
  Linear nesting and blank lines while preserving raw bytes and whole-manifest
  refusals before application and attempt registration.

- MONO-101: apply approved `.agents/` manifests by recorded owner mandate before
  dispatch start gates, with exact UTF-8 hashes, commit/ledger evidence and
  idempotent retries. Materialize covered Tech Spec manifests through the U12
  tree; reject unsafe/malformed input before spawn. Verify staged bytes, support
  approved ignored targets as literal paths, and restore original ignored bytes
  on pre-registration rollback. Reuse requires current-head blob proof; hold the
  launch lock through application and registration. Workers verify and preserve
  these files; repair/renewal requires a new dispatch. Gate/receipt/pins and
  bounded artifact contracts stay unchanged; mandate bootstrap and live rollout
  remain separate orchestrator actions.

- MONO-100: persist collector admission refusals once per report digest and
  current registry pins version in the attempt's attention file. Retry only
  when that pair changes; admission of the current collection-only preflight
  report clears the exact file, including attention for a replaced report.
  Add named fixtures for restart, retry, replacement, cleanup and lock errors;
  admission rules/reasons, receipts, locks and polling interval stay unchanged.

- MONO-99: bind worker collection requests to registered pins and dataset
  digests under U13, reusing admission comparison without gate-side writes.
  Emit `pending` (exit 2) with `publishRequest` before collection; preserve
  legacy receipts and optionally sign/verify the pins binding in gate/history
  checks. Render the pinned request in dispatch and keep the worker corpus
  within its prior budget. Receipt envelope/signature, admission shape and
  history-before-head publication are unchanged.

- MONO-98: parse snapshot documents into a block tree before selecting definitions
  and transitive coverage under U12. Keep fences and other opaque markup out of
  coverage; unknown IDs refuse before duplicate/unclosed-fence fallback. Add
  named contract and MONO-95 fixtures plus pre-change package-byte baselines,
  verified through scratch dispatch; identifier grammar, common sections and
  delivery reading budget remain unchanged.

- MONO-97: unify amendment recovery under U11 with prepared/delivered/registered
  states, saved per-version inputs, ambiguity candidates and immutable recorded
  snapshots; partial snapshot staging reserves its version. Correlated delivery recovers registration without another launch;
  historical retries preserve current pins and grants. Record the conservative
  launch boundary before resume: uncertain delivery preserves evidence and
  refuses restart/replacement, while proven nondelivery restores original grants.
  Amendment outputs include version/state/reason; report outputs include
  `writeDigests` for expanded writes without changing the write objects. Add
  installed scratch fixtures, including interrupted launch-boundary cases.

- MONO-96: install the per-attempt orchestrator collector with start/stop/status,
  empty/collection-only queue confirmation and signed history-first recovery.
  Bind recovery to admitted pins versions and actual receipt fields; reconcile
  mutable head receipts under the existing per-head lock without another review.
  Locks retain process incarnations; exclusive reclaim markers permit takeover
  only after isolated holder/gate process trees are dead. Live/unknown locks and
  connector queues stay with the orchestrator; gate semantics and receipt order
  are unchanged.

- MONO-95: install orchestrator dispatch/accept commands and the pack Linear
  adapter. Dispatch renders the single template, pins launch identity, extracts
  exact referenced snapshot definitions and refuses before registration on
  gate/input failure. Accept validates ack before plans, binds dated read-backs,
  reconciles report writes through fresh digest-bound sessions, and registers
  amendments/admissions under one lock. Printed apply instructions never count
  as success. Pins become current only after successful resume, empty queues
  confirm after session setup, and extracts stop at any peer ID definition.
  Interrupted amendment registration resumes from durable pending evidence
  without launching the worker twice; failed launches restore undelivered grants.
  Retain completed amendment evidence after pending cleanup, and rebuild refused
  dispatch snapshots from the current inputs without superseded files.
  Replacing an undelivered pending amendment preserves its original grant rollback.
  Keep earlier completed amendment results across subsequent successful amendments.
  Issue-only snapshots require a nonempty scope fingerprint before preparation.
  Scripts never write to Linear. Add installed scratch command and
  source-document extraction fixtures; retain worker corpus, core contracts and
  existing spawn/resume/consume/delivery-state request shapes unchanged.

- MONO-93: add bounded in-place gate-ack waiting, live-writer consumption,
  handshake/profile/pins registry fields, shared stall/ack clocks and finite
  post-consumption watcher continuation. Short tiny/standard deliveries may
  skip the local helper pass and put start facts in the ready-comment lead;
  targeted checks, commit, certifying collection, queue confirmations and
  existing gates/legacy consumption stay required. Update rules and fixtures
  without worker-corpus growth or new reading edges.

- MONO-89: pass `USER` and `LOGNAME` through the reviewer-bench environment
  allowlist so Claude Code can find its macOS Keychain login, while keeping
  provider credentials and other undeclared host variables isolated.

- MONO-88: add the experimental Grok 4.7 reviewer-bench route through Grok
  Build subscription login only, keep it tools-off, reject every Grok credential
  mapping, and document that historical frozen helpers cannot run the route.

- MONO-85: replace key-backed reviewer bench routes with six Claude Code and
  Codex CLI subscription routes, require recorded subscription-login evidence,
  and add plan-scoped tools-on/off protocols. Tools-on admits Codex without
  `--no-tools`, preserves `--no-web-search` with its documented cache-search
  limit, keeps Pi tools-off only, refuses frozen-plan overrides, and separates
  common and production report groups without disclosing protocol to graders.

- MONO-87: replace consumer-specific examples and template text with a fictional
  neutral product, remove the owner identifier from the pack config, disable its
  issue-only lane, and preserve fixture coverage through machine-token and
  structural checks.

- MONO-84: increase the confirmation default to 1800 seconds with a shared
  configuration check that keeps it below the evidence limit; make adjudication
  replacement key off `eventId`; add current, reasoned matrix waivers; and
  document amendment-before-collection ordering and late-collection recovery.

- Add per-product model role overrides with engine/transport and effort validation,
  bound producer/reviewer decisions, and immutable BASE route fingerprints through
  dispatch, collection, receipts and launches. Isolate invocation provider variables,
  preserve legacy receipt checks, and update policy references by displacement.


### Changed

- MONO-81: add an installed reviewer comparison bench and default candidate routes. Freeze archived code/base, dataset and helper inputs; exclude irreproducible cases and unadmitted routes; run the common tools-off protocol and a separate production baseline; retain anonymous grading, gold scoring, failures, usage coverage and feasibility reports. Add scratch fixtures and the sampling protocol. Permit model literals only in the explicitly marked experimental routes file, with negative fixtures preserving production-consumer restrictions. Reviewer policy, delivery gates and the worker corpus remain unchanged.

- MONO-80: add the append-only decision journal, deterministic current-entry rendering, immutable dataset versions (including identical-input recovery of an interrupted digest publication) and digest-checked ignored materializations. Validate optional phase proposals without changing confirmation semantics; derive review hints from adjudications and retain reasoned withheld collection requests. Add the approved-pilot dispatch block and orchestration instructions, install the new runtime module, and cover journal/history, versions, materialization, proposal references, hints and dispatch structure with fixtures. Worker corpus bytes remain unchanged.

- MONO-83: install `review-ledger.mjs` with the private runtime, reject installer manifests whose relative `.mjs` imports are not included, and cover the missing dependency plus a real installed `wave-cost.mjs --ledger` path with named fixtures.

- MONO-79: add review-event accounting with cross-source identities, explicit launch causes, separate certification roles, unresolved coverage and evidence-backed adjudications. Capture reviewer usage before receipt signing, retain validation lines while streaming, accept only the legacy and streaming fixed invocations, and archive immutable dataset versions. Prefer review-ledger counters and provider usage in wave cost, preserve the legacy line without a ledger, and exclude retired registry entries when selecting final delivery reports. Add correlation, retention, usage, archive and cost fixtures.

- MONO-78: derive and canonicalize both Git directories from the requested worktree on launch and resume, with locally cleaned Git reads for directory discovery and capsule HEAD. Keep exact grant pins and all protected-path guards. Read green time, recorded merge time and review rounds independently from top-level `mono-deliver` fields, with legacy report/ledger fallback and valid zero rounds. Update dispatch, sandbox and README instructions; cover exact sets, environment redirection, guards and cost sources with fixtures. Add a paired host fetch/add/commit probe, deferred to the orchestrator at deploy inside nested sandboxes.

- MONO-76: make the English README the complete pack description and sole 34-rule owner index, with required-section and resolvable-link checks. Require a Linear Issue before pack edits and same-PR README freshness. Remove the Russian owner documents, reconciliation/publication workflows and their validators; migrate documentation model-policy and installer fixtures to README. Install README with an asset hash and omit the ownerLayer lock field. Linear document stubs and orchestrator-root cleanup remain deploy-owned.

- MONO-75 (breaking, surfaceRevision 4): dispatch one mono-deliver context with separate code/preflight/ship owners. Add durable per-write reconciliation, whole-queue confirmations and phase capsules; finish as green or parked. Install head-bound gates and orchestration launch/resume/ack tools together, with halt and persistent attempt caps. Replace fixed PR silence with bounded evidence accumulation; preserve all green conditions. Count the sequencer and worker contract without raising the 99,882-byte ceiling.
- Collect preflight evidence only from the orchestrator outside worker write grants; workers verify pinned receipts with collect:false. Bind dispatch inputs and retain one confirmation-request for each collection. Grant only reports/ as the worker mailbox, keep confirmations/control state outside the grant, and record capsule writable_roots. Use preflight-collect:<head>:<n> for collection retries. Run verification and review behind sandbox evidence-write denial probes and writable private temp directories; disable Git monitors/hooks and refuse repository executable filters during gate reads and serialize collection per head. Use the configured confirmation budget for adapters. Preserve global Git excludesFile without restoring executable global settings. Skip the real sandbox fixture inside nested Seatbelt; require the orchestrator host proof. Seal collection consistency before persistence and review against the immutable base SHA. Bind bot remark dispositions to current comment content. Ship watch waits for pending evidence until its deadline. Accept UNSTABLE/MERGEABLE when all non-passing checks are policy-accepted terminal non-blocking and nothing is pending; retain required-check success and refuse terminal merge obstacles. While checks are pending, accumulate BLOCKED/UNKNOWN evidence; one-shot returns the pending reason and watch stops only at readiness or its deadline. Limit collector writes to the worktree and one private temp directory, regardless of request-listed worker grants. Preserve successful sandbox denial proof when verification or review exits with a failure. Refuse collector/start Git reads for repositories with submodules rather than inspecting nested executable-filter configurations. Bind optional orchestrator-owned review datasets under evidenceRoot by source path and file SHA-256. Supply a temporary repo-relative copy to the helper, verify its digest before/after review, record source/digest/copy and remove the copy afterwards. Launch the helper with the gate’s hardened Git environment.

- Preserve startup-log cursors beyond 1 MiB; bind collection confirmations to authenticated immutable history receipts; reject outstanding requested changes; share complete parked-report correlation between watcher and acknowledgement consumption.

- Enforce phase and sequence predecessors in both publication and queue confirmation; retain report snapshots in durable confirmations and re-read them during recovery before applying later writes. Find fallback predecessors under dispatched writable roots when later phases return to the normal mailbox.

- Require the live PR head/base’s sealed preflight receipt inside the ship gate before judged outcomes; retain receipt identity in ship evidence state and its path in the gate answer.

- Bind review receipts to head and merge-base, refresh remote-tracking base refs and use the live PR base tip in ship. Preserve receipts across base advances with an unchanged diff; new heads or a different merge-base still refuse.

- Record rules API 403/404 as unavailable on the repository plan/visibility while retaining explicit required checks and merge checks. Keep branch slashes in the endpoint path; retry other GitHub read failures only within the existing ship deadline. Materialize the captured PR base object when a force-push makes it unreachable from the freshly fetched branch tip.

- Restore trusted global/system credentials, URL rewrites and askpass/SSH settings only for base fetches; keep hardened Git reads, disabled hooks/monitors and replacement/graft protections. Report failed fetches as pending in watch and refuse one-shot.

- Await lazy UNKNOWN mergeability even after checks finish; keep one-shot pending, watch recovery and the original deadline. Known terminal merge/check failures still refuse immediately.

- MONO-74: split the delivery-worker contract from orchestrator transport,
  registry, watcher and resume policy. Shorten delivery/deploy instructions,
  centralize worker report and certificate references, and move explanatory
  rationale outside delivery reading. Preserve audience-adapted dispatch,
  stage ownership, gates, report fields and the protected contract core.
- Install dependency-free `read-budget.mjs` beside `wave-cost.mjs`. Validate
  one recursive, deduplicated union of the three delivery skills and all
  mandatory, conditional and inline pack reads. Print composition, bytes and
  approximate tokens (bytes/4); negative fixtures cover oversized additions.
- Record the approved pre-rewrite baseline: 334,371 bytes / 28 files. At implementation handoff, the
  source corpus was 98,834 bytes / 21 files (~24,708.5 tokens); the
  installed corpus was 99,882 bytes (~24,970.5 tokens), including generated
  skill headers. Set the validator ceiling to the measured installed 99,882
  bytes. The 60,000-byte target was not reached: protected issue-only/model
  policy and PRD/Tech Spec contracts consume 36,943 bytes; the remaining
  worker protocol, stage gates/certificates, feedback and output obligations
  require a later delivery-contract change for further substantial reduction.
  Keep map coverage and the constitution's moved authority link current.
- Preflight review restores the canonical Russian owner glossary, jargon
  exclusions and live-verification phrases, and gives ship verdict copy one
  explicit template home; restore implement's conditional questioning-policy
  read for interactive questions and explicit Project-first Delivery Start steps.
  Preserve ship formal review/check for drift-candidate certificates.
  After removing duplicate prose, the final source
  corpus is 98,816 bytes; installed 99,846 bytes clean (99,864 with dirty
  markers); the
  accepted 99,882-byte ceiling and all gates remain unchanged.

- MONO-73: remove prose pins from workflow validation. Keep explicit machine-token pins, document skeleton checks, script behavior fixtures, and the four unchanged contract fingerprints. Agent-only rules remain in the text and review; AE6 scratch-copy fixtures cover rewording, missing structure, weakened lane fields, unlisted pins, and contract edits.

### Wave cost telemetry (MONO-72)

- Add the dependency-free installed `wave-cost.mjs` runtime script. It sums
  every per-turn usage event across all stages and attempts without counting
  cached input twice, reports all other measurable per-PR components and
  explicit unavailable reasons, records actual pack reads, and emits JSON plus
  one Russian status line.
- Carry that exact line in deploy closeout and orchestrator status, with
  structural template checks and synthetic multi-turn, missing-data, and
  installed-root fixtures. Cost remains telemetry and never a delivery gate.

### Owner-layer reconciliation (MONO-71)

- Clarify that a filed owner-layer difference stays confirmed when its record
  is canceled or closed, and document Linear's bare issue-key rewrite without
  changing reconciliation comparison behavior.
- Reject bare `MONO-<number>` Issue keys in both owner-layer documents while
  continuing to allow contract and artifact identifiers such as `PC-005`,
  `IS-004`, and `К-22`; structurally protect both new rule clauses.

### Repository hygiene (MONO-70)

- Ignore `.claude/` and `.worktrees/` so local agent workspaces do not mark
  clean skill-pack installations as dirty.

### Model policy (MONO-69, 0.21.0)

- Add `references/model-policy.md` as the sole model and role-effort source
  for seven roles. Preflight, both Second Voice branches and worker launches
  resolve roles; risk classes, class efforts and critical escalation remain
  unchanged. The owner-approved reviewer/producer pairing remains an owner
  decision, and worker selection is never inferred from risk class.
- Validate role bindings, model-id syntax across the active surface, and the
  complete set of review routes structurally instead of pinning model names.
  Scratch-tree fixtures cover changed cells, stale ids, wrong/unknown/duplicate
  roles, altered/extra/duplicate routes, command generation and launch provenance.
- Record policy intent separately from parameters actually set for each of
  the three transports. Existing threads keep their launch pins; legacy
  records are not backfilled. Orchestrator status distinguishes a verified
  match, a mismatch and unavailable evidence.
- Update the Russian map and article К-22 to refer to roles. This is a minor
  release for new checks and backward-compatible workflow additions; the
  installed surface revision and existing identity gate do not change.

### Breaking

- The installed surface narrows from 14 to 11 skills: `mono-project`,
  `mono-prd`, and `mono-spec` are retired. Their normative rules remain in
  `references/contracts/`; raw Project intent routes to `mono-idea`, while PRD
  and Tech Spec creation or repair routes to `mono-handoff` (accepted pre-ship
  drift remains owned by `mono-ship`).
- `surfaceRevision` advances from 1 to 2. Upgrade with the transactional
  `node scripts/install-local.mjs --breaking` flow only after orchestrators are
  idle and worker registries are empty, then restart open agent sessions.

### Added

- Owner layer, part three — the procedure around the two documents.
  `mono-orchestrate` gains an Owner-layer reconciliation step that runs at every
  session start and on the owner's «сверь конституцию/карту»: it reads «Карта
  пака» and «Конституция пака» from Linear by the ids in
  `owner-layer/documents.json`, compares each with its installed copy under
  `../.mono-agent-workflow/docs/ru/` by normalised hash (LF, no trailing
  whitespace, `Версия пака:` lines removed, trimmed, one closing LF), and turns
  a difference into exactly ONE non-startable draft Issue per difference hash,
  carrying the snapshot (document id, base hash, diff hash) in the Issue body
  and confirmed by reading the created Issue back. The draft is activated only
  through the ordinary create-then-approve path: editing a document is a
  request, never an approval. The status line «Конституция и карта:
  синхронизированы | <N> правок ждут» is added to
  `templates/orchestrator-brief.md`.
- `mono-deploy` gains an `owner-layer publish` step after `project-update`: when
  the deployed PR changed `docs/ru/*`, it re-reads the Linear document, compares
  its normalised hash with the snapshot's base hash, and writes the merged copy
  with its `Версия пака:` line only when the two agree — then confirms the write
  by reading the document back, because the update response truncates `content`
  and a Linear write can report success while applying nothing. The outcomes are
  `Owner layer: published <document> @ <sha>`,
  `not published — concurrent owner edit`, `not published — no snapshot`,
  `not published — <reason>` for a connector failure (including a write no
  read-back confirms), and `n/a — deploy did not change docs/ru`. Every outcome
  is verdict-neutral: the deploy verdict never changes and closeout is never
  blocked. The `Owner layer:` field joins the deploy closeout block and
  `templates/deploy-output.md`.
- `scripts/validate-workflow.mjs` gains `validateOwnerLayerProcedureSurface()`:
  both document paths must appear in the `mono-orchestrate` "Read when" tier and
  in the step itself, and `Owner layer:` must appear in `mono-deploy` and in the
  deploy output template. Structural only — no new prose pins.
  `references/install.md` and the README describe how the owner layer is edited.
- Owner layer, part two: `docs/ru/konstituciya-paka.md` is the Russian
  constitution of the pack — 34 articles in nine sections covering the rules the
  owner sees and decides: status language, project-update form, ownership,
  approvals and mandates, the issue-only lane, models and review, deploy and
  closeout, honesty and boundaries, and changing the pack itself. Each article
  carries `Правило:`, `Почему:`, `Где живёт:` and an `Опора:` list; the two
  articles whose rule does not yet exist in the pack carry
  `Статус: предложение` instead of an anchor.
- `scripts/validate-workflow.mjs` gains `validateOwnerLayerConstitution()` and
  its parser fixtures, reusing the coverage inventory and the fence walk of the
  map check. An anchor is a pack path plus either a heading text (matched among
  H1-H4 after the `#` markers) or a stable ID (`## PC-013`-style, or a numbered
  invariant of `templates/project-update.md`); a verbatim sentence is never
  validated. A duplicate `К-NN`, a repeated anchor inside one article, a path
  outside the inventory, a heading or ID that no longer exists, a missing
  `Опора:` on an article without `Статус: предложение`, a missing `Правило:`,
  `Почему:` or `Где живёт:` field, and a heading that means to be an article but
  does not match `## К-NN.` each fail with the article number, the file, and the
  anchor. The catalogue's composition is deliberately NOT pinned: which articles
  exist is the owner's product decision, and a check that fixed the list would
  turn the owner's own edit red.
- Owner layer, part one: `docs/ru/karta-paka.md` is the Russian map of the pack —
  one entry per file, in working order, with purpose, audience, key rules, and
  what to change. `scripts/validate-workflow.mjs` gains
  `validateOwnerLayerMap()`, a structural coverage check over the inventory
  (`skills/`, `references/` recursively, `templates/`, `scripts/*.mjs`,
  `AGENTS.md`, `README.md`): a file with no entry, an entry with no file, a
  duplicate heading, and a missing field each fail with the path.
- `scripts/install-local.mjs` publishes `docs/ru/*.md` as pack-private payload
  at `<skills-root>/.mono-agent-workflow/docs/ru/`, records their hashes in the
  lockfile under `ownerLayer` (modelled on `runtimeScripts`), and builds the
  `.mono-agent-workflow/` allowlist as the union of runtime scripts and
  owner-layer documents. The extra-file scan stays fail-closed and now reports
  `Unexpected installed pack file` for either payload kind. `references/install.md`,
  `references/versioning.md`, and the README Documentation Map describe the layer.
- `mono-deploy` gains a `project-update` step between `mono-closeout` and
  `learn`: one Linear project update per deployed Issue, in product language,
  and — when that shipment was the project's last — the project's transition to
  `Completed` before the final update is published. Completion is judged by
  Issue status TYPE (`completed`, `canceled`, and `duplicate` do not block; any
  other type does), and its normative wording lives in `references/lifecycle.md`
  (Deploy).
- `templates/project-update.md`: the single home of the update's form, its text
  invariants, the live-mode rule, two verbatim examples, and the accepted
  13-update acceptance set. The installer ships it into every skill of every
  root like the other templates.
- Closeout gains two additive fields, in the Issue comment and in
  `templates/deploy-output.md`: `Project update:` and `Project:`.
- Issue-only shipments reach a project feed. An issue-only Issue names its
  theme project in `Связи` as the plain-text line
  `Тематический проект: <имя>` (or `Тематический проект: нет — <почему>`) —
  a machine, language-independent field, never a Project relation or chip —
  and `mono-deploy` publishes the ordinary update on that project at
  closeout, without touching its status, including for a project already in
  `Completed`. An unnamed, missing, or ambiguous theme project becomes a
  spoken `n/a`/`not posted` reason instead of a silent `n/a`. The rule lives
  in `templates/issue.md`, `skills/mono-issue/SKILL.md`,
  `skills/mono-deploy/SKILL.md`, the new `## Theme project` section of
  `templates/project-update.md`, `templates/deploy-output.md`,
  `references/lifecycle.md`, `references/artifact-rules.md`, and
  `references/issue-only-lane.md`, with a structural field check in
  `scripts/validate-workflow.mjs`. The line is inside the whole-body
  fingerprint, so adding it to an approved Issue needs a create-then-approve
  renewal; an Issue approved before the rule simply closes out as `n/a`.

### Changed

- Mandatory `mono-preflight` autoreview moves off the GPT-5.6 family and onto
  Claude Opus 5, per the owner decision of 2026-09-06. All five rows of the
  canonical table in `references/autoreview-routing.md` route to
  `claude-opus-5` and are graded only by reasoning effort; the Invocation
  examples, the Certificate Evidence rule, the flag rule and `ready`
  prohibition in `skills/mono-preflight/SKILL.md`, and the certificate line in
  `references/artifact-quality.md` all pass `--engine claude`, and the
  certificate shape carries `model=<claude-opus-5>`. A `ready` verdict reviewed
  on Opus 5 is no longer recorded as a deviation from the table.
- `references/autoreview-routing.md` states the situation honestly instead of
  keeping the retired provisional framing: while workers run on Claude the
  review is same-model at every class, the compensations are unchanged (the
  mandatory live QA gate before closeout and the no-test-edits rule), and
  cross-vendor review is what happens when the worker engine is Codex. A
  `standard` re-tier still lands as a change to the table, never as a per-run
  override. The hidden-fallback ban now names both channels the helper offers —
  the `--fallback-model` flag and the `AUTOREVIEW_FALLBACK_MODEL` /
  `AUTOREVIEW_CLAUDE_FALLBACK_MODEL` environment variables. The defect-handling
  line in `skills/mono-deploy/SKILL.md` names the standard route instead of the
  retired model, keeping its re-tier pointer verbatim.
- The remaining autoreview-route mentions follow the same move: `AGENTS.md`,
  `README.md`, `references/install.md`, `references/lifecycle.md`,
  `references/versioning.md`, and `examples/consumer-dogfood.md`.
- `scripts/validate-workflow.mjs` moves every affected pin together with its
  text and drops three pins that guarded editorial wording on a paragraph this
  change abolishes: `PROVISIONAL pending live-QA validation of the`,
  `hermes-dashboard waves`, and
  `if live QA surfaces defects that Luna-reviewed code shipped`. The pin list
  for `references/autoreview-routing.md` goes from 16 to 13 entries and gains
  no new prose pin; the anti-duplication guards for the canonical table are
  restated for the new route.
- `mono-orchestrate` owner-facing statuses switch to product language: the
  subject of every line is what the product now does for its user; Issue
  keys, stages, wave slice codes, and mechanics are never the subject. The
  «Статус» shape in `templates/orchestrator-brief.md` opens with a
  «Решений от тебя:» counter, separates «Новое за <период>:» from
  «Где мы к цели», adds «Можешь потрогать:», «Чем рискуем:»,
  «Обещал — не сделал:», and «Следующий контакт:», renames
  «Простои и отклонения:» to «Что пошло не так:», moves the machine
  register into a «Техника (можно не читать):» tail, and keeps
  «Нужно от тебя:» as the last block. `references/human-friendly-output.md`
  gains «Product Language For The Owner» with a stage glossary.
- The «Project Updates are not a required gate» rule is preserved everywhere it
  already lived and extended in `AGENTS.md`, `references/artifact-rules.md`,
  `references/install.md`, and `skills/mono-deploy/SKILL.md`: the update is an
  informational result of closeout, and its failure never changes a deploy
  verdict. `mono-check post-ship` states explicitly that a missing update is
  never a `FAIL`.
- `mono-orchestrate` carries the published update's URL and the project
  completion result into the «Linear:» line of the next status; `resume` never
  sweeps projects for completion.
- The owner status surface is reconciled end to end after the product-language
  change: `templates/orchestrator-brief.md` drops the last «Простои и
  отклонения» label, moves the «Цена волны» block into the
  «Техника (можно не читать):» tail where key-led lines belong, numbers
  «Нужно от тебя» items by board-aligned IDs (`1a-…`) instead of a running
  count, adds the «стоит: <из-за чего>» state and the third verification state
  «проверка после выкладки прошла», and stops folding «Решил сам:» and
  «Что пошло не так:» into «можно не читать». `skills/mono-orchestrate/SKILL.md`
  matches: the final response points at «Итог волны», cost telemetry sits
  inside «Техника», and «Нужно от тебя:» stays the last block.
- The worker registry gains an optional `product_name`
  (`templates/orchestrator-report.md`, `references/orchestration.md`), and
  `templates/compact-instructions.md` now points at that field instead of a
  name that no record carried.
- `scripts/validate-workflow.mjs` holds the status shape structurally rather
  than by editorial pins: the key-led-bullet check now exempts only the
  «Техника (можно не читать):» block, so the machine register may be key-led
  while every owner-facing block — «Нужно от тебя» included — is still judged,
  and
  sixteen brittle prose pins (a section heading's wording, glossary arrows,
  a duplicate of a pin `validateHonestLedgerContract` already owns) are
  removed. The five structural checks, the section-label pins, and the eight
  invariant-bearing prose pins stay. `AGENTS.md` records the rule — new checks
  are structural, no new prose pins — and the caveat that an editorial pin may
  be dropped when it guards wording rather than an invariant.
- Owner assignment now covers the remaining creation points, so no Project or
  Issue the agent creates is left unowned: the hotfix Issue filed from the Live
  QA gate (`skills/mono-deploy/SKILL.md`) and from orchestrated
  deploy-and-closeout (`skills/mono-orchestrate/SKILL.md`) is created with
  `assignee: "me"`, and the follow-up Project opened when scope grows after
  `ready` (`skills/mono-preflight/SKILL.md`, `references/issue-only-lane.md`)
  is created with `lead: "me"` and its Issues with `assignee: "me"`. Existing
  assignments are never overwritten, and the ownership policy line in
  `references/artifact-rules.md` is unchanged.
- The ownership policy line in `references/artifact-rules.md` now states the
  rule in force at all six creation points — `mono-idea` sets the Project
  lead, `mono-handoff` and `mono-issue` the Issue assignee, `mono-deploy` and
  `mono-orchestrate` the assignee of a hotfix Issue, and the follow-up Project
  opened after `ready` (one creation point, documented in both
  `mono-preflight` and the issue-only lane) takes that lead plus the assignee
  of every Issue created in it — with existing assignments never overwritten.
  It replaces the tail that deferred the remaining points to a separate slice,
  which the entry above has since landed. The line carries no validator pin
  and none was added.
- `templates/project-update.md` becomes the single form for every writer of a
  Linear project update — `mono-deploy` at closeout and the orchestrator when
  it publishes a project sweep, a completion by hand, or a retro note — and it
  gains a second form. «Выкладка» keeps the shipped-result shape; the new
  `## State update` section defines «Состояние» for an update with no shipment
  behind it, with health by fact, a chip that names the blocking or next-step
  Issue or is absent, and a ban on dates, percentages, and slice listings. The
  invariants tighten to a title of at most 10 words and a body of one to two
  sentences and at most 35 words, add the capability-list test and the ban on
  service subjects («агент», «скилл», «сервер», «пак», «MCP», «валидатор»,
  «воркер»), and gain «Один результат — один апдейт» (14) and «Стоп-словарь»
  (15); invariant 10 now says that the stop dictionary governs HOW a result
  shipped and never forbids naming what shipped. The issue-only path follows
  invariants 1-12, 14, 15. Both exemplars are replaced by their rewritten live
  versions, a «Состояние» example joins them, and the acceptance set becomes
  the 32 updates of 2026-09-07 with a second anti-example.
- The other writers point at that one form: `mono-orchestrate` reads the
  template in its «Read when» ladder and writes a project update only in one of
  its two forms — the status register and the ledger never reach a Linear
  update, and a sweep over several shipped Issues is split into one update per
  Issue; sub-step 6 of the `project-update` step in `skills/mono-deploy/SKILL.md`
  names «Выкладка» as its form and leaves «Состояние» to the orchestrator; and
  Product Language For The Owner in `references/human-friendly-output.md` links
  to the template as the stricter rule for updates.
- `scripts/validate-workflow.mjs` adds `## State update` to the required
  headings of the template and one structural check that the tier-2 «Read when»
  block of `mono-orchestrate` carries the template path; the tier-2 heading and
  tier-rule strings move from `validateReadFirstTierContract` to module level so
  both checks read one copy. No new prose pin was added.

### Fixed

- The validator no longer crashes with `EISDIR` in a checkout that holds
  nested worktrees. `git ls-files` reports a nested repository as a single
  directory entry and `fs.existsSync` accepts it, so the retired-adapter
  reference scan in `scripts/validate-workflow.mjs` now reads an entry only
  when it is a regular file; directories, linked worktrees, and submodule
  entries are skipped. Tracked files are scanned exactly as before, so a
  retired adapter name outside the historical allowlist still fails the check.
- Owner-layer normalisation no longer reports a synchronised document as
  changed. Linear's document service rewrites every unordered-list marker to
  `* ` on every write — a property of the service, not of our files — so a
  document published intact always produced a fresh-read hash that disagreed
  with the installed copy's hash, which meant `mono-deploy`'s mandatory
  read-back reported `not published — write not confirmed by read-back` for
  writes that had landed perfectly, and `mono-orchestrate`'s reconciliation
  filed the owner a draft Issue for edits they never made. The normalisation
  rule gains one more step, identically worded in `mono-orchestrate`'s
  reconciliation (step 3) and in both `mono-deploy` owner-layer publish
  sub-steps (3, the pre-publication snapshot, and 6, the mandatory
  read-back): a line whose first non-whitespace characters are an
  unordered-list marker (`- `, `* ` or `+ `) is rewritten to the canonical
  marker `- `, preserving indentation, before hashing. The base hash is now
  stated explicitly to come from a fresh `get_document` read, never from the
  text a step believes it sent or is about to send, in both the place it is
  defined (`mono-orchestrate` step 4) and the place `mono-deploy` recovers it
  for comparison. `scripts/validate-workflow.mjs` gains
  `validateOwnerLayerMarkerCanonicalization()`: the marker-canonicalisation
  clause must appear in a bounded slice of all three sites, or the check
  fails. Structural only — no new prose pin.
- Owner-layer reconciliation no longer files a duplicate draft for an owner
  edit that is already on record. Step 5 said to look for a record carrying
  the document id and diff hash without saying how, and a literal search on
  the 64-character diff hash finds nothing: Linear's issue search does not
  match a hex hash inside a body, while it matches a dash-separated UUID
  precisely — a property of the search, not of our data. Measured against a
  real filed record, that search returned ten unrelated Issues and missed it
  entirely, so every run concluded "not filed" and created another draft.
  Step 5 now names the lookup: search by the document id, then confirm a
  candidate only by reading its body and requiring both the same document id
  and the same diff hash together in its «Снимок контекста» — result rank is
  never confirmation, only the read body is — and states explicitly that an
  empty or irrelevant search result is not proof no record exists, so nothing
  may be created before that search has run and its candidates have been
  read. Pre-ship review on this Issue's own PR added a third clause: a
  search that errors, times out, or returns a partial/unreadable result is
  not the same thing as a completed search that read its candidates and
  found none, so it must not license creation either.
  `scripts/validate-workflow.mjs` gains
  `validateOwnerLayerRecordLookupByDocumentId()`: all three clauses must
  appear inside step 5's own bounded slice, or the check fails. Structural
  only — no new prose pin.

## [0.20.1] - 2026-07-16

Completes the public brand migration by renaming the canonical GitHub
repository from `darkdepot/linear-agent-workflow` to `darkdepot/mono`.

### Changed

- The installer now records `darkdepot/mono` as the canonical upstream
  repository in generated lockfiles.
- README and install/versioning documentation now point to
  `https://github.com/darkdepot/mono`.
- Previous-brand repository markers remain supported only as migration input
  for installer-owned `0.19.x` state.

## [0.20.0] - 2026-07-16

Rebrands the workflow skill pack from `linear-*` to `mono-*` while keeping
Linear as the durable product/project system of record.

### Breaking

- All public skill names and commands now use the `mono-*` prefix:
  `mono-idea`, `mono-handoff`, `mono-implement`, `mono-preflight`,
  `mono-ship`, `mono-deploy`, and the related atomic/review/check skills.
  The old `/linear-*` commands are not installed as aliases.
- Project policy moves from `.agents/linear-workflow.config.json` to
  `.agents/mono-workflow.config.json`.
- Installed-pack state moves from `.linear-agent-workflow*` to
  `.mono-agent-workflow*`, and `LINEAR_WORKFLOW_KNOWN_ROOTS` is superseded by
  `MONO_WORKFLOW_KNOWN_ROOTS`.
- Durable workflow markers and certificates written after this release use
  the `mono-*` brand, including `mono-issue-only marker`,
  `mono-preflight certificate`, and `mono-ship green certificate`.

### Added

- Installer migration support discovers previous-brand lockfiles, installs the
  complete `mono-*` pack, removes installer-owned `linear-*` skills, and
  replaces the old lock/runtime paths. The previous environment override
  remains readable during migration.
- Project config migration reads previous JSON or Markdown config, writes the
  Mono JSON config, and removes previous-brand vendored skills, generated
  checkers, lockfiles, configs, and updater workflows with `--write --clean`.
- The issue-only resolver continues to read an already-approved
  `linear-issue-only marker`, so the brand migration does not revoke durable
  Linear approvals. New and renewed marker comments use the Mono marker.
- Functional fixtures cover installed-pack migration, previous JSON/Markdown
  project config migration, and previous-brand durable marker compatibility.

### Changed

- All skill frontmatter, cross-skill routing, templates, references, examples,
  plans, validation pins, runtime paths, user-facing status text, and docs now
  use the Mono brand.
- The artifact linter entry point is now
  `scripts/lint-mono-artifacts.mjs`; `scripts/verify.mjs` invokes the renamed
  checker.
- The local checkout and GitHub repository slug remain
  `darkdepot/linear-agent-workflow` for this release; lockfile upstream
  identity continues to record the actual repository URL until that external
  rename is performed separately.

### Migration

Update installed skill roots:

```bash
node scripts/install-local.mjs --remove-stale
node scripts/install-local.mjs --check
```

Migrate each project repository:

```bash
node scripts/project-config.mjs --repo /path/to/project --write --clean --check
```

Restart the agent runtime after installation so its skill registry reloads,
then use `/mono-*` commands.

## [0.19.1] - 2026-07-11

Makes the code-review model policy an explicit design choice next to the newly cross-vendor Second Voice (MONO-13).

### Changed

- `references/autoreview-routing.md`: states that cross-vendor review is deliberately not a code-review requirement and must not be added by analogy to the Second Voice. Independence-by-different-vendor guards subjective product judgment (the Second Voice's job, where two instances of one model share priors); code review is grounded in the concrete diff, so the gate is served better by matching model strength to risk within the GPT-5.6 Luna/Terra/Sol ladder than by crossing vendors. Cross-vendor code review remains only the existing `risky`-class compensation, and only when the worker engine is not Codex. Pinned in `scripts/validate-workflow.mjs`.

## [0.19.0] - 2026-07-11

Second Voice model selection is now cross-vendor and relative to the orchestrator (MONO-12), fixing a self-review echo observed live.

### Changed

- `references/orchestration.md` `### Second Voice`: the reviewer model is selected relative to the orchestrator and must be a different model family — a fresh context on the *same* model inherits the same blind spots and collapses into self-review. An orchestrator on any Claude model (Fable, Opus, Sonnet, …) draws its Second Voice from `gpt-5.6-sol` at `model_reasoning_effort="high"`; an orchestrator on GPT-5.6 (`sol`, `terra`, `luna`) draws it from Claude Opus (latest) at high reasoning. Both sides run at high reasoning effort. The prior binding hardcoded an Opus-class reviewer and keyed independence on a distinct *session* rather than a distinct model, so an Opus orchestrator interviewed an Opus reviewer.
- Fallback is explicit: only when the cross-vendor model is unreachable (no Codex auth, or no Claude access) does discovery fall back to an in-session lens pass, with the reason recorded. A same-model Second Voice is not an acceptable fallback.

### Added

- `scripts/validate-workflow.mjs` pins both invariants (`a different model family from the orchestrator`, `A same-model Second Voice is not an acceptable fallback`); break/restore negative test recorded in `docs/spikes/mono-12-pin-tests.md`.

## [0.18.1] - 2026-07-11

Hotfix release from the first live run of the heartbeat watcher against a real orchestrator directory (MONO-11).

### Fixed

- `scripts/watch-workers.mjs` no longer emits `EVENT:dead` for retired Issues: log checks are scoped to Issues present in the active `workers.json` registry; a directory's historical logs are outside the watcher's scope. Registry-side checks (entry-without-log, pid-gone) are unchanged.
- Completed-but-unconsumed workers no longer trigger false `EVENT:stall`/`EVENT:dead`: a terminal mailbox report for the same Issue+stage suppresses events even when the Codex CLI's final shutdown writes leave the report marginally older than the log (grace window of one stall threshold), guarded by the log's birthtime so a prior-attempt report can never mask a genuine retry death.

### Added

- Heartbeat contract sentence in `references/orchestration.md` — the watcher observes the active registry, not the directory's history — pinned in `scripts/validate-workflow.mjs`; before/after fixture reproductions and discrimination probes recorded in `docs/spikes/mono-1-watcher-spike.md`.

## [0.18.0] - 2026-07-11

Wave-2 hardening release: MONO-5 through MONO-10 close the contract, hygiene, telemetry, integrity, and ops gaps found while dogfooding orchestrated delivery, and amend the autoreview model routing.

### Added

- Goal contract and verification binding (MONO-5): `templates/orchestrator-dispatch.md` gains a `## Goal Contract` section — the durable end-state lifted verbatim from the Issue, runnable verification commands, and what must not change or break — so a worker can judge its own "done" against the contract instead of vibes. `templates/orchestrator-report.md` gains `verification_items` (`pass | deferred | not-run`, optional in shape but mandatory in coverage): stage exit reports in `linear-implement` and `linear-preflight` enumerate every «Как проверить» item and cannot claim completion while an item is silently missing; the orchestrator audits `verification_items` coverage before advancing a stage-terminal report.
- Review-loop hygiene (MONO-6): before the first resolver cycle the review bots' configuration is checked and config-class noise is fixed via configuration, never burned down with resolver cycles; duplicate findings are deduplicated without consuming the cycle budget, guarded by a double fail-safe (in doubt = novel, dedup must never dismiss real findings); a published-replies submitted-check (no pending draft reviews) becomes a green-certificate precondition; after the authorized final resolver cycle convergence is non-blocking — remaining threads get deferral replies and a follow-up issue when warranted.
- Per-feature cost telemetry (MONO-7): `references/orchestration.md` gains a `## Cost Telemetry` section — tokens summed across all attempts of a stage from the last `turn.completed` event per thread, review cycles counted, stage wall-clock from ledger timestamps with `recorded-late` entries honestly marked; status updates carry a per-Issue cost tail and the wave closeout a «Цена волны» block. Cost is telemetry, not a gate: no thresholds, no blocking, visibility only.
- Brief integrity (MONO-8): decision briefs mirror board section IDs exactly with section-scoped suffixes (1a, 1b) and cross-section renumbering forbidden; option tokens are self-identifying (valid without their number); owner answers are echoed back as «вопрос → выбранный вариант (дословно)» with a one-line re-confirm on any numbering doubt — in doubt, re-ask; questions are never closed by silence; anything changed after approval is disclosed under «Изменилось после твоего одобрения:».
- Ops lessons (MONO-9): install-source SHA blocker — the installing checkout's HEAD must equal the expected merge SHA taken from the gh merge record (`git rev-parse HEAD` provenance, verify SHA → install → `--check`), and a mismatch is a DEPLOY BLOCKER, not a warning; after any interruption PR state is reconstructed exclusively via `gh` commands against the exact head SHA, never from thread memory; a forced mid-wave resume drill is defined as a planned one-time operational act (not a recurring gate) that records every reconstruction discrepancy in the ledger and feeds the PRD wave-1 success criteria.
- Autoreview routing amendments (MONO-10, `references/autoreview-routing.md`): the reviewer-vs-producer principle — a review model must be at least as capable as the code's producer for the gate to add signal; the `standard` → `gpt-5.6-luna`/`medium` route is marked PROVISIONAL pending live-QA validation of the hermes-dashboard waves, with an explicit re-tier trigger to `gpt-5.6-sol`/`medium` if live QA surfaces defects that Luna-reviewed code shipped; the same-model limitation at `risky` (Sol reviewing Sol, METR reward-hacking context) is documented together with its compensations (live QA gate, no-test-edits rule, cross-vendor review when the worker engine is not Codex).

### Changed

- The `deep` risk class now routes autoreview at reasoning effort `high` instead of `medium` (`gpt-5.6-sol`/`high`), aligning the canonical table with the tiering research and strengthening the gate; no route was weakened.
- `scripts/validate-workflow.mjs` pins all wave-2 contracts (`validateGoalContractBinding`, `validateReviewLoopHygiene`, `validateCostTelemetry`, `validateBriefIntegrity`, `validateOpsLessons`) plus the MONO-10 routing pins (updated deep row, PROVISIONAL marking, re-tier trigger, same-model limitation); each pin set is proven by a break/restore negative-test protocol recorded in `docs/spikes/` (`mono-5-pin-tests.md` through `mono-10-pin-tests.md`).

## [0.17.0] - 2026-07-11

### Changed

- `linear-preflight` now routes mandatory `autoreview` through explicit GPT-5.6 model/effort pairs derived from the existing workflow risk class, using the canonical table in `references/autoreview-routing.md`.
- The final preflight certificate records the risk source, selected model and effort, and any upward reclassification; `ready` fails closed when explicit routing is missing or mismatched.
- Model routing lives in the Linear workflow rather than the independently updated external `autoreview` skill, so upstream helper refreshes cannot silently restore an older model default.

## [0.16.0] - 2026-07-11

Wave-1 hardening release: MONO-1 through MONO-4 close the reliability gaps found while dogfooding orchestrated delivery.

### Added

- Orchestrator heartbeat (MONO-1): external tick via `scripts/watch-workers.mjs` tailing worker session logs and emitting `EVENT:<stall|dead|spawn-fail>` lines; spawn watchdog that catches missing `thread.started` / empty `thread_id` on worker spawn; healing ladder nudge → respawn → session rotation with user alerts only after the ladder is exhausted. Dispatch prompts are passed via file only (`"$(cat <dispatch-prompt-file>)" < /dev/null`), and the worker model and reasoning effort are pinned explicitly in the spawn command (`-c 'model=...'`, `-c 'model_reasoning_effort=...'`) so CLI default drift cannot silently switch models.
- Honest ledger (MONO-2): ledger entries carry the timestamp of the actual moment of writing, backfilled events are marked `recorded-late`, and corrections are new lines, never edits. Status updates disclose orchestrator idle windows in the «Простои и отклонения» brief section; Linear Write Verification requires reading back the mutated entity after every write (a success response alone is not confirmation); `## Context Budget` defines «Контекст: ~N%» reporting with 70%/85% thresholds and rotation that never happens mid-dispatch.
- Mandatory Live QA gate in deploy closeout (MONO-3): before Linear closeout, verify the deployed version matches the certified merged SHA, walk the PRD acceptance criteria of the shipped Issue on the live app, and check the console for errors. Design acceptance is judged autonomously against the prototype approved at the UX checkpoint, never the agent's own taste. Defects fix-forward through an immediate hotfix Issue out of queue that closes only after its own live pass is green. New optional `workflows.qa` / `qaAuth` project config fields, plus a narrow control-plane exception (explicit owner mandate; feature code never qualifies).
- Real-backend contract sampling in Tech Spec (MONO-4): for features integrating with an existing API or backend, the Tech Spec must include a sample of real responses from the deployed instance — enum value domains, object shapes, edge records — not just an endpoint list; a spec-vs-reality mismatch is a spec blocker, not an implementation surprise. New «Реальные ответы бэкенда» subsection in `templates/tech-spec.md`, the matching quality bar in `references/artifact-quality.md` ("endpoint exists" is not contract verification), and the degradation rule: when the deployed instance is unreachable during discovery, a contract-verification spike Issue goes first in the wave.

### Changed

- `scripts/validate-workflow.mjs` pins all wave-1 contracts (`validateHeartbeatContract`, `validateHonestLedgerContract`, `validateLiveQaGateContract`, `validateRealBackendContractSampling`); each pin set is proven by a break/restore negative-test protocol recorded in `docs/spikes/` (`mono-1-watcher-spike.md`, `mono-2-pin-tests.md`, `mono-3-pin-tests.md`, `mono-4-pin-tests.md`).

## [0.15.0] - 2026-07-09

### Added

- `codex-cli` worker transport for `linear-orchestrate`: the orchestrator spawns one headless Codex thread per Issue (`codex exec --json` in a pre-created worktree), advances the same thread across stages with `codex exec resume`, and tracks every worker in a `workers.json` registry (transport, thread id, worktree, branch, stage). Liveness ladder, stage budgets, and report-delivery fallback under a write sandbox are specified in `references/orchestration.md` Worker Transports; transport selection honors the new optional `orchestration` config block (`orchestration.transport`, `orchestration.maxParallelWorkers`).
- Director Discovery (`references/orchestration.md`): discovery under orchestration runs in director mode — the orchestrator answers discovery-skill questions itself as product director and touches the user only at five checkpoints: intake direction questions, the UX checkpoint with a reviewed near-production prototype, package approval, deploy approval per policy, and ad-hoc risk or scope-drift escalations. Includes the prototype bar (never a first draft), multi-idea intake queueing, and the «UX-чекпоинт» brief shape in `templates/orchestrator-brief.md`.
- Second Voice (`references/orchestration.md`): the interrogative side of discovery is delegated to an independent reviewer agent in a fresh context (Opus-class subagent in Claude Code, a fresh high-reasoning `codex exec` thread otherwise, in-session lens review as recorded fallback). Dialogue protocol ask → answer → challenge capped at 3 rounds; disagreements that survive the cap go to the user only when Always-ask class; the Second Voice never talks to the user, never writes Linear, and never dispatches workers.
- Runtime-availability fallbacks: `linear-implement` and `linear-ship` define behavior when a configured engine/workflow is not available in the current runtime, recording the substitution without weakening gates.
- Executor plans `plans/012-codex-worker-transport.md`, `plans/013-director-discovery.md`, `plans/014-second-voice-discovery.md`; validator pins for all new contracts.

### Changed

- `references/questioning.md` Orchestrated Mode covers discovery skills in the orchestrator session; `references/lifecycle.md` Orchestration section names the checkpoint model; README documents director mode and the recommended orchestrator/worker pairing.
- Always-ask design/UX escalations arising during discovery batch into the UX checkpoint instead of interrupting; discovery artifacts (prototypes, mockups, review notes) are defined as orchestrator-owned discovery work, not stage work.

## [0.14.0] - 2026-06-12

### Added

- `linear-orchestrate`: control-plane orchestrator skill — one session per product drives Linear projects and Issues through delegated worker sessions (`linear-implement` → `linear-preflight` → `linear-ship` per Issue), answers worker technical questions autonomously, and escalates only product decisions (scope, design, product risk, deploy approval per `deployApproval`) to the user as prepared decision briefs.
- `references/orchestration.md`: orchestration policy — roles, stage ownership, decision authority, worker transports (Claude Code Desktop chips, Codex threads, background-subagent fallback), mailbox and ledger contract, monitoring protocol, and resume procedure.
- `templates/orchestrator-dispatch.md` (worker spawn prompt with context snapshot and AFK contract), `templates/orchestrator-brief.md` (Russian decision-brief and status-update shapes), `templates/orchestrator-report.md` (mailbox report JSON and ledger entry shapes).
- Orchestrated-mode routing: `references/questioning.md` gains a `linear-orchestrate` question stage and an `## Orchestrated Mode` section; `references/lifecycle.md` gains an `## Orchestration` section with explicit Required/Forbidden lists.
- Validator pins for all new contracts in `scripts/validate-workflow.mjs` (now 13 skills checked), including the strict single-Linear-writer rule: workers never write to Linear and queue every stage-required mutation through `linear_mutations_pending`.
- Design spec `docs/superpowers/specs/2026-06-11-linear-orchestrate-design.md` and executor plan `plans/011-linear-orchestrate.md`.

### Changed

- `README.md` and `AGENTS.md` document the orchestrator role and the control-plane-only design rule; stage ownership of existing skills is unchanged.

## [0.13.0] - 2026-06-11

### Added

- `scripts/install-local.mjs` now defaults to `--all-roots`: it discovers every previously-installed skills root by checking for `.linear-agent-workflow.lock.json` in the known roots (`~/.codex/skills`, `~/.claude/skills`, and any root recorded in a discovered lockfile) and syncs or checks each of them in one run, reporting the per-root installed version. This fixes the failure mode where only the default root was reinstalled and other roots (for example `~/.claude/skills`) were silently left at an older version.
- `--check` now also fails when a lockfile is pinned to a different upstream version than the current checkout, and reports the per-root version on success.
- `LINEAR_WORKFLOW_KNOWN_ROOTS` environment override for the known roots list (used by fixtures and sandboxes).
- Multi-root functional fixtures in `scripts/validate-workflow.mjs`: fresh-install fallback, one-run sync across roots, lockfile-recorded root discovery, stale per-root version detection, and per-root check failure isolation.

### Changed

- Explicit `--skills-root` keeps the previous single-root behavior; combining it with `--all-roots` is rejected.

## [0.12.0] - 2026-06-11

### Added

- Add `scripts/verify.mjs` one-command verification (range-aware whitespace check in CI) and a GitHub Actions workflow that runs it on every PR.
- Add `deployApproval` config policy (`always` default / `risky-only` / `never`): `linear-deploy` now defines when to ask, the Russian ask shape, and a durable approval record bound to the PR number and head SHA; stale approvals are treated as absent. Deploy approval is never a ship gate.
- Add an implementation-start approval prompt shape to `linear-implement` («что это разрешает / чего НЕ разрешает»); handoff package options now name which approval(s) they grant.
- Add Autonomy Defaults to `references/questioning.md`: agents decide non-contested choices themselves and surface them as «Решил сам» in the handoff package; scope boundaries, issue slicing, risk acceptance, and design decisions always go to the user, and visual decisions are presented through `/design-html` variants.
- Add Linear exit comments for every non-ready stop (blocked / needs-human / scope-drift / timed-out), a `Decision needed:` field in the preflight certificate, a Tiny Output Profile for `tiny`-risk work, and a Boundary Delta Rule against «Проверено/Не проверено» fatigue.
- Add learnings read-back: `linear-implement` and `linear-deploy` consult `gstack-learnings-search` (advisory) before work, closing the loop that previously only wrote learnings at deploy.
- Add `plans/` — the advisor audit record: executed improvement plans, verified findings, and rejected-findings rationale.

### Changed

- Linear machine blocks became dual-layer: certificates and the deploy closeout posted to Linear now open with 1-2 Russian human sentences above the byte-stable machine core; the deploy closeout leads with the shipped product outcome. Certificate recovery rule documented (latest marker comment wins).
- Russified the user-facing output templates: check output («Смысл», «Следующий unblock»), review report («Коротко» first, «Нужно твоё решение:», translated risk/gate values), ship output (telemetry moved to the internal summary, translated next steps), deploy say-strings; added risk/gate and tooling glossaries to `references/human-friendly-output.md`.
- Humanized the handoff chat final: artifact intake is one Russian sentence; the structured snake_case record moved to the package-approval Linear comment.
- Humanized Linear documents: PRD template merged three overlapping operator sections (16 → 14 sections), calque headings renamed to natural Russian, R/AE references carry Russian slugs, and Issue `AFK`/`HITL` values carry a Russian gloss.
- `linear-idea` now asks 1-3 direction-shaping questions and records the rest as explicit assumptions; its blocked message keeps the English marker line with a Russian blocked-shape body; the chosen discovery route is persisted as a Project comment.

### Fixed

- `project-config.mjs --write` backfills `deployApproval` into existing JSON configs; invalid values are rejected with fixture coverage in `validate-workflow.mjs`.
- `verify.mjs --help` exits 0; duplicate file reads removed in `validate-workflow.mjs`; check-output template labels are now validator-pinned.

## [0.11.0] - 2026-06-10

### Added

- Add `scripts/install-local.mjs` for installing/updating the workflow as a local `~/.codex/skills/linear-*` skill pack.
- Add `scripts/project-config.mjs` for creating, migrating, checking, and cleaning project-level `.agents/linear-workflow.config.json`.

### Changed

- Pre-v1.0 packaging contract change: project repos must no longer vendor generated `linear-*` skills, wrappers, lockfiles, local checkers, or updater CI.
- Replace generated project install validation with local skill-pack validation plus project JSON config validation.

### Removed

- Remove `scripts/sync-consumer.mjs` and the generated full-copy project install contract.

## [0.10.0] - 2026-05-29

### Changed

- Pre-v1.0 workflow behavior change: make `linear-preflight` use the installed `autoreview` helper as a mandatory clean gate instead of the previous bounded Compound `ce-code-review` loop.
- Record `Autoreview helper` as an explicit consumer prerequisite; generated workflow installs do not vendor the external `autoreview` helper and preflight blocks when it is unavailable.

## [0.9.0] - 2026-05-23

### Added

- Add `linear-deploy` as the post-ship owner for Deploy workflow delegation, verified delivery evidence, post-ship check, Linear closeout, and durable learning capture.
- Add `templates/deploy-output.md` and a durable `linear-ship green certificate` contract for handoff from ship to deploy.
- Add optional consumer config field `Documentation workflow`, defaulting the first consumer to `gstack document-release`.

### Changed

- Pre-v1.0 workflow behavior change: hard-rename `Land workflow` to `Deploy workflow`; no compatibility alias is supported.
- Move repo documentation sync into `linear-ship` before final green review stabilization so doc commits are reviewed before deploy.
- Split `linear-ship` and `linear-deploy`: `linear-ship` now stops at a deploy-ready green certificate, while `linear-deploy` owns merge/deploy, post-ship check, Linear closeout, and learning capture.
- Strengthen `linear-preflight` with a bounded pre-PR `ce-code-review` loop and residual finding reporting.

## [0.8.0] - 2026-05-23

### Added

- Add `linear-implement` as the Delivery Start owner that verifies implementation-start approval, moves Projects to Delivery, runs or reports `linear-check delivery`, selects an implementation engine, and exits to preflight.
- Add `linear-preflight` as the local branch readiness owner for worktree/diff inspection, targeted verification, self-review, commit state, and a preflight certificate consumed by `linear-ship`.
- Add `references/artifact-intake.md` for scoped discovery/review artifact intake with source precedence, freshness/conflict rules, and required confidence-boundary fields.
- Add optional consumer config field `Implementation workflow`, with backward-compatible default selection when absent.

### Changed

- Make the lifecycle explicit: `linear-idea -> discovery/reviews -> linear-handoff -> approved Issue(s) -> linear-implement -> linear-preflight -> linear-ship`.
- Update `linear-handoff` to run artifact intake before package synthesis and route explicit start-now approval to `linear-implement` instead of owning Delivery Start.
- Clarify that `linear-ship` consumes preflight output when present and remains sole owner of formal pre-ship review/check, PR creation/stabilization, review feedback, merge/deploy delegation, and Linear closeout.
- Extend consumer sync and workflow validation to include the Delivery Bridge Trio skills and copied references/templates.

## [0.7.0] - 2026-05-19

### Added

- Add an execution quality reference for PRD coverage, durable Issue writing, AFK/HITL readiness, bug/perf feedback-loop proof, tracer-bullet implementation guidance, and deep/risky architecture review.

### Changed

- Strengthen PRD and Issue contracts with actor/capability/benefit coverage, behavior-validation intent, agent readiness, dependencies, key contracts, and bug/perf current-vs-desired reproduction shape.
- Make consumer install checks fail while `.agents/linear-workflow.config.md` still contains unresolved `<...>` placeholders.

## [0.6.0] - 2026-05-18

### Changed

- Make `linear-idea`, `linear-handoff`, `linear-review`, `linear-check`, and `linear-ship` user-facing responses outcome-first and more human: product-first idea intake, artifact-map handoff summaries, human review/check meanings, explicit next-step options, and review/CI status that explains whether a PR is actually ready to land.
- Add a shared human-friendly output contract with status translation, checked/not-checked confidence boundaries, consequence-aware decision prompts, fresh-agent handoff guidance, and blocked/timed-out response shape.

## [0.5.0] - 2026-05-18

### Added

- Add `linear-review` as a report-only quality and risk review gate for Project, PRD, Tech Spec, Issue, and pre-ship packages.
- Add shared questioning, artifact-quality, readiness-gate, and review-rubric references plus a review output template.
- Add workflow validation through `scripts/validate-workflow.mjs`.
- Add generated consumer-local `.agents/linear-workflow-check.mjs` plus copied asset and wrapper hashes in the install lockfile.

### Changed

- Strengthen PRD, Tech Spec, and Issue templates with review-gate fields, traceable IDs, richer acceptance, implementation units, failure modes, validation, and rollback expectations while preserving product-brief Project bodies.
- Update `linear-handoff`, `linear-check`, and `linear-ship` around the risk-based review gate while keeping `linear-check` as readiness-only.
- Make consumer install checks compare copied `references/` and `templates/` against upstream instead of checking only sentinel files.
- Make workflow validation exercise consumer-sync behavior with fixtures for edited, missing, extra, and redirect-stub generated files.
- Keep Linear-facing template headings in Russian while preserving repo skill instructions in English.

## [0.4.0] - 2026-05-17

### Changed

- Pre-v1.0 workflow behavior change: make `linear-handoff` the primary post-discovery route and reposition atomic PRD/Spec/Issue skills as internal/advanced helpers.
- Keep Projects in Discovery through PRD and Tech Spec creation; Delivery now requires approved execution Issue(s).
- Define package approval, implementation-start approval, and delivery checks so handoff cannot silently become implementation.
- Replace Project and Tech Spec templates that leaked workflow mechanics into Linear-facing artifacts.
- Strengthen PRD/Tech Spec/Issue skill contracts with WHAT/HOW/execution separation, PRD requirement IDs, acceptance examples, and content-shape checks.
- Reserve future install/update workflow changes for explicit versioned releases.

### Added

- Add a lightweight regression smoke script and a Profile Workbench example for the first consumer dogfood failure mode.

### Fixed

- Artifact smoke failures now use portable ESM path resolution and de-duplicated unreadable-file diagnostics.

## [0.3.0] - 2026-05-17

### Added

- Extend `linear-ship` into a full Ship-phase orchestrator around configured PR creation, review feedback, merge/deploy, and Linear closeout workflows.
- Add optional consumer config fields for review feedback and merge/deploy workflows.
- Add ship feedback-loop reference and ship output template.

## [0.2.0] - 2026-05-17

### Added

- `linear-handoff` as the post-discovery bridge from review outputs into Project, PRD, Tech Spec, and Issue(s).
- Full-copy consumer sync through `scripts/sync-consumer.mjs`.
- Consumer install checks that reject stale generated skills, missing copied references/templates, unmanaged Linear skills, and redirect-stub patterns.
- Consumer sync now removes orphaned generated `linear-*` skill and wrapper directories before writing the current upstream set.
- Consumer template-copy checks now require both `project.md` and `check-output.md` sentinels.
- `upstreamVersion` and full upstream commit metadata in `.agents/linear-workflow.lock.json`.

### Changed

- Consumer installs now generate executable `.agents/skills/linear-*` copies instead of thin workflow-source redirects.
- `.claude/skills/linear-*` is discovery-only and points to the generated `.agents` skill body.
- `linear-idea` and `linear-check` now route discovery plans through `linear-handoff` before implementation.

## [0.1.0] - 2026-05-17

### Added

- Two generated wrapper modes:
  - `self` mode for dogfooding this repository from its current checkout.
  - `consumer` mode for pinned, reviewable installs such as the first consumer.
- Consumer lockfile contract at `.agents/linear-workflow.lock.json`.
- Install, update, check, and smoke-test scripts for wrapper generation and drift checks.
- Versioning reference for SemVer, lockfiles, wrapper hashes, and breaking-change policy.
