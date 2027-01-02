---
title: Что такое Mono
section: Начало
order: 1
summary: Mono работает как плагин для Claude Code и Codex и ведёт проект от первой идеи до проверки выпущенной версии.
tagline: Что решает владелец и что берут на себя агенты
sources:
  - README.md
  - HANDBOOK.md#plugin-installation
  - references/install.md
---

## От идеи до задачи

Вы объясняете, что хотите изменить. Агент уточняет цель и сохраняет её в Linear. Дальше вы выбираете решение, а агент делит работу на задачи. Каждую задачу получает один исполнитель. Его результат можно проверить в одном PR.

[Workflow](workflow.md)

## Где искать решения

| Где | Что хранится |
| --- | --- |
| Linear | Проект, требования, технические решения и ваши согласования |
| GitHub | Код, замечания к нему и результаты проверок |

[Где что хранится](internals/storage.md)

## Как установить

Нужен Node.js 22.13 или новее. Подключите Linear (создавать свои статусы проектов не нужно) и войдите в GitHub через `gh`. Выполните команды для своей среды. Достаточно одного подключённого агента (Claude Code или Codex): с двумя ревью кода идёт на модели другого семейства, с одним — отдельной чистой сессией с пометкой «одна семья», а без Claude исследование идёт без веб-поиска.

**Claude Code**

```sh
claude plugin marketplace add darkdepot/mono
claude plugin install mono@mono-marketplace
```

**Codex**

```sh
git clone --branch v<VERSION> https://github.com/darkdepot/mono.git mono
node mono/scripts/pack-releases.mjs publish --repo "$PWD/mono" --tag v<VERSION>
node mono/scripts/codex-entry.mjs install
```

В Codex появится один скилл `mono-entry`: он открывает действующую версию Mono.

Вместо `<VERSION>` подставьте номер со страницы выпусков GitHub или из файла [`VERSION`](../VERSION).

Для Linear Workbench зарегистрируйте свои продукты вне чата и выполните [полную установку для профилей Claude этого компьютера](../references/install.md#mono-in-linear-workbench). Затем откройте новый чат в любом из них. Рабочие чаты можно оставить открытыми.

## Первый запуск

На чистой установке для первой идеи файл настроек не обязателен. Откройте сессию в папке проекта: в Claude Code введите [`/mono:idea`](../skills/idea/SKILL.md) и опишите замысел, в Codex откройте `/skills`, выберите `mono-entry` и назовите этап `idea` и вашу идею.

Перед работой с кодом и запуском оркестратора создайте `.agents/mono.config.json` в репозитории продукта командой `bin/mono project-config --repo /path/to/product --write` (проверка: `bin/mono project-config --repo /path/to/product --check`) и укажите команду Linear в поле `linearTeam`.

[Idea](stages/idea.md)
