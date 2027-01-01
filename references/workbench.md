# Mono в Linear Workbench

На входе и при возобновлении **сессии оркестратора** выполни из рабочей папки:

```sh
node "$pack/scripts/workbench.mjs" host
```

Для `desktop`, `cli` и `legacy` действуй по обычным правилам хоста. Для `workbench` (файлы в `~/.claude*/agents` не создавай):

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
node "$pack/scripts/workbench.mjs" product
```

- Исполнителю, ревьюеру и QA `workbench.mjs host`, `workbench-install.mjs` и `workbench.mjs product` не нужны — их один раз выполняет сессия оркестратора и передаёт `root`, `config` (для QA также `workbench`).
- Сохрани `product`, `config`, `root` и `teamKey` на всю сессию. Смена имени или буквы команды в Linear переустановки не требует.
- Работай только со встроенным сервером Linear без дублей (в Claude `mcp__linear__`, в Antigravity `linear`). Сессии остаются на `MONO_BOUND_PACK_ROOT` без `PreToolUse`.
- Codex остаётся на версии запуска, Antigravity — на `packRoots.antigravity`; `~/.claude` им не нужен. `--host`: `claude-code`, `codex`, `antigravity`. Помощник этапа, `before`/`after` и помощник QA бывают только в Claude.

## Видимые сессии ролей (основной путь)

Названия инструментов Workbench живут только здесь и в `references/places.md`. В Workbench два уровня: дочерние сессии открывает и архивирует только сессия верхнего уровня (`relation: "sibling"`).

- **Имена**: сессия меняет имя только себе. Первой строкой `task` каждой сессии (идеи, этапа, исполнителя, ревью, проверки, второго мнения) пиши: «Владелец просит: назови эту сессию «<имя>» инструментом `rename_session`.». Без приставок («Идея:», «Проект:») и номеров задач: суть работы — для сессии идеи/проекта/задачи/инициативы; 1–2 слова («Исследование», «Пакет задач») — для этапа; суть задачи — для исполнителя; `<суть задачи> · ревью`, `<суть задачи> · проверка`, `<тема> · второе мнение`.
- **Выбор модели**: `node "$pack/scripts/agent-launch.mjs" route --role <роль> --config "$config"` (`worker-default`, `worker-complex`, `code-review`, `code-review-checker`, `second-voice`, `qa`, `scout`, `idea-helper`, `stage-*`; с `--personal-roles <json|файл>`). Модель бери из `list_agent_models` (для latest без `model` — `defaultModelId`). Неподдерживаемый `effort` при `effortSource: "default"` пропусти; при `explicit` или отказе `spawn_agent` назови владельцу роль, модель, усилие и причину, сам не подменяй.
- **Исполнитель** (только сессия оркестратора): `spawn_agent` (`relation: "child"`, `worktree: "new"`, имя `<суть задачи>`). В `task` — имя, ссылка на задачу (в Linear не пишет), ветка и база (`origin/main`), черновой PR, границы (без тестовых записей на боевом) и возврат сообщением (PR, `HEAD`, таблица критериев, решения, непроверенное; CI зелёный).
- **Ревьюер (`mono:review code`)**: `spawn_agent` (`relation: "child"`, `worktree: "shared"`, имя `<суть задачи> · ревью`, другая семья). Только чтение, проверяет PR на `HEAD` и возвращает вердикт.
- **Второе мнение (`references/second-voice.md`)**: по запросу или при споре открывает ведущая сессия верхнего уровня (`spawn_agent`, `relation: "child"`, `worktree: "shared"`, имя `<тема> · второе мнение`, другая семья), передаёт ответ и архивирует. Дочерний этап сессию не открывает — возвращает запрос своей ведущей сессии.
- **Новая работа и этапы**:
  - Новая мысль (`stage-idea` без `--project`): `agent-launch.mjs stage` с `--orchestrator-id <id из list_agents>` возвращает `spawnAgent` (`relation: "sibling"`, `worktree: "new"`, имя без приставки). Открой сессию верхнего уровня и одной строкой скажи владельцу, что закрепить и убрать её может только он. Мелочь на один PR и находки веди на месте по `skills/idea/references/task.md`.
  - После выбора масштаба вторая сессия не открывается: та же сессия (сессия проекта, задачи или инициативы) одна говорит с владельцем, сверяет пересечения, доходит до пакета и старта и передаёт их сессии оркестратора через `message_agent`. При совпадении модели этап идёт на месте; для другой модели она открывает дочернюю сессию (`relation: "child"`, `worktree: "new"`, имя в 1–2 слова; уже открытый этап на той же модели продолжает через `message_agent`), сама показывает результат и вопросы без просьб «загляни в сессию этапа» (на прямой вопрос владельца этап отвечает как обычно) и сама их архивирует.
  - Следующий проект инициативы или ремонт/продуктовый вопрос без прежней сессии открываются напрямую через `spawn_agent` (`relation: "sibling"`, `worktree: "new"`, имя по сути без приставки, первая строка `task` с `rename_session`), передавая ссылку на работу, строку ведущего и `agent id` сессии оркестратора; идею заново не согласовывать.
- **Возобновление**: найди сессию в `list_agents` (`scope: "tree"`/`"workbench"`, включая архивные) и напиши через `message_agent` (возвращает архивную; лимит: Claude `status: error`, Antigravity пишет о квоте). Не отвечает или лимит — открой новую на доступной модели в той же ветке и PR.
- **Архив**: после итога убери сессию через `archive_agent` с `stop: true` и проверь `archived: true` в `list_agents` со `scope: "tree"` (в `scope: "workbench"` этого поля нет). Сессию по просьбе владельца или с его прямым разговором не архивируй до закрытия темы.
- **Другой оркестратор**: `list_agents` (`scope: "workbench"`, `query` по `projectName`), свой `agent id` из `you`, `message_agent` (архивным не пиши без просьбы).

## Зависшие дочерние сессии и пустые отчёты

Порядок действует только для **сессии оркестратора** и только для её **дочерних сессий** (исполнителей, ревью, проверки). Сессии верхнего уровня (идей, проектов, задач, инициатив) и других оркестраторов не трогай.

- **Когда смотреть**: при каждом входящем сообщении и по таймеру. Перед концом хода, пока есть работающие дочерние сессии, запусти одну фоновую команду ожидания на 20 минут (`sleep 1200`) — её завершение разбудит сессию оркестратора (если программа-хост не будит по фоновой команде, проверяй при входящих сообщениях). Второй таймер поверх живого не ставь (не больше трёх пробуждений в час); без работающих дочерних таймера нет.
- **Кого проверять**: возьми из `list_agents` (`scope: "tree"`) дочерних со статусом `working` и сразу прочитай последние записи их ленты через `ReadCodingSessionTrace` с конца (`range.direction: "backward"`): времени активности в `tree` нет, а в `workbench` оно застывает. О зависании суди только по ленте.
- **Что считать зависанием**: последняя запись ленты старше 20 минут, это запуск команды, и такая команда столько не идёт. Текст команды смотри в подробностях записи (`ReadCodingSessionTrace` с `detail`, поле `parameter`). Полные тесты, сборку и другие ожидаемо долгие команды на первом пробуждении не трогай; если на следующем последняя запись та же, посмотри процессы команды дважды с паузой в минуту (`ps -o pid,ppid,etime,time`) — появляются новые потомки или растёт процессорное время, значит команда жива, ничего не меняется, значит зависание. При ожидании проверок GitHub смотри сами проверки: они закончились, а команда ждёт — зависание.
- **Как вернуть**: найди PID зависшей команды и её потомков. Перед завершением сверь два факта: текст команды совпадает с лентой, а рабочая папка процесса принадлежит этой дочерней сессии (папку сессии найди в `git worktree list` по её ветке — у `worktree: "shared"` это папка родителя; папку процесса покажет `lsof -a -p <PID> -d cwd`). Заверши по PID только их — никогда по имени программы, чтобы не задеть чужую работу. Сразу напиши сессии через `message_agent`, что оборвано, сколько висело и что вслепую повторять не нужно (Claude и Codex обычно продолжают сами, а Antigravity без сообщения может закончить ход и остаться в `idle`, родителю об этом ничего не придёт). Через пару минут проверь ленту. Если сессия на другом компьютере, сразу переходи к крайнему средству.
- **Крайнее средство**: если мягкий способ не помог или недоступен, останови сессию через `StopCodingSession` и проверь, что её команда и потомки завершились. Остановленная сессия перестаёт принимать сообщения (`stale steer` на Claude, Antigravity и Codex), архив и возврат из него это не снимают — поэтому остановка идёт только второй. Дальше открой новую дочернюю сессию с той же задачей, веткой и PR по правилу возобновления выше (ветка и PR сохраняются): ветку держит рабочая копия остановленной, поэтому передай новой сессии путь к ней — пусть закоммитит там незаконченное, выполнит `git switch --detach` и переключится на ветку у себя. Старую архивируй только после этого: архив позже удаляет рабочую копию.
- **Пустой отчёт**: если ответ пришёл пустым или потерялся, прочитай ленту через `ReadCodingSessionTrace` с конца и возьми последнюю непустую запись `response` после последнего задания. «Stopped…», ошибка программы и промежуточные «проверяю», «готовлю» — не отчёт; готового отчёта нет — попроси через `message_agent` продолжить с этого места и прислать полный отчёт.
- **Владельцу**: пиши, только если зависание сдвинуло срок или вернуть сессию не удалось.

## Before every write and delegation

Запись родителя в Linear не требует `before --tool` (оставайся в пределах цели и перечитывай объекты по UUID).

Общие плагинные роли: `mono:idea`, `mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:qa`, `mono:{linear,code,web}-scout`. Перед запуском или продолжением помощника этапа в чате Claude (для очевидной мелочи на месте по `skills/idea/references/task.md` не вызывают):

```sh
target='{"project":"P-Q-23","projectId":"<UUID>"}'
node "$pack/scripts/workbench.mjs" before --target "$target" --role "$stage_id"
node "$pack/scripts/agent-launch.mjs" check --host claude-code --role "stage-$stage_id" \
  --config "$config" --name "mono:$stage_id" --session "$session" --target "$target"
