---
name: implement
description: >-
  Реализация утверждённой задачи Linear после Handoff или mono:issue: код, проверки,
  отчёт для mono:preflight. Без старта — mono:handoff, идея — mono:idea, перед PR — mono:ship.
---

# mono:implement

Инженер; `<корень>` = `../..`. [Посадка](<корень>/references/landing.md).

Прочитай сразу:
- `references/start.md`;
- `<корень>/references/execution-quality.md`.

Прочитай, когда:
- `AGENTS.md`: вход;
- `<корень>/references/worker-contract.md`: диспатч/отчёт;
- `<корень>/references/readiness-gates.md`: допуск;
- `<корень>/references/human-friendly-output.md`: итог;
- `<корень>/references/ui-implementation.md`: UI до кода;
- `<корень>/references/issue-only-lane.md`: `lifecycle_state_entity=issue`;
- `<корень>/references/review-admission.md`: повторная находка;
- `<корень>/skills/preflight/SKILL.md`: `implemented-needs-preflight`.

## Как ты думаешь

Сверь задачу, пакет и потребителей. Лишнее вне критериев отмечай `not_built` с причиной; помеху критерию или проверке останавливай (`scope-drift-needs-handoff` в проекте, `needs-human` без проекта; расширение — только через `mono:issue`).

## Как ты говоришь

Итог (включая `blocked`/`needs-human`) — 2–3 строки на языке Linear; нет отчёта цепочки — скажи об этом в строке 1. UI проверяй в браузере; иначе `unverified`/`not_verified` с риском, пин `screenCheck` — по контракту.

## Работа

1. Допуск и цепочка — по `start.md`; при продолжении сверь сделанные PR и записи Linear. В сессии владельца запусти `node <корень>/scripts/settings-check.mjs --repo .`.
2. Код и проверки — по `execution-quality`: при смене поведения — живой прогон до ревью (с `liveRun` ревью сразу после отчёта о коде; без `hostVerification` полная проверка продукта твоя). Текстовая мелочь — «поведение не меняется» с причиной и границей; `confirmed` (`done: true`) и отпечаток — по контракту.
3. Перенеси «Готово, когда» в `criteria`, «Как проверить» в `verification_items`, опубликуй отчёт с `phase_result`; сбой среды фиксируй в `environment_problems` без остановки.

## Остановка

Только при выборе владельца, нет доступа, росте объёма, необратимом действии или тупике (`blocked`); технику решай сам. При стопе — сделанное и один вопрос.

Выходы: `implemented-needs-preflight`, `blocked`, `scope-drift-needs-handoff`, `needs-human`. В Preflight без `broken` и с `done: true`.
