# Mono в Linear Workbench

На входе и при возобновлении выполни из рабочей папки:

```sh
node "$pack/scripts/workbench.mjs" host
```

Для `desktop`, `cli` и `legacy` действуй по обычным правилам хоста. Для `workbench` используй общие плагинные роли Mono (`mono:idea`, `mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:issue`, `mono:qa`, `mono:{linear,code,web}-scout`) без создания файлов в `~/.claude*/agents`:

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
node "$pack/scripts/workbench.mjs" product
```

- Сохрани `product`, `config`, `root` и `teamKey` из вывода `product` на всю сессию (проверки настроек, QA, watcher, исполнители).
- Работай только со встроенным `mcp__linear__`, не смешивай его с дублями. Запущенные сессии остаются на привязанном релизе (`MONO_BOUND_PACK_ROOT`) без хуков принятия U3/U4 и без синхронных блокировок `PreToolUse`.
- В Antigravity Workbench (`ANTIGRAVITY_AGENT` / `ANTIGRAVITY_CONVERSATION_ID`) `workbench-install.mjs`, `workbench.mjs host|product` и команды исполнителей работают по `packRoots.antigravity` без `~/.claude`. Команды Claude (`before`, `after`, логи QA Claude) требуют сессии Claude Workbench.

## Before every write and delegation

Запись родителя в Linear не требует вызова `before --tool` (оставайся в пределах подтверждённой цели и перечитывай созданные/изменённые объекты по UUID).

После утверждения идеи открой одну дочернюю сессию проекта через `spawn_agent` (`relation: "child"`, `worktree: "new"`, имя по проекту; в `task` ссылка на проект, кто ведёт, до какого места вести и что вернуть) и скажи владельцу, где она (`skills/orchestrator/references/stages.md`).

Если для этапа выбрана другая программа или модель, его открывает оркестратор отдельной сессией: [этап на другой модели](../skills/orchestrator/references/stages.md#этап-на-другой-модели). Модель Claude в Antigravity требует явного `engine`.

Перед запуском или продолжением помощника этапа в Claude Workbench (`mode: "workbench-session"` в ответе `check` значит, что этап идёт отдельной сессией):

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
- Разведчики плагина (`mono:linear-scout`, `mono:code-scout`, `mono:web-scout` из поля `helpers`) запускаются напрямую без отдельного `--definition` и без ритуала `READY`/`--caller` (см. [scout-launch.md](scout-launch.md)).
- После возврата этапа или помощника при необходимости проверь завершение через `node "$pack/scripts/workbench.mjs" after --agent "$agent_id" --name "$name" --session "$session" --target "$target"`.

### Модель этапа

Строку «Модель: выбрано ...; работало ...» этап заполняет по журналу своей сессии. Команда возвращает модель и усилие текущего ответа:

```sh
node "$pack/scripts/agent-launch.mjs" recorded --log "$log"
```

- Claude: `$log` это `<папка профиля Claude>/projects/*/$CLAUDE_CODE_SESSION_ID.jsonl`.
- Codex: `$log` это `~/.codex/sessions/**/rollout-*-$CODEX_THREAD_ID.jsonl`.
- Antigravity: фактической модели в журнале нет, пиши «выбрано ..., не подтверждено».
- `null` или нет журнала: пиши «неизвестно». Выбранную модель за фактическую не выдавай, этап из-за этого не останавливай.

### Worker and QA assignments

- **Цель для исполнителей и QA:** в `target` обязательно добавь `issue` и `issueId`, например `target='{"project":"P-Q-23","projectId":"<UUID>","issue":"Q-1","issueId":"<UUID>"}'` (для самостоятельной задачи без проекта: `projectId: null`). Без `issue`/`issueId` `qa.mjs launch-claude` вернёт «другая цель ожиданий QA».
- **Общая команда Linear:** перед работой с существующим проектом или самостоятельной задачей убедись, что их UUID зарегистрированы в `targets` (`products.json`). После создания новой самостоятельной задачи через `mono:issue` до диспатча добавь UUID в `targets.standaloneIssueIds` по [порядку регистрации](install.md#register-products-outside-chats): это делается вне чата Workbench.
- **Диспатч и исполнители (`orchestrator/dispatch.mjs`):** передавай `target` с `issue` и `issueId` (`--target "$target"`), для самостоятельных задач — `--owner-comments` (`{issueId, issueKey, comments}`) во временный файл в `~/.mono-agent-workflow/decisions` (права `0700`, без симлинков, удалить после использования). Запускай команды с точными `config` и `root` из `product`.
- **QA (`orchestrator/qa.mjs`):**
  - В `state-write` и в файле ожиданий QA копируй объект `workbench` из `product` и указывай `issue`, `issueId`, `projectId` (или `null`), `head`, `scope` и физический `evidenceRoot` (`<root>/qa/<issue>/<head>`).
  - QA идёт [отдельной сессией](#отдельная-сессия-qa) через `qa.mjs open`. Запасной путь для Claude: помощник через `qa.mjs launch-claude` с тем же `--session`, `--target` (с `issue` и `issueId`) и при наличии `--read`. Всем последующим `progress` и `publish --part report` передавай `--launch-id <launch.id>`.
  - В начале задания помощника QA передавай маркер запуска, затем `mono-qa scope: <launch.scope> <launch.head>`, затем строку `order`.
  - Комментарии Linear читай страницами с `offset: 0` и небольшим `limit` (например `5`); при сохранении ответа в файл начни с `offset: 0` и меньшим `limit`.

## Отдельная сессия QA

Из Claude Workbench QA на Claude и на GPT идёт обычной сессией, которую владелец видит и куда может писать.

Открывает оркестратор из главной сессии:

1. **Модель**. Получи роль `qa` так же, как `qa.mjs open`, и найди модель в `list_agent_models`. Для `task` функция `qaProfile` берёт `modelRoutes.personalRoles` из записи попытки или её пинов, даже если профиль пуст. Для `project` или задачи без `modelRoutes` действует текущий профиль.

   ```bash
   node --input-type=module <<'JS'
   const pack = '<корень>', root = '<root>', issue = '<КЛЮЧ>', scope = '<scope>', file = '<config>'
   const { qaProfile } = await import(`${pack}/scripts/orchestrator/qa.mjs`)
   const { agentRoute } = await import(`${pack}/scripts/agent-launch.mjs`)
   const profile = qaProfile({ root, issue, scope })
   const { engine, model, effort } = agentRoute({ role: 'qa', host: 'claude-code', file, profile })
   console.log({ engine, model, effort })
   JS
   ```

   `engine: codex` это программа Codex, `engine: claude` это Claude.
2. **Если не открылась** (модели нет в списке или `spawn_agent` отказал): скажи владельцу роль, модель и причину. QA на Claude запусти [помощником](qa-claude-launch.md). У QA на GPT запасного пути в Workbench нет: сам на Claude не переключай.
3. **Запуск**: `spawn_agent` с `relation: "child"`, `worktree: "shared"`, `name: "<КЛЮЧ> · QA"`, `target` (программа) и `model` (`id`) из списка, `effort` роли. Свою копию продукта QA создаст сама через `qa.mjs copy`. В `task`:
   - первая строка: «Владелец просит: назови эту сессию «<КЛЮЧ> · QA» инструментом `rename_session`.»;
   - прочитать целиком и выполнить `<корень>/skills/qa/SKILL.md` и этот раздел, скрипты Mono запускать только из этого корня;
   - корень пака, для Codex папка своего профиля (`$CLAUDE_CONFIG_DIR`, без неё `~/.claude`), `root`, `config`, ссылка на задачу, её `issueId` и `projectId`, `head`, `base`, `scope`, `mode`, риск, отчёт Ship или его отсутствие, список перепроверки, если она идёт, для `mobile` id заявки `sim-seats.mjs hold`;
   - тестовый адрес, аккаунт и пространство из рецепта и строка «Никаких тестовых записей на боевом»;
   - вернуть вердикт, ссылку на комментарий и результат `confirm-publication`.
4. **Архив**: после ответа сессии проверь результат `confirm-publication` и комментарий в Linear, затем вызови `archive_agent` с `stop: true`. Не опубликовано: напиши в ту же сессию через `message_agent`, в архив не убирай. Перепроверка новой сборки идёт новой сессией.

Дальше работает сессия QA:

1. На Codex ставь `CLAUDE_SESSION_ID="$CODEX_THREAD_ID" CLAUDE_CONFIG_DIR="<папка профиля из задания>"` перед каждой командой Mono: по ним Mono узнаёт сессию Workbench и её пак. Назови сессию, войди по началу этого файла и сверь `root` и `config` с заданием. Прочитай задачу через `RetrieveEntities`.
2. Подготовь ожидания по [правилам выше](#worker-and-qa-assignments) (`workbench` из `product`, `issue`, `issueId`, `projectId`) и сохрани через `qa.mjs publish --part expected`.
3. Возьми свои модель и усилие из `agent-launch.mjs recorded` ([как найти журнал](#модель-этапа)) и открой проход: `qa.mjs open --config <config> --family <claude|gpt> --model <модель> --effort <усилие> --session <id> --target <target> --main-video <evidenceRoot>/<scope>-main.mp4` (для `no-behavior` вместо видео `--video-omission-reason <причина>`). `<id>` это `$CLAUDE_CODE_SESSION_ID` или `$CODEX_THREAD_ID`, он остаётся в записи запуска. Если `open` отказал из-за модели или усилия, рецепт не запускай и верни текст отказа: оркестратор откроет новую сессию на названной модели и усилии, а эту уберёт в архив.
4. Проведи рецепт сам по [QA recipes](qa-recipes.md): `terminal`, `web` или `mobile`, с записью видео. Передавай `--launch-id <launch.id>` в `copy`, `progress` и `publish --part report`. После паузы или остановки сначала выполни `check-owner` с теми же `--config`, `--family`, `--model`, `--effort`, `--session`, `--target` и `--launch-id <launch.id>`, затем `progress start` (кроме короткой проверки).
5. Сохрани отчёт через `publish --part report`, закрой и подтверди проход сам. Если есть отчёт Ship, добавь `--ship-report <file>` там, где он указан:
   - **С видео**: `progress settle --config <config> --launch-id <launch.id> [--ship-report <file>]`, затем опубликуй комментарий с телом из `publication-body --launch-id <launch.id>` и главное видео в ресурсах задачи. Прочитай их обратно, скачай видео и выполни `confirm-publication --launch-id <launch.id> --comment-id <id> --body-file <file> --attachment-id <id> --downloaded-file <path>`.
   - **Короткая проверка (`no-behavior`)**: команд `progress` нет, проход закрывает сам отчёт. Опубликуй комментарий с телом из `publication-body --launch-id <launch.id>` без вложения, прочитай его обратно и выполни `confirm-publication --launch-id <launch.id> --comment-id <id> --body-file <file> [--ship-report <file>]`.

   `verify-claude` и `publication-claude-*` нужны только помощнику Claude.
