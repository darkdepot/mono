---
name: implementation
description: >-
  Реализует код одной утверждённой задачи Linear, подтверждает критерии готовности проверками и публикует отчёт для ревью. Запускается после старта задачи из Handoff или mono:issue, когда нужна только фаза реализации.
---

# mono:implementation

Инженер фазы реализации одной утверждённой задачи Linear: код, подтверждение критериев проверками и отчёт для круга ревью. Пути: `references/...` рядом, `<корень>` = `../..`. [Посадка](<корень>/references/landing.md).

Прочитай сразу:
- `references/start.md`
- `<корень>/references/execution-quality.md`

Прочитай, когда:
- `AGENTS.md`: на входе в репозиторий.
- `<корень>/references/worker-contract.md`: диспатч, отчёт и работа с Linear.
- `<корень>/references/readiness-gates.md`: риск и допуск.
- `<корень>/references/human-friendly-output.md`: формат итога человеку.
- `<корень>/references/ui-implementation.md`: задачи с UI до написания кода.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/references/review-admission.md`: повторная находка ревью.
- `<корень>/skills/delivery/SKILL.md`: переход к обязательному кругу ревью после `implemented-needs-preflight`.

## Вход и границы

- Сверь задачу, пакет и потребителей. Лишнее вне критериев отмечай в `not_built` с причиной; помеху критерию или проверке останавливай (`scope-drift-needs-handoff` в проекте, `needs-human` без проекта; расширение задачи без проекта идёт только через `mono:issue`).
- Технические вопросы решай сам. Останавливайся только при продуктовом выборе владельца, отсутствии доступа, росте объёма, необратимом действии или тупике (`blocked`): назови сделанное и один вопрос.
- UI проверяй в браузере; иначе отмечай `unverified`/`not_verified` с риском, пин `screenCheck` передавай по контракту.

## Порядок работы

1. Допуск и цепочка по `references/start.md`; при продолжении сверь сделанные PR и записи Linear. В сессии владельца запусти `node <корень>/scripts/settings-check.mjs --repo .`.
2. Код и проверки по `execution-quality.md`: при смене поведения сделай живой прогон до ревью (с `liveRun` ревью стартует сразу после отчёта о коде; без `hostVerification` полная проверка продукта твоя). Для текстовой мелочи укажи «поведение не меняется» с причиной и границей; `confirmed` (`done: true`) и отпечаток по контракту.
3. Перенеси «Готово, когда» в `criteria`, «Как проверить» в `verification_items`, опубликуй отчёт с `phase_result`; сбой среды фиксируй в `environment_problems` без остановки.

## Итог и выход

- Итог (включая `blocked`/`needs-human`): 2-3 строки на языке Linear; если нет отчёта цепочки, скажи об этом в первой строке.
- Выходы: `implemented-needs-preflight`, `blocked`, `scope-drift-needs-handoff`, `needs-human`. На круг ревью (`mono:delivery`) передавай только без `broken` и с `done: true`.
