# Путь задачи без проекта (issue-only)

Изменение на один PR без проекта, PRD и Tech Spec: маркер, 5-польный шов, резолвер и запрет повышения в проект.

## Маркер

Нужны проверенная метка `issue-only` и свежее согласие на маркере. Комментарий начинается фразой результата на языке продукта, затем маркер **вне блоков кода** (обычным текстом, без тройных кавычек):

```text
Пакет переведён в issue-only: один PR, риск обычный.

mono-issue-only marker
Marker version: 1
Scope fingerprint: 3f8a1c0b9d2e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c
Acceptance IDs: AC1, AC2
Risk class: standard
Approval: 3f8a1c0b9d2e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c (approved by owner 2026-07-11)
```

Ровно 5 полей: `Marker version: 1` (другие версии отказ), `Scope fingerprint` (64-hex SHA-256 нормализованного тела без маркеров, не обрезать), `Acceptance IDs` (`AC1, ...`), `Risk class` (`tiny`|`standard` допустимы; `deep`/`risky` возвращают путь проекта), `Approval` (отпечаток старта или `none`, верифицируется через `--approval-verified`). Действует последняя строка `mono-issue-only marker` вне заборов (старые `linear-issue-only` читаются).

## Маркер ≠ route-record

Маркер фиксирует только неизменный объём одного PR; поля `route_revision`, `assurance_vector`, `required_artifacts` делают его битым.

## Граница доверия

Маркеры ставит только приёмка «создать, затем утвердить»: нестартуемая задача -> согласие владельца на отпечаток с `Owner principal: <id>` вне блоков кода и вне маркера (`ownerPrincipal` или Linear user ID сессии) -> обратное чтение -> маркер (вне блоков кода) и метка `issue-only`. Приёмка доставку не запускает.

JSON комментария (`{body, author: {id}}`, без MCP-обёртки) для `--verify-owner` и `--verify-owner-identity` сохраняй напрямую в `~/.mono-agent-workflow/decisions` (свежие, с одной ссылкой). Резолвер проверяет `--verify-owner` (совпадение автора и `ownerPrincipal`), затем `--label issue-only --approval-verified`.

## Делегированная мелкая починка

При `orchestration.smallFixes.permission` оркестратор утверждает `tiny`/`standard` починку после QA или ревью в прежнем объёме без новых доступов, необратимых действий и продуктовых решений ([порядок решений](../skills/issue/references/decisions.md); сохраняй отпечаток, `Старт: сейчас`, `Owner principal:`, `by=orchestrator` и делегированные строки). Источники: QA (`--source-comments` с ID комментария и обоими дайджестами QA) или код-ревью (квитанция `gate-review-v3` `history/<runId>.json` в `evidenceRoot` от `--root`, `pins.file` и согласованность проходят, находка в `receipt.review.successors`, `dangerMaximum: false`, в комментарии `Источник: <KEY> a<N> квитанция <runId> находка <finding key>` и `Находка: <title> (<file>)`). `--owner-comments` и `--source-comments` храни новыми файлами с одной ссылкой напрямую в `~/.mono-agent-workflow/decisions` вне прав исполнителя, удаляй после использования. Поздний стоп или отзыв владельца всегда сильнее.

## Делегированный выпуск

При `orchestration.releases.permission` оркестратор утверждает `tiny`/`standard` выпуск (`--release true`), если все коммиты и фрагменты `changelog.d` в `<prevTag>..<candidate>` от одобренных владельцем задач (мелкие починки только при `orchestration.releases.includeSmallFixes: true`). Сохраняй запись «создать, затем утвердить» (`by=orchestrator`, `Разрешение:`, `База выпуска: <prevTag>..<sha>`, `Задачи выпуска:`, `Причина:`). Запуск перепроверяет разрешение, `origin/main`, коммиты/фрагменты и одобрения задач (`dispatch/` или `--source-comments`); `releaseVerification` не меняется.

## Контекстный контракт (шов)

| Поле | Допустимые значения | Смысл |
| --- | --- | --- |
| `package_kind` | `issue-only` \| `project-first` | Режим пути. |
| `lifecycle_state_entity` | `issue` \| `project` | Носитель цикла. |
| `behavioral_oracle` | `{kind: issue-verification, acceptance_ids, verify_steps}` \| `null` | Критерии и проверка (`null` для проекта). |
| `risk_class` | `tiny` \| `standard` \| `null` | Класс риска без пересчёта (`null` для проекта). |
| `approval_status` | `approved-fresh` \| `absent` | Совпадение одобренного, живого и проверенного отпечатков. |

При отсутствии маркера, сигнала или при `deep`/`risky` возвращается `project-first`.

## Резолвер

`<pack-root>/scripts/resolve-issue-context.mjs`: `--issue <path>`, `--marker <path>`, `--config <path>` (`ownerPrincipal`), `--label <names>`, `--approval-verified <fingerprint>`, `--emit-fingerprint` (хэш вручную не считай). Выдаёт 5-польный JSON (код 0); битый или устаревший маркер даёт код 1 с префиксом stderr `issue-only-lane: broken marker`, `issue-only-lane: stale marker` или `issue-only-lane: invalid config`. Любая правка тела требует нового согласия.

## Тематический проект

В `Связи` указывай `Тематический проект: <имя>` или `Тематический проект: нет — <причина>` для апдейта в `mono:deploy` (простой текст без чипа и связи с проектом, покрывается отпечатком; у старых задач `n/a`).

## Переход на путь проекта

Promotion mode: forbidden

Повышение задачи `issue-only` в задачу проекта запрещено. Возврат срабатывает при потере шва, устаревшем согласии, втором PR/результате, нерешённом выборе или diff класса `deep`/`risky`. Происхождение сохраняется, но шестым полем не становится.

### Выход до кода

Exit disposition: park-and-restart-project-first

До кода: припаркуй задачу, запиши новый маркер под живое тело с `Approval: superseded`, сними метку `issue-only` и перезапусти новым проектом через `mono:idea` (либо отмени).

### Выход после `ready`

Frozen slice disposition: ship-unchanged-or-cancel

Expansion destination: separate-follow-up-project

После `ready` тело, ID приёмки, отпечаток и объём PR заморожены: выложи срез как есть или отмени, а расширение вынеси в отдельный новый проект (при создании ставь `lead: {id: "<UUID>"}` и `assignee: {id: "<UUID>"}` из `GetCurrentUser`, не перезаписывая существующего). Эскалация после кода до `ready` выходит как `drift-candidate`.
