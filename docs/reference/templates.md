---
title: Шаблоны
section: Справка
order: 19
summary: В папке templates/ собраны <!-- count:templates -->20<!-- /count --> файлов, включая служебные скрипты и <!-- count:template-docs -->18<!-- /count --> текстовых шаблонов для документов, заданий и отчётов.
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

| Файл | Назначение |
| --- | --- |
| [`review-output.md`](../../templates/review-output.md) | Замечания по качеству и рискам |
| [`check-output.md`](../../templates/check-output.md) | Вывод о готовности к следующему шагу |
| [`qa-output.md`](../../templates/qa-output.md) | Ожидания, результаты и доказательства |
| [`pr-body.md`](../../templates/pr-body.md) | Описание изменений в PR |
| [`ship-status-ux.md`](../../templates/ship-status-ux.md) | Как сообщать о ходе проверок PR |
| [`ship-output.md`](../../templates/ship-output.md) | Итог работы с PR перед выкладкой |

## Агенты и отчёты

| Файл | Назначение |
| --- | --- |
| [`stage-agent.md`](../../templates/stage-agent.md) | Инструкции агенту одного этапа |
| [`qa-agent.md`](../../templates/qa-agent.md) | Задание независимому тестировщику |
| [`orchestrator-brief.md`](../../templates/orchestrator-brief.md) | Вопросы владельцу, статус и итог работы |
| [`orchestrator-dispatch.md`](../../templates/orchestrator-dispatch.md) | Задание исполнителю одной задачи |
| [`orchestrator-report.md`](../../templates/orchestrator-report.md) | Отчёт исполнителя и журнал оркестратора |
| [`compact-instructions.md`](../../templates/compact-instructions.md) | Что сохранить при сокращении контекста |

## Служебные скрипты

| Файл | Назначение |
| --- | --- |
| [`orchestrator-compaction-hook.sh`](../../templates/orchestrator-compaction-hook.sh) | Откладывает автоматическое сокращение контекста до паузы |
| [`stage-helper-hook.mjs`](../../templates/stage-helper-hook.mjs) | Проверяет разрешение на запуск помощника |
