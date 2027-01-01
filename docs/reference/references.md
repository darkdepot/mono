---
title: Референсы
section: Справка
order: 18
summary: В папке references/ лежит <!-- count:references -->36<!-- /count --> файлов с правилами для скиллов и требованиями к документам.
sources:
  - HANDBOOK.md#documentation-map
---

## Проект и задачи

| Файл | Назначение |
| --- | --- |
| [`lifecycle.md`](../../references/lifecycle.md) | Порядок этапов, статусы и согласования |
| [`simplicity.md`](../../references/simplicity.md) | Выбор самого простого рабочего решения на каждом этапе |
| [`brief.md`](../../references/brief.md) | Как вести бриф проекта |
| [`issue-only-lane.md`](../../references/issue-only-lane.md) | Когда хватит одной задачи без проекта |
| [`artifact-intake.md`](../../references/artifact-intake.md) | Какие исходные материалы учитывать |
| [`artifact-rules.md`](../../references/artifact-rules.md) | Как оформлять записи в Linear |
| [`artifact-quality.md`](../../references/artifact-quality.md) | Указатель совместимости для контрактов (правила в `skills/review/references/review-rubric.md`) |
| [`repair-machine.md`](../../references/repair-machine.md) | Как исправить уже подготовленный набор задач |

## Требования к документам

| Файл | Назначение |
| --- | --- |
| [`artifact-contracts.md`](../../references/artifact-contracts.md) | Общие правила и ссылки на требования к документам |
| [`contracts/project.md`](../../references/contracts/project.md) | Что должно быть в проекте |
| [`contracts/prd.md`](../../references/contracts/prd.md) | Как фиксировать требования к продукту |
| [`contracts/tech-spec.md`](../../references/contracts/tech-spec.md) | Как описывать техническое решение |
| [`contracts/issue.md`](../../references/contracts/issue.md) | Как задать границы одной задачи |

## Разговор и текст

| Файл | Назначение |
| --- | --- |
| [`owner-dialog.md`](../../references/owner-dialog.md) | Как согласовать итог и следующий шаг |
| [`questioning.md`](../../references/questioning.md) | Указатель совместимости для контракта PRD (правила в `skills/orchestrator/references/orchestration.md`) |
| [`human-friendly-output.md`](../../references/human-friendly-output.md) | Как объяснить итог или статус работы |
| [`writing.md`](../../references/writing.md) | Примеры текстов для Linear и GitHub |
| [`linear-links.md`](../../references/linear-links.md) | Форматы ссылок, узкие запросы и выбор статуса проекта в Linear |

## Настройка и запуск

| Файл | Назначение |
| --- | --- |
| [`install.md`](../../references/install.md) | Установка и обновление плагина |
| [`settings-check.md`](../../references/settings-check.md) | Проверка настроек и переход на новую версию |
| [`project-labels.md`](../../references/project-labels.md) | Как выбрать и поставить лейбл проекта по схеме продукта |
| [`model-policy.md`](../../references/model-policy.md) | Как выбрать модель для каждой роли |
| [`places.md`](../../references/places.md) | Среда работы Mono (Linear Workbench) и граница с правилами этапов |
| [`workbench.md`](../../references/workbench.md) | Проверка помощника и цели записи в Linear Workbench |
| [`scout-launch.md`](../../references/scout-launch.md) | Как запустить помощника для поиска фактов |
| [`second-voice.md`](../../references/second-voice.md) | Как получить независимую оценку решения |

## Оркестрация

Собственные справки оркестратора перенесены внутрь `skills/orchestrator/references/`; в общей папке остались общие правила доставки и посадки.

| Файл | Назначение |
| --- | --- |
| [`orchestrators-talk.md`](../../references/orchestrators-talk.md) | Как оркестратору найти оркестратора другого продукта и передать ему сообщение |
| [`worker-contract.md`](../../references/worker-contract.md) | Обязанности и отчёт исполнителя |
| [`landing.md`](../../references/landing.md) | Порядок слияния и сборка списка изменений |

## Код и ревью

Собственные справки одного скилла лежат в его папке (`skills/review/references/`, `skills/ship/references/`).

| Файл | Назначение |
| --- | --- |
| [`execution-quality.md`](../../references/execution-quality.md) | Как доказать результат изменения |
| [`readiness-gates.md`](../../references/readiness-gates.md) | Риски и условия перехода между этапами |
| [`review-admission.md`](../../references/review-admission.md) | Условия допуска к проверке кода |

## Тестирование

Справка по проверке скиллов лежит внутри `skills/qa/references/`.

| Файл | Назначение |
| --- | --- |
| [`qa-recipes.md`](../../references/qa-recipes.md) | Как подготовить копию продукта и собрать записи |
| [`cloud-mac.md`](../../references/cloud-mac.md) | Запасной облачный Mac для проверок `mobile`/`macos` и macOS-выпусков, когда свой Mac недоступен |
| [`qa-claude-launch.md`](../../references/qa-claude-launch.md) | Запуск тестировщика на Claude |
| [`qa-gpt-launch.md`](../../references/qa-gpt-launch.md) | Запуск тестировщика на GPT |