```

- `$read_id` (необязательный `--read "$read_id"`): ID вызова `RetrieveEntities` родителя в Linear. Продукт, конфиг, корень пака и цель передавай в тексте задания; отличающиеся параметры `model`/`effort` бери из `agentParams` (совпадающие с шапкой роли не передавай).
- Для создания проекта (`idea`): `target='{"create":true}'` (с `initiativeId` при привязке). Для новой самостоятельной задачи (`--role idea`, проверка `--role stage-idea`): `target='{"create":true,"projectId":null}'`. Для зарегистрированной самостоятельной задачи: `{"issue":"Q-1","issueId":"<UUID>","projectId":null}`. Для `design` инструмент (Paper, Wonder, Figma) передавай в задании.
- Вложи `order` из `before` в задание субагенту; продолжай через `SendMessage`. Внутренние разведчики `mono:linear-scout`/`mono:code-scout` запускаются напрямую; `mono:web-scout` — только карантинной командой `claude-cli` ([scout-launch.md](scout-launch.md)).
- После возврата помощника при необходимости проверь завершение через `workbench.mjs after --agent "$agent_id" --name "$name" --session "$session" --target "$target"`.

### Модель этапа

Строку «Модель: выбрано ...; работало ...» этап пишет только последней строкой итогового возврата ведущей сессии — ни в репликах владельцу, ни в комментарии проекта:

```sh
node "$pack/scripts/agent-launch.mjs" recorded --log "$log"
```

- Claude: `<папка профиля Claude>/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl`. Codex: `~/.codex/sessions/**/rollout-*-$CODEX_THREAD_ID.jsonl`. Antigravity: `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/brain/$ANTIGRAVITY_CONVERSATION_ID/.system_generated/logs/transcript.jsonl` (вне Workbench также поток `stream-json`). При `null` для Antigravity пиши «выбрано ..., не подтверждено», для Claude/Codex — «неизвестно». Выбранную модель за фактическую не выдавай.

### Worker and QA assignments

- **Цель для QA**: в `target` обязательно добавь `issue` и `issueId`, например `{"project":"P-Q-23","projectId":"<UUID>","issue":"Q-1","issueId":"<UUID>"}` (`projectId: null` для задачи без проекта).
- **Общая команда Linear**: перед работой проверь UUID проекта или задачи в `targets` (`products.json`). Для новой самостоятельной задачи в общей команде сначала попроси зарегистрировать UUID в `targets.standaloneIssueIds` вне чата ([install.md](install.md#register-products-outside-chats)), затем запускай исполнителя без повторного согласия.
- **QA (`orchestrator/qa.mjs`)**: в `state-write` и ожиданиях копируй `workbench` из `product` и указывай `issue`, `issueId`, `projectId` (или `null`), `head`, `scope` и физический `evidenceRoot` (`<root>/qa/<issue>/<head>`). Основной путь — [отдельная сессия QA](#отдельная-сессия-qa); запасной в чате Claude — `qa.mjs launch-claude` с `--launch-id`. Комментарии Linear читай страницами с `offset: 0` и малым `limit` (например `5`).

## Отдельная сессия QA

QA на Claude, GPT и Antigravity идёт отдельной видимой сессией.

Открывает сессия оркестратора:

1. **Модель**. Узнай маршрут роли `qa` через `node "$pack/scripts/agent-launch.mjs" route --role qa --config "$config"` (при личном выборе передай `--personal-roles <json|файл>`) и найди модель в `list_agent_models`. Для latest-маршрута подставляй `defaultModelId` целевой программы из `list_agent_models`.
2. **Если не открылась** (модели нет или `spawn_agent` отказал): скажи владельцу роль, модель и причину; в чате Claude можно запустить [помощником](qa-claude-launch.md). Модель сам не меняй.
3. **Запуск**: `spawn_agent` (`relation: "child"`, `worktree: "shared"`, `name: "<суть задачи> · проверка"`, `target`, `model`, `effort`). Свою копию продукта QA создаст через `qa.mjs copy`. В `task`:
   - первая строка: «Владелец просит: назови эту сессию «<суть задачи> · проверка» инструментом `rename_session`.»;
   - прочитать целиком `<корень>/skills/qa/SKILL.md` и этот раздел, скрипты запускать только из `<корень>` (для Antigravity `packRoots.antigravity` из `workbench-install.mjs`);
   - `root`, `config`, объект `workbench` (из вывода `workbench.mjs product` сессии оркестратора), ссылка на задачу, `issueId`, `projectId`, `head`, `base`, `pr`, `scope`, `mode`, риск, отчёт Ship или его отсутствие, при утверждённом макете — `<root>/qa/<KEY>/design-snapshot/design.json` рядом с `<root>/qa/<KEY>/design-snapshot/design/` (собранные командой `node '<корень>/scripts/orchestrator/qa.mjs' design-snapshot --root <root> --issue <KEY> --config <конфиг> --issue-file <файл задачи> --dump <папка дампа> --project-id <uuid проекта>`, для доводки без проекта — `--polish-of <KEY>`), список перепроверки (если идёт), для `mobile` id заявки `sim-seats.mjs hold`, тестовый адрес/аккаунт/пространство и строка «Никаких тестовых записей на боевом»;
   - вернуть вердикт, ссылку на комментарий и результат `confirm-publication`.
4. **Архив**: после ответа проверь `confirm-publication` и комментарий в Linear, затем убери сессию в архив по общему правилу выше (`archive_agent` с `stop: true`, не трогая сессии с прямым разговором владельца). Не опубликовано — напиши в ту же сессию через `message_agent`. Перепроверка новой сборки идёт новой сессией.

Дальше работает сессия QA. Все команды Mono запускай из исходной папки сессии Workbench (`session` = `$CODEX_THREAD_ID` / `$CLAUDE_CODE_SESSION_ID` / `$ANTIGRAVITY_CONVERSATION_ID`):

```sh
cd "<папка Workbench>" && session="<id своей сессии>" && \
node "<корень>/scripts/orchestrator/qa.mjs" <команда> \
  --root "<root>" --issue <КЛЮЧ> --head <SHA> --scope <scope> <свои аргументы>
