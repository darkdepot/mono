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
- `<корень>/references/worker-contract.md`: для уже начатых фоновых работ.
- `<корень>/references/contracts/prd.md`: дрейф PRD.
- `<корень>/references/contracts/tech-spec.md`: дрейф Tech Spec.
- `<корень>/templates/pr-body.md`: сборка тела PR.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/skills/delivery/SKILL.md`: порядок доставки.
- `templates/ship-status-ux.md`: статус человеку.

## Вход и границы

- Тема коммита называет суть правки на `languages.repo`.
- **Прямая видимая сессия (по умолчанию)**: зелёные проверки GitHub на `HEAD`, чистое ревью другой модели и описание PR; квитанция сборщика не нужна.
- **Уже начатый фоновый путь**: ветка с пройденной квитанцией круга ревью на `HEAD`.

## Порядок работы

1. Сверь diff, проверку, текст PR (`prose-check.mjs --kind pr`) и проверки GitHub на `HEAD` (лимит ревью: 2 круга + 1 перепроверка, остаток в Triage).
2. Обнови описание PR последним действием: `scripts/ship-pr.mjs body` (с ключом и ссылкой задачи).
3. В прямом пути верни управляющей сессии ссылку на PR и `HEAD` сообщением (вывод из черновика — `scripts/ship-pr.mjs ready --repo <R> --pr <N> --head <SHA>`). В фоновом пути передай `--preflight` и переведи задачу в In Review.

## Результат

- При `blocked` или `needs-human` остановись с вопросом управляющей сессии / владельцу.
- Дальше: mono:deploy
