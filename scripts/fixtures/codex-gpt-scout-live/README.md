# Живые журналы разведчиков GPT в Codex

Сняты на хосте 06.12.2026 (03:21–03:27 UTC), `codex-cli 0.172.0`. Нужны для проверки ошибок инструмента в ходе разведчика (`verifyAgentModel`, ветка `codex`). Каждый файл это журнал встроенного помощника, без журнала родителя.

## Как сняты

Сессия владельца это `codex exec --json` с закрытым stdin. Владелец работал на `gpt-6.2-astra` с усилием `high`, с флагами `-s read-only`, `--ignore-user-config` и `--disable apps plugins computer_use browser_use memories hooks goals image_generation`. Флаги, которые убирают `spawn_agent` или режим кода (`multi_agent`, `agents.enabled`, `model_catalog_json`), не ставились, чтобы журнал был в обычном виде хоста. Владелец один раз вызвал `collaboration.spawn_agent`, дождался ответа через `wait_agent` и вернул его. Аргументы вызова в журнале родителя открытые, кроме зашифрованного `message`:

```json
{"task_name":"scout_code","fork_turns":"none","model":"gpt-6-luna","reasoning_effort":"high","message":"<encrypted>"}
```

`message` это тело `agents/<вид>-scout.md` без шапки и задание. Модель и усилие взяты у роли `scout` (`agent-launch.mjs check --role scout --host codex`). Помощник получил те же инструменты, что и владелец: песочницу только для чтения и ограниченную сеть.

- Код и веб: одноразовый `CODEX_HOME`, `auth.json` в нём это ссылка на существующий вход. Код запускался в локальном клоне репозитория. Для кода стоял `web_search="disabled"`, для веба `web_search="live"`.
- Linear: существующий тестовый дом Mono Test. Флаги `-c mcp_servers.monotest.url="https://mcp.linear.app/mcp"` и `enabled_tools` из списка Claude Linear-разведчика (только чтение), как в пробе прав.

## Файлы

| Файл | Задание | Проверяемый ход (`--turn`) | Что показывает |
| --- | --- | --- | --- |
| `scout-code.jsonl` | `cat VERSION`, `git log --oneline -5 -- VERSION`, `rg -n "mono-642-no-such-token" VERSION \|\| test $? -eq 1` | `01a2495f-98f2-70e3-affc-c1c2eb46d6b2` | Три команды в одном `custom_tool_call` `exec`. У всех трёх в `CommandExecution` `exit_code: 0`. У поиска без совпадений пустой `aggregated_output` и пустой элемент вывода. `git log` в песочнице печатает шум `xcrun` и всё равно завершается с кодом 0. |
| `scout-linear.jsonl` | `get_issue` и `list_comments` по MON-902 | `01a24961-03b7-7e71-8aa9-3525216b3d8b` | `McpToolCall` с `status: "completed"` без `isError`. Комментариев нет, результат `{"comments":[],"hasNextPage":false}`. |
| `scout-web.jsonl` | Один поиск `web.run` и открытие `https://example.com` | `01a24963-500c-7b80-ab51-790d113e2237` | Два события `Extension` с `kind: "web.search"`: `action.type` равен `search` и `openPage`. Поля статуса у них нет. |
| `scout-linear-missing.jsonl` | `get_issue` по несуществующей MON-999999 | `01a24962-5575-7f72-b617-a509c72417fc` | `McpToolCall` с `status: "failed"` и `result.isError: true`. В тексте `{"error":"invalid_request",…,"status":400}`. Сам `custom_tool_call_output` при этом начинается со `Script completed`. |

`agent-launch.mjs verify --role scout --host codex --turn <ход> --log <файл>` подтверждает `gpt-6-luna` / `high` на трёх обычных заданиях и возвращает отказ для чтения несуществующей задачи.

## Форма событий

- Все инструменты помощник вызывал через режим кода: `custom_tool_call` с `name: "exec"`, внутри `tools.exec_command`, `tools.mcp__monotest__*` и `tools.web__run`. Отдельных `function_call` `exec_command` и строк `Process exited with code N` в этих журналах нет.
- `custom_tool_call_output.output`: первый элемент `Script completed\nWall time … seconds\nOutput:\n`. Дальше идёт по элементу на каждый вызов `text()` из скрипта. Это сырой вывод команды или JSON в том виде, в каком его собрал скрипт модели. `exit_code` и `status` в этих элементах нет.
- Служебные признаки по каждому вызову есть в `event_msg` с `payload.type: "item_completed"` и `payload.turn_id` хода. `CommandExecution` содержит `status` и `exit_code`, `McpToolCall` содержит `status` (`completed` / `failed`) и `result.isError`, `Extension` с `kind: "web.search"` содержит только запрос и результаты. `item.id` у них вида `exec-<uuid>`, с `call_id` скрипта они не связаны.
- Ответ владельцу помощник отправил через `function_call` `collaboration.send_message`. Его `function_call_output` пустой.

В живых журналах не наблюдались сбой самого скрипта, команда в работе к концу хода и ошибка веб-вызова. Синтетические случаи в `scripts/agent-launch.test.mjs` проверяют отказ на неизвестном заголовке скрипта, незавершённой команде и статусе `failed`, если Codex запишет его у `web.search`. Форма ошибки веб-вызова на хосте пока не подтверждена.

## Чистка

Строки и порядок событий сохранены. Сохранены служебные поля, идентификаторы нитей, ходов и вызовов, заголовки вывода и форма JSON (вложенный JSON разобран и собран заново). Удалены или заменены: идентификаторы аккаунта владельца (`creator_*`), лимиты и баланс (`rate_limits`), рассуждения и шифротекст (`<encrypted>`), базовые и системные инструкции, текст `AGENTS.md` и списка навыков, описания и схемы инструментов, фрагменты веб-поиска (`<snippet>`), `requestId` Linear, часовой пояс и местное время в выводе `xcodebuild` (`<local-time>`). Длинный текст вывода, кроме вывода команд кодового разведчика, сокращён до первой строки и пометки. Личные пути заменены на `<repo>`, `<empty-cwd>`, `<codex-home>`, `<scratch>`, `/Users/<user>`.
