---
title: Референсы
section: Справка
order: 18
summary: В папке references/ лежит <!-- count:references -->28<!-- /count --> файлов с правилами для скиллов и требованиями к документам.
sources:
  - HANDBOOK.md#documentation-map
---

## Проект и задачи

| Файл | Назначение |
| --- | --- |
| [`lifecycle.md`](../../references/lifecycle.md) | Порядок этапов, статусы и согласования |
| [`simplicity.md`](../../references/simplicity.md) | Выбор самого простого рабочего решения на каждом этапе |
| [`brief.md`](../../references/brief.md) | Как вести бриф проекта |
| [`artifact-intake.md`](../../references/artifact-intake.md) | Какие исходные материалы учитывать |
| [`artifact-rules.md`](../../references/artifact-rules.md) | Как оформлять записи в Linear |

## Разговор и текст

| Файл | Назначение |
| --- | --- |
| [`owner-dialog.md`](../../references/owner-dialog.md) | Как согласовать итог и следующий шаг |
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

Собственные справки одного скилла лежат в его папке (`skills/review/references/`, `skills/deploy/references/`).

| Файл | Назначение |
| --- | --- |
| [`execution-quality.md`](../../references/execution-quality.md) | Как доказать результат изменения |
| [`readiness-gates.md`](../../references/readiness-gates.md) | Риски и условия перехода между этапами |

## Тестирование

Справка по проверке скиллов лежит внутри `skills/qa/references/`.

| Файл | Назначение |
| --- | --- |
| [`qa-recipes.md`](../../references/qa-recipes.md) | Индекс рецептов QA, общие правила копии/видео и ссылки на рецепты по платформам |
| [`qa-recipes/web.md`](../../references/qa-recipes/web.md) | Рецепт QA для веб-приложений и Playwright CLI |
| [`qa-recipes/mobile.md`](../../references/qa-recipes/mobile.md) | Рецепт QA для iOS Release-сборок, `simctl` и очереди `mono sim-seats` |
| [`qa-recipes/macos.md`](../../references/qa-recipes/macos.md) | Рецепт QA для нативных приложений macOS и XCUITest |
| [`qa-recipes/terminal.md`](../../references/qa-recipes/terminal.md) | Рецепт QA для CLI, локальных сервисов и пака Mono |
| [`cloud-mac.md`](../../references/cloud-mac.md) | Запасной облачный Mac для проверок `mobile`/`macos` и macOS-выпусков, когда свой Mac недоступен |
