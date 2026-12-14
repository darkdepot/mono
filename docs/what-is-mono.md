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

Нужен Node.js 22.13 или новее, а для Codex нужен Codex CLI 0.177.3 или новее. Подключите Linear и войдите в GitHub через `gh`. Выполните команды для своей среды. Для ревью перед PR войдите и в Claude Code, и в Codex.

**Claude Code**

```sh
claude plugin marketplace add darkdepot/mono
claude plugin install mono@mono-marketplace
```

**Codex**

```sh
codex plugin marketplace add darkdepot/mono --ref v<VERSION>
codex plugin add mono@mono-marketplace
```

Вместо `<VERSION>` подставьте номер из файла [`VERSION`](../VERSION).

Для Linear Workbench зарегистрируйте свои продукты вне чата и выполните [полную установку для профилей Claude этого компьютера](../references/install.md#mono-in-linear-workbench). Затем откройте новый чат в любом из них. Рабочие чаты можно оставить открытыми.

## Первый запуск

Создайте настройки в репозитории продукта с помощью [`scripts/project-config.mjs`](../scripts/project-config.mjs) из Mono. Укажите команду Linear в поле `linearTeam` файла `.agents/mono-workflow.config.json`. Откройте новую сессию в проекте. В Claude Code введите [`/mono:idea`](../skills/idea/SKILL.md) и опишите замысел. В Codex откройте `/skills` и выберите `idea` из Mono.

[Idea](stages/idea.md)
