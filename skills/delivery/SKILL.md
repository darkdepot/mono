---
name: delivery
description: >-
  Проводит одну утверждённую задачу Linear от реализации и ревью до зелёного PR в одной сессии исполнителя без слияния. Запускается при старте или возобновлении исполнителя доставки.
---

# mono:delivery

Полный цикл доставки одной утверждённой задачи Linear в одной сессии и одной рабочей копии: реализация, ревью и доведение PR до зелёного без слияния (`mono:deploy` ведёт управляющая сессия). Пути: `<корень>` = `../..`. [Правила слияния и релиза](<корень>/references/landing.md).

Прочитай сразу:
- `AGENTS.md`
- `<корень>/references/worker-contract.md`
- `<корень>/references/review-admission.md`

Прочитай, когда:
- `<корень>/references/places.md`: правила чата назвали место работы; найди его в списке и следуй справке.
- `<корень>/skills/implementation/SKILL.md`: фаза реализации кода.
- `<корень>/skills/ship/SKILL.md`: фаза доведения PR до зелёного.
- `<корень>/references/readiness-gates.md`: риск и допуск к шагам.
- `<корень>/references/issue-only-lane.md`: задача без проекта (`lifecycle_state_entity=issue`).
- `<корень>/references/human-friendly-output.md`: формат коротких строк человеку.

## Вход и границы

- Одна задача, одна сессия, одна рабочая копия; слияние и выкладка остаются вне сессии исполнителя.
- **Прямая видимая сессия (путь по умолчанию)**: задачу, «Что сделать», «Критерии приемки» и «Ревью-гейт» читай напрямую в Linear — отдельный снимок, реестр и `gate.mjs start` не нужны.
- **Уже начатый фоновый путь**: сверь рабочую копию, `HEAD`, PR и Linear по `worker-contract.md` и проверь старт через `gate.mjs start --request <file>`.
- Чини классы ошибок без расползания объёма; круги ревью следуют `<корень>/references/review-admission.md`.

## Порядок работы

**Прямая видимая сессия (путь по умолчанию)**:
- Реализуй задачу от свежего `origin/main` в своей ветке, прогони проверки из `AGENTS.md`, открой черновой PR со связью с задачей (`prose-check.mjs --kind pr`) и доведи проверки GitHub на `HEAD` до зелёных.
- Верни управляющей сессии сообщением ссылку на PR, полный `HEAD`, таблицу «критерий: статус: чем доказано», решения и непроверенное. Ревью, проверку и слияние запускает управляющая сессия; при замечаниях правь в той же ветке.

**Для уже начатых фоновых работ (реестр и коллектор)**:

1. **Реализация (`mono:implementation`)**: напиши код, прогони проверки, опубликуй отчёт в `reports/<ISSUE-KEY>-mono-deliver.json` (`delivery-state.mjs publish`, `phase: "code"`, `sequence: 1`) и комментарий в Linear.

**Круг ревью** (обязателен перед `mono:ship` и автослиянием):

2. **Проверка и коммит**: прогони целевую проверку и закоммить изменения.
3. **Черновик PR**: `scripts/ship-pr.mjs open` (или `push`); свои комментарии начинай с `<!-- mono:ship -->`.
4. **Запрос круга ревью**: запиши `reports/<ISSUE>-round-a<N>.json` для [role:code-review](<корень>/references/model-policy.md#roles) (при `ciVerification` передавай `workerVerification` только на `fallback`).
5. **Ожидание**: `delivery-state.mjs wait-round`.
6. **Квитанция**: `gate.mjs preflight` (`collect: false`) на точном `HEAD`.
7. **Выход PR (`mono:ship`)**: `ship-pr.mjs ready --preflight <file>` и `delivery-state.mjs publish` (`phase: "ship"`, `status: "green"`, `prReport`).

## Результат

- Итоговый ответ включает фактические пункты проверки; исходы: `ready`, `blocked`, `drift-candidate`, `needs-human`.
- При ручном фоновом запуске без оркестратора примени записи из `linear-sync.mjs pending` через Linear MCP и подтверди через `linear-sync.mjs ack`.
