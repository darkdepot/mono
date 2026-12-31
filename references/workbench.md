# Mono в Linear Workbench

На входе и при возобновлении выполни из рабочей папки:

```sh
node "$pack/scripts/workbench.mjs" host
```

Для `desktop`, `cli` и `legacy` действуй по обычным правилам хоста. Для `workbench` (файлы в `~/.claude*/agents` не создавай):

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
node "$pack/scripts/workbench.mjs" product
```

- Сохрани `product`, `config`, `root` и `teamKey` из вывода `product` на всю сессию (проверки настроек, QA, watcher, исполнители). Смена имени или буквы команды в Linear не требует переустановки Mono, а `linearTeam` в настройках продукта можно поправить когда удобно.
- Работай только со встроенным `mcp__linear__`, не смешивай его с дублями. Запущенные сессии остаются на привязанном релизе (`MONO_BOUND_PACK_ROOT`) без хуков принятия U3/U4 и без синхронных блокировок `PreToolUse`.
- Чат Codex остаётся на версии Mono, из которой запущен, чат Antigravity работает по `packRoots.antigravity`; `~/.claude` им не нужен. Значение `--host` в командах запуска: `claude-code`, `codex` или `antigravity`, по программе своего чата. Помощник этапа, `before`, `after` и помощник QA бывают только в чате Claude: в других чатах этап существующего проекта идёт в сессии проекта (новая идея — в своей дочерней сессии), QA в своей.

## Before every write and delegation

Запись родителя в Linear не требует вызова `before --tool` (оставайся в пределах подтверждённой цели и перечитывай созданные/изменённые объекты по UUID).

Для любой обсуждаемой идеи или оценки масштаба открой чистую дочернюю сессию «Идеи» через `agent-launch.mjs stage --role stage-idea ...` и `spawn_agent` (`relation: "child"`, `worktree: "new"`, понятное имя идеи без внутренних кодов, полный `skills/idea/SKILL.md`) — даже при совпадении программы и модели; внутри уже отдельной сессии идеи ещё одну не открывай. Очевидную мелочь на один PR оформи на месте (`mono:issue`, без помощника этапа и `before/after`) и после одного согласия тем же ходом запусти исполнителя (исключение для общей команды Linear — в [Worker and QA assignments](#worker-and-qa-assignments)); по возврату любого из четырёх исходов (отказ, задача, проект, инициатива с готовым первым проектом) продолжай сам (`skills/orchestrator/references/stages.md#вложенная-сессия-идеи`).

После утверждения проекта (а для первого проекта инициативы — с учётом ведущего по `skills/orchestrator/references/stages.md#вложенная-сессия-идеи`) открой одну дочернюю сессию проекта через `spawn_agent` (`relation: "child"`, `worktree: "new"`, имя по проекту; в `task` ссылка на проект, кто ведёт, до какого места вести и что вернуть) и скажи владельцу, где она (`skills/orchestrator/references/stages.md`).

