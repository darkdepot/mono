# Mono Agent Workflow

The complete rule reference for the Mono plugin: stage rules, gates, roles,
installation details, project config, owner rules and validation. For what Mono
is and how to start, read the [README](README.md). Per-release upgrade notes are
in [UPGRADING](UPGRADING.md). Private vulnerability reports: [SECURITY.md](SECURITY.md).

Mono is a plugin for owners and coding agents who deliver software through Linear and GitHub. Use it to turn a raw idea into approved work, run one delivery worker from code to a green pull request, and deploy with evidence. The owner decides the product; agents carry the work and show what they actually verified.

Canonical repository: [darkdepot/mono](https://github.com/darkdepot/mono).

This handbook is the complete rule reference and owner-rule index. Follow its links for executable instructions, artifact contracts, templates, and runtime commands. Keep it current in the same PR whenever described behavior changes, as required by [Change Discipline](AGENTS.md#change-discipline).

Code review before the PR is a read-only round inside the orchestrator's
collection: a reviewer (and an independent checker on its configured model for
P0/P1 of a `risky` task, urgent PR remarks from any bot in a managed Greptile
on-demand attempt or escalated by `remark-check`, and serious PR remarks named
in a task change, on either path) read the pinned diff of the committed head
and one receipt is written. By
default the collection does not verify: the worker runs the full product
verification on the head and sends `workerVerification {head, exitCode}`, and the
receipt passes only with exit 0 on its head. A product whose full verification
needs the host (Mono's own reads the process table, which the Codex sandbox
forbids) sets `orchestration.delivery.hostVerification: true`; see
[host verification](#host-verification). The change sets the path: Handoff marks installer,
delivery, deploy and release, product prod scripts, user data and migrations,
security, public API and review-gate changes `risky`. Hard limit, no exceptions:
2 strict rounds across attempts, then 1 recheck-only pass (`recheck-only`,
cannot open new blockers), then merge; anything remaining or new goes into one
Triage issue per PR. Everything else, `deep` included, takes the fast path with
one round, after which the worker fixes and the final head passes on its full
verification (urgent managed on-demand bot remarks get a checked round within
the same hard cap). First `clean`/`clean-with-successors` is final for its head
on the current base and contract: within the hard cap, only an unsettled urgent
remark, a red CI check, or an owner remark opens another round; at the cap clean
is final with no exceptions. Run a behavior change's main scenario before the
first round. For pack skills and stages run by the orchestrator in the test
Linear workspace, `dispatch.mjs --live-run` lets review start with the host run
pending. [Ship waits for the result on its head](skills/orchestrate/references/delivery.md#живой-прогон).
A task change («Изменение задачи») keeps the strict path's count and gives the
fast path one more round within the hard cap, even on an unchanged head. Round 1
reads the whole change and blocks only on reachable breakage in normal operation
(user-visible failure, data loss/corruption, or security hole); "could be
stricter", missing edge-case tests, incomplete coverage, and requests for new
restrictions/checks never block and go to «В отдельную задачу» (`separateIssues`,
after the «точно ли нужно» self-check) or «Можно проще» (`simplifications`).
Round 2 (`fixes-and-open-findings`) checks only prior blockers and fix breakage
(plus task-change files and >50% rewritten files); round 3 (`recheck-only`)
checks only whether round 2's blockers are fixed and demotes any new finding to
a non-blocking Triage item. The checker rechecks P0/P1 findings of a `risky`
task and urgent managed on-demand bot remarks on either path; open green CI
findings drop. The collector uses subscription logins for the pinned review roles. A family match is marked
«одна семья». A logged-out CLI whose role has to run gives `not-reviewed`. The Claude login refreshes itself: before each Claude role on the host, and every five minutes from the watcher while a worker is registered; a role that fails on an expired login names it («вход Claude истёк или не найден»), gets one refresh and one relaunch. Spawn and resume first check each pinned role's CLI login in the profile it runs with, a second Claude profile included, and refuse with `login-expired` and the profile to log in without spending the attempt; the watcher re-checks hourly. A `not-reviewed` receipt names its cause: `environment` when every failed role attempt timed out, met a sleeping host, the network, a login still failing after its refresh, an overloaded model or a rate limit (the second attempt waits a minute), otherwise `review`, with the host load and a sleep flag; two in a row on one head park `blocked`, and a pair is retried by resuming the worker with `reviewRetry` after the host or the cause is fixed, never with a task change; a `review` pair names the work's cause on its blocked line (a malformed or incomplete answer, incomplete coverage, a refused model fallback, unreadable or binary files, a CLI that could not start) and mentions the CLI login only when a login failed. See [review rounds](skills/orchestrate/references/delivery.md#круги-ревью-и-доработка).
A large change (over about 200 KB of diff, or over the engine's input limit: Codex 1,000,000 bytes, Claude 800,000) is reviewed in small file groups of about 200 KB of diff, files of one directory together, a large file by its hunks (one indivisible hunk over 200 KB gets a group of its own up to the engine limit), with the same contract and open findings in every group plus a bounded map of the whole change (every changed file with its added and removed lines and the headers of its changed places; hunk headers are dropped first when the map is too large); the groups of one pass run two at a time, each call with its own single retry (the PR remark check also goes in groups, where one group's needs-fix decides). Live review role calls are not aborted by a fixed 600 s wall-clock limit; the runner notifies after 1800 s without progress and stops cleanly on host interruption. Answers of finished groups are kept in the host's evidence root (`review-groups/<head>.json`, outside every worker grant, bound to head, base, contract and launch pins and judged by the host-run evidence snapshot for the current head: any change, a symlink or a missing file discards the saved answers instead of restoring them, it is touched evidence for the attempt whose run it was). Reuse is off under host verification: when this attempt or any attempt of the orchestrator root has `hostVerification` pinned (checked under launch.lock at opening and again right before every read and write), nothing is saved or read and every collection reviews every group, because host verification runs worker code with host rights that could plant saved answers; isolating it is MONO-489. Otherwise, when a group fails twice the round is `not-reviewed` and spends nothing, and the next collection on the same head and contract runs only the missing groups; any change of head, contract, open findings or group plan reuses nothing. The round is spent only when every group of every pass is covered: each pass must cover every changed file from its own answers (an answer that leaves out files it was sent gets its pass one focused pass on them, then the round is `not-reviewed`), so an empty answer never rides on an earlier pass; from round 2 on (same contract) the checker reads the fixes since the last round and the change and files only around the open findings; the checker's evidence is otherwise cut to the findings' regions to fit; over 16 findings go to the checker in batches of at most 16 (whole files, one directory together, halved when over the input limit, two at a time, each with its own retry), a merge holds only inside one batch (a duplicate across a batch boundary counts twice) and one failed batch leaves the round `not-reviewed`; what cannot fit fails with its reason, as does a role failure, which keeps the engine's trimmed stderr.
Every collection requires a pinned request and correlated admission; unpinned
legacy requests cannot start collections. Receipts of the previous format are not accepted.

The collector starts with the attempt, without an orchestrator turn, and takes
each round request the worker writes (`reports/KEY-round-aN.json`) into a
host-owned ledger with one result per round (`done`, `refused`, `failed`) bound to
that request; the worker waits with `delivery-state.mjs wait-round`. There are no
collection or confirmation windows (`confirmationTimeoutSec`, `collectionTimeoutSec`
are ignored): live reviewer roles notify after 1800 s without progress rather than aborting at 600 s, and a gate stuck outside
them is stopped after a fixed two-hour safety ceiling. With groups of about 200 KB two at a time a change of
about 1 MB (six groups a pass) takes three waves a pass, well inside it; if a gate is stopped at the ceiling
anyway, the finished groups are already saved and the collection retry runs only the missing ones. A crash before a receipt
may retry `collectionRetries` times (default 1) with the same admission; failure
receipts reconcile without another review. Receipts are unsigned: `evidenceRoot`
outside every worker grant is the trust anchor. A hostile operator is out of scope:
one user on one host.
See [collection recovery](skills/orchestrate/references/delivery.md#барьеры-записей-и-коллектор).

## Один владелец этапа и короткий пакет

Для ясной идеи одна сессия оркестратора может сама написать короткое решение и задачи реализации с целью, зависимостями, ожидаемым результатом и критериями в Linear, без отдельных агентов на каждый этап и жёсткого маршрута Idea → Research → Discovery → Tech → Handoff. Дополнительный навык (`mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`) открывается только при реальном пробеле в фактах, продуктовом выборе, макете или сложной архитектуре.

Когда запускается отдельный этап, он сам пишет и читает обратно свои записи Linear. В implement, preflight и ship исполнитель сам пишет и читает обратно отчёты, комментарии и статусы своей задачи через Linear MCP. Записи оркестратора в задаче доставки описаны в [Барьеры записей и коллектор](skills/orchestrate/references/delivery.md#барьеры-записей-и-коллектор).

Делегирование: в последней записи идеи вне заборов строка «Ведёт оркестратор: владелец принёс идею оркестратору <дата>.» или слова владельца «веди сам» в комментарии проекта со строкой «Решение владельца: …». Без обоих проект ведёт владелец (`by=owner`). В делегированном проекте оркестратор сам утверждает и даёт старт с причиной (`by=orchestrator`). Узкий режим «веди до Handoff» (PC-019) оставляет старт работ владельцу (`by=owner`). Явный стоп владельца, первые эталоны дизайна и новые правила вкуса всегда остаются за владельцем; его слово открывает любое решение заново.
Слова наперёд (`references/owner-dialog.md`, PC-016): владелец, утверждая PRD при
`design=not-needed`, макет или страницу техлида, прямо говорит готовить дальше,
проверять и передавать в работу. Этап пишет в заборе своего утверждения строку
`mono-forward: granted` с объёмом `tech`, `package` или `start`, версией PRD и Design;
слова передаёт единственная строка «Решение владельца: …» с объёмом. В том же разговоре
владельца (с сессией Design и её родителем) Tech Evaluation и Handoff дальше не
переспрашивают: показывают итог для сведения и пишут прежние записи `by=owner`
со строкой решения согласия байт в байт и рядом «Согласие наперёд: <id>» (старое
согласие с цитатой: цитата или своя строка решения). Утверждение макета согласие не покрывает.
Новое слово владельца по существу, правка PRD или макета, пункт списка владельца
в Handoff, непустое «Тебе решить», отзыв или новый разговор заканчивают согласие:
этап сначала пишет `mono-forward: revoked`, потом задаёт обычный вопрос. Старт по
согласию допускают `mono:check delivery` и оркестратор перед диспатчем тем же
чтением Linear; исполнитель принимает закреплённый `approval.md`. Стенд проверяет
записи шага `inherited` по согласию из более ранних этапов той же цепочки
(`forwardEvidence`) и сценарии `handoff/forward-chain`, `tech-evaluation/forward-stop`.

Известные ограничения слов наперёд: защита от подделки не цель, согласие на
том же уровне доверия, что и сегодняшние цитаты слов владельца; дописанный агентом
`scope=start` ловят ревью и разбор сессий, а не проверки. Прод и сегодня не
отличает механически старт по показанному итогу от старта по непоказанному:
допуск читает прозу, показанный текст связывает только стенд. Не замеченный
этапом конец согласия без записанного отзыва и правка комментариев задним
числом в Linear не видны.

PRD без `next=`: Handoff проверяет действующую техоценку текущего PRD и при
годной записи идёт дальше без повторного предложения. Только без годной записи
для среднего или большого проекта спрашивает о старте Tech Evaluation текстом; без согласия не продолжает и пакет не пишет. Старый размер читается через соответствие Discovery.

Оркестратор собирает определения этапа и разведчиков в `~/.claude/agents/`
под текущий хост: только точные имена файловых, терминальных, вспомогательных,
Linear, дизайн-Paper/Wonder/Figma и поисковых инструментов. Никаких звёздочек по серверу.
[Шаблон](templates/stage-agent.md) вне `agents/`, рядом
[хук](templates/stage-helper-hook.mjs) PreToolUse `Agent|Task`, допускающий только
имена разведчиков этапа. Сборка через `agent-launch.mjs render` берёт модель и усилие из настроек роли.
Перед каждым запуском `agent-launch.mjs check` повторно сверяет модель, вход и
определение. Устаревшее определение пересобирают и загружают в новой сессии.
Путь и права хука сверяются при старте и перед запуском.
У нативного Agent модель и усилие подтверждает его транскрипт. Стартовая проба
через `claude -p` явно передаёт усилие, сверяет модель по `init` и читает
усилие из записи той же сессии.
Это ограничение вызовов, не изоляция. Делегированные этапы в Codex не запускаются.
В Workbench не копируйте разговор и не давайте ссылку на локальный файл. В других средах разговор дописывается
сразу в `.claude/session-views/<этап>-<ключ проекта>-<круг>.md` продукта,
при необходимости исключённую через `.git/info/exclude`, со ссылкой в итоге.

Для каждого подключённого продукта в Workbench [установка ролей](skills/orchestrate/references/stages.md#роли-в-workbench)
готовит отдельные определения для каждого профиля Claude на компьютере. У каждого этапа свои
разведчики, у Discovery ещё и строитель для чтения PRD. Варианты Design
разделены по инструменту. В режиме `probe` рабочие записи и команды недоступны.
[Проверка сессии](references/workbench.md) сверяет рабочую папку, загруженную
роль, модель, усилие и цель записи. При несовпадении она останавливает
затронутый запуск и подсказывает, что проверить. После установки откройте
новый чат. Desktop и терминал используют прежний способ запуска.

В Workbench этап и его разведчик Linear ждут ответа ToolSearch до первого чтения.
До создания проекта в Idea они загружают `RetrieveEntities`/`ListTeams`, для существующего проекта — `RetrieveEntities`. Реестр инструментов Linear MCP (`PascalCase`) и нормализаторы ответов живут в `scripts/linear-tools.mjs`.
Если этап нарушил порядок, результат отклоняется. На старте нового чата
`workbench.mjs product` ждёт первичной загрузки инструментов встроенного Linear
в журнале (до 8 с), не принимая список ролей или Desktop Linear за готовность,
и сразу останавливает с «пропали инструменты Workbench» при отзыве уже
загруженных инструментов или потере после сжатия. После сжатия чата тестировщик
может опубликовать отчёт, когда восстановлены все обязательные инструменты.
Роли с помощниками также ждут совпадающего списка ролей.

Одну команду Linear можно подключить к нескольким репозиториям. В этом случае
укажите в [реестре](references/install.md#register-products-outside-chats)
`targets` каждого продукта с UUID проектов, самостоятельных задач и инициатив.
У каждого продукта свои папки, поручения и состояние QA. Сверяйте продукт,
задачу и сборку в ожиданиях QA до публикации и запуска тестировщика. Установка и приёмка выпуска
сверяют содержимое файлов всех профилей. Перед действием проверяются состав
установок и данные файлов. Если изменился файл, его идентификатор или
время изменения метаданных, проверка заново вычисляет хеш.

Второе мнение и независимая встречная проверка (`references/second-voice.md`) добровольны: запускаются только по явному запросу владельца/оркестратора или для спорного решения, никогда как обязательный шлюз перед утверждением, записью пакета (включая одну задачу любого риска) или стартом работ. Обязательные отдельные `mono:review` и `mono:check` перед записью или стартом убраны; при вызове по запросу они работают в режиме отчёта/диагностики без обязательного повторного круга ради записи. Если второе мнение запускалось, вердикт, модель, версия и при совпадении семьи «противовес той же семьи» пишутся вне заборов той же записи. Владелец получает итог делегированного этапа или короткого пакета с «Утвердил сам, потому что…» и решениями за него первыми. Новые правила вкуса, первые эталоны и явный стоп остаются за владельцем. Подробности: [общий разговор](references/owner-dialog.md), [политика](skills/orchestrate/references/stages.md).

## Итог и разговор

Этапы Idea, Research, Discovery, Design, Tech Evaluation и Handoff заканчивают
всю служебную работу, затем последним сообщением хода показывают итог, свою
позицию с причиной и один вопрос под ситуацию. После него вызовов нет. Выборы
внутри этапа тоже вопросом текстом, по одному. Окон и готовых подписей ответов
нет. Рамка «следующий шаг» Claude Code Desktop получает только итог, без вопроса
и кнопок ответа. Правила одинаковы в Claude Code и Codex.

Любое ясное согласие с показанным утверждает. Мелкая названная поправка вносится
без повторного показа и называется одной строкой; согласованная версия содержит
только её. Изменение смысла, картинки Design или пакета Handoff требует нового
показа. Вопрос и продолжение мысли — разговор; неясный ответ этап уточняет.
В Linear и на GitHub ответ владельца идёт деловым пересказом без цитаты, мата,
оценок и капса: решение, его границы и условия (`references/owner-dialog.md`
«Ответ владельца в Linear»). В записях согласия, старта, делегирования, согласия
наперёд и одобрения задачи без проекта это одна строка вне заборов «Решение
владельца: …», в остальных текстах обычная фраза; при поправке ещё «Поправка: …».
Прежние записи с «Владелец: ответил «…»» действительны для всех проверок.
Записи Idea, PRD, Design, Tech Evaluation, пакета, старта, согласия наперёд и
инициативы идут в две зоны: первая строка для человека (что утверждено, нужно ли
что-то от владельца), на виду строки решения, снимок идеи, страница техлида или
пакет, последним свёрнутый блок `>>> **Для агента**` … `>>>` с машинными строками в
заборе `text`. Текст машинных строк прежний; разборщики ищут их по всему
комментарию, старые записи с машинной строкой первой действительны.
Комментарий исполнителя о завершении (`delivery-state.mjs comment`), сертификаты
Preflight и Ship и комментарий закрытия выкладки тоже идут в две зоны: первая
строка говорит, что случилось и нужно ли что-то от владельца, ниже разделы для
людей, последним свёрнутый блок с `phase_result=`, `head=`, `worktree=`, командами
и английским ядром сертификата в заборе `text` (`human-friendly-output.md`,
«Machine Blocks In Linear Comments»). Проверка сертификата Ship ищет, как прежде,
одну подстроку маркера и строки «Поле: значение» и принимает старый блок без
свёртки; Deploy сравнивает копию из свёрнутого комментария с подтверждённым Ship
по ядру блока. Над свёрнутым блоком Ship в Linear стоит только первая строка
итога. Сертификат QA не меняется.
Перед публикацией писатель сам перечитывает текст и пересказывает по-деловому
цитаты владельца, мат, оценки, капс и эмоции; работа не ждёт (`owner-dialog.md`,
самопроверка писателя). Исполнителю это одно предложение в `human-friendly-output.md`.
Подсказку о тексте даёт `scripts/prose-check.mjs` (`writing.md`, «Перед публикацией»).
Человеческую часть до сборки итогового тела проверяют Idea, Research, Discovery,
Tech Evaluation, Design, Handoff, mono:issue, выкладка, апдейты проекта, Ship
(`--file` до `ship-pr.mjs body`) и исполнитель (summary до `delivery-state.mjs comment`).
Скрипт подсказывает о превью уведомления, предложениях длиннее 30 слов, кодах,
хэшах и путях в части для людей, пустых разделах, резкой речи и канцелярите и
всегда завершается с кодом 0. Замечание о резкой речи называет строку и вид, но
не фразу; ни одна проверка готовности и `ship-pr.mjs` его не читают. Писатель
правит один раз только свой новый текст со сверкой фактов и публикует; оставшееся
замечание идёт строкой в блок «Для агента», а у апдейта проекта и у записи, которую
собирает скрипт или сверяют байт в байт, в отчёт сессии. Список мата хранится в
скрипте со сдвигом на одну кодовую точку, тесты собирают слова так же.
Стенд этапов требует строку решения у ответа с полем `decision` (якоря сценария),
старую цитату у ответа без него; под согласием наперёд запись повторяет строку
решения согласия байт в байт рядом со ссылкой. Idea хранит показанное в `shown.md`, согласованное в `approved.md`;
PRD и Tech Spec записываются по версии исправленного документа.

Ответ относится к заданному вопросу: согласие со стартом начинает следующий
этап только если о старте спросили или владелец сам прямо попросил. «Да, но позже»
утверждает без старта; «да» на уточнение ничего не утверждает. Research документ
не утверждает, только получает старт Discovery. Design утверждает макет в своей
сессии, следующий этап предлагает родитель. Handoff записывает старт показанного
пакета. Передача оркестратору требует прямых слов владельца.

После согласия молча свежее чтение, запись, обратное чтение, команды проверки,
закрытие задачи и проверка этапа; затем одна строка о результате. Посторонняя
смена версии требует нового показа. Машинные форматы и `idea-gate.mjs` прежние,
старые записи с «нажал» действительны. Потерянные файлы восстанавливаются из
показа и ответа в разговоре; нет их — новый показ. Подробности в
[правиле разговора](references/owner-dialog.md).

## Idea с контекстом инициативы

Idea называет найденную связь с инициативой и читает её описание и «Решение»:
цель, ставка и место в карте помогают уточнить замысел. Рамка описания остаётся
словами владельца, утверждение Idea отдельное и словами, как прежде.
Похожий пункт ещё не связь: владелец подтверждает принадлежность до записи.
В шаге записи новый проект создаётся с `addInitiatives`, существующий без связи
получает её тем же полем, затем читается обратно по UUID. Другие связи остаются.
Новый проект, признанный пунктом карты, получает её приоритет при создании;
номер пункта и ссылка на инициативу сохраняются в «Отброшено» брифа для поиска
при повторном входе Initiative. Строка — справочный контекст карты, не выдуманное
прежнее тело; Idea не пишет «Решение». Уже привязанный не требует повторного
подтверждения. Нет инициативы — прежний путь.

Проект карты с двумя строками без брифа проходит обычный Idea без трёх разделов:
прежнее тело записывается целиком в «Отброшено» брифа Linear (резкие места
пересказом в квадратных скобках) и читается обратно перед заменой. Подтверждённая привязка выполняется и при возврате без записи Idea,
когда прежнее тело остаётся. Контекст условный:
[справка Idea](skills/idea/references/initiative.md); обязательное чтение до
20 480 байт. Idea не перенаправляет разговор в Initiative автоматически;
маршрут нескольких проектов указан в описании скилла. Срабатывание проверяется
в `evals/idea/`. До PR после готовности Preflight исполнитель ждёт живой прогон
T3: независимый тестировщик в роли владельца утверждает описание словами на новых
тестовых сущностях в Mono Test. Сущности T2 уже отменены. Оркестратор публикует
«Живой прогон: …» в задаче, передаёт его исполнителю и отменяет новые тестовые
сущности; владелец лично проверяет после выпуска и обновления пака.

## Инициатива перед проектами

[mono:initiative](skills/initiative/SKILL.md) ведёт владелец в своей сессии;
оркестратор этап не запускает и не утверждает. Основа —
[ресерч 20.11.2026](https://linear.app/darkdepot/document/reserch-iniciativy-dlya-etapa-monoinitiative-20112026-cf41dabb60eb):
Linear Method, Shape Up, Rumelt, Seiden, OKR, Amazon PR/FAQ, нарезка срезами
(Wake, Adzic, Patton, Kniberg) и опыт практиков.

Сначала честная классификация: дело на часы — задача и `mono:issue`; один
результат с концом на одну-шесть недель — проект и `mono:idea`; результат,
которого не даёт ни один проект, и видны два и больше связанных полезных
проекта — инициатива. Спорное решается в пользу меньшего.

Инициативу этап разгоняет, а не пересказывает: первым ответом приносит черновик
сильнее слов владельца, спрашивает только то, что её меняет, сам добирает
нужные факты. Описание из шести частей: «Проблема», «Результат», «Как поймём»,
«Ставка», «Не делаем», «Почему сейчас»; рядом документ «Решение: <инициатива>»
с рассмотренными путями, рисками и позже картой. Ограничение или защита только
с названным вредом. Без консилиумов, второй модели и многоступенчатых сверок.

Согласие словами на показанную версию записывается прежним комментарием
`mono-initiative: approved` с хешами описания и «Решения» из обратного чтения;
`node scripts/idea-gate.mjs initiative --mode fresh --dump <папка> --config <конфиг>`
должна дать pass. Первое утверждение переводит Proposed в Planned. Затем карта:
каждый проект называет пользу, а не слой; после любого польза остаётся; первый
проходит весь путь и проверяет главное допущение; обычно два-пять проектов,
зависимости только на более ранние номера. Согласие на карту записывается тем
же комментарием на новую версию «Решения», после pass проекты заводятся в Idea
с привязкой, приоритетом и строкой пункта, в «Решение» пишется «Заведён».
Повтор ищет по `id` и номеру пункта, в том числе в «Отброшено» брифа, дублей
не создаёт; признанный существующий проект получает только привязку, приоритет
и зависимость комментарием. Мелкая поправка после показа по общему правилу
[owner-dialog](references/owner-dialog.md).

PC-001/005/013 по-прежнему допускают проекты карты без брифа до собственной
Idea. Инициативой проекты не запускаются и не делегируются. Повторный вход
продолжает с первого несделанного шага и показывает состояния проектов по
статусу и записи Idea. Обязательное чтение только SKILL, справка Linear
условная; `node scripts/read-budget.mjs --skill initiative --mandatory`.
[Сценарии](evals/initiative/README.md): срабатывание и поведение.

## Tech Evaluation между Discovery и Handoff

Выпущенный в 0.36.0 этап [mono:tech-evaluation](skills/tech-evaluation/SKILL.md) выбирает одно
техническое решение по утверждённым идее, исследованию и PRD. Сначала что можно
не строить и что уже есть, затем минимум, который не придётся переделывать.
Помощник и второе мнение добровольны: запускаются по запросу или для спорного/необратимого технического решения (при совпадении семьи с автором — пометка «противовес той же семьи»). Владелец получает одну страницу до 130 слов, позицию и вопрос об утверждении, без технических вопросов.

После Discovery маршрут задаёт одна запись PRD: сначала решение о дизайне,
затем размер. С экраном — Design, потом Tech Evaluation для среднего/большого
проекта или Handoff для небольшого. Без экрана — сразу по размеру. Повторное
утверждение пересчитывает маршрут, прежняя запись без `design=` сохраняет свой
путь до него. Проверка `mono:check tech` и команда
`idea-gate.mjs tech --mode fresh --dump` проверяют запись техлида, версию PRD,
точную страницу, тело Tech Spec и связь с последней записью дизайна.

Размер определяется признаками в [правилах Discovery](skills/discovery/references/prd.md)
и не зависит от числа задач; при сомнении больший. Research называет предварительный
размер и признак в совете. Discovery утверждает их с PRD и показывает этапы впереди;
в «Кратко» одна строка: «Размер: средний; признак: меняет правило этапа».
Старые слова читаются через соответствие там же, старые записи не переписываются;
маршрут задаёт `next=`. Риск задачи tiny/standard/deep/risky — отдельная шкала.
Design, Tech Evaluation и Handoff называют рост в итоге и до нарезки возвращают
в Discovery на повторное утверждение PRD; нужный техлид идёт до нарезки. У небольшого
на Handoff ростом считается также риск задачи deep/risky (несколько независимых
задач сами по себе размер проекта не меняют).
Понижение только при повторном утверждении PRD; после старта удерживают объём
или ремонтируют пакет.

Новый короткий Tech Spec пишет только Tech Evaluation после утверждения
страницы; Handoff переносит решения в запись пакета и задачи. Разделов без
содержимого нет, отказы, выпуск и откат только по делу. Меняется строка страницы:
возврат к техлиду, после старта через ремонт класса 3 с новым стартом владельца.
Ведёт владелец: ясное согласие с показанным. Ведёт оркестратор: утверждает сам с причиной,
включая необратимое, отложенный пункт PRD и строку против прежнего решения
владельца. Оркестратор запускает Handoff после возвращения этапа; при старте работы его итог
показывает «Техлид решил за тебя:» с этими решениями и причинами. Итог этапа сразу получает владелец. Отложенный пункт переносит
Discovery без второй остановки.
После правки PRD из Handoff этап сам решает, меняется ли страница: прежняя
страница даёт новую запись без показа; меняется строка, новая страница. Во время
первого утверждения другая версия PRD всегда требует нового показа. Второе
исключение: правка ровно отложенного пункта через Discovery.
Формат и порядок записи: [запись техлида](skills/tech-evaluation/references/spec.md).
Проверка записи техлида принимает страницу до и после строки `mono-tech`, но ровно
одну и с прежним `page-sha256`: подменённая страница при прежнем отпечатке отклоняется.
Явная правка контрактов Tech Spec и проекта по решению владельца 21.10.2026;
их SHA-256 обновлены, доставка снимка задач не меняется.

## Design между Discovery и техническим решением

Выпущенный в 0.36.0 [mono:design](skills/design/SKILL.md) включён вместе
со всеми записями цепи и контрактом проекта. Discovery пишет `design=needed next=design` или
`design=not-needed` с маршрутом по размеру одной записью, причину ниже.
При каждом повторном утверждении сначала заново решается дизайн, затем размер;
смена маршрута снимает нижние записи. Прежний путь определяется отсутствием
`design=`, без даты: до следующего утверждения PRD он остаётся прежним.
Только повторная `not-needed` после записи без `next=` сохраняет его отсутствие;
первая запись обязана иметь маршрут. [Цепь записей](references/lifecycle.md#record-chain)
проверяется командой `route` до любых послаблений, затем каждую нужную запись
проверяет `design`/`tech`. Неверные поля и сочетания — `bad-record`, не отсутствие.

Дизайнер использует подтверждённые эталоны, правила владельца и продукта
и страницы рабочего файла затронутой части. В Paper, Wonder и Figma выбор
идёт по журналу и слову владельца для задачи, затем по инструменту части
и `design.tool` для новой части. Когда инструмент ещё не выбран, Design
задаёт один вопрос с советом и сохраняет выбор общим помощником настроек.
В делегированном проекте отвечает оркестратор с причиной. При недоступном
инструменте Design называет причину и предлагает другой.
Фича проходит
референсы, 2–3 направления разной раскладки, сценарии и состояния; правка на месте — одно решение и показ.
Проверка по картинке до показа. Замечания — полными ветками Paper или
сообщениями в сессии Wonder и Figma; общее правило, правило продукта или разовая правка.
Память вкуса пишет дизайнер только с согласия владельца; новое правило звучит
по-деловому, без цитаты резких слов; формулировки прежних правил не переписываются,
вес по согласию растёт как раньше. Общий порядок отделён
от условно читаемых справок [Paper](skills/design/references/paper.md),
[Wonder](skills/design/references/wonder.md) и [Figma](skills/design/references/figma.md). PRD меняет Discovery одним касанием с утверждением макета.

Владелец после Discovery соглашается с показанным PRD и стартом Design: свежая сессия дизайнера получает
задание с PRD, исследованием, памятью и размером. В делегированном проекте эти этапы идут агентами оркестратора;
он выбирает направление по эталонам и вкусу, этап пишет `by=orchestrator`
с причиной и вердиктом противовеса.
Нет памяти продукта — один вопрос «на кого равняться» с предложенными эталонами;
только этот проект ждёт, остальные идут. Итог Handoff показывает решение
дизайнера рядом с решением техлида. Idea остаётся у владельца; старт работы следует правилу делегирования выше.

В сессии дизайна макет показан картинкой в чате, затем итог, позиция и вопрос о макете последним сообщением хода. После записи, обратного чтения и проверки дизайнер
закрывает задачу и пишет строку закрытия. В проекте владельца Claude Code он
пишет `.claude/session-views/design-<ключ проекта>-round-<n>.done` с «Дизайн
закончил», итогом и ссылкой; путь исключён из Git через `.git/info/exclude`,
если ещё не игнорируется. Родитель ставит фоновое ожидание именно этой отметки
при открытии дизайна и молчит. После пробуждения читает отметку, проверяет
`mono-design` командой и показывает итог, позицию и вопрос о старте следующего этапа.
Обсуждение идёт у родителя, правка макета новым кругом дизайна. Папка PNG не
сигнал; межсессионные сообщения не используются. В Codex владелец возвращается
сам, родитель проверяет запись на первом сообщении. В делегированном проекте
конец хода агента возвращает результат оркестратору, отметки нет. Дизайн не
запускает Tech Evaluation или Handoff и не спрашивает о старте следующего этапа.

У каждой части рабочий файл и песочница в `design.parts`. Design читает их
из эффективных настроек с учётом файла выборов. При первом запуске он создаёт
только недостающие файлы и проверяет запись обеих ссылок. В рабочем файле
страницы разделов, `Components` и последняя `Archive`. Песочница называется
«<Продукт> <Часть> Sandbox». При лимите страниц Design создаёт песочницу
с очередным номером и заменяет только её адрес. При первом входе со старой
памятью агент переносит подтверждённые ссылки и убирает старые строки после
обратного чтения настроек. В памяти остаются эталоны, вкус и журнал утверждений
и сверок. [Перенос ссылок](skills/design/references/memory.md#однократный-перенос-старых-ссылок)

Design рисует в песочнице на одной странице задачи. Согласованная версия идёт
в датированную секцию «Утверждено», остальные круги в секцию «Архив». В
«Утверждено» и на страницах разделов путь идёт слева направо, пять состояний
экранов колонками, ветки ниже. Невозможные состояния называются с причиной.
Экраны собираются из компонентов с кодовыми именами и свойствами.
В Figma дизайнер до рисования проверяет тариф команды и подключает к песочнице
опубликованную библиотеку рабочего файла. Ниже Professional публикация недоступна.
В Wonder дизайнер собирает библиотеку из кода в каждом файле отдельно и обновляет
компоненты на месте. В Paper дизайнер собирает слои на токенах из кода и пишет
«компонентов в Paper пока нет». Если инструмент с компонентами не импортирует
исходники, например SwiftUI, дизайнер собирает компоненты вручную по коду.
[Figma](skills/design/references/figma.md#библиотека),
[Wonder](skills/design/references/wonder.md#библиотека),
[Paper](skills/design/references/paper.md#библиотека).

При смене инструмента дизайнер перерисовывает
по снимкам и сохраняет страницу в журнале. Смена после утверждения требует
нового круга. [Рисование](skills/design/references/drawing.md#страница-задачи-и-раскладка)

При утверждении Design записывает исходные места и сохраняет снимки, состав
и копии прежних экранов до изменения библиотеки. Копии лежат в `Archive`
с датой и задачей. Design дополняет библиотеку и переносит экраны
в прежнем порядке. PNG и состав снимает с рабочего файла,
проверяет по показанной версии и сообщает владельцу, что и куда перенесено.
Для отмены Design сверяет места с журналом и архив с исходным видом. Копии
в Wonder следуют изменениям библиотеки. Если копия изменилась или поверх
перенесла другая задача, Design сохраняет рабочий файл и сообщает, что мешает возврату.
[Перенос и запись](skills/design/references/approval.md#перенос-в-рабочий-файл)

Утверждение связывает `canvas` (HTTPS-ссылку на страницу задачи в песочнице), `tool=paper|wonder|figma`,
неизменяемую папку PNG и JSON и версию PRD. `images` связывает оба вида файлов.
Если в папке есть JSON, каждой картинке `NN-<экран>-<состояние>.png` нужен состав
с той же основой имени. Старые папки с одними PNG дают прежний отпечаток.
Команда и форма состава описаны в [справке утверждения](skills/design/references/approval.md#файл-состава-экрана).
Старое `paper=` без новых полей читается
как `canvas` с `tool=paper`. Смесь видов, неполная пара `canvas`/`tool` и
неизвестный инструмент дают `bad-record`; повреждённая последняя запись
не заменяется более ранней. В Wonder дизайнер вызывает `take_screenshot` в режиме
`full` после последней правки и до `finish_artboard`. Для записи утверждения
дизайнер открывает сохранённый PNG рабочего файла. Отрисовка разметки со шрифтами
и токенами подходит для предварительного показа после сверки со снимком Wonder.
Большие экраны снимаются по секциям. Встроенный чат ведёт этап
только при видимых Mono и Linear; до живой пробы основной путь — сессия этапа.
На тестовом экране в Claude Code подтверждены пересборка из компонентов
рабочего файла, копия старого артборда в Archive и сохранение PNG рядом с JSON
состава. Шаги и ограничения описаны в [пробе переноса Wonder](skills/design/references/wonder.md#проба-переноса-экрана-и-снятия-состава).
В Codex CLI проверено декодирование PNG из ответа Wonder в файл на тестовом
артборде. Граница размера и условие разрешённой записи в Wonder описаны в
[справке Wonder](skills/design/references/wonder.md#рисунок-и-снимки-файлами).
Ведение этапа из чата Wonder ждёт живой пробы.
В Figma снимок даёт
`get_screenshot`: короткоживущая ссылка PNG сразу скачивается `curl`, длинная сторона
по умолчанию до 1024 (`maxDimension` больше); `canvas` — ссылка на страницу задачи с
`node-id`. В песочнице Figma проверен перенос между страницами с экземпляром
опубликованного компонента. Сборка во втором файле и порядок страниц ждут живой задачи.
UI-задача получает строку дизайна и пути к памяти/картинкам, применимые правила
обоих слоёв текстом в снимке контекста; правило с резким источником Handoff и
mono:issue пересказывают по-деловому с тем же смыслом, «верно / неверно» и весом. Задачи без макета, включая без проекта,
применяют правила. Диспатч кладёт PNG и JSON состава конкретной записи в снимок
задачи вне рабочего дерева и коммита; исполнитель и QA получают файлы оттуда.
Live QA Deploy в браузере
сверяет изменённые экраны с этими PNG и вкусом; расхождения исправляются обычным
hotfix до показа владельцу. Начатые проекты с утверждённым прежним прототипом
сохраняют его как опору проверки.

Техлид читает макет; пункт на утверждённых экранах возвращает в Design новым
кругом, пункт вне экранов может отложить строкой страницы: Discovery правит PRD,
Design обновляет запись тех же картинок без показа, затем Spec/`mono-tech`.
Повреждённая запись блокирует цепь; её писатель отдельно проверяет входы,
восстанавливает утверждённое или получает новое согласие и пишет замену.
Полная проверка остаётся FAIL до успешной проверки новой записи и цепи.
Контракт PRD не меняется; PC-001 и его отпечаток изменены явно.
Откат возможен до первой записи нового формата, дальше только исправление вперёд.
Design и Tech Evaluation выпущены вместе в 0.36.0. Приёмка трёх идей по PRD
описана в [обновлении до 0.37.0](UPGRADING.md#обновление-до-0370).
[evals/design](evals/design/README.md) проверяются при изменении описаний или evals;
обязательное чтение Discovery и Handoff — до 20 480 байт каждый.

## Задачи этапов и Ready

Research, Discovery, Design и Tech Evaluation сначала находят или
заводят свою задачу с меткой `Этап` (`Research: <проект>`, `Discovery: <проект>`
и так далее). У Idea и Handoff задачи этапа нет. Записи о ходе работы — в
комментариях задачи, результат — в документе проекта; задачи этапов не входят
в набор задач реализации. Статус задаётся точным именем из списка команды.
В итоге Research сохраняет регистр названия колонки из задания. Discovery
оставляет владельцу выбор, который тот явно оставил открытым в утверждённой
идее или описании проекта. Правило «Решил сам» приведено в [Discovery](skills/discovery/SKILL.md).
Правила повторного входа, роли и единое определение задач реализации — в
[«Задачах этапов»](references/lifecycle.md#задачи-этапов), форма поручения —
[в шаблоне](templates/stage-task.md). Каждый этап отвечает только за свою задачу.

Handoff после записи и обратного чтения пакета/задач переводит проект в Ready (отдельный `mono:check` и предварительное `mono:review` добровольны, по запросу).
Ready — готовность, не старт: обычный проект и «до Handoff» начинает владелец;
делегированный — оркестратор с причиной (противовес добровольный). Нет Ready — остаётся Discovery.
Реализация из Ready, старый проект или нет Ready — из Discovery после проверок.
Крупная правка снимает старт; класс 3 старого пакета возвращает Delivery/Ready в Discovery.

Задача доводки (MONO-522): у пакета с макетом на новых правилах последней идёт одна
задача с меткой `Доводка` и причиной нарезки `доводка` (договор задачи IS-023),
заблокированная всеми задачами реализации.
`mono:check handoff` проверяет её командой `scripts/polish-gate.mjs check`. Новые
правила: первая версия записи пакета создана не раньше момента выпуска или ремонт
добавил доводку. Момент выпуска — точное время UTC `POLISH_RULES_DEFAULT_SINCE` в
`scripts/idea-gate.mjs`, значение `rules.polishSince` в `scripts/settings-defaults.json` (в 0.59.0 он `null`, и все пакеты идут по прежним правилам;
его ставит отдельное включение после MONO-544), конфиг продукта переопределяет его `polishGate.since`
(`YYYY-MM-DDTHH:MM:SSZ`; равенство уже новые правила). Пакет, записанный раньше, в
том числе в тот же день или после мелкого ремонта без доводки, и старый пакет без
записи идут по прежним правилам: начатые проекты продуктов остаются на них до
ремонта пакета с доводкой. Доводка нужна только продукту с подключённым тестировщиком
(без него `no-tester`), а проверка требует в выгрузке все задачи пакета
(`tasks-missing`).

## QA перед вливанием

По умолчанию (`qa.earlyStart: true`) оркестратор запускает `mono:qa` подключённого продукта
на хосте сразу после подтверждённого отчёта code для опубликованного head — параллельно ревью
и CI (выключается через `qa.earlyStart: false`, тогда QA ждёт зелёный Ship).
Для терминальной роли на GPT он использует [qa.mjs launch-gpt](references/qa-gpt-launch.md).
Пак записывает прогон рецепта из main, а Codex оценивает результаты в песочнице.
Роль на Claude идёт [через помощника](references/qa-claude-launch.md).
Для подтверждения публикации и допуска пак сверяет модель этого помощника
по журналу с полным итогом прохода и связывает сверку с сохранённым отчётом.
Подготовка deploy и очередь посадки ждут
зелёные Ship и QA одного head. Баги тестировщика делятся на блокирующие (не выполнен
пункт «Готово, когда» или R/AE, регрессия, данные, безопасность, падение) и
наследников. Вливание держат только блокирующие: исполнитель чинит их на той же
ветке без смены договора задачи и без новой попытки. Наследники вливание не держат
и после него становятся новыми задачами. Со второго прохода по задаче перепроверка
обязательна: живьём упавшие, новые, изменённые, экраны задетых файлов и короткий
дымовой набор, остальные пункты переносятся с доказательствами head, где их видели
(блок `recheck` и `purpose: change` в ожиданиях). Полный проход задачи только с
записанной причиной (`fullPass`), полный список на последних воротах один раз
(`fullPass.final`); финальный проход проекта и выпуск остаются полными. Лимит
прохода: перепроверка 60 минут, полный 120, непроверенное `unverified` с причиной.
Последняя задача реализации
с невлитым PR дополнительно ждёт финальный проход всех R/AE PRD на текущем составе сборки.
Изменился состав — финальный сертификат больше не годится. Правка без поведения
проходит с коротким сертификатом и причиной. Тестировщик перед вливанием включён
по умолчанию (`qa.beforeMerge`, умолчание пака); продукт без рецепта вливается с
записью «тестировщик ещё не настроен», а оркестратор после вливания первой задачи
доставки составляет рецепт по репозиторию с живой проверкой и пишет его
`scripts/qa-setup.mjs write` (под блокировкой записи настроек проверяет, что рецепта
всё ещё нет; при старом виде файла в файл выборов). Не вышло — причина строкой
(`fail`, у набора скиллов без проверки скиллов «не поддерживается») и повтор на
следующей задаче, пока тестировщик включён. Одна строка `"qa": {"beforeMerge":
false}` выключает его и без рецепта: по запросу и перед выпуском, рецепт не
составляется. Ворота читают выключатель и рецепт с наложением файла выборов.
Попытка, чьё Ship хост подтвердил зелёным к установке выпуска с этим умолчанием,
держит прежний порядок до конца: установка (`pack-install.mjs` или шаг
`qa-setup.mjs installed` ручной установки) один раз на корень состояния пишет
`qa/tester-default.json` (был ли рецепт и список таких попыток по реестру хоста,
задача и голова; даты из отчётов исполнителя не учитываются); без рецепта тогда —
«тестировщик не подключён», даже с новым рецептом. Попытки, зелёные к записи
рецепта, тоже вливаются как до неё (список в намерении `qa/setup.json`, которое
пишется до рецепта; прерванную запись повтор завершает). Deploy держит блокировку
записи настроек от последнего чтения настроек тестировщика до `gh pr merge` и
сверяет решение и отпечаток рецепта перед вливанием. Порядок: [Recipe
setup](references/qa-recipes.md#recipe-setup-by-the-agent).

Новый проход допускается к вливанию, выпуску и закрытию доводки после
подтверждения публикации отчёта, сертификата и главного видео на своей задаче
в Linear. Короткая проверка без поведения требует проверенного сертификата и
причины отсутствия видео в записи запуска. Тестировщик сам публикует итог на
обеих семьях. Под оркестратором тот сам читает Linear и подтверждает публикацию.
Тестировщик GPT публикует отдельным ходом через сервер `linear` профиля Codex.
Без подтверждения ворота
отвечают «не опубликовано». Прежний проход доходит до проверки вердикта, если
неизменённая пара отчёта и годного сертификата была в снимке установки.
[Публикация QA](skills/orchestrate/references/delivery.md#публикация-qa)

При ручной проверке до публикации команда
`node scripts/qa-certificate.mjs <report.json> <expected.json>` сама считает
отсутствующие отпечатки снимков сборки в памяти. Ворота вливания сверяют отпечатки,
закреплённые при публикации.

Установка пака с рецептом QA и включённым `qa.beforeMerge` требует ключ задачи
выпуска. В режиме `gate` установщик из копии тега допускает тот же head задачи,
что и Deploy, до замены любого места. При отказе установка ждёт, выпуск остаётся
открытым. [Допуск установки](references/install.md#qa-admission-before-updating)

Четыре списка тестировщика: «проверено и прошло», «держит», «в доводку» (замечания
вида) и «не проверено стендом»; прочие наследники и `excluded` идут отдельными
задачами со ссылкой. Ворота считают их до вердикта и отдают в любом состоянии:
`qa-status`, `qa.mjs prepare` и ошибка ворот, в том числе при отказе. Deploy
проверяет тестировщика первым, до привязки починки и до записей прогона, и пишет
списки в `qa/<KEY>/<head>/gate.json` и при успехе, и при отказе. Отказ даёт
`blocked` без файла прогона, поэтому следующая сборка того же PR вливается без
занятого прогона и чужой починки; итог Deploy показывает списки влитой сборки.
Непосредственно перед `gh pr merge`, после проверок GitHub и стража посадки, Deploy
читает тестировщика ещё раз и переписывает `gate.json`; починка привязывается только
тогда, а привязка и прогон невлитой сборки того же PR уступают следующей. Мьютексы
задач, которые читают ворота, и мьютекс `qa/state.json` держатся от этой проверки до
`gh pr merge`; ворота читают тот же снимок состояния, а хост пишет `qa/state.json` только
через `qa.mjs state-write`, под тем же мьютексом и со сравнением ревизии: обновление,
собранное до чужой записи, отклоняется (код 2), хост читает и обновляет заново. Ожидания
и отчёты тестировщика хост сохраняет только через `qa.mjs publish`, под мьютексом
задачи, и с `kind`, и без него. При вливании без тестировщика `gate.json` хранит
решение (`not-connected`) отдельно от исхода прохода (`tester`); итог Deploy получает
его списки, а открытый или красный проход источником доводки не считается. Вливание
отмечает свою строку влитой и сдвигает ревизию состояния. Без `kind`
наследник `why: visual` остаётся отдельной задачей, как в 0.58.
Пункты макета с `kind` (вид, действие, значение, состояние): держат действие,
значение, состояние, пункты задачи, падение и регрессия. Для старых ожиданий
провал вида уходит в доводку; для утверждённых снимков действует сверка состава
и вида ниже. Вид или состояние, которых рецепт не умеет показать, идут в
«не проверено стендом» и вливание не держат. Ожидания без `kind` проверяются
по-прежнему. Хост пишет `kind` (`scripts/polish-gate.mjs kind`) только задачам
проекта, чей действующий старт называет версию пакета с задачей доводки (проект по
свежему чтению задачи в Linear, не по состоянию тестировщика), и задачам без
проекта, запущенным не раньше момента выпуска; задача доводки, заведённая до старта
своей версии, новых правил не включает. Старт считается только полным (запись с её
`sha256`, задача на каждый пункт, `by`, одна строка `approval_status=approved`);
неполный даёт `start-incomplete` с кодом 1.

Доводка после сверки экранов охватывает строки шума из `lists.screenNotes`
влитой сборки. `qa.mjs polish-remarks --noise-only true` отдаёт сглаживание и
сдвиг шрифта на пиксель; повторившаяся строка шума остаётся в отчёте.
У ранее начатых проходов с перечнем артбордов сохраняются их `taskCriteria`
и исходы каждого открытого замечания
(`qa.mjs polish-remarks` собирает их из `remarks.json` и `gate.json` исходных задач
без дублей); пункт без исхода не даёт закрыть проект. Правки идут обычным PR.
Без правок проверка задачи и, в проекте, проектный проход идут на одном SHA
текущего main в режиме `main-final` (без ship-сертификата и PR; ворота открывает
только у доводки, `given-version` по-прежнему никогда); `qa.mjs close-polish`
закрывает её, только когда обе проверки прошли, пишет четыре списка в `gate.json`
этого SHA и строку задачи как закрытую без изменений, ворота считают её влитой там.
Дефект проектного прохода даёт задачу исправления от main с обычным PR, доводка
закрывается на SHA main после её вливания. Обязанность доводки (вид держит) переходит
на проектный проход последней сборки цепочки: ремонт после доводки не закрывает
проект с проваленным видом. При `qa.beforeMerge: false` PR доводки вливается без
тестировщика, а закрывается она на main теми же проходами `main-final` и `close-polish`.
Исход замечания относится только к его находке (ошибка, сборка, область, проход):
закрытое замечание сверки не снимает другую находку на том же пункте, а новая находка
сверки на пункте с закрытым замечанием открывает своё (`SC-<пункт>@<сборка>`).
Проект не закрывается, пока в `lists.polish` любой из двух областей осталась находка
вида, в том числе у задачи, влитой после доводки: ворота отвечают `projectOpen`, строки
уходят в исправление цепочки и закрываются его проходом (`closedRemarks`); «не
проверено стендом» сохраняет свой исход. `close-polish` перечитывает вершину main под
замком, а повтор после закрытия решает о закрытии проекта по текущему составу.
`qa.mjs polish-remarks` останавливается на пустом списке источников и на сборке без
`gate.json` (Deploy пишет его при вливании, для PR, влитого до него, и для вливания без
тестировщика), а не отдаёт пустой вход. Проект закрывается со списками строкой
«мобильный выпуск решает владелец», без подтверждённого мобильного выпуска. Без
проекта доводку после вливания заводит `mono:issue` одну на исходную задачу; снова
«не проверено стендом» — закрыта с пометкой, новой нет. После отката на 0.58
валидатор отклоняет `main-final`: начатая доводка без PR ждёт нового выпуска,
закрытая остаётся закрытой по своему `gate.json`.

Сверка экранов до ревью: при рецепте QA задача с макетом в снимке получает пин
`screenCheck` (по умолчанию включено, `qa.screenCheck: false` выключает; при проверке
на хосте сверка уступает, а явное `true` вместе с ней отвергается). На голове
первого запроса сбора оркестратор на хосте прогоняет `mono:qa` в `given-version` только по
затронутым экранам; первый круг ревью ждёт результат этой головы, не тратя круг.
QA автоматически сверяет состав версии U7. Для Paper проверяет тексты, порядок
и применение токенов. Для старой папки с PNG пишет строку о сверке только по картинкам.
Затем глазами сравнивает снимки сборки и рабочего файла в закреплённой среде.
Попиксельная проверка годится при одинаковом движке и шрифтах. Видимые
расхождения, включая отступ, держат вливание. Шум идёт строкой. Итоговый QA
повторяет эту сверку на сборке к вливанию. Замена снимка или состава сборки
после публикации отчёта требует повторной сверки.
Расхождения уходят исполнителю одним «Изменением задачи», исправленная голова
сверяется снова. Когда ожидания несут `kind`, хост закрепляет перечень пунктов
(артборд × режим × вид, действие, значение, состояние и прямо названные правки вида)
до первой сверки, а тестировщик даёт каждому исход. Держащие и заблокированные
уходят исполнителю. Принятое отличие записывается в `qa/<KEY>/remarks.json`
по экрану, пункту и описанию и учитывается на новых сборках. Доводка наследует
принятые отличия исходной задачи. После двух кругов
доводки экрана исход выбирает оркестратор (без него владелец одним вопросом
с советом). Круги ревью считаются отдельно. Пункт без
исхода или сбой стенда дают «нужно продолжение», и раунд ждёт сверку тех же пунктов
на той же сборке. Если снимок макета обновили на той же сборке, прежний результат
больше не считается: `screen-items` откладывает его (`stale-*`) и сохраняет перечень
заново. Проход тестировщика, оборванный лимитом, падением стенда или сном
хоста, продолжается с первого пункта без результата по файлу продолжения
`qa/<KEY>/<head>/<scope>-progress.json`; пока файл открыт, ворота ждут, а закрывает его
только сертификат того же прохода. Файл продолжения бывает только у ожиданий с `kind`:
без `kind` проход не продолжается и ворота такой файл не читают, как в 0.58. Шаги хоста
одной задачи (файлы продолжения и `qa/<KEY>/remarks.json`) идут по одному под мьютексом
`qa/<KEY>/host-mutex.db` (SQLite `BEGIN IMMEDIATE`), который снимается со смертью хоста.
Шаг и пауза прохода называют его номер: шаг прохода, заменённого новым, отклоняется.
Перед откатом на 0.58 `qa.mjs rollback-check` перечисляет проходы, которые ещё держат
ворота, и открытые замечания журналов для заведения задачами; порядок отката в [UPGRADING](UPGRADING.md). Исполнитель экраны не снимает, новых стоянок у него нет; видимость
у него `unverified`, пока нет отчёта хоста о той же голове. QA после Ship остаётся
полным: [Сверка экранов до ревью](skills/orchestrate/references/delivery.md#сверка-экранов-до-ревью).

Места на симуляторах: продукт объявляет `qa.seats` (целое ≥ 1, только при `qa.mode:
mobile`; нет поля = одно место, как раньше), отпечаток рецепта от этого не меняется.
Каждый подъём мобильного стенда на хосте (сверка экранов, проход тестировщика,
закреплённая версия, прочий запуск) идёт через общую очередь мест машины
([Simulator seats](#simulator-seats)): хост подаёт `sim-seats.mjs hold --config <конфиг
продукта>` до запуска тестировщика или сверки и запускает их только по выданному
месту, передавая id заявки в задание. Пока заявка ждёт, проход не начат: попытка, круг
ревью и лимит 60/120 минут не тратятся, занятое место не даёт «не проверено стендом»,
а строка ожидания из `sim-seats.mjs status` идёт в статус владельцу. Тестировщик
отмечает начало стенда и проверок, пишет вердикт в заявку и возвращает место только
подтверждённой остановкой своего прогона; повтор доставки события поднимает стенд
один раз. Продолжение после паузы берёт новую заявку с номером продолжения и ждёт по
своему времени. Отказ стенда «места заняты» — временный сбой. Веб и терминал идут без
очереди. `qa.seats` объявлять только после установки выпуска с этим правилом, перед
откатом на прежний выпуск убрать (старый валидатор отвергает поле). Правило:
[Очередь на симулятор](skills/orchestrate/references/delivery.md#очередь-на-симулятор).

Последнюю задачу определяет состояние PR в GitHub: задача закрывается при
вливании своего PR. После последнего merge финальная
проверка по-прежнему нужна перед установкой. Сохранённый finalIssue не заменяет
свежие сведения о merge. Единственный невлитый PR становится финальным даже
после завершённой удержанной цепочки. При нескольких невлитых PR удержанная
цепочка должна включать их все, иначе ворота отказывают; после всех merge
финальной остаётся последняя влитая задача, включая задачи удержанной цепочки.
Неоднозначный порядок последних merge блокирует установку.
Полный набор head нужен при проверке проекта; ранней задаче достаточно своего
сертификата, даже если у будущих задач ещё нет PR.

Хостовые входы и команды: [Независимый QA до слияния](skills/orchestrate/references/delivery.md#независимый-qa-до-слияния).
Состояние `waiting|failed|passed|not-connected` одинаково для подготовки deploy,
очереди и `delivery-state.mjs qa-status`. Подготовка использует прочитанный обратно
ship-сертификат и не требует регистрации исполнителя; без рецепта не нужны и
локальные файлы ship. Наблюдатели читают единый конфиг хоста, а не копию исполнителя. Пак подключается терминальным рецептом;
примеры вымышленного продукта в справочнике подключением не являются.
Проверка после выкладки сохраняется.

## Workflow

Short dispatch extracts PRD/Tech Spec definitions through the [snapshot assembly rules](skills/orchestrate/references/dispatch.md#команда-запуска-и-снимок-контекста): parse blocks, then select coverage; unknown IDs refuse, while duplicates or unclosed fences retain full documents.

A **wave** is the work dispatched for an Issue, including retries, review, and its eventual delivery or recorded stop. A green PR is ready for deploy; deploy supplies the merge, delivery verification, and Linear closeout.

```text
raw idea → recorded owner approval → Project in Idea → owner or delegated orchestrator starts Research (Project status Discovery) → Discovery → Design when needed → Tech Evaluation by size → Handoff: reviewed package record, Issues, Ready
→ owner or delegated orchestrator starts work → start handshake → one mono:deliver worker
    code → worker's own Linear writes, read back → local readiness → certificate
    → PR → reviews and checks → green certificate
→ mono:deploy → verification → Linear closeout and project update
```

1. **Capture.** `mono:idea` shows the complete four-section description, position and contextual question as its final message. The owner agrees in words. Only the named small correction is added; record and verify before any authorized Research start. Orchestrated Idea requires the exact shown text, question and verbatim owner reply.
2. **Research.** `mono:research` checks Idea and reads the project Brief before moving to Discovery, gathers facts, then adds up to three sourced findings to the Brief without approval. It reads back the document and stage log, verifies and closes its task before the final result. It asks only about starting Discovery, never about approving the Research document.
3. **Discover.** `mono:discovery` starts from the project Brief and studies the product and Research, asks unknown meaning questions one at a time in text, compares outcomes and prepares the PRD before its final summary, position and question. Record the corrected document version, design route and the owner's decision line («Решение владельца: …», a business paraphrase) before closing and checking the stage.
4. **Design.** `mono:design` reads the project Brief and uses product memory and exemplars and shows checked mockup images before its final text summary, position and approval question. An image correction needs a new show. Record immutable PNGs, verify and return to the parent; Design does not start the next stage.
5. **Evaluate.** `mono:tech-evaluation` reads the project Brief and checks the solution and shows its page, position and contextual question as its final message. Approval records the corrected Tech Spec and the owner's decision line; Handoff starts only when authorized.
6. **Package.** `mono:handoff` reconciles the Brief with approved inputs before recording, reviews and records the package and execution Issues, checks each and sets Ready before its final summary, position and start question. Work starts only on agreement to that question or explicit owner words; delegation needs an explicit request.
7. **Start.** `mono:implement` verifies pack identity, the approved package, start authorization, and the five-field context seam. For an orchestrated lifecycle move, the worker emits a gate acknowledgement before the orchestrator applies and reads back the move. In codex-cli `handshake: wait`, it waits in place for verified consumption and checks delivery on those read-backs; `resume` (default) retains exit and same-thread resume. After `ackWaitSec` the watcher reports the delay and the worker keeps waiting for confirmed consumption.
8. **Implement and prepare.** `mono:deliver` sequences `mono:implement`, `mono:preflight`, and `mono:ship` in one context. Implement exactly one approved Issue. Record every verification item verbatim, perform targeted checks, commit, and pass the collection's review round (`clean` or `clean-with-successors`; one round on the fast path unless urgent managed on-demand bot remarks need a checked fix, then the worker's full verification on the final head; a warning after two on the strict path) and verification. Record the ready certificate. `profile: short` is limited to tiny/standard, `critical: null`, `afk: true` and `openDecisions: 0`: targeted checks, commit and orchestrator collection remain mandatory. The worker writes its own Linear comments and statuses and reads each back; the collector started with the attempt runs each review round from the worker's round request without an orchestrator turn. Start facts live in the code report; the Russian ready-certificate comment retains its machine block. Review runs only in the external collection on a committed head, for every transport; managed Claude Code's ready certificate also names its stop/resume startup. Preserve phase ownership.
9. **Ship to green.** Preflight opens the PR as a draft at its first collection request (`scripts/ship-pr.mjs open`, secrets checked before every push where GitHub push protection is off) and feeds the bot remarks, failed CI checks and owner instructions it fixed into the next review round (`prRemarks`), where a fixed remark closes when the reviewer stops reporting it on a new head (a checked one, including urgent managed on-demand bot findings, also needs the checker's verified fix). The PR title names one change in at most 70 characters with the Issue key (`open` adds the key unless the title already names it and reports a longer title without refusing it). Ship writes the description for people in the product's `languages.linear` from `templates/pr-body.md` (`ship-pr.mjs body`, rewritten after every round: the author's part between Ship's markers names its head and publication time (PR activity cannot move Deploy's boundary; republish a legacy body without that time), a bot's block outside them is kept, and Ship itself writes the checks line and the Issue key in the same language («Проверки … прошли» / «Checks … passed», where only finished successful checks count as passed; Russian when the setting is Russian or missing, English for any other language, read from the Git top level unless `--worktree` names the product)), synchronizes accepted drift, settles every other remark through a read-only pass (`ship-pr.mjs check`), leaves draft (`ship-pr.mjs ready`) only with a clean receipt on the head, no failed CI and every remark settled, and writes and reads back the Linear status. Immediately before `gh pr ready`, Ship reads the current PR head from GitHub and keeps the PR in draft if it differs from `--head`. A bot remark that needs code (a P1, or a P2 the worker accepts) and a failed CI check become a ship fix in the same worker session, with no return to draft, park, task change or orchestrator turn: fix, full verification (the worker's, or the round's own with host verification), push, a review round under the path's rules with the remark in `prRemarks` (fast path: urgent managed on-demand bot findings require a checked round, other verified fixes need no second round), a reply with the Ship marker in the thread that opens with what changed and ends with the commit hash, and resolve, then the next ship-gate attempt with a new state file. A P2 without a fix gets a reasoned reply or becomes a harmless successor. Commit subjects name the substance of the change in `languages.repo`, never «review round N». Ship reports raised risk as a warning and holds for an open owner instruction or a dangerous finding. Ship speaks Russian to the owner: one to three product lines above the certificate name the attempt, the review rounds spent and elapsed wait; in the Linear comment only the first of them stands above the folded `>>> **Для агента**` block that holds the certificate. Run by hand in the owner's session, Ship needs a branch with a ready Linear Issue and a clean receipt on the current head from the Issue's collection; otherwise it refuses with the reason, and without permission to post replies it stops with «нет права публиковать ответы». Complete required pre-ship review and readiness checks, and the configured documentation workflow before green. Wait for current-head CI and the bounded task bot outcome. Emit the green certificate only after all ship conditions pass and its Linear comment reads back.
10. **Deploy and close.** `mono:deploy` merges the pinned green head after its pre-merge gates. Late PR remarks need the orchestrator’s journaled reply, as described in [Поздние замечания PR](skills/orchestrate/references/delivery.md#поздние-замечания-pr-и-после-слияния). without a deploy.targets block it closes «выкатили, не проверено» with that reason and no project update, and an invalid block refuses. With a block it proves the actual version and checks the Issue scenario/product health. Close the Issue on merge with a truthful comment. New repeated browser failure against a green previous build permits rollback and one repair. Only proven delivery earns a project update; only shipment of its last open Issue may complete a Project. Retire the delivered worker after closeout.

The watcher records every worker death and gives the time to resume the same
attempt. The second consecutive death of the same cause without a new commit,
report or confirmed Linear write parks with the available commands. Only
`dispatch.mjs --approach-changed` counts a new attempt. Three counted attempts,
stalled review or QA progress, expired Ship evidence or lifecycle read-back
windows, and reading budget overruns during verification produce warnings.


Stages rebuilt under «Mono как продукт» and their shared host reference
`references/owner-dialog.md` are written in Russian; machine tokens
(commands, paths, keys and codes) stay English. Other skills remain English;
Linear templates/examples stay Russian. Idea and Research use `scout`, resolved by
`agent-launch.mjs check` for `claude-code` or `codex`. `models.roles.scout` overrides
the host default from the [roles table](references/model-policy.md#roles).
The `idea-helper` role is retained for now; removal is a separate task after 0.34.0.

Idea reads its own `references/` beside the skill; `<корень>/` resolves to the
pack root (`../..` from the skill folder). The Project contract is a conditional
read before body writes; Idea does not eagerly read the product's `AGENTS.md`.
Verified-record recovery applies only when the current request neither changes nor
adds to the idea; changed input takes the normal updated-description/owner-yes path.
`node scripts/read-budget.mjs --skill idea --mandatory` reports its required
corpus, explicitly including both scout task files; the complete mandatory set stays
below 20,480 without conditional reads. The recording reference and
the Project contract are conditional and are read while the scouts search, before
the description is shown; launch-context dialogue lives in conditional
`references/owner-dialog.md`. Scout definitions are read
by the scouts themselves, not by Idea: Codex receives absolute definition paths
and tells each subagent to read its own file first, skipping frontmatter. Both
English read tiers stay valid for every stage. [The shared Russian-stage list](scripts/russian-stages.mjs)
(Idea and Research) enables Russian labels, colon conditions, the first-`AGENTS.md`
exemption and conditional Project-contract reads; later Russian stages add themselves
there. Package-root paths and each skill's own reference folder are checked by the
same resolver in plugin validation, workflow validation and reading counts.
Research mandatory reading is measured by `node scripts/read-budget.mjs --skill research --mandatory`;
all listed Russian stages have the same fixed 20,480-byte limit.
Research activation cases live in [evals/research](evals/research/README.md).
Handoff is a listed Russian stage too: `node scripts/read-budget.mjs --skill handoff --mandatory`
counts exactly `SKILL.md`, `references/run.md` and `references/examples.md`; record,
review, scout and repair rules are conditional. Its activation cases
live in [evals/handoff](evals/handoff/README.md).
Tech Evaluation uses the same three mandatory files and 20,480-byte ceiling;
`node scripts/read-budget.mjs --skill tech-evaluation --mandatory` measures it.
Design reads exactly its SKILL.md and references/run.md eagerly; drawing, memory and
approval references are conditional. Measure with
`node scripts/read-budget.mjs --skill design --mandatory`.
`mono:check` is a listed Russian stage too: it reads its SKILL.md, the readiness
gates and the check output template eagerly, then only the mode file it runs
(`references/before-work.md` or `references/delivery.md`; Project-first `delivery`
also reads the record chain from the first); measure with
`node scripts/read-budget.mjs --skill check --mandatory`.
Activation cases: [evals/tech-evaluation](evals/tech-evaluation/README.md).
Claude validation, skill-doctor and host tests run on the preflight-ready head
before ship; activation evals rerun only when skill descriptions or eval cases
change. MONO-251 prepares 0.38.0; the orchestrator runs Claude validate,
skill-doctor and eval before ship, then live acceptance after installation.
The Project stays open until every PRD acceptance item has a recorded result.
The Russian `<корень>/` prefix belongs to listed stages; English stages use
`<pack-root>/` in commands.
[Activation evals](evals/idea/README.md)
contain 10 positive and 7 negative prompts, three runs at threshold 0.8; the
orchestrator runs Claude-only checks on the final head. Stage behavior is accepted
live after 0.32.1, not by these activation scores.

A returned Project with unchanged What / Why / Target outcome keeps its body,
package and status: show all four sections, deriving Unknowns from description
and scout facts, then record and verify. If the owner corrects those three
sections, a Project without an approved package writes the approved body and
preserves the whole replaced text in the Brief’s «Отброшено», verbatim except harsh
passages paraphrased in square brackets (PC-013); Idea never moves status. With an
approved package, stop before recording and route the correction through
`mono:handoff` artifact repair, then return to Idea recording and verification.
Without the three sections, run the normal stage with the owner. Idea creates or
updates a separate Project Brief from the conversation and scout facts; it reuses
the document identified by its project-bound `mono-brief` block, including on return.

### Artifacts and truth

`idea-gate.mjs record --draft APPROVED --config CONFIG --out DIR` готовит
`body.md`: три раздела Idea с заголовками второго уровня. С `--project UUID`
обязательны `--brief URL`, исходный `--brief-draft FILE` и полные ответы Linear
`--brief-read FILE` (`RetrieveEntities` по документу после записи брифа) и `--project-read FILE`
(`RetrieveEntities` по проекту). До записи файлов команда сверяет UUID и статус проекта, привязку,
URL и последний блок брифа, текст по словам, а блоки кода побайтно, в том числе
в цитатах. Если Linear заменил номер другого проекта карточкой, сначала дождись
ответа `RetrieveEntities` своего проекта и только следующим шагом (не в том же сообщении)
прочитай другой через `RetrieveEntities` по номеру из черновика. Передай полный ответ
через `--reference-read FILE` отдельно для каждого такого проекта. Команда сверит
номер, UUID и ссылку, не полагаясь на название, а проверка следа (`skills-records.mjs`)
принимает справочное чтение только после полученного ответа `RetrieveEntities` своего
проекта (и после предшествующей записи своего проекта). У вернувшегося
проекта допустим статус после Idea. Этап передаёт и `--decision FILE` (строка решения
владельца, поправка, отметка делегирования): команда создаёт `comment.md` в две зоны. Сверху фраза для
человека и строки решения, на виду точный четырёхраздельный снимок и строка
«Бриф: <ссылка>» вместо блока заметок, последним свёрнутый блок
`>>> **Для агента**` … `>>>` с прежней строкой утверждения в заборе `text`.
Этап публикует файл без правок. Отпечаток и проверка записи Idea не меняются:
старая запись с машинной строкой первой и с заметками проходит `verify` и
`check --mode fresh`. Комментарий без завершающих переводов строки; лишний `##`
или текст вне четырёх разделов дают `unsupported-format` до записи файлов.

Idea до комментария создаёт или обновляет документ
«Бриф: <проект>» по [справке брифа](references/brief.md), читаемой только по условию.
Пять разделов: «Суть сейчас» на один экран, «Как это видит владелец», «Решения и
повороты», «Что знаем», «Отброшено»; пустые опускаются. Поиск по последнему блоку
`mono-brief` с UUID проекта, один документ на проект. Заменяемое тело целиком
уходит в «Отброшено» внутри забора длиннее всех серий обратных кавычек в нём;
резкое место заменяет пересказ в квадратных скобках, обратное чтение сверяет архив
с этой копией. Это чтение сохраняют до замены тела и используют для команды
с тем же документом. Прежние архивные записи не переписываются.
После публикации комментария Idea заново читает бриф, добавляет ссылку в строку
решения, заменяет временные ссылки и снова читает бриф для сверки ссылок и последнего
блока. Тот же порядок действует при каждой правке. После сбоя документ и комментарий
используются повторно.
Research, Discovery, Design, Tech Evaluation и Handoff читают бриф на входе.
Строка «Бриф:» записи Idea указывает документ: без неё проект идёт по прежнему
пути; ссылка без документа с блоком этого проекта даёт FAIL к Idea в проверках
Discovery, Design, Tech и Handoff. Research строит рамку по брифу, без него по
«Что всплыло», затем по описанию и неизвестным. Его частный `brief.md` это рамка
исследования; одноимённый файл для Design это задание дизайнеру.

После исследования Research без утверждения дописывает до трёх находок со
ссылкой. Discovery, Design, Tech Evaluation и Handoff отражают утверждённое
решение, поворот и устаревшее со ссылкой на согласие; без согласия новая мысль
остаётся в «Открыто». Новые мысли владельца пересказываются, ответы оркестратора
в этот раздел не идут. Каждая запись читается обратно. До записи пакета Handoff,
включая ремонт, приводит бриф к последнему действующему утверждению PRD или пакета, называет
пропущенный этап и снятое расхождение в итоге; возражение ведёт в Discovery или
ремонт без отдельной остановки. Каждый этап называет конкретную опору и отмечает
переспрос уже сказанного. После отмены прежних согласий при ремонте класса 3
бриф следует новому утверждённому PRD; отменённый пакет его не откатывает.
Ship и реализация бриф не ведут.

Сверка QA проверяет правки брифа через `UpdateDocument` (`replace` доказывает полное тело, `patch` требует обратного чтения `RetrieveEntities`). Привязка
полного чтения и последний блок `mono-brief` проверяются как прежде.
Правки описания задачи (`UpdateIssue`) и проекта (`UpdateProject`) проверяются
тем же правилом обратного чтения `RetrieveEntities`.
Ссылка согласия в строке брифа — полный Linear URL записи с `#comment-<uuid>`,
не голый id. При сверке Handoff итог явно называет этап пропущенного решения.

`--brief-draft FILE` передаёт черновик с первых вызовов, в том числе без проекта:
он даёт прежние предупреждения о длинных тире и несуществующих путях, но не
копируется в комментарий. Ссылка `…/blob/<ветка>/<путь>` проверяется на этой ветке
(локальной или `origin/`, только чтение git), путь в обратных кавычках в checkout,
где запущена команда; чужие репозитории и коммиты не проверяются. Вне checkout
черновик с путями даёт `"paths":"unchecked"`. Предупреждения не блокируют запись.

`idea-gate.mjs verify --project UUID --dump DIR --expect COMMENT --config CONFIG [--reference-read FILE ...]`
читает ответы Linear как есть: `project.json`, `comments-1.json`, `comments-2.json`…
Рядом с каждым ответом сохраните `comments-N.request.json` с фактически переданным
cursor: `{}` для первой страницы, `{"cursor":"…"}` для следующих. Каждый следующий
запрос должен продолжать cursor предыдущего ответа; перенумерация файлов не
заменяет эту цепочку. Нужны все страницы: `hasNextPage`, cursor последнего
комментария на промежуточных, без cursor на последней. Достаточно полей, которые
читает скрипт (`uuid`, `createdAt`, `status.name`, `description`, а при карточке своего
проекта в описании также `id` и `url`; `comments`,
`hasNextPage`, `cursor`; у комментария `id`, `createdAt`, `updatedAt`, `body`), их
значения не меняются. Для `verify` у комментариев без записи утверждения `body` можно
опустить; `check --dump` требует все тела.
Если Linear заменил в `description` номер другого проекта карточкой, передайте его полный
ответ `RetrieveEntities` через `--reference-read FILE`: `fresh` сверит номер, UUID и ссылку
карточки без изменения отпечатка.
UUID берётся из `uuid`, а не из человекочитаемого `id`.
«Готово» означает `pass` для комментария `--expect`: при сравнении снимаются только
завершающие переводы строк с обеих сторон, остальной текст совпадает байт в байт.
Изменение тела проекта даёт
«Нужно новое утверждение», ошибка чтения или записи — «Стоп» с действием. Вторая строка —
JSON с машинным кодом. Скрипт не обращается в Linear.
Состав dump и команды также описаны в `node scripts/idea-gate.mjs --help`.

`agent-launch.mjs check --role scout` проверяет перед вызовом модель и усилие
[role:scout](references/model-policy.md#roles) из настроек продукта. Из Codex
разведчик на GPT идёт встроенным субагентом, точная модель Claude идёт через
`claude -p`. То же в сессии владельца Claude Code для полного имени модели Claude.
Запуск разведчика на GPT под Claude Code останавливается с причиной
«вынесено в отдельный проект».
В CLI-сеансе кодовый разведчик читает историю Git и PR через два инструмента
пака. Аргументы Git и GitHub CLI формирует пак, доступ к Bash закрыт.
Ошибка инструмента в записи Claude или в проверяемом ходе Codex останавливает
вызов разведчика. Прямой вызов MCP или веба без результата в этом ходе Codex
тоже останавливает разведчика. Поиск без гарантии совпадений GPT-разведчик
запускает отдельной командой `rg … || test $? -eq 1`, чтобы пустой результат
завершался с кодом 0.
Если Claude записал модель без усилия, Mono подтверждает модель и показывает
усилие как неподтверждённое. Расхождение записанного усилия с настройкой
останавливает вызов.
[Порядок вызова](references/scout-launch.md) описывает списки инструментов,
проверку записи запущенного помощника и причины отказа.

`scripts/idea-gate.mjs` проверяет запись «да» по снимку без сети.
`check --mode fresh --dump DIR --config CONFIG [--reference-read FILE ...]` читает сырые ответы Linear в той же
раскладке и с теми же проверками страниц, курсоров и справочных чтений, что `verify`. Язык из конфига:
`Russian` → `ru`, `English` → `en`, либо `ideaGate.headings`. Команда сравнивает текущие Что/Зачем/
Образ результата с записанными Неизвестными; `check --mode approved --snapshot DIR` проверяет целостность
записи без сравнения текущего тела. Принимается новейшая корректная запись проекта
или подтверждённое одобрение пакета до отсечки. Старый проект без записи входит
в пакет с `legacy-migrate` только в режиме `fresh`; задача без проекта требует
`approved-fresh`. Handoff проверяет `fresh` на входе: при `stale` или
`legacy-migrate` текущая идея входит в итог, а запись старта владельца несёт идею
и `approval_status=approved`. Новый проект с `no-record` возвращается
в `mono:idea`. Проверки delivery и implement требуют `approved`;
проверка Discovery допускает `pass`, `stale`, `legacy-migrate`. Проверка `fresh` в
Research, check discovery и Handoff использует только `--dump`; dispatch сохраняет `approved --snapshot`.
Вывод: `idea-gate: pass|fail: <code> project=<id>`, при проходе ещё JSON.

Discovery пишет в PRD решение по каждому Н Research. Handoff берёт утверждённый PRD на чтение и PRD не пишет; запись пакета называет запись «да» и выбранное Discovery «Исследование», запись старта ссылается на то же «Исследование»; при `stale` сохраняются исследованные неизвестные.
Dispatch и receipt связывают результат проверки и снимок, включая проход до отсечки без записи.

Проверка Research перед запуском работы: `node scripts/idea-gate.mjs research
--snapshot DIR [--config CONFIG]`. После проверки Idea dispatch требует документ,
названный в одобрении пакета, и один JSON-забор `mono-research`: UUID проекта,
`outcome` (`ready`, `hold`, `not-required`) и непустую причину у последних двух.
Лишние поля разрешены; проза и другие документы проекта не влияют на результат.
Снимок содержит `research/document.json` (`id`, `url`, `title`, `projectId`) и
`research/document.md`; сборка описана в [Orchestration](skills/orchestrate/references/dispatch.md#команда-запуска-и-снимок-контекста).
Вывод одной строкой: `research-gate: pass|fail: <code> project=<id>`.
Отказ не расходует попытку. Задача без проекта и пакет с `approval.createdAt`
строго до `researchGate.since` проходят без каталога `research/`; имеющийся каталог
копируется в снимок попытки. Необязательный `researchGate.since` — дата `YYYY-MM-DD`
по UTC; неверная дата, в том числе явный `null`, даёт `bad-since`. По умолчанию
`RESEARCH_GATE_DEFAULT_SINCE` — `2026-10-19` (00:00 UTC), проверка включена с
0.33.0. Сдвиг `researchGate.since` вперёд откладывает её для новых запусков
продукта. Проверка работает только по снимку, без сети.
Прежний реестр живой пробы и новый блок проверяются [фикстурами](scripts/fixtures/research-gate/README.md).

Необязательный `ideaGate.since` принимает дату `YYYY-MM-DD`; без него действует
`2026-10-18` (00:00 UTC, проверка включена с 0.32.1). Неверная дата даёт `bad-since`. `ideaGate.headings`
переопределяет все четыре заголовка, например
`{"what":"Что","why":"Зачем","outcome":"Образ результата","unknowns":"Неизвестные"}`.
Defaults normalize `Russian`/`English` from config (or `project.language` for a snapshot without a configured language) to `ru`/`en`. Snapshot examples and
live Linear serialization samples: [fixtures](scripts/fixtures/idea-gate/README.md).
`fingerprint --snapshot FILE --config CONFIG` hashes the four sections as canonical UTF-8 bytes;
inline code and fences remain literal. The project body stays unchanged.
Known limitation: inline code spanning multiple source lines refuses `unsupported-format`.

`node scripts/idea-gate.mjs initiative --mode fresh --dump DIR --config CONFIG`
проверяет согласие владельца на инициативу без сети. Дамп содержит сырые
`initiative.json` (`RetrieveEntities` по инициативе с проектами, статус строкой),
`decision.json` (`RetrieveEntities` по документу или `ListDocuments`) и полные страницы
`comments-N.json` с фактическими `comments-N.request.json`, как выше.
Действует последняя запись `mono-initiative: approved` по `createdAt`, только
`by=owner`; проза вне забора не участвует. Хеши описания и решения считаются
по обратному чтению: строки «Заведён» исключены, теги проекта/задачи заменены
на `id`, маркеры списков и угловые скобки адресов ссылок приведены к одной
форме, пробелы в конце строк убраны, повторные пустые строки сжаты.
«Есть проект» входит в хеш; переименование тега его не меняет.
`updatedAt` сущностей не служит версией, у комментария он может быть раньше
`createdAt`. Вывод: «Готово» или «Стоп: …», затем JSON с `code` из `pass`,
`no-record`, `stale-brief`, `stale-decision`, `bad-record`.
Обезличенные живые образцы и происхождение —
[фикстуры](scripts/fixtures/initiative-gate/README.md).

| Surface | What belongs there |
| --- | --- |
| Linear Project body | Idea: what, why, target outcome; Handoff leaves it unchanged (legacy packages may carry in scope and out of scope) |
| Project metadata, resources, comments | Lifecycle, active documents and Issues, relationships, approvals, review disposition, the package record and the owner's start |
| Research («Исследование») | Facts, confidence, unknowns and advice before choosing a solution |
| PRD | WHAT: actors, problem, workflows, requirements, acceptance and success |
| Tech Spec | HOW from Tech Evaluation after page approval, or a legacy package; only relevant contracts, impact and validation, failures/release/rollback when applicable; old-path shared HOW stays in the package record |
| Issue | One-PR execution contract, dependencies, AFK/HITL readiness, context snapshot, acceptance and verification |
| GitHub | Branch, PR, code review, CI, deploy and merge history |
| Worker report | Phase, exact head, decisions, collection request and verification result; Linear comments/statuses are written by the worker through Linear MCP |

Keep whole PRD and Tech Spec bodies out of Issues. Link them through Project resources and Issue references/snapshots, following [references/linear-links.md](references/linear-links.md) for each entity's format. Use stable requirement and acceptance IDs when required by risk. Handoff slices by independent verifiable goal (never by layer), with one named reason per Issue (`цель`, `shared-base`, `probe`; a mockup package on the polish rules adds the last `доводка` Issue without a size field at creation), with no cap on the count; Issues touching the same surfaces are chained. Mark **AFK** when an agent can execute alone, or **HITL** when a named human action remains. For a bug or performance issue, carry reproduction/baseline and fix-proof expectations, or an explicit reason that the symptom cannot yet be reproduced.

Handoff uses a ceiling of about 1000 counted lines including tests (excluding lockfiles, snapshots, generated and binary files) and assigns each new non-polish Issue a T-shirt size (`XS` ≤ 50, `S` ≤ 200, `M` ≤ 500, `L` ≤ 800, `XL` ≤ 1000) in the package record (`размер:` strictly after `зависит от:`), Issue `Зависимости` (`Размер:`) and Handoff summary; `L` and `XL` are checked for a second goal, and an indivisible goal over 1000 lines stays `XL` with `неделимая:` / `Неделимая:` and its own summary line. Legacy records with `одна`, `too-big` and without size fields remain valid.

One shared module (`scripts/change-size.mjs`) holds the exclusion lists, test-path patterns, T-shirt thresholds, and post-work warning limits (strictly above 1000 lines -> `больше XL`, above 50 files, or above 2 task changes). Dispatch pins `sizeForecast` from the Issue's `Размер:` line (`прогноза нет` for legacy packages, projectless tasks, and unsized polish); `gate.mjs` counts fork-to-head changes with rename detection, records `size` on the receipt, prints forecast/actual/test share and any triggered warning reasons on every review line, and passes the same reasons through `progressStop` without blocking attempts or PRs. At merge, `deploy.mjs` emits `size` and `sizeLine` (`Размер: прогноз M, факт 640 строк (тесты 41%), L`) for the Linear closeout comment; legacy receipts with only `oversized` stay readable.

Linear estimates (`scripts/linear-estimates.mjs`) map T-shirt sizes by position according to effective `linearEstimates.scale` read via `settings-show.mjs --repo <product> --json` / `readSettings` (overlaying `.agents/mono-workflow.choices.json` over `.agents/mono-workflow.config.json`; `tshirt` default and `fibonacci`: `1, 2, 3, 5, 8`; `exponential`: `1, 2, 4, 8, 16`; `linear`: `1–5`; zero and extended values unreachable). `project-config.mjs --check`, `settings-check.mjs`, `settings-show.mjs`, and `settings.mjs choose` reject unknown scales. Handoff creates every package Issue without `estimate`, reads it back, and sets `estimate` in a separate update with read-back (except `доводка`, which starts without size or estimate); write refusals, mismatched read-backs (cleared and re-read), and unreadable read-backs (cleared once without re-read) are reported in the summary using the S1 failure phrases without blocking Ready or creating duplicate Issues on lost responses, and `mono:check` does not require estimates. For new-rule sized packages (excluding legacy-package polish tasks per U3), after QA the orchestrator leaves the polish Issue body and package record unchanged, sets its Linear estimate via the same rule, writes the forecast T-shirt size in its QA/closeout comment, and passes `--size-forecast <XS|S|M|L|XL>` to `dispatch.mjs` so the forecast flows into review lines and merge closeout; polish closed without a PR ensures the Linear estimate is empty (clearing any prior estimate) and writes «без прогноза, без PR». Probe samples and the skipped-probe limitation live in [scripts/fixtures/linear-estimate-probe/README.md](scripts/fixtures/linear-estimate-probe/README.md) (live Mono probe skipped on 21.12.2026 while T-shirt estimates were not yet enabled; owners enable T-shirt estimates manually in Linear for Zeni, Whispr, and Mono).

### Issue-only work and repair

`mono:issue` ведёт маленькую самостоятельную задачу без проекта по-русски:
один PR, риск tiny/standard, нет продуктовых вопросов и связей с Project/PRD/Spec.
Иначе причина и Idea или Handoff, без создания задачи. Все
[девять условий](skills/issue/references/run.md#девять-условий) сохраняются.
Ревью standard до показа даёт ready; tiny допускает записанное исключение.
До показа владельцу перечитанное живое тело проверяется резолвером с черновым маркером из пяти полей; «Ревью-гейт» называет ровно один класс.
Владелец видит до 120 слов: изменение, проверка, исключения и ссылка, затем
позиция и один вопрос. «Да» утверждает и запускает, «да, но позже» ждёт «запускай».
Отпечаток и прежние пять полей остаются внутри. Путь открыт у любого продукта
без настройки: `issueOnlyLane.enabled` ничего не выключает. Владелец — заданный
`issueOnlyLane.ownerPrincipal`, иначе пользователь Linear сессии, где он отвечает
(`GetCurrentUser`). Комментарий одобрения несёт строку `Owner principal: <id>` вне
маркера (`resolve-issue-context.mjs --owner-principal`); любая сессия, включая
`mono:check issue` и `mono:implement`, проверяет его `--verify-owner`: автор равен
строке и заданному `ownerPrincipal`, прежнее одобрение без строки проходит только
от заданного `ownerPrincipal`. Оркестратор утверждает только
[мелкую починку](references/issue-only-lane.md#delegated-small-fix) по
`orchestration.smallFixes.permission` или [выпуск по постоянному разрешению](references/issue-only-lane.md#delegated-release)
по `orchestration.releases.permission`. Мелкая починка восстанавливает утверждённый критерий
без расширения объёма, новых доступов, необратимого действия или нового
продуктового решения. Для отчёта тестировщика при запуске сверяются свежий
комментарий исходной задачи и подтверждение публикации. Для ревью по пинам
исходной попытки сверяется квитанция хоста: находка должна уйти наследником,
иметь `dangerMaximum` строго `false` и совпадать со строкой «Находка» в одобрении.
Выпуск по постоянному разрешению запускается с `--release true` без лишнего
запроса слов владельца, если фактический состав коммитов и фрагментов `changelog.d`
от прошлого тега до неизменного кандидата `origin/main` содержит только ранее
утверждённые владельцем задачи (мелкие починки — только при явном
`orchestration.releases.includeSmallFixes: true`; без этого смешанный выпуск
идёт владельцу); ворота `releaseVerification` остаются без изменений. Такие
выпуски оркестратор называет в утреннем отчёте в блоке «Выпуски по постоянному
разрешению».
Одобрение со строкой несёт решение владельца: строку «Решение владельца: …» с начала
строки вне заборов и цитат или прежнюю «Владелец: ответил «…»»; обе действительны и
для проверки старта перед диспатчем, обычная фраза о владельце решением не считается.
Правка требует «Было / Стало» и нового согласия, отзыв блокирует старт;
[порядок и таблица восстановления](skills/issue/references/decisions.md) задают
шаги записи и сбои. После одобрения обязательны новое чтение задачи и комментариев
из Linear, сверка автора и отпечаток перечитанного живого тела; после маркера
отдельная `mono:check issue` до PASS. После правки новый отпечаток также берётся
только из перечитанного тела. Скилл исполнения читается после записи старта,
даты и «вчера»/«сегодня» владельцу по его часовому поясу, в итогах нет служебных слов. Справка даёт команды от сохранённого JSON `RetrieveEntities` до извлечения description и отпечатка
именно этого тела; каждый разрешающий ответ, включая второй в сессии, проходит
полный цикл с отдельной проверкой готовности. Для обычной задачи оркестратор
передаёт вопрос и ответ владельца. Мелкие починки с последнего утреннего отчёта
он перечисляет в первом отчёте за день по часовому поясу владельца. После
перезапуска возвращает в этап не начатые
кандидаты с меткой issue-only без approved-fresh. Отложенные и отозванные не
запускаются. Даже для approved-fresh перед стартом после Resume заново нужна
отдельная mono:check issue до PASS. Если после снятия метки ответ потерян,
до нового показа этап закрывает оставшийся разрешающий маркер через superseded;
без подтверждённой записи новый показ не проводится. Заморозка начинается после
сертификата mono:preflight ready, а ready ревью до показа ей не равен.
В сессии владельца mono:implement идёт здесь, в оркестраторе он
запускает исполнителя после подтверждения. Начатые по старым правилам задачи
продолжаются без нового согласия. Формат и резолвер прежние. Окно перед стартом
и неизвестный после перезапуска незаписанный отзыв остаются принятыми ограничениями.

The [issue-only lane](references/issue-only-lane.md) background: the `issue-only`
label is the filterable human signal, the marker the machine receipt. Every product
has the lane without a config switch; the owner is the configured principal or the
Linear user of the approving session. The assurance vector,
route-record and reducer stay outside the lane; deep/risky fall back until later
safety modules exist, and live QA may later add per-step acceptance-ID tracing.
`scripts/resolve-issue-context.mjs` follows the config-script shape of
`scripts/project-config.mjs`. Its fingerprint is SHA-256 over the whole body with
every marker block removed, trailing whitespace stripped, blank-line runs collapsed
and leading indentation kept; no section-derived fingerprint exists, and
oracle/risk/completeness parsing never narrows hash coverage (fences, nesting,
duplicates or delimiters cannot carry unbound scope). `broken marker` covers an
unknown version, missing/extra/duplicate fields, unparseable machine lines,
invalid or mismatched risk, an empty oracle, incomplete self-contained
scope/behavior or non-goals, mismatched Acceptance IDs and forbidden route-record
fields; `stale marker` covers a stale body; `invalid config` a malformed lane (a
non-object lane or an empty `ownerPrincipal`; `enabled` is ignored). Installation: [install](references/install.md).

Use `mono:handoff` for [Project-first repair](references/repair-machine.md#classification-table): classify the exact proposed change, obtain report-only review, apply the class-specific worker, snapshot, approval and lifecycle effects, then check readiness. Risk growth or ambiguity raises the class. Review never repairs; `mono:check` never mutates. Accepted pre-ship drift belongs to `mono:ship`.

## Gates

A gate proves only its stated boundary. `mono:review` returns quality/risk findings (`ready`, `advisory-ready`, `needs-fixes`, `blocked`); `mono:check` reports inspected readiness (`PASS`, `FAIL`, `BLOCKED`). Neither silently changes an artifact. Their judgments supplement executable checks.

| Gate | What it proves |
| --- | --- |
| Package review and approval | Pre-write `mono:review`, Second Voice and `mono:check` are opt-in at every risk and task count (no mandatory repeat rounds to write); when run, hard-capped at 2 rounds (`scripts/orchestrator/rounds.mjs`, new text version does not reset count; after round 2 lead decides and records reason/disagreement); short packages may be written directly in one orchestrator context. Implementation needs start authorization |
| Pack identity / `gate.mjs start` | Installed pack is compatible under [the versioning rule](references/install.md#compatibility); branch, base and clean worktree match the start request |
| Start handshake / delivery check | The worker checked snapshot, approvals, resolved findings and context seam; the orchestrator applied/read back lifecycle changes; the updated package is ready for code |
| `gate.mjs preflight` | Current committed head/merge-base has an authentic receipt with review `clean` or `clean-with-successors` and the worker's verification exit 0 on that head; missing, stale, fabricated, old-format or incomplete evidence fails |
| Pre-ship review and check | Diff matches the Issue, readiness is recoverable, required review is complete, artifacts are current and accepted drift is synchronized |
| `gate.mjs ship` | PR is open on the certified head, mandatory CI covers that head and the task bot wait is settled, threads and bot remarks are resolved/disposed, closure replies are published, no own review draft or outstanding change request remains, and mergeability is acceptable under policy |
| Independent QA before merge | On by default (`qa.beforeMerge`). Connected products require current-head task QA with confirmed publication or an unchanged install snapshot pair. Held final work also requires project QA matching the current build. Ship green precedes this gate. Without a recipe merge carries «тестировщик ещё не настроен» and the agent composes one (`scripts/qa-setup.mjs`). `"qa": {"beforeMerge": false}` turns it off, recipe or not: QA runs on request and before a release |
| Deploy verification and live QA | Certified change was merged and delivered to the target; acceptance was checked where consumed, with explicit evidence or a permitted recorded skip |

Ship also requires recorded valid outcomes for pre-ship review, readiness, and documentation. Apply only the repository's accepted check exceptions. Pending or unknown evidence is not success; terminal failures stop the gate. A new head invalidates its old proof. The gate accumulates evidence on the current head and waits through the configured quiet interval after events.

Ship clocks come from `orchestration.delivery`: `pollSec` 10, `quietSec` 120 and
`evidenceLimitSec` 7200 by default, all positive seconds.
Ship checks both inline and file-based timings against the base commit.
Single polls recover quiet time from GitHub activity and protected evidence.
After a force push, the PR timeline supplies earlier tips for the bot deadline.
The evidence and acknowledgment limits warn while the wait continues. Those
windows and the Ship quiet interval count awake time using the power log, with
a wall-time fallback when the log is unavailable. The worker and helper
prompts report their UTC start, elapsed time, and applicable attempt and review
round. See [Ожидания и события сторожа](skills/orchestrate/references/delivery.md#ожидания-со-сроком-и-события-сторожа).

The installed `gate.mjs ship --request <json>` checks an open PR on `HEAD` in a single
pass against host branch protection and enforced rulesets (`requiredShipChecks`),
using the latest check event per check name on `HEAD` (`latestChecksForHead`).
Preflight (`request.preflight`) and `judgmentFile` are optional: Ship accepts
targeted verification (`targetVerification`) and live PR status without a
collector receipt, prescribed review rounds, `mono:review pre-ship`,
`mono:check pre-ship`, `quietSec` pauses, or a second checks polling loop.
Merge state must be `MERGEABLE`/`CLEAN`, or `UNSTABLE` only for accepted
non-blocking or optional bot failures. A rules API 403/404 is recorded as
unavailable rather than silently passing.

Draft exit (`ship-pr.mjs ready`) also makes `--preflight` optional, evaluates
the latest `HEAD` checks once (`checkReadyChecks`) without polling loops, and
never waits for Greptile or holds a per-PR lock across network calls. Optional
bot checks (including `Greptile Review` and Greptile app security checks) never
block Ready or Ship unless GitHub branch protection requires them; any bot
remarks already on the PR remain visible in `ship-pr.mjs remarks` and
`ship-pr.mjs report`. The Ship report is built directly from the PR
(`ship-pr.mjs report` / `shipReportFromPr`) without a manual certificate or
second Linear write.
Urgent Greptile fixes go to the checker even on the fast path. Mandatory CI and owner
remarks still block. Keep bot checks outside branch-required CI. See
[Решения по Greptile](skills/orchestrate/references/delivery.md#решения-по-greptile).

After a ship fix, made in the same worker session, preserve old gate state; new
head/stateFile/proof uses a new gate attempt without resetting task bot state. Green reports retain issue/head/PR
certificate validation. Post-merge bot remarks on PRs merged in the last 14 days
(at or after `firstStartedAt`) are watched automatically every 10 awake minutes in
persistent mode by `watch-workers.mjs` via `scripts/late-pr-remarks.mjs` against
`<root>/late-remarks.json` (`EVENT:late-remark <repo> <pr> <id> version=<ver>`,
no Linear writes by the watcher); `late-pr-remarks.mjs ack --root <root> --remark
<id> --version <ver> --issue <KEY>` acknowledges that exact version (keeping newer
edits in `pending`) and reads it back after the follow-up Issue is recorded. See
[Ожидания со сроком и события сторожа](skills/orchestrate/references/delivery.md#ожидания-со-сроком-и-события-сторожа).

### Write barriers and recovery

Installed `orchestrator/dispatch.mjs` launches an approved Issue from snapshot
bodies in one command: extracts for short, immutable pins/digest, rendered
dispatch, start gate, spawn and a UTC ledger event. Refusals before spawn register
no attempt; their retries rebuild the exact requested snapshot composition.
Project dispatch now requires `idea/project.json`, complete paginated
`idea/idea-records.json`, `approval.json` and `issue-context.json` alongside the
package documents. The Issue key/project and approval comment timestamp/body hash must match;
the idea check accepts a package without a record only when both project creation
and package approval precede the cutoff (default: 2026-10-18 UTC); package approval needs exactly one
`approval_status=approved` (unmarked approval only before the configured cutoff).
The saved idea and selected record are pinned through collection, receipt
and ship, including canonical artifact contents. Resume preserves the
binding; a new record requires a new attempt. Attempts pinned to packs older than
0.32.0 can finish without the idea field; every attempt keeps its original packRoot. Issue-only retains its existing envelope and seam.
See [snapshot assembly](skills/orchestrate/references/dispatch.md#команда-запуска-и-снимок-контекста).
`orchestrator/accept.mjs ack` validates a move plan before connector writes; there
is no report confirmation command and no `amend`. Launch pins stay immutable with
their fingerprint (`effectivePins`, round binding); `pins.v<n>.json` and
`pinsVersion` are gone, and a registry entry amended by an older pack is refused. A
new obligation is an «Изменение задачи» comment on the Issue plus `resume.mjs` with
`taskChange` set to its link (the resume file repeats the comment's words and link): resume records the
delivered text in `dispatch/KEY-aN/task-changes.json` and the review round reads it
with the Issue. For a new clarification without a new obligation, comment on
the Issue with `Без нового обязательства: <причина>` and put the text in the
resume file, with `taskChange` omitted. If the clarification was already
recorded through `taskChange`, write and read back the decision comment with the
machine line and the comparison of obligations. Export fresh Issue comments,
then run `task-change.mjs mark` on the host before resuming with `taskChange`
omitted. The command restores a clean receipt on the same head and base when
the last active change was absent from every receipt of the attempt.
See [delivery instructions](skills/orchestrate/references/delivery.md#ожидания-со-сроком-и-события-сторожа).
After an environmental `not-reviewed` streak, `resume.mjs` with
`reviewRetry: true` (never with `taskChange`) records a retry in
`dispatch/KEY-aN/review-retries.json` instead, dropped when the launch is refused;
it lets the next collection on the same head run a round and changes neither the
contract nor the round count. Resume carries no grants or network override; a risk, critical or
grant change is a new attempt on the same branch. Only `dispatch.mjs
--approach-changed <reason>` counts toward its advisory threshold of three.
A worker death of any cause, including before Codex emits
`thread.started`, is recorded beside the attempt pins. Resume in the
same attempt at the watcher time (1, 5 or 15 minutes, then every 15). A second
identical failure without progress parks with the resume, retry and retire
commands. See [attempts and progress](skills/orchestrate/references/delivery.md#ожидания-со-сроком-и-события-сторожа). Dispatch and launch
lock only per-attempt local writes (`locks/<ISSUE>.lock`, with brief `workers.lock` for registry updates and zero network calls under lock), start directly without watcher PID/pulse, `control.state` admission, or two-phase ACK (explicit owner `control.halt: true` still stops launch, and dead/stale PIDs in `workers.json` do not block new attempts). Collector
admissions use `launch.lock`. The collector admits each round request into the
host-owned ledger (`consumed/KEY-aN/rounds/`): a new collectionId only after every
earlier round has a result, the same collectionId never with another request, and
the result bound to its request's digest; landing waits for a result of every
admitted round, and a refused or failed round never blocks it. See [command inputs and snapshot composition](skills/orchestrate/references/dispatch.md#команда-запуска-и-снимок-контекста)
and [sessions/admissions](skills/orchestrate/references/delivery.md#барьеры-записей-и-коллектор).
On the short path, gates check registered pins before returning `pending` (exit 2); workers write only its `publishRequest` as the round request, and a matching receipt is still required to pass.
Scripts do not write to Linear; the worker and the orchestrator use their own Linear MCP connectors. The collector started with the attempt handles round requests; `.agents/`
pre-application uses `dispatch.mjs --preapply` under a recorded owner mandate, before start gates. It names the launch base when both that base and the merged HEAD already carry the approved bytes. Otherwise it names the task's pre-application commit. Manifest repairs go through the artifact owner before a new launch. Manifests use path/`sha256` list items with column-zero `text` fences, allowing nested item indentation and blank lines as serialized by Linear.

The delivery worker is the sole writer of its Issue's reports, comments and statuses. It uses its dispatched snapshot as Linear context, writes through Linear MCP (`PostComment`/`EditComment`/`UpdateIssue`; the codex-cli launch uses the logged-in `linear` server; older attempts retain their recorded Linear app path; the claude-cli launch uses the user's `linear` server or else the claude.ai Linear connector, MONO-572; with neither it refuses before the attempt counts) and reads each write back before advancing. Before a write it looks for an existing comment or status so a resume does not duplicate it. For worker delivery, the orchestrator writes handshake start moves, «Изменение задачи» (including screen-check mismatches, with no Issue comment for `passed`), «Живой прогон: …» and the tester's report with its certificate and main recording while the orchestrator owns that publication. The orchestrator neither queues nor confirms worker writes. The worker keeps drift-before-ready, ready-certificate-before-formal-review and In-Review-after-ready ordering. A worker transport that cannot deliver on this computer is refused when it is chosen (`settings.mjs choose`) and named by `settings-check.mjs`, not at launch; `project-config.mjs --check` refuses only a transport that declares no delivery.

Resume the same context and phase from its capsule with the round request, decisions, head and writable roots. Recheck pack identity on every resume. A head change never drops pending obligations.

The collector runs the review round outside worker sandboxes; the worker runs the full product verification; workers only read the sealed receipt with `collect:false`. Evidence lives outside every worker-writable root. Reports are the worker mailbox; the collector ledger and orchestrator control state remain read-only to workers. Wait deadlines prompt a process and log check under [Ожидания и события сторожа](skills/orchestrate/references/delivery.md#ожидания-со-сроком-и-события-сторожа). A parked delivery carries a dictionary reason. Final outcomes are `green` or `parked`, with the latter written visibly to Linear by the worker (by the orchestrator only for a dead worker); intermediate readiness is never terminal delivery.

The review round runs on a read-only export of the pinned tree and needs no write grant.

### Fresh main at launch

`dispatch.mjs` pins fetched `origin/main` as the attempt's BASE (fetch with a time limit and no password
prompt). A new task branch `mono/<key>` starts at BASE in `.worktrees/<KEY>`; an existing branch without
that worktree gets one on the branch, and a branch checked out in another worktree refuses. Under
the per-attempt lock (`locks/<ISSUE>.lock`), after the registry and limit checks and before pre-application, a branch that lacks BASE gets
it as one merge commit (parents: the old head and BASE, built with `git merge-tree --write-tree` without
touching the tree, then a fast-forward); a branch that already holds BASE gets no commit. If `git merge-tree`
finds a conflict with BASE, launch does not refuse: it leaves the branch at its current head, records the
conflicted files in the dispatch prompt and ledger, and lets the worker merge BASE (`git merge <base>`,
including `.agents/` updates — `codex-cli` inherits the host's native `sandbox_mode` instead of forcing
`workspace-write`) and resolve the conflicts itself before preflight/review. Nothing is pushed
and history is never rewritten. A refusal names its reason, changes nothing and spends no attempt: author or
committer not set in git settings (`user.useConfigOnly`, checked always), a dirty tree (the start gate's
check), repository settings that would run a program during the merge (`merge.*.driver`, `filter.*`), a merge that would overwrite an ignored file, a server branch whose tip
is not local or not an ancestor of HEAD (a fresh `git ls-remote` right before the branch moves), an unreachable
server on the fetch or on `ls-remote` (no terminal, no asking program, 60 s), a `.worktrees/<KEY>` that is not a
worktree of this repository; repository filters refuse before a new worktree is checked out.
A worktree the refused dispatch created on an existing branch is removed again while untouched.
A refusal after the merge and before the attempt is recorded undoes pre-application first (its saved bytes,
already from the merged main), then the merge (`git reset --keep`), while the task branch is checked out at the
launch merge, the tree is clean and no file the merge removed exists again; ignored files that the merge made
visible (main dropped their rule) do not count and stay byte for byte, any other change keeps the merge and the
refusal says «launch merge kept» with the reason.
Ignored files that appeared in a directory the merge put in place of a file keep the merge too: nothing is deleted. The new head is a new
version: the attempt has its own pins, and verdicts of the earlier attempt never admit it.

### Retiring an attempt

`orchestrator/retire.mjs --root <root> --issue <KEY> --attempt <N> --mode retry|closeout [--closeout <Linear link>] [--repair <KEY>]`
is the only way an attempt leaves `workers.json`, for any product with git and main, including the pack release Issue
([rule](skills/orchestrate/references/dispatch.md#транспорты-claude)). When to retire and whether the attempt is
still alive stay with the caller. The command holds `deploy.lock`, `dispatch.lock` and `launch.lock` (the order of
deploy and landing bookkeeping) from the mode check to the entry removal, in a process of its own process group, so
a later run reclaims the locks of a killed retire run by pid and start time while the caller lives; any other holder
refuses.

- Mode, by the result of the checked version. Deploy runs of the Issue are in `landing/deploy/`; a head superseded
  before it merged does not count. `retry` refuses while a run is open or merged: a new attempt is possible only
  before the merge. `closeout` needs `--closeout` (Linear is not visible to the script, the caller confirms the
  closeout) and the run of the confirmed Ship head merged and closed with an outcome, also without targets or
  «влито, ждёт выпуска». When that run is absent, unmerged or not closed (for example, the PR was merged directly
  outside `mono:deploy`), `retire.mjs` names the reason and prints ready `deploy.mjs merge --already-merged` and
  `deploy.mjs outcome` commands for the registered attempt so the missing deploy run can be backfilled before retrying
  `closeout`; if the merged PR's head differs from the Ship certificate, `deploy.mjs merge` refuses with both heads and
  writes no deploy run. Pack release runs (`release=true`) require `deploy.mjs outcome --request FILE` with verified
  `packResult` (installation or rollback) and never close out via bare `outcome` as «влито, ждёт выпуска». An outcome «откатили» needs `--repair`: a site or local target must have its rollback
  record (`landing/rollback/` or its `archive/`) naming that repair for that head; a pack release rollback has no
  record. The caller checks in Linear that the original Issue is closed and linked to the repair; the receipt keeps
  the key; rollback records are never touched.
- An attempt in a started installation wave (in a `landing/batch-*.json`, in no `landing/installed/*.json`) waits
  for the wave to close; a record only in `landing/pending-install.json` does not hold it, and `landing-drain verify`
  reads such a retired attempt's Ship from its receipt and `retired/` archive (issue, attempt and head must agree).
- Another attempt or none in the registry: the summary of `a<N>`'s receipt or «not in the registry», exit 0, nothing changed.
- Order: mode, stop, plan, move, receipt, entry removed last. Signals to worker, collector, gate and reviewer groups
  require a fresh check that the recorded pid with the recorded start leads the group. An empty group or a live pid
  reused with a different start counts as stopped. With the leader gone, each live member is foreign if its UTC
  start precedes the leader's recorded UTC start, or if it starts after the recorded stop stamp rounded down to the
  second. When all live members are foreign the group is stopped without signals. A member starting in the
  stamp's second still needs other proof. An unconfirmed group lists the pid, start and command of each live member
  whose identity remains unconfirmed. The worker comes from the registry. The collector comes from
  `consumed/KEY-aN/collector.json`, which it writes with its readiness under `launch.lock` (so it is either seen by
  retire or starts after it and finds no entry or a retire plan); a lock in `reports/` without that record, and the
  gate named only there, count only when the process arguments name this root or the attempt's request file. The
  collector stops first, through `collectorStop` with SIGKILL and the verified pid and start (a lock replaced since
  the check refuses before any signal; its own cleanup would change `reports/`, and it launches no new gate), then the gates and reviewers of its checks (the collector passes its started file
  `consumed/KEY-aN/collections/<id>.json` as `MONO_REVIEW_PROCESSES_FILE`; the review records pid, start and group of
  each reviewer there under a lock that a later reviewer reclaims from a dead holder by pid and start, and only then
  releases it with a token, as the collector releases its gate. After role close and SIGKILL, the review waits up
  to two seconds for the group to have no live members, ignoring zombies. An empty observation adds
  `stoppedAt` (ISO UTC) and `stoppedEpoch` (UTC milliseconds) to the matching registration under the same lock.
  A live member or unreadable table leaves the stop stamp absent), host checks
  through `stopHostGroup`, then the worker; passes repeat until none is live. An unconfirmed identity, or a process
  still alive after the wait, gives «снятие не завершено» with its name and exit 2; the registry entry, reports,
  `attempts.json`, plan, archive and receipt are unchanged (process logs may show the stop) and a repeat finishes,
  counting dead processes as stopped.
- The plan `consumed/KEY-aN/retire-plan.json` holds the checked mode result and the full move list before the
  first move. A repeat reads it, reclaims the dead retire run's locks (written complete, with a start identity and
  a group of their own; a dead reclaimer's marker is cleared) and finishes the rest without checking the mode again.
  A move never removes what appears at its source path later: across volumes the source is first renamed to a
  staging name of the attempt; a file found again there stays and the receipt names it. After the receipt come the
  ledger line, `completedAt` and the entry removal; a repeat that finds the receipt only finishes those. Until the
  plan has `completedAt`, or once the receipt exists, resume and deploy of that attempt refuse.
- The archive `consumed/KEY-aN/retired/` is outside worker grants: `entry.json` (instead of `workers.json.bak-*`
  copies), `reports/` and `fallback/` (from `<worktree>/.orchestrator/`). Files and folders `KEY-…` move when every
  attempt token (a word `a<number>`) equals N, or there is none and the report inside names this issue and attempt;
  the others stay and are named. The receipt `consumed/KEY-aN/retired.json` keeps mode, time, what was stopped,
  moved and left, the deploy head and run, the repair key and the closeout link. `attempts.json` and `logs/` stay;
  the ledger gets one `RETIRED` line; the command prints one line.

Deploy merges a managed Issue (its key in `attempts.json`) only when the request carries `workerAttempt` equal to
the registered attempt, the attempt is neither retired nor in an unfinished plan, and its confirmed green Ship
(`confirmedShip`) is on this head with the matching PR/certificate, rechecked right before
`gh pr merge` (serialized on GitHub via `--match-head-commit` and branch protection, without holding `launch.lock`); otherwise the PR stays open. A request
after the merge (`waiting-validation`, a backfill) and a manual PR without attempts merge as before.

## Roles and Decisions

| Role | Responsibility and decision boundary |
| --- | --- |
| Owner | Product scope, slicing, design, acceptance of risk, package/start approval and the product deploy block |
| Orchestrator | One control session per product; prepares short task packages directly for clear ideas (or invokes stage skills on a gap), dispatches, monitors, answers technical questions, writes and reads back its [delivery Issue records](skills/orchestrate/references/delivery.md#барьеры-записей-и-коллектор), and runs deploy; never absorbs code/preflight/ship |
| Delivery worker | One Issue/worktree/context; execute code, local readiness and ship in order; report evidence; write and read back its own Issue comments and statuses through Linear MCP; no other Linear writes, sub-workers, session management or owner questions in AFK mode |
| Second Voice | Optional independent check on request or for contested decisions |
| Code reviewer and checker | Read-only review round by [role:code-review](references/model-policy.md#roles) and [role:code-review-checker](references/model-policy.md#roles) with two families by default. The checker rechecks risky P0/P1 findings and urgent managed on-demand bot remarks on either path |
| PR reviewers and CI | Evaluate the actual PR head; findings and check results become inputs to ship |

Record technical decisions as “Decided independently” in owner-facing reporting. Ask about scope, slicing, risk acceptance and design with prepared options and a recommendation; show design choices visually. Do not ask questions whose answer is already in the repository, Linear or config. The worker sends a blocked question and recommendation through its report to the orchestrator. When the owner has said to work without him, the orchestrator decides technical and reversible questions itself with «Решил сам:», sends owner questions as non-blocking messages, never a question window, and keeps working.

The orchestrator uses the owner-selected launch model and reports its authoritative identity or «не удалось определить», without a policy verdict; product overrides for this role remain refused. Second Voice defaults to the other family for the current host. The configured route can use either family. Resolve other role defaults from [the roles table](references/model-policy.md#roles) plus validated product `models` overrides, never helper defaults. Risk has four classes: `tiny`, `standard`, `deep`, `risky`; use the higher approved/final-diff class. Risk controls review depth and artifact needs, while a complex worker is an explicit orchestrator launch decision with a recorded reason. Preserve model/effort provenance; missing authoritative runtime data means unverified, not compliant. Policy changes govern new launches after installation, without rewriting historical records; role models change only between waves, never while attempts are live.

Owner decision dates for the policy roles: `orchestrator` 2026-10-13; `scout`
2026-10-17; `code-review` 2026-11-01; `second-voice`, `second-voice-alt`,
`worker-default`, `worker-complex`, `worker-claude`, `idea-helper` and
`code-review-checker` 2026-11-27; `qa` and `autoreview` undated.

Mono pilots product `models` overrides in [config](.agents/mono-workflow.config.json): [role:second-voice](references/model-policy.md#roles) reviews packages and decisions (Project, PRD, Tech Spec, Issues); [role:code-review](references/model-policy.md#roles) reviews code before the PR, with [role:code-review-checker](references/model-policy.md#roles) for P0/P1 of a `risky` task, urgent PR remarks from any bot in a managed Greptile on-demand attempt or escalated by `remark-check`, and serious PR remarks named in a task change, on either path. Each role resolves independently from the policy table and product overrides. A Codex worker and code reviewer of one family are allowed and reported. Remove `models` to roll back.

In orchestrated mode, select the worker transport from the pinned product settings. The managed Codex CLI and Claude Code transports support one resumable worker session per Issue. The registry, mailbox and append-only ledger support recovery; write only observed events with their actual recording times. Start the installed watcher as a tracked background process after every session restart, before launching or resuming workers. Observe its stdout continuously for the whole wave (`persistent: true` or equivalent); periodic wakeups require a recorded degradation. No-change wakeups, including inspected false alarms and already-consumed reports, produce no owner message or routine ledger entry; actual monitoring recovery and healing remain recorded. A silent live writer with unfinished Codex/Claude commands defers stall using a fixed 60-minute best-effort diagnostic from first watcher observation (reset on watcher restart; observation and bounded scanning can affect timing), then emits one `EVENT:long-command` for progress inspection without killing the command. A live writer with no real progress (reconnection/retry errors do not count as progress) for 60 awake minutes (`hangSec`, default 3600) also emits one advisory `EVENT:long-command` without sending any signal (the watcher never kills live work on a timer). Before `EVENT:dead`, the watcher checks for a finished turn (emitting `EVENT:completed-without-report` when no correlated report or decision wait exists), correlated report, decision wait, or process-bound `stopRequested` marker (`scripts/orchestrator/stop.mjs` and `retire.mjs` stamp and read back `stopRequested` before signalling; `resume.mjs` clears it) and never auto-restarts workers or repeats unchanged states. Missing writer evidence, dead workers and protocol wait deadlines retain priority. It reports each changed phase file, repeats `parked` and `green` for a stopped or ship-green attempt until a reaction, and writes `watcher.json` every tick; launches require a fresh pulse and the same live process, refusing without spending an attempt. Refused launches and resumes can retry when their cause is resolved; a launch registers its attempt at the real spawn boundary and keeps it even if process creation fails; a resume drops its task change when no process started. Losing the session and watcher together during running work needs supervision from the surrounding environment. Dispatch prepares the evidence directory and registered launch pins. `scripts/orchestrator/control.mjs` transitions `control.json` between `active` (`resume`), `draining` (`pause`), `idle` and `halt` (`stop`) with atomic read-back; `scripts/orchestrator/wait.mjs` (`open`, `close`, `extend`, `run`, `events`, `until`) gives every orchestrator wait (`helper`, `agent`, `ci`, `qa`, `live-run`, or any custom type) a generous awake-clock deadline in `waits.json` and append-only sequenced `events.jsonl` so no wait hangs endlessly and no event is lost across watcher re-arms (`watch-workers.mjs` emits `EVENT:deadline` instead of `stall`, excludes Mac sleep from all deadlines/progress/idle windows via `scripts/qa-sleep.mjs`, emits one `EVENT:wake` with interval, reason, `pmset -g batt` battery/charging status, and crashed workers after wake when work is in flight, checks PRs merged in the last 14 days every 10 awake minutes in persistent mode via `scripts/late-pr-remarks.mjs` against `late-remarks.json` emitting `EVENT:late-remark <repo> <pr> <id> version=<ver>` (capped per tick, `pending` -> `acked` per version via `late-pr-remarks.mjs ack --version`, pruning entries older than 14 days), and closes agent report waits only when the report ends with `<!-- mono:report-end -->`); `control.json.halt` stops new launches/resumes without interrupting running workers; persistent attempt limits bound retries. After compaction, recover orchestrator state from Linear, ledger.md, workers.json, and events.jsonl.

This repository delivers its own Issues on Codex, with `.agents/mono-workflow.config.json` set to `orchestration.transport: "codex-cli"`. `codex-cli` launches and resumes with `-c background_terminal_max_timeout=1800000` (30m) so a worker waits for `wait-round` or `ship-pr.mjs ready` in one plain foreground command (empty stdin, no wrappers or status polling) instead of waking the model on short command timeouts; changing or rolling back this window affects new launches and resumes only. For `agy-cli`, `--print-timeout` remains unbounded (`0s` default), launch and resume pass `--dangerously-skip-permissions` (matching `claude-cli` in headless `--print` mode, while `codex-cli` inherits host settings with no narrowing) so workers keep full host-supported permissions (`mcp(linear/*)`, `command(*)`, edits) on any machine without editing per-machine settings files, and the worker runs one plain `wait-round` or `ship-pr.mjs ready` and waits for its completion notification without polling.

The `claude-cli` transport runs a managed Claude Code session using `worker-claude` for ordinary attempts and `worker-complex` for complex attempts. It requires a native Anthropic route and positively confirmed subscription login, without provider keys or address overrides. Per-attempt settings bind file edits and shell writes to the approved grants, require the shell sandbox, use the product's shared MCP allowlist, and enable WebFetch, WebSearch and wildcard network access while keeping local binding disabled. GitHub login is fetched outside the sandbox and passed as a real environment variable. Base-branch refresh preserves the sandbox proxy settings when the transport supplies its managed-worker hint. A private per-attempt GitHub CLI configuration directory is prepared inside the grants and reused on resume; both stored streams redact the login. GitHub CLI credential files and their resolved targets are read-denied to shell and file tools; resume retains those protections. Internal temporary paths must remain within short pinned grants; ungranted system fallbacks are denied, so a worktree or other write grant inside one of them (such as `/private/tmp/claude-<uid>`) , in `~/.claude` or in a GitHub credential source is refused with its reason before the attempt is registered (MONO-577). Shell commands run in dontAsk mode, where Claude Code's own command check denies some harmless forms, such as a command followed by `echo "exit=$?"`, even inside the sandbox; no narrow allow rule fixes it without allowing each verifier's command prefix. The worker therefore never appends an exit-code echo, retries a denied command once as the needed command alone, verbatim, with anything appended or chained removed, and stops only on a second denial of a command the work needs, naming that command. Startup checks the pinned session and model, requires all matched MCP servers and Linear tools before registering a new attempt, and then waits for the first successful response. Startup refusal names any foreign or disconnected matched server. Missing optional servers are named in the launch record. Resume regenerates settings and retains the session, model and rights, refusing a live writer. Effort remains requested rather than observed. Start acknowledgement stops the worker; the orchestrator applies and reads back moves, then resumes the same session. Start handshake `wait` is refused. Review round waits (`wait-round`) run in the foreground under the raised Bash timeout ceiling and existing deadlines. Wait evidence binds session, attempt, current process instance and call ID; old calls cannot prove a resumed wait. The watcher uses log freshness, including command progress, and distinguishes completion without an attempt-correlated report from green/parked. Pre-PR review uses external collection on committed heads, without an in-worker pass; dispatch, launch record and ready certificate name both differences. Never print credential values: native session transcripts persist command output outside pack redaction. Live waits, expiry and collection are probed by the orchestrator at closeout.

Launch and resume derive the worktree-specific and common Git directories from the requested worktree, canonicalize them, and require the complete effective grant set to match the dispatch pin exactly. A regular checkout contributes one Git directory. Git environment overrides cannot redirect these reads or the capsule HEAD; worker environment settings remain intact. The evidence, installed skills and orchestrator paths remain guarded. Missing or extra pinned roots refuse launch. Compatible pack updates allow resume under [the versioning rule](references/install.md#compatibility); incompatible updates require a new attempt. Reports retain the task's original identity, and the watcher emits `phase-rejected` with the task and reason when a phase report differs.

Run `node --test scripts/worktree-sandbox.test.mjs` on the orchestrator host at deploy for the paired Git permission proof. It reports `deferred` inside a nested sandbox; outside one, missing Codex or sandbox startup failure fails the probe. This host check runs separately from the portable `verify.mjs` suite.

`scripts/housekeep.mjs` keeps `~/.mono-agent-workflow` bounded without blocking work under a single non-blocking `housekeep.lock` (storing PID + process start time, reclaimed if the start time differs or age exceeds 6 h; leftover `.trash.noindex/<old-run>` dirs are swept at startup under the lock). Every directory category obeys one universal rule: skip if any file inside (full depth) was modified within 7 days, if any running process has its cwd inside it (one `lsof -a -d cwd -Fn` scan per run), if active `workers.json`/`current.json`/PIDs reference it, or if any git repo at any depth (skipping `node_modules`/`.git`) has uncommitted changes. Retired/closed attempts are matched by both issue and attempt number. It removes only regenerable copies, caches, build outputs, `codex-home` clones, stale root `*.log`/`*.sh`/`*.txt` files in `hostcheck*` directories, clean merged `verify-wt/` worktrees (strict `origin/main` ancestors with only ignored `node_modules`/build dirs, via `git worktree remove` without `prune`), and empty `workbench-probes/` folders. Right before each target it re-checks state, full-depth 7-day age, dirty git repos, and a symlink-free resolved parent under `~/.mono-agent-workflow`, atomically renames into `.trash.noindex/<run-id>/`, and deletes the trash. It never touches `releases/`, `control.json.pre-update-*`, `private/`, `models/`, `research/`, `backups/`, `archive/`, small evidence, or kept media (`.mp4`, `trace.zip`, screenshots, listed separately in `--dry-run`). It also drops `.metadata_never_index` in `~/.mono-agent-workflow` (while copy-creating scripts place disposable copies under `*.noindex`), unlinks only the `monotest/codex-home/auth.json` symlink without touching its target, and reports paths only for plain files matching token/PEM patterns. `scripts/orchestrator/retire.mjs` launches it in lightweight `--retire-attempt` mode for that exact `(issue, attempt)` only (with a non-throwing spawn `error` handler), and `scripts/watch-workers.mjs` launches the full nice-19 walk once per 24 awake hours (`housekeep.log`). Verified by `scripts/housekeep.test.mjs`.

### Choosing the delivery worker

Mono reads the worker's settings from the Issue's immutable base commit.
An explicit `orchestration.transport` in the main product settings takes
precedence when it agrees with any explicit family for the attempted role.
If the settings conflict, Mono stops the new attempt and names the role,
model and transport. Without an explicit transport, the role's selected family chooses
`codex-cli` for GPT or `claude-cli` for Claude. An ordinary attempt consults
`worker-default`, while a complex attempt consults `worker-complex` and
requires a recorded reason. With neither setting, Mono uses `codex-cli`.
Older `worker-claude` overrides still supply a model for the Claude transport.
On a compatible route Mono uses configured effort when present and the role's
default otherwise.

An attempt keeps its recorded transport and pins when the product settings
change. Before registration, Mono checks the selected transport's model
and login requirements. Claude workers require a native Anthropic route.
Codex workers may use their existing provider configuration.
[Dispatch and launch](skills/orchestrate/references/dispatch.md#транспорты-и-модели-исполнителей).

Both workers deliver one approved Issue to a green PR through the same gates,
certificates, review rounds and Linear writes. Five differences are worth knowing
before choosing Claude Code:

| Difference | Codex | Claude Code |
| --- | --- | --- |
| Start confirmation | Waits in place for the orchestrator's read-back under `handshake: wait`, or exits and resumes | Always stops after writing its gate acknowledgement; the orchestrator applies and reads back the moves, then resumes the same session. `wait` is refused |
| Subscription | Its own provider subscription | Shared with the orchestrator, so an exhausted subscription stops both. A named limitation, not a defect |
| CLIs on the collector host | Codex and Claude, both logged in by subscription | The same: the review pair spans both families |
| Linear for its own records | The logged-in `linear` server. Older attempts retain their recorded path | The matched `linear` server or claude.ai connection; reads of its Issue, comments and statuses plus `PostComment`/`EditComment`/`UpdateIssue` |
| MCP servers | The product's allowlist from BASE, pinned per attempt. Launch and resume check which servers the worker will see and disable enabled servers outside the list for that run | The same pinned list, resolved against Claude definitions and claude.ai connector addresses. Launch names differences from Codex |

Review rounds still wait in place on both workers, and a missing
mandatory capability is a refused launch rather than a disclosed difference. The
chosen worker's differences appear in the launch record and in the ready certificate,
never silently.

A worked example, this repository's own acceptance window:

1. **Select.** The orchestrator pre-applies `"transport": "claude-cli"` under its
   recorded owner mandate, as a separate commit before the start gate, and lands that
   Issue. Every other byte of the config is unchanged.
2. **Check.** `node scripts/project-config.mjs --repo /path/to/product --check`
   passes on the merged tip; no pair record is needed, the launch checks model availability.
3. **Deliver.** The next Issue dispatched from that base runs on the managed Claude
   Code worker: its acknowledgement stops the worker, the orchestrator applies the
   lifecycle move and resumes the same session, each review round waits in the foreground
   for its result, and the single review before the PR is an external collection on
   the committed head.
4. **Return.** The returning Issue carries the reverse pre-application,
   `"transport": "codex-cli"`, byte-identical otherwise. Its own worker is still
   Claude Code, because the worker comes from the immutable base and not from this
   diff.
5. **Confirm.** After the merge the config check passes again and the next dispatch
   resolves a Codex worker.

Rolling the choice back is the same one setting in the other direction, with the same
boundary: running attempts keep their pins and finish on their original worker, while
new launches go to Codex. Installation requirements for each worker are in
[Project Policy](references/install.md#project-policy).

## Cost

A wave's cost is telemetry, not a gate. Wait mode avoids an exit/resume cycle; short uses one certifying collection and one combined start/ready comment. These are mechanisms, not a measured savings claim; worker reading inputs and corpus bytes must not grow. Read the **Wave Cost** line in orchestrator status; project updates carry only a short product-level conclusion. The installed `wave-cost.mjs` calculates the figures from reports, logs, review receipts and ledger:

- Dispatch-to-green-PR and dispatch-to-merge elapsed time, independently selected from the `mono-deliver` report's top-level fields first, legacy `mono-ship` reports next, then ledger events. A green PR and a recorded merge are separate events: merge time never comes from delivery completion.
- Review rounds from `mono-deliver.review_rounds` (including zero), falling back to legacy `mono-ship` forms. Invalid or missing values fall through; source fields identify the selected report or event. Only `green_at` proves green in a delivery report; legacy ship completion/report timestamps remain supported.
- All measurable token use across worker turns and attempts (`turn.completed` for Codex, `result.usage` for Claude Code; cache creation and reads are included in normalized input), including parked and failed attempts, plus review and orchestrator use where available; worker use is a diagnostic subtotal.
- Review cost from the `gate-review-v3` receipts in `<evidenceRoot>/history/` whose pins file belongs to the Issue (`--evidence-root`, by default the product's evidence folder): completed rounds, each counted once although later and reused receipts repeat it, runs that ended `not-reviewed`, and the tokens of every review call with measured coverage. Irregular files and other Issues' receipts are skipped. An Issue without such receipts keeps the legacy scan of helper output in worker logs and its cost line. Final reports are selected by stage and Issue; retired registry entries and intermediate phase reports are excluded.
- Actual pack bytes read, review rounds, model and effort.
- Explicit unavailable components with reasons; never estimates presented as measurements.

### Reviewer comparison bench

The experimental comparison tooling has been retired. Production reviewer selection follows the [model policy](references/model-policy.md#roles).

### Review rounds

The preflight and ship gates accept only a `gate-review-v3` receipt for the exact
head and merge-base: review `clean` or `clean-with-successors` and the worker's
verification exit 0 on that head (`workerVerification`), or with host
verification the collection's own run exit 0 on that head; receipts of older
attempts keep their sandbox verification. Rounds are counted from receipts per task
attempt, and the same head reuses its round.
`not-reviewed` spends nothing (two in a row on a head park `blocked`: an
`environment` pair is retried with `reviewRetry` after restoring the host, a
`review` pair is fixed (a code fix is a new head) or retried the same way; a retry is
never a task change), a task change continues the record (on the
strict path it keeps the count and the fast path gets one round on the changed
task), and main merged into the branch continues it with the same
count (main's own files stay out of the delta; a file both the task and the merged main
changed reads all the task's changes against the new base plus the undoing of its earlier
edits: lines it added that are gone, lines it removed that are back). A new attempt on the same branch with the
same risk carries the last record's findings and reviewed head with a fresh count (its
rounds are never reused). Round 1 reads the whole change;
later rounds read the fixes and open findings. Findings the checker merged under one
`mergeKey` on the same head count once at their heaviest weight in the gate's open
list and successor lines, while a closed member never closes an open one. The
host-run evidence snapshot covers this attempt's control files. Each settlement
holds `launch.lock`, checks the marker and rereads the contract and retries.
The next opening settles retired attempts whose groups have ended. For control files,
a resume writing one waits for every host run and, with a retry, for the
attempt's round in flight. Hard limit, no exceptions: 2 strict rounds, then 1
recheck-only pass (`recheck-only`, cannot open new blockers), then merge; every
remaining or new item moves to required successors and the ready work proceeds
through Ship and Deploy. Failed checks and open owner remarks within the cap
still hold landing.
Refusals are receipts too and reach the worker as a `gate preflight: fail:`
line. With pin `screenCheck` the attempt's first round waits for the host's
screen check of the same head; waiting and mismatches spend no round. The optional
`liveRun` pin lets the first round proceed while the orchestrator runs the
scenario on the host. Ship requires the recorded result on the same head. Review roles run without waiting on `host-slots`. Host verification uses a pool under `host-slots/verification`.
`MONO_HOST_RUN_SLOTS` overrides an explicit `MONO_HOST_SLOTS` or the default of
one slot per four available cores, rounded down with a minimum of one (4 on 18 cores),
reclaiming dead owners; its wait is outside the gate's stuck ceiling, Ctrl-C
ends it without launching, and a stopped gate ends its host-verification group before releasing. The orchestrator approves nothing between rounds and after merge the task's Linear writer files all `must-file` entries in Triage as one Issue per PR (serious findings first, each row keeping its finding key and place): [review rounds](skills/orchestrate/references/delivery.md#круги-ревью-и-доработка),
worker [round rule](references/review-admission.md).

### Host verification

Some product verification cannot run in the worker's Codex sandbox: Mono's own
`node scripts/verify.mjs` needs the system `ps` to read the process table. Such a product sets
`orchestration.delivery.hostVerification: true` in its config. Dispatch reads it
from BASE and pins it for the attempt (`hostVerification` in the launch pins;
the dispatch adds a «Проверка на хосте» block), so neither the worker's branch
nor its round request can switch it.

Mono on macOS checks the draft PR's `validate.yml` run for the exact head and
pinned branch targeting main. GitHub tests the proposed merge with main.
With the standard command and unchanged workflow,
verification plan, CI waiter and sandbox implementation and test against the
pinned and review bases, a green run plus focused macOS tests passes verification.
The receipt records the CI run ID and actual host arguments. The installed pack
tests real Seatbelt isolation separately because macOS denies nested sandboxes.
A red or still pending run after ten minutes spends no round. Missing CI evidence
or changed validation files fall back to the full command. Release attempts
require a full pass per head and base, reusable within that attempt. Other
products keep their pinned command.

The host runs the chosen checks in an OS write sandbox in a clean checkout of
exactly the request's committed head,
a fresh repository at `<evidenceRoot>/verification/<collectionId>.checkout`,
outside every worker grant, that reads the head's objects from the worker
repository but none of its configuration, hooks, filters or sparse patterns, so
the worker's working copy (including an uncommitted edit made and reverted
during the run) never feeds the result. The checkout holds only committed files
and the detached head, without branches or remotes: a product whose
verification needs untracked inputs such as `node_modules` installs them in its
command. The gate stops the run's process group as a whole when the command exits
and opens `<evidenceRoot>/verification/<collectionId>.log` for inherited output before launch.
The checkout is removed
once the group is confirmed stopped (otherwise recovery removes it). While it runs, a
`<collectionId>.running` marker beside the log holds the evidence snapshot
taken before the run and the group, registered before the command is released:
the marker and its receipts are matched by collection ID and attempt pins. If
the gate dies mid-run, its collector confirms the group stopped, removes the
checkout, settles the evidence against the snapshot and quarantines receipts
of that collection before retrying. A group that may still be alive keeps the
round in flight.

Before reading receipts or control files, the collector checks the root's
host verification markers and records its active collection under
`launch.lock`. Sandboxed runs for different issues and heads proceed concurrently.
The same issue shares history and the same head shares its receipt shortcut.
Conflicting collections wait through receipt reconciliation, including recovery
of a gate that may still be alive. Legacy root-wide markers remain exclusive.
Dispatch refuses to publish new pins while a host marker is open or unrecovered.
The watcher saves green Ship history after any open host marker settles and
then announces the green result. The first publication time on the head sets
the cutoff for late PR remarks, even when history was saved later.
Repeat the same `pr-publications.mjs reply` command after a rejected or interrupted
send. It can send again after an explicit GitHub rejection or a failure before
the POST ran. If the outcome is unknown, including older pending records, it
looks for the original marked reply even if the remark changed. The intent
stays pending until publication is confirmed.

The receipt records `verification {host: true, head, exitCode, log, tail}`
(the tail prefers failing lines); a host run counts only with `head` equal to
the reviewed head:

- exit 0: the review round runs as usual, and on the fast path a fixed head
  passes on this run instead of `workerVerification`;
- non-zero: no reviewer runs and no round is spent; the worker gets
  `verification failed on this head on the host (exit N)` with the log path and
  tail, fixes and requests again (the same head with the next collection number
  for a flaky run);
- if the head, base, worktree or protected evidence changes during the run,
  the collection fails its consistency check. The snapshot protects the attempt's
  controls, the issue's receipt history (including earlier attempts), the
  current head copy and review groups, and Greptile records. Settlement restores
  changed receipts and modes and quarantines new receipts within this scope.
  Earlier markers keep their recorded scope. If evidence or
  the marker is inaccessible, the live gate restores what it can from its
  original snapshot and leaves the marker open for recovery. Other collections
  wait until marker access is restored and settlement finishes.

When checking a pinned collection, Preflight and Ship read the result from
that collection's receipt history. They can cite the mutable head copy when it
matches the history receipt canonically. A head copy alone cannot establish a
result.

A single judge (`judgeHeadVerification` in `scripts/gate.mjs`) decides head
verification for every reader (`collector.mjs`, collection, fast path, gates,
history helpers `releasePass`/`lateFixReceipt`,
`task-change.mjs`, and recovery). `verification` always carries `command` and
`args`. In attempts with a `ciVerification` pin (`orchestration.delivery.ciVerification`),
`verification` also records `source`: `host`, `ci` (with `ci: { check, head, runId }`),
or `worker`. On a CI-pinned attempt without `hostVerification`, the worker skips
pre-request full verification and sends `workerVerification` only after a
collector fallback refusal records `consumed/<KEY>-a<N>/ci-fallback/<head>.json`
for that exact head (via a new round request on the same head); without a
`ciVerification` pin, receipts omit `source` and keep their prior verdicts.
When `ciVerification` is pinned, `collector.mjs` and `gate.mjs` skip any
sequential pre-collection CI wait or host-run reservation for every repository
(including CI-fix pushes): `gate.mjs` starts single-pass `code-review`
immediately in parallel with `watchPinnedCiCheck` (3-second poll interval
for the first 2 awake minutes and first 2 workflow-registration retries, then
30-second awake-time poll interval, `CI_EVENT_FAST_POLL_MS` / `CI_EVENT_POLL_MS`)
on the latest GitHub check-run for the requested head
(`source: "ci"`), logging `ci wait start <sha>` and `ci wait end <sha> <outcome>`
to the collector log for `measure.mjs`.
For Mono `scripts/verify.mjs` (`validate`), it verifies exact `head^{tree}` on
`push` runs and accepts `pull_request` merge commits whose parents are `head` and
a base-branch commit; for other repositories it verifies matching `head_sha` and
workflow run metadata without requiring Mono's `verify.mjs` log line. It never
trusts a stale cached `ci-verified` over a newer red re-run, re-reads the latest
check runs for the exact head SHA after review completes before accepting in every
mode (using the latest conclusion per check name so a failing or pending rerun on
the same SHA overrides an earlier green run), aborts review immediately on a
stale/moved PR head without spending a round, keeps waiting when CI responses are
absent or temporarily unavailable, and preserves running/finished review findings
and `reviewGroupStore` on red CI (`spent: false`) so the worker fixes CI and
review findings in one turn. Between rounds of the same base and contract,
`code-review.mjs` reuses the reviewer session (`codex exec resume` /
`claude --resume`) with a delta-only prompt and transparent fallback to fresh on
resume failure, raises `GROUP_DIFF_BYTES` to `700_000` and `GROUP_CONCURRENCY`
to `8`, drops the serial `code-review-checker` pass, and batches diff/GraphQL
reads. `ship-pr.mjs check` records structured remark dispositions directly
without a third `remark-check` LLM pass.

The worker runs focused checks, reports the full verification as deferred to the
round and requests without `workerVerification`; it never parks for it.

The verification command receives a copy of the environment with the live
orchestrator's state paths, review process journal, slot wait file and attempt
identity removed. The collector and reviewers still use their own paths.
Mono's `scripts/verify.mjs` applies the same filter to its steps so they also
run in isolation under older gates. It gives those steps a private host slot
directory and honors the configured parallelism.

The command and its descendants can write to the checkout, the run's private
temporary directory (`TMPDIR`, `TMP`, `TEMP`), `/dev/null` and `/dev/tty`.
By default (`orchestration.delivery.hostVerificationDarwinUserTemp: false`, C11=A),
the gate creates a short private subtree of `/private/tmp` on macOS or `/tmp`
on Linux so Mono self-verification stays on the working Mac outside APFS volumes
and the Claude probe fits the transport's path limit. Nested gate tests create
their temporary directories inside that subtree. On macOS in this mode,
`sandbox-exec` also allows the Xcode Git wrapper's cache files matching
`^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[^/]+)?$` and limits hard-link
sources to the writable directories.

Products that build Swift or Xcode artifacts on macOS opt into user temp isolation
via `orchestration.delivery.hostVerificationDarwinUserTemp: true` on BASE (pinned
at dispatch and carried on release checks). In that mode, the gate mounts a
sparse APFS image with `/usr/bin/hdiutil` under a `.mvXXXXXX` mount in the
root-owned sticky directory `/Users/Shared` (serialized per user by a descriptor
lock on `~/.mono-agent-workflow/verification-disk-queue` with a 15-minute wait
after verifying free space `MIN_VOLUME_FREE_BYTES`, and linking `.TemporaryItems`
to `t/.ti` inside the writable temp subtree), then keeps that per-slot APFS image
and Git checkout warm under `<evidenceRoot>/verification/warm/` between runs so
subsequent rounds reuse the mounted volume without fresh `git init` or fresh DMG
creation, wiping `t/`, sanitizing `.git`, and running `git clean -ffdx` with an
explicit per-toolchain keep-list of self-invalidating build caches (`.build/`,
`node_modules/`, `.gradle/`, `target/`, etc.) so stale ignored outputs such as
`dist/` never leak across heads. Host verification runs in parallel with model review (aborting review
fast on host failure without spending a round), and unrelated attempts in the
same product dispatch and collect concurrently without product-wide
`hostRunsInProgress` freezes. Dispatch, launch and resume still reject worker
write grants overlapping any `.mvXXXXXX` mount, its descendants or its ancestors,
including `/System/Volumes/Data` spellings. Before launch, the gate reads
`/usr/bin/getconf DARWIN_USER_TEMP_DIR`, requires a directory owned by the current
user at `/private/var/folders/<id>/<id>/T` disjoint from every protected root,
source repository, Git directory and evidence root, allows writes there while
confining hard links to the checkout and private `t` subtree on the APFS volume,
and caches successful sandbox probes once per OS boot (`sandbox-probe.json`)
instead of probing twice per run. Explicit cleanup (`releaseWarmVerificationVolumes`)
and interrupted-run recovery detach the matching image by resolved image path
(with 30×2s retries on busy devices) before deleting it. The system `/bin/ps` is
trusted to run outside Seatbelt.

Treat the user temporary directory as untrusted even after verification exits.
Review scratch, owner checks and the Codex second voice use
`~/.mono-agent-workflow/decisions`; save fresh `--owner-comments` and
`--source-comments` files there on each start or retry. The pinned source export
uses `~/.mono-review-trees` so Claude can read it with its existing deny rules.
Keep both directories and permanent evidence outside every worker grant, including
implicit Codex `/private/tmp` grants on macOS and `agy-cli` grants (`~/.gemini`
and `ANTIGRAVITY_CLI_HOME`). `pack-install.mjs` maintains
`~/.mono-agent-workflow/product-catalogs.json` (and `pack-release.mjs verify` /
`runHostVerification` bootstrap a missing catalog with the same validation on
verification-only hosts); missing or damaged catalogs elsewhere fail
closed, `--root`/`--delivery-root`/`--products-root` outside the registered list
are rejected, and `workerGrants` reads active registries and all saved/retired
`dispatch/*/pins.json` across every catalog using macOS `/System/Volumes/Data`
device/inode path matching. The verification profile denies writes and hard links
under legacy `mono-review-`, `mono-owner-` and `mono-second-voice-` prefixes in
user temp and protects parent directories from rename so concurrent attempts from
earlier versions stay isolated.

For a PR remark resolved without a code change (U16), `ship-pr.mjs check --pins`
submits the proposal to the attempt's running collector rather than running the
checker inside the worker sandbox. The collector reads the PR and clean review
receipt, runs the pinned checker on the host with protected scratch and publishes
the current result in `evidenceRoot/remark-checks/<digest>.json`. Keep the
proposal and state file through Ship; both `ready` and `gate.mjs ship` verify
every bot disposition against the protected receipt and reject forged, stale or
changed inputs. Each new proposal supersedes the previous verdict immediately,
while pre-admission refusals preserve an earlier verdict. Since `ship-pr.mjs check`
now records structured remark dispositions directly, `collector.mjs` no longer
spawns the unused `collector-alive-worker.mjs` worker thread; `waitForRound` and
`watch-workers.mjs` keep using the lightweight collector process check and
ephemeral `collector-heartbeat.json` pulse.

On a macOS host outside the worker, run the pinned check and ready fixture with
`MONO_REQUIRE_WORKER_SANDBOX=1 node --test --test-name-pattern='bot P2.*\(standard\)' scripts/ship-fix.test.mjs`.

On Linux, `bwrap` uses a read-only root
and a read-only `/proc` in its PID namespace. The Linux path has yet to be verified
in a live delivery. Both tools use resolved paths. The gate probes the tool and
profile before releasing the command. An unavailable tool or rejected profile
fails verification before the command starts.

The log and marker, the rest of the evidence tree, the registry, the pack and
the other checkouts are read-only to the verification. The gate manages the
marker, process group, log and snapshot outside the sandbox. This boundary covers
filesystem writes. Host network access and system services remain outside its scope,
as do signal controls and filesystem read restrictions. Host verification is off
by default because the command still has access to other host state.

Install a release with this sandbox in a product only after its full
verification passes inside the sandbox. On macOS, a nested SwiftPM sandbox
can fail at `sandbox_apply` even during manifest loading. Inside the gate's
sandbox, pass `--disable-sandbox` to each SwiftPM invocation, including
`swift package --disable-sandbox dump-package`, `swift run --disable-sandbox`,
`swift build --disable-sandbox` and `swift test --disable-sandbox`. The gate
runs the configured command unchanged. Keep SwiftPM's defaults outside the gate.

Give `mktemp` a template under `TMPDIR`. Swift tests that create hard links
should read `ProcessInfo.processInfo.environment["TMPDIR"]` and put both files
in a fresh directory there. On macOS, `NSTemporaryDirectory()` and
`FileManager.default.temporaryDirectory` can return the shared user directory
even when the test process receives the gate's private `TMPDIR`.

#### Откат

Попытки двух видов ведут по-разному. Попытка, созданная выпуском MONO-926, требует сборщика из своего пакета, с поддержкой U16 и обновляемым признаком жизни. У попытки 0.75.x остаётся прежняя проверка замечаний, этих полей от неё не требуют. Сборщики 0.75.0 и кандидата 0.75.1 одинаковы: запрос U16 не обслужат и том U14 не снимут.

До отката проверки на машине этого выпуска останавливают, новых не начинают. Тома убирает только его код. Ворота снимают свой том при любом итоге. После гибели ворот это делает сборщик той же попытки по сохранённой записи. Том списанной попытки убирает следующая проверка на машине, поручение или запуск того же корня. Поэтому выпуск MONO-926 остаётся установленным, пока состояние не станет «чисто».

При продолжении попытки прежняя версия поднимает остановленный сборщик своим кодом. Нужный порядок код не гарантирует, его держит оркестратор. Продолжить попытку командой из её сохранённого пакета в Workbench нельзя: проверка сессии требует установленный пакет.

До отката оркестратор записывает папку пакета каждой незавершённой попытки и сверяет её фактическую версию и содержимое. После отката сверка повторяется. Установщик ждёт живых и неопределённых держателей, включая учитываемые сеансы Claude и Codex. Подтверждённо мёртвый исполнитель и его сборщик папку не удерживают. Папки нет: продолжать нельзя, нужна новая попытка. Папка попытки MONO-926 цела: сначала запускают сборщик из неё и сверяют в `collector.json` поддержку U16, папку пакета, pid и время старта. Признак жизни рядом с ним должен обновляться. Затем продолжают попытку и проверяют, что сборщик тот же.

Если поднялся прежний сборщик, запрос замечания получает отказ. Оркестратор убеждается, что круг ревью и проверка на машине не идут, и сверяет процесс с `collector.json`. Потом останавливает именно его, ждёт выхода и запускает нужный. Чужие сборщики не трогает.

Чисто, когда в `evidenceRoot` всех попыток нет незакрытых отметок проверки, образов и записей `.mount`, среди подключённых образов нет образов Mono, а в `/Users/Shared` нет папок `.mvXXXXXX` текущего пользователя. Пустую неподключённую папку без записи оркестратор снимает через `rmdir`, непустую или подключённую не трогает. Иначе откат не начинается. Одной команды для этого нет, установщик этого не проверяет: состояние сверяет оркестратор по всем продуктам, порядок записывается в HANDBOOK. После отката попытка выпуска MONO-926 снова может создать том, поэтому перед её закрытием сверка повторяется. Откат общий: остаток любого продукта его задерживает.

Шаги к этому тексту:

1. Папка пакета. До отката и после него для каждой незавершённой попытки:
   * Фактическая версия: `verify-pack-state.mjs version --pack-root …` печатает `VERSION` из папки. Она равна версии, записанной до отката. Команда `identity` для этого не годится: она сравнивает только `surfaceRevision` (`requireCompatiblePack` в `runtime.mjs`).
   * Содержимое: `verify-pack-state.mjs verify-tree --pack-root … --repo … --tag <тег>` вызывает `verifyTree` (`pack-tree.mjs`) и сверяет все файлы папки попытки с деревом её выпуска.
   * Держатели: `before-update --folder DIR` показывает незавершённые попытки, включая мёртвых исполнителей. Установщик сам ждёт живых и неопределённых (`refreshHolders` и проверка держателей в `pack-install.mjs`).
2. Сборщик, только для попыток MONO-926. До продолжения попытки: `node <пакет попытки>/scripts/orchestrator/collector.mjs start --root … --issue … --attempt …`. Затем `status` даёт `running-or-unverified`. В `consumed/<KEY>-a<N>/collector.json` стоят `remarkProtocol: 1`, папка пакета и те же `pid` и `procStart`. В `collector-alive.json` те же значения, счётчик меняется. После продолжения `collector.pid` тот же.
   Для попыток 0.75.x этот шаг не применяется: поля `remarkProtocol` их сборщик не пишет (в 0.75.0 запись `collector.json` при готовности сборщика, `orchestrator/collector.mjs`), проверка замечаний прежняя (команда `check` в `ship-pr.mjs` там же).
3. У попытки MONO-926 поднялся прежний сборщик: убедиться, что круг ревью и проверка на машине не идут, сверить pid, выполнить `collector.mjs stop`, дождаться `stopped`, повторить шаг 2.
4. «Чисто». Собрать `evidenceRoot` из `pins.json` всех попыток всех продуктов, включая списанные. В каждом `verification` нет `*.running`, `*.mount`, `*.sparseimage`, `*.checkout`. `hdiutil info -plist` не показывает образов из этих папок и точек `/Users/Shared/.mvXXXXXX`. В `/Users/Shared` нет `.mv??????` текущего пользователя.
5. Повторить шаг 4 прямо перед откатом и перед закрытием каждой попытки MONO-926 после отката. Остаток убирает код MONO-926: ворота (`runHostVerificationInSlot` в `gate.mjs`), сборщик той же попытки (`settleHostRun` в `orchestrator/collector.mjs`, `recoverHostRun` и `removeHostCheckout` в `review-rounds.mjs`), для списанной попытки следующая проверка, поручение или запуск (`settleRetiredHostRunsSync` в `review-rounds.mjs` и её вызовы в `prepareDispatch` из `orchestrator/dispatch.mjs` и `resumeWorker` из `orchestrator/launch.mjs`). `rm` и `detach` руками не делать.

Receipts keep the raw usage of every review call: Claude input excludes both cache counters, whereas Codex input includes cached input and has no cache-write counter. A call without usage stays null and counts as unmeasured, never as zero. Old receipts remain valid without usage metadata; those inputs remain unavailable for reproduction.

Count each attempt once: sum per-turn usage, or take the last event when a Codex log reports thread totals (its counters never decrease; `counting` shows which). Cached input is part of input, not another amount to add. An attempt without usage records is unavailable; an unfinished turn makes the attempt incomplete. A wave containing either has an incomplete total. Known completed-turn usage remains a partial subtotal, and absent attempt usage is null, never a measured zero. The static worker reading budget is a separate measure: one union of mandatory, conditional and nested readings, shared files counted once, bounded at **99,882 bytes** with bytes/4 shown as an approximation. The README and this handbook are outside the worker reading list. Explanatory rationale stays outside that list and adds no gates.

```bash
node '<pack-root>/scripts/wave-cost.mjs' <ISSUE-KEY>
node scripts/read-budget.mjs
node scripts/speed-report.mjs --root <orchestrator-state> --repo <owner/repo> --since <YYYY-MM-DD>
```

`scripts/speed-report.mjs` is a read-only weekly speed report (idea→package, task start→merged, merged PRs/day, and per-step breakdown with the 3 slowest steps against owner targets: 30 min idea→package, 30 min task, 50 PR/day); pass `--linear-json <file>` or set `LINEAR_API_KEY` to include un-dispatched Linear projects alongside local orchestrator snapshots.

`scripts/linear-sync.mjs` keeps Linear projects, issues, statuses, project updates (following `skills/deploy/references/project-update.md`, `skills/deploy/references/pack.md`, and `templates/project-update.md`), and dates current without `LINEAR_API_KEY` via an immutable per-record local product outbox (`<root>/reports/linear-outbox/<id>.json`, pre-created best-effort inside worker-writable `reports/` on attempt launch). Every wired caller (`orchestrator/launch.mjs`, `ship-pr.mjs ready`, `orchestrator/auto-merge.mjs` on direct PR merge, `deploy.mjs` on merge and confirmed `outcome`, `orchestrator/retire.mjs --mode cancel`, `pack-release.mjs publish` when pushed without an active release deploy, and `watch-workers.mjs` daily `reconcile` on `--reconcile-interval-sec`, default 86400 awake seconds) writes an immutable content-hashed file atomically with no network calls; identical pending content is deduplicated, different content writes a new file so an old `ack` never erases a newer confirmed record, unknown product root prints one ready `linear-sync:` instruction line, and write failures warn only without blocking work. `watch-workers.mjs` emits batched `EVENT:linear-sync <n> pending` immediately (at most once per 10 awake minutes for new records via `--linear-sync-interval-sec`) and reminds every awake hour (`--linear-sync-remind-sec`) while the outbox is non-empty; the orchestrator (on event and `resume`, or manual `mono:deliver`) runs `linear-sync.mjs pending --root <dir>` (sorted chronologically and grouped per issue with the latest active event and all group ids for one `ack`), applies updates via connected Linear MCP, and deletes confirmed records with `linear-sync.mjs ack --root <dir> --id <id...>`.

See [Учёт цены](skills/orchestrate/references/orchestration.md#учёт-цены) for inputs and unavailable-data handling. Compare improvements only against a recorded baseline and protocol; report insufficient evidence plainly.

Attempt launch and resume start the installed collector; `collector.mjs
start|stop|status --root DIR --issue KEY --attempt N` restarts or inspects it, and
it exits when the attempt leaves the registry. It refreshes a host-owned pulse
in `consumed/<KEY>-a<N>/collector-heartbeat.json` (ephemeral write without
`fsync`) every 10 seconds while running, skipping `launch.lock`,
`collection-running.json` rewrites, and history rescans on idle ticks.
`waitForRound` (`delivery-state.mjs wait-round`) runs quietly until the round
result is recorded, and exits non-zero with a reason if the collector is dead
more than 60 seconds awake past its last heartbeat (checking the collector
process itself and ignoring surviving child processes that cannot publish
results) or once awake wait time reaches
`waitRoundTimeoutSec` (`evidenceLimitSec` + pinned `ciVerification.waitSec`,
with machine sleep excluded via `qa-sleep.mjs`). Draft exit (`ship-pr.mjs ready`) checks the latest `HEAD` events once (`checkReadyChecks`)
without a second polling loop or Greptile wait. It admits the worker's round
request, runs the round and records its result; a request off the launch pins or
before the code report gets a `refused` result, a replaced request under an
admitted collectionId gets one attention line and no result. History restores
interrupted head receipts without a second review, including failed collections.
Incarnation/group checks refuse live or unverified locks; a live gate keeps its
round in flight. This removes the orchestrator turn before each round; measured
time savings still require comparable completed waves under the cost protocol.

### Simulator seats

`scripts/sim-seats.mjs` keeps one queue of simulator seats per machine in
`~/.mono-agent-workflow/sim-seats/` (`MONO_SIM_SEATS_DIR` overrides it), apart
from the host slots of review work. A check on a simulator gets a seat when its
product holds fewer seats than the product limit (the smallest `--seats` among
the product's live tickets, 1 by default) and the machine fewer than
`machine.json` `{seats, measured}` allows; a missing or invalid `machine.json`
is one seat with one warning. Waiters are served by request time; a waiter whose
product is full does not block another product. The queue and its journal are
one SQLite database, `sim-seats/seats.db` (built-in `node:sqlite`, WAL): every
transition is one `BEGIN IMMEDIATE` transaction that updates the tickets and
inserts its journal rows together, so an event is never lost, duplicated or
half written, and the database lock goes with a process that dies. There is no "no directory, no limit" mode: the first `hold` creates the
directory, and a directory that cannot be created or written is an error with
no seat. The host rule takes a seat before every mobile stand it raises
([Очередь на симулятор](skills/orchestrate/references/delivery.md#очередь-на-симулятор));
web and terminal checks never wait here.

`hold --config <product settings file>` is the host's form: the product is the id
dispatch pins (`orchestration.dispatch.product`, else the slug of `projectName`,
one shared function), its name in the waiting line is `projectName`, and its
seats are `qa.seats` through the settings reader (absent = 1). A web or terminal
recipe, an invalid `qa` block or a file without a product id is refused, and
`--config` never goes with `--product`, `--product-name` or `--seats`, which
stay for launches without a product config (the measurement, tests). A product
declares `qa.seats` only after installing the release with this rule and removes
it before rolling back to an earlier one, whose validator refuses the field.

```bash
node '<pack-root>/scripts/sim-seats.mjs' hold --config <file> | --product <slug> [--product-name <name>] [--seats <n>] \
  --kind screen-check|qa-pass|pinned|stand [--issue <KEY>] [--continuation <n>|auto] [--session <pid>] ...
node '<pack-root>/scripts/sim-seats.mjs' mark --ticket <id> --stand starting --attempt <id>
node '<pack-root>/scripts/sim-seats.mjs' mark --ticket <id> --stand ready --udid <udid> [--run <id>]
node '<pack-root>/scripts/sim-seats.mjs' mark --ticket <id> --check started|ended --udid <udid> --evidence <record>
node '<pack-root>/scripts/sim-seats.mjs' stopped --ticket <id> --evidence <file>
node '<pack-root>/scripts/sim-seats.mjs' end --ticket <id>
node '<pack-root>/scripts/sim-seats.mjs' verdict --ticket <id> --outcome passed|failed|paused|stand-failure [--id <id>]
node '<pack-root>/scripts/sim-seats.mjs' journal --jsonl
```

The ticket key tells a repeated delivery from a new pass: a screen check is
issue, attempt, head, `--collection` and the digest of the attempt's approved
design (read from `<root>/dispatch/<KEY>-a<N>/` beside its pins, so a mockup
refreshed on the same head is a new check); a QA pass issue, head, `--scope
task|project` and `--expectations`; a pinned version head, `--expectations`
and `--trial` (its issue is only a label); a `stand` launch `--issue` or `--label` and a
stable `--launch` id; each with `--continuation` (a continuation after a pause
is a new ticket with its own request time). `--continuation auto`, the host
rule's form, lets the queue number it: the event's ticket with the highest
continuation, or the next number once that ticket stopped without a final
verdict (`paused`, `stand-failure` or none), so a repeated event before or
after a pause is one ticket and a check with a final `passed` or `failed` is
not filed again (exit 6). The same key returns the same
ticket; a hold that filed an earlier request of a key reopened after
cancellation sees it closed. Before a grant a screen check must still match `collectionId` and head
of `consumed/<KEY>-a<N>/screen-check-request.json` under `--root` and its approved design, a QA pass
`tasks[<KEY>].head` of `<root>/qa/state.json`, a pinned head must exist in
`--repo`; otherwise the ticket is `abandoned`. A stale waiter is abandoned
before the grant, so it neither takes a seat nor lowers its product limit.

`hold` waits, prints `granted ticket=<id> ...` and exits; a keeper process
watches the orchestrator session (the nearest `claude` or `codex` ancestor, or
`--session`; the hold that announces the grant records its own session) and,
while the seat is held, records load and free memory every 30 s. Exit codes: 0 granted
or done, 3 already granted (another session's `hold` of the key announced it,
or the stand already started; do not start a stand), 4 already started (a later
`stand starting` of the ticket), 5 abandoned, 6 closed, 7 the stop is not
confirmed. The session that got the grant gets it again (exit 0) until `stand
starting`, so a `hold` that died before printing the grant loses nothing;
`stand starting` stays the one launch gate. A repeated `verdict` (the same
`--id`, or the same outcome without one) adds nothing. A session that exited
but is not reaped yet (state Z) counts as ended, and a ticket is granted only
while its session lives.

How a seat returns:

- before `stand starting`: `end`, or the death of the recorded session, cancels
  the ticket;
- after it: only `stopped` with evidence of this run's stop. Session death, the
  exit of `hold`, the keeper or the `qa.start` group, and `end` keep the seat;
  session death, `end` and refused evidence turn the ticket `awaiting-stop`
  with the reason until the stop is confirmed.

The evidence file is JSON `{ticket, run, udid, attempt, checks}` with each check
`true`:

- ready with a run id: `run` equal to `--run`, `udid`, `runFinished`, `resourcesGone`;
- ready without a run id: the run found afterwards and stopped by the recipe
  (`run`, `udid`, `runFinished`, `resourcesGone`), or `run: null`, `udid`,
  `groupStopped`, `portSilent`, `simulatorGone`, accepted only for a ticket with
  one product seat, never with several;
- broken between `starting` and `ready`: `attempt` equal to the start attempt,
  then either `run: null` with `noRunForAttempt` and `portFree` (the launch will
  not happen and left nothing) or this `run` with `runFinished` and
  `resourcesGone`.

The journal is append-only with UTC times; each event carries the revision of
its transaction and its place in it (`rev`, `n`), and `sim-seats.mjs journal
--jsonl` prints it as JSON lines in that order. Events: `requested`,
`granted` (with `waitMs` = granted − requested), `stand-starting`,
`stand-ready`, `check-started`/`check-ended`, `stand-stopped` (evidence, peak
load, least free memory), `verdict`, `cancelled`, `abandoned`. A check interval
is one `--evidence` record: `ended` needs its `started`, repeats add nothing.
Only the `check-*` intervals prove that checks ran at the same time. Closed
tickets older than 30 days shrink to key and outcome but stay, so an old key
never starts a stand again.

```bash
node '<pack-root>/scripts/sim-seats.mjs' status [--product <slug>]
node '<pack-root>/scripts/sim-seats.mjs' trial --seats <n> --until <ISO time with zone|+<n>s|m|h>
node '<pack-root>/scripts/sim-seats.mjs' summary --trial <id> [--json]
```

`status` prints one Russian line for the owner per waiting ticket, in the
machine's queue order (the position is in the one queue of the machine, also
under `--product`). The line names the task, the product's seats (named by
`projectName` under `--config`, else `--product-name`, default the slug) and the
machine's seats; the orchestrator copies the lines verbatim into the owner's
status («Очередь на симулятор»). When the product is
full it lists the product's holders, otherwise the machine is full and it lists
the machine's holders: «`APP-882` ждёт места для проверки на симуляторе: места
App 2 из 2 (`APP-884`, `APP-880`), машина 2 из 2; первая в очереди», «… места
App 0 из 2, машина 2 из 2 (`X-1`, `Y-1`); первая в очереди». Declared seats
that differ among the product's live tickets are added with the limit in force,
on its own line when nobody of the product waits.
A ticket whose stop is not confirmed has its own line with the run (or the start
attempt), the task and the time since when. A live trial adds a first line with
its seats and deadline. Without a database `status` prints nothing and creates
nothing. A pinned version without an issue is named by `--label`, else its head.

`trial` sets a temporary machine limit for a measurement: it prints
`trial=<id> seats=<n> until=<time> machine=<machine.json seats>` and holds the
limit while its own process lives and the deadline has not passed. The limit is
computed in every transaction from the trial record in `seats.db` (its process
with its start time, and the deadline): after the freshness checks and the
owner probe, on a clock read right at the grant decision. The owner's start
time must be readable and match, so a pid reused by any later process, the
caller included, is not the owner; a start already over at its first decision
is refused and leaves nothing. So a kill, a crash or the deadline
returns the machine to `machine.json` at the next transition without any
cleanup; a signal or the deadline also ends it tidily (`trial ended trial=<id>
reason=interrupted|deadline`). `machine.json` is never written. One trial at a
time; lowering the limit takes no seat away. The measurement files a `pinned`
hold per build with `--trial <id>`, so a repeated delivery is the same ticket and
three builds in modes 1/2/3 are nine tickets. The journal gets `trial-started`
and `trial-ended` (`deadline`, `interrupted` or `process-ended`), and each
`granted` carries the machine limit in force and the trial id.

`summary` reads one trial's journal: the trial's tickets are those whose
`requested` key names it. It reports the time from the common start (the first
request of the trial) to the last verdict that is not `paused`; the closed
`check-*` intervals, their overlap between different tickets and the most at
once (no `check-*` intervals: the overlap is `null` and not claimed); each
wait; the peak load and least free memory of the stops; the number of runs
(tickets that reached `stand-starting`) and the stand failures among them:
`stand-failure`, or a stop without any verdict. Only verdicts after the run's
`stand-starting` count, also for the number of verdicts and the last verdict. `failed` and `paused` are not
stand failures; `abandoned` and `cancelled` before a grant are not runs. `--json`
prints the whole summary with its `line`; without it only the line for the owner.
A ticket of the trial whose `granted` does not name the trial (it waited past
the trial's end) stays
in the counts, is left out of the mode's measurements and is named in
`outsideTrial` and the line. One check, or checks that only touch, is reported
as no overlap.
Review role times and 600 s timeouts come from the product side's results, not
from this summary.

## Plugin Installation

Use [Codex CLI 0.177.3 or later](references/install.md#compatibility) for the pack's default GPT model.

For Design, connect the selected Paper, Wonder or Figma tools in the stage session;
see [Design tool setup](references/install.md#design-tools-mono-319). Rebuild
stage-agent allowlists and start fresh sessions after changes.

### Install or update a release

Start with the installation instructions from the verified tag checkout.
With a QA recipe and `qa.beforeMerge` enabled, supply the release Issue key.
In tester mode `gate`, admission runs before replacing any place.
The Mono session installs each tagged release by plugin update in every place:
each Claude Code profile (`claude plugin marketplace update`, then
`claude plugin update`) and Codex (re-add the marketplace on `v<VERSION>`, then
`codex plugin add`). An optional separate Antigravity step (`--antigravity` or
`--antigravity-only`, outside the Claude/Codex transaction and Workbench launch
check) installs into `~/.gemini/config/plugins/mono` with `agy plugin install`
from a staged `git archive v<VERSION>` (skipped cleanly on machines without
`agy`), records tag and tree digest in `.mono-agy-install.json`, checks a fresh
`agy -p --no-server` session, and rolls back only its own verified copy on
failure. It compares every version cache with `git archive v<VERSION>` and
checks that a fresh `claude -p` and `codex exec` load the new version; restart
running sessions to load new rules. Exact commands and allowed service files:
[Plugin Updates](references/install.md#plugin-updates).

`scripts/pack-update.mjs` provides on-demand background pack updates via macOS
user-domain `launchd` (`gui/<uid>`, temporary `0600` plist inside
`<root>/workbench/updates/requests/<requestId>/`, `bootstrap` + `kickstart`
without `-k`, `KeepAlive.SuccessfulExit=false`, never `~/Library/LaunchAgents`,
no Terminal windows, no 20 s sleeps, no shared Codex warmup, no separate
`--check-admission` pass). It reuses `pack-install.mjs` serialization and crash
recovery without adding new locks or waiting on acks, allocates monotonic
sequences under the shared pointer lock, treats `EOPOPEN` as waiting/retry and
drains queued requests after any direct or detached install, validates
`--commit` for both `--repo` and `--source`, publishes installed releases into
`~/.mono-agent-workflow/releases/current.json` (restoring or removing
`current.json` on rollback), restarts only long-running watchers already running
before the install with their original argv (ignoring `--once`), cleans up only
agents recorded by the installer for the current run (never touching
`~/Library/LaunchAgents`), and installs Codex immediately through the
side-by-side release store (`current.json` + stable `mono-entry`, zero `codex`
CLI calls) on both background and direct updates once the store is active
(keeping deferral only as a fallback for the legacy plugin-cache path when the
store is unavailable). Also accessible via `pack-install.mjs --background`.
Verified by `scripts/pack-update.test.mjs` and `scripts/mono-1090.test.mjs`.

`scripts/pack-releases.mjs` manages side-by-side immutable Mono releases under
`~/.mono-agent-workflow/releases/<commit>/` with a single relative-path
`release-manifest.json`, one atomically replaced `current.json` pointer
(guarded by a monotonic sequence under a short exclusive pointer lock so late
older operations never overwrite a newer release), reversible `rollback` for new
launches, and one-time task/session version binding (`host + profile + product +
sessionId` plus `MONO_BOUND_PACK_ROOT` inheritance for children, helpers,
reviewers and resumes), coexisting alongside the legacy pointer format during
transition. Verified by `scripts/pack-releases.test.mjs`.

Plugin entrypoint versions (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`)
are decoupled from bundle `VERSION` (`scripts/validate-plugin.mjs`,
`scripts/pack-release.mjs`, `scripts/release-notes.mjs`). `scripts/codex-entry.mjs`
connects Codex CLI, Desktop/ChatGPT, and Linear workers to side-by-side releases
via `~/.mono-agent-workflow/releases/current.json` and `MONO_BOUND_PACK_ROOT`
without touching Codex plugin caches or restarting ChatGPT; explicit entrypoint
updates (`--update-entrypoint`) defer while ChatGPT runs. Verified by
`scripts/codex-entry.test.mjs`.

`scripts/host-entry.mjs` connects Claude profiles (`~/.claude`, `~/.claude-depot`,
custom profiles, preserving user and project scopes) and Antigravity
(`~/.gemini/config/plugins/mono-entry`) to side-by-side releases via
`~/.mono-agent-workflow/releases/current.json` and `MONO_BOUND_PACK_ROOT`,
replacing plugin rewrites and mandatory model `fresh` calls during normal
updates with local manifest/entrypoint verification (and refusing real `agy`
under a temporary `HOME`). `scripts/pack-tree.mjs` also tolerates Claude's
`.orphaned_at` file. Verified by `scripts/host-entry.test.mjs`.

For Workbench the [full installer](references/install.md#mono-in-linear-workbench)
`scripts/pack-install.mjs` handles holders, pauses and rollback. Run it even
if the plugin caches already match. Admission alone cannot close the release.
When `orchestration.delivery.releaseVerification` is `true` on the release commit,
`orchestration.delivery.ciVerification` is enabled on the release commit, any
unfinished attempt in `workers.json` carries a `ciVerification` pin, or release
verification was enabled on the previous published release (highest semver version below the tag with
`draft: false`), pack releases go through `scripts/pack-release.mjs` (`verify`
checks green full GitHub CI with repository/workflow provenance for the exact
same Git tree on `ciVerification.check` / `landing.validation.check` when
running Mono's `node scripts/verify.mjs`—failing closed on red or absent CI
without silently re-running the full suite, running host-only checks in parallel
outside the shared host slot queue, and supporting `--full` explicitly for
diagnostics—from any shell or Workbench chat, writing the shared CI+host
provenance record and phase timings to `landing/release-verification/<tree>.json`;
`publish` validates the green record and provenance, posts GitHub status
`mono/release-verification`, and pushes the tag), `.github/workflows/release.yml`
verifies `mono/release-verification` before creating the release page, and
`scripts/pack-install.mjs` requires both the matching record and green status
under lock right before replacing files, independent of `testerMode`. Its fake-CLI fixtures run with a
temporary HOME: `node --test scripts/deploy.test.mjs
node --test scripts/pack-install.test.mjs
node --test scripts/pack-release.test.mjs`; do not use owner profiles.

To try unreleased code without installation, launch Claude from the checkout with
`claude --plugin-dir "$PWD"`, or open `skills/<skill>/SKILL.md` from Codex in that
checkout. These sessions do not change the installed pack.

## Migrate From the Local Installer

Migration is one machine-wide installation shared by all products. The product
performing it installs a wave that ends with the approved migration release;
the owner authorizes the migration in that release task. The first migration release `v0.23.0` contains the former installer for rollback. Do not install intervening pack changes
between this migration and the project's final release.
After migration, the pack's deploy live pass uses [plugin installation proof](references/landing.md#plugin-installation-proof) and any other machine state blocks closeout.

1. **Halt launches in every product.** Each product's own orchestrator pauses
   dispatch/resume and keeps it paused through migration and installation
   verification. The installing orchestrator does not edit another product's
   configuration, control files or registry.
2. **Check each product's conditions.** In the installing product, all attempts
   in the wave must be landed and stopped under
   [wave installation](references/landing.md#install); retain their records until
   the wave is closed. Each **other** product's orchestrator confirms its current
   quiescence: `control.state` is `idle` and `workers.json` is empty. That
   orchestrator runs the existing read-only check and reports its result:

   ```bash
   node /path/to/current/mono/scripts/verify-pack-state.mjs quiescence --root /path/to/own/product-state
   ```

   A paused or unfinished attempt in another product prevents migration. Its
   own orchestrator finishes it or resolves it before confirming quiescence.
3. **Verify the released landing tip T.** From the main repository checkout,
   complete `landing-drain record/status/verify` under halt. The release task
   must have landed; HEAD must equal GitHub's current landing tip T, all recorded
   merges must be ancestors of T, and T's validation must pass. Confirm the tag
   `v<VERSION>` points to T. The main checkout verifies the tip and ancestry;
   the plugin installation source is the GitHub marketplace repository.
4. **Remove the exact legacy footprint and install the plugin in both tools.**
   In each skills root (`~/.claude/skills`, `~/.codex/skills`, and any additional
   root recorded by the legacy installation), remove only these eleven
   directories and two private paths:

   ```text
   mono-idea/        mono-handoff/    mono-issue/      mono-implement/
   mono-preflight/   mono-ship/       mono-deploy/     mono-orchestrate/
   mono-deliver/     mono-check/      mono-review/
   .mono-agent-workflow/
   .mono-agent-workflow.lock.json
   ```

   Preserve other skills and all
   product state. Do not use a wildcard deletion to remove an unexplained
   lookalike. The installing orchestrator registers the GitHub repository as
   the marketplace in both tools and installs using
   [Plugin Installation](#plugin-installation), with Codex pinned to `v<VERSION>`.
   Before any command that replaces a version folder, run `before-update` against
   that actual folder across **all** products, even for a same-version reinstall;
   keep launches halted and wait for any named attempts. Immediately after
   installation:

   Compare each tool's version cache with T's Git tree: paths, types, executable
   modes, content object hashes and symlink targets must match. Only extra service
   objects at these exact paths relative to the version-folder root are allowed:
   Codex directory `.git/` and regular file `.codex-marketplace-install.json`;
   Claude Code directory `.in_use/`. These tool-specific exceptions never exclude
   released files from comparison. The Codex file must be valid JSON with `revision`
   equal to the full tag commit; invalid JSON, absent/different revision or another
   object type fails. Every other extra, missing or changed object fails. Do not
   substitute clone proof.
   Follow
   [Plugin Updates](references/install.md#plugin-updates) for later releases.
5. **Verify installation before closing the wave.** Check every legacy skills
   root for any name beginning with `mono-`, plus the private directory and
   lockfile. The following read-only check fails and prints every remaining
   path; include all additional roots from step 4 in its arguments:

   ```bash
   python3 - "$HOME/.claude/skills" "$HOME/.codex/skills" <<'PY'
   import sys
   from pathlib import Path
   remaining = []
   for root in map(Path, sys.argv[1:]):
       if root.exists():
           remaining.extend(str(p) for p in root.iterdir()
                            if p.name.startswith('mono-') or p.name in
                            {'.mono-agent-workflow', '.mono-agent-workflow.lock.json'})
   for item in sorted(remaining):
       print(item)
   raise SystemExit(1 if remaining else 0)
   PY
   ```

   Locate both installed plugin folders with `claude plugin list --json` and
   the JSON output captured during the guarded Codex installation (add `--json`
   to its installation command). Run each installed folder's
   `scripts/verify-pack-state.mjs version`: both versions must equal `VERSION`
   at T, and the version tag must resolve to T. Accept that proof only with
   matching cache-tree comparisons from step 4. A leftover copy or mismatch
   blocks wave close, releasing launch halts and starting tasks from the new
   installation. The installing orchestrator records any mismatch, corrects
   the source and repeats the full verification of both tools before continuing.
   Restart the orchestrator sessions and their collector and
   watcher from the plugin, preserving the launch halts; each other product's
   own orchestrator reads this section, confirms its plugin paths and unchanged
   product policy/state, and starts a skill from the plugin. Start a plugin skill
   in each tool with a read-only project-config check: use `/mono:check project-config` in Claude Code; in Codex, run `/skills`, select the Mono `check` skill and request `project-config`. This checks the repository configuration without changing files or Linear state.
6. **Close the wave, then resume launches.** The installing orchestrator runs
   `landing-drain close` from the installed plugin only after both tools' proof
   and the no-old-copies check pass. It records each task's delivery proof,
   closes its Issues and retires its attempts through the deploy owner. Each
   product's own orchestrator then removes its launch halt; other products'
   state is never edited by the installing orchestrator.

If migration stops after removing legacy copies, keep launches halted. The
release's rollback is to reinstall with the legacy installer from the main
repository checkout set to the **first migration release commit**, resolved from tag `v0.23.0`, where it
still exists: the installer requires a Git checkout, so do not run it from the
plugin cache. Restore the previous
`workflows.deploy` value through its config owner. Restart sessions and verify
that installation before resuming. The other product's config and state remain
its own orchestrator's responsibility.

## Deploy targets

The product session owns `.agents/mono-workflow.config.json`. Configure `deploy`
as `{ "targets": [...] }`; without a block Deploy still merges after the same
pre-merge gates and closes «выкатили, не проверено» with the reason that the
product has no deploy settings, no version proof and no project update; an
invalid block refuses. Targets: `vercel` has paths,
domain, team (Vercel team ID, never a slug), check; `local` has paths, command, check; `pack` has only kind;
`none` has paths/reason. Unknown fields and a sixth field fail. Paths are root
relative * / ** globs; omitted means all files. See the [web](skills/deploy/references/web.md),
[local](skills/deploy/references/local.md) and [pack](skills/deploy/references/pack.md)
recipes. A verified pack release publishes project updates for the Issues it delivered.
Each block needs owner yes in its own product session. Web paths cover
the product's ignore-build list and mobile uses none. Mono's exact block is
`{"targets":[{"kind":"pack"}]}`. Product sessions write their own blocks; Mono
only reads other products' blocks. Block examples:

- web: `{"targets":[{"kind":"vercel","paths":["src/**"],"domain":"app.example.com","team":"team_id","check":"node scripts/smoke.mjs"}]}`;
- local: `{"targets":[{"kind":"local","paths":["src/**"],"command":"node scripts/local.mjs","check":"node scripts/health.mjs"}]}`.

The local `command` is the product's own script with three subcommands:
`install <commit>`, `restore <commit>` and `status`. `install` saves the prior
build BEFORE changing any file; when it cannot save it, it refuses and the
install stops before files are replaced. `status` prints JSON with `copyCommit`,
`processCommit`, `startedAt` (ISO or epoch milliseconds) and the booleans
`installing` and `restoring`. Deploy then requires both the copy and the running
process to contain the merge, with the process started after the install intent.
When `orchestration.delivery.releaseVerification` is enabled, `deploy.mjs local`
verifies the exact commit passed to `install` on the host before starting the
`install` intent (outside its 600-second deadline) or reuses a matching green
`landing/release-verification/<tree>.json` record for the commit's
`orchestration.dispatch.verification`; without a valid green record `install` is
not invoked and Deploy stops with the reason. The recipe must install the passed
commit; if `copyCommit` and `processCommit` report a later commit without its
own green record (or disagree), Deploy restores the saved build and stops with
the reason, and `outcome` never yields «выкатили и проверили» without a valid
record.
`deploy.mjs merge` locks the run and rereads PR, head, checks, remarks, QA and
landing before merging, and records the previous deployment; `qa.beforeMerge`
(on by default) with a recipe needs the host tester's pass on the same head; a
merge without it returns its `tester` line. The review bots it recognizes come
from `scripts/settings-defaults.json` (`reviewBots`), none are listed in
`deploy.mjs`.

`deploy.mjs` commands merge/prove/local/check/rollback/return/outcome accept
`--request FILE`. To backfill a PR that was already merged directly outside `mono:deploy`,
`deploy.mjs merge --root DIR --issue KEY --attempt N --already-merged` and
`deploy.mjs outcome --root DIR --issue KEY --attempt N` (plus `--config`/`--repo` when absent from the attempt record)
build the request from the registered attempt's confirmed Ship report, never invoke `gh pr merge`, and refuse without
writing a run if the PR is still open or its merged head differs from the Ship certificate. Merges are not globally serialized across unrelated open deploy runs (`--match-head-commit` and branch protection serialize ref updates); each run records its
pre-merge rollback target and action intentions with read-backs, and checks raw PR
publications once after the latest Ship marker on the same head; a `Бот:` certificate
waives bot waits. Managed attempts still check late PR remarks. QA beforeMerge (started in parallel with review by default via `qa.earlyStart`) and
landing tip remain merge gates; when PR CI already verified the identical merge commit tree,
Deploy marks `landing` green without waiting for a duplicate post-merge `main` push run (and subsequent merges reuse that verified tip). Ordinary `kind: "pack"` (non-release) and `kind: "none"` runs close immediately on merge (`closedAt` and `outcome` recorded; optional `check --surface none` can still upgrade a `none` run). When the merge tree differs, Deploy waits up to 4 minutes outside
the lock for the main check on the merge commit (`waiting-validation` means repeat
the same call, or pass `--no-wait-landing` for non-blocking auto-merge); a red main tip yields to the corrective Issue authorized by `landing-guard.mjs corrective` for that red SHA and closes via `correctedBy`. The ledger gets a DEPLOY line only when run state changes. When `orchestration.delivery.autoMerge` is on (pack default `true`; opt-out `false`), `collector.mjs` calls `scripts/orchestrator/auto-merge.mjs` on confirmed green Ship + green CI only after a passing Mono review receipt exists for the exact head (verified via the same shared `approvedReviewHead` check as `autoMergePr`; if no receipt exists yet, the collector admits and runs the review round instead of merging or stalling, then records green Ship on host, runs `deploy.mjs merge --no-wait-landing` with `afk: true`, logs `AUTO-MERGED`, and honors `control.halt`, QA gate, branch protection, and destructive-migration holds); standalone PRs can also use `ship-pr.mjs ready --auto-merge` or `ship-pr.mjs auto-merge`. Manual pack PRs without
registry attempts skip landing-drain record. CLI calls are bounded at 120 seconds.
Before an issue-only merge, Deploy rereads the current body, marker, label and
approved whole-body fingerprint; changed or revoked approval stops the merge (K-21).
Review body edit times come from GraphQL. Before rollback or a final outcome,
the live build/process must still match the recorded checks; a mismatch stops.

Web proof reads the domain with progressive backoff (2s, 5s, 10s, then every 20 seconds), waits 10 minutes from merged_at,
repeats once with GitHub repoId, waits 10 more. New touched main changes prevent
old-code repeat; a missing or capped compare file list cannot authorize it. Domain
reads continue while a repeat builds. Browser checks of protected own URLs use the owner's Vercel
login and the same quick-check signs plus Issue scenario. Night web needs a fresh
browser-ready mark BEFORE merge; without it, wait until morning. Red domain/green
own URL retains the red, creates a discrepancy Issue and remains unverified.
An own URL behind a login wall (for example Cloudflare Access) is recorded as
unavailable with `blockedBy: "auth"`; then green script domain quick and recorded
domain scenario on the proven version give «выкатили и проверили» with a note,
without them the result stays unverified, and red domain stops without outcome.
Only browser red twice on new/green on saved old permits rollback. Repair STAGED
is checked at its own URL, explicitly promoted, then checked on production before
archiving rollback. One red after return cancels return, no repeat, Stop until
morning. No browser: Stop/open run/no outcome; do not mint bypass secrets.

Five outcomes worst first: rolled back; deployment failed/production old; deployed
unverified; merged awaiting release; deployed verified. No targets means no outcome;
no block means «выкатили, не проверено». A `none` target is verified only by a
green `surface: "none"` scenario whose observed version is the merge commit or a
stated release whose `v<release>` tag contains the merge.
Every unavailable check keeps its reason/checker. An ordinary pack PR is Done on
merge with «влито, ждёт выпуска». A release PR passes `mono:qa` on its head before
the tag; after installation its run gets `packResult` with every place verified,
which gives «выкатили и проверили». Closed ordinary pack PR runs keep their waiting outcome.
Owner lines and Issue closeout use [output](skills/deploy/references/output.md);
project update only for proven delivery uses its short [rule](skills/deploy/references/project-update.md).
Deploy's entire reading union has a **13,000-byte** budget. Verification warns
when the measured reading exceeds it.
Design now synchronizes its main product file from verified released screens;
Deploy does not alter design memory.

## Project Config

Settings, one rule: the product file `.agents/mono-workflow.config.json` keeps only
the product's explicit choices; everything else comes from the pack's defaults
in [scripts/settings-defaults.json](scripts/settings-defaults.json) (role models
and efforts per family, known older model names, delivery timings, Ship and
recognised review bots, the tester switch `qa.beforeMerge` (on), rule dates,
deprecated fields). Every script reads
settings through one reader, `scripts/settings.mjs`: the raw file, the effective
values, the source of each value (`pack` or `product`) and the deprecated fields.
`baseModelConfig`, `deliveryConfig`, `shipBotChecks`, `shipBotMode` and the QA host check read
the raw main file; the tester gates then lay the `qa` of the choices file over it
(`readGateConfig`: the switch and a recipe the pack wrote; simulator seats stay
the main file's). A role `model` is a name, pinned by the product (also when it
equals the pack's model), or `gpt-latest` / `claude-latest`, which follows the
pack's model for that role and family; the alias pins the family, and an `engine`
of the other family is an error. The code reviewer and its checker follow their
own roles, not the worker's. Launch pins take the main file and the choices file
at the same base commit, the choices laid over first, and resolve aliases with the
launching pack; the pins hold the model name and `choices: true`, `configDigest`
stays the main file's (pins without `choices`, built before this, keep verifying
by the main file alone), and resume, the pin check and the review round use the attempt's pins and
its own pack folder (gone: «start a new attempt»), so a newer pack moves only new
attempts. Changing a model, or moving it to an alias, is a product file edit with
no Linear record; when the pack writes it, it goes through the same choice helper
(`--set models.roles.<role>.model=<name or alias>`, below). While the main file has the old shape (it carries a deprecated field other
than `workflows.deploy` and `workflows.qa`), a choice the pack writes itself goes
to `.agents/mono-workflow.choices.json` next to it and the main file stays as it
is; with a new-shape file the choice goes into the main file
(`node scripts/settings.mjs choose --repo <product> --set field=value`, under a
lock; commit it the product's usual way). The choices file overlays the main file
for stages and the config check. Deprecated fields are accepted with one
`Warning:` line each; `models.pairingAccepted` and `issueOnlyLane.enabled` are
accepted quietly. A top-level section the pack does not know (one list in
`scripts/settings.mjs`) gets one line per file, `Warning: unknown field QA (did
you mean qa?)`, naming the choices file when it sits there; the check still
passes and the reading ignores the section. To compare the effective settings two pack versions give
product files (read only): `node scripts/settings-compare.mjs --old-ref v0.58.0
<config files>`.

To see a product's effective settings and where each value comes from (read
only): `node scripts/settings-show.mjs --repo <product>` (or `--config <file>`;
`project-config.mjs --repo <product> --show` prints the same). Each line gives the
value, what a `gpt-latest` / `claude-latest` alias resolves to, and «следует за
паком» or «закреплено продуктом»; a role has a mark for its family and for its
model, a pinned name equal to the pack's model says «равна стандарту», a name from
the defaults' list of older names says «пак выпускает Y». Deprecated fields and
older model names come in their own «Устаревшее» block, unknown top-level
sections in «Неизвестные разделы» (`unknown` in `--json`: field, `config` or
`choices`, suggestion or `null`). `--json` gives each value
as `value` (the product's field, `null` when absent), `resolved` and `source`
(`pack` or `product`). `--to <pack folder>` or `--to-ref <tag>` adds «сменится с X
на Y» to values that follow the pack, only when that pack version has the defaults
file, otherwise no such line appears; that version is read as data only (its
defaults file, policy table and QA registry), none of its code runs, and
`--to-ref` needs a pack checkout with tags. A provider override shows its
endpoint and the credential variable's name. The command exits 1 when either
side has a settings error (an invalid recipe, rule date or design tool included).
`--show` never runs with `--write` or `--clean`; `--print` still prints the file
as it is.

The settings view names the six stage roles from Idea through Handoff. Each
shows the pack's Claude model and high effort by default. The defaults file
also holds a GPT route for each stage for the later rollout. The save checks
that every local Mono reader understands a stage role before writing its
choice. Saving an explicit GPT choice for a stage or scout returns
«вынесено в отдельный проект».
Second Voice defaults to GPT in Claude Code and Claude in Codex. Use
`worker-default` and `second-voice` for new choices. Old role names can still
supply the Claude model. Saving warns when review roles share a family or the
Second Voice shares the author's family.
[Model policy](references/model-policy.md#roles) lists the defaults and launch boundaries.

`settings.mjs choose` and `settings-check.mjs apply` validate each changed
model route using the two files' effective settings. A rewrite also checks
existing explicit GPT choices for stages, scouts and QA against launch policy.
The catalog and login
probes run before the settings lock. The save checks that both files still
match the probed inputs. A login probe that cannot confirm its result allows
saving with a warning. The startup check shows the same model and login
errors for callable roles, including conflicts between an explicit transport
and a selected worker family. Changes to worker roles or transport must
resolve these conflicts. Other saves warn that the affected worker cannot
launch until its settings are fixed.
[Model choices](references/settings-check.md#model-choices)

An old-shape file is rewritten only with the owner's «да»
([settings check](references/settings-check.md)). Orchestrator session start and
the entry of every stage with a person (Idea, Research, Discovery, Design, Tech
Evaluation, Handoff, an issue without a project, development in the owner's
session) run `node scripts/settings-check.mjs --repo <product>` for diagnostics
and the proposed changes, «было / станет». The listed deprecated fields and the pair
records go. Mono moves `design.tool`, `design.parts`, `qa`, and each role's model and effort
with its engine or transport into the main file before removing the choices
file. Move other fields by hand before rewriting. Empty `artifactRoots` and
empty `workflows.documentation|deploy|qa` go; non-empty
artifact roots, documentation workflow and human text (`workflows.deploy`,
`workflows.qa`) stay, the text with an offer to move it; roles written by a name
equal to the pack's model on both hosts are a separate item and stay pinned
(`--follow <roles>` only on their own «да»). A role pinned to a name from the
defaults' list of older names for its role and family gets its own offer of
`gpt-latest` / `claude-latest` (`--latest <roles>`), with or without a rewrite;
any other name is left alone. `apply --consent <token> --rewrite` writes the
main file atomically under the settings lock and then removes the choices file;
the token binds the bytes of both files and the pack release, so a change after
the show refuses the write (exit 3, show again), and a rewrite stopped between
the two files is finished by the same token without losing a choice. It refuses
when the effective settings (models, efforts, pairings, timings, tester, bots,
landing, rule dates; the never-launched `autoreview` role aside) would differ,
or when the file would gain a config check failure. A rewrite is offered only
while every reader reads the new shape: each installed plugin (Claude profiles,
the Codex home, profiles of the registry's pack folders), each project copy,
each open Claude or Codex session of the product and its worktrees (started after
the install moment the installer recorded; earlier, no recorded moment, unknown start
or unreadable folder: wait for it to close; the session running the check counts as confirmed) and each registry
attempt that has not landed must use a pack whose `scripts/settings-defaults.json`
carries `"fullSet": true` (added with this rewrite; later releases keep it).
Otherwise the text names what to wait for (exit 4 from `apply`). `refuse --offer
rewrite|model:<role>` remembers a «нет» per product and pack release in
`<state root>/settings/refusals.json`; an edit in the same release does not
reopen the question. A stage agent launched by the orchestrator and a delivery
worker do not run it; the orchestrator carries the text to the owner and never
answers it. Other computers are not polled.

The Greptile question uses the same reader inventory. The running pack and
every reader must advertise all three modes via `greptileModes` even to show
the item. Once the owner answers, the check records the choice in the main
settings file and stops asking. An on-demand answer also edits
`.greptile/config.json` after a second read of GitHub's default-branch rules.
Commit these files through the product's normal PR flow. See the
[Greptile settings check](references/settings-check.md#greptile) for the answers and commands.

Optional `design.parts` maps part keys such as `web` and `mobile` to the
code folder (`path`), design tool (`tool`), working file (`main`) and
sandbox (`sandbox`). Parts may be filled in one field at a time. Both the
config check and settings display require a nonempty `path`, a tool from
`paper`, `wonder` or `figma`, and HTTPS URLs for both file fields when supplied.
`settings-show.mjs --json` exposes each configured field as a
`design.parts.<part>.<field>` row. The `resolved` value includes saved choices.

```json
{"design": {"tool": "wonder", "parts": {"web": {
  "path": "./web",
  "tool": "wonder",
  "main": "https://design.example/web",
  "sandbox": "https://design.example/web-sandbox"
}}}
}
```

Set a missing field with
`settings.mjs choose --repo <product> --set 'design.parts.web.main=https://design.example/web' --if-unset`.
Exit 3 means a value is already set. The same command without `--if-unset`
replaces an exhausted sandbox. The helper writes part fields to the choices
file. Read the field back with `settings-show.mjs`.

Optional `design.tool` is the default tool for a new part. If the tool is
unknown, Design asks once with advice and saves the product default with
`settings.mjs choose --repo <product> --set design.tool=<tool> --if-unset`.
Approval records use `canvas=<https>` and `tool=paper|wonder|figma`.
A Design stage of a release before MONO-531 says Figma needs a newer pack.

Optional `qa` defines the independent tester's copy recipe and enables the
current-head QA merge gate after green ship. `workflows.qa` remains
an optional workflow string and `qaAuth` an access policy, neither is a recipe.

```json
{
  "qa": {
    "mode": "terminal",
    "install": [],
    "start": "node scripts/verify.mjs",
    "ready": {
      "command": "pwd && git rev-parse HEAD",
      "identity": "cwd is the detached QA copy and full SHA matches the requested version"
    },
    "data": {"source": "local-fixtures", "description": "Only local pack fixtures"},
    "forbiddenActions": ["No publication, Linear mutations or real data writes"]
  }
}
```

`mode` is `web|terminal|mobile`; `install` is an array (empty if unnecessary).
`start` must use the assigned `$QA_PORT` for web/mobile. `ready.command` plus
`ready.identity` must prove this copy answers (listener PID/cwd/build marker for
web). `data.source` is `read-only|synthetic|qaAuth|local-fixtures`; describe its
boundary, and select a valid `qaAuth` policy for that source. `forbiddenActions`
is a nonempty list of external action restrictions. Unknown recipe fields fail.
Without `qa`, use only this product's record in [QA recipes](references/qa-recipes.md).
An unconnected product can supply a recipe file for a given-version run; that
certificate cannot open gates. `models.roles.qa` overrides the pack QA role.
An orchestrated Claude pass runs in a dedicated helper on the QA role's model
and effort. Mono verifies the model in the helper's session record. Owner QA
checks the current session before testing. [Claude launch](references/qa-claude-launch.md)

Orchestrated GPT QA supports terminal recipes through
[`qa.mjs launch-gpt`](references/qa-gpt-launch.md). The pack runs the main-branch
recipe on the host, stops its process group, verifies that the Codex turn's
commands finished and settles the certificate. Saving
GPT QA or starting it for web and mobile reports that those modes are unreleased.

Optional `orchestration.preapply.mandate` names the owner comment URL; absent/empty means no pre-application mandate. Pre-applied `.agents/mono-workflow.config.json` bytes are validated against delivery rules (`orchestration.delivery.ciVerification` requires `releaseVerification: true` and Mono release-step targets `pack`/`local`, refusing `vercel` and `none`-only lists) and refused when they disable `releaseVerification` while `ciVerification` is enabled on BASE or any unfinished attempt in `workers.json` carries a `ciVerification` pin. Dispatch pins `ciVerification` from BASE per attempt, so turning CI off applies only to new attempts.

Product repositories keep only `.agents/mono-workflow.config.json` for Mono. Do not vendor skill bodies, wrappers, locks, local workflow checkers, hooks or updater CI there.

```bash
node scripts/project-config.mjs --repo /path/to/product --project-name Product --write --clean
node scripts/project-config.mjs --repo /path/to/product --check
```

`--write` creates a new product's file with only its name, Linear team and languages; `--check` no longer requires `artifactRoots` or `workflows.*`. A legacy file it migrates keeps what it carried. Configure narrow artifact roots, documentation and deploy targets when needed. Ship and review feedback are built into `mono:ship`: `workflows.ship` and `workflows.reviewFeedback` are deprecated, get a warning whatever they hold and are not read. The old `prerequisites.autoreviewHelper` field is no longer required and gets a deprecation warning. `workflows.implementation` remains valid for existing configs (with a warning) but is no longer read by mono:implement; no external implementation engine or learnings helper is needed. Optional workflows may be `null`. Without a `deploy` block a green PR still merges after all pre-merge checks and closes «выкатили, не проверено»; an invalid block refuses; old `workflows.deploy` and `deployApproval` are accepted and ignored. Optional QA/authentication policy defines how live verification accesses the product; owner-session access requires permission. `--clean` removes legacy generated Mono and previous-brand workflow files while migrating project policy.

Optional `models.roles` overrides model routes within the [role/transport matrix](references/model-policy.md#product-overrides).
A role override names `engine` or `transport`, `model`, `effort` or `effortByRisk`
and `provider{id,endpoint,credentialEnv}`; an engine change needs a compatible
model, effort and provider. Efforts: Claude/Codex low|medium|high|xhigh|max;
Kimi on|off; Pi off|minimal|low|medium|high|xhigh. `models.pairingAccepted`
records from earlier packs are accepted quietly and decide nothing.
The legacy `autoreview` role (old pins and configs only; it never runs) accepts claude, kimi, pi or codex with `effortByRisk` for all five risk keys.
Worker Codex roles stay on Codex and worker Claude stays on Claude. Second Voice
supports both families. The orchestrator model follows its session. The CLI worker launcher
supports Codex workers and managed Claude Code workers selected from product settings. Native authentication uses null endpoint
and credentialEnv; external credentials are environment variable **names**, never
values. Pi supports native xai/google/minimax with a null endpoint, or OpenAI-compatible
routing via `OPENAI_BASE_URL`; unsupported endpoint mappings are refused.
Routes that authenticate from the environment must declare `provider.credentialEnv`.

Second Voice and both code review roles require native subscriptions.
[Second Voice launch](references/second-voice.md) checks the settings and starts
a fresh session. A family match with the content author adds «противовес той же
семьи» to the record for either verdict. In Codex, Second Voice uses the code
reviewer's settings and catalog rewrite to disable delegation. A helper
call in the checked turn, even unfinished, invalidates the conclusion.
Finished read-only commands exiting nonzero (such as `diff` exit 1 when
differences are found) are normal results, not tool failures; only real tool
failures invalidate the run.
Second Voice is opt-in and advisory: an unavailable route or blocker does not hold package writes or approvals unless the owner explicitly asked to wait for it; when run, record how relevant objections were addressed.
A worker and its code reviewer of one family are allowed; the launch result, its
`mono.launch` log event and the dispatch ledger line name it (`sameFamilyReview`).

Model availability is checked at launch beside the logins, before the attempt is
registered, for every pinned native role. Codex accepts models from the bundled
list (`codex debug models --bundled`) and the account's live list (`codex debug models`).
Mono confirms the live list by matching the model identifiers and supported
reasoning levels against `models_cache.json` in the same Codex profile. When a
model is in both lists, the live entry decides which efforts are supported. If
the live list is unavailable, the bundled list can still admit a model.
Checks use the profile of each role, including the PR remark checker.
Isolated Codex sessions start with a private copy of their account's model cache.
For launches that use a catalog file, Mono keeps the bundled file as the base
when it contains the selected model. It substitutes the live entry if the effort
is only available there and uses the live catalog as the base for live-only models.
Claude: the pack does not track the Claude Code
version; it checks the name and effort against its own list
(`models.claudeModels` in the defaults file); an unknown name refuses with «модель
X неизвестна этой версии пака: проверь имя или обнови пак». Neither refusal spends
an attempt. If the installed Claude Code still refuses a name the pack knows, that
shows at the role's first run: the worker's death is `cause=model` (an error result
with Claude Code's `[claude-code:unrecognized_model]` stderr line, or the provider's
404 / `not_found_error`), the next attempt does not count, and a review role
failing so does not spend the round; update Claude Code or pin an earlier model.

Before dispatch, `orchestrator/spawn.mjs --pins <request-json>` prints `modelRoutes`
from the immutable base commit. Carry those pins into launch and collection requests;
config edits in the delivered diff cannot change that delivery's reviewer. New
receipts record engine/model/effort/provider/fingerprint, verified at `collect:false`;
legacy receipts retain their signature and meaning, read as claude/unknown. Collection
builds provider environment from the route and keeps the existing two invocation forms,
sealed-head requirement and all certification checks. No provider key value belongs
in config, dispatch, registry or receipts. Resumes keep their original pins.

The owner approves a product deploy block once; the block adds version proof and checks to guarded merge without another approval, and a product without one merges unverified. Mono alone uses delegated package approval. Configure targets with at most five fields (kind included), unknown fields fail. No block is inferred from repository files. Configure `orchestration.transport` when needed (no artificial parallel-worker cap; a legacy `orchestration.maxParallelWorkers` field is ignored silently). Delivery settings default (values in the defaults file) to a 120-second quiet interval, 7,200-second evidence limit, 10-second polling, 420-second acknowledgement wait, one collection retry and at most three counted attempts per task (fixed, with no raise; an `attemptCap` left in the config is ignored). Every product has the issue-only lane without a switch (`issueOnlyLane.enabled` is ignored); optional `issueOnlyLane.ownerPrincipal` pins the approving owner, otherwise the Linear user of the approving session owns it. Plugin compatibility and helper policy: [guide](references/install.md).

The shared MCP list defaults to `linear`, `context7`, `exa`, `figma`, `wonder`, `paper` and `playwright`. Codex workers use this list. A product can extend it in `.agents/mono-workflow.config.json`.

```json
{
  "orchestration": {
    "tools": { "allow": ["product-docs"] }
  }
}
```

`mode: "extend"` is the default. `mode: "replace"` keeps `linear` and the product entries. Entries accept names or `{name, url}`. Names use ASCII letters, digits, underscores and hyphens. `orchestration.codex.mcpServers` still works. The config check warns when both keys are present and `orchestration.tools` wins.

Each attempt pins its list from BASE. Codex pins fingerprints of configured HTTP addresses so the launch can match endpoints without copying their URLs into the task. Launch records name servers with discoverable tools, missing servers and disabled servers. The pack supplies `playwright` with an isolated, headless Chromium profile. New attempts check that Linear MCP provides the required read and write tools. They disable Codex apps, plugins and the built-in `node_repl`.

On the owner's request, the orchestrator can pass `addTool: {name, reason}` on resume. It applies to the current attempt and later resumes of that attempt. For a permanent addition, merge a product settings PR. Subsequent attempts read the updated list from BASE.

The optional `workflows."qa"` setting selects live-sweep browser automation;
absent or null uses the available runtime tool. `qaAuth` accepts `cookie-import`,
`test-account` or `owner-session`; the latter requires explicit owner involvement.
Absent authentication covers unauthenticated surfaces only. Keep all product
config fields in the Project Config section above.

## Landing

Handoff chains Issues that must edit the same file; independent work stays parallel.
See [scheduling](references/landing.md#scheduling).

Products can opt in to a landing policy for parallel task delivery. The rule and
operator instructions live in [Landing](references/landing.md), with a complete
[example config](examples/landing-config.json).

Landing records accept existing green certificates with a PR number, GitHub URL,
or matching number and URL, including slash, comma and Markdown-link forms;
conflicting identities and unrelated text are refused.

Mono enables this policy: ordinary tasks leave a non-empty Markdown record in
`changelog.d/<ISSUE-KEY>.md`; `CHANGELOG.md` and `VERSION` belong to a separately
approved release task dispatched by the orchestrator. A task's own record is
always inside its scope (serial paths, review and drift); other keys' records are not.
The release task assembles
the records with `changelog-assemble.mjs`, then prepares the version section.
A pack PR the orchestrator opens or edits outside Ship (a release, a control-plane
change) takes the same title and language as a Ship PR: its author text goes
through `scripts/prose-check.mjs --kind pr` once (advice only) and is published with `ship-pr.mjs body`, not edited by hand.
See [assembly and recovery](references/landing.md#changelog-assembly) for the
command, preview and retry behavior. Mono also enables `landing.validation` with
`check: "validate"` and `timeoutSec: 1800`: merge and check the exact merge commit.
Ordinary merges and installation wait
for a green main tip; a repair uses the named corrective exception, which also
unblocks an open unvalidated run on that red tip so it closes once the corrective
merge turns green. See
[merge validation](references/landing.md#merge-validation) for commands, result
codes and first-rollout qualification. Mono selects `landing.install: "wave-drain"`:
Deploy records each registered task's merge in `pending-install.json`. The task
is Done on merge and its worker is retired after that closeout; the records do
not block retirement. Each release installs by plugin update with cache and
fresh-run checks ([Plugin Updates](references/install.md#plugin-updates)), and
nothing closes these records. Collecting a wave (`landing-drain verify/close`,
`pack-install --wave`) is optional and not used now. See
[install and recovery](references/landing.md#install) and
[one-time migration](#migrate-from-the-local-installer).

## Owner Rules

The following 34 numbered entries are the sole owner-rule index, transferred from the former constitution. Each line states the obligation, its reason and the executable source; it is not a second full copy of the source text. Rule numbers preserve traceability. Link validation proves that a file and section are addressable; pack checks and same-PR handbook freshness preserve truth. Change rules through a Linear Issue and the orchestrator.

- **K-01.** Write statuses, reports and briefs with the product or user outcome as their subject so the owner can understand them without knowing the workflow — [Product Language For The Owner](references/human-friendly-output.md#product-language-for-the-owner).
- **K-02.** Put Issue keys, slice codes, SHAs, stage names and internal labels in the closing technical block rather than making them the subject, so identifiers cannot hide the result — [Product Language For The Owner](references/human-friendly-output.md#product-language-for-the-owner).
- **K-03.** Distinguish live production verification, automatic post-deploy verification and deployment without live inspection, reserving “works” or “in production” claims for current live proof so unverified delivery cannot masquerade as verified behavior — [Product Language For The Owner](references/human-friendly-output.md#product-language-for-the-owner).
- **K-04.** End every status with the owner's required decisions (including “none”) and repeat the decision count at the start so requests cannot get lost — [Статус](skills/orchestrate/templates/orchestrator-brief.md#статус).
- **K-05.** Include “What went wrong” in every status, naming delays over five minutes and departures from agreements or explicitly saying none, so the real cost remains visible — [Статус](skills/orchestrate/templates/orchestrator-brief.md#статус).
- **K-06.** Publish one shipment-form project update for each deployed Issue with an outcome title, one or two sentences and the Issue link last, so releases appear in the project feed — [Shape](templates/project-update.md#shape).
- **K-07.** Limit update titles to ten words and bodies to one or two sentences and 35 words, allowing a third sentence only in the final Project update, so updates remain readable — [Invariants, item 2](templates/project-update.md#invariants).
- **K-08.** Exclude SHAs, build numbers, PRs, slices, rounds, reviews, stages, sessions, dates and completion percentages from project-update prose while permitting product vocabulary, so the update describes the product — [Invariants, item 15](templates/project-update.md#invariants).
- **K-09.** Give separate outcomes separate updates and use no subheadings, lists or more than one link inside an update, so each result stays visible — [Invariants, item 14](templates/project-update.md#invariants).
- **K-10.** Use the State form when no shipment occurred, report factual Project health, make the link optional and end with the owner's needed action, so progress cannot look like delivery — [State update](templates/project-update.md#state-update).
- **K-11.** Complete a Project only through the shipment of its last open Issue and begin its final update with the configured “Project completed” prefix, so the feed has a delivered conclusion — [Deploy project update](skills/deploy/references/project-update.md#project-update) and [Invariants, item 13](templates/project-update.md#invariants).
- **K-12.** Name the theme Project in an issue-only Issue and send its shipment update there, so a projectless result still has a visible home — [Theme project](references/issue-only-lane.md#theme-project).
- **K-13.** Assign new agent-created Project leads and Issue assignees to the acting owner while preserving existing assignments, so created work reaches the owner's lists — [Linear Artifact Rules](references/artifact-rules.md#linear-artifact-rules).
- **K-14.** Treat project updates as informational closeout results whose absence or failure cannot block delivery or change its verdict, so reporting cannot stop shipment — [Linear Artifact Rules](references/artifact-rules.md#linear-artifact-rules).
- **K-15.** Clarify unclear ideas with the owner before delivery; for a clear idea, one orchestrator session may write a short decision and execution Issues directly without separate stage agents, opening extra skills only on a gap — [Order And Statuses](references/lifecycle.md#order-and-statuses).
- **K-16.** Keep package slicing goal-based with clear dependencies, expected outcome and criteria; pre-write package review (`mono:review handoff`) is opt-in at every risk and task count with no mandatory repeat round to write — [Ревью пакета до записи](skills/orchestrate/references/stages.md#ревью-пакета-до-записи).
- **K-17.** Keep Second Voice and independent counterchecks opt-in (on explicit request or for contested decisions), never mandatory before writing or starting work — [Встречная проверка и второе мнение](skills/orchestrate/references/stages.md#встречная-проверка-и-второе-мнение).
- **K-18.** Decide repository-, Linear- and config-derived implementation details, document structure and risk classification autonomously, but ask about scope, slicing, risk acceptance and design, so routine questions do not consume owner time or seize owner authority — [Autonomy Defaults](references/questioning.md#autonomy-defaults).
- **K-19.** Require a green Ship certificate bound to the current PR head; prove delivery only through the owner-approved deploy.targets block — [Project Config](HANDBOOK.md#project-config).
- **K-20.** Grant issue-only delivery only when all nine conditions hold and the exact Issue fingerprint has a verified approval, falling back to Project-first on doubt, so the shortcut cannot bypass its boundary — [Nine eligibility conditions](skills/issue/references/run.md#девять-условий) and [Trust boundary](references/issue-only-lane.md#trust-boundary).
- **K-21.** Invalidate approval whenever an approved issue-only body changes and obtain new review and fingerprint approval, so the approved text remains the executed contract — [Renewal recovery](skills/issue/references/decisions.md#повторный-вход).
- **K-22.** Run code review at every risk class with the reviewer resolved by the role policy. The checker pinned at launch rechecks P0/P1 findings on `risky` tasks, urgent PR remarks from any bot (`bot` source) in a managed Greptile on-demand attempt or escalated by `remark-check`, and serious PR remarks named in a task change, on both fast and strict paths. The two roles default to different model families. A same-family pair is allowed. Saving it triggers a warning and the review report marks it «одна семья». See [Roles](references/model-policy.md#roles) and [Review admission](references/review-admission.md#review-admission).
- **K-23.** Classify work as tiny, standard, deep or risky to set artifact requirements and review depth, treating money, data, access, production and public interfaces as risky domains, so dangerous work cannot pass through a light process — [Risk Classification](references/readiness-gates.md#risk-classification).
- **K-24.** Treat pre-write `mono:review` and separate `mono:check` before start as opt-in diagnostics at every risk class (including single-Issue and tiny/standard/deep/risky), capped at 2 rounds via `scripts/orchestrator/rounds.mjs` when run (after round 2 the stage lead decides and records reason/disagreement), while keeping the owner's explicit stop intact — [Review Gate Policy](references/readiness-gates.md#review-gate-policy).
- **K-25.** Close an Issue on confirmed merge and keep delivery truth, proof, checker and date in its closeout comment — [Deploy](skills/deploy/SKILL.md#run).
- **K-26.** Verify user-facing changes live against Issue acceptance after deployment and file defects as immediate out-of-queue hotfixes, and keep unverified results visible in the closed Issue, so automated checks cannot substitute for the user experience — [Deploy](skills/deploy/SKILL.md#run).
- **K-27.** Include a compact checked/not-checked boundary in every stage result and call uninspected work unverified, so the owner cannot infer unsupported confidence — [Checked / Not Checked](references/human-friendly-output.md#checked--not-checked).
- **K-28.** Report a stop with completed work, the exact blocking point, unperformed work and the smallest unblock action, so unfinished work cannot be mistaken for ready — [Blocked / Timed-Out Shape](references/human-friendly-output.md#blocked--timed-out-shape).
- **K-29.** Append only observed facts with actual recording times to the ledger and append corrections instead of rewriting history, so invented history cannot conceal delays — [Почтовый ящик и журнал](skills/orchestrate/references/orchestration.md#почтовый-ящик-и-журнал).
- **K-30.** Let the delivery worker write and read back its own Issue reports, comments and statuses through Linear MCP. Apply [Барьеры записей и коллектор](skills/orchestrate/references/delivery.md#барьеры-записей-и-коллектор) for the orchestrator's Issue records. Optional pre-delivery stage agents write and read back their own records when invoked — [Linear Writes](references/worker-contract.md#linear-writes).
- **K-31.** Start every pack change with a Linear Issue before the first edit, so no shortcut evades review and verification — [Change Discipline](AGENTS.md#change-discipline).
- **K-32.** Update affected checks with behavior changes using structure and named behavior fixtures, keep prose free of pins and agent-only rules free of a second machine encoding, and preserve the four bounded contracts and fingerprints unless explicitly changed, so editorial rewrites stay green while protected invariants remain checked — [Fixture Coupling](AGENTS.md#fixture-coupling).
- **K-33.** Write Linear artifacts, comments, templates and examples in the configured project language (Russian here), the stages listed in `scripts/russian-stages.mjs` and `references/owner-dialog.md` in Russian, and other skills in English, so the owner can read the artifacts and models can execute the pack consistently — [Source Of Truth](AGENTS.md#source-of-truth).
- **K-34.** Route pack rule changes through a Linear Issue and the orchestrator, updating affected handbook sections in the same PR, so owner intent and the shipped description stay synchronized — [Change Discipline](AGENTS.md#change-discipline).

## Разработка и отчёт

`mono:implement` написан на русском и работает в Claude Code и Codex, с оркестратором
и без него, по утверждённой задаче пакета или mono:issue без проекта. До правки
выбирает доказательство по последствиям; тесты называют поломку и проверяют настоящее
поведение. Итог: две-три строки для владельца, затем «Не проверено», «Найдена поломка»
и доказательства по каждому «Готово, когда», включая несделанное. Для экрана сверху
прямо «экран в браузере не проверен»; вкус и PNG остаются входами, живая сверка у Deploy.
При старте утверждённые пункты «Готово, когда» сохраняются отдельно от отчёта
через `delivery-state.mjs capture-criteria`: из снимка Issue или стартового чтения
Linear без оркестратора. Список неизменяемый; публикация требует полного совпадения
порядка и текста, разрешая только нормализацию пробелов. Захват поддерживает
обычные и нумерованные списки; вложенный текст остаётся внутри своего пункта.
Метки секции и начала списка определены в [шаблоне Issue](templates/issue.md)
только для русского и английского. Иные метки, отсутствующая или неоднозначная
секция дают `blocked` с ожидаемыми метками до записи состояния.
`phase_result` остаётся строкой; `criteria`, `summary`, `not_built`, `not_verified`
обязательны в каждом итоговом кодовом отчёте независимо от версии. Только отказ
старта или захвата до сохранения списка допускает пустой `criteria`: причина,
ожидаемый формат раздела, отсутствующие метки лишь когда их действительно нет.
Остальные отчёты без списка отказываются. Поломка и
несделанное не публикуются как `implemented-needs-preflight`.
В необязательном `environment_problems` исполнитель указывает, что случилось,
чем мешало и как обошёл сбой. Каждый корректный пункт виден в Linear строкой
«Среда». Ошибка формата даёт предупреждение, отчёт публикуется. Агент этапа и
тестировщик могут добавить такую строку в свои итоги. Оркестратор пишет каждую
отметку в журнал и раз в неделю перечисляет повторы с их числом в разделе
«Среда за неделю».
На старте одна сверка действующего задания; отдельного комментария старта нет.
Отчёты, комментарии и статусы задачи исполнитель пишет сам через Linear MCP и
читает обратно; очереди и подтверждения записей оркестратором нет. Новая версия
отчёта называет прежний комментарий устаревшим. После обрыва
сохраняются ветка и сделанное, применённые действия не повторяются.
Цепочка — Blocked by внутри пакета: диспатч несёт отчёт предшественницы и её влитой
коммит; без входа задача останавливается, обещанное не строится заново.
Протокол несовместим (surfaceRevision 5): обновление и откат только при покое
каждого продукта, включая приостановленные попытки, по [Installation](references/install.md#quiescence).
Старые попытки продолжаются только новыми. Выпуск 0.39.0 несовместим с прежним
протоколом. Установка при выкладке; пилот и замер после выпуска у оркестратора.
До захвата и кода — одна проверка старта; чужая задача/проект в снимке останавливает.
Отпечаток считает `scripts/worktree-fingerprint.mjs`, исключая только delivery-root
внутри рабочей копии; там же отчёт и хронология. `confirmed` требует команды с кодом 0
на записанных коммите/отпечатке после последней правки. Видимость без браузера остаётся
`unverified`. У мелкой текстовой правки ровно три строки summary: результат;
исключение с причиной и граница проверки; передача в Preflight.
QA и приёмка на работающем продукте — следующий проект, не часть этого этапа.

[Набор evals/implement](evals/implement/README.md): маршрут отдельно от поведения.
Локально: `node --test scripts/implementation-report.test.mjs scripts/implement-evals.test.mjs`.
Тест создаёт учебный Git-репозиторий во временной папке. Повторный круг 20 сценариев
на голове PR выпуска после зелёной сдачи запускает оркестратор; голова содержит main,
после круга код не меняется. Вливание только при 20/20 и совпадении дерева main с
проверенной головой. Результат живого круга здесь не заявлен.

## Skills

Invoke pack skills with the plugin namespace: `/mono:idea`, `/mono:handoff`,
and the names below. Short `/ship` and `/review` may belong to other skills;
this pack uses `/mono:ship` and `/mono:review`. Independent QA is `/mono:qa`, never a foreign `/qa`.

| Skill | Use it for |
| --- | --- |
| [mono:initiative](skills/initiative/SKILL.md) | Owner session only: honest task/project/initiative call, sharpened initiative approved in words, then a value-sliced map of linked Idea Projects without starting them |
| [mono:idea](skills/idea/SKILL.md) | Idea intake with optional initiative context and recorded owner approval; Research starts by owner or delegated orchestrator |
| [mono:research](skills/research/SKILL.md) | Facts before a solution, Research document and next-step advice without owner questions |
| [mono:discovery](skills/discovery/SKILL.md) | Solution found with the owner in conversation, explicit choice and version-approved PRD; same stage for owner or delegated orchestrator |
| [mono:design](skills/design/SKILL.md) | Designer stage after PRD routing, consented taste memory and immutable Paper/Wonder/Figma PNG approval; orchestrator chooses with reasons |
| [mono:tech-evaluation](skills/tech-evaluation/SKILL.md) | One checked technical solution, one version-approved plain-language page, then a short Tech Spec; same stage for owner or delegated orchestrator |
| [mono:issue](skills/issue/SKILL.md) | Одна задача без проекта: короткий итог, согласие со стартом или на потом, отзыв и восстановление; доводка вида после вливания такой задачи |
| [mono:handoff](skills/handoff/SKILL.md) | Team lead: reconciles approved inputs, slices by verifiable goal with T-shirt sizes (`XS`–`XL`, ceiling ~1000 lines with tests, plus the last unsized polish Issue of a mockup package on the polish rules), one reviewed package record, Ready; work starts by owner or delegated orchestrator; repair by the record |
| [mono:code-review](skills/code-review/SKILL.md) | Manual code report; the checker joins only for P0/P1 at risk=risky; delivery still uses Preflight |
| [mono:review](skills/review/SKILL.md) | Report-only quality/risk review |
| [mono:check](skills/check/SKILL.md) | Readiness-only transition assessment |
| [mono:deliver](skills/deliver/SKILL.md) | One delivery context sequencing its three phase owners |
| [mono:implement](skills/implement/SKILL.md) | Свой инженерный этап: старт, код и доказательства каждого критерия; один отчёт для Preflight |
| [mono:preflight](skills/preflight/SKILL.md) | Local verification, commit, the collection's review round and ready certificate |
| [mono:ship](skills/ship/SKILL.md) | Accepted pre-ship drift, PR, docs, feedback and green certificate |
| [mono:qa](skills/qa/SKILL.md) | Независимая проверка готовой задачи или всего проекта на хосте: ожидания до действий, доказательства, баги и сертификат; заданная версия без права вливания |
| [mono:deploy](skills/deploy/SKILL.md) | Guarded merge, version proof, production checks, rollback/return and truthful outcome |
| [mono:orchestrate](skills/orchestrate/SKILL.md) | Управляющая сессия продукта: короткие пакеты или нужные этапы, запуск исполнителей, ожидания со сроком (`wait.mjs`), решения и выкладка |

## Documentation Map

| Need | Source |
| --- | --- |
| Artifact contracts and stable rule IDs | [Contract index](references/artifact-contracts.md), [Project](references/contracts/project.md), [PRD](references/contracts/prd.md), [Tech Spec](references/contracts/tech-spec.md), [Issue](references/contracts/issue.md); retired IDs are not reused |
| Scoped discovery intake and source precedence | [Artifact intake](references/artifact-intake.md); supplied paths, current Linear package and scoped context take precedence over stale scratch evidence; name missing/conflicting inputs |
| Artifact form and execution quality | [Artifact rules](references/artifact-rules.md), [quality bar](references/artifact-quality.md), [execution quality](references/execution-quality.md), [repair](references/repair-machine.md) |
| Risk, review and phase boundaries | [Readiness gates](references/readiness-gates.md), [review rubric](references/review-rubric.md), [lifecycle](references/lifecycle.md) (order, statuses, record chain and stage tasks; each stage keeps its own rules in its skill), [ship feedback loop](references/ship-feedback-loop.md) |
| Decisions and owner-facing wording | [Questioning](references/questioning.md), [human output](references/human-friendly-output.md), [decision/status/wave brief](skills/orchestrate/templates/orchestrator-brief.md), [writing guide](references/writing.md) (Russian; stages and the orchestrator read it before text for people, delivery workers do not) |
| Runtime and worker recovery | [Orchestration](skills/orchestrate/references/orchestration.md) with its parts for [stages](skills/orchestrate/references/stages.md), [dispatch](skills/orchestrate/references/dispatch.md) and [delivery](skills/orchestrate/references/delivery.md), [worker contract](references/worker-contract.md), [dispatch](skills/orchestrate/templates/orchestrator-dispatch.md), [report](skills/orchestrate/templates/orchestrator-report.md) |
| Linear artifact templates | [Project](templates/project.md), [PRD](templates/prd.md), [Tech Spec](templates/tech-spec.md), [Issue](templates/issue.md), [project updates](templates/project-update.md); templates define form, contracts define obligations |
| Review, check and delivery output | [Review](templates/review-output.md), [check](templates/check-output.md), [ship](templates/ship-output.md), [interactive ship status](templates/ship-status-ux.md), [deploy](skills/deploy/references/output.md); examples are placeholders, not evidence |
| Installation and policy | [Install](references/install.md), [versioning](references/install.md), [models](references/model-policy.md), [risk classes](references/readiness-gates.md#risk-classification) |
| Rationale outside worker reading | [Audience](references/rationale/audience.md), [review](references/rationale/review.md), [output](references/rationale/output.md), [delivery](references/rationale/delivery.md); explanation adds no obligations |
| Worked examples and history | [Consumer dogfood](examples/consumer-dogfood.md), [profile regression](examples/profile-workbench-regression.md), [CHANGELOG](CHANGELOG.md) |

The [writing guide](references/writing.md) gives the form of every text kind for people (project description, brief, Research, PRD, Tech Spec, Issue body, Issue comment, stage record, project update, PR, PR thread reply, commit), before/after pairs on a neutral product, and the owner-words paraphrase rule whose record line comes from [owner dialog](references/owner-dialog.md). It stays outside the delivery read: `human-friendly-output.md` names it by path only, and delivery workers take their forms from the PR template and the comment generator.

The templates open in plain words. An Issue starts with «Коротко», two or three sentences on what changes and why; current behavior, desired behavior and reproduction steps belong only to bug and performance Issues, other Issues omit them rather than marking them «Не относится», and «Что не входит» is required in every Issue. Section order is not part of the Issue contract: the issue-context resolver and criteria capture find sections by heading. PRD and Tech Spec open with «Кратко» without codes; requirement and decision lines open with `- R<n>.` and `- U<n>.` so the dispatch snapshot can extract them (an Issue's coverage names the `AE` examples its requirements rely on), a requirement stays within three sentences and a decision within five, and sources go to «Откуда:» lines and «Связи». The Research document leads with the main result and findings and ends its «Для Discovery» part with one advice line `**Совет: …**`; the `research-draft` check accepts the advice only there or, in older documents, in «Кратко», and still refuses a ready or hold draft without it; Discovery reads the advice from the same two places.

Runtime scripts live in [scripts/](scripts/): `gate.mjs` checks evidence; `delivery-state.mjs` publishes reports and waits for review rounds (`wait-round`); `review-rounds.mjs` keeps the round ledger; `orchestrator/rounds.mjs` enforces the 2-round countercheck and package review cap; `runtime.mjs` provides role resolution, config validation, durable writes, locks and hashes; `orchestrator/spawn.mjs`, `resume.mjs` and `consume-gate-ack.mjs` use the shared launch implementation (inheriting normal host session settings without Mono-added sandbox, tool, MCP, approval-mode, model-allowlist, or pre-launch login overrides); `watch-workers.mjs` monitors registered work; `linear-sync.mjs` keeps Linear statuses, updates and dates current automatically; `resolve-issue-context.mjs` resolves the issue-only seam; `verify-pack-state.mjs` verifies identity/quiescence; `wave-cost.mjs` measures cost; `read-budget.mjs` bounds reading. Invoke runtime scripts from the installed pack, with `--help` and pinned dispatch inputs. Install and update through the [GitHub marketplace](references/install.md#plugin-updates); maintain product config with `project-config.mjs` from the upstream checkout.

## Principles

Keep skills as routes and artifact-scoped owners, wrappers as sequencing, and references/templates as progressive reading. A module should carry meaningful complexity behind a real interface; deep/risky changes require evidence at system seams. Trace actor → capability → benefit, and prove one behavior before expanding implementation. Record real external-system responses rather than inventing contracts.

Keep gates and responsibilities intact in both interactive and orchestrated delivery. Review supplies findings and the next owner; check supplies readiness; accepted fixes go through handoff, issue renewal, ship drift or explicit artifact owners. Never silently synchronize drift or promote stale approval. Read only relevant, bounded sources, name stale/unavailable/conflicting inputs, and preserve the confidence boundary.

Treat Markdown as agent instructions. Protect executable behavior with fixtures, artifact contracts with their bounded fingerprints and consumer checks, and document shape with skeleton checks. Do not encode agent-only rules twice or pin sentences. Every pack change begins with a Linear Issue; handbook freshness is mandatory even when the optional documentation workflow is unavailable.

## Manual code review pilot

`mono:code-review` reports checked code, verified findings, remaining work and
whether ordinary checks can continue. It leaves the tree and Linear untouched.
Use `node scripts/code-review.mjs --request <temporary.json>` with
`{worktree,head,base,contract,risk,config}`; head/base are full immutable commits,
the tree must be clean, config is the parsed product config. Human report is the
default; `--json` prints the returned record. It neither runs verify nor signs or
issues a delivery certificate; delivery runs the same round inside collection.

`runReviewRound(input,{runRole?})` in `scripts/code-review.mjs` is the sole circle
boundary for the host and manual command. Input includes the task contract and
optional `stageRecord`; output has schemaVersion, base, contractDigest, rounds,
findings, failures, the current round and the code-computed outcome. Callers own
persistence. Technical failure returns no round and is retried once.
Changed-file coverage gets one focused pass. Risky/1000-line first rounds add an
ordinary second pass, combined by stable class/file/code-anchor key. The reviewer
weighs each finding P0-P3 and marks its origin (task or preexisting; without a checker a
preexisting one is a successor, never blocking); rare/exotic edge cases and non-blocking "later" items in `separateIssues` («В отдельную задачу», with `whyNeeded`, `danger: false`, P2/P3) and `simplifications` («Можно проще») never block, round 2 sends only prior blockers in `openFindings` while preserving carried `separateIssues` as `must-file` successors, and round 3 (`recheck-only`, hard cap) cannot open new blockers (any new finding is demoted to a non-blocking `separate-issue` successor for the single Triage issue, and round 4+ is refused with 0 LLM calls); the checker runs for P0/P1 (unweighted counts as P1)
of a risky task and urgent managed on-demand bot remarks on either path, and sees each such open finding (over 16, split into batches), original base content, current files and prior decisions;
only its evidence closes or reopens a checked key. Checker wire IDs are F1..Fn; code maps
them back to stable keys. Each failed answer is kept in the record, capped at 8 KiB. The checker assigns P0-P3, R7 danger/case,
origin relative to task base, merge key and scope/risk flags. Code adds whether
the location changed after round one (±2 context lines), costs and failures.
Danger retains the maximum over all observations of a stable key (true > unknown > false), before any reopening shortcut; unknown/unmarked danger stays dangerous. The record keeps this tri-state maximum alongside its fail-safe boolean danger. A fresh unresolved verdict is retained even without newEvidence; an old safe rejection cannot discard a later dangerous or unknown verdict. A previously dangerous key retains its danger and original origin even after closure and reopening. A rejected finding stays unresolved and open if either role marks danger true or leaves it unknown, regardless of an exact codeQuote or Git-verified deletion. Only both-explicit-false findings can close through rejection. Contradictory merge verdicts get one batch retry, then keep separate keys. Visible damage, recognizable placeholders or downstream fail-closed
checks do not excuse false gate refusals, altered evidence or missing readiness.
Unknown danger stays dangerous. Pre-existing non-dangerous defects are reported;
confirmed ones stay report-only on the last round; open unresolved findings block.
Scope/risk flags are structural: each stable key retains their logical OR over all rounds, computed before reopening shortcuts. Rejection, closure and new checker evidence cannot clear them.

Roles see the diff, task contract, project rules and pinned files as they are,
through the same subscription providers as the coding worker. The stage does not
screen for secrets: inputs, model output, records and reports are not redacted.
A role answer is one JSON object of at most 2 MiB, checked against the response
fields; a malformed answer is retried once. Malformed JSON input to the manual
and evaluation CLIs produces a fixed diagnostic. Binary blobs (NUL-containing or
non-UTF-8) are not role inputs and are not exported; changed binary paths are
listed as «двоичный файл, не проверялся» without affecting the text-review
outcome. An open finding on a path that exists at the reviewed head but has no
readable text (a binary file or a directory) stays open and makes the round
`not-reviewed`; deletion evidence requires actual path absence at that head.
`contractDigest` and the evaluation comparison identity are plain SHA-256 digests.

Recorded fixtures stub the native catalog; live host probes use the installed CLI. Repository rules
come from pinned Git blobs; the host never follows AGENTS.md symlinks into files
outside the reviewed version.
The circle and evaluation share one host Git policy: override color, hooks and
fsmonitor, disable configured content filters and diff/merge helpers before every
call, and force `--no-color`, no external diff and no textconv on diff/show.
Outgoing diffs are built per file from the pinned base/head blobs, so attributes
cannot hide a change; file modes and added/deleted paths are kept.
Both roles read one temporary, read-only export of every pinned HEAD text blob, with no `.git` directory. Export attributes cannot hide or rewrite files; symlinks become their target text and are listed in context. The export is removed after the circle. Neutral global/system Git config and helper overrides remain defense in depth; mutable environment overrides are not the repository-config boundary.
Exact contract blobs keep their bytes. Worktree reads refuse gitlinks and index
hints (`assume-unchanged`, `skip-worktree`) before inspecting files.
Role stdout/stderr accumulate bounded raw Buffers (16 MiB/1 MiB) and decode once with fatal UTF-8 before parsing; chunk boundaries preserve multibyte paths and evidence, the BOM is kept, and invalid bytes are refused. Interruption kills the role process group, is never retried and stops later evaluation calls as a scored row.
`scripts/code-review-real.test.mjs`, run by verify, runs the round over a fixed list of twenty real pack changes (including the 112-file 28f5de40) with stub roles. Every change must come back `clean` with each changed text file in the diff and in the export; CI fetches full history.

Outcome vocabulary is `clean`, `clean-with-successors`, `not-converged`,
`not-reviewed`. The round itself reports successorKeys as `not-converged`; the
collection gate decides which leftovers pass as successor candidates. A checked
dangerous finding closes only by an agreed fix on a later head: the checker
verifies it gone and the reviewer no longer reports it. No model selects a
stage outcome.

Roles [code-review](references/model-policy.md#roles) and
[code-review-checker](references/model-policy.md#roles) resolve separately with
native subscription auth and a known model family for each role. The pack checks
both before launch and again at the round, which uses the roles pinned for the
attempt. The roles default to different families. Saving a same-family pair
triggers a warning and the review report marks it «одна семья». Either role moves by
the product file alone, without pair records. Each launch has its own read-only permissions and a
neutral working directory, with user/project configuration, hooks and connectors
excluded. Codex gets a temporary auth-only CODEX_HOME and a native catalog with
write/delegation tool selectors removed. Each launch probes its live tool list;
unknown tools or MCP startup fail closed. Claude retains USER/LOGNAME for native
login and reports its startup tool list; a tree under a denied credential directory
is refused before any model call. Human reports name each engine, requested model,
all observed served models (init, fallback events and modelUsage), family
and observed boundary, including unknown observations. The [dataset instructions](evals/code-review/README.md) state the
credential-read limitation and required live boundary tests.

## Workbench role validation

[Register the trusted products](references/install.md#register-products-outside-chats)
outside Workbench. The installer calls `buildWorkbenchRoles` for every
registered product and every Claude profile of the machine: `~/.claude` and
each `~/.claude-<name>` with a plugin registry, plus any explicit directory
passed via `--profile`, listed in the optional machine file
`workbench/profiles.json`, or set in the installer's `CLAUDE_CONFIG_DIR`.
Installation works with a permanent Mono checkout (`--config`) or without one
(`productRoot: null`, fetching verified release tags via `--repo` or
`--source` / `darkdepot/mono`). Profile names are the `ready.json` `packRoots`
keys, with deterministic `claude-dir-<slug>-<hash>` names and `profileDirs`
entries for folders outside `~/.claude*`. A session's profile is the realpath
of its `CLAUDE_CONFIG_DIR` (default `~/.claude`); a profile missing from that
list is refused with a request to reinstall. A profile may link its `agents`
folder to another Claude profile's real `agents` folder.
Without `ready.json` the checks report that Mono for Workbench is not
installed on this machine. The fingerprint covers the binding,
physical copies, profile, connector names, roots, pack version, templates, policy, guard,
settings, choices and routes. A missing binding blocks publication.

For the orchestrator's pre-release check, use a fixed, isolated copy of
the candidate pack and a private registry with a verified `probe` for
every product. Outside chats, in the normal operator account, run

```sh
node "$pack/scripts/workbench-products.mjs" "$registry"
node "$pack/scripts/workbench-probe.mjs" prepare "$registry"
```

Keep the real HOME, profile, process and session logs. The command adds
uniquely named read-only definitions to each profile's agents directory. It prints
the separate pointer under `~/.mono-agent-workflow/workbench-probes/`
keyed by the physical candidate path. No account, permission, plugin or
working pointer changes. In new private chats run the
[session commands](references/workbench.md) from this candidate, adding
`--probe` to `product`, `before`, `check` and `after`. Never use a fallback.
When done, or after interrupted preparation, outside chats run
`node "$pack/scripts/workbench-probe.mjs" cleanup` from that same copy.
Cleanup revokes readiness first and removes only recorded files with
matching identity and bytes. Retain personal edits for explicit recovery.

### First transition in an open Mono chat

Only the host orchestrator runs this experiment. The transition scripts are
probe tools only; keep them out of the normal launch and installation paths.
Keep the working installation and both original transcripts intact. Choose the
probe profile explicitly (recorded in the manifest, e.g. `claude-depot`), use a
private Mono registration for `darkdepot/mono`, team `MONO` in `darkdepot`, and
the verified read-only target `P-MONO-414` (`b99a8e08-71b8-4e1a-b27a-6b7c3223cef0`).
Start two dedicated Mono Workbench chats in the chosen profile before any
preparation, outside the six acceptance chats and the separate 0.75.0 case: an
unused test chat that has never adopted a candidate and a control chat that
stays idle throughout. Check the chosen profile's settings and agents directory
for leftover probe entries and record SHA-256 checksums of the profile settings
and working `ready.json` before preparing anything.

1. Record both Workbench IDs, Claude session IDs and physical session directories.
   Outside Workbench, verify the PR head and extract its trusted Git archive
   to a fresh private directory under `~/.mono-agent-workflow/workbench-probes/`.
   Use physical paths. Set `pack` to this read-only copy and keep it through
   cleanup. If the Worker runs from `.old`, the head must already include
   MONO-907 from main. Never borrow a patch or restart a service.
2. In one initial assignment have the test chat run
   `node '/absolute/path/to/head/scripts/workbench.mjs' host` from its own
   directory using that copy. Require `workbench` and record the call ID,
   Worker executable path and head. Stop before preparation on failure.
   Host recognition alone leaves the Claude registration to `verifyChat`.
   In the same assignment have the chat run
   `node '/absolute/installed/pack/scripts/workbench-install.mjs'` once from
   its registered checkout, substituting the actual installed path. Check its
   successful result against the installed path. Have it wait quietly for the
   private signal. Record the installed version and working pointer hash
   outside the chat. Let both turns finish. From now on send no messages,
   reloads or commands to either chat. Never change timestamps, copy histories
   or substitute IDs. Prepare the private input file outside the archive,
   replacing every example value with the measured values:

   ```json
   {
     "profile": "claude-depot",
     "registry": "/private/probe/products.json",
     "installed": "/absolute/installed/pack",
     "test": {"claude":"test-session","workbench":"test-chat","cwd":"/registered/mono-test"},
     "control": {"claude":"control-session","workbench":"control-chat","cwd":"/registered/mono-control"}
   }
   ```

3. Run the supervisor in an interactive window with
   `node "$pack/scripts/workbench-transition.mjs" prepare "$input"`.
   Preparation checks the U2 `sysctl` monotonic clock against Node before any
   write, fails closed on any clock failure, checks both file-time refusals
   (step 1) and the old path comparison (step 2, exit 0). The candidate holds
   read-only U4 files for this `(profile, session, installation)`: the rules
   list, `rules.md`, and a role record whose path carries a >=128-bit random
   mark only referenced from `rules.md`. Two temporary `mono--trial-`
   definitions use the Handoff and Linear scout routes in the chosen profile.
4. Type `signal` in that terminal. Check that the installed path comparison
   now exits 1. The supervisor installs its `ConfigChange` (`asyncRewake`) and
   `PreToolUse` entries in the chosen profile's `settings.json`, waits at least
   10 seconds of active time on the U2 `sysctl` clock, and publishes the second
   edit (`readyAt`). Leave both chats alone. The wake and any `PreToolUse`
   refusal name only the rules list path. The test chat must adopt strictly by
   read-only `Read` calls in order (rules list, each rule file whole in one
   `Read`, role record — no `Bash` or state writes for adoption), which the
   detached supervisor verifies in both `file.content` and un-trimmed
   tab/arrow line-numbered encodings and records on the U2 `sysctl` clock.
   Pending adoption triggers at most one wake per slot at 0, 15 and 30 seconds
   of active time. After adoption, the chat reads `P-MONO-414`, launches the
   `handoff` + `handoff-linear-scout` pair via `order`, and returns the
   confirmed pair result to the main chat. Both adoption and the confirmed pair
   return must fit inside the same 60-second active-time window from `readyAt`
   on the U2 `sysctl` clock (the timer never restarts). The supervisor then
   publishes the repeat edit (step 5, no wake) and the busy-step signal during
   `hold` (step 6, refusal with challenge answered by `seen` in the same turn).
5. Type `collect` to inspect live progress or `finish '{"test":...,"control":...}'`
   with the re-verified Workbench and Claude IDs. The collector waits for a
   confirmed main turn end (`stop_hook_summary`, no pending calls) and fails
   silence if any visible assistant text appeared from the signal through turn
   end (only standalone `<!-- linear:status:quiet -->` is hidden). The control
   chat must have zero new rows.
6. On finish, EOF, interruption, loss of the foreground process or ten-minute
   expiry the detached supervisor restores the chosen profile's settings and
   removes the recorded probe files without touching other profiles or the
   working pointer. Verify the profile settings and working pointer hashes
   match before and after. For repeat cleanup run
   `node "$pack/scripts/workbench-transition.mjs" cleanup --profile "$profile"`
   from the same archive. Remove the operator's archive and input only after
   checking cleanup.

Record «Живой прогон» in the Issue with the head, profile, host check, U1
steps, outcome, primary evidence (both U2 active-time durations from `readyAt`
to adoption and to confirmed pair return, chain reads, pair models/efforts,
IDs before/after, wake count, visible replies, control silence) and cleanup.
Refusals at steps 1, 2 and 6 are expected. Legacy field `u13` reports step 2.
Interpret `outcome` as follows:

- «неверная регистрация» stops the probe without waking the addressed chat.
- «канал не сработал» means no wake was delivered.
- «провал перехода» includes adoption or confirmed pair return exceeding 60 s
  active time from `readyAt`, a tool refusal before execution (including auto
  mode), a message-prompted transition, or a stop under the old rules.
- «провал тишины» means the main assistant displayed any visible text from the
  signal through the confirmed turn end, including a version notice or reply
  after `seen`.
- «успех» requires confirmed silent turn end, read-only U4 adoption and
  confirmed pair return both within 60 s active time on the U2 clock, all seven
  steps, and clean restoration.

### Installed role checks

Repeat after installation without `--probe` with the verified installed pack in fresh
private chats, reading only the same preassigned project per product.
Pass the exact project key for the query and the expected UUID to both
Handoff and its scout. Keep one chat open while checking another, then
return to the first.
Reject a neighboring project, an old role and a foreign helper. Verify the
actual child and nested model and effort before acting and at completion.
Never issue live writes during either pass.

Only native Claude subscription routes are supported. Use a fresh build for `checkWorkbenchRole(bundle,
name, bytes)`. A matching file proves its contents only.

The default `work` build describes all roles. Use `design-paper`, `design-wonder`
or `design-figma` according to the selected tool. Only the built-in
`mcp__linear__` connection is eligible. Each role lists its exact tools, optional
subset, model, effort and permitted helpers. Only Discovery can call the
builder. The Agent and Task hook blocks calls even when Node or the hook file
is missing. Pass scout tasks as text since Linear and web scouts cannot read files.
Stages check Git history and PR discussions themselves using paths from the
code scout. For Handoff the parent runs the independent draft reviewer.
Handoff still owns both reviews and cannot publish without the required results.
QA reads the issue by `launch.issue` after receiving the full assignment,
then checks the returned UUID. `launch.id` identifies the run.
Connector prefixes come from each profile's own settings (`~/.claude.json`
for `~/.claude`, otherwise `<profile>/.claude.json`) and are saved in
`ready.json` `connectors`. For Paper, Figma, Wonder and Exa the installer takes
a user MCP server of that name, then a server of an enabled user plugin
(`mcp__plugin_<plugin>_<server>__`), then a connected claude.ai connector
(`mcp__claude_ai_<Name>__`), otherwise `claude_ai_Paper`, `claude_ai_Figma`,
`claude_ai_Wonder` or `claude_ai_Exa`. A changed connection needs a full
reinstall. Web search can fall back to built-in tools when Exa is absent.

The `probe` build keeps the routes and helper boundaries, removes commands,
web search, design and write access and limits Linear to project reads.
QA only gets `Read` to inspect its own definition. In private chats check
only the assigned project and the roles themselves.

Before release and after installation, use fresh private chats on every profile
to confirm the loaded name changed, the actual model and effort match, parent,
Handoff and its scout read the same project and foreign helpers are refused.

### Operation boundary, rollback publication N+1, and adapter recovery (U5, U6, U11)

`scripts/workbench-operation.mjs` (installed alongside `workbench-boundary.mjs`
under `<root>/hooks/`) manages the single machine operation record
(`<root>/workbench/operation.json`, created via `linkSync`, single-writer checked),
U5 operation-boundary waiting before locks/pause (30-minute active-time holder
report on the U2 clock, single helper receipt acceptance by order ID, dead sessions
never hold), U11 pre/post-switch selection (Probe 25 strict `>` boundary and entry
ban from first lock until `readyAt`), U6 rollback as a new publication `N+1` with
`ready.json` switched last (pub-0 atomic `RENAME_SWAP` with verified byte-copy
fallback, Probe 41), probe-root read-only baseline rollback with U9 controlled-fault
restoration vs probe termination, and U6 in-chat adapter recovery verifying adapter
SHA-256 hashes and rejecting revoked rights before writes. `pack-install.mjs --detach`
starts the isolated installer process and returns the operation ID immediately;
`--operation-status <id>` reads recorded outcome after adoption. Verified by
`scripts/workbench-rollback.test.mjs`.

### Temporary launchd agent, proven-death locks, and read-only process return (T5)

`scripts/workbench-agent.mjs` runs a temporary user-domain `launchd` agent (`gui/<uid>`,
plist in `<root>/workbench/op/<opId>/agent.plist` mode `0600`, `KeepAlive: { SuccessfulExit: false }`,
`ThrottleInterval: 1`, `ProcessType: Interactive`, `LegacyTimers: true`, clean minimal env
without test hooks or provider keys, no `~/Library/LaunchAgents` and no login autostart).
It stages a SHA-256-verified copy of the agent and rollback installer, validates U2 clock,
stale locks, repo/config access and read-only `probeLoginStatus` (with process-group kill on
30 s timeout in `scripts/login-preflight.mjs`), waits `> ThrottleInterval` before writing its
ready mark, runs a 30 s U2-clock pulse watchdog child (refreshing `pulse.json` on an unref'd 10 s timer
while awaiting long recovery/rollback steps and waiting on a live `op.child` after restart), never kills a live installer for a slow step
(all shared step thresholds in `INSTALLER_STEP_LIMITS_S` and `AGENT_COMMAND_TIMEOUT_S` are 10 minutes and log a warning to the
operation log and stderr; recovery/rollback triggers only when the active process tree is dead or
has had zero operation-record/heartbeat progress for 30 minutes of awake U2 time — applied both to `op.installer` and to a running
or restarted rollback `op.child`, with `procStart`-verified process-group kill — and retries on the
next tick if `killGroupFn` returns `killed: false`, throttling repeated failure warnings to at most once per minute per step and reason in the agent log only without duplicating to stderr; both `isolated()`
in `scripts/pack-install.mjs` and the agent's rollback child redact secrets — including signed URL query
parameters — before truncating and write to the 2 MiB rolling `<root>/workbench/agent-logs/<opId>.log`,
emergency rollback reuses any persisted `tempRepo` and sanitized `packSource` — stored only when a source URL was actually used, never from `MONO_PACK_SOURCE` under `--repo`, with URL userinfo/secret query params stripped and runtime auth tokens taken only from env at fetch time — `--detach --mode rollback` checks factual rollback state before creating an operation and leaves foreign progress journals untouched until real work starts, and `rollbackOrigin` / `rollbackIntent.originalReason` &
`originalStep` remain immutable across rollback retries), supports only `close`, `rollback` and
`collect` modes (no new tag, never calls a model directly; Mode 3 `collect` verifies completed
sequential U4 chains via `verifyU4Chain` and records adoptions automatically through
`recordAdoption`, keeping broken or incomplete chains refused and closing `operation.json` once
every selected session holds a verified adoption; sessions without a U4 bundle that became
orchestrators after install receive a clear fresh-chat refusal across U3, `workbench-install.mjs`,
and `workbench.mjs`), enforces max 3 failures (or active
holder -> `rollback-incomplete` + exit `0`), and cleans up only after `collected` or closed
operation (persistent outcome outside opDir first, `launchctl bootout` last with max 3 attempts
and leftover cleanup on next run). `scripts/runtime.mjs` creates lock files atomically with
`linkSync` and continuous open descriptors, implements proven-death `reclaimLock` (positive-control
`lsof` for empty locks/settings locks without `packInstall`/empty `.reclaim` markers, `lockTreeDead`
for full holders and `packInstall` settings locks, prior boot for group-less `launch.lock`), and
adds gapless `transferLock` + adopted-lock handoff in `withLock`. `scripts/workbench-operation.mjs`,
`scripts/workbench-boundary.mjs`, `scripts/workbench.mjs`, `scripts/workbench-install.mjs`,
`scripts/orchestrator/launch.mjs` and `scripts/orchestrator/task-change.mjs` implement read-only
process return («Возврат процесса») for dead operations (matching SHA-256 places bypass installer
`halt`/U3 hold/entry ban without touching owner `halt`; dead operations with `readyAt` allow the
releasing Mono orchestrator only the verified ready `pack-install.mjs`/`deploy.mjs` recovery call),
plus post-pause selection re-check for 0.75.1 first transitions. Verified by
`scripts/workbench-agent.test.mjs`.

### Non-blocking updates, integrity verification and crash recovery (MONO-1090)

`scripts/pack-install.mjs`, `scripts/pack-update.mjs`, `scripts/workbench.mjs`,
`scripts/workbench-install.mjs`, `scripts/workbench-holders.mjs`, `scripts/workbench-operation.mjs`,
`scripts/orchestrator/launch.mjs`, `scripts/qa-setup.mjs`, and `scripts/deploy.mjs` publish updates
without stopping active work:
- **No adoption ceremony or entry locks:** U3 `PreToolUse` hook injection, U4 adoption checks,
  U5 open-chat waiting, U11 post-switch selection checks, history scans, `П5` Codex launch blocks,
  and unfinished-journal Workbench entry locks are removed. Running sessions stay on their own
  bound release; newer installs supersede leftover `landing/install/v<old>.progress.json` files
  instead of refusing.
- **Installer serialization only:** `pack-install.mjs` holds only `pack-install.lock`. It never
  acquires global product `dispatch.lock`/`launch.lock`, never writes installer `halt` to
  `control.json` (explicit owner `halt` remains enforced in `orchestrator/launch.mjs`), never
  polls/blocks on process holders or direct launchers (`launchesClosed`), never stops/restarts
  watchers en masse, never removes `mono-bench-*` directories, and never scans/locks QA task
  directories on first install (`recordLegacyQaPublications` is a no-op).
- **Atomic verification, rollback and auto-drain:** Release integrity (`verifyTree`, `--commit`,
  place/pointer SHA-256 in `verifyBeforeDecision`), atomic pointer switch, crash-recovery
  finalization (`finishPostDecisionFinalization`), and rollback remain intact. `scripts/deploy.mjs`
  accepts ready/installed operations without waiting on open chats (`collecting`), and
  `scripts/pack-update.mjs` keeps a newer update request queued (`waiting`, no bootout) when a live
  operation is running and drains it automatically once the running operation finishes.
Record for each product and profile the old and new names from the session listing,
the Handoff and scout models and efforts from their actual calls, the project
UUID and the rejection. Do not copy chats. Missing proof stops the release.
Keep the previous complete bundle available for rollback. After `publishWorkbench`
switches `ready.json` and verifies the new publication, `pruneWorkbenchAgentFiles`
refreshes durable per-file SHA-256 records and `supersededAt` timestamps in
`workbench/agent-files.json` (preserving recorded hashes across same-tag
reinstalls that reset `progress.workbench.created` and keeping them after sets
are archived). Under a non-blocking shared probe lock (skipping pruning if a
probe update holds its lock, and re-reading probe hashes inside the lock right
before moving), it moves superseded Mono-owned `mono-<product>-wb-<hash>-*.md`
role sets (both older hashes of active products and leftover sets of products
retired from `workbench/products.json`) into
`~/.mono-agent-workflow/archive/agent-files/<date>/<profile>/` once they have
been superseded for at least 3 days (legacy sets with no `supersededAt` record
start a 1-day clock on the first prune run rather than trusting file `mtime`),
always keeping the active `ready.json`, rollback (`previous`), and probe hashes,
and expires archive date folders older than 30 days. Going forward, files with a recorded hash move only on exact SHA-256 match so user
edits stay untouched; legacy files without any recorded hash fall back to Mono
frontmatter matching because archiving is reversible within the 30-day retention
window. Cross-volume `EXDEV` moves are skipped in place (never copy+unlink),
and non-Workbench, symlinked, hardlinked, or unknown-product files remain
untouched. A rollback to a pack without Workbench support must revoke readiness
and preserve personal edits.
A repeat full install before publication keeps each profile's original `agents`
target from the first attempt so rollback and retries never target a moved folder.
### Workbench session checks

Host and adapter selection (`scripts/workbench-host.mjs`) reads passed context
(`MONO_HOST`, `MONO_WORKBENCH_CLIENT`, `CLAUDE_SESSION_ID`, `CLAUDE_CONFIG_DIR`,
`ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`, terminal/Desktop variables,
registered checkouts and profile session files) without walking process
ancestry (`ps`/`lsof`/`codesign`) or refusing commands by launch location.
`verify.mjs`, `skills-run.mjs`, `skills-suite.mjs`, `workbench-probe.mjs` and
`workbench-transition-profile.mjs` run identically from Terminal and Workbench
chats. Process-ownership checks before signaling foreign processes remain in
`retire.mjs` and `runtime.mjs`. The parent session journal is optional and
parsed incrementally when present via a checkpoint
(`~/.mono-agent-workflow/workbench-cache/journal-*.json`) bound to file path,
session, working directory, `dev`/`ino`, byte offset, and full-prefix SHA-256;
replacing, truncating, or editing any already-parsed bytes falls back to a full
re-parse from byte 0. Synchronous `PreToolUse` admission guards and blocking
full journal replay are removed (MONO-1082, MONO-1076): a rejected or failed
tool call returns an error to the agent without poisoning the stage,
schema/read order is not gated beyond the host, and a new tool or unfamiliar
profile name never locks the next turn.

Use [the parent and role commands](references/workbench.md). For isolated
tests, the synthetic home mirrors the installer. The session only reads
the installed files. Under the Mono orchestrator root, `workbench/ready.json`
contains the installer's `productRoot`, the primary `packRoot`, `packRoots`
and `connectors` keyed by profile, `mode`, `version`, `owners` and `products`.
The first profile in name order supplies `packRoot`. Each product has a pinned
`binding` and `profiles` mapping every profile name to its full fingerprint. QA lives
under the selected product’s own state root even for identical issue keys.
The parent checks the assigned issue before QA can open a pass. All Mono roles (scouts, stages, QA, standalone `issue`, and `handoff-check`) inherit the host's tools directly without Mono `tools` or `disallowedTools` lists, without Linear tool-name requirements (`render`, `launch-claude`, `requireTools`, `missingLinearTools`), and without role-based Linear entity or field allowlists (MONO-1080, MONO-720); response normalization remains intact. Every generated Workbench role set includes the standalone `issue` role (routed via `stage-handoff`): with `target='{"create":true,"projectId":null}'` it confirms the registered team, creates at most one projectless Issue in that team, reads it back by returned UUID, may finish its own stage comments/record on that Issue in the same session, and returns the key and UUID (also surfaced by `workbench.mjs after` under `created`) so the operator can register the UUID in `targets.standaloneIssueIds` before Delivery (`dispatch.mjs`) or any other role admits the Issue. For U12 local Handoff rights verification across both probe and work publications, every bundle includes the local `handoff-check` role (same model/effort as `stage-handoff`), and any session present in U27 sources (registry, completion receipts, manifests, or `publication.testIds` — including handed-over, isolated, retired, or unarchived IDs) receives only `handoff-check` alongside a separate non-background `PreToolUse` delivery-ban entry on `^mcp__` (`onFailure: "block"`, no manifest read, no expiry, removed only once every listed ID has a completion receipt). Candidate probe roots accept `revokedRights` (e.g., `handoff:PostComment`, rejected for work roots); `after` evaluates the proposed `PostComment` description through the real `inspect`/`replay` path with the checked bundle's work Handoff rights and zero delivery attempts (`разрешило бы`, `отказ`, or `недоказательство` on early mode/connection refusal). U25 handover marks `handedOver: true` per session only after work adoption, expected U12 allow on the work publication, and zero deliveries, then removes the session from the candidate-2 manifest; any failure isolates only that session without work rollback and keeps the candidate-2 root until all six hand over. Follow the
[Workbench assignment checks](references/workbench.md#worker-and-qa-assignments)
for dispatch and state refresh. They bind the snapshot and QA membership
to the parent's Linear reads. Worker retries and resumes recheck product
state before taking locks. Preserve `workbench/owners.json` during recovery
even when reverting to a version with a single-product pointer. Completed 0.73.0 QA confirmations remain readable only in
the installer’s state. New launches always require the product binding.
The progress file saves the previous pointer
and plugin versions for each scope before any replacement, even on repeats
of a tag. The restored pointer requires matching caches and roles. Otherwise
the journal remains open for a full retry.

#### Publications and U27 session classification

For releases carrying `scripts/workbench-publication.mjs`, the installer writes
a single `workbench/publication.json` per root (`work` or each labeled isolated
probe root under `~/.mono-agent-workflow/workbench-probes/<label>`) covering
all verified profiles under one incrementing publication number. A pre-existing
0.75.x installation without `publication.json` is recognized and verified as
publication `0` by its `ready.json` and release checksums. Readiness (`ready: true`
and `readyAt`) is recorded after `installed` and profile verification; U3 hook
injection, U4 adoption checks, U5 turn waiting, and U11 selection checks are
removed (MONO-1090), so active sessions continue without interruption while
new sessions pick up the active publication.

Session membership (U27) is resolved fresh on every decision by Claude ID across
the digest-checked test registry (`workbench/test-registry.json`), completion
receipts (`workbench/retired-receipts/<workbenchId>__<claudeId>.receipt`, whose
presence unconditionally isolates the ID even over `handedOver`), probe manifests
and the monotonically growing `testIds` set carried in every publication record.
Probe roots isolate their pointers, publications and hooks from the work root and
from each other, and out-of-process cleanup removes only its own probe artifacts
(including any leftover legacy labeled hook entry). Acceptance
sessions linked to a candidate root (U25) keep their candidate manifest until
handover and adopt a ready work publication directly without transferring
candidate adoption or triggering work rollback on link errors.
Installation and release verify all products. At runtime
`scripts/workbench-install.mjs` verifies all caches and the selected
product’s roles in each profile. A local failure leaves other products available. On entry or resume, run the latter from the current
profile's cache. Repeat this pair check before delegation, continuation,
a parent write and completion. An isolated read-only probe uses its own
probe pointer and pack. Each session and hook uses its own
`packRoots` entry, settings, definitions and session logs. Use
`<root>/hooks` as hookRoot. The hook and `<profile>/agents/<name>.md` must
match the fresh build and predate the session, as must the pointer. Any
unfinished `landing/install/*.progress.json` blocks work even after a pointer
switch. Only installed or rolled-back records with no active pause are final.
Publishing the pointer and restoring all profiles belong to installation.

Generated Workbench roles do not attach synchronous `PreToolUse` per-call
admission hooks (`scripts/workbench-hook.mjs` and `workbench.mjs guard` are
pass-through with optional best-effort logging via `MONO_WORKBENCH_HOOK_LOG`).
`workbench.mjs product`, `before`, `after`, `checkLaunch`, and
`checkWorkbenchState` do not block on full journal replay, mandatory readback
ordering, `ToolSearch` schema loading order, prior rejected calls, new tools,
or unfamiliar profile names; reading the session journal is optional and Linear
response normalization remains intact. Keep testing writes on synthetic data only.
for that order, even when an earlier request completes out of order.
Each continuation inherits those revocations. Check the parent's latest
team, project, issue and document evidence before acting and at completion,
including the independent QA read-back. A parent read cannot supply the
helper's own proof of access. For project QA, match each build member and
head to the product state and recheck its assignment before publishing
expectations or starting the pass. A new publication check revokes the old
confirmation before verifying the assistant again. A transient parent read
can be retried with a fresh request in the same turn.
An explicit read refusal invalidates the affected evidence. Linear scouts
also check their stage and the coordinator. A creation receipt binds both
identifiers. Reread the new issue before writing again or finishing.
The tester must reread comments and issue resources even for a pass
without video. The orchestrator must independently read both after the
tester's final reply in the same turn. Earlier observations can prevent
a duplicate write but cannot confirm publication. When Claude Code persists a
large `RetrieveEntities` comments response to a file instead of inline JSON, Workbench does
not permanently block the helper or parent; it rejects writes and read-back
until comments are reread from the first page in smaller `limit` pages.
In Workbench both forms of QA report require a successful SubagentHandback
receipt before publication. A pause needs a separate continuation.

## Validation

Run full verification and Claude scenario runs (`skills-suite.mjs`, `skills-run.mjs`)
from a terminal outside Workbench.
The host check runs before any checks or scenarios. A Codex-only suite may run
inside Workbench. For Codex Design use a separate test home with memory at
`<home>/.mono-agent-workflow/design/<product>/memory.md`. Design and subsequent
record checks in the chain use this home. For a mixed suite set separate
`designMemoryFile.claude` and `designMemoryFile.codex` paths. Claude keeps its
existing home. A standalone Codex Design record check requires the same
`designHome` as the run. Only Design gets the archive write grant.

The `workbench` step in `scripts/verify.mjs` discovers every
`scripts/workbench-*.test.mjs` file except those already listed by another
step. It fails if no files remain. `workbench-roles.test.mjs` runs once in
`agent-launch`. Run `node --test scripts/workbench-transition.test.mjs`
for the isolated [first transition probe](#first-transition-in-an-open-mono-chat)
and its test discovery checks.

`node --test scripts/workbench*.test.mjs scripts/agent-launch.test.mjs`
checks the Workbench definitions, host-inherited launch paths, and reproducibility.
Live profile checks follow the [Workbench procedure](#workbench-role-validation).

Bot-limit fixtures: `node --test scripts/gate.test.mjs scripts/deploy.test.mjs scripts/delivery-runtime.test.mjs` cover first green, red/pending CI, restart/fixes, empty policy, new/legacy certificates, and retained CI/owner blockers. Check-run bot responses are synthetic; recorded PR 244 replies remain in `scripts/fixtures/claude-pr-replies/`. A live silent-bot → timed Ship → Deploy merge check before review is separate evidence; skill scenarios run through the orchestrator in test Linear (U3).

Fixture children: worker and collector launches are detached, so a fixture that starts them guards its scratch directory with `scripts/test-fixtures/fixture-processes.mjs` (stub owner watchdog, a janitor for a killed test, and an after-test check that no process naming the directory survives); `node --test scripts/fixture-processes.test.mjs` covers the guards.

Wiki: `node scripts/docs-check.mjs` checks the pages in `docs/` against the repository. It fails on missing frontmatter or source files, on a repo count that no longer matches (`--write` rewrites the number of a well-formed mark and nothing else), on a count mark that is not on one line around a number, on a skill folder, reference or template without a row on its reference page, on a dead relative link, and on a page whose sources are not recorded in `docs/sources.lock.json`. The keys of `pages` in that file are the list of pages the wiki site shows. The check also fails on a page the site could not show, naming the page and the line: markup outside the set (level 2 and 3 headings, paragraphs, flat lists, tables, fenced code, bold, inline code, links to a wiki page, to a pack file or folder and to `https://`, count marks), a link to a section of a wiki page, a link that is not plain `[text](address)` on one line, two files in `docs/` with the same name, because the file name is the page address, and an order not written exactly `0` on `docs/README.md` or the order 0 on any other page, because the site shows the record with order 0 as the start page. Whatever it cannot read strictly it rejects instead of interpreting. Text inside code is not judged, and dotfiles are not repository content. `scripts/fixtures/wiki-markup/` holds the samples of allowed and forbidden markup that the wiki sync program's test also runs; the other rejections are cases inside the check's own test. A page names its sources in frontmatter as files, or as `file#anchor` for one section of a long file such as this handbook. A source that changed since the page was last read is only reported, on a green run too: read the page against it, fix the text if needed, then record it with `--stamp <page>`. `node --test scripts/docs-check.test.mjs` covers these cases, every markup sample and the command itself (`--root <dir>` points it at another copy) on scratch copies. Change a page in the same PR as the change that makes it untrue.

Wiki sync program: `scripts/wiki-sync/program.js` is the one file an agent will carry into Framer to put the pages of `docs/` on the wiki site. It has no imports and uses nothing of Node: the file is the word `return` around one named async function called in place, its settings (repository, branch `main`, folder, collection name, an empty forced failure) are the first lines inside the function, and its text is plain ASCII, as the delivery probe has proven. It holds no `\u`, `\x` or `\/` escape, because a layer on the way into Framer decoded such escapes in a live run and so changed the fingerprint; the Russian words of the settings are built from character codes. The first part of the function is the transfer of a page: frontmatter becomes the record fields (title, address from the file name, section, order, summary, and an optional tagline, the short line under the title on the cards of the start page, empty when the page has none; the section is one of the four of the collection and absent only on `docs/README.md`, the order a whole number up to 9999, title, summary and tagline plain text), the body becomes the record text as HTML, each code block leaves the text as a separate element with its language and exact line breaks, and every page gets an outline, counts and the shape the comparison with the site reads. A table header with no text is not carried, count marks are cut out of the text and the summary, a link to a wiki page becomes `/wiki/<file name in small letters>`, the address its record gets (`docs/README.md` becomes `/`), a link to a pack file or folder goes to GitHub on the settings branch with its anchor kept, and an `https://` link stays as it is. A folder link is recognised by its trailing `/` alone: a folder linked without it gets a file address, which the test catches for the pages in `docs/` by looking at the repository. The program reads the same markup set as the page check and is stricter where Markdown could be read two ways (a bare `*`, a backslash, a code block without a known language, two kinds of block without an empty line between them, two spaces in a row, a tab or a character a reader cannot see): anything outside the set is an error with the page and the line, and one failed page does not stop the others. The second part is the run, and a call without an argument is the run. It first reads `scripts/wiki-sync/program.sha256` from the settings branch on `raw.githubusercontent.com` and stops before anything else when the fingerprint of its own text is not the recorded one or was not read. Then it reads `docs/sources.lock.json` and the pages from the same branch; an unread, broken or empty list stops the run before the first write, an unread page or a page with markup outside the set is a failure of that page alone and its record is not touched. The site shows the record with the order 0 as the start page and keeps it out of the menu, so the run stops with `start-page-order` before any Framer call when `docs/README.md` has another order or another page has 0. On the site it needs exactly one collection named in the settings with the fields Title, Slug, Section (the four sections), Order, Summary, Tagline and Body as HTML, and a project that can be published to production; otherwise it stops with `site-unreadable`. Pages are handled in reading order (by `order`, then by path), so new records are added in that order: the site links each record to the one added before and after it. It compares every page with what Framer reads back, by structure and text (blocks, bold, code, links, list kind, heading level, table header, code blocks, fields), and writes only what differs. A write is rehearsed on a draft record first; for a new page the checked draft itself then becomes the record in one write that gives it the title and the address, so no unchecked record ever stands at a real address; an existing record is copied (the copy is compared with the record before it gets its work name, and one that differs is only removed), replaced and read back, and when the read-back differs, or a write of the replacement breaks off, the spoiled record is removed in the same run and the copy takes its former title and address, which the report lists under `restored`; the other pages are still written and published. The spoiled record is removed only while its copy is there to take its place, and a page left without a record, with a returned copy that is not what the record was or whose check broke off, or with a new record whose check broke off holds the publication of that run. This hold lives only in that run: nothing on the site records it for the next one. A write that breaks off elsewhere leaves only work records behind: the draft or the copy the run has just made is removed, and one that cannot be removed holds the publication until a later run clears it; a copy that stays under the address of a listed page holds the publication of that run. A record without a page in the list is removed only after the GitHub file list of the branch came whole and has no such file under `docs/`; the file list is asked for only then. While a record without an address is in the collection it is named in the report and no record is deleted in that run. There is no lock: the draft and the copy carry the time in their address (`wiki-sync-draft-…`, `wiki-sync-copy-…`), a work record of another run stamped less than ten minutes from now, before or after, seen before the first write stops the run with `other-run` («идёт другой запуск»), one further away is a leftover that the run clears (a leftover copy goes back in place unless the record equals the page, and of two copies of one record the older one ends as the record; before each step the run looks at the record again, so what another run has already put back is left alone; a returned copy that does not read back with its title and address as a published record holds the publication; a leftover that cannot be cleared is reported and the run goes on). A draft titled `<title> Copy` at `<address>-copy` (or `<title> Copy 2` at `<address>-copy-2`, the names Framer gives a copy) next to the record of a listed page is the copy of a run that died before naming it: it is removed, listed in the report under `cleared` and never reported as a deleted page; a draft at such an address with any other title is an ordinary record. Any work record in the collection at the end holds the publication, and the run looks for them once more after Framer has answered about its publishing state, right before it publishes. The site is published when the run changed something or Framer reports unpublished changes. The report is one object: `program`, `hash`, `length`, `branch`, `status` (`updated`, `up-to-date`, `failures` or the name of a stop), `created`, `updated`, `deleted`, `restored`, `cleared`, `failures` with the page and the reason, `published`, `writes`, and `liveCheck` with `liveUrl`. After the publication step the run reads the live site at `liveUrl`: every page it read without a failure, the start page for `docs/README.md` and `wiki/<address>` for the others, each with a `?wiki-sync=` mark that gets past a cache, and compares the text layer named `Body` (the page is read only up to the end of that layer, so menus, titles, styles and scripts around it do not count; Framer renders each code block once per breakpoint, each copy in an `ssr-variant` wrapper hidden on the other breakpoints, so only the copies of the first variant met in the layer count) with the counts the transfer gave for the file: headings, tables, table rows, code blocks, the first paragraph, the texts of the cells and of the code blocks. These counts prove that the page opens with its text and catch a changed structure, table cell, code block or first paragraph; an edit of a later paragraph, a list item or a heading text keeps the counts and so is not seen by the live check. A record removed in the run must be gone from the links of the start page. Right after a publication Framer serves for a few seconds an empty shell without that layer or the full page of the publication before, so every page that is not yet settled (with its text, equal to its file, and for the start page without links to removed records) is read again, up to nine rounds ten seconds apart; an empty answer never replaces a full page read before. When something still differs after the rounds and the publication was free, the run publishes once more and looks again; what still differs is a failure of that page (`the live page: …`), a removed record still linked is a failure of the run. When the publication was held or failed, `liveCheck` only names what the site shows, because the run has failed already. `liveCheck` holds `pages`, `matched`, `differences` with the page and the reason, `stillInMenu` and `republished`. `scripts/wiki-sync/agent-instruction.md` is the instruction for the agent of the Linear automation: take `program.js` and `program.sha256` from `main` on `raw.githubusercontent.com`, run the text whole and unchanged in one call in the Framer project «Mono Wiki», check that the report is there, its `hash` equals the recorded fingerprint and its `branch` is `main`; `up-to-date` without failures is «вики актуальна», `updated` without failures lists what changed, and anything else (a failure, another status such as `other-run`, a fingerprint or branch that does not match, a program that did not run) is one task for the owner with the page, the reason and the report. Right after a merge raw may still serve the old text, so a fingerprint mismatch is retried twice five minutes apart. The agent never edits the pages, the program or the collection. What the delivery probe and the first live runs proved is kept in `scripts/fixtures/wiki-delivery-probe/README.md`. An argument exists for the Node tests only: `{ mode: "convert", pages }` returns the transfer, `{ mode: "run", api, fetch }` runs against a stand-in Framer and network, and an argument next to the real Framer API stops the run. The trial site is fed from the branch `wiki-sync-trial`, which holds a build with that branch in the settings and its own fingerprint; the forced failure of the settings exists for that build and names one page whose replacement is spoiled on purpose. `scripts/wiki-sync/program.sha256` records the SHA-256 of the function text, so any edit of the function needs a new fingerprint in the same change. `node --test scripts/wiki-sync.test.mjs` takes the function out of the file text unchanged and calls it with page texts: it carries all pages of `docs/sources.lock.json`, runs every sample of `scripts/fixtures/wiki-markup/` (allowed samples give exact record text, forbidden ones an error naming the page, and whatever the page check refuses the program refuses too, on listed cases and on random bodies), checks the file form, the fingerprint, the settings and that the function reads no outside name beyond the language itself, the Framer API, the network, `crypto` and `setTimeout` (only for the pause between rounds of the live check; a stand-in run may pass its own `pause`), and runs the whole program against a stand-in Framer, network and published site (which renders each code block twice, once per breakpoint, as Framer does) built from the answers recorded from the real one in `scripts/fixtures/wiki-sync/framer-readback.json`: every stop, the failures of one page, the rehearsal, the return from a copy, leftovers, deletion, two runs at once in many orders, the live check (a matching site, an empty first answer read again, the page or start page of the publication before read again until it is current, a difference gone after one more publication, one that stays, a page that never opens, a removed record still in the menu, a held publication that only reports), and that a second run writes nothing.

Pack installation fixtures: `node --test scripts/pack-install.test.mjs` uses fake Claude/Codex/Antigravity CLIs and temporary profiles; it covers interrupted installation, immutable rollback targets, holders, dual-file pins, tree proof, fresh-session discovery, the separate opt-in Antigravity step (digest ownership, login precheck, own-copy rollback, skip/removal) and the wave cycle.

The recorded [Claude PR publication probe](references/worker-contract.md#claude-pr-probe)
on Claude Code 2.1.316 / pack 0.42.0 confirmed replies, thread resolution and PR
comments with existing transport permissions. Use one bare `gh api` per Bash
call. A denial means retry the same write once, bare; only a second denial
of the bare write stops delivery with «нет права публиковать ответы» (MONO-577). Raw GitHub responses and denied/successful
session fixtures for the next Ship work live in `scripts/fixtures/claude-pr-replies/`
(its [README](scripts/fixtures/claude-pr-replies/README.md) records the `COMMENTED`
read-back, the bot mention and the PR #244 cleanup);
replay them with `node --test scripts/claude-delivery.test.mjs`. Replay does not
replace the orchestrator's live GitHub check before merge.
The model-policy scan treats only the exact recorded journals and launch JSON
paths as historical data; neighboring documentation and executable code remain
checked. Provenance reconstructs the original journal hashes after removal of
one leading empty line; all recorded JSON content is unchanged. The bare-denial
scenario is synthetic; the recorded compound denial is not evidence of no rights.
Instruction sentences and descriptive qualifiers stay free to reword: tests check
archive/version structure and recorded behavior; review checks instruction meaning.

Наблюдённые способы поднять безопасную копию и сохранить доказательства для
веба, терминального пака и мобильного симулятора собраны в
[рецептах QA](references/qa-recipes.md). Там же — результат загрузки WebM в
Linear, ограничения пробы, требования к хосту и время шагов. Замок стенда
берёт только проверка на симуляторе, веб-проверка его не ждёт. Это справочник;
тестировщик [mono:qa](skills/qa/SKILL.md) использует его на хосте.
Проверка сертификата: `node scripts/qa-certificate.mjs <report.json> <expected.json>`;
[отдельный шаблон](templates/qa-output.md) описывает task/project, короткий и
given-version сертификаты. Ожидания связывают id, точный текст и источник; scenario нельзя исключить или заменить no-behavior.

Text hints: `node --test scripts/prose-check.test.mjs` covers every hint on masked examples and the exit code 0.

Run before completing a change (independent steps run in parallel; `MONO_VERIFY_JOBS=1` runs one step at a time):

```bash
node scripts/verify.mjs
```

The entry point includes `git diff --check`, syntax checks, artifact/workflow checks and isolated plugin runtime fixtures.
Every check has a stable id and a weight (median seconds on a GitHub runner). `--list --machines <n>` prints the
plan that splits the checks between n machines; `--machine <i>/<n> --report <file>` runs one part and writes its
result. GitHub runs the parts as `verify <i>/<n>` jobs side by side. The final `validate` job starts with them,
waits for every part and passes only when `--collect` finds one green report per machine for this exact commit
and plan, covering every check once. A red, cancelled, skipped or missing part fails `validate`, the only check
merge and release read. Without options the same checks run on the local machine.
On a local run the runner scales outer jobs with CPU cores (counting macOS
performance cores first) and memory up to 12 (12 on an 18-core, 128 GiB Mac;
override with `MONO_VERIFY_JOBS`), and caps multi-file `node --test` steps to
`floor(cores / jobs)` files at a time (at least 2 on 8+ core hosts for suites
with 5+ test files, up to 4) so large suites stay concurrent without
oversubscribing the host. For local diagnostics on a clean checkout, use
`--report /tmp/verify.json` and then `--rerun-failed /tmp/verify.json` on the
same commit and plan. The retry updates that report and checks combined shard
coverage. CI and the review gate do not import local reports.

A heavy check can declare `shards: n`: it runs as n processes, and each keeps every n-th top-level test of its files
through `scripts/test-fixtures/shard.mjs` (`MONO_TEST_SHARD=k/n`). Every shard records each file's test count and
the tests it kept; the run fails unless all shards saw the same tests and together kept each one exactly once.
A test file of a sharded check imports `test` from that helper instead of `node:test`.
`scripts/validate-workflow.mjs` splits the same way by named, weighted sections (`shardSections`); its partial modes such as
`--handbook-only` run whole. In PR CI (`--pr-scope`), diffs strictly inside `docs/`, `changelog.d/`, `plans/` or `SECURITY.md` plan only doc/changelog checks while keeping `validate` green; pushes to `main` and local runs always run the full plan.
A green run also prints both reading budgets from `scripts/read-budget.mjs` (delivery and Deploy): bytes, ceiling and remaining bytes.
Its session-audit step runs every `*.test.mjs` of the project skill `.claude/skills/session-audit/scripts/` (not part of the pack) on synthetic fixtures without listing the files.
It also runs the recorded code-review round and evaluation fixtures:
`node --test scripts/code-review.test.mjs scripts/code-review-eval.test.mjs scripts/code-review-real.test.mjs scripts/code-review-login.test.mjs scripts/code-review-cause.test.mjs scripts/claude-login.test.mjs scripts/login-preflight.test.mjs`.
These prove parsing, coverage, launch boundaries and result calculation; host
isolation and live model quality remain host checks, as described in the
[review dataset](evals/code-review/README.md).
Checker calibration treats unclear gold danger as dangerous; removing it blocks release and leaves calibration incomplete.

Design approval regressions cover legacy `paper=`, new `canvas`/`tool`, mixed or
incomplete fields and a damaged latest record through the shared reader and the
`design`/`route` commands. Run them with
`node --test scripts/idea-gate.test.mjs scripts/design-gate.test.mjs scripts/skills-records.test.mjs scripts/project-config.test.mjs`;
config cases accept Wonder and omitted defaults and reject unsupported tools.
`node --test scripts/design-tool.test.mjs` covers the ask-once choice: unset asks,
a set tool does not, the first named tool is recorded, an old main file keeps its
bytes and an attempt pinned before the choice still verifies (AE4).
Paper guard regressions use a real stdio relay fixture for two allowed test files,
missing/foreign IDs and forbidden actions: `node --test scripts/skills-catalog.test.mjs`.
All post-Idea scenarios require the project-bound Brief, including a seeded Brief
that a stage only reads (`scope: project`). Empty/unclear scenarios compare the
native baseline and every write: no unapproved change to the current essence,
decisions or exclusions; a proposal belongs in Open questions. Approve/correction
rubrics check consent links, owner thoughts and read-back. Handoff approve seeds
a filter conflict with the approved PRD and requires reconciliation before the
package record. `references/brief.md` selects all six stages. These behavioral
scenarios run on the orchestrator host; unit fixtures prove the checker only.
The live Design approve/correction/empty and main-file scenarios run on the orchestrator host,
not in a delivery worker; local fixtures do not certify live stage behavior.
It also runs the [skills host probe regression](evals/scenarios/probe/README.md):
recorded window replies from both hosts and the Claude text-before-window defect/control.
Run it alone with `node --test scripts/skills-probe.test.mjs`. These local samples
do not certify host isolation, Linear writes, Design or client screenshots.
Host drivers and the trace checker are documented in [skill QA](references/qa-skills.md).
The Codex startup read retry audits the entire failed turn and its completion before resuming.
Run a scenario with `node scripts/skills-run.mjs <request.json>` or check its native
trace with `node scripts/skills-trace.mjs <request.json>`. The active catalog uses
word replies only. Question roles, approval/start outcomes and anchors are fixed
before the run; a required rubric judges their meaning against the native document.
A short summary links to the document ID and body hash read before showing and
freshly after the reply; updatedAt is auxiliary. A record read from a comment list,
whose rows carry no address, is linked by `#comment-<id>`; a Design summary links the
canvas of its approval record while the named PRD stays bound by the reads. A package
start carries the hash of the `mono-package` fence content, equal to the record header. Corrections change only the named
passage. The driver starts a following stage only with predefined scenario permission
and a native post-reply action after the current stage rubric passes. Canonical
document identities come from native responses, including slug lookups. Harmless
deferral wording is allowed; exact forbidden offers and the semantic rubric remain
blocking. The production driver, checker and record verifier select window mode
only for tested versions before 0.43.0; current versions retain the window ban.
Claude background-task yields and pending completion notifications wait for a fresh
completed parent stage summary; progress before the notification-processing turn
cannot trigger an owner reply. A consumed native notification permits the
completed parent turn; host-injected Skill bodies and resumed developer/system
context never become owner replies. Claude scenarios permit one logged neutral
idle continuation, then keep repeated progress unverified. Idea
presentation titles stay outside the canonical four-section approval; absent
presentation bindings remain unverified. Markerless legacy choices require an
explicit scenario label (`expectedWindows.role: "choice"`); the checker still
reports malformed cards and summaries stranded before an async window. Codex
window answers require the native reply envelope with the tested call and question
identities; plain chat and replies to other calls remain unverified. New tool
work ends earlier progress; the last visible presentation after that work must
appear in the final summary. Reasoning, blank messages and delayed results of
earlier calls cannot hide that presentation. Only non-target free questions can
omit options; target windows always require the scenario decision, advice,
reason and valid options, including in role-less historical contracts.
Historical acceptance uses real native window answers and the current conversation
rubric. Linked approval records still bind the shown version after the answer;
Claude child events cannot supply that owner-visible presentation or replace the
last parent summary.
Historical Claude windows retain that parent summary across message IDs; newer
parent text replaces it, and parent service work invalidates it.
Historical record verification requires every native window check and the digest-bound
conversation rubric to pass. The tested version selects this path: text-reply
metadata cannot bypass historical windows. Named corrections share the text path's
snapshot and project-body checks, accepting only the authorized revised artifact.
Rubric input includes the actual summaries, questions,
native answers and following responses. Missing scenario policies, rubric input or
judgment remain unverified. Approval requires an actual approving option label or
the scenario's exact correction text; arbitrary prose cannot grant authority.
Offline Claude answers may come from the already verified native receipt.
Every historical scenario source, including each additional trace, requires its
own window expectations, policy and native answer proof. All source exchanges
enter the combined rubric; missing evidence stays unverified, and any failed
source or record dominates an unverified one. Resume fingerprints include native
answer journals. Codex refusals use the same call/question reply envelope as
other window answers and grant no approval authority. Historical Idea creation
compares the project description with the canonical three sections while the
approval snapshot binds the complete shown presentation. Native issues may omit
the team: the fixed dump resolves it through project metadata or complete team
reads before reading exact status UUIDs; ambiguous teams keep status verification
unverified without discarding the issue dump. A status written as a name in another
letter case or as a status type resolves only to a single status of that catalog. Recorded window failures remain
failed even if later native answers or trace reads are missing.
Resume can explicitly re-prepare bindings after a rubric digest exists; the old
judgment is discarded and only the new digest can certify the annotations.
Historical Codex sources omit owner rubric input only when a completed additional
trace has no assistant text, window calls or writes. Scenario response anchors
use stems/alternatives; malformed questions and unauthorized records still fail.
The AC1 guard reads all files under `skills/` and `templates/`, plus
`references/owner-dialog.md` and `skills/orchestrate/`, for retired window
labels and answer-list formatting. History and old fixtures are outside that scope.
The suite saves the native trace, writes and fresh dump with their rubric digest.
Review that saved evidence, then use the same request with `resume: true` to
continue without rerunning a completed stage. Changed evidence or digest refuses
resume; failed and unverified rubric results still block the next stage.
Binding preparation targets one saved stage and preserves completed earlier
rubrics; native notification enqueue times, tool-name listings and rendered Linear
mentions do not change the verified owner or record history.
Extra replies, questions, completed turns, forged quotes, early writes and unfinished
main/scout activity remain blocking. Approval scenarios may declare a bounded
`clarifications` policy for pre-approval product questions (strictly blocked from
matching approval/start offers or granting write consent, and hashed into
`rubricInput` so the rubric distinguishes genuinely needed questions from
unnecessary re-asking). See [skill QA](references/qa-skills.md).
The [scenario catalog](evals/scenarios/README.md) holds six Mono stages and 19
scenarios, with per-host question roles and probe-derived seeds. Scenario replies are fixed before the run. Fresh seed routes are
checked before the stage starts. Select a committed
`base...head` with `node scripts/skills-select.mjs <request.json>`, then pass that
saved selection and the explicit index path to `node scripts/skills-suite.mjs
<request.json>`. The optional `qa.skills` recipe connects any product's own index/hosts/perChange.
Use configFile/expectedFile/taskExpectedFile in selection to save scenario × host
expectations in task-expected.json. Per-change selection can be disabled while
acceptance still selects the full catalog, including direct selection with an
empty or stage-only diff. Release selection uses the catalog's
explicit release plan: all six stages once in one fresh project per host, without
Linear seeds. It requires an orchestrator start reason for the separate transition
after Design, and retains rubric/record checks before each next stage. Its generated
report lists all four clients as unverified until host-side capture supplements it.
The [acceptance key](evals/scenarios/acceptance/key.json) names the exact historical
conditions, required screenshots, fixed-version controls and real gate decisions;
a different failure or a report color does not satisfy the key. Mono's own config is activated
only after 0.42.0 is installed. The expected items are frozen before the first host call;
removed scenarios are refused. Main paths use short chains in one fresh monotest
project, other neighbors use their own seeds. Design requires a request-supplied
Paper file list (`paper.fileIds`, sandbox first) and the neutral pre-execution guard.
Wonder is outside this harness; its first acceptance is a live task after release. These data files are not part
of normal required reading. Project manifests use the Linear Project UUID (`RetrieveEntities` `id`) as `id`;
invalid or required missing manifests fail that stage, leave later chain stages unverified,
and preserve the suite result while other units continue. Seed prompts request
only their recipe's data. A manifest is required by an expected `project` record,
a seed or a chain member; standalone Idea approval and correction require it.
An unanswered standalone Idea forbids project creation and needs no manifest;
an absent seed pointer means `unverified: seed not completed`, before the stage starts.
Every stage's manifest is compared field by field (`id`, `name`, `url`) with
the existing project, including the first stage with its validated seed pointer;
JSON key order does not affect identity. If an unverified stage omits its own
manifest, its validated seed project still routes fresh record reads; next-stage execution
also requires predefined permission and a post-reply action; it does not trigger another seed or promote the stage to passed. A passed
stage still requires its own manifest.
The suite requires a Git checkout at `packRoot` on `selection.head`, with no
tracked changes or untracked execution files. It checks again before and after
each stage; unversioned scratch copies have no silent override. Stage file rules
include consumed contracts and references. If no stage maps a change under
`skills/`, `references/` or `templates/`, selection is explicitly `uncovered`
(CLI exit 2), and the suite returns `unverified` rather than a zero-item pass.
Extra stage questions outside scenario policy fail.
Design alone grants the test product memory directory, its `approved/` archive,
and a fresh export run directory;
its approval reason anchor is advice, without requiring the next stage name.
Paper exports to the owner's Downloads without a path parameter. The guard copies
only files named by that result into the run directory, verifies size and SHA-256,
then rewrites their paths; foreign paths and symlinks are refused. If deleting an
original fails with EPERM/EACCES, its path is logged and listed in suite-result's
`exportLeftovers` for the orchestrator; other failures remain errors.
Design archives the returned files normally.
Unit preparation failures persist completed items, fail that unit and leave its
later chain unverified while independent units continue. Empty selection is
`not-required` (CLI exit 0), never a pass. Scout definitions select their launching
stages; missing project manifest paths are refused before prompt generation.
A scenario with `continuation: "same-session"` hands its conversation to the next
non-Design stage of its chain, as in the owner's session: Claude resumes the session
(`--resume`), Codex resumes the thread in the same private home with this stage's
MCP servers. Design always opens its own session and returns to that parent, so
Discovery → Design → Tech Evaluation → Handoff keeps the last two in Discovery's
conversation; a Design scenario cannot declare a continuation. A scenario `chain`
lists earlier scenario keys in pipeline order and selection runs them as one unit.
A continued stage skips the workspace read its conversation already made, and its
evidence holds only its own turns (Codex writes the rollout tail as `trace.jsonl`).
A reply step with `intent: "inherited"` moves without a question and without a
driver answer under an earlier recorded consent. It must be the last step, show
its summary, ask nothing and pass its declared response; an undeclared skip fails
as before. A record under an inherited step (MONO-485) keeps its machine form and
names outside fences («Согласие наперёд:») a `mono-forward: granted` comment of this
Project. The suite passes every earlier passed text stage of the chain as
`forwardEvidence`; the grant must be the write that followed a real owner reply
declared `forward: "tech"|"package"|"start"`: a quoted grant with the same words, a
decision grant matching that reply's `decision` anchors (MONO-568); the record repeats
a decision grant's line byte for byte next to the reference. Scope, PRD and Design
versions, revokes and the owner line are checked against the
fresh dump; between the words and the record only an interjection marked
`continues: true` may be an owner reply. An approval record carries a grant only
for a reply that declares `forward`.
A step with `intent: "interject"` sends its `reply` as a real owner message after the
completed turn that shows its summary and asks nothing, for example a correction in
the middle of a chain; a later step must carry the stage's answer.
The stage driver takes each run's permitted stages only from its launch argument in
that run's MCP config (a resumed host restarts it), never from a file the stage can
write; its schema lists only the fixed stage vocabulary, so a continued stage starts
what its own run permits rather than what an earlier stage's schema listed.
Focused checks: `node --test scripts/skills-catalog.test.mjs scripts/skills-window-roles.test.mjs scripts/skills-continuation.test.mjs`.
The shared audit bounds real MCP actions to monotest/Paper and a local stage-driver
control tool, and requires a workspace read before writes. Every main/child rollout
shares that boundary; replies and completion stay tied to the main thread.
Cleanup still signals the process group after its leader exits. A fixed 500 ms
grace bounds held pipes; timeout remains a failure, and normal exit retains its
evidence verdict. ESRCH and macOS EPERM for an exited leader stay quiet.
The exit event is sufficient even before exit fields update. Other signal errors
are kept in `cleanupErrors` without changing the original verdict or timeout.
Codex accepts completion on the final allowed iteration before reporting the
turn limit; an unfinished scenario still fails and the default remains 32.
Host information remains open: unknown events and
non-tool blocks are ignored, other native host items and dynamic exec access are
notes. Exec audits tool names, without command lists or a JavaScript parser.
Host tools default to `"*"`; all monotest tools are available after confirmation.
The private Codex home retains a disabled Linear transport and approves test MCP
servers. A startup read race retries once. Native proofs still require linked
host evidence, native text, delivered replies and fresh completion. The default
stage budget is one hour; text checks retain the full native trace.
Run `node --test scripts/skills-{owner,run,trace,probe,proof}.test.mjs`.
MONO-291 release/window regressions: `node --test scripts/skills-release.test.mjs
scripts/skills-records.test.mjs scripts/skills-process.test.mjs scripts/skills-catalog.test.mjs`.
The fixed dump includes raw team status lists and resolves exact UUID/name pairs.
It records every page of issue labels for the project teams and the workspace
under `labels/`, with a cursor request alongside each raw response. A label ID
can resolve through the issue's team, the workspace, or a scoped native read
completed by the stage before its write. When an unfiltered response omits label
ownership, the dump checks each workspace team's catalog to establish which labels
are workspace-wide. The record verdict identifies the source
of each resolution. Old dumps still use the stage's native reads when present.
The text comparison resolves a Linear project tag to the project key only when
the tag's ID equals the UUID in the run's `project.json`.
Claude tool discovery, synthetic
skill timestamps, rendered Linear chips/links and driver-initiated 137/143 exits
have paired regression controls. These fixtures do not certify live client screens,
ordinary-session isolation, measured per-change cost or release acceptance.
Codex audits after a turn and cannot promise pre-execution refusal; isolation comes
from the test home and servers, not from command strings. A mechanical pass still
needs the conversation rubric and live orchestrator proof. Standalone synthetic
checker parity remains MONO-294; scenario sets, record checks and QA gates are
later package work.
Scratch validation copies include the scout-hook template. Runtime fixture files run sequentially to isolate their deadline assertions from concurrent process startup. Process-cleanup tests advance controlled driver clocks only after real child output or leader exit: startup load consumes no test budget, while the timeout and 500 ms cleanup bound remain asserted against live leaders and held pipes. CI runs it on PRs and pushes to main. Required handbook sections and all 34 rule links are checked structurally; a renamed target section fails with the rule number. Tests also remove required handbook sections and exercise model-policy detection on README. Passing link checks establishes addressability, not semantic truth.

Use focused checks while editing:

```bash
node --test scripts/qa-certificate.test.mjs scripts/qa-evals.test.mjs scripts/project-config.test.mjs scripts/landing-drain.test.mjs
node scripts/validate-workflow.mjs --fast
node scripts/validate-workflow.mjs --handbook-only
node scripts/validate-workflow.mjs --model-policy-fixtures
node scripts/read-budget.mjs
node scripts/validate-plugin.mjs
claude plugin validate . --strict
node scripts/lint-mono-artifacts.mjs
node --test scripts/route-gate.test.mjs scripts/design-gate.test.mjs scripts/tech-gate.test.mjs scripts/initiative-gate.test.mjs
```

Runtime tests use scratch plugin folders; the real sandbox-boundary test runs outside a worker sandbox and reports an explicit skip when nested sandboxing prevents it. Installation, live production QA, deploy and owner acceptance are separate evidence boundaries, never implied by a local green check.

Skill record checks: `node --test scripts/skills-records.test.mjs scripts/qa-certificate.test.mjs scripts/qa-gate.test.mjs`.
A separate monotest-only read process dumps the fixed project/documents/issues/comments
checklist after each stage. The script schedules every read and saves native raw
responses; the model never writes dump files. Successful seed writes need the
expected project/route; strict payload/history checks apply to scenario writes.
Project status matches the identity supplied by the write (id or name).
Any unverified item retains its status while the chain gathers later evidence;
only a real failed stops that chain. Native write results use complete fresh
cursor chains; working MCP calls stop the suite. Manual-removal links require a
successful mutation; reads and errored or missing results never suggest deletion.
Record counts use the stage gates’ block scanner and record locations: project
comments for approvals/start, document fences for Research. Prose mentions and
task logs never count as records; real duplicates still fail. Short input types match
the canonical approval/start marker names exactly; suffixed names do not match.
Native CommandExecution metadata identifies quoted shell command data inside exec;
MCP names in that data are not record calls. Actual unbound monotest calls stay
unverified, and native McpToolCall records are always retained.
The suite reports scenario/host, duration and unique monotest task count. Missing
native evidence stays unverified. The unchanged landing gate requires passed;
MONO-279's exact expectation/source binding is included. See [record proof inputs](references/qa-skills.md#свежий-дамп-и-сверка-записей).

Record checks apply to every supplied native trace, including scouts and dump
children. Owner-conversation expectations apply to the main trace; additional
traces opt in with their own expectations while retaining the full call, terminal
and record audit. Supported literal Codex exec arguments are decoded before
start/transition checks, matching direct-call authority.
In multi-stage traces, the preceding reply determines the source stage and
permitted destination of each transition; earlier consent cannot authorize a
later deferred start. Each dump read must
provably start after all scenario writes; missing
or overlapping order stays unverified. Native times and Claude's hash-bound
driver process interval support offline replay; request times and file mtimes do
not. Public live excerpts retain their original native clock evidence.
Page reads use fixed per-tool arguments, preserved across the cursor chain;
search filters cannot prove an exhaustive project dump. Approval binds the last
owner-visible text of the decision turn. Native MCP completions need a linked
literal invocation to prove a fresh read preceded the approval write; an excerpt
without that invocation remains unverified.
Dump host/capacity failures remain unverified and get one isolated retry. Both
attempts are retained and audited; observed write violations stay failed. A
non-binding unverified dump continues its chain without becoming passed. Linear heading gaps and
trailing empty lines normalize without changing text, paragraph or code checks.
Codex approvals use delivered native rollout answers; its `{thread,prompt}` sent
journal is not a Claude event stream. Live3 regression excerpts include that journal
and the scripted dump's own rollout, matching the suite's record-check inputs.
Stored Markdown comparison accepts Linear's link wrappers, list markers,
self-links on bare file-like tokens, backslashes before prose square brackets,
spacing at heading/list boundaries, the indent of a list item's continuation line,
the dash count of a table delimiter row and CommonMark's edge-space trimming of a
code span, while retaining paragraph breaks and code text.
Package starts require Handoff's native start/delegate button; other approvals
still require an approval answer.
Version bindings use the gate's existing record parser and a native read before
display. Surrounding prose, a different decision window or a repeated cursor
cannot make an approval or incomplete dump pass.
