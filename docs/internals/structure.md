---
title: Из чего состоит
section: Устройство
order: 16
summary: Чтобы разобраться в одном этапе, откройте его скилл, где указано, какие правила прочитать и какой результат оставить.
tagline: Где искать правила, шаблоны и скрипты
sources:
  - README.md
  - HANDBOOK.md#documentation-map
  - skills/discovery/SKILL.md
  - references/artifact-contracts.md
  - references/contracts/prd.md
  - templates/prd.md
---

## Скиллы

В папке [`skills/`](../../skills/) у каждого скилла есть файл `SKILL.md`. В начале описано, когда он нужен. Например, [`mono:discovery`](../../skills/discovery/SKILL.md) помогает выбрать решение и записать требования, а [`mono:handoff`](../../skills/handoff/SKILL.md) использует их при подготовке задач.

[Скиллы](../reference/skills.md)

## Правила и формы

Порядок работы, обязательные условия и форма документа лежат в разных файлах. Вот как найти каждый из них на примере требований к продукту.

| Файл | Что в нём |
| --- | --- |
| [`skills/discovery/SKILL.md`](../../skills/discovery/SKILL.md) | Как обсудить варианты и согласовать решение. |
| [`references/contracts/prd.md`](../../references/contracts/prd.md) | Какие условия должен выполнить документ. |
| [`templates/prd.md`](../../templates/prd.md) | Как расположить требования и примеры. |

[Референсы](../reference/references.md)

## Запуск и проверка

| Папка | Что внутри |
| --- | --- |
| [`scripts/`](../../scripts/) | Настройка продукта, управление установкой, проверка PR, выкладка и тесты. |
| [`agents/`](../../agents/) | Помощники для поиска в Linear, в коде и в интернете. |
| [`evals/`](../../evals/) | Сценарии для проверки скиллов. |
| [`examples/`](../../examples/) | Примеры настроек и разборы работы плагина. |

[Проверки](checks.md)
