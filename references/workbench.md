# Mono в Linear Workbench

На входе и при возобновлении **управляющей сессии** выполни из рабочей папки:

```sh
node "$pack/scripts/workbench.mjs" host
```

Для `desktop`, `cli` и `legacy` действуй по обычным правилам хоста. Для `workbench` (файлы в `~/.claude*/agents` не создавай):

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
node "$pack/scripts/workbench.mjs" product
```

- Дочернему исполнителю, ревьюеру и QA выполнять `workbench.mjs host`, `workbench-install.mjs` и `workbench.mjs product` не нужно — их один раз выполняет управляющая сессия и передаёт нужные пути (`root`, `config`, а для QA также объект `workbench` из вывода `product`) в задании.
- Сохрани `product`, `config`, `root` и `teamKey` из вывода `product` на всю сессию. Смена имени или буквы команды в Linear не требует переустановки Mono.
- Работай только со встроенным сервером Linear без сторонних дублей: в Claude это префикс `mcp__linear__`, в Antigravity инструменты приходят от сервера `linear` без префикса. Запущенные сессии остаются на привязанном релизе (`MONO_BOUND_PACK_ROOT`) без синхронных блокировок `PreToolUse`.
- Чат Codex остаётся на версии Mono, из которой запущен, чат Antigravity работает по `packRoots.antigravity`; `~/.claude` им не нужен. Значение `--host`: `claude-code`, `codex` или `antigravity`. Помощник этапа, `before`/`after` и помощник QA бывают только в чате Claude.

## Видимые сессии ролей (основной путь)

Каждая рабочая роль идёт отдельной видимой сессией Workbench; названия инструментов Workbench живут только здесь и в `references/places.md`.

- **Выбор модели**: проверь маршрут роли и найди модель в `list_agent_models` (`target`: `claude`, `codex` или `antigravity`). Для latest-маршрута без `model` бери `defaultModelId` целевой программы, чтобы дочерняя сессия не наследовала модель родителя. Если выбранная модель не поддерживает `effort` по умолчанию (`effortSource: "default"`), пропусти `effort`; при `effortSource: "explicit"` или отказе `spawn_agent` назови владельцу роль, модель, усилие и причину — сам модель и явное усилие не меняй.
- **Исполнитель задачи**: `spawn_agent` (`relation: "child"`, `worktree: "new"`, имя `<КЛЮЧ>: <коротко>`, выбранные `target`, `model`, `effort`). В `task` — короткий человеческий текст: ссылка на задачу в Linear (тело и критерии он читает сам; в Linear ничего не пишет — статус и записи ведёт управляющая сессия), ветка и база (`origin/main`), черновой PR, границы (включая запрет тестовых записей на боевом) и что вернуть сообщением (ссылку на PR, полный `HEAD`, таблицу «критерий — статус — чем доказано», решения и непроверенное; проверки GitHub зелёные на `HEAD`).
- **Ревьюер (`mono:review code`)**: `spawn_agent` (`relation: "child"`, `worktree: "shared"`, имя `<КЛЮЧ> · ревью`, модель другого семейства). Только чтение, проверяет открытый PR на точном `HEAD` и возвращает вердикт и замечания сообщением.
- **Второе мнение (`references/second-voice.md`)**: по запросу или при споре — `spawn_agent` (`relation: "child"`, `worktree: "shared"`, имя `Второе мнение: <тема>`, модель другого семейства).
- **Идея, проект и этапы на другой модели**:
  - Новая идея (`stage-idea` без `--project`): `agent-launch.mjs stage ...` всегда возвращает `spawnAgent` (`relation: "child"`, `worktree: "new"`, понятное имя без внутренних кодов); открывай свежую сессию через `spawn_agent`, прошлую не переиспользуй. Внутри уже отдельной сессии идеи вторую не открывай. Очевидную мелочь на один PR оформи на месте (`mono:issue`, без помощника и `before/after`) и после одного согласия запусти исполнителя (исключение общей команды Linear — ниже).
  - Сессия проекта: после утверждения проекта (и для `К1` инициативы по правилу ведущего) открой `spawn_agent` (`relation: "child"`, `worktree: "new"`, имя по проекту) с ссылкой на проект, строкой ведущего, границей и тем, что вернуть, и скажи владельцу, где она.
  - Этап существующего проекта на другой модели (`agent-launch.mjs stage` с `--open-target` и `--open-model` из `list_agent_models`): если сессия прошлого этапа этого проекта уже открыта с теми же `target` и `model`, передай `task` через `message_agent`, иначе открой `spawn_agent` (с разовым выбором владельца в `task`) и назови сессию владельцу.
- **Возобновление после сна, обрыва или лимита**: найди сессию в `list_agents` (`scope: "tree"` и `scope: "workbench"`, включая архивные) и напиши ей через `message_agent` (сообщение возвращает архивную сессию; конец лимита: Claude показывает `status: error`, Antigravity отвечает текстом о квоте). Если сессия не отвечает или кончился лимит, открой новую сессию на доступной модели в той же ветке и PR.
- **Архив**: после слияния/подтверждённого итога убери сессию роли через `archive_agent` с `stop: true` (при остановке проверь в `list_agents` при `scope: "tree"`, что `archived: true` и ход не идёт).
- **Общение с другим оркестратором**: вызови `list_agents` (`scope: "workbench"`, `query` по `projectName` продукта), возьми свой `agent id` из строки `you` и отправь сообщение через `message_agent` (проси ответить так же; архивным не пиши без явной просьбы владельца).

## Before every write and delegation

Запись родителя в Linear не требует `before --tool` (оставайся в пределах цели и перечитывай объекты по UUID).

Общие плагинные роли: `mono:idea`, `mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:issue`, `mono:qa`, `mono:{linear,code,web}-scout`. Перед запуском или продолжением помощника этапа в чате Claude (для очевидной мелочи на месте по `mono:issue` не вызывают):

```sh
target='{"project":"P-Q-23","projectId":"<UUID>"}'
node "$pack/scripts/workbench.mjs" before --target "$target" --role "$stage_id"
node "$pack/scripts/agent-launch.mjs" check --host claude-code --role "stage-$stage_id" \
  --config "$config" --name "mono:$stage_id" --session "$session" --target "$target"