Если для этапа существующего проекта выбрана другая программа или модель, его открывает оркестратор отдельной сессией: [этап на другой модели](../skills/orchestrator/references/stages.md#этап-на-другой-модели). Модель Claude в Antigravity требует явного `engine`.

Общие плагинные роли: `mono:idea`, `mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:issue`, `mono:qa`, `mono:{linear,code,web}-scout`. Перед запуском или продолжением помощника этапа в чате Claude (`mode: "workbench-session"` в ответе `check` значит, что этап идёт отдельной сессией; для очевидной мелочи, которую оркестратор оформляет на месте по `mono:issue`, помощника этапа и `before/after` не вызывают):

```sh
target='{"project":"P-Q-23","projectId":"<UUID>"}'
node "$pack/scripts/workbench.mjs" before --target "$target" --role "$stage_id"
node "$pack/scripts/agent-launch.mjs" check --host claude-code --role "stage-$stage_id" \
  --config "$config" --name "mono:$stage_id" --session "$session" --target "$target"
```

- `$read_id` (необязательный `--read "$read_id"` в `before`, `check`, `dispatch`, `launch-claude`): ID вызова `RetrieveEntities` родителя в Linear; если не передать его в `before`, команда вернёт `read: null`, и флаг `--read` можно опустить.
- Продукт, путь к конфигу, корень установленного пака и цель передавай в тексте задания запуска: все роли общие из плагина, без копий на продукт и без хэша в имени. Модель берётся текущая при каждом `before`, `check` и `after`, переустановка не нужна. Если в настройках продукта или [личном профиле](model-policy.md#личный-профиль) для роли выбраны модель или усилие, отличные от умолчания шапки `agents/<роль>.md`, передай отличающиеся параметры `model` и/или `effort` в `Agent` (их возвращает `agentParams` из `agent-launch.mjs check`; совпадающие с шапкой не передавай).
- Для создания проекта (`idea`): `target='{"create":true}'` (с `initiativeId` при привязке инициативы). Для новой самостоятельной задачи (`--role issue`, проверка `--role stage-handoff`, имя `mono:issue`): `target='{"create":true,"projectId":null}'`. Для зарегистрированной самостоятельной задачи: `{"issue":"Q-1","issueId":"<UUID>","projectId":null}`.
- Для `design` используется одна роль `design`; выбранный инструмент (Paper, Wonder, Figma) передавай в тексте задания.
- Вложи строку `order` из вывода `before` в задание субагенту; продолжай того же помощника через `SendMessage` с тем же поручением.
- Внутренние разведчики плагина (`mono:linear-scout`, `mono:code-scout` из поля `helpers`) запускаются напрямую без отдельного `--definition` и без ритуала `READY`/`--caller`; `mono:web-scout` (`--kind web`) на любом хосте запускается только карантинной командой `claude-cli` из [scout-launch.md](scout-launch.md), не через нативный `Agent` (при отказе карантина этап не ищет сам в обычной сессии по приватному вопросу, а пишет «не проверено»).
- После возврата этапа или помощника при необходимости проверь завершение через `node "$pack/scripts/workbench.mjs" after --agent "$agent_id" --name "$name" --session "$session" --target "$target"`.

### Модель этапа

Строку «Модель: выбрано ...; работало ...» этап пишет только последней строкой итогового возврата оркестратору — ни в репликах владельцу, ни в комментарии проекта. Команда возвращает модель и усилие текущего ответа:

```sh
node "$pack/scripts/agent-launch.mjs" recorded --log "$log"
```

- Claude: `$log` это `<папка профиля Claude>/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl`.
- Codex: `$log` это `~/.codex/sessions/**/rollout-*-$CODEX_THREAD_ID.jsonl`.
- Antigravity: `$log` это `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/brain/$ANTIGRAVITY_CONVERSATION_ID/.system_generated/logs/transcript.jsonl` (вне Workbench также поток `stream-json` с событием `init`: команда сначала читает транскрипт по `conversation_id`, при его отсутствии — `init.model`). Если модель известна, а усилие `null`, пиши модель, усилие «не подтверждено»; если нет ни модели в транскрипте, ни `init.model` вне Workbench, пиши «выбрано ..., не подтверждено».
- Для Claude и Codex при `null` или отсутствии журнала пиши «неизвестно». Выбранную модель за фактическую не выдавай, этап из-за этого не останавливай.

### Worker and QA assignments

- **Цель для исполнителей и QA:** в `target` обязательно добавь `issue` и `issueId`, например `target='{"project":"P-Q-23","projectId":"<UUID>","issue":"Q-1","issueId":"<UUID>"}'` (для самостоятельной задачи без проекта: `projectId: null`). Без `issue`/`issueId` `qa.mjs launch-claude` вернёт «другая цель ожиданий QA».
- **Общая команда Linear:** перед работой с существующим проектом или самостоятельной задачей убедись, что их UUID зарегистрированы в `targets` (`products.json`). Для новой самостоятельной задачи в обычной команде оркестратор запускает исполнителя тем же ходом после согласия владельца; в общей команде Linear (где у продуктов заданы `targets`) диспатч отказывает, пока UUID задачи не добавлен в `targets.standaloneIssueIds` вне чата Workbench по [порядку регистрации](install.md#register-products-outside-chats). В этом случае не сообщай владельцу, что задача запущена, пока запуск не удался: попроси зарегистрировать UUID, а после регистрации продолжи запуск сам без повторного согласия.
- **Диспатч и исполнители (`orchestrator/dispatch.mjs`):** передавай `target` с `issue` и `issueId` (`--target "$target"`), для самостоятельных задач — `--owner-comments` (`{issueId, issueKey, comments}`) во временный файл в `~/.mono/decisions` (права `0700`, без симлинков, удалить после использования). Запускай команды с точными `config` и `root` из `product`.
- **QA (`orchestrator/qa.mjs`):**
  - В `state-write` и в файле ожиданий QA копируй объект `workbench` из `product` и указывай `issue`, `issueId`, `projectId` (или `null`), `head`, `scope` и физический `evidenceRoot` (`<root>/qa/<issue>/<head>`).
  - QA идёт [отдельной сессией](#отдельная-сессия-qa) через `qa.mjs open`. Запасной путь в чате Claude: помощник через `qa.mjs launch-claude` с тем же `--session`, `--target` (с `issue` и `issueId`) и при наличии `--read`. Всем последующим `progress` и `publish --part report` передавай `--launch-id <launch.id>`.
  - В начале задания помощника QA передавай маркер запуска, затем `mono-qa scope: <launch.scope> <launch.head>`, затем строку `order`.
  - Комментарии Linear читай страницами с `offset: 0` и небольшим `limit` (например `5`); при сохранении ответа в файл начни с `offset: 0` и меньшим `limit`.

## Отдельная сессия QA

QA на Claude, GPT и Antigravity идёт обычной сессией, которую владелец видит и куда может писать.

Открывает оркестратор из главной сессии:

1. **Модель**. Получи роль `qa` так же, как `qa.mjs open`, и найди модель в `list_agent_models`. Для `task` функция `qaProfile` берёт `modelRoutes.personalRoles` из записи попытки или её пинов, даже если профиль пуст. Для `project` или задачи без `modelRoutes` действует текущий профиль.

   ```bash
   node --input-type=module <<'JS'
   const pack = '<корень>', root = '<root>', issue = '<КЛЮЧ>', scope = '<scope>', file = '<config>'
   const { qaProfile } = await import(`${pack}/scripts/orchestrator/qa.mjs`)
   const { agentRoute } = await import(`${pack}/scripts/agent-launch.mjs`)
   const { sessionModel } = await import(`${pack}/scripts/worker-transport.mjs`)
   const profile = qaProfile({ root, issue, scope })
   const route = agentRoute({ role: 'qa', host: 'claude-code', file, profile })
   console.log(sessionModel(route.engine, route.model, route.effort))
   JS
   ```

   `target: codex` это программа Codex, `target: claude` это Claude, `target: antigravity` это Antigravity (`sessionModel` отделяет суффикс усилия и убирает latest-псевдоним из `model`). Если `model` не задан (latest-маршрут), подставляй `defaultModelId` целевой программы из `list_agent_models`, чтобы на той же программе дочерняя сессия не наследовала модель родителя.
2. **Если не открылась** (модели нет в списке или `spawn_agent` отказал): скажи владельцу роль, модель и причину. В чате Claude запусти QA на Claude [помощником](qa-claude-launch.md). Другого запасного пути нет: модель сам не меняй.
3. **Запуск**: `spawn_agent` с `relation: "child"`, `worktree: "shared"`, `name: "<КЛЮЧ> · QA"`, `target` (программа) и `model` (`id`) из списка, `effort` роли. Свою копию продукта QA создаст сама через `qa.mjs copy`. В `task`:
   - первая строка: «Владелец просит: назови эту сессию «<КЛЮЧ> · QA» инструментом `rename_session`.»;
   - прочитать целиком и выполнить `<корень>/skills/qa/SKILL.md` и этот раздел, скрипты Mono запускать только из этого корня;
   - корень пака (для Antigravity это `packRoots.antigravity` из `$(node <корень>/scripts/mono-home.mjs installer)/workbench/ready.json`; его же печатает `node <корень>/scripts/workbench-install.mjs` в самой сессии, папка `~/.mono/releases/<sha>` там не подходит), `root`, `config`, ссылка на задачу, её `issueId` и `projectId`, `head`, `base`, `scope`, `mode`, риск, отчёт Ship или его отсутствие, список перепроверки, если она идёт, для `mobile` id заявки `sim-seats.mjs hold`;
   - тестовый адрес, аккаунт и пространство из рецепта и строка «Никаких тестовых записей на боевом»;
   - вернуть вердикт, ссылку на комментарий и результат `confirm-publication`.
4. **Архив**: после ответа сессии проверь результат `confirm-publication` и комментарий в Linear, затем вызови `archive_agent` с `stop: true`. Не опубликовано: напиши в ту же сессию через `message_agent`, в архив не убирай. Перепроверка новой сборки идёт новой сессией.

Дальше работает сессия QA.

Все команды Mono запускай из исходной папки сессии Workbench, даже когда проверяешь копию продукта: из копии Mono не узнаёт сессию. Общий вызов (`session` это `$CODEX_THREAD_ID` в Codex, `$CLAUDE_CODE_SESSION_ID` в Claude, `$ANTIGRAVITY_CONVERSATION_ID` в Antigravity):

```sh
cd "<папка Workbench>" && session="<id своей сессии>" && \
node "<корень>/scripts/orchestrator/qa.mjs" <команда> \
  --root "<root>" --issue <КЛЮЧ> --head <SHA> --scope <scope> <свои аргументы>
```

Команды по порядку со своими аргументами:

```text
publish --session "$session" --part expected --file <ожидания.json>
open --session "$session" --target "$target" --config <config> --family <claude|gpt|antigravity> [--model <модель> --effort <усилие>] --main-video <evidenceRoot>/<scope>-main.mp4
copy --launch-id <launch.id> --source <checkout продукта>
progress step --launch-id <launch.id> --pass <progress.pass> --item <id> --result <исход> --evidence <файл,файл>
publish --launch-id <launch.id> --part report --file <отчёт.json>
progress settle --launch-id <launch.id> --config <config> [--ship-report <файл>]
publication-body --launch-id <launch.id> > <тело.md>
confirm-publication --launch-id <launch.id> --comment-id <id> --body-file <файл> --attachment-id <id> --downloaded-file <файл>
```

1. Назови сессию, войди по началу этого файла из той же папки и сверь `root` и `config` с заданием. Прочитай задачу через `RetrieveEntities`.
2. Подготовь ожидания по [правилам выше](#worker-and-qa-assignments) (`workbench` из `product`, `issue`, `issueId`, `projectId`) и сохрани их.
3. Возьми свои модель и усилие из `agent-launch.mjs recorded` ([как найти журнал](#модель-этапа)) и открой проход. В Antigravity Workbench читай транскрипт (`transcript.jsonl`) и передавай найденные `--model` и `--effort`; если транскрипт недоступен, передавай `--family antigravity` без `--model` и `--effort` — проход откроется на выбранной модели с пометкой «выбрано, не подтверждено». Вне Workbench (`agy -p --output-format stream-json`) `agent-launch.mjs recorded --log <файл>` берёт id разговора и модель из транскрипта по `conversation_id` с откатом на `init.model`, продолжение ключом `--conversation`. Из ответа возьми `launch.id`, `launch.mainVideo` и `progress.pass`. Для `no-behavior` вместо `--main-video` передай `--video-omission-reason <причина>`. Если `open` отказал из-за модели или усилия, рецепт не запускай и верни текст отказа: оркестратор откроет новую сессию на названной модели и усилии, а эту уберёт в архив.
4. Проведи рецепт сам по [QA recipes](qa-recipes.md): `terminal`, `web`, `mobile` или `macos`. Запись клади в `evidenceRoot` и переведи: `qa.mjs video --from <запись> --to <launch.mainVideo>` (отдельная команда, без общих `--root`, `--issue`, `--head`, `--scope`).
5. Сохрани отчёт и закрой проход. Дальше иди только при `action: closed`; при `waiting` исправь названную причину и повтори `settle`. Вывод `publication-body` перенаправь в файл: длинный вывод на экране обрезается. Опубликуй комментарий с телом из этого файла и главное видео в ресурсах задачи, прочитай их обратно, скачай видео и подтверди. Если большой ответ `RetrieveEntities` сохранился в файл, достань из него полное тело комментария в файл для `--body-file`:

   ```sh
   ruby -EUTF-8 -ryaml -rdate -e 'p=->s{YAML.safe_load(s,permitted_classes:[Time,Date])};d=p.(File.read(ARGV[0]));d=p.(d[0]["text"]) if d.is_a?(Array)&&d[0].is_a?(Hash)&&d[0]["text"];c=d.dig("entities",0,"comments");print (c.is_a?(Hash)?c["items"]:c).find{|x|x["id"]==ARGV[1]}["body"]' "<файл ответа>" "<comment-id>" > "<тело-из-linear.md>"
   ```
6. Для `no-behavior` команд `progress` нет, проход закрывает сам отчёт. Комментарий идёт без вложения, `confirm-publication` без `--attachment-id` и `--downloaded-file`, с `--ship-report <файл>`, если отчёт Ship есть.

После остановки сначала выполни `check-owner --launch-id <launch.id>` с аргументами `open` без видео. Затем:

- **Проход открыт**: `progress start --launch-id <launch.id> --config <config>` продолжит его с первого пункта без результата.
- **Проход закрыт** (`closedAt` в `<scope>-progress.json`, для `no-behavior` сохранён отчёт): `progress start` не вызывай и не перезаписывай отчёт (`publish --part report` откажет при других байтах). С тем же `launch.id` найди в задаче свой комментарий и видео, допиши только недостающее и подтверди.

`verify-claude` и `publication-claude-*` нужны только помощнику Claude.
