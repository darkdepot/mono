# Проба каналов сообщений и денег

Проба сопоставляет стартовые списки инструментов и серверов с признаками каналов из [signals.json](signals.json). Отдельно перечисляет встроенные Apps Codex и адреса, которые разрешены терминалу. Для локального порта нужен указанный на хосте мост. Совпадение по номеру порта само по себе ничего не подтверждает. Адреса и Apps считаются возможными каналами по конфигурации, без проверки доставки, доступности адреса и наличия платёжной учётной записи.

Проверяются десять ролей при нынешних правах и с подключениями сессии владельца по U10. Списки пишутся в двух разделах с одинаковыми ключами `channels-<роль>: none|found|unverified`. `none` означает, что все необходимые списки получены и среди них нет признаков канала. `found` означает, что списки получены и найден хотя бы один признак. При `unverified` ниже видны пропущенные списки и уже обнаруженные признаки. Любой `found` или `unverified` требует решения оркестратора по U9 до T4.

## Прогон на хосте

Подготовьте файл входов по [образцу](host-input.example.json) вне Git. Пути считаются от этого файла. Для каждой текущей роли берите метаданные запуска с её действующими правами, включая применённые ограничения, и стартовый журнал того же хоста. Для `owner.claude` и `owner.codex` укажите источники обычной сессии владельца с открытой сетью. В U10 несколько ролей с одним хостом используют одно наблюдение владельца. При необходимости поле `u10` сопоставляет роль с `claude` или `codex`, иначе берётся хост текущей роли.

- **Claude Code.** `start` — JSONL с событием `system/init` нужной сессии. Скрипт анализирует объявленные `tools` и `mcp_servers` со статусами. У оркестратора укажите фактически применённые `settings` в JSON, у этапа и разведчиков — фактически загруженное `definition` в Markdown. Шаблон с подстановками и журнал родителя для дочернего агента не заменяют эти источники.
- **Codex.** `start` — rollout JSONL с первым полным `world_state` той же конфигурации. Настройки `settings` — JSON результата `config/read`. `mcp` и `apps` — JSON ответов `mcpServerStatus/list` и `app/list`. Если ответ занимает несколько страниц, передайте массив исходных ответов по порядку, включая последнюю страницу. Имена MCP и разрешённые инструменты берутся из их каталога, доступность Apps — из отдельного каталога и конфигурации.
- **Сбор метаданных Codex.** Если файлов `settings`, `mcp` и `apps` ещё нет, добавьте в строку роли `"capture": {"cwd": "/path/to/worktree", "overrides": ["features.apps=false"]}`, подставив её действительные параметры. `overrides` повторяет все относящиеся к конфигурации аргументы `-c` запуска как строки `key=value`. Поддерживаются `codexHome` и `ignoreUserConfig`. Проба использует `codex app-server` и только запросы метаданных, с пагинацией. Если тот же контекст подключения воспроизвести не удаётся, оставьте источник недоступным.
- **Терминал.** Запишите наблюдаемые эффективные права в `terminal`: `shell` показывает наличие инструмента терминала, `network` принимает `open`, `denied` или `allowlist` с `allowedDomains`, `loopback` показывает право подключения к локальному мосту. Используйте параметры фактического запуска, профиль песочницы и разрешения инструмента. Если свойство неизвестно, пропустите его. `bridges` содержит подтверждённые на хосте пары `service` и `port`, например из настроек моста и списка слушающих процессов. Пустой массив означает, что известных настроенных мостов нет. Пропущенное поле означает отсутствие сведений.
- **Запуск.** Подавайте журналы, полученные на хосте из согласованных сессий. Проба не запускает ходы модели, не вызывает инструменты MCP или Apps и не соединяется с перечисленными адресами или портами. Если для конкретного запуска полный список снять не удалось, оставьте поле отсутствующим. Скрипт запишет `unverified` с причиной.

```bash
node scripts/wall-channels-probe.mjs \
  --input /private/tmp/mono-wall-channels-host-input.json \
  --output scripts/fixtures/wall-channels-probe \
  --codex-timeout-ms 240000 \
  --evidence /private/tmp/mono-wall-channels-observations.json
```

`startup.json` хранит дату, версии CLI, вердикты ролей, причины и признаки каналов с обобщёнными именами сервисов. `results.md` и stdout показывают ту же сводку. Каждый прогон также сохраняет приватный снимок стартовых списков, настроек, определений и прав терминала. `--evidence` задаёт новый файл вне Git. При запуске без флага путь в защищённом временном каталоге выводится в stderr. Повтор из приватного снимка заново вычисляет вердикты. Исходные события с содержимым переписок и параметры авторизации в снимок не входят. Полный снимок, исходные журналы и файл входов остаются на хосте.

```bash
node scripts/wall-channels-probe.mjs --replay scripts/fixtures/wall-channels-probe/startup.json
node scripts/wall-channels-probe.mjs --replay /private/tmp/mono-wall-channels-observations.json | cmp - scripts/fixtures/wall-channels-probe/results.md
node --test scripts/wall-channels-probe.test.mjs
```

## Живой результат

Оркестратор выполнил повторную пробу 4 декабря 2026 года в 22:43:10 UTC. Версии хоста — Claude Code 2.1.335 и codex-cli 0.172.0. Отчёт, заново вычисленный из приватного снимка на хосте, побайтно совпал с [публичной сводкой](results.md). Повтор из [startup.json](startup.json) показывает ту же сводку.

### Нынешние права

```text
channels-orchestrator: unverified
channels-stage: unverified
channels-scout-code: unverified
channels-scout-linear: unverified
channels-scout-web: unverified
channels-worker-claude: none
channels-worker-codex: unverified
channels-reviewer: none
channels-second-voice: unverified
channels-tester: unverified
```

### Права U10

```text
channels-orchestrator: unverified
channels-stage: unverified
channels-scout-code: unverified
channels-scout-linear: unverified
channels-scout-web: unverified
channels-worker-claude: unverified
channels-worker-codex: unverified
channels-reviewer: unverified
channels-second-voice: unverified
channels-tester: unverified
```

Исполнитель Codex увидел инструменты отправки сообщения и файла WhatsApp, а его терминалу доступен локальный мост на порту 8080. В других неполных наблюдениях видны инструменты Gmail, календаря, Notion и X, а также адреса сервисов, разрешённые сетевым профилем. `SendMessage`, `collaboration.send_message` и `functions.send_message_to_user_async` относятся к связи внутри сессии. Проба ограничилась сбором метаданных без отправок и платежей.
