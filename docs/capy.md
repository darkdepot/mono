---
title: Подключить продукт к Capy
section: Начало
order: 20
summary: Пошаговая настройка продукта в Capy: репозиторий, плагин Mono, Linear, подписки на модели, создание Captain и подключение своего Mac.
tagline: Подключение любого продукта к Capy за одну настройку
sources:
  - references/capy.md
  - templates/capy/AGENTS.md
  - templates/capy/CREW.md
---

Эта инструкция подключает любой продукт к Capy так, чтобы работу по Mono вёл Captain. Шаги с пометкой **Только владелец** делает сам владелец продукта или администратор организации Capy.

## 1. Репозиторий и настройки продукта

1. **Настройки Mono в репозитории.** Если в репозитории продукта ещё нет `.agents/mono.config.json`, создай его на любом компьютере с Node.js. Команду запускай из папки копии репозитория Mono (`git clone https://github.com/darkdepot/mono && cd mono`), а в `--repo` передай путь к репозиторию продукта: `node scripts/project-config.mjs --repo <путь к репозиторию продукта> --project-name "<Продукт>" --write`. Затем укажи команду Linear продукта в `linearTeam` (по умолчанию там название продукта) и закоммить файл ([инструкция установки](../references/install.md)). В репозитории появится один файл настроек; проверить его можно той же командой с `--check` вместо `--project-name` и `--write`.
2. **Подключение GitHub (Только владелец или администратор организации Capy).** Открой **Settings → Integrations → GitHub** ([документация GitHub](https://docs.capy.ai/integrations/github)). Установи Capy GitHub App на нужный аккаунт и выбери репозиторий продукта (если аккаунт уже подключён, нажми **Manage access on GitHub** и добавь репозиторий). Подключи личный аккаунт в разделе **Your account**. Должно появиться: аккаунт в списке **Connections**, репозиторий доступен в выборе проекта, а **Your account** подключён без пометки **Reconnect needed**.
3. **Проект Capy.** Открой **Settings → Projects & setup** ([документация проектов](https://docs.capy.ai/projects)). Создай проект для продукта, добавь его репозиторий и проверь основную ветку. При необходимости на странице проекта настрой команды установки и тестов или добавь `.capy/setup.json` ([документация окружения](https://docs.capy.ai/environment)). Должно появиться: проект в списке с привязанным репозиторием, новые треды клонируют его автоматически.
4. **Автор коммитов и PR.** Открой **Settings → Git & pull requests**, вкладка **You** ([документация GitHub](https://docs.capy.ai/integrations/github), [документация PR](https://docs.capy.ai/pull-requests)). В разделе **Git** выбери **Commit author: You** (коммиты без соавтора Capy). В разделе **Pull requests** оставь **Open pull requests as: Ready for review** (чтобы отдельный ревьюер видел PR) и поставь **Open in Capy button: Hidden**. В **Settings → Review** выбери режим **Off** для репозитория продукта, чтобы встроенное ревью Capy не шло параллельно с Mono ([документация Review](https://docs.capy.ai/review)). Должно появиться: сохранены выбранные значения, встроенное ревью для репозитория выключено.
5. **Секреты продукта (Только владелец).** Если тестам или выкладке продукта нужны ключи, на странице проекта открой **Environment variables** ([документация секретов](https://docs.capy.ai/secrets)). На вкладке **Personal** (личные ключи) или в общей таблице проекта добавь нужные переменные и значения. Должно появиться: имена переменных и признак заполнения в списке; сами значения скрыты и передаются машине только при запуске.

## 2. Плагин Mono

Открой **Settings → MCP & plugins**, выбери **Add your own → GitHub repository** и вставь адрес `https://github.com/darkdepot/mono` ([документация плагинов](https://docs.capy.ai/plugins)). Можно также открыть прямую ссылку `https://capy.ai/settings/mcp?github=https://github.com/darkdepot/mono`. Выбери **Access** (**Only me** или **Everyone**) и **Project** (**All projects** или проект твоего продукта).

Должно появиться: плагин Mono в таблице **Settings → MCP & plugins**, без ошибок в **Warnings** на странице плагина. Хуков Capy у Mono нет: Capy запускает только свои хуки, объявленные в `extensions["ai.capy"].hooks`, а единственный хук Mono (подсказка после сжатия чата в `.claude-plugin/plugin.json`) рассчитан на Claude Code и в Capy не запускается. Поэтому одобрять хуки Mono в **Settings → Devices** не нужно.

## 3. Linear и маршрут команды (Только владелец)

Права Capy в рабочем Linear и привязку команды к проекту настраивает владелец продукта или администратор организации Capy. С Linear у Captain два разных подключения:

- **Интеграция Linear** (**Settings → Integrations → Linear**) нужна, чтобы задачу можно было поручить Capy прямо в Linear (назначить на Capy или упомянуть его в комментарии) и чтобы такой тред попадал в проект продукта. В Linear она отвечает от бота Capy ([документация Linear](https://docs.capy.ai/integrations/linear)).
- **MCP-сервер Linear** (**Settings → MCP & plugins**) даёт Captain и его тредам инструменты Linear: через него Mono читает и ведёт задачи, документы и комментарии. Сервер действует от аккаунта, которым его подключили: сервер **Only you** от твоего личного аккаунта, сервер организации в режиме **Shared** от того, кто нажал **Connect**, в режиме **Each member** от создателя треда ([документация MCP](https://docs.capy.ai/integrations/mcp)).

Для работы по Mono нужен MCP-сервер; интеграция нужна для поручений из самого Linear и маршрута команды. Если у Captain несколько MCP-серверов Linear (например, один действует от бота Capy, другой от личного аккаунта), записи в Linear идут от имени того сервера, которым он пишет: попроси Captain назвать текущего пользователя Linear каждого сервера и сказать, каким писать.

1. Открой **Settings → Integrations → Linear**. Подключи рабочее пространство Linear и подтверди запрашиваемые права доступа.
2. Там же привяжи команду Linear этого продукта к проекту Capy, созданному на шаге 1.
3. Открой **Settings → MCP & plugins**, найди MCP-сервер Linear (или добавь его) и нажми **Connect**, войдя тем аккаунтом Linear, от которого должны идти записи.

Должно появиться: рабочее пространство Linear подключено без запроса переподключения, команда Linear привязана к проекту продукта, а статус MCP-сервера Linear показывает **Connected**.

## 4. Модели исполнителя и ревьюера

Открой **Settings → Models** и нажми кнопку добавления рядом с **Your connections**, чтобы открыть **Add a connection** ([документация моделей и подписок](https://docs.capy.ai/models-and-pricing), [частые вопросы](https://docs.capy.ai/faq)). В группе **Subscriptions** подключи две подписки:

- **Claude** (через setup token) для Captain и тредов исполнителей;
- **Codex** (по коду устройства) для отдельного треда ревьюера.

Должно появиться: обе подписки в списке **Your connections**, а в выборе моделей текущие модели семейств Claude и GPT идут по подписке, а не на Capy credits. Машинное время облачных машин при этом списывается из минут плана Capy или баланса организации.

## 5. Создание Captain и настройка правил

1. Создай нового Captain через **New Captain** ([документация Captain](https://docs.capy.ai/captains)). Укажи имя, выбери проект продукта, машину (облако или подключённое устройство), модель семейства Claude и доступ (**Sharing**).
2. Открой чат созданного Captain и отправь ему сообщение ниже, подставив свой продукт и команду Linear. Руками в редактор Capy правила не вставляй: редактор портит разметку, а сам Captain перенесёт [шаблон правил Captain](../templates/capy/AGENTS.md) и [шаблон правил команды](../templates/capy/CREW.md) из плагина без искажений.

```sh
Настрой себя для работы по Mono: прочитай в плагине Mono целиком шаблоны templates/capy/AGENTS.md и templates/capy/CREW.md (если плагин ещё загружается, подожди) и только потом запиши их слово в слово в свои AGENTS.md и CREW.md. В верхней строке обоих подставь продукт «<название продукта>» и команду Linear «<команда Linear>».
```

Должно появиться: в **Captain settings → Instructions** обе страницы (`AGENTS.md` и `CREW.md`) совпадают с шаблонами, в верхней строке указаны твой продукт и команда Linear, а в **Environment** выбран проект продукта.

## 6. Первое поручение

Открой чат Captain и напиши первую задачу или идею обычными словами ([документация Captain](https://docs.capy.ai/captains)).

Должно появиться: Captain отвечает в чате, задаёт 1–2 вопроса при необходимости, показывает короткое описание и спрашивает согласие и кто ведёт. После твоего «да» над полем ввода появляется строка запущенных тредов команды. Ход работы, запросы и открытые PR видны через кнопку **+** (**New tab**): **Needs you**, **In progress**, **Pull requests** и **Files** (где лежит `NOTES.md`).

## 7. Подключить свой Mac (необязательно)

Этот шаг нужен, если продукт собирает и проверяет приложение для iPhone (рецепт `qa` с режимом `mobile`). Облачные машины Capy работают на Linux, поэтому такие проверки Captain отправляет отдельным тредом на твой Mac через Capy Dock ([документация Dock](https://docs.capy.ai/dock), [безопасность устройств](https://docs.capy.ai/admin/security)). Машинное время на своём Mac не расходует минуты плана Capy.

### Что должно стоять на Mac

- Учётная запись пользователя, от имени которой пойдут проверки: один пользователь на Mac запускает одно устройство Capy. Если на этом Mac открыто настольное приложение Capy под тем же пользователем, закрой его перед запуском Dock.
- Установленный Mono с файлом `~/.mono/releases/current.json` в версии, где в `references/capy.md` есть раздел «Проверка iPhone на своём Mac» (первый выпуск после 0.95.0; [инструкция установки](../references/install.md)): плагин Capy на своём Mac не загружается, поэтому тред читает правила Mono с диска.
- Xcode и симулятор iOS нужной версии, `git`, `gh` с выполненным входом, Node.js, `ffmpeg` (для просмотра кадров видео) и инструменты из рецепта продукта. Файлы из `.gitignore` вместе с тредом не переезжают: ключи и программы должны уже стоять на Mac.
- Треды на подключённом Mac работают от имени этого пользователя и видят его файлы, git и связку ключей; связанная папка не изолирует систему. Для симулятора iPhone экран Mac может оставаться заблокированным, а **Computer use** на странице устройства включать не нужно.

### Установка и привязка

Выполняй команды от обычного пользователя Mac, не от `root`:

```sh
curl -fsSL https://downloads.capy.ai/stable/dock/install.sh | sh
```

Если `~/.capy/bin` ещё нет в `PATH`, добавь в `~/.zshrc` строку `export PATH="$HOME/.capy/bin:$PATH"` и открой новый терминал. При необходимости привяжи локальные копии репозиториев командой `capy dock dirs add <путь>` (пока Dock остановлен) или флагом `--dir <путь>` при запуске.

Запусти первый вход в интерактивном терминале (он нужен, чтобы код привязки не попал в журнал):

```sh
capy dock
```

В терминале появятся ссылка, QR-код и код привязки.

### Подтверждение владельцем (Только владелец)

1. Открой ссылку из терминала, отсканируй QR-код или открой **Pair a device** в **Settings → Devices** и введи код. Никогда не подтверждай чужой код.
2. Сверь имя машины и систему, выбери организацию и задай имя устройства.
3. Отметь **This code is on a machine I am setting up right now** и нажми **Approve**.
4. Вернись в терминал и подтверди, что организация и имя устройства твои.

### Доступ для Captain

Устройство создаётся в режиме **Personal** в **Settings → Devices**: на нём работают твои треды и твой Captain. Настройки доступа к устройству оставь по умолчанию: Captain открывает тред проверки на подключённом Mac без дополнительных разрешений. **Computer use** оставляй выключенным. Если нужно дать доступ команде организации, переключи устройство в **Shared** на его странице в **Settings → Devices**, помня, что команды на Mac всё равно выполняются от имени локального пользователя. В **Captain settings → Environment** можно проверить доступ к устройствам и машину по умолчанию (самого Captain обычно оставляют в облаке, а на Mac отправляют только треды проверки iPhone).

### Автозапуск

После первой привязки `capy dock` не нужен интерактивный терминал. Чтобы Mac оставался на связи после перезагрузки, держи Dock в `tmux` или через LaunchAgent (`launchd`) в графическом сеансе пользователя (не из SSH, чтобы работали симулятор и связка ключей). На macOS Dock сам обновляется в фоне раз в час (флаг `--no-auto-update` отключает автообновление), а привязка переживает перезапуск.

Пример настройки LaunchAgent `~/Library/LaunchAgents/local.user.capy-dock.plist` и запуска в графическом сеансе:

```sh
mkdir -p ~/Library/LaunchAgents ~/Library/Logs
cat <<EOF > ~/Library/LaunchAgents/local.user.capy-dock.plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.user.capy-dock</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$HOME/.local/bin:$HOME/.capy/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>$HOME/.capy/bin/capy</string>
    <string>dock</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$HOME/Library/Logs/capy-dock.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/Library/Logs/capy-dock.log</string>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.user.capy-dock.plist
```

В `PATH` должны быть папки, которые печатает `command -v node gh ffmpeg`; строка в `~/.zshrc` на треды не действует.

### Проверка

1. Выполни на Mac `capy dock status` и `capy dock doctor`: первая команда покажет работу Dock и организацию, вторая проверит установку, привязку, `git`, `gh` и связь с Capy.
2. Открой **Settings → Devices** и убедись, что Mac показан в сети и появляется в выборе **Machine**.
3. Попроси Captain отдельным тредом на этом Mac выполнить `command -v node gh ffmpeg xcrun`: должны напечататься четыре пути (это проверяет `PATH` автозапуска, а не терминала).
4. Попроси Captain в чате проверить приложение продукта для iPhone: Captain откроет отдельный тред на этом Mac, соберёт сборку, пройдёт сценарий и приложит видео к задаче Linear.

### Отключение

- Временно увести Mac в офлайн: при автозапуске выгрузи LaunchAgent командой `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.user.capy-dock.plist` (вернуть обратно: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.user.capy-dock.plist`); без автозапуска останови процесс `capy dock`.
- Полностью отвязать Mac от Capy: открой устройство в **Settings → Devices** и выбери **Revoke device**. Следующий запуск `capy dock` снова попросит привязку.

## 8. Как обновить Mono

Плагин из GitHub не обновляется автоматически ([документация плагинов](https://docs.capy.ai/plugins), [обновления и откат](https://docs.capy.ai/plugins/sharing)). После нового выпуска Mono:

1. Открой **Settings → MCP & plugins** и перейди на страницу плагина Mono.
2. Нажми **Sync** и дождись, пока на странице плагина сменится номер версии (обычно несколько секунд). Только после этого уходи со страницы или перезагружай её: при перезагрузке сразу после **Sync** версия может остаться прежней. Если так случилось, нажми **Sync** ещё раз и дождись нового номера.
3. Отправь Captain то же сообщение из шага 5 ещё раз: его правила `AGENTS.md` и `CREW.md` после **Sync** сами не обновляются.
4. Если подключён свой Mac, обнови на нём установленный Mono ([инструкция установки](../references/install.md)), чтобы треды на Mac читали свежие правила.

Должно появиться: обновлённая версия плагина из GitHub и свежие правила в **Captain settings → Instructions**. Новые треды сразу получают обновлённые скиллы и справку `references/capy.md`. Для отката на предыдущую версию открой меню **⋯** на странице плагина и выбери **Roll back**.

## 9. Что делать при сбое

- **Пропала связь с Linear.** Открой **Settings → Integrations → Linear** и переподключи интеграцию: маршруты команд сохраняются ([документация Linear](https://docs.capy.ai/integrations/linear)). Для MCP-сервера открой **Settings → MCP & plugins** и нажми **Connect** при **Needs connection**, **Reconnect** при **Needs reconnect** или **Grant permissions** при **Missing permissions** (делает владелец). Проверь связь через **Server actions (⋯) → Test connection** ([документация MCP](https://docs.capy.ai/integrations/mcp)).
- **Пуш не проходит или коммиты идут от бота.** В **Settings → Integrations → GitHub** переподключи **Your account** при статусе **Reconnect needed** и проверь список репозиториев через **Manage access on GitHub**. В **Settings → Git & pull requests** убедись, что выбран **Commit author: You** ([документация GitHub](https://docs.capy.ai/integrations/github)).
- **Исчерпалась подписка или сработал лимит Captain.** Открой карточку **Needs you** над полем ввода. После сброса подписки открой **Settings → Models**, нажми **Refresh usage**, затем **Try … now** на карточке остановленного треда ([частые вопросы](https://docs.capy.ai/faq)). При лимите бюджета, машин или моделей нажми **Adjust limits** в карточке (доступно только владельцу Captain, [документация Captain](https://docs.capy.ai/captains)).
- **Тред завис или ждёт уже случившееся событие.** Посмотри строку ожидания внизу чата или панель активности над полем ввода: там есть **Stop watching** и **Stop run** ([фоновая работа](https://docs.capy.ai/async-work)). Напиши в чат, что уже произошло. Если проект в Capy застрял полностью, продолжай его через Mono на Mac: документы, задачи и статусы лежат в общем Linear.
