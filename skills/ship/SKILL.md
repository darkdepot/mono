---
name: ship
description: >-
  Обновляет описание PR, выводит его из черновика, проверяет статусы и защиту ветки на HEAD и строит итоговый отчёт готовности к слиянию. Запускается после готовности ветки и пройденного круга ревью; слияние и выкладку ведёт mono:deploy.
---

# mono:ship

Доведение PR от черновика до зелёного на текущем `HEAD`. Не вливаешь, не выкладываешь и не закрываешь задачу. Пути: `references/...` и `templates/...` рядом, `<корень>` = `../..`. [Правила слияния и релиза](<корень>/references/landing.md).

Прочитай сразу:
- `references/ship-feedback-loop.md`
- `templates/ship-output.md`

Прочитай, когда:
- `AGENTS.md`: на входе в репозиторий.
- `<корень>/references/worker-contract.md`: диспатч, отчёт и работа с Linear.
- `<корень>/references/contracts/prd.md`: дрейф PRD.
- `<корень>/references/contracts/tech-spec.md`: дрейф Tech Spec.
- `<корень>/templates/pr-body.md`: сборка тела PR.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/skills/delivery/SKILL.md`: обязательный круг ревью перед выходом PR.
- `templates/ship-status-ux.md`: статус человеку.

## Вход и границы

- На входе готовая ветка с пройденной квитанцией круга код-ревью на точном `HEAD`.
- Тема коммита называет суть правки на `languages.repo`.
- Слияние, проверку прода и закрытие задачи ведёт `mono:deploy`.

## Порядок работы

1. Сверь diff, целевую проверку, пройденную квитанцию ревью и статус PR на `HEAD`; передай `--preflight` (лимит: 2 строгих круга + 1 перепроверка правок, остаток уходит в одну задачу Triage).
2. При необходимости обнови описание PR (`scripts/ship-pr.mjs body`).
3. Выведи PR из черновика: `scripts/ship-pr.mjs ready --repo <R> --pr <N> --head <SHA>` (без ожидания Greptile и повторного опроса проверок); переведи задачу в In Review.
4. Проверь PR и защиту ветки одним проходом `gate.mjs ship` (без отдельного `mono:review` `pre-ship` и ожидания ботов).
5. Построй итог из фактов PR (`scripts/ship-pr.mjs report --repo <R> --pr <N> --issue <KEY>`) без ручного сертификата.

## Результат

- При `blocked` или `needs-human` остановись с вопросом владельцу.
- Дальше: mono:deploy
