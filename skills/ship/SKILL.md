---
name: ship
description: >-
  Выход PR из черновика до зелёного по фактам PR и защите ветки хоста, без
  ожидания Greptile и ручного сертификата. Вливание — mono:deploy.
---

# Mono Ship

PR от черновика до зелёного; `<корень>` = `../..`. [Посадка](<корень>/references/landing.md).
Не вливаешь, не выкладываешь и не закрываешь задачу.

Прочитай сразу:
- `<корень>/references/ship-feedback-loop.md`;
- `<корень>/templates/ship-output.md`.

Прочитай, когда:
- `AGENTS.md`: вход;
- `<корень>/references/worker-contract.md`: диспатч/отчёт/Linear;
- `<корень>/references/contracts/prd.md`: дрейф PRD;
- `<корень>/references/contracts/tech-spec.md`: дрейф Tech Spec;
- `<корень>/templates/pr-body.md`: тело PR;
- `<корень>/references/issue-only-lane.md`: `lifecycle_state_entity=issue`;
- `<корень>/skills/preflight/SKILL.md`: обязательный круг ревью перед выходом PR;
- `<корень>/templates/ship-status-ux.md`: статус человеку.

## Порядок

1. Сверь diff, целевую проверку, пройденную квитанцию ревью и статус PR на `HEAD`; передай `--preflight` (лимит: 2 строгих круга + 1 перепроверка правок, остальное — в одну задачу Triage).
2. При необходимости обнови описание PR (`scripts/ship-pr.mjs body`).
3. Выведи из черновика: `scripts/ship-pr.mjs ready --repo <R> --pr <N> --head <SHA>` (без ожидания Greptile и повторного опроса проверок); переведи задачу в In Review.
4. Проверь PR и защиту ветки одним проходом `gate.mjs ship` (без `mono:review`/`mono:check pre-ship` и ожидания ботов).
5. Построй итог из PR (`scripts/ship-pr.mjs report --repo <R> --pr <N> --issue <KEY>`) без ручного сертификата.

Тема коммита — суть правки на `languages.repo`. При `blocked` / `needs-human` остановись с вопросом владельцу.

Next: mono:deploy
