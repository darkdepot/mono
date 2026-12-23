---
title: Шаблоны
section: Справка
order: 19
summary: В папке templates/ собраны <!-- count:templates -->9<!-- /count --> файлов, включая служебные скрипты и <!-- count:template-docs -->8<!-- /count --> текстовых шаблонов для документов, заданий и отчётов.
sources:
  - HANDBOOK.md#documentation-map
---

## Документы в Linear

| Файл | Назначение |
| --- | --- |
| [`project.md`](../../templates/project.md) | Описание проекта |
| [`prd.md`](../../templates/prd.md) | Требования к продукту и примеры поведения |
| [`tech-spec.md`](../../templates/tech-spec.md) | Техническое решение и его обоснование |
| [`issue.md`](../../templates/issue.md) | Задача, границы работы и условия готовности |
| [`stage-task.md`](../../templates/stage-task.md) | Поручение агенту на один этап |
| [`project-update.md`](../../templates/project-update.md) | Сообщение о результате работы над проектом |

## Проверки и выпуск

Шаблоны отчётов `review`, `ship` и `qa` лежат внутри `skills/review/templates/`, `skills/ship/templates/` и `skills/qa/templates/`.

| Файл | Назначение |
| --- | --- |
| [`pr-body.md`](../../templates/pr-body.md) | Описание изменений в PR |

## Агенты и отчёты

Шаблоны оркестратора и QA лежат внутри `skills/orchestrator/templates/` и `skills/qa/templates/`.

| Файл | Назначение |
| --- | --- |
| [`stage-agent.md`](../../templates/stage-agent.md) | Инструкции агенту одного этапа |

## Служебные скрипты

| Файл | Назначение |
| --- | --- |
| [`stage-helper-hook.mjs`](../../templates/stage-helper-hook.mjs) | Проверяет разрешение на запуск помощника |
