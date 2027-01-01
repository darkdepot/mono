# Оркестрация: запуск исполнителей

Часть политики `mono:orchestrator`. Читай перед запуском, возобновлением, остановкой или снятием исполнителя доставки.

## Приоритет правил и адаптер аудитории

Скилл этапа побеждает по правилам, сгенерированное задание по фактам задачи (`<корень>/references/worker-contract.md`). Исполнитель сам пишет и перечитывает свою задачу в Linear (`references/delivery.md`).

Поле `orchestration.workerAudience` (`gpt-worker` | `claude-5`) проверяется схемой `project-config.mjs`, но скрипты `dispatch.mjs` и `launch.mjs` его не читают; задание всегда передаёт точные пути, команды, хэши и критерии проверки полностью и не может смягчать правила скилла.

## Команда запуска и снимок контекста

Передавай только [задачи исполнения](<корень>/references/lifecycle.md#задачи-этапов), никогда задачи с меткой `Этап`.

Задачу проекта, который идёт в Capy (последняя строка места «Проект идёт в Capy.», `references/stages.md#место-проекта-mac-или-capy`), не запускай: её ведёт Captain.

Команда: `node <корень>/scripts/orchestrator/dispatch.mjs --issue <KEY> --root <DIR> --config <FILE> --snapshot <DIR>`

Снимок и управляющие JSON-файлы держи вне прав записи исполнителя и `TMPDIR` macOS (например, `~/.mono/decisions`, права `0700`); `--root` должен быть зарегистрирован в `~/.mono/product-catalogs.json`. Необязательные флаги (`--risk`, `--critical`, `--profile short|full`, `--role`, `--reason`, `--preapply`, `--full-snapshot`, `--live-run`, `--visible-session "<название задачи>"`, `--exhausted <движки>`, `--release true|false`, `--approach-changed`, `--size-forecast XS|S|M|L|XL`, `--open-decisions`, `--verification`, `--moves`, `--worker-writable-roots`, `--branch <ветка открытого PR>` при подхвате по `references/stages.md#место-проекта-mac-или-capy`) переопределяют значения по умолчанию из `orchestration.dispatch` (`--open-decisions` по умолчанию `0` без PRD и число пунктов в «Открытые вопросы» при наличии PRD; `--verification` по умолчанию из `orchestration.dispatch.verification`, иначе `node scripts/verify.mjs` или `npm test` с `origin/main`, без них запуск отклоняется).

Скрипт сам забирает `origin/main` вне блокировок, готовит `.worktrees/<KEY>` (сливает свежий `main` или передаёт конфликты исполнителю), собирает привязки, выжимки U12, промпт из `templates/orchestrator-dispatch.md`, запускает `spawn.mjs` и пишет строку в `ledger.md`. Отказ до запуска попытку не тратит.

Что подготовить в `--snapshot <DIR>` до вызова:
- **Быстрая сборка для короткого пути** (`mode=short` или прямая `mono-idea: approved ... consent=start`): сохрани сырые ответы Linear MCP (`RetrieveEntities` проекта с комментариями и задачи) и запусти в новую/пустую папку `--out`:
  `node <корень>/scripts/orchestrator/prepare-snapshot.mjs --issue <KEY> --out <DIR> --approval-comment <ID> --config <FILE> --input <файл1.json> [--input <файл2.json> ...]` (для `Blocked by` на прямой идее добавь `--package-issues K1,K2` и `--predecessors-root <папка>`).
  Команда раскладывает файлы, перечисляет недостающее в `missing` и сама прогоняет те же ворота, что `dispatch.mjs`. Полный пакет собирай как раньше по пунктам ниже.
- **Полный пакет или ручная раскладка**:
1. **Проект**: `issue-<KEY>.md`, `approval.md` (точный комментарий старта `by=idea idea=<id>` по актуальной `mono-idea: approved`, либо `by=owner` / `by=orchestrator`, либо для короткого пакета без `Blocked by` при «Ведёт оркестратор.» сама запись `mono-idea: approved ... consent=start`; для 2+ связанных задач короткого пакета при «Ведёт оркестратор.» пиши `mode=short ... issues=T1:<KEY>,T2:<KEY> by=idea idea=<id>` без вопроса или передай `packageIssues` в `issue-context.json`, а при «Ведёт владелец.» старт идёт после его слова как `mode=short ... by=owner` без `idea=`; старые не отозванные записи `mono-forward: granted` без ограничений действуют, а после ремонта класса 3 нужен новый старт), `approval.json` (`{commentId, createdAt, bodySha256}`), `prd.md`, `tech-spec.md` (для пакетной записи содержимое блока `mono-package`) и при наличии брифа `project-brief.md` (необязателен и для полного, и для короткого пакета). Для короткого пакета (`mode=short` или прямая `mono-idea: approved ... consent=start`) `prd.md`, `tech-spec.md` и `research/` тоже необязательны.
2. **Идея и блокеры**: из свежего постраничного чтения проекта и комментариев в Linear собери `idea/project.json`, `idea/idea-records.json` (`complete: true`), при наличии карточек соседних проектов Linear в описании их сырые ответы `RetrieveEntities` в `idea/references/<ключ>.json`, и `issue-context.json` (`{issueId, issueKey, projectId, blockedBy}`).
3. **Предшественницы**: для блокеров из `issues=` в `approval.md` положи `predecessors/<KEY>/code-report.json` (или `code-report.md`) и `merge.json` (`{issue, mergeCommit, head}`; необязательное `repo` в формате `владелец/имя` проверяет слияние в основной ветке другого репозитория).
4. **Research**: для полного пакета проекта (не `mode=short`, с даты `researchGate.since` / `2026-10-19`) сохрани `research/document.json` и `research/document.md` документа, названного в `approval.md` (проверка: `idea-gate.mjs research`).
5. **Дизайн U2**: при наличии записи U2 в задаче положи `design.json` (`{issue, recordId, images, dump}`); скрипт сам разложит PNG и JSON в `snapshot/design/` вне рабочей копии.
6. **Без проекта (`issue-only`)**: вместо файлов проекта положи `issue-<KEY>.md`, `approval.md` и `issue-only.json`. Прямо перед запуском перечитай комментарии задачи из Linear в новый файл в `~/.mono/decisions`, передай в `--owner-comments` и удали после команды (при повторе перечитай заново). Скрипт повторно проверяет `Решение владельца:` и отпечаток через `resolve-issue-context.mjs --verify-owner`.
7. **Мелкие починки и релизы**: для починки из QA дополнительно передай свежие комментарии исходной задачи через `--source-comments`; для `--release true` скрипт сам проверит `orchestration.releases.permission`, коммиты `origin/main` и утверждения задач.

`profile=short` (для `tiny`/`standard`, `critical: null`, `afk: true`, `openDecisions: 0`) вырезает нужные пункты по U12; `deep`/`risky` и `--full-snapshot` сохраняют документы целиком.

## Прямой старт

Исполнитель сразу входит в `mono:delivery` без проверки `control.state`, без требования пульса сторожа и без блокировки на старых PID (проверяется живая пара PID + `procStart`). Явный `control.halt: true` (`scripts/orchestrator/control.mjs halt`) останавливает новые запуски и продолжения, не трогая живых исполнителей; живой дубль попытки по-прежнему блокируется.

## Транспорты и модели исполнителей

Семья исполнителя из [личного профиля](<корень>/references/model-policy.md#личный-профиль) сильнее настроек продукта. Иначе приоритет транспорта из базового `<конфиг>`: 1) явный `orchestration.transport`; 2) семейство выбранной роли (`worker-default` / `worker-complex`: GPT -> `codex-cli`, Claude -> `claude-cli`, Antigravity -> `agy-cli`, при конфликте с `orchestration.transport` запуск отклоняется); 3) `codex-cli`. Активная попытка сохраняет исходные транспорт, `packVersion`, `surfaceRevision` и привязки. Сообщи выбранный транспорт в первом статусе; не блокируйся из-за функции, которой нет в клиенте.

### Выбор модели исполнителя

Для обычной задачи Codex бери [role:worker-default](<корень>/references/model-policy.md#roles), для сложной по суждению оркестратора [role:worker-complex](<корень>/references/model-policy.md#roles) с записью причины в «Решил сам:» (привязки класса риска к модели нет). Модель и effort разрешаются через `spawn.mjs --pins` из базового конфига и фиксируются в задании и `workers.json` (`templates/orchestrator-report.md`); при продолжении потока старые привязки сохраняются.

- `codex-cli`: запускай и продолжай только через установленные `scripts/orchestrator/spawn.mjs --request <json>` и `resume.mjs --request <json>`, без сессионных самоделок. Скрипт ждёт `thread.started` (до 120 с) и пробрасывает `orchestration.tools` (с откатом на `orchestration.codex.mcpServers`, `missingMcpServers` и `addTool` в `resume.mjs`).
- `agy-cli`: управляемый запуск и продолжение через те же `spawn.mjs` и `resume.mjs` на маршруте `antigravity` с наследованием среды хоста и `--add-dir <root>/reports`.

### Транспорты Claude

Обычный исполнитель Claude использует [role:worker-claude](<корень>/references/model-policy.md#roles) (или маршрут Claude для `worker-default`), сложный [role:worker-complex](<корень>/references/model-policy.md#roles) с причиной в «Решил сам:».

- `claude-cli`: управляемый запуск и продолжение через `spawn.mjs` и `resume.mjs` с наследованием среды хоста и MCP, `--add-dir <root>/reports` и внешним сбором кругов (`wait-round` на переднем плане). Запись `result` без отчёта это `completed-without-report`, не зелёный исход. Не печатай секреты.
- `claude-code-desktop`: запуск через карточку задачи; модель выбирает владелец вручную (`manually selected, actual model unverified`, неизвестные параметры равны `null`).
- `fallback` (CLI/headless): именованный фоновый субагент внутри сессии оркестратора; в `model_launch` фиксируется псевдоним и `effort_source: runtime-default`. При недоступности маршрута сообщи об этом, без молчаливой подмены.

### Видимая сессия Linear Workbench

В Workbench исполнитель может работать обычной сессией, которую владелец видит и куда может писать. Вне Workbench запускай без флага.

1. **Модель**: найди модель исполнителя в `list_agent_models` (для latest-маршрута без `model` в `spawnAgent` бери `defaultModelId` целевой программы). Если модели или `defaultModelId` нет, запусти без флага и скажи владельцу, что эта сессия не видна.
2. **Запуск**: добавь `--visible-session "<название задачи в Linear>"`. Скрипт готовит попытку как обычно, но процесс не создаёт и возвращает `spawnAgent`. Из главной сессии передай эти поля в `spawn_agent`: если `model` не задан (latest-маршрут), подставь `defaultModelId` целевой программы из `list_agent_models`, чтобы на той же программе дочерняя сессия не наследовала модель родителя; если имя модели отличается от `id` в списке, подставь этот `id`. При отказе `spawn_agent` сними попытку через `retire.mjs --mode retry` и запусти без флага.
3. **Состояние**: готовность бери только из отчёта попытки и событий сторожа, не из ответа сессии. Сессия ищется в `list_agents` по ключу в названии. Если при `scope: workbench` её `attentionState` равен `ready` или `idle`, а отчёта нет, напомни сообщением. Остановлена ли она, смотри при `scope: tree`. Зависание внутри хода так не видно.
4. **Продолжение**: простое сообщение отправь сразу через `message_agent`. Изменение задачи, повтор ревью или продолжение после остановки веди через `resume.mjs`: он сделает записи и вернёт `message`, передай этот текст в `message_agent`.
5. **Остановка**: `stop.mjs`, затем `archive_agent` с `stop: true`. Так же закрой сессию после слияния и до установки релиза, иначе она считается активной и держит установку. После закрытия задачи сними попытку через `retire.mjs`.
6. **Возобновление оркестратора**: для каждой видимой попытки (`visible: true` в `workers.json`) найди сессию в `list_agents` по ключу задачи, при `scope: tree` и `scope: workbench`, в том числе среди архивных: сообщение возвращает архивную сессию в работу. Если сессии точно нет (запуск оборвался между `dispatch.mjs` и `spawn_agent`), сними попытку через `retire.mjs --mode retry` и запусти заново.

### Переход на запасную модель

Когда у модели кончился лимит (или перегрузка не прошла за три повтора), переведи задачу сам, владельца не спрашивай. Команды с нужным движком уже названы в `EVENT:parked`:

1. `stop.mjs <KEY> --root <DIR> --reason <TEXT>`.
2. Видимая сессия: `archive_agent` с `stop: true`, затем проверь в `list_agents` при `scope: tree`, что она остановлена: `archived: true` и статус не рабочий (`idle` подходит, ход уже закончился). Скрипты саму сессию не видят, это подтверждаешь ты до запуска замены.
3. `retire.mjs --root <DIR> --issue <KEY> --attempt <N> --mode retry`: рабочая папка, ветка, PR и незакоммиченные правки остаются.
4. `dispatch.mjs` с прежними параметрами, свежим снимком (для задачи без проекта и свежим чтением комментариев) и `--exhausted claude|codex|antigravity` (несколько через запятую; со сроком сброса, как в готовой команде, `codex@<время ISO>`: после него движок снова свободен; движок без срока убери сам, когда его срок в `ledger.md` прошёл). [Какой движок возьмут исполнитель, ревью и QA](<корень>/references/model-policy.md#запасной-движок). С флагом грязная рабочая папка разрешена, слияние `main` отложено исполнителю; без флага она отказывает как раньше. `--role worker-claude` для перехода не подходит.

Задание с флагом само получает из записей прошлых попыток блок «Продолжение» (модель, причина, журнал, порядок начала) и «Строку для итогов» о смене модели, которую исполнитель кладёт в `text` отчёта. Причину владелец прочтёт в этой строке: в `stop.mjs --reason` пиши код из `EVENT:parked` (`usage-limit`, `capacity`, `rate-limit`) или короткую фразу по-русски.

- **Лимит у ревью, исполнитель жив**: тот же порядок с движком ревью; исполнитель остаётся на своей модели.
- **До времени сброса** передавай флаг и новым задачам; движок и срок держи в `ledger.md`, после срока флаг не нужен.
- **Граница**: если лимит кончился у модели, на которой идёт сам оркестратор, переход никто не выполнит, пока владелец не откроет ведущий чат на Codex или Antigravity.

### Песочница и проверка пака

Исполнитель наследует штатные настройки хоста без ограничений от Mono. Управляющее состояние и `evidenceRoot` лежат вне прав записи исполнителя; на запись выдаётся только `--add-dir <root>/reports`. На старте и возобновлении исполнитель выполняет `verify-pack-state.mjs identity` с абсолютными путями и привязками задания (`<корень>/references/worker-contract.md`); несовместимая `surfaceRevision` требует новой попытки.

### Рабочие копии, остановка и снятие

Для `codex-cli`, `claude-cli`, `agy-cli` и `fallback` рабочая копия (`git worktree add <repo>/.worktrees/<ISSUE-KEY> -b <branch>`) живёт через все фазы; после `closeout` Mono удаляет её сам в фоне, агенты не удаляют копию вручную. Копия остаётся при несохранённых правках, другом HEAD, блокировке, живом процессе или неизвестных игнорируемых файлах (например, обычный файл `.env`, тогда чистятся только известные кэши и зависимости; игнорируемые симлинки удалению не мешают).
- **Намеренная остановка**: только через `scripts/orchestrator/stop.mjs <ISSUE> --root <DIR> --reason <TEXT>` (ставит `stopRequested` в `workers.json`, перечитывает и останавливает группу процессов).
- **Снятие из `workers.json`**: только через `scripts/orchestrator/retire.mjs --root <DIR> --issue <KEY> --attempt <N> --mode retry|closeout|cancel [--closeout <Linear link>] [--repair <KEY>] [--reason <TEXT>]` (никогда вручную; `closeout` после подтверждённой выкладки и закрытия задачи, `retry` до открытого или влитого `deploy`, `cancel` тогда же, если задача больше не нужна: он же поставит отмену в Linear в очередь с причиной из `--reason`; при exit 2 повтор доводит план). `attempts.json` и `logs/` не удаляй; новую попытку в счётчике учитывает только `--approach-changed <причина>` (предупреждение на третьей, `attempt-cap.mjs`).

## Предприменение по мандату

`dispatch.mjs --preapply` применяет утверждённые байты под `.agents/` на чистом дереве до старта исполнителя, только если в `<конфиг>` задан URL мандата владельца `orchestration.preapply.mandate`. Манифест лежит в `# Предприменение` (`issue-only`) или в пункте `Предприменение:` покрытого блока `U` (путь в обратных кавычках, `sha256`, 64-символьный хэш и блок `text` без отступа). Скрипт проверяет пути, хэши и коммитит `<KEY>: pre-applied .agents changes (orchestrator)` с записью `PREAPPLY ... per mandate <url>` в `ledger.md`. При замечании ревью на эти файлы исполнитель паркуется `blocked` с байтами замены; после ремонта через `mono:handoff` или `mono:issue` запускается новая попытка с `--preapply` (`resume.mjs` файлы не применяет).
