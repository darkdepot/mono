# Обновление Mono

Что меняется при переходе на каждый выпуск: что сделать перед установкой и что
перестаёт работать. Полный список изменений в [CHANGELOG](CHANGELOG.md), порядок
установки в [инструкции](references/install.md), действующие правила в
[справочнике](HANDBOOK.md). Версии CLI покажут команды `codex --version` и `agy --version`.

Любая установка и обновление Mono выполняются одной командой без Node.js (подробности и переход со старых версий см. в разделе `0.116.0` ниже и в [инструкции](references/install.md#plugin-updates)):

```bash
curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install
```

- **С Antigravity:** добавьте `--antigravity` (`… | sh -s -- install --antigravity`).
- **Конкретная версия:** добавьте номер в конец (`… | sh -s -- install <VERSION>`) или
  запустите `bin/mono install <VERSION>` из копии нового тега (запуск `bin/mono install`
  из уже установленного пакета работает только начиная с `0.116.0`: в `0.115.0` и старше
  команды `install` нет).
- **Откат (из любой папки, из сохранённых версий в `~/.mono/releases/`, без повторного скачивания архива Mono):**

  ```bash
  "$(awk -F'"' '/"packRoot"/{for(i=1;i<=NF;i++)if($i=="packRoot"){print $(i+2);exit}}' ~/.mono/releases/current.json)/bin/mono" rollback
  ```

  Для конкретной сохранённой версии добавьте `--version 0.115.0` в конец (Claude Code при откате обновляет свой каталог плагина, а другим компьютерам нужен `ssh`, поэтому им сеть может понадобиться).
- **Прежняя команда из старых разделов ниже (`scripts/pack-update.mjs enqueue` / `status` из копии нового тега):**
  на этот выпуск работает как прокладка к `bin/mono install` и возвращает итоговый JSON сразу;
  `status` читает `~/.mono/releases/current.json`, установленные места и `~/.mono/releases/.machines-status.json`.

## Следующая версия

- **Старый установщик и его обвязка удалены:** удалены скрипты прежнего установщика (`pack-install.mjs`, `workbench-install.mjs`, `workbench-operation.mjs`, `workbench-publication.mjs`, `workbench-agent.mjs`, `workbench-holders.mjs`, `workbench-products.mjs`, `workbench-profiles.mjs`, `workbench-roles.mjs`, `workbench-linear.mjs`, `codex-entry.mjs`, `host-entry.mjs`, `host-entry-core.mjs`, `verify-pack-state.mjs`, `pack-machines.mjs`). Единственный способ поставить, обновить и откатить Mono — `bin/mono install` и `bin/mono rollback` (и одна строка `curl … | sh -s -- install` выше). Прокладка `scripts/pack-update.mjs` сохранена на этот выпуск, чтобы прежняя команда обновления продолжала запускать новый установщик; старые записи (`workbench/ready.json`, `products.json`, `owners.json`, `publication.json`) на машине не трогаются и больше не требуются для выкладки, отчёта о скорости и определения сессии Workbench.
- **Запись и проверка настроек в программе Mono (`bin/mono settings`):** команды выбора настроек, проверки и выбора режима Greptile перенесены в `bin/mono settings choose`, `bin/mono settings check` и `bin/mono settings greptile` (CLI-ветка `choose` в `scripts/settings.mjs` и файл `scripts/greptile-settings.mjs` удалены и больше не требуют Node.js; `scripts/settings.mjs` остаётся библиотекой для остальных скриптов). Поиск открытых сессий и старых установок при записи и код выхода `4` («ждём читателя») убраны. Чтение файла старой формы не изменилось, а предложение и перепись старой формы (`--rewrite`, `--follow`) пока остаются в `node scripts/settings-check.mjs`.

## Обновление до 0.116.0

С этой версии Mono ставится, обновляется и откатывается одной программой без Node.js, а копии влитых задач и крупные временные файлы убираются с диска сами. Править `.agents/mono.config.json` не нужно. Прежний установщик удалят в следующем выпуске.

### Установка и обновление

- **Первая установка или обновление до последнего выпуска:**

  ```bash
  curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install
  ```

  Для конкретной версии добавьте номер (`… | sh -s -- install 0.116.0`) или выполните `bin/mono install 0.116.0` из копии тега `v0.116.0`. Запуск `bin/mono install` из уже установленного пакета годится только начиная с `0.116.0`: в `0.115.0` и старше команды `install` нет (программа отвечает `unknown command 'install'` с кодом `2`). Достаточно одного агента (Claude Code или Codex). Остановить установку можно по Ctrl-C на любом шаге.
- **Обновление с `0.115.0` и с более старых версий:** с `0.115.0`, `0.114.0` и `0.113.1` переходите строкой `curl … | sh -s -- install 0.116.0` (или без номера), командой `bin/mono install 0.116.0` из копии тега `v0.116.0` либо прежней командой `node scripts/pack-update.mjs enqueue ...` из копии версии `0.116.0` (в `0.116.0` она стала тонкой прокладкой к `bin/mono install` и сразу печатает итоговый JSON). Если на компьютере ещё идёт старое фоновое обновление через `launchd`, новый установщик дождётся его завершения до старта. Данные Workbench (`workbench/`, `products.json`, `owners.json`, `operations/`, `landing/install/`, `releases/bindings/`) не переписываются. При переходе с версий старше `0.113.1` сначала выполните требования их разделов ниже (для `0.111.0` и старше остановите старый `watch-workers.mjs`, если он ещё работает).
- **Antigravity:** при установке строкой через `curl … | sh` интерактивного вопроса нет, поэтому добавьте `--antigravity`:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install --antigravity
  ```

  При прямом запуске `bin/mono install` в терминале на чистой установке (без `current.json`) программа спросит, ставить ли в Antigravity, если найдёт `agy`. Если плагин Mono уже стоит в Antigravity (`~/.gemini/config/plugins/mono`), дальнейшие обновления и откаты обновляют его сами (флаг `--no-antigravity` позволяет пропустить Antigravity).
- **Несколько профилей Claude Code:** установщик сам находит и обновляет все каталоги `~/.claude` и `~/.claude-*` с файлом `plugins/installed_plugins.json`, а также путь из `CLAUDE_CONFIG_DIR`. Дополнительный профиль вне `~/.claude*` передайте флагом `--profile <путь>` (можно указать несколько раз). Чужие записи и порядок ключей в `settings.json` и `plugins/known_marketplaces.json` сохраняются; при сбое профиль откатывается назад, а проектные копии плагина не перезаписываются.
- **Несколько компьютеров:** если в `~/.mono/machines.json` перечислены другие компьютеры (`[{ "ssh": "<хост>", "args": [...], "path": "<доп. PATH>" }]`), `bin/mono install` и `bin/mono rollback` рассылают выпуск на все компьютеры одновременно по `ssh`, передавая туда сам скрипт `bin/mono` без Node.js и копии репозитория. Старые ключи `--root`, `--config` и `--watcher-config` в `args` пропускаются автоматически; ключи вроде `--profile` и `--codex-home` передаются дальше. Не оставляйте `--antigravity` в `machines.json`: уже установленный Antigravity подхватывается сам, а при откате удалённая программа `rollback` флаг `--antigravity` не принимает; для первой установки Antigravity передайте `--antigravity` разово и уберите из `machines.json` перед откатом. Недоступный компьютер не мешает остальным: команда завершается с кодом `1` и называет его в ответе. Для установки повторите ту же команду; для отката повторите с явным номером (`bin/mono rollback --version 0.115.0`), так как повтор `bin/mono rollback` без версии вернёт локальный компьютер обратно вперёд. Для обновления только текущего компьютера задайте `MONO_UPDATE_THIS_MACHINE_ONLY=1`.
- **Как вернуться на `0.115.0`:** откат берёт сохранённую версию из `~/.mono/releases/` без повторного скачивания архива Mono (Claude Code при откате обновляет свой каталог плагина, а другим компьютерам нужен `ssh`, поэтому им сеть может понадобиться):

  ```bash
  bin/mono rollback
  ```

  или явно на нужную сохранённую версию:

  ```bash
  bin/mono rollback --version 0.115.0
  ```

  Возвращаются скиллы, вход для Codex, плагин Claude Code и прежние команды `0.115.0` (включая `pack-update.mjs status`). Если папки `0.115.0` нет на диске (например, на новом компьютере), команда `bin/mono install 0.115.0` откажет: у выпуска `0.115.0` нет архива нового установщика. В этом случае ставьте `0.115.0` прежним установщиком из копии тега `v0.115.0`:
  - с Linear Workbench (при наличии `~/.mono/orchestrator/mono/workbench/products.json`):

    ```bash
    PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
    node scripts/pack-install.mjs --tag v0.115.0 --root "$PRODUCT_STATE"
    ```

    (добавьте `--antigravity`, если нужен Antigravity; при локальной копии Mono с записью проверки выпуска передайте `--repo "$PWD" --config "$PRODUCT_CONFIG"`);
  - без Linear Workbench (только CLI): для Codex из копии тега `v0.115.0` выполните `node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.115.0` и `node scripts/codex-entry.mjs install`; для Claude Code закрепите `"ref": "v0.115.0"` в `settings.json` и `plugins/known_marketplaces.json` (по образцу блока отката в разделе `0.113.1` ниже) и выполните `claude plugin marketplace update mono-marketplace` и `claude plugin update mono@mono-marketplace`.
- **Открытые чаты:** уже открытые чаты и сессии исполнителей спокойно доживают на своей версии (`MONO_BOUND_PACK_ROOT`). При очистке старых версий установщик оставляет текущую, предыдущую и все версии, активные за последние сутки. Новые чаты сразу берут свежую версию из `~/.mono/releases/current.json`. В Claude Code хук сжатия чата (`bin/mono compact-hint`) теперь работает без Node.js и без сети.

### Какие команды заменили прежние скрипты

| Было | Стало |
| --- | --- |
| `node scripts/pack-update.mjs enqueue ...` / `pack-install.mjs` | `bin/mono install [<VERSION>] [--antigravity]` (`pack-update.mjs` остаётся прокладкой на один выпуск) |
| Откат через `pack-update.mjs enqueue --tag v<VERSION>` | `bin/mono rollback [--version <VERSION>]` |
| `node scripts/compact-hint.mjs` (удалён) | `bin/mono compact-hint` |
| `node scripts/project-config.mjs --repo <путь> --write\|--check` | `bin/mono project-config --repo <путь> --write\|--check` |
| `node scripts/settings-show.mjs --repo <путь>` (CLI убран) | `bin/mono settings show --repo <путь>` |
| `node scripts/settings.mjs role ...` (ветка `role` убрана; `choose` остаётся) | `bin/mono settings role ...` |
| `node scripts/ship-pr.mjs body\|ready\|decide\|mention ...` (удалён) | `bin/mono ship body\|ready\|decide\|mention ...` |
| `node scripts/orchestrator/qa.mjs polish-remarks\|close-polish ...` | `bin/mono qa polish-remarks\|close-polish ...` |
| Выбор, разбор записей и отчёт проверок скиллов (`skills-*.mjs`) | `bin/mono skills catalog\|select\|trace\|probe\|report ...` (сам живой прогон скиллов пока прежний) |
| `node scripts/validate-workflow.mjs` (удалён) | `bin/mono validate-workflow` |
| `node scripts/validate-plugin.mjs` (удалён) | `bin/mono validate-plugin` |
| `node scripts/read-budget.mjs` (удалён) | `bin/mono read-budget` |
| `node scripts/docs-check.mjs` (удалён) | `bin/mono docs-check` |
| `node scripts/changelog-assemble.mjs ...` (удалён) | `bin/mono changelog --worktree . --config .agents/mono.config.json [--check \| --issues <VERSION>]` |

### Копии влитых задач и временные файлы

- **Когда исчезают копии влитых задач:** после подтверждённого слияния `deploy.mjs merge` проверяет рабочие копии Linear Workbench того же репозитория (не дольше минуты). Чистые свободные копии, чей `HEAD` уже влит в основную ветку, переводятся на основную ветку репозитория в состоянии `detached`, после чего Linear Workbench сам убирает их с диска. Сессии ревью и проверки оркестратор закрывает сразу после принятого вердикта.
- **Что остаётся:** текущая копия, залоченные копии, копии с живым процессом, копии с незакоммиченными или неотслеживаемыми файлами, копии в середине операции git (`merge`, `rebase`, `cherry-pick`, `revert`, `bisect`), копии открытых или невлитых веток, а также копии с игнорируемыми файлами, которые нельзя пересобрать (например `.env`, локальные настройки и ключи; кэши вроде `node_modules`, `dist`, `target`, `.venv` не мешают). Ошибки уборки пишутся только в `cleanup.jsonl` и не срывают слияние.
- **Как оставить копию на диске:** заблокируйте её командой `git worktree lock <путь>` (снять блокировку можно командой `git worktree unlock <путь>`).
- **Крупные временные файлы:** для каждой рабочей копии Workbench команда `node scripts/session-temp.mjs` создаёт свою папку `<временная папка пользователя>/mono/<владелец>-<имя копии>` (права `0700`), куда исполнители и ревью складывают сборки, скачанное и копии кода. Когда рабочая копия исчезает и папка не занята, следующий запуск `qa.mjs copy` или `deploy.mjs merge` удаляет её сам.

### Что пока требует Node.js

Установка, обновление, откат и все команды из таблицы выше работают без Node.js. Node.js 22.13+ пока по-прежнему нужен для остальных частей пакета: выкладки (`deploy.mjs`), остальных команд проверки (`qa.mjs`), живого прогона проверок скиллов (`skills-suite.mjs`, `skills-run.mjs`), временной папки сессии (`session-temp.mjs`), выбора и проверки настроек (`settings-check.mjs`, `settings.mjs choose`), запуска и маршрутизации ролей (`agent-launch.mjs`, `workbench.mjs`) и переходной прокладки `pack-update.mjs`.

## Обновление до 0.115.0

При переходе с `0.114.0` дополнительных действий и правок `.agents/mono.config.json` не требуется: обновляйтесь обычной командой `pack-update.mjs enqueue` (или командами CLI выше).

- **Стенд независимой проверки убирается сразу после отчёта:** после публикации отчёта и видео QA останавливает свои процессы и удаляет стенд (`qa-copies.noindex/<KEY>-...` с копией репозитория и папками `tmp` и `home`) командой `node <корень>/scripts/orchestrator/qa.mjs clean --root <root> --issue <KEY> --head <head> --launch-id <launchId>`. Если проверка оборвалась раньше, стенд уберут `deploy.mjs merge` после слияния задачи или следующий запуск `qa.mjs copy` и `deploy.mjs merge`, когда копия проверяющего исчезнет (недельный срок хранения `QA_KEEP_MS` убран). Отчёт и видео остаются в Linear, а на диске сохраняется папка доказательств `<root>/qa/<KEY>/<head>/` (записи копий, видео и снимки экрана).
- **Убраны служебные сверки этапов и помощников:** удалены команды `workbench.mjs before` и `workbench.mjs after`, `agent-launch.mjs check` и скрипт `scripts/workbench-log.mjs` (для `workbench.mjs` остались только `host` и `product`, а `workbench.mjs product` теперь определяет продукт напрямую по git-корню и `.agents/mono.config.json` без записей установщика). Уже открытые чаты спокойно доживают на своей версии пакета.
- **Удалены остатки фоновых исполнителей, уборки и старых замков:** убраны скрипты `scripts/legacy-workers.mjs`, `scripts/orchestrator/landing-drain.mjs` и `scripts/cleanup-sweep.mjs`, неиспользуемые движки `kimi` и `pi` в `models.roles.autoreview.extraEngines`, а также автоматический поиск старых фоновых исполнителей в `workers.json` и остановка `watch-workers.mjs` в установщике. Ключ `landing.install: "wave-drain"` в настройках по-прежнему принимается без ошибок и ничего не делает; проверка `--breaking` продолжает требовать `control.state=idle`. Если на машине ещё работает старый сторож `watch-workers.mjs` от версии старше `0.112.0`, остановите его вручную до обновления. Синхронные и асинхронные файловые замки сведены к одному механизму, который корректно сравнивает время запуска процесса между разными часовыми поясами и сразу освобождает замок после гибели процесса-владельца; формат замков совместим с `0.113.1` и `0.114.0`.
- **Выкладка готова к будущему установщику:** `scripts/deploy.mjs outcome` уже умеет принимать ответ нового установщика по `version`, `commit` и `current.json` без требования свежего `ready.json`, закрывать его откаты и называть конкретное место при расхождении версий. Самого нового установщика в `0.115.0` нет: установка и обновление идут прежним установщиком, совместимость с ним и с `operationId` сохранена.
- **Проверка выпуска на Mac без полного Xcode:** тесты проверки выпуска (`pack-release.mjs verify`) теперь подставляют рабочий Git через исполняемый `sh`-сценарий вместо символической ссылки, поэтому проверка проходит на Mac только с Command Line Tools. Полный Xcode по-прежнему нужен только для проверки своих приложений iPhone и Mac.

## Обновление до 0.114.0

- **Один агент для установки, обновления и работы:** для установки и обновления Mono достаточно одного агента в `PATH` (`claude` или `codex`); отсутствующий агент не требуется и его папка не создаётся. Если второй агент появится позже, следующее обновление подключит его. Роли, проверка кода и второе мнение без явного выбора в настройках продукта или личном профиле переходят на подключённого агента (для ревью и второго мнения ставится пометка «одна семья»), а явный выбор недоступного агента не подменяется молча. При наличии двух или трёх агентов поведение не меняется.
- **Исключение места (`--remove-place`) и откат на старые версии:** если после `0.113.1` или при установке Codex вне `PATH` его папка есть в прежней записи и на диске, Mono обновит её с однострочным предупреждением; если Codex не нужен, исключите место флагом `--remove-place <путь>` (например, `--remove-place "$HOME/.codex"` в `pack-install.mjs` или `pack-update.mjs enqueue`). Если после прежней установки из `PATH` пропал `claude`, установщик откажет: верните `claude` в `PATH` или исключите место через `--remove-place <путь>` (если прервалась предыдущая замена, сначала верните `claude`). Версии старше `0.114.0` требуют Claude и Codex вместе и отказывают до любых изменений при наличии одного агента; откат на `0.113.1` работает как раньше, если оба места есть.
- **Antigravity по желанию:** `scripts/host-entry.mjs install` и `verify` без флагов больше не создают каталоги `~/.gemini` и не считают отсутствие Antigravity ошибкой. Точка входа Antigravity ставится и проверяется только при `--agy`, `--host agy` или если уже установлена (`--no-agy` продолжает действовать). Установка и обновление через `pack-install.mjs --antigravity` и `pack-update.mjs --antigravity` работают как раньше.
- **Greptile по желанию:** список ботов по умолчанию (`reviewBots.ship`) теперь пуст, а `settings-check.mjs` предлагает настроить Greptile только при наличии `.greptile/`, `greptile.json` или обязательной проверки Greptile в правилах ветки (список узнаваемых ботов `reviewBots.recognized` не менялся). Продукты с `orchestration.ship.greptile.mode` (`"own"` или `"on-demand"`) без явного `botChecks` продолжают ждать `["Greptile Review"]` без правок (при сравнении через `settings-show.mjs --to` из `0.113.0` или `0.113.1` для этих режимов покажет «сменится на пусто», но `0.114.0` продолжает ждать `"Greptile Review"`). Кто полагался на Greptile без явной настройки и хочет ждать его проверку в PR, добавляет в `.agents/mono.config.json` (или `.agents/mono-workflow.config.json`):

  ```json
  {
    "orchestration": {
      "ship": {
        "botChecks": ["Greptile Review"]
      }
    }
  }
  ```

  Либо записывает режим командой (допустимые значения: `--greptile own|on-demand`, `--audience internal|external`, `--security-review on|declined`):

  ```bash
  node scripts/settings-check.mjs apply --repo <путь> --greptile own --audience internal --security-review on
  ```

- **Удалён флаг `--clean`:** у команды `node scripts/project-config.mjs` больше нет флага `--clean`. Для создания файла настроек используйте `node scripts/project-config.mjs --repo <путь> --write`, для проверки `node scripts/project-config.mjs --repo <путь> --check`. Для обновления структуры действующего файла сначала проверьте его командой `node scripts/settings-check.mjs check --repo <путь>`, а затем перепишите через `node scripts/settings-check.mjs apply --repo <путь> --rewrite`. Если `--check` нашёл папки `.agents/skills/mono-*`, `.agents/skills/linear-*`, `.claude/skills/mono-*` или `.claude/skills/linear-*`, сначала посмотрите, что внутри, и удалите вручную только скиллы, скопированные из Mono.
- **Настройки формата старше 0.20 больше не читаются:** `scripts/project-config.mjs` больше не читает и не переносит `.agents/mono-workflow.config.md`, `.agents/linear-workflow.config.json` и `.agents/linear-workflow.config.md`. Если в продукте остался такой файл, сначала перенесите его через промежуточную версию `0.113.1`: в копии тега `v0.113.1` запустите `node scripts/project-config.mjs --repo <путь> --write` (без `--clean`), проверьте созданный `.agents/mono.config.json`, удалите старый файл настроек вручную и переходите на `0.114.0`. Действующие `.agents/mono.config.json` и `.agents/mono-workflow.config.json` работают как раньше.
- **Удалённые поля доставки и обратная совместимость:** семь удалённых полей в `orchestration.delivery` (`collectionRetries`, `quietSec`, `evidenceLimitSec`, `pollSec`, `stallSec`, `hangSec`, `autoMerge`) и `orchestration.tools` принимаются молча и ни на что не влияют; верхний ключ `tools` принимается с предупреждением и не ломает проверку. Править действующие конфиги при обновлении или откате на `0.113.1` и `0.113.0` (при наличии обоих мест Claude и Codex) не нужно.

## Обновление до 0.113.1

Точечный выпуск после `0.113.0`: Mono на Mac работает без Xcode и Command Line Tools и не вызывает системное окно установки Apple, при отсутствии рабочего `git` сообщает об этом одной строкой, а отказ слияния PR называет конкретную причину. При переходе с версии старше `0.113.0` сначала выполните раздел `0.113.0`.

- **Настройки и зависимости:** менять настройки (`.agents/mono.config.json`) не нужно. Для работы Mono нужен рабочий `git` любой установки (Homebrew, официальный установщик, Nix или Xcode Command Line Tools); Xcode нужен только для проверки своих приложений iPhone и Mac.
- **В Linear Workbench:** обновление с `0.113.0` идёт штатно через очередь из копии тега `v0.113.1`:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-update.mjs enqueue --tag v0.113.1 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  node scripts/pack-update.mjs status --root "$PRODUCT_STATE"
  ```

  - **Одиночная машина с постоянной копией Mono (передаёте `--repo` или `--config`):** установщику нужна локальная запись проверки выпуска `$PRODUCT_STATE/landing/release-verification/<tree>.json`, иначе он откажет. Её создаёт `node scripts/pack-release.mjs verify --root "$PRODUCT_STATE" --repo "$PWD" --commit refs/tags/v0.113.1` (или скопируйте этот файл с основной машины).
  - **Одиночная машина без локальной копии Mono / без локальной записи проверки:** опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"` (`node scripts/pack-update.mjs enqueue --tag v0.113.1 --root "$PRODUCT_STATE"`) — установщик проверит зелёный статус `mono/release-verification` в GitHub без локального файла.
  - **Рассылка на несколько машин (`~/.mono/machines.json`):** на основной машине обязательны `--repo "$PWD"` (без `--repo` рассылка падает с ошибкой «для других машин нужен --repo с тегом выпуска») и локальная запись `$PRODUCT_STATE/landing/release-verification/<tree>.json` — `pack-update.mjs enqueue` сам передаст запись на остальные машины вместе с тегом. Если пользуетесь Antigravity, добавьте `--antigravity`.
- **Если на машине только CLI без Workbench:** в Claude Code обновите маркетплейс и плагин командами `claude plugin marketplace update mono-marketplace` и `claude plugin update mono@mono-marketplace` (сняв `ref`, см. блок отката ниже); в Codex — из копии тега `v0.113.1`:

  ```bash
  node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.113.1
  node scripts/codex-entry.mjs install
  ```

### Как откатиться

- **В Linear Workbench:** откатывайтесь через очередь `pack-update.mjs enqueue` (а не прямым `pack-install.mjs`): после прямого отката очередь оставляет `0.113.1` в `active.json` и на повторный `enqueue --tag v0.113.1` отвечает `active / installed`, хотя активной остаётся `0.113.0`. Через очередь и откат, и возврат работают штатно:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-update.mjs enqueue --tag v0.113.0 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  node scripts/pack-update.mjs status --root "$PRODUCT_STATE"
  ```

  На одиночной машине без постоянной копии Mono опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"` (при рассылке на несколько машин `--repo "$PWD"` обязателен); если пользуетесь Antigravity, добавьте `--antigravity`.
- **В Claude Code без Workbench:** для отката на `0.113.0` закрепите `"ref": "v0.113.0"` в обоих файлах (`settings.json` и `plugins/known_marketplaces.json`, см. [инструкцию](references/install.md#plugin-updates)), обновите плагин и проверьте установленную версию (`0.113.0`):

  ```bash
  node -e '
    const fs = require("fs"), dir = process.env.CLAUDE_CONFIG_DIR || `${process.env.HOME}/.claude`;
    for (const [rel, pick] of [
      ["settings.json", d => d.extraKnownMarketplaces?.["mono-marketplace"]],
      ["plugins/known_marketplaces.json", d => d["mono-marketplace"]],
    ]) {
      const f = `${dir}/${rel}`; if (!fs.existsSync(f)) continue;
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (pick(d)?.source) { pick(d).source.ref = "v0.113.0"; fs.writeFileSync(f, JSON.stringify(d, null, 2) + "\n"); }
    }
  '
  claude plugin marketplace update mono-marketplace
  claude plugin update mono@mono-marketplace
  claude plugin list
  ```

- **В Codex без Workbench:** из копии тега `v0.113.0` выполните `node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.113.0` и `node scripts/codex-entry.mjs install`. Настройки `.agents/mono.config.json` при обновлении не меняются и совместимы с `0.113.0`.

## Обновление до 0.113.0

Это облегчённый выпуск Mono: один короткий скилл исполнителя `mono:delivery` вместо `mono:implementation` и `mono:ship`, сжатый `mono:deploy` со слиянием одной командой, два пути в `mono:discovery` с передачей реальных случаев до исполнителя и QA, прямая запись артефактов в Linear, тонкий `mono:qa` без протокола сертификатов и короткая структурная проверка репозитория. При переходе с версии старше `0.112.0` сначала выполните раздел `0.112.0`.

### Что сделать при обновлении с 0.112.0

- **В Linear Workbench:** с `0.112.0` обновление идёт штатно через очередь из копии тега `v0.113.0`:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-update.mjs enqueue --tag v0.113.0 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  node scripts/pack-update.mjs status --root "$PRODUCT_STATE"
  ```

  - **Одиночная машина с постоянной копией Mono (передаёте `--repo` или `--config`):** установщику нужна локальная запись проверки выпуска `$PRODUCT_STATE/landing/release-verification/<tree>.json`, иначе он откажет. Её создаёт `node scripts/pack-release.mjs verify --root "$PRODUCT_STATE" --repo "$PWD" --commit "$(git rev-parse 'v0.113.0^{commit}')"` (или скопируйте этот файл с основной машины).
  - **Одиночная машина без локальной копии Mono / без локальной записи проверки:** опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"` (`node scripts/pack-update.mjs enqueue --tag v0.113.0 --root "$PRODUCT_STATE"`) — установщик проверит зелёный статус `mono/release-verification` в GitHub без локального файла.
  - **Рассылка на несколько машин (`~/.mono/machines.json`):** на основной машине обязательны `--repo "$PWD"` (без `--repo` рассылка падает с ошибкой «для других машин нужен --repo с тегом выпуска») и локальная запись `$PRODUCT_STATE/landing/release-verification/<tree>.json` — `pack-update.mjs enqueue` сам передаст запись на остальные машины вместе с тегом. Если пользуетесь Antigravity, добавьте `--antigravity`.
- **Если на машине только CLI без Workbench:** в Claude Code обновите маркетплейс и плагин командами `claude plugin marketplace update mono-marketplace` и `claude plugin update mono@mono-marketplace`; в Codex — из копии тега `v0.113.0` (`codex-entry.mjs install` штатно обновит точку входа `mono-entry` с `1.3.2` до `1.3.3` — убраны `implementation` и `ship`, прежние имена ведут на `delivery`):

  ```bash
  node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.113.0
  node scripts/codex-entry.mjs install
  ```

- **Если вручную задавали `MONO_BIN`:** снимите переменную или обновите локальный бинарник — в `0.113.0` изменились формат `read-budget` и списки скиллов в `read-budget`, `validate-plugin` и `docs-check`. Без `MONO_BIN` скрипт `bin/mono` сам скачает и проверит бинарник `v0.113.0` после публикации тега.

  ```bash
  unset MONO_BIN
  ```

### Что сломается, если ничего не делать

- **Удалённые скиллы `mono:implementation` и `mono:ship`:** их работу целиком выполняет `mono:delivery`. Вызовы старых имён `implementation`, `implement` и `ship` через точку входа хоста перенаправляются на `delivery`, но прямые пути `skills/implementation/`, `skills/ship/` и `evals/ship/` удалены.
- **Слияние PR и допуск рискованных задач в `scripts/deploy.mjs merge`:** слияние теперь запускается одной командой с прямыми флагами:
  `deploy.mjs merge --pr <N> --issue <KEY> --risk <tiny|standard|deep|risky> --repo <owner/repo> --head <SHA>` (риск задачи теперь передаётся напрямую через `--risk` вместо удалённого `qa.mjs prepare --risk`; для PR починки после отката добавляется `--fix <ключ задачи починки>`).
  - **Допуск QA для `risky`:** требуется, только когда в продукте QA не отключён (`qa.enabled !== false`), включён до слияния (`qa.beforeMerge !== false`) и настроен рецепт QA (блок `qa` в `.agents/mono.config.json` или запись продукта в `references/qa-recipes.md`). В этом случае передаются `--qa-verdict passed --qa-head <SHA> --qa-report <url>` (и при необходимости `--qa-remarks <файл>`). Флаг `--qa-report` (и поле `qa.report`) принимает только ссылку на комментарий в той же задаче Linear (`https://linear.app/.../issue/<KEY>#comment-...`) — ссылка на саму задачу без `#comment-...` или на другую задачу отклоняется. Флаг `--request <файл>` продолжает работать, но прежний сертификат `mono-qa certificate` и сохранённый `gate.json` слияние для неслитого рискованного PR больше не открывают.
  - **Обычный текстовый комментарий в PR — даже вида «P0, не вливать» — больше не останавливает слияние.** Слияние останавливают `CHANGES_REQUESTED`, незакрытая ветка ревью, статус черновика (`draft`), красные/незавершённые/отсутствующие обязательные проверки и смена `HEAD`.
- **Устаревший бинарник в `MONO_BIN`:** старый бинарник от `0.112.0` будет выдавать прежний формат `read-budget` с лишними предупреждениями и проверять удалённые скиллы `implementation` и `ship`.
- **Удалённые скрипты, подкоманды и флаги** (затронет только тех, кто вызывает их вручную или из своих скриптов):
  - удалены `scripts/idea-gate.mjs`, `scripts/skills-records.mjs`, `scripts/linear-readback.mjs`, `scripts/lint-mono-artifacts.mjs`, `scripts/prose-check.mjs`, `scripts/wave-cost.mjs`, `scripts/legacy-worker-logs.mjs`, `scripts/token-usage.mjs`, `scripts/change-size.mjs`;
  - удалены протокол сертификатов и публикации QA (`scripts/qa-certificate.mjs`, `scripts/qa-publication.mjs`, `scripts/qa-progress.mjs`, `scripts/qa-claude-verification.mjs`, `scripts/qa-publication-supervisor.mjs`), подкоманды `qa.mjs` (`prepare`, `open`, `publish`, `progress`, `check-owner`, `launch-claude`, `verify-claude`, `publication-body`, `publication-claude-begin`, `publication-claude-active`, `publication-claude-end`, `confirm-publication`, `state-write`, `rollback-check`) и параметры `qa.mjs sleep-check` (`--root`, `--issue`, `--head`, `--scope` — остались только `--from` и `--to`). Флаг `qa.mjs copy --launch-id` сохранён и стал необязательным;
  - удалены подкоманда `settings-check.mjs refuse --offer rewrite`, флаги `--consent` / `--branch-consent` в `scripts/settings-check.mjs` (и файл `refusals.json`), а также неиспользуемые флаги `--delivery-root` / `--delivery-issue` в `scripts/agent-launch.mjs`;
  - удалены устаревшие режимы `mono:review` (остались только код-ревью PR `code` и добровольное второе мнение), `skills/deploy/references/none.md` и дублирующие файлы `references/contracts/`, `references/artifact-contracts.md`, `references/artifact-quality.md`, `references/questioning.md`, `references/repair-machine.md`, `references/qa-claude-launch.md`.

### Что старые настройки и записи продолжают читаться

- **Настройки продуктов (`.agents/mono.config.json`) править не нужно:**
  - **молча (без ошибок и предупреждений)** принимаются `ideaGate`, `researchGate`, `discoveryGate` (а также `issueOnlyLane`, `models.pairingAccepted`, `orchestration.maxParallelWorkers`);
  - **без ошибок, но с предупреждением в `project-config.mjs --check`** (`Warning: <поле> is deprecated`) принимаются `workflows.implementation`, `workflows.ship` и `models.roles.autoreview` (если там не указаны удалённые движки `kimi` или `pi`).
- **Существующие записи в Linear и открытые PR не переписываются:** старые комментарии `Ведёт оркестратор.`, `mono-idea: approved`, `mono-package: start`, `mono-design`, уже созданные задачи и PRD, прежние отчёты `mono-qa certificate` (для закрытия уже слитых задач и списков замечаний), старые записи с полем `size` и открытые PR со скрытыми метками `<!-- mono:ship body ... -->` продолжают читаться и сливаются без ошибок. В `deploy.mjs merge` флаг `--request` сохранён.

### Технические подробности

- **Один скилл исполнителя и простое слияние (MONO-1508):** `mono:delivery` (14 903 Б, 4 файла с `AGENTS.md`, `references/execution-quality.md` и `templates/pr-body.md`) заменил `delivery` + `implementation` + `ship`; `mono:deploy` сжат до 14 968 Б (7 файлов, правила цели `none` в `SKILL.md`), закреплены быстрая повторная read-only проверка перед откатом, немедленный откат с повторной проверкой прода и полная задача починки. Для цели `none` одна команда `deploy.mjs merge` закрывает задачу без отдельных `check` и `outcome`; описание PR больше не несёт скрытых HTML-меток `<!-- mono:ship body ... -->`.
- **Два пути в `mono:discovery` и сквозные случаи (MONO-1501, MONO-1502):** короткий путь до 6 тыс. знаков для ясных проектов и полный до 15 тыс. со сверкой свежего кода, 100% проверкой обещаний владельца, коротким файлом реальных случаев и обязательным слепым критиком с кодом; нарезка переносит случаи и пороги в «Готово, когда» задач, QA берёт их в ожидания, а ремонт обновляет файл случаев и затронутые задачи.
- **Структурная проверка и сжатый справочник (MONO-1504, MONO-1505):** `scripts/validate-workflow.mjs` проверяет только структуру (манифесты, живые ссылки, `.agents/mono.config.json`, frontmatter скиллов); `HANDBOOK.md` сжат до карты-индекса; `docs-check` переведён в запуск при правке `docs/` и синхронизации вики; `read-budget` (Node и `bin/mono`) стал диагностическим отчётом размеров (полный счёт `--skill`: `delivery` 14 903 Б, `deploy` 14 968 Б, `qa` 25 962 Б без платформенного рецепта, `orchestrator` 47 409 Б, `handoff` 56 448 Б, `idea` 90 628 Б); `skills/orchestrator/` больше не гоняет ежеходный `pack-releases.mjs current`, автоматический `settings-check.mjs` на входе и обход `icon: null` на `resume`.
- **Прямая запись в Linear (MONO-1506):** запись идеи, согласия, пакета, дизайна и Tech Spec идёт напрямую без локальных JSON-дампов MCP, `sha256` текстовых записей, `mono-idea-snapshot` и обязательного обратного чтения (отпечаток `images` для архива макетов сохранён; `qa.mjs design-snapshot` отцеплен от `idea-gate.mjs`).
- **Тонкий `mono:qa` (MONO-1507):** рецепты разделены на индекс `references/qa-recipes.md` и платформенные файлы `references/qa-recipes/{web,mobile,macos,terminal}.md`; `qa.mjs` сохраняет `copy`, `video`, `release-scope`, `design-snapshot`, `screen-*`, `live-run`, `polish-remarks`, `close-polish`, `sleep-check`, а также `sim-seats.mjs`, `qa-screen.mjs` и `qa-sleep.mjs`.
- **Мелкие правки (MONO-1510, MONO-1511, MONO-1513):** убраны остатки фонового запуска из `references/owner-dialog.md` и `scripts/agent-launch.mjs`, уточнена инструкция `0.112.0` в `UPGRADING.md`, а в `wiki-sync` добавлены до трёх попыток чтения из GitHub с паузами 2 и 5 секунд.

### Как откатиться

- **В Linear Workbench:** откатывайтесь через очередь `pack-update.mjs enqueue` (а не прямым `pack-install.mjs`): после прямого отката очередь оставляет `0.113.0` в `active.json` и на повторный `enqueue --tag v0.113.0` отвечает `active / installed`, хотя активной остаётся `0.112.0`. Через очередь и откат, и возврат работают штатно:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-update.mjs enqueue --tag v0.112.0 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  node scripts/pack-update.mjs status --root "$PRODUCT_STATE"
  ```

  На одиночной машине без постоянной копии Mono опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"` (при рассылке на несколько машин `--repo "$PWD"` обязателен); если пользуетесь Antigravity, добавьте `--antigravity`.
- **В Claude Code без Workbench:** для отката на `0.112.0` закрепите `"ref": "v0.112.0"` в обоих файлах (`settings.json` и `plugins/known_marketplaces.json`, см. [инструкцию](references/install.md#plugin-updates)), обновите плагин и проверьте установленную версию (`0.112.0`):

  ```bash
  node -e '
    const fs = require("fs"), dir = process.env.CLAUDE_CONFIG_DIR || `${process.env.HOME}/.claude`;
    for (const [rel, pick] of [
      ["settings.json", d => d.extraKnownMarketplaces?.["mono-marketplace"]],
      ["plugins/known_marketplaces.json", d => d["mono-marketplace"]],
    ]) {
      const f = `${dir}/${rel}`; if (!fs.existsSync(f)) continue;
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (pick(d)?.source) { pick(d).source.ref = "v0.112.0"; fs.writeFileSync(f, JSON.stringify(d, null, 2) + "\n"); }
    }
  '
  claude plugin marketplace update mono-marketplace
  claude plugin update mono@mono-marketplace
  claude plugin list
  ```

- **В Codex без Workbench:** из копии тега `v0.112.0` выполните `node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.112.0` и `node scripts/codex-entry.mjs install` (вернёт точку входа `mono-entry` с `1.3.3` к `1.3.2`). Настройки `.agents/mono.config.json` при обновлении не меняются и совместимы с `0.112.0`.

## Обновление до 0.112.0

Это выпуск с переходом на работу только в прямых видимых сессиях Linear Workbench, единым входом через «Идею» и новым двухзонным форматом задач. При переходе с версии старше `0.111.0` учтите также раздел `0.111.0`.

### Что исчезло

- **Фоновый запуск исполнителей и сторож:** удалены `dispatch.mjs`, `spawn.mjs`, `resume.mjs`, `stop.mjs`, `retire.mjs`, фоновые транспорты (`codex-cli`, `claude-cli`, `agy-cli`), сторож (`watch-workers.mjs`), сборщик (`collector.mjs`), фоновое «второе мнение» и стенд QA (`qa-stand.mjs`).
- **Фоновое ревью, ворота попыток и автослияние:** удалены фоновое ревью кода (`code-review.mjs`, `evals/code-review/`), ворота и состояние попыток (`gate.mjs`, `delivery-state.mjs`, `review-rounds.mjs`, `delivery-criteria.mjs`, `implementation-comment.mjs`), фоновое автослияние (`auto-merge.mjs`, `late-pr-remarks.mjs`, `remark-check.mjs`), консольный запуск GPT QA (`qa-gpt-launch.mjs`, `qa.mjs launch-gpt`), счётчики кругов (`rounds.mjs`, `command-state.mjs`, `task-change.mjs`) и пул слотов (`host-slots.mjs`). Чтение PR и обязательных проверок GitHub вынесено в `pr-checks.mjs`, песочница проверок выпуска — в `host-verification.mjs`, а маршрут любой видимой роли показывает `node scripts/agent-launch.mjs route --role <роль> --config <файл>`.
- **Поддержка Capy:** удалены выбор места проекта, скрипты `scripts/capy-chat.mjs` и `scripts/project-place.mjs`, справка `references/capy.md`, инструкция `docs/capy.md` и шаблоны `templates/capy/`. Инструкция по запасному облачному Mac перенесена в `references/cloud-mac.md` (основным остаётся свой Mac, сначала Mac mini).
- **Отдельный скилл маленьких задач и разборщик старого согласия:** удалены `mono:issue`, роль `agents/issue.md`, справка `references/issue-only-lane.md`, `scripts/resolve-issue-context.mjs`, его заготовки и ветка `issue-only` в `scripts/idea-gate.mjs`. Маленькие правки на один PR без проекта и находки агента ведутся внутри `mono:idea` (`skills/idea/references/task.md`), без сборных задач.
- **Запись числовых оценок Linear:** Handoff больше не пишет числа в поле `estimate` Linear — размер хранится строкой `Размер:` в теле задачи и `размер:` в записи пакета.
- **Источник `nia` в веб-поиске:** в карантинном `web-scout` необязательный публичный HTTP MCP `nia` (`NIA_API_KEY`) заменён на `githits` (`GITHITS_API_TOKEN`, `https://mcp.githits.com`).

### Что сделать перед установкой

- **Первый переход с `0.111.0` запускайте напрямую через `pack-install.mjs`, а не через очередь `0.111.0`.** Сначала задайте `PRODUCT_STATE` и проверьте статус очереди (без прошлых обновлений `pack-update.mjs status` вернёт код `1` и «активных запросов обновления не найдено» — это не ошибка), дождитесь завершения активного фонового обновления, затем запустите установщик напрямую из копии тега `v0.112.0`:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-update.mjs status --root "$PRODUCT_STATE"
  node scripts/pack-install.mjs --tag v0.112.0 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  ```

  Если на машине нет постоянной копии Mono с конфигом, опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"` (иначе установщик потребует локальную запись `landing/release-verification/<tree>.json`); если пользуетесь Antigravity, добавьте `--antigravity` (при открытом Antigravity `pack-install.mjs` завершится с кодом `0` и `installed`, а сам Antigravity останется на прежней версии с отметкой `waiting` — закройте его и повторите установку). При работающем постоянном стороже очередь `0.111.0` (`pack-update.mjs enqueue`) для первого перехода не подходит: в `0.112.0` нет `watch-workers.mjs`, поэтому она не находит каталог для перезапуска наблюдателя («нет проверенного каталога пакета для перезапуска наблюдателя») и откатывает установку (`rolled-back`). На нескольких машинах (`~/.mono/machines.json`): если на второй машине есть постоянная копия Mono, сначала перенесите туда с основной машины запись проверки выпуска (`REMOTE_STATE` — вывод `node scripts/mono-home.mjs installer` на второй машине или её `--root`):

  ```bash
  TREE="$(git rev-parse 'v0.112.0^{tree}')"
  ssh <HOST> "mkdir -p '$REMOTE_STATE/landing/release-verification'"
  scp "$PRODUCT_STATE/landing/release-verification/$TREE.json" \
    "<HOST>:$REMOTE_STATE/landing/release-verification/$TREE.json"
  ```

  Затем сделайте прямой переход на каждой машине, на основной машине один раз поставьте тот же тег в штатную очередь `0.112.0` (`node scripts/pack-update.mjs enqueue --tag v0.112.0 --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"`) и подтвердите `installedEverywhere: true` через `pack-update.mjs status`. Последующие обновления с `0.112.0` идут штатно через `pack-update.mjs enqueue`.
- **Старого сторожа (если он ещё запущен от версии до `0.112.0`) остановите вручную перед обновлением:** в `0.112.0`–`0.114.0` установщик останавливал постоянный `watch-workers.mjs` сам, но в новых версиях автоматический поиск и остановка сторожа убраны.
- **Проверьте, что нет живого старого исполнителя:** обычная старая запись фонового исполнителя в `workers.json` без живого процесса обновлению не мешает. В `0.112.0`–`0.114.0` установщик отказывает, не меняя установку, и называет задачу при живом процессе (дождитесь завершения или остановите вручную) либо при незакрытой старой записи с `visible: true` без отметки остановки — тут ожидание не поможет: до обновления выполните из копии `v0.111.0` команду `node scripts/orchestrator/stop.mjs <KEY> --root "$PRODUCT_STATE" --reason upgrade` (для другого продукта подставьте в `--root` его каталог состояния с `workers.json`), затем повторите `pack-install.mjs`. В `0.115.0` и новее проверка `workers.json` убрана, поэтому живой старый процесс остановите вручную до обновления.
- **Настройки продукта править не нужно:** прежние ключи в `.agents/mono.config.json` (`orchestration.transport`, `orchestration.delivery.autoMerge`, `collectionRetries`, `quietSec`, `evidenceLimitSec`, `pollSec`, `issueOnlyLane`, `linearEstimates` и др.) принимаются схемой без ошибок и советов править файл и ни на что не влияют. В Codex `node scripts/codex-entry.mjs install` штатно обновит точку входа с `1.3.1` до `1.3.2` (убрано упоминание `issue`).
- **Необязательная уборка ключей:** если раньше пользовались Capy, при желании удалите локальный ключ `~/.mono/capy/key` (и переменную `CAPY_API_KEY`) и отзовите его в настройках Capy. Если для `web-scout` использовался `NIA_API_KEY`, при желании замените его на `GITHITS_API_TOKEN` (без токена поиск работает через встроенные и публичные источники).
- **Бинарники Blood (`bin/mono`):** это первый выпуск, для которого страница выпуска собирает четыре готовых бинарника (`macos-arm64`, `macos-x64`, `linux-x64`, `linux-arm64`) и `SHA256SUMS.txt` (неполная страница не публикуется). Скрипт `bin/mono` устроен так, что без Node и компилятора сам скачивает бинарник, сверяет SHA-256 и дальше работает из кэша без сети (живая проверка пройдёт после публикации тега); ставить Blood вручную не нужно.

### Что с начатой работой

- **Старые файлы на диске целы:** прежние `workers.json`, `attempts.json`, журналы, квитанции и папки попыток остаются на диске нетронутыми только для чтения.
- **Открытые ветки и PR:** начатые задачи доводятся в прямой видимой сессии на той же ветке и PR; слияние идёт командой `node scripts/deploy.mjs merge --request <файл>` с полями `pr` и `risk` (без `--attempt` и `workerAttempt`).
- **Сессии верхнего уровня и имена:** новая работа в Linear Workbench открывается одной сессией верхнего уровня (`relation: "sibling"`), после выбора масштаба без открытия второй сессии продолжается как сессия проекта, задачи или инициативы до пакета и старта и передаёт пакет сессии оркестратора (только сессия оркестратора открывает исполнителей, ревью и проверку; в правилах добавлен возврат зависших дочерних сессий и чтение пустых отчётов из ленты). Имена сессий передаются первой строкой через `rename_session` без приставок и номеров задач. В новых записях пишется «Ведёт сессия проекта.», а прежние записи «Ведёт оркестратор.» и уже открытые сессии продолжают работать без переписывания.
- **Начатые маленькие задачи без проекта:** прежние задачи с меткой `issue-only`, маркером и отпечатком читаются и доводятся как есть без переоформления и повторного согласия (`skills/idea/references/task.md#прежние-задачи`). Новые правки на один PR согласуются в «Идее» одной строкой `Решение владельца: … Можно начинать.` (или `Решил сам: … Можно начинать.` при действующем разрешении).
- **Формат задач и проекты из Capy:** новые задачи во всех продуктах сразу оформляются в едином двухзонном формате (`templates/issue.md`: экран для человека сверху и свёрнутый блок `>>> **Для агента**` снизу). Прежние задачи в 18-раздельном формате (с `# Ревью-гейт` и `# Прочитать сначала`) и проекты со строкой «Проект идёт в Capy.» не переписываются и продолжаются в Linear Workbench.

### Как откатиться

- **Команда отката** — запустите установщик из копии тега `v0.111.0`:

  ```bash
  PRODUCT_STATE="$(node scripts/mono-home.mjs installer)"
  node scripts/pack-install.mjs --tag v0.111.0 \
    --repo "$PWD" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG"
  ```

  Если на машине нет постоянной копии Mono с конфигом, опустите вместе `--config "$PRODUCT_CONFIG"` и `--repo "$PWD"`; если пользуетесь Antigravity, добавьте `--antigravity`. Для CLI без Workbench используйте [инструкцию обновления](references/install.md#plugin-updates); в Codex выполните из копии тега `v0.111.0` команды `node scripts/pack-releases.mjs publish --repo "$PWD" --tag v0.111.0` и `node scripts/codex-entry.mjs install` (вернёт точку входа к `1.3.1`).
- **Совместимость данных при откате:** `workers.json`, `attempts.json`, журналы, папки попыток и `.agents/mono.config.json` при обновлении не меняются, поэтому `v0.111.0` продолжает работать с ними и с прежними задачами (`issue-only`, 18-раздельный формат, настройки с `issueOnlyLane` и `linearEstimates`) без правок.
- **Ограничения для новых записей, созданных уже в `0.112.0`:** скрипт `resolve-issue-context.mjs` в `v0.111.0` ждёт у задач без проекта метку `issue-only` и маркер, поэтому новые маленькие задачи, оформленные в `0.112.0` только строкой `Решение владельца: …`, в `v0.111.0` нужно вести прямой сессией без старого разборщика либо довести до отката; то же относится к новым задачам в двухзонном формате без `# Ревью-гейт` (прямые видимые сессии `v0.111.0` берут риск из запроса `deploy.mjs` / `qa.mjs`, тогда как фоновый `dispatch.mjs` в `v0.111.0` ожидает прежние разделы). Для двухзонных UI-задач команда `qa.mjs design-snapshot` в `v0.111.0` ищет строку `Дизайн:` только в разделе `# Прочитать сначала` — такие задачи лучше довести до отката либо передать старой команде входной `--issue-file` с этим разделом.

## Обновление до 0.111.0

Обновляйтесь с 0.110.0 прежней командой `scripts/pack-update.mjs enqueue --tag v0.111.0` из копии тега (см. раздел `0.112.0`). Добавьте
`--antigravity`, если пользуетесь Antigravity; при переходе с более ранней версии учтите раздел
`0.110.0`. Настройки продукта (`.agents/mono.config.json`, `.agents/mono.choices.json`), личный
профиль `~/.mono/model-profiles.json`, прежние записи и начатые задачи править не нужно. В Codex
`codex-entry.mjs install` штатно обновит точку входа с `1.3.0` до `1.3.1` (из описания убрана
`initiative`).

- **Прямые видимые сессии Workbench по умолчанию:** роли исполнителя, ревью, проверки (`mono:qa`)
  и второго мнения в правилах Mono теперь идут отдельными видимыми сессиями без реестра
  `workers.json`, снимков контекста, сторожа и сборщика.
  - **Начатые задачи со старой записью исполнителя:** старый фоновый путь (`dispatch.mjs`,
    `workers.json`, `attempts.json`, `retire.mjs`) остаётся рабочим. Пока ключ задачи есть в
    `attempts.json`, `deploy.mjs merge` по-прежнему требует `workerAttempt` зарегистрированной
    попытки и подтверждённый `confirmedShip`, поэтому такие задачи доводятся прежним порядком до
    `retire`.
  - **Передача риска и выбранной модели:** без старого реестра риск задачи передаётся в запросе
    управляющей сессии из строки «Риск:» раздела «Ревью-гейт» задачи (`risk` в файле запроса
    `deploy.mjs`, `--risk` в `qa.mjs prepare`, `--risks` в `qa.mjs release-scope`). Если есть и
    старая запись в реестре или пинах, и риск из запроса, действует более строгий риск. Если риск
    не передан и старой записи нет, поведение прежнее с явным сообщением «риск задачи не записан,
    тестировщик проверит её в выпуске». Личный выбор моделей для проверки передаётся флагом
    `--personal-roles` в `qa.mjs` (`open`, `check-owner`, `launch-claude`, `launch-gpt`).
  - **Выкладка PR без номера попытки:** порядок выкладки без `workerAttempt` перенесён в общие
    правила `skills/deploy/SKILL.md`: после `ship-pr.mjs body` идёт команда
    `deploy.mjs merge --request <файл>` с полями `pr` и `risk`. Живой прогон, сверка экранов и
    снимок дизайна без старой попытки работают по `--root` и `--issue` (`qa.mjs live-run`,
    `qa.mjs screen-items`, `qa.mjs screen-check`, `qa.mjs design-snapshot`).
- **Инициатива перенесена в «Идею»:** отдельной команды и скилла инициативы больше нет
  (`skills/initiative/` удалён). Большая цель на несколько этапов начинается, согласуется с датой
  остановки, пересматривается после каждого этапа и закрывается прямо в «Идее» (`mono:idea`).
  Прежние инициативы, полные записи согласия `mono-initiative: approved` с хешами и карты
  «К1, К2…» читаются и действуют без правок.
- **Иконка и цвет новых проектов:** каждый новый проект в «Идее» и карте инициативы сразу получает
  встроенную иконку и цвет по смыслу из списка Linear без эмодзи. Если у открытого проекта осталась
  стандартная иконка (`icon: null`), оркестратор подбирает подходящую при возобновлении работы, не
  трогая уже выбранные.
- **Показ настроек и проверка `pendingSpawn`:** `settings-show.mjs` больше не приписывает строкам
  ревью ошибку модели `worker-default` и принимает составные имена вида `opus-x-low` в Antigravity
  одинаково с запуском (отклоняются только точные короткие имена `opus`, `sonnet`, `haiku`,
  `fable`). При проверке `pendingSpawn` посторонние процессы, успевшие завершиться или стать зомби,
  один раз перечитываются и пропускаются.
- **Фундамент `bin/mono` и `native/`:** в репозиторий добавлены исходники будущей утилиты на Blood
  `0.0.30` (`native/`) и скрипт запуска `bin/mono`. Это только задел для разработки: ни установка,
  ни одна пользовательская команда Mono ими не пользуется, готовых релизных файлов программы в
  `0.111.0` нет, ставить Blood не нужно. При прямом запуске `bin/mono` без Blood (и без `MONO_BIN`
  или кэша) скрипт честно завершается с кодом `1` и сообщением `mono: failed to download
  SHA256SUMS.txt`.
- **Откат:** та же команда с `--tag v0.110.0` из копии тега `v0.111.0`. Проверено делом на скриптах
  тега `v0.110.0` во временной папке с временным `HOME`:
  - **Короткая запись согласия инициативы без хешей:** запись формата `0.111.0`
    (`mono-initiative: approved initiative=<uuid> by=owner` без `brief-sha256`, `decision`,
    `decision-sha256` и `decision.json`) проходит в `0.111.0` (`pass`, код `0`), но в `v0.110.0`
    `idea-gate.mjs initiative` отказывает с `bad-record` (код `1`), потому что ждёт все три поля
    хешей и `decision.json`. Прежние полные записи с хешами работают в обеих версиях.
  - **Запрос риска прямой сессии и команды QA без реестра:** `v0.110.0` не читает поле `risk` в
    запросе `deploy.mjs` и в `gate.json`. Для рискованной задачи без записи в `workers.json` или
    `dispatch/` функции `testerMode` и `qaDeliveryState` в `v0.110.0` возвращают `no-risk` и
    `not-connected` («риск задачи не записан, тестировщик проверит её в выпуске»). Команда
    `deploy.mjs merge` в `v0.110.0` пропускает QA-ворота и сразу переходит к слиянию, даже если
    `0.111.0` уже записала `gate.json` с `risk: "risky"`. Новые флаги и прямые команды `qa.mjs` в
    `v0.110.0` отказывают с кодом `1` (`prepare --pr`: `unknown argument --pr`; `live-run --root`:
    `unknown argument --root`; `release-scope --risks`: `unknown argument --risks`;
    `--personal-roles`: `unknown argument --personal-roles`). До отката завершите или не вливайте
    открытые рискованные задачи прямых сессий.
  - **Прогон и вердикты проверки прямой сессии:** открытый прогон QA, начатый в `0.111.0`, хранит в
    `progress.json` поле `key.pr`. В `v0.110.0` `settlePass` отказывает (`the pass key changed
    since the pass started; start a new pass on its current list`), а `startPass` начинает новый
    прогон (`pass: 2`) заново без пройденных пунктов. Уже закрытый вердикт `0.111.0` читается в
    `v0.110.0` без ошибки при включённых воротах (`forceGate` или `risk: "risky"` в
    `workers.json`), но без записи в `workers.json` `v0.110.0` считает задачу `not-connected`
    (`no-risk`).
  - **Старые записи исполнителей и настройки:** `workers.json` и `dispatch/<KEY>-aN/pins.json`
    читаются `v0.110.0` штатно (`recordedRisk` и `testerMode` сохраняют `risky` и `gate`). При
    оставшемся `pendingSpawn` `v0.110.0` снова возвращает `unverified-process` вместо пропуска
    (`verified-absent` в `0.111.0`), если посторонний процесс успел завершиться или стать зомби во
    время проверки (уже существующий зомби в таблице процессов `v0.110.0` пропускает). Для составного
    имени `opus-x-low` в Antigravity `v0.110.0/scripts/settings-show.mjs` снова показывает ошибку
    `модель другой семьи, выбран Antigravity`. После отката командой из копии `v0.111.0` точка входа
    Codex остаётся новой (`1.3.1`). Работе на `v0.110.0` это не мешает, потому что она читает
    активный выпуск из `~/.mono/releases/current.json`. Чтобы вернуть точку входа к `1.3.0`,
    выполните из копии тега `v0.110.0` (или из его папки
    `~/.mono/releases/8a5b1b042afacdedd361e7a1b89ef8870041ab52`):
    `node scripts/codex-entry.mjs install` (для другого профиля добавьте
    `--codex-home "$CODEX_HOME"`). Команда штатно обновит точку входа до `1.3.0`
    (`outcome: "updated"`, код `0`).

## Обновление до 0.110.0

Обновляйтесь с 0.109.0 полной командой из начала файла с `--tag v0.110.0` из копии тега. Добавьте
`--antigravity`, если пользуетесь Antigravity; при переходе с более ранней версии учтите раздел
`0.109.0`. Настройки продукта (`.agents/mono.config.json`, `.agents/mono.choices.json`) без
коротких имён Claude для Antigravity, личный профиль `~/.mono/model-profiles.json`, прежние записи
(включая старые записи `--consent defer` и `merge.json` без `repo`) и начатые задачи править не
нужно.

- **Временное поле `pendingSpawn` в `workers.json`:** появляется прямо перед созданием процесса
  исполнителя при запуске или `resume` и удаляется сразу после записи `pid` (при ошибке самого
  создания процесса не сохраняется). Если запуск оборвался в этом промежутке, отметка остаётся в
  `workers.json`, и `dispatch`, `resume`, `retire` и `stop` отказывают, пока не доказано отсутствие
  живого процесса в `pendingSpawn.tempDir` (или пока Mac не перезагрузился). `stop` отказывает
  потому, что реальный `pid` исполнителя не записан в реестр и команда не может безопасно послать
  сигнал или объявить процесс остановленным. Что делать: проверьте названный в ошибке PID и журнал
  попытки, дождитесь завершения процесса или остановите его вручную (либо перезагрузите Mac), затем
  повторите `dispatch`, `resume` или `retire` (для прерванного первичного запуска `claude-cli` без
  `processGroup` повторите `dispatch`).
- **Поле `repo` в `merge.json`:** для предшественницы из другого репозитория можно добавить
  необязательное `repo` (`владелец/имя`). Без поля или при совпадении с текущим репозиторием слияние
  проверяется локально через `git merge-base --is-ancestor`. Если указан другой репозиторий,
  `dispatch.mjs` до захвата блокировки попытки проверяет через `gh api` (только чтение), что
  `mergeCommit` попал в его основную ветку; поле также сохраняется в `chain.json`.
- **Короткие имена Claude в Antigravity:** `opus`, `sonnet`, `haiku` и `fable` при
  `engine: "antigravity"` теперь отклоняются одинаково во всех запускаемых ролях (исполнители,
  ревью, разведчики, этапы). Пользователь увидит
  `<роль> (<модель>): модель другой семьи, выбран Antigravity`. Проверка
  `project-config.mjs --check` ловит такие имена только у ролей ревью; для остальных ролей их
  показывают `settings-show.mjs` и отказ запуска. Имя `fable` сверяется точно и не мешает именам
  вроде `fable-custom-low`. Замените такое значение на полное имя Claude (`claude-...`),
  `gemini-latest` или уберите `model` (в личном профиле: `model-profiles.mjs unset --role <роль>`).
  Начатые задачи доживают на прежних закреплениях (целиком как единый набор, включая повтор
  сохранённого запуска и круги ревью).
- **Усилие в имени модели Antigravity:** суффикс усилия в конце имени модели (например,
  `gemini-3-pro-low`) без отдельного поля `effort` теперь одинаково действует во всех ролях
  (исполнитель, ревьюер, разведчик, этап) и в `settings-show.mjs`. Отдельное поле `effort` по-прежнему
  важнее суффикса в имени; начатые задачи сохраняют прежние закрепления.
- **Откат:** та же команда с `--tag v0.109.0` из копии тега `v0.110.0`. Проверено на скриптах
  `v0.109.0`:
  - `workers.json` с оставшимся `pendingSpawn` и мёртвой блокировкой: `v0.109.0` не знает о
    `pendingSpawn` и игнорирует его. На записи без `pid` или со старым мёртвым `pid` даже при живом
    процессе в `tempDir` команды `stop.mjs` (`stopped: true`, `alreadyStopped: true`, код `0`),
    `retire.mjs --mode retry` и проверка нового запуска проходят без остановки этого процесса. После
    прерванного запуска остаётся блокировка попытки, и на `v0.109.0` повтор ответит
    `operation locked`. До отката остановите исполнителя и повторите `dispatch` на `0.110.0`.
  - `merge.json` с полем `repo`: `v0.109.0` поле не читает и проверяет коммит локально. Для
    предшественницы из другого репозитория сборка снимка на `v0.109.0` откажет (`<KEY>: predecessor
    merge is not on dispatch main`). При `repo` текущего репозитория с коммитом в его `main` файл
    принимается. Уже собранный в `0.110.0` `chain.json` с `repo` читается функцией контекста цепи в
    `v0.109.0` без ошибки.
  - Настройки и закрепления Antigravity с суффиксом усилия без `effort`: конфиг проходит
    `project-config.mjs --check`. Но `settings-show.mjs` и `gate.mjs` в `v0.109.0` для исполнителей
    и ревью снова берут усилие по умолчанию (`high`/`xhigh`). Поэтому начатые в `0.110.0` попытки с
    такими закреплениями не проходят `verifyModelPins` (`model route fingerprint mismatch`).
    Завершите их до отката или начните заново.
  - Записи согласия идеи: комментарии `--consent defer` без фразы «От владельца ничего не нужно»
    проходят `idea-gate.mjs verify` и `check --mode fresh` в `v0.109.0`, а описания с обёрнутыми
    Linear ссылками `[x](<https://...>)` в `v0.109.0` снова дают `stale`.

## Обновление до 0.109.0

Обновляйтесь с 0.108.0 полной командой из начала файла с `--tag v0.109.0` из копии тега. Добавьте
`--antigravity`, если пользуетесь Antigravity; при переходе с более ранней версии учтите раздел
`0.108.0`. Настройки продукта (`.agents/mono.config.json`, `.agents/mono.choices.json`), личный
профиль `~/.mono/model-profiles.json`, прежние записи, документы исследования и начатые задачи
работают без правок.

- **Безопасный поиск в интернете (`web-scout`):** на всех трёх программах (`claude-code`, `codex`,
  `antigravity`), в Workbench и вне его, он идёт изолированным запуском `claude` CLI. В запуске
  пустая папка, очищенное окружение, `WebSearch`/`WebFetch`, публичные HTTP MCP и проверка белого
  списка по `system.init`. Нужен `claude` CLI со входом в Claude Code. Без него на Mac запуск
  отказывает без отката: этап пишет «не проверено» с причиной и сам не ищет.
- **Необязательные ключи `EXA_API_KEY` и `NIA_API_KEY`:** без них работают встроенные
  `WebSearch`/`WebFetch` и публичные `exa`, `deepwiki`, `grep`, `context7`. `EXA_API_KEY` добавляет
  `x-api-key` и `agent_tools` (`agent_run`) в `exa`, а `NIA_API_KEY` подключает публичный MCP `nia`.
  Ключи идут только во временный файл `0o600` и скрываются в логах. Сбой одного MCP не срывает
  поиск и виден в `unavailableMcp`.
- **Модели разведчиков:** веб-разведчик по умолчанию `opus` / `high`, внутренние (`code`, `linear`)
  прежние (`sonnet` / `medium` в Claude Code, `gpt-latest` / `high` в Codex, `gemini-latest` /
  `high` в Antigravity). `models.roles.scout.web` — внутреннее значение пакета, его нельзя писать в
  настройки продукта (`scout has unsupported fields: web`, перестают запускаться все разведчики);
  меняйте модель через `models.roles.scout` или личный профиль. Явный выбор Claude действует и на
  веб, но точное имя модели (`haiku`, `sonnet`, имя с версией) без `effort` даёт вебу `medium`; для
  `high` задайте `effort` (`claude-latest` без усилия даёт `opus` / `high`). Выбор GPT или Gemini
  для веба не используется: идёт `opus` / `high` в Claude, что видно в `settings-show.mjs`, ответе
  запуска и итоге (`modelFallback`).
- **Capy:** после выпуска нажмите **Sync** у плагина Mono. Без `claude` CLI со входом или при отказе
  карантина Capy может искать официальные доки и публичные страницы обезличенно. В «Как искали»
  ставится «внешний поиск без карантина», а чужие репозитории не читаются («не проверено»).
- **Откат:** та же команда с `--tag v0.108.0` из копии тега `v0.109.0`. Схемы настроек, записей и
  начатых задач не менялись: конфиг и документы с таблицами и объёмом свыше 1000 слов проходят
  `project-config.mjs` и `idea-gate.mjs research` на `0.108.0`. На `0.108.0` проверка черновика
  `idea-gate.mjs research-draft` выдаёт неблокирующие предупреждения (`ok: true`): `table`,
  `body-words` и `paragraph-words` (на больших таблицах). После отката веб-поиск возвращается к
  поведению `0.108.0`.

## Обновление до 0.108.0

Обновляйтесь с 0.107.0 или 0.106.1 полной командой из начала файла с `--tag v0.108.0` из копии тега
(с `--antigravity`, если пользуетесь Antigravity). Настройки без полных имён Claude менять не нужно.
Прежние брифы, записи согласия (включая старые инициативы и проекты карты) и начатые задачи и сессии
(включая `--resume` на модели той же семьи) продолжают работать без правок.

- **Полная версия Claude в `models.roles` (`claude-opus-<версия>`):** замените её в настройках или
  личном профиле на `opus` (`sonnet`/`haiku`/`fable`), `claude-latest` или уберите `model` (в профиле:
  `model-profiles.mjs unset --role <роль>`), иначе вне Workbench часть запусков откажет или пойдёт
  другим путём:
  - **отказывает:** `qa.mjs launch-claude` без `--definition` («для полного имени Claude вне Workbench
    используйте отдельную сессию claude-cli…») и прямой вызов плагинной роли с `--definition`
    («Claude Code принимает для этой роли только короткое имя…»);
  - **другим путём:** `stage-*`, `qa`, `scout` и `idea-helper` без `--definition` уходят в `claude-cli`;
  - **не меняется:** отдельные сессии Workbench (`spawn_agent`), проверки настроек и профиля,
    исполнители `claude-cli`, ревью, `second-voice` и `qa.mjs open`. Помощник `qa.mjs launch-claude`
    в Workbench при полном имени теперь получает его в параметрах, а `Agent` берёт только короткие
    имена, поэтому здесь нужно `opus`;
  - **исключение для Antigravity:** короткие имена Claude здесь не подходят, но заранее отклоняются
    не везде (`opus`/`sonnet`/`haiku` в проверках и этапах, остальные роли и `fable` передадут имя в
    `agy` как есть). Оставляйте полное имя Claude либо `gemini-latest` (или уберите `model`).
- **Ручные пины GPT и Gemini:** работают как раньше в Codex CLI, Antigravity CLI (`<модель>-<усилие>`
  разбирается), ревью и `spawn_agent`; флаг модели опускается только для `gpt-latest` и `gemini-latest`.
- **Что исчезло:** `--latest` у `settings-check.mjs apply`, `--offer model:ROLE` у `settings-check.mjs refuse`,
  напоминания `legacyModels` в «Устаревшее» и требование версии Codex CLI (`0.177.3`).
- **Capy:** после выпуска нажмите **Sync** у плагина Mono; до этого там работает прежняя версия. После
  **Sync** Captain сам обновит `AGENTS.md` и `CREW.md`, сохранив отличия продукта; чатам, настроенным
  до самообновления, один раз нужно сообщение вручную ([инструкция по Capy](docs/capy.md#10-как-обновить-mono)).
- **Откат:** та же команда с `--tag v0.107.0` из копии тега `v0.108.0`. Новые брифы, записи идей (и без
  «От владельца ничего не нужно.»), записи инициативы с одним согласием и К1 и настройки без `model`
  принимаются `v0.107.0` без ошибок. До отката завершите начатые на `0.108.0` задачи и этапы на GPT и
  Gemini с моделью по умолчанию или начните их заново (`0.107.0` передаст `gpt-latest`/`gemini-latest`
  буквально; Claude продолжается). Уберите `model: "gemini-latest"` (оставьте `engine: "antigravity"`
  или имя модели) и учтите, что полный пакет без `project-brief.md` на `0.107.0` не стартует.

## Обновление до 0.107.0

Обновляйтесь с 0.106.1 или 0.106.0 в фоне полной командой из начала файла с `--tag v0.107.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи и старые проекты с прежней записью продолжают работать без изменений, переписывать их не
нужно.

- **Порядок обновления:** версии 0.106.1 и старше не принимают записи проектов в новой форме (отказ
  `bad-record` или `missing-heading`). Сначала обновите Mono везде, где он работает (на всех Mac и
  в Capy кнопкой **Sync** у плагина Mono), и только потом записывайте новые проекты.
- **Свои `ideaGate.headings`:** продукту со своими заголовками в настройках менять ничего не
  обязательно. Проверка конфига принимает прежние четыре ключа, а «Что входит» и «Что не входит»
  подставляются по языку Linear продукта (если имя не совпадает со своим заголовком). При желании
  можно задать свои `inScope` и `outOfScope` или убрать `unknowns`.
- **Откат:** установкой `v0.106.1`, та же команда с `--tag v0.106.1` из копии тега `v0.107.0`.
  Проекты, уже записанные в новой форме, старая версия не примет (и если вы меняли
  `ideaGate.headings` под новую форму, верните прежние четыре ключа до отката).

## Обновление до 0.106.1

Обновляйтесь с 0.106.0 или 0.105.0 в фоне полной командой из начала файла с `--tag v0.106.1` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Если пользуетесь Capy:** нажмите Sync у плагина Mono.
- **Откат:** установкой `v0.106.0`, та же команда с `--tag v0.106.0` из копии тега `v0.106.1`.

## Обновление до 0.106.0

Обновляйтесь с 0.105.0 или 0.104.0 в фоне полной командой из начала файла с `--tag v0.106.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии, прежние брифы и согласия остаются в силе.

- **Если пользуетесь Capy:** нажмите Sync у плагина Mono и обновите правила Captain по образцу
  `templates/capy/AGENTS.md`: там уточнено, что бриф пишется, только если он нужен.
- **Откат:** установкой `v0.105.0`, та же команда с `--tag v0.105.0` из копии тега `v0.106.0`. Старая
  версия читает проекты без брифа и новые согласия.

## Обновление до 0.105.0

Обновляйтесь с 0.104.0 или 0.103.2 в фоне полной командой из начала файла с `--tag v0.105.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии, прежние проверки и их комментарии в Linear остаются в силе.

- **Комментарий проверки в Linear** теперь короткий: итог, непройденные пункты и отпечатки. Полный отчёт
  остаётся в файле на компьютере, где шла проверка.
- **Повторная проверка на том же коммите** поверх готовой и неопубликованной теперь требует `--replace`;
  без него Mono ничего не меняет и выводит команду публикации прежней.
- **Откат:** установкой `v0.104.0`, та же команда с `--tag v0.104.0` из копии тега `v0.105.0`. Старая
  версия не читает короткие комментарии: до отката влейте задачи, проверенные на 0.105.0, иначе их
  проверку придётся опубликовать заново.

## Обновление до 0.104.0

Обновляйтесь с 0.103.2 или 0.103.1 в фоне полной командой из начала файла с `--tag v0.104.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Связь с Captain в Capy (по желанию):** нажмите Sync у плагина Mono в Capy и пройдите шаг «Связь с
  оркестраторами на Mac» в [docs/capy.md](docs/capy.md). Без ключа Capy ничего не меняется.
- **Откат:** установкой `v0.103.2`, та же команда с `--tag v0.103.2` из копии тега `v0.104.0`.
  Сохранённый ключ Capy старой версии не мешает.

## Обновление до 0.103.2

Обновляйтесь с 0.103.1 или 0.103.0 в фоне полной командой из начала файла с `--tag v0.103.2` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Откат:** установкой `v0.103.1`, та же команда с `--tag v0.103.1` из копии тега `v0.103.2`. Если
  команду в Linear уже переименовали, до отката верните в `linearTeam` имя из списка продуктов.

## Обновление до 0.103.1

Обновляйтесь с 0.103.0 или 0.102.0 в фоне полной командой из начала файла с `--tag v0.103.1` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Откат:** установкой `v0.103.0`, та же команда с `--tag v0.103.0` из копии тега `v0.103.1`.

## Обновление до 0.103.0

Обновляйтесь с 0.102.0 или 0.101.0 в фоне полной командой из начала файла с `--tag v0.103.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Поле `qa.tester` в итоге выпуска (MONO-1392).** Если `mono:qa` не запускали, там теперь `none`
  вместо `failed`. Если вы читаете это поле своим скриптом, учтите новое значение.
- **Откат:** установкой `v0.102.0`, та же команда с `--tag v0.102.0` из копии тега `v0.103.0`.

## Обновление до 0.102.0

Обновляйтесь с 0.101.0 или 0.100.0 в фоне полной командой из начала файла с `--tag v0.102.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Команды продукта `install` и `restore` (MONO-1389).** Для целей `command` и `local` им даётся до
  600 секунд. Свои обходы двухминутного предела можно убрать.
- **Поля `installing` и `restoring` в ответе `status` (MONO-1390).** Они должны показывать настоящее
  состояние. Если ваша команда всегда отвечает `false`, поправьте её: иначе после обрыва установка
  может повториться.
- **Откат:** установкой `v0.101.0`, та же команда с `--tag v0.101.0` из копии тега `v0.102.0`.

## Обновление до 0.101.0

Обновляйтесь с 0.100.0 или 0.99.0 в фоне полной командой из начала файла с `--tag v0.101.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Оставшийся `deploy.lock` (MONO-1373).** Замок по-прежнему снимаете вы сами, но отказ теперь
  называет файл, процесс, машину и порядок действий.
- **Удаление Mono (MONO-1375, MONO-1376).** Инструкция теперь переносит папки в сторону, а не стирает
  их: в `~/.mono` лежат журналы, отчёты и память дизайна всех ваших продуктов.
- **Откат:** установкой `v0.100.0`, та же команда с `--tag v0.100.0` из копии тега `v0.101.0`.

## Обновление до 0.100.0

Обновляйтесь с 0.99.0 или 0.98.1 в фоне полной командой из начала файла с `--tag v0.100.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Версия 0.100.0 новее 0.99.0. Настройки
продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **Новая цель выпуска `command` (MONO-1360).** Подходит продукту, который выпускается своей командой и
  не привязан к одному компьютеру. Включается только блоком `deploy` в настройках продукта, порядок в
  [справке](skills/deploy/references/local.md). Прежние цели работают как раньше.
- **Правила Captain в Capy (MONO-1357).** После Sync отправьте в каждый уже настроенный чат сообщение из
  шага 5 [инструкции подключения](docs/capy.md) последний раз: дальше Captain обновляет правила сам.
- **Модель для `mono:qa` вне Workbench (MONO-1347).** Другое полное имя модели Claude, чем в
  `agents/qa.md`, теперь даёт отказ до начала проверки, а не после.
- **Откат:** установкой `v0.99.0`, та же команда с `--tag v0.99.0` из копии тега `v0.100.0`. Перед
  откатом уберите цель `command` из настроек продукта, если добавили её: прежние версии её не знают.

## Обновление до 0.99.0

Обновляйтесь с 0.98.1 или 0.97.0 в фоне полной командой из начала файла с `--tag v0.99.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Облачный Mac для проверки приложений (MONO-1349).** Если своего Mac нет или он недоступен, агент
  в Capy проверяет приложение для iPhone или Mac на облачном Mac. Это необязательно: без ключа
  облачного сервиса всё работает как раньше. Как подключить: [инструкция](docs/capy.md), шаг 8.
- **Правила Captain изменились (MONO-1343, MONO-1349).** После Sync плагина в Capy отправьте Captain
  новый текст правил, как описано в шаге 9 той же инструкции.
- **Откат:** установкой `v0.98.1`, та же команда с `--tag v0.98.1` из копии тега `v0.99.0`.

## Обновление до 0.98.1

Обновляйтесь с 0.97.0 или 0.96.0 в фоне полной командой из начала файла с `--tag v0.98.1` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Версия 0.98.0 не публиковалась, её изменения
входят сюда. Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **«Какие модели сейчас?» (MONO-1338).** Ответ показывает все роли, даже без личного профиля: модель
  следующего запуска, откуда взялся выбор и что исправить, если роль здесь не запустится.
- **Модели GPT в настройках продукта.** Движок называется `codex`, а не `gpt`. Mono подсказывает это
  сам, если встретит `"engine": "gpt"`.
- **Откат:** установкой `v0.97.0`, та же команда с `--tag v0.97.0` из копии тега `v0.98.1`.

## Обновление до 0.97.0

Обновляйтесь с 0.96.0 или 0.95.1 в фоне полной командой из начала файла с `--tag v0.97.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые
задачи продолжаются на своей версии.

- **Место проекта (MONO-1275).** Проект без строки о месте идёт на Mac, как раньше. Если проект уже
  ведёт Captain в Capy, напишите в комментарии проекта «Проект идёт в Capy.»: иначе Mono на Mac может
  взять его задачи.
- **Правила Captain в Capy изменились (MONO-1275, MONO-1276).** Нажмите Sync, дождитесь новой версии и
  заново передайте Captain правила из `templates/capy/`, как описано в
  [инструкции подключения](docs/capy.md).
- **Откат:** установкой `v0.96.0`: та же команда с `--tag v0.96.0` из копии тега `v0.97.0`.

## Обновление до 0.96.0

Обновляйтесь с 0.95.1 или 0.95.0 в фоне полной командой из начала файла с `--tag v0.96.0` из копии
тега (с `--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно.
Начатые задачи продолжаются на своей версии.

- **Обновление после переезда на `~/.mono` (MONO-1314, MONO-1286).** Если 0.95.1 отказывала с
  `watcher config does not match product` или откатывалась с `не сошёлся sha256 места`, руками ничего
  править не нужно: запустите обновление до 0.96.0. `pack-update.mjs status` теперь называет последнюю
  неудачную попытку и причину.
- **Правила Captain в Capy изменились (MONO-956, MONO-1274, MONO-1278, MONO-1290, MONO-1291,
  MONO-1301).** Нажмите Sync, дождитесь новой версии и заново передайте Captain правила из
  `templates/capy/`, как описано в [инструкции подключения](docs/capy.md).
- **Проверка приложений iPhone и Mac из Capy (MONO-1290, MONO-1291)** включается по желанию: нужен
  свой Mac с Capy Dock, шаги в той же инструкции.
- **Откат:** установкой `v0.95.1` — та же команда с `--tag v0.95.1` из копии тега `v0.96.0`.

## Обновление до 0.95.1

Обновляйтесь с 0.95.0 в фоне: `node scripts/pack-update.mjs enqueue --tag v0.95.1` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). Настройки продукта менять не нужно. Начатые задачи
продолжаются на своей версии.

- **Отчёт проверки снова принимает много файлов (MONO-1297).** В 0.95.0 команда с длинным списком
  файлов через запятую падала с `ENAMETOOLONG`.
- **Точнее инструкция по Capy (MONO-1294).** Если плагин Mono в Capy уже стоит, нажмите Sync и
  дождитесь новой версии. Правила Captain в этом выпуске не менялись.
- **Откат:** установкой `v0.95.0`: `node scripts/pack-update.mjs enqueue --tag v0.95.0` из копии тега
  `v0.95.1`.

## Обновление до 0.95.0

Обновляйтесь в фоне: `node scripts/pack-update.mjs enqueue --tag v0.95.0` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). С 0.93.1 можно сразу на 0.95.0, без 0.94.0;
тогда прочитайте и раздел 0.94.0 ниже. До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **Mono работает в Capy (MONO-1271, MONO-1272).** Продукт подключается по
  [инструкции](docs/capy.md). Если плагин Mono в Capy уже стоит, нажмите Sync и попросите Captain
  обновить правила сообщением из инструкции. Работа на Mac не меняется.
- **Папка на другом диске может называться как угодно (MONO-1284).** Раньше обновление
  останавливалось, если в её имени не было `.mono`.
- **Откат:** установкой `v0.94.0`: `node scripts/pack-update.mjs enqueue --tag v0.94.0` из копии
  тега `v0.95.0`. Если папка Mono на другом диске называется не `.mono`, 0.94.0 может с ней не
  работать: когда в папке есть ссылка `orchestrator/mono-agent-workflow` (её оставляет переезд со
  старого имени), 0.94.0 не прочитает реестр исполнителей, а установщик из копии `v0.94.0`
  остановится с ошибкой `worker registry must have a real path without symlinks`, не тронув данные.
  Поэтому до отката завершите исполнителей и сделайте так, чтобы папка на диске называлась `.mono`:
  это имя на диске должно быть свободным, а ссылка `~/.mono` должна быть абсолютной и указывать на
  переименованную папку. Если `v0.94.0` уже ставилась при старом имени папки, копия `v0.95.0`
  остановится с `ENOENT` на старом пути снимка из `landing/install/v0.94.0.json`: запустите откат из
  более новой копии Mono или поправьте поле `snapshot` в этом файле на новый путь в папке состояния.

## Обновление до 0.94.0

Обновляйтесь с 0.93.1 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **Если папка данных ещё не переехала в `~/.mono`, её перенесёт эта установка**, когда не работают
  исполнители и нет полной проверки. Загруженный Mac переезд больше не откладывает (MONO-1280).
- **Папка Mono может лежать на другом диске (MONO-1281).** Если `~/.mono` или
  `~/.mono-agent-workflow` у вас ссылка на другой диск, обновление оставит на месте и ссылку, и данные.
  Подключите диск до установки: без него она остановится и назовёт причину.
- **QA на модели Antigravity (MONO-1226).** Её можно выбрать для роли `qa` в личном профиле или
  настройках продукта. Без выбора QA работает как раньше.
- **Откат:** установкой `v0.93.1`. Папку на другом диске 0.93.1 не обновляет.

## Обновление до 0.93.1

Обновляйтесь с 0.93.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно.

- **Папка данных Mono переедет в `~/.mono`.** Если в этот момент работает исполнитель или идёт
  полная проверка, версия поставится, а папка останется на месте. Когда они закончат, поставьте
  0.93.1 ещё раз. После переезда откройте чаты Codex заново: разрешения на запись выданы на прежний путь.
- **Задача с 0.92.0 или старше, прерванная до переезда, после него продолжается новой попыткой
  (MONO-1268).** Её версия новую папку не понимает и не может запросить ревью. `resume.mjs` назовёт
  готовые команды `retire.mjs` и `dispatch.mjs`; ветка, коммиты и PR сохраняются. Как есть
  доделываются задачи, начатые на 0.93.0 и новее, и те, у которых ревью уже пройдено.
- **Откат:** установкой `v0.93.0`, она работает и с переехавшей папкой. Возврат на 0.92.0 и старше
  описан ниже.

## Обновление до 0.93.0

Обновляйтесь с 0.92.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно. Начатые задачи продолжаются на своей версии,
пока папка данных не переехала (см. ниже).

- **У файла настроек короткое имя `.agents/mono.config.json` (MONO-1253).** Новые продукты получают
  его сразу. Старое имя `mono-workflow.config.json` работает как раньше, переименовывать не нужно.
- **После сжатия чата Mono подсказывает оркестратору перечитать инструкцию (MONO-1260).** В Claude
  уже открытому чату для этого один раз нужен `/reload-plugins` или перезапуск.
- **Папка данных Mono переезжает в `~/.mono` (MONO-1254).** Это сделает само обновление, которое
  вы поставите следующим после 0.93.0, если в этот момент не работают исполнители и нет полной
  проверки; `~/.mono-agent-workflow` останется ссылкой. Открытый чат Codex после переезда лучше
  открыть заново: его разрешения на запись выданы на прежний путь.
- **Откат:** установкой `v0.92.0`. После переезда версии 0.92.0 и старше с папкой не работают,
  сначала завершите исполнителей и верните старые имена:

  ```bash
  cd ~ && rm .mono-agent-workflow && mv .mono .mono-agent-workflow
  for d in orchestrator evidence design; do
    (cd ~/.mono-agent-workflow/$d && rm mono-agent-workflow && mv mono mono-agent-workflow)
  done
  cd ~/.mono-agent-workflow && for f in releases/current.json orchestrator/mono-agent-workflow/workbench/publication.json; do
    [ -f "$f" ] || continue
    perl -pi -e 's#/\.mono/#/.mono-agent-workflow/#g; s#/orchestrator/mono(?=["/])#/orchestrator/mono-agent-workflow#g' "$f"
  done
  ```

## Обновление до 0.92.0

Обновляйтесь с 0.91.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно. Запущенные попытки дорабатывают на своей
версии, а команды оркестратора (`resume.mjs` и другие) вызывайте уже из новой. В Workbench старая
папка сама откажет («не совпадает пакет»), вне Workbench отказа не будет.
Исключение: сессия, открытая до обновления, может получить этот отказ в новой папке, а не в старой.

- **Когда у модели кончился лимит, задачу заканчивает другая (MONO-1246, MONO-1247, MONO-1249).**
  Сторож называет готовые команды, новая попытка идёт с `dispatch.mjs --exhausted <движок>` в той
  же рабочей папке. Незакоммиченные правки, ветка и PR остаются, в итогах есть строка о смене модели.
- **Короткая перегрузка модель не меняет (MONO-1245).** Mono повторяет ту же попытку через 1, 5 и
  15 минут. Конец лимита не тратит попытку и круг ревью.
- **Лимит самого оркестратора переход не покрывает.** Если он кончился в управляющем чате,
  продолжите в чате другой программы.
- **Откат:** установкой `v0.91.0`.

## Обновление до 0.91.0

Обновляйтесь с 0.90.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). До установки завершите видимые сессии
исполнителей. Настройки продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **Проект можно вести из Claude, Codex или Antigravity (MONO-1227, MONO-1228).** Для ведения из
  Codex или Antigravity откройте новый чат в папке продукта и вызовите `mono:orchestrator`.
- **Этапы и помощники на любой программе (MONO-1220, MONO-1223, MONO-1225).** Модель выбирают в
  личном профиле или настройках продукта. Без выбора всё работает как раньше.
- **Код-ревью на модели Antigravity (MONO-1222).** Для роли `code-review` можно выбрать, например,
  Neon. Claude внутри Antigravity остаётся семьёй Claude и независимым взглядом не считается.
- **QA идёт отдельной сессией Workbench (MONO-1216, MONO-1224).** Сессия называется
  «<КЛЮЧ> · QA», тестировщик может работать и на GPT.
- **Флага `--include-codex` больше нет (MONO-1230).** Уберите его из своих скриптов. Codex получает
  Mono только через `mono-entry`. Обновление убирает брошенные папки старых установок плагина.
- **Уборка удаляет больше влитых копий (MONO-1234, MONO-1238).** Уходят и копии с пустыми папками
  тестов или черновиками исполнителя. Оставшиеся отчёты сохраняются в `cleanup-left`. Копии с
  несохранёнными правками, невлитыми коммитами или незнакомыми файлами остаются.
- **Коммиты и PR без подписей агентов (MONO-1241).** Правило действует в новых задачах. Codex
  может получить обратное указание от аккаунта OpenAI: тогда подпись отключают в аккаунте.
- **Откат:** установкой `v0.90.0`.

## Обновление до 0.90.0

Обновляйтесь с 0.89.0 в фоне: `scripts/pack-update.mjs enqueue` обязательно из копии тега (с
`--antigravity`, если пользуетесь Antigravity). Запуск из установленной 0.89.0 поставит версию
старым установщиком и не уберёт старый плагин Codex. Новый чат оркестратора не нужен. Настройки
продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **В Codex остаётся одна версия Mono (MONO-1221).** Обновление ставит вход `mono-entry`, потом
  удаляет старый плагин `mono@mono-marketplace`. Чужие плагины и настройки не меняются. Если
  плагин читает начатая задача, он остаётся до следующего обновления, а причина видна в итоге.
  Если список плагинов в `config.toml` записан как `plugins = {…}`, перепишите его разделами
  `[plugins."имя"]` без Mono. Чат Codex, который открыл навык прямо из старого плагина, начните
  заново.
- **Личный профиль моделей (MONO-819, MONO-822).** Фраза в ведущем чате ставит модели для
  этапов, разведчиков, второго голоса, QA, исполнителей и ревью, включает, выключает и
  возвращает прежний профиль. Нет профиля: всё как раньше. Начатые задачи доживают на своих
  моделях.
- **Видимые исполнители в Linear Workbench (MONO-1215).** Оркестратор в Claude Workbench
  запускает их вложенными сессиями. В Claude Code и Codex запуск прежний.
- **QA прикладывает MP4 (MONO-1204).** Для видео нужны `agg` и `ffmpeg`, для терминала ещё
  `asciinema` и `tmux`. Если чего-то нет, QA скажет до начала прохода.
- **Лейблы проектов (MONO-1217, MONO-1218).** Если раздела `projectLabels` нет, оркестратор один раз
  предложит схему, а после согласия заведёт лейблы и разметит проекты. Готовую группу лейблов
  команды он возьмёт как есть. Отказаться заранее: `scripts/settings.mjs choose --repo <продукт>
  --set projectLabels=false`. Лейблы команды доступны на тарифах Linear Business и Enterprise.
- **Откат:** установкой `v0.89.0`. Старый плагин Codex откат не возвращает, вход `mono-entry`
  открывает версию, на которую вы вернулись.

## Обновление до 0.89.0

Обновляйтесь с 0.88.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). Новый чат оркестратора не нужен. Настройки
продукта менять не нужно. Начатые задачи продолжаются на своей версии.

- **Правка после последней перепроверки доходит до слияния (MONO-1209).** Если после принятой
  перепроверки понадобился новый коммит (конфликт с main, замечание владельца, уточнение
  задачи), оркестратор проверяет его и подтверждает командой `collector.mjs start
  --confirmed-fix`. Порядок в [справочнике](HANDBOOK.md#confirmed-fixes-after-recheck). Работает
  и для задач, начатых на прежней версии. Лимит кругов ревью прежний.
- **Для ролей ревью движок следует за моделью (MONO-1207).** Настройка `code-review` или
  `code-review-checker` только с моделью больше не зависит от умолчаний пакета. Явно указанный
  `engine` действует как раньше.
- **QA выпуска начинается с рисков и настоящего сценария (MONO-1201).** В ожиданиях выпуска нужны
  3-5 рисков и пункт с `source: scenario`. Ориентира по времени больше нет.
- **После правки QA не начинает всё с нуля (MONO-1203).** Он проверяет правку, соседнее,
  непройденное раньше и главный сценарий. Широкая или рискованная правка проверяется целиком,
  старые результаты по-прежнему не переносятся.
- **Откат:** установкой `v0.88.0`.

## Обновление до 0.88.0

Обновляйтесь с 0.87.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity). Новый чат оркестратора не нужен. Настройки
продукта менять не нужно.

- **До слияния QA ждут только задачи с риском `risky` (MONO-1135).** Обычные задачи, задачи без
  записанного риска и выпуск пака вливаются сразу, их проверяют в составе выпуска.
  `"qa": {"beforeMerge": false}` работает как раньше.
- **QA в новом продукте включает владелец (MONO-1135).** Mono один раз спрашивает и записывает
  ответ в `qa.enabled`. Продукт с готовым рецептом считается согласованным. Команды
  `qa-setup.mjs installed` больше нет.
- **Проверка больше не обрывается через 60 или 120 минут (MONO-1135).** Проверенные пункты
  переживают обрыв на той же сборке. Файл прохода теперь есть и у ожиданий без `kind`: перед
  публикацией отчёта такой проход закрывают через `qa.mjs progress settle`, номер прохода
  указывают в сертификате.
- **Новая сборка проверяется целиком (MONO-1135).** `recheck` и `fullPass` в ожиданиях больше
  не действуют, сертификат с `carriedFrom` не принимается. Незаконченную узкую перепроверку
  начните заново.
- **Mono сам подбирает забытое (MONO-1180, MONO-1181).** Уборка идёт в фоне после первого же
  запуска или закрытия задачи, прежняя уборка раз в сутки удалена. Чтобы заранее увидеть, что
  может уйти, до первой задачи выполните
  `node scripts/cleanup-sweep.mjs --root <папка состояния продукта> --dry-run`. Перед удалением
  Mono проверяет ещё раз, и занятая папка останется. Переменная `MONO_HOUSEKEEP_AWAKE_MS`
  больше ничего не меняет, её можно убрать.
- **Ревью через Codex работает в обычной папке Codex (MONO-1182).** Между раундами разговор
  ревью виден в общей истории, после ревью Mono удаляет его сам. Начатое прежней версией ревью
  продолжит новый разговор.
- **Исполнитель всегда стартует сразу (MONO-1163).** Запуска с паузой на подтверждение больше
  нет: `dispatch.mjs` не принимает `--gates` и `--handshake`, команд `accept.mjs`,
  `consume-gate-ack.mjs` и `delivery-state.mjs wait-ack` нет. `ackWaitSec` в старом конфиге ни на
  что не влияет. Если есть живая попытка, запущенная с паузой, сначала завершите её.
- **Выпуск может сам обновить другие ваши машины (MONO-1123).** Перечислите их в
  `~/.mono-agent-workflow/machines.json`, формат в [references/install.md](references/install.md).
  Без файла ничего не меняется.
- **Откат:** установкой `v0.87.0`.

## Обновление до 0.87.0

Ломающих изменений нет. Обновляйтесь с 0.86.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity). Новый чат оркестратора не
нужен: открытый на 0.86.0 сам прочитает новые правила.

- **Mono убирает рабочую копию закрытой задачи (MONO-1177).** Когда влитая задача закрыта,
  Mono в фоне удаляет её папку `.worktrees/<ISSUE>`. Копия остаётся, если в ней есть
  несохранённые правки, невлитая работа или запущенный процесс. Если рядом лежит свой файл
  вроде `.env`, уходят только кэши и библиотеки. Что удалено и почему оставлено, записано в
  `cleanup.jsonl` в папке состояния продукта.
- **У каждой попытки своя временная папка (MONO-1178).** Она удаляется вместе со снятой
  попыткой, поэтому доказательства и отчёты в `$TMPDIR` не храните.
- **Прерванная установка не мешает следующей (MONO-1121).** Её замок освобождается сам, а
  версия показывается активной, только если действительно установлена.
- **Правка настроек не требует переустановки (MONO-1170).** Если роли назначена неподходящая
  модель, установка проходит с предупреждением, отказ будет только при запуске этой роли в
  Workbench. Флаги, которых фоновая установка не понимает, теперь дают ошибку сразу.
- **Удалён неиспользуемый код.** Нет еженедельного разбора сессий (накопленные отчёты
  остаются), второй проверки замечаний к PR и правил доводки. Поле `polishGate` в старом
  конфиге не мешает и не читается.
- **Откат:** установкой `v0.86.0`.

## Обновление до 0.86.0

Ломающих изменений нет. Обновляйтесь с 0.85.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity). Чат оркестратора, открытый
на 0.85.0, может перечитать прежние правила: после этого обновления откройте свежий.

- **Компьютер больше не зависает от проверки Mono (MONO-1175).** `validate-workflow.mjs` мог
  без конца запускать сам себя. Если вы разрабатываете Mono, перенесите старые ветки на
  свежий `main` до первой полной проверки.
- **Слияние доводит дело само (MONO-1165).** Временные сбои и пересчёт состояния на GitHub Mono
  пережидает, на настоящем препятствии останавливается с причиной и ссылкой. Сайты на
  Vercel вливаются без открытого браузера, откат возвращает сборку до слияния. Опасные
  миграции ночью по-прежнему ждут утра.
- **Один список вопросов владельцу (MONO-1167).** «Да, но позже» откладывает только старт
  задач. Когда владельца нет на связи, продуктовый выбор внутри идеи делает ведущий
  оркестратор и потом показывает его.
- **Чат оркестратора читает правила прямо из новой версии (MONO-1149).** Со следующих
  обновлений новый чат не нужен.
- **Размер задачи (MONO-1169).** Цель до 600 строк с тестами, предупреждение начинается с
  600 и ничего не запрещает.
- **Папки ревью Codex уходят вместе со снятой попыткой (MONO-1176).**
- **Удалён неиспользуемый код.** Нет режима `--probe` у установщика, старых таблиц доступа к
  Linear и событий `login-expiring` и `login-expired`: их никто не посылал.
- **Откат:** установкой `v0.85.0`.

## Обновление до 0.85.0

Ломающих изменений нет. Обновляйтесь с 0.84.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity). После этого обновления
откройте свежий чат оркестратора последний раз: дальше он перечитывает правила сам.

- **Проекты в Linear всегда актуальны (MONO-1151).** На шести вехах (старт, выпуск, сдвиг
  срока, блокер, пауза или отмена, завершение) статус, срок, здоровье и апдейт обновляются
  сразу. В выпуске один апдейт на проект. Отложенный проект уходит в `Backlog`.
- **Чат оркестратора переживает обновление (MONO-1149).** В начале хода он сверяет версию и
  сам перечитывает правила. Пишет только владельцу. За продукт отвечает после выкатки и
  перед закрытием проекта, постоянного мониторинга нет.
- **Откат сломанной выкатки без браузера (MONO-1150).** Если домен сайта на Vercel дважды
  подряд не прошёл быструю проверку, а браузера нет, сайт возвращается на прошлую сборку.
- **Общие роли вместо копий на продукт (MONO-1121).** Роли этапов живут в плагине. Старые
  неизменённые файлы `mono-*-wb-*.md` переезжают из `~/.claude*/agents` в
  `~/.mono-agent-workflow/archive/agent-files/`, ваши и изменённые остаются на месте.
- **Меньше ожидания (MONO-1125, MONO-1126, MONO-1127).** Один отчёт попытки вместо четырёх,
  меньше чтений Linear, быстрее проверка настроек и запуск исполнителей. Начатые задачи и
  старые отчёты читаются как раньше.
- **Отчёт о скорости (MONO-1141)** показывает только время агентов: подготовку проекта и
  каждую задачу отдельно.
- **Откат:** установкой `v0.84.0`, она сама вернёт свои файлы ролей.

## Обновление до 0.84.0

Ломающих изменений нет. Обновляйтесь с 0.83.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты.

- **Проект всегда в своей сессии (MONO-1145).** Идею обсуждаете с оркестратором, он коротко
  её описывает и одним вопросом спрашивает, утверждаете ли вы её и кто ведёт: он или вы.
  Дальше проект целиком идёт в отдельной сессии. Ведущего можно сменить по ходу.
- **Простое решение по умолчанию (MONO-1143).** Этапы и реализация выбирают самый простой
  рабочий вариант. Сомнение само по себе больше не поднимает риск и размер проекта. Строгие
  проверки остались для прав, денег, данных пользователей и необратимых действий.
- **Ревью блокирует только доказанный сбой (MONO-1144).** Замечание без показанного сбоя
  не останавливает задачу.
- **Ролей этапов 9 вместо 36 на продукт (MONO-1139).** Свежие сессии стартуют легче. При
  установке остаются три последних набора ролей, старые копии уезжают в архив пакета.
- **Готовность PR одним вызовом (MONO-1125).** `ship-pr.mjs ready` сразу проверяет и PR, и
  готовность к слиянию; начатые задачи и старые записи читаются как раньше.
- **Запуск этапов быстрее, старого кода меньше (MONO-1121).** Удалены неиспользуемые модули
  перехода чатов.
- **Откат:** установкой `v0.83.0`.

## Обновление до 0.83.0

Ломающих изменений нет. Обновляйтесь с 0.82.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты.

- **Техоценка только по делу (MONO-1124).** Tech Evaluation по умолчанию пропускается с
  одной строкой причины. Этап нужен при открытом техническом выборе, необратимом изменении
  (списание денег, возможная потеря данных пользователей, смена способа входа, миграция)
  или по вашей просьбе. Размер проекта сам по себе его не включает. Уже записанные маршруты
  действуют как были.
- **Правка PRD обходится дешевле (MONO-1124).** Если экраны или техническое решение не
  меняются, этап сразу обновляет запись без нового круга и показа.
- **Длинное исследование не отклоняется (MONO-1124).** Длина и формулировки дают
  предупреждение; ошибкой остаётся только сломанный машинный блок.
- **Короткие справки на русском (MONO-1133).** Справки доставки, ревью, выпуска и QA
  сокращены примерно вдвое. Справки и шаблоны одного скилла лежат внутри него. Если ваш
  продукт ссылается на них напрямую, поправьте путь:
  `references/qa-skills.md`, `templates/qa-output.md`, `templates/qa-agent.md` теперь в
  `skills/qa/`; `references/review-rubric.md`, `templates/review-output.md`,
  `templates/check-output.md` в `skills/review/`; `references/ship-feedback-loop.md`,
  `templates/ship-output.md`, `templates/ship-status-ux.md` в `skills/ship/`.
  Начатые задачи дорабатывают на своей версии.
- **Откат:** установкой `v0.82.0`.

## Обновление до 0.82.0

Обновляйтесь с 0.81.0 в фоне: `scripts/pack-update.mjs enqueue` из копии тега (с
`--antigravity`, если пользуетесь Antigravity), без окон Terminal и без закрытия ChatGPT.
После обновления откройте свежие чаты: в них появятся новые имена скиллов.

- **Одно согласие на идею (MONO-1124).** «Да» на показанную идею ведёт проект до старта
  задач без повторных вопросов. «Да, но позже» разрешает подготовку, а старт ждёт вашего
  слова. Пауза, отзыв и отмена проекта останавливают старт. Проекты, начатые на прежних
  версиях, продолжаются по своим записям, заново утверждать их не нужно.
- **Скиллов 15 вместо 18, имена существительными (MONO-1133).** Все на русском. Старые
  имена в командах замените на новые:

  | Было | Стало |
  | --- | --- |
  | `mono:orchestrate` | `mono:orchestrator` |
  | `mono:deliver` | `mono:delivery` |
  | `mono:implement` | `mono:implementation` |
  | `mono:preflight` | `mono:delivery` |
  | `mono:check` | `mono:review` |
  | `mono:code-review` | `mono:review` |

  Остальные имена прежние, `mono:ship` и `mono:deploy` тоже. Уже запущенные задачи со
  старыми именами дорабатывают сами. Круг ревью кода перед слиянием остаётся.
- **Проверки на боевых данных только на чтение (MONO-1133).** Агенты не создают, не меняют,
  не удаляют и не отправляют ничего в боевых данных и аккаунтах ради теста.
- **CI быстрее (MONO-1120).** Убраны повторные прогоны и ложные падения, набор тестов шире.
- **Откат:** установкой `v0.81.0`. Версия 0.81.0 не читает согласие с `consent=start` или
  `consent=defer`: идеи, утверждённые на 0.82.0, после отката нужно утвердить заново. Без
  хранилища выпусков (`current.json`, например при работе напрямую через изменяемый каталог
  `~/.gemini/config/plugins/mono` в Antigravity) завершите начатые задачи до отката.

## Обновление до 0.81.0

Ломающих изменений нет. Обновляйтесь с 0.80.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты.

- **Слияние после QA снова проходит (MONO-1132).** В 0.80.0 у продуктов с рецептом QA и
  проверкой до слияния (`qa.beforeMerge`, включена по умолчанию) слияние и выкладка
  останавливались с «one green ship certificate required» даже после пройденного QA.
  Теперь QA, слияние и выкладка принимают готовый PR без ручного сертификата; записи,
  начатые на 0.80.0, подходят как есть.
- **Linear без API-ключа (MONO-1118).** В 0.80.0 синхронизация без `LINEAR_API_KEY` не
  работала. Теперь ключ не нужен: события копятся в `<root>/reports/linear-outbox/`, а
  оркестратор вносит их через подключённый Linear MCP. Посмотреть очередь:
  `node scripts/linear-sync.mjs pending --root <root>`.
- **Меньше стартового контекста (MONO-1122).** Свой механизм сжатия Mono удалён.
  Установщик снимает прежние записи Mono (`mono-workbench-u3` и `PreCompact`) из профилей
  `~/.claude*` с резервной копией; чужие записи не трогает. Запись `PreCompact` в настройках
  самого продукта безвредна, её можно удалить вручную.
- **Установка не обрывается (MONO-1131).** Медленный шаг установки даёт предупреждение, а
  не остановку. Откат запускается, только если установщик завершился или 30 минут
  бодрствования не продвигается.
- **Инструкции скиллов исправлены (MONO-1132).** Поправлены параметры Linear и ссылки,
  убраны снятые обязательные проверки. Круг ревью кода перед слиянием остаётся.
- **Откат:** установкой `v0.80.0`.

## Обновление до 0.80.0

Ломающих изменений нет. Обновляйтесь с 0.79.1 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты.

- **Автосинхронизация Linear (MONO-1118).** В 0.80.0 синхронизация требовала
  `LINEAR_API_KEY` в окружении и без ключа не работала (пропускалась). Исправлено в
  следующей версии: события пишутся по файлу в `<root>/reports/linear-outbox/`, а
  оркестратор вносит их через подключённый Linear MCP без API-ключа.
- **Оркестратор на русском (MONO-857).** Скилл оркестратора и его справки собраны в
  `skills/orchestrate/` и переписаны короче.
- **Меньше фоновой нагрузки (MONO-1119).** Сторож и сборщик не запускают лишних процессов
  и не пишут на диск впустую. Первые две минуты после пуша CI опрашивается раз в 3 с,
  дальше раз в 30 с.
- **Поздние замечания ботов (MONO-854)** к PR, влитым за последние 14 дней, сторож
  приносит сам.
- **Старые файлы ролей Workbench (MONO-1116)** старше 3 дней уходят в архив при публикации.
- **Откат:** установкой `v0.79.1`.

## Обновление до 0.79.1

Ломающих изменений нет. Обновляйтесь с 0.79.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты.

- **Ревью на Codex снова проходит (MONO-1113).** Предупреждения Codex (например, включённые
  экспериментальные функции или сбой обновления маркетплейса) больше не считаются сбоем хода.
  Задачи, начатые на 0.79.0, остаются на своей версии: их круг ревью на Codex не пройдёт,
  перезапустите такую задачу новой попыткой на 0.79.1.
- **Откат:** установкой `v0.79.0`.

## Обновление до 0.79.0

Ломающих изменений нет. Обновляйтесь с 0.78.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты; уже запущенные задачи доработают
на своей версии.

- **Сторожа снова перезапускаются сами (MONO-1107).** Установщик на macOS находит работавших
  до установки сторожей и перезапускает их с теми же аргументами; ручной перезапуск после
  обновления больше не нужен.
- **Работники с полными правами хоста (MONO-1109).** Antigravity и Claude в фоне запускаются
  без запросов разрешений, поэтому ручные правки настроек прав на машине больше не нужны.
- **Вливание только после ревью (MONO-1110).** Автоматическое вливание, в том числе из
  сборщика, требует пройденного ревью Mono на точный head; без него сначала идёт круг ревью.
- **Тесты не нагружают Spotlight (MONO-1105).** Временные папки тестов на macOS называются
  `*.noindex`.
- **Откат:** установкой `v0.78.0`.

## Обновление до 0.78.0

Ломающих изменений нет. Обновляйтесь с 0.77.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. После обновления откройте свежие чаты; уже запущенные задачи доработают
на своей версии.

- **Ревью быстрее (MONO-1101).** Один проход вместо цепочки проверок, крупнее группы и больше
  параллельных групп; во втором раунде ревьюер продолжает свою сессию и видит только
  изменения. Зелёный одобренный PR вливается сам по квитанции ревью Mono.
- **CI и ревью идут одновременно для всех репозиториев (MONO-1102).** Нет общей заморозки
  продукта на время проверок на хосте; проверка на хосте идёт параллельно с ревью в тёплой
  песочнице с повторно используемыми копиями репозитория.
- **Откат:** установкой `v0.77.0`.

## Обновление до 0.77.0

Ломающих изменений нет. Обновляйтесь с 0.76.0 в фоне: `scripts/pack-update.mjs enqueue`
из копии тега (с `--antigravity`, если пользуетесь Antigravity), без окон Terminal и без
закрытия ChatGPT. Теперь и Codex обновляется сразу, через стабильный вход, без команд
`codex` и без ожидания, пока закроется ChatGPT. После обновления откройте свежие чаты;
уже запущенные задачи доработают на своей версии.

- **Codex обновляется сразу, установка без лишних запретов (MONO-1090).** Нет общих
  блокировок продукта, остановки установщика и отказов по старым журналам; перезапускаются
  только те сторожа, что работали до установки, с теми же аргументами; `halt: true` в
  оркестраторе сохраняется.
- **Роли запускаются с обычными правами хоста (MONO-1081).** Без песочниц, списков
  инструментов и проверок входа перед запуском.
- **Быстрое вливание (MONO-1103).** Без общей очереди вливаний; обычные задачи пакета
  закрываются сразу при вливании; QA до вливания идёт параллельно с ревью.
- **Сторож умнее (MONO-847, MONO-848, MONO-849).** Отличает падение от законченного хода,
  снимает зависших, не считает сон Mac и шлёт одно событие после пробуждения; у оркестратора
  щедрые сроки ожидания.
- **Недельный отчёт о скорости (MONO-1100)** и остановка прерванных прогонов тестов (MONO-1104).
- **Только новые названия команд Linear (MONO-1065).** Старые snake_case-инструменты больше
  не поддерживаются.
- **Откат:** установкой `v0.76.0`.

Переходы на 0.76.0 и более старые версии лежат в истории git: `git show v0.85.0:UPGRADING.md`.
