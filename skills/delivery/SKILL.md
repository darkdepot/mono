---
name: delivery
description: >-
  Проводит одну утверждённую задачу Linear от реализации и обязательного круга код-ревью до зелёного PR в одной сессии исполнителя без слияния. Запускается при старте или возобновлении исполнителя доставки (через оркестратор или вручную для полного цикла задачи).
---

# mono:delivery

Полный цикл доставки одной утверждённой задачи Linear в одной сессии и одной рабочей копии: реализация, обязательный круг код-ревью и доведение PR до зелёного без слияния (`mono:deploy` идёт снаружи). Пути: `<корень>` = `../..`. [Правила слияния и релиза](<корень>/references/landing.md).

Прочитай сразу:
- `AGENTS.md`
- `<корень>/references/worker-contract.md`
- `<корень>/references/review-admission.md`

Прочитай, когда:
- `<корень>/skills/implementation/SKILL.md`: фаза реализации кода.
- `<корень>/skills/ship/SKILL.md`: фаза доведения PR до зелёного.
- `<корень>/references/readiness-gates.md`: риск и допуск к шагам.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/references/human-friendly-output.md`: формат коротких строк человеку.

## Вход и границы

- Одна задача, одна сессия, одна рабочая копия; скрипты запускай из закреплённого корня пака. Сохраняй границы фаз: `mono:implementation`, обязательный круг ревью, `mono:ship`. Слияние и выкладка остаются вне сессии исполнителя.
- На старте и при возобновлении сверь рабочую копию, `HEAD`, PR в GitHub и Linear по `worker-contract.md`; новый коммит делает старые доказательства недействительными.
- Старт проверяй через `gate.mjs start --request <file>`. Прямой старт сразу переходит к реализации; `gate-ack` пишется только по старому заданию с явными `gates`.
- Чини классы ошибок без расползания объёма; круги ревью следуют `<корень>/references/review-admission.md`.

## Порядок работы

1. **Реализация (`mono:implementation`)**: напиши код, прогони целевые проверки и отметь непроверенные места, опубликуй отчёт в `reports/<ISSUE-KEY>-mono-deliver.json` через `delivery-state.mjs publish` (`phase: "code"`, `sequence: 1`) и оставь комментарий в Linear. Сломанную работу дальше не передавай.

**Круг ревью** (обязателен перед `mono:ship` и автослиянием):

2. **Проверка и коммит**: прогони целевую проверку или выбранный сценарий на текущем diff и закоммить изменения.
3. **Черновик PR**: открой или обнови черновик PR командой `scripts/ship-pr.mjs open` (или `push`).
4. **Запрос круга ревью**: запиши `reports/<ISSUE>-round-a<N>.json` для ролей [role:code-review](<корень>/references/model-policy.md#roles) и [role:code-review-checker](<корень>/references/model-policy.md#roles) (при `ciVerification` передавай `workerVerification` только на запасном пути `fallback`).
5. **Ожидание результата**: дождись ответа коллектора одной прямой командой `delivery-state.mjs wait-round`.
6. **Подтверждение квитанции**: проверь квитанцию командой `gate.mjs preflight` (`collect: false`) на точном `HEAD`. Лимит: 2 строгих круга + 1 перепроверка `recheck-only`, остаток уходит в одну задачу Triage; ручной сертификат в Linear не нужен.

**Доведение PR (`mono:ship`)**:

7. **Выход PR**: получив чистую квитанцию ревью на `HEAD`, одним вызовом `ship-pr.mjs ready --preflight <file>` выведи PR из черновика, проверь защиту ветки и свежие проверки `HEAD` и обнови тот же `reports/<ISSUE-KEY>-mono-deliver.json` через `delivery-state.mjs publish` (`phase: "ship"`, `status: "green"`, `prReport` из ответа; при `ship: "pending"` дождись зелёного CI и повтори).

## Результат

- Сохраняй контекст между фазами; итоговый отчёт исполнителя включает фактические пункты проверки.
- Исходы шага: `ready`, `blocked`, `drift-candidate`, `needs-human`.
- При ручном запуске без оркестратора примени записи своей задачи из `linear-sync.mjs pending --root <orchestrator-root>` (или из выведенной строки `linear-sync:`, если корня нет) через Linear MCP и подтверди через `linear-sync.mjs ack --root <orchestrator-root>`.
