---
title: Подключить продукт к Capy
section: Начало
order: 20
summary: Пошаговая настройка продукта в Capy: репозиторий, плагин Mono, Linear, подписки на модели и создание Captain.
tagline: Подключение любого продукта к Capy за одну настройку
sources:
  - references/capy.md
  - templates/capy/AGENTS.md
  - templates/capy/CREW.md
---

Эта инструкция подключает любой продукт к Capy так, чтобы работу по Mono вёл Captain. Шаги с пометкой **Только владелец** делает сам владелец продукта или администратор организации Capy.

## 1. Репозиторий и настройки продукта

1. **Настройки Mono в репозитории.** Если в репозитории продукта ещё нет `.agents/mono.config.json`, создай его командой `node scripts/project-config.mjs --repo <путь> --project-name "<Продукт>" --write` и укажи команду продукта в `linearTeam` ([инструкция установки](../references/install.md)). В репозитории появится один файл настроек.
2. **Подключение GitHub (Только владелец или администратор организации Capy).** Открой **Settings → Integrations → GitHub** ([документация GitHub](https://docs.capy.ai/integrations/github)). Установи Capy GitHub App на нужный аккаунт и выбери репозиторий продукта (если аккаунт уже подключён, нажми **Manage access on GitHub** и добавь репозиторий). Подключи личный аккаунт в разделе **Your account**. Должно появиться: аккаунт в списке **Connections**, репозиторий доступен в выборе проекта, а **Your account** подключён без пометки **Reconnect needed**.
3. **Проект Capy.** Открой **Settings → Projects & setup** ([документация проектов](https://docs.capy.ai/projects)). Создай проект для продукта, добавь его репозиторий и проверь основную ветку. При необходимости на странице проекта настрой команды установки и тестов или добавь `.capy/setup.json` ([документация окружения](https://docs.capy.ai/environment)). Должно появиться: проект в списке с привязанным репозиторием, новые треды клонируют его автоматически.
4. **Автор коммитов и PR.** Открой **Settings → Git & pull requests**, вкладка **You** ([документация GitHub](https://docs.capy.ai/integrations/github), [документация PR](https://docs.capy.ai/pull-requests)). В разделе **Git** выбери **Commit author: You** (коммиты без соавтора Capy). В разделе **Pull requests** оставь **Open pull requests as: Ready for review** (чтобы отдельный ревьюер видел PR) и поставь **Open in Capy button: Hidden**. В **Settings → Review** выбери режим **Off** для репозитория продукта, чтобы встроенное ревью Capy не шло параллельно с Mono ([документация Review](https://docs.capy.ai/review)). Должно появиться: сохранены выбранные значения, встроенное ревью для репозитория выключено.
5. **Секреты продукта (Только владелец).** Если тестам или выкладке продукта нужны ключи, на странице проекта открой **Environment variables** ([документация секретов](https://docs.capy.ai/secrets)). На вкладке **Personal** (личные ключи) или в общей таблице проекта добавь нужные переменные и значения. Должно появиться: имена переменных и признак заполнения в списке; сами значения скрыты и передаются машине только при запуске.

## 2. Плагин Mono

Открой **Settings → MCP & plugins**, выбери **Add your own → GitHub repository** и вставь адрес `https://github.com/darkdepot/mono` ([документация плагинов](https://docs.capy.ai/plugins)). Можно также открыть прямую ссылку `https://capy.ai/settings/mcp?github=https://github.com/darkdepot/mono`. Выбери **Access** (**Only me** или **Everyone**) и **Project** (**All projects** или проект твоего продукта).

Должно появиться: плагин Mono в таблице **Settings → MCP & plugins**, без ошибок в **Warnings** на странице плагина. У Mono нет хуков Capy, поэтому ручного подтверждения хуков не требуется.

## 3. Linear и маршрут команды (Только владелец)

Права Capy в рабочем Linear и привязку команды к проекту настраивает владелец продукта или администратор организации Capy.

1. Открой **Settings → Integrations → Linear** ([документация Linear](https://docs.capy.ai/integrations/linear)). Подключи рабочее пространство Linear и подтверди запрашиваемые права доступа.
2. Там же привяжи команду Linear этого продукта к проекту Capy, созданному на шаге 1.
3. Если тредам нужен отдельный MCP-сервер Linear, проверь его в **Settings → MCP & plugins** и нажми **Connect** ([документация MCP](https://docs.capy.ai/integrations/mcp)).

Должно появиться: рабочее пространство Linear подключено без запроса переподключения, команда Linear привязана к проекту продукта, а статус MCP-сервера (если он используется) показывает **Connected**.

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

## 7. Как обновить Mono

Плагин из GitHub не обновляется автоматически ([документация плагинов](https://docs.capy.ai/plugins), [обновления и откат](https://docs.capy.ai/plugins/sharing)). После нового выпуска Mono:

1. Открой **Settings → MCP & plugins** и перейди на страницу плагина Mono.
2. Нажми **Sync**.
3. Отправь Captain то же сообщение из шага 5 ещё раз: его правила `AGENTS.md` и `CREW.md` после **Sync** сами не обновляются.

Должно появиться: обновлённая версия плагина из GitHub и свежие правила в **Captain settings → Instructions**. Новые треды сразу получают обновлённые скиллы и справку `references/capy.md`. Для отката на предыдущую версию открой меню **⋯** на странице плагина и выбери **Roll back**.

## 8. Что делать при сбое

- **Пропала связь с Linear.** Открой **Settings → Integrations → Linear** и переподключи интеграцию: маршруты команд сохраняются ([документация Linear](https://docs.capy.ai/integrations/linear)). Для MCP-сервера открой **Settings → MCP & plugins** и нажми **Connect** при **Needs connection**, **Reconnect** при **Needs reconnect** или **Grant permissions** при **Missing permissions** (делает владелец). Проверь связь через **Server actions (⋯) → Test connection** ([документация MCP](https://docs.capy.ai/integrations/mcp)).
- **Пуш не проходит или коммиты идут от бота.** В **Settings → Integrations → GitHub** переподключи **Your account** при статусе **Reconnect needed** и проверь список репозиториев через **Manage access on GitHub**. В **Settings → Git & pull requests** убедись, что выбран **Commit author: You** ([документация GitHub](https://docs.capy.ai/integrations/github)).
- **Исчерпалась подписка или сработал лимит Captain.** Открой карточку **Needs you** над полем ввода. После сброса подписки открой **Settings → Models**, нажми **Refresh usage**, затем **Try … now** на карточке остановленного треда ([частые вопросы](https://docs.capy.ai/faq)). При лимите бюджета, машин или моделей нажми **Adjust limits** в карточке (доступно только владельцу Captain, [документация Captain](https://docs.capy.ai/captains)).
- **Тред завис или ждёт уже случившееся событие.** Посмотри строку ожидания внизу чата или панель активности над полем ввода: там есть **Stop watching** и **Stop run** ([фоновая работа](https://docs.capy.ai/async-work)). Напиши в чат, что уже произошло. Если проект в Capy застрял полностью, продолжай его через Mono на Mac: документы, задачи и статусы лежат в общем Linear.