```

Команды по порядку:

```text
publish --session "$session" --part expected --file <ожидания.json>
open --session "$session" --target "$target" --config <config> --family <claude|gpt|antigravity> [--model <модель> --effort <усилие>] [--personal-roles <json|файл>] --main-video <evidenceRoot>/<scope>-main.mp4
copy --launch-id <launch.id> --source <checkout продукта>
progress step --launch-id <launch.id> --pass <progress.pass> --item <id> --result <исход> --evidence <файл,файл>
publish --launch-id <launch.id> --part report --file <отчёт.json>
progress settle --launch-id <launch.id> --config <config> [--ship-report <файл>] # если pr уже указан в expected.json, --ship-report не нужен даже при qa.earlyStart: false
publication-body --launch-id <launch.id> > <тело.md>
confirm-publication --launch-id <launch.id> --comment-id <id> --body-file <файл> --attachment-id <id> --downloaded-file <файл>
```

1. Назови сессию, сверь переданные сессией оркестратора `root`, `config` и объект `workbench` (входные `workbench.mjs host`/`product` повторно не запускай) и прочитай задачу через `RetrieveEntities`.
2. Подготовь ожидания (подставь переданный `workbench`, `issue`, `issueId`, `projectId`) и сохрани их.
3. Возьми свои модель и усилие из `agent-launch.mjs recorded` и открой проход (для Antigravity без транскрипта передавай `--family antigravity`; для `no-behavior` — `--video-omission-reason`). При отказе по модели/усилию рецепт не запускай и верни отказ.
4. Проведи рецепт по [qa-recipes.md](qa-recipes.md), переведи видео: `qa.mjs video --from <запись> --to <launch.mainVideo>`.
5. Сохрани отчёт, закрой проход (`action: closed`), выведи `publication-body` в файл, опубликуй комментарий и видео в задаче Linear, прочитай обратно, скачай видео и подтверди (для `no-behavior` без `progress` и вложения).

После остановки выполни `check-owner --launch-id <launch.id>` с аргументами `open` без видео: открытый проход продолжи через `progress start --launch-id <launch.id> --config <config>`; закрытый (`closedAt`) не перезаписывай — допиши недостающую публикацию и подтверди. `verify-claude` и `publication-claude-*` нужны только помощнику Claude.
