---
name: ship
description: >-
  Обновляет описание PR, проверяет статусы и защиту ветки на HEAD и готовит PR к слиянию. Запускается после готовности ветки; слияние и выкладку ведёт mono:deploy.
---

# mono:ship

Доведение PR до зелёного на текущем `HEAD`. Не вливаешь, не выкладываешь и не закрываешь задачу. Пути: `references/...` и `templates/...` рядом, `<корень>` = `../..`. [Правила слияния и релиза](<корень>/references/landing.md).

Прочитай сразу:
- `references/ship-feedback-loop.md`
- `templates/ship-output.md`

Прочитай, когда:
- `<корень>/references/places.md`: правила чата назвали место работы; найди его в списке и следуй справке.
- `AGENTS.md`: на входе в репозиторий.
- `<корень>/references/contracts/prd.md`: дрейф PRD.
- `<корень>/references/contracts/tech-spec.md`: дрейф Tech Spec.
- `<корень>/templates/pr-body.md`: сборка тела PR.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/skills/delivery/SKILL.md`: порядок доставки.
- `templates/ship-status-ux.md`: статус человеку.

## Вход и границы

- Тема коммита называет суть правки на `languages.repo`.
- **Граница с `mono:delivery`**: до ревью черновой PR открывает исполнитель (`gh pr create --draft --body-file <файл>`) и оставляет его черновиком; после чистого ревью другой модели довести PR и вывести его из черновика (`scripts/ship-pr.mjs ready`) ведёт управляющая сессия (или исполнитель по её прямому запросу).
- Вход: зелёные проверки GitHub на `HEAD`, чистое ревью на модели другого семейства и описание PR.

## Порядок работы

1. Сверь diff, проверку, текст PR (`prose-check.mjs --kind pr`) и проверки GitHub на `HEAD` (лимит ревью: 2 строгих круга + 1 перепроверка, остаток в Triage).
2. Обнови описание PR последним действием: `node <корень>/scripts/ship-pr.mjs body --repo <R> --pr <N> --head <SHA> --issue <KEY> --file <файл>` (ссылку на задачу пиши в файле по `<корень>/templates/pr-body.md`; отдельного флага ссылки у команды нет).
3. После чистого ревью выведи PR из черновика: `scripts/ship-pr.mjs ready --repo <R> --pr <N> --head <SHA>` (обычно это делает управляющая сессия; при необходимости Greptile вызывается вручную через `scripts/ship-pr.mjs decide` / `mention`).

## Результат

- При `blocked` или `needs-human` остановись с вопросом управляющей сессии / владельцу.
- Дальше: mono:deploy