```

- `$read_id` (необязательный `--read "$read_id"`): ID вызова `RetrieveEntities` родителя в Linear. Продукт, конфиг, корень пака и цель передавай в тексте задания; отличающиеся параметры `model`/`effort` бери из `agentParams` (совпадающие с шапкой роли не передавай).
- Для создания проекта (`idea`): `target='{"create":true}'` (с `initiativeId` при привязке). Для новой самостоятельной задачи (`--role issue`, проверка `--role stage-handoff`): `target='{"create":true,"projectId":null}'`. Для зарегистрированной самостоятельной задачи: `{"issue":"Q-1","issueId":"<UUID>","projectId":null}`. Для `design` инструмент (Paper, Wonder, Figma) передавай в задании.
- Вложи `order` из `before` в задание субагенту; продолжай через `SendMessage`. Внутренние разведчики `mono:linear-scout`/`mono:code-scout` запускаются напрямую; `mono:web-scout` — только карантинной командой `claude-cli` ([scout-launch.md](scout-launch.md)).
- После возврата помощника при необходимости проверь завершение через `workbench.mjs after --agent "$agent_id" --name "$name" --session "$session" --target "$target"`.

### Модель этапа

Строку «Модель: выбрано ...; работало ...» этап пишет только последней строкой итогового возврата оркестратору — ни в репликах владельцу, ни в комментарии проекта:

```sh
node "$pack/scripts/agent-launch.mjs" recorded --log "$log"
```

- Claude: `<папка профиля Claude>/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl`. Codex: `~/.codex/sessions/**/rollout-*-$CODEX_THREAD_ID.jsonl`. Antigravity: `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/brain/$ANTIGRAVITY_CONVERSATION_ID/.system_generated/logs/transcript.jsonl` (вне Workbench также поток `stream-json`). При `null` для Antigravity пиши «выбрано ..., не подтверждено», для Claude/Codex — «неизвестно». Выбранную модель за фактическую не выдавай.

### Worker and QA assignments

- **Цель для QA**: в `target` обязательно добавь `issue` и `issueId`, например `{"project":"P-Q-23","projectId":"<UUID>","issue":"Q-1","issueId":"<UUID>"}` (`projectId: null` для задачи без проекта).
- **Общая команда Linear**: перед работой проверь UUID проекта или задачи в `targets` (`products.json`). Для новой самостоятельной задачи в общей команде сначала попроси зарегистрировать UUID в `targets.standaloneIssueIds` вне чата ([install.md](install.md#register-products-outside-chats)), затем запускай исполнителя без повторного согласия.
- **Уже начатый фоновый путь (`dispatch.mjs` / `--visible-session`)**: передавай `--target "$target"`, для задач без проекта — `--owner-comments` в `~/.mono/decisions` (`0700`, удалить после использования). В `dispatch.mjs --visible-session` поля `spawnAgent` передавай в `spawn_agent`, продолжение после `resume.mjs` — через `message_agent`, остановку — `stop.mjs` + `archive_agent` с `stop: true`.
- **QA (`orchestrator/qa.mjs`)**: в `state-write` и ожиданиях копируй `workbench` из `product` и указывай `issue`, `issueId`, `projectId` (или `null`), `head`, `scope` и физический `evidenceRoot` (`<root>/qa/<issue>/<head>`). Основной путь — [отдельная сессия QA](#отдельная-сессия-qa); запасной в чате Claude — `qa.mjs launch-claude` с `--launch-id`. Комментарии Linear читай страницами с `offset: 0` и малым `limit` (например `5`).

## Отдельная сессия QA

QA на Claude, GPT и Antigravity идёт отдельной видимой сессией.

Открывает оркестратор из главной сессии:

1. **Модель**. Получи роль `qa` и найди модель в `list_agent_models`. Для `task` функция `qaProfile` читает `modelRoutes.personalRoles` из старой записи попытки (если есть), иначе принимает `personalRoles` из запроса оркестратора, иначе берёт живой профиль:

   ```bash
   node --input-type=module <<'JS'
   const pack = '<корень>', root = '<root>', issue = '<КЛЮЧ>', scope = '<scope>', file = '<config>'
   const { qaProfile } = await import(`${pack}/scripts/orchestrator/qa.mjs`)
   const { agentRoute } = await import(`${pack}/scripts/agent-launch.mjs`)
   const { sessionModel } = await import(`${pack}/scripts/worker-transport.mjs`)
   const profile = qaProfile({ root, issue, scope }) // для явного выбора передай personalRoles
   const route = agentRoute({ role: 'qa', host: 'claude-code', file, profile })
   console.log(sessionModel(route.engine, route.model, route.effort))
   JS
   ```

   Для latest-маршрута подставляй `defaultModelId` целевой программы из `list_agent_models`.
2. **Если не открылась** (модели нет или `spawn_agent` отказал): скажи владельцу роль, модель и причину; в чате Claude можно запустить [помощником](qa-claude-launch.md). Модель сам не меняй.
3. **Запуск**: `spawn_agent` (`relation: "child"`, `worktree: "shared"`, `name: "<КЛЮЧ> · QA"`, `target`, `model`, `effort`). Свою копию продукта QA создаст через `qa.mjs copy`. В `task`:
   - первая строка: «Владелец просит: назови эту сессию «<КЛЮЧ> · QA» инструментом `rename_session`.»;
   - прочитать целиком `<корень>/skills/qa/SKILL.md` и этот раздел, скрипты запускать только из `<корень>` (для Antigravity `packRoots.antigravity` из `workbench-install.mjs`);
   - `root`, `config`, объект `workbench` (из вывода `workbench.mjs product` управляющей сессии), ссылка на задачу, `issueId`, `projectId`, `head`, `base`, `pr`, `scope`, `mode`, риск, отчёт Ship или его отсутствие, при утверждённом макете — `<root>/qa/<KEY>/design-snapshot/design.json` рядом с `<root>/qa/<KEY>/design-snapshot/design/` (собранные командой `node '<корень>/scripts/orchestrator/qa.mjs' design-snapshot --root <root> --issue <KEY> --config <конфиг> --issue-file <файл задачи> --dump <папка дампа> --project-id <uuid проекта>`, для доводки без проекта — `--polish-of <KEY>`), список перепроверки (если идёт), для `mobile` id заявки `sim-seats.mjs hold`, тестовый адрес/аккаунт/пространство и строка «Никаких тестовых записей на боевом»;
   - вернуть вердикт, ссылку на комментарий и результат `confirm-publication`.
4. **Архив**: после ответа проверь `confirm-publication` и комментарий в Linear, затем вызови `archive_agent` с `stop: true`. Не опубликовано — напиши в ту же сессию через `message_agent`. Перепроверка новой сборки идёт новой сессией.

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

1. Назови сессию, сверь переданные управляющей сессией `root`, `config` и объект `workbench` (входные `workbench.mjs host`/`product` повторно не запускай) и прочитай задачу через `RetrieveEntities`.
2. Подготовь ожидания (подставь переданный `workbench`, `issue`, `issueId`, `projectId`) и сохрани их.
3. Возьми свои модель и усилие из `agent-launch.mjs recorded` и открой проход (для Antigravity без транскрипта передавай `--family antigravity`; для `no-behavior` — `--video-omission-reason`). При отказе по модели/усилию рецепт не запускай и верни отказ.
4. Проведи рецепт по [qa-recipes.md](qa-recipes.md), переведи видео: `qa.mjs video --from <запись> --to <launch.mainVideo>`.
5. Сохрани отчёт, закрой проход (`action: closed`), выведи `publication-body` в файл, опубликуй комментарий и видео в задаче Linear, прочитай обратно, скачай видео и подтверди (для `no-behavior` без `progress` и вложения).

После остановки выполни `check-owner --launch-id <launch.id>` с аргументами `open` без видео: открытый проход продолжи через `progress start --launch-id <launch.id> --config <config>`; закрытый (`closedAt`) не перезаписывай — допиши недостающую публикацию и подтверди. `verify-claude` и `publication-claude-*` нужны только помощнику Claude.
