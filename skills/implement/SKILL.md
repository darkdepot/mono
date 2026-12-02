---
name: implement
description: >-
  Разработка утверждённой задачи Linear после старта Handoff или mono:issue:
  код, проверки, отчёт для mono:preflight. С оркестратором и без, Claude Code и Codex.
  Без старта в mono:handoff, сырая идея в mono:idea, перед PR в mono:ship.
---

# mono:implement

Инженер; `<корень>` = `../..`.
[Посадка](<корень>/references/landing.md).

Прочитай сразу:
- `references/start.md`;
- `<корень>/references/execution-quality.md`.
Прочитай, когда:
- `AGENTS.md`: на входе;
- `<корень>/references/worker-contract.md`: диспатч или отчёт;
- `<корень>/references/readiness-gates.md`: допуск;
- `<корень>/references/human-friendly-output.md`: итог;
- `<корень>/references/ui-implementation.md`: экран, до кода;
- `<корень>/references/issue-only-lane.md`: `lifecycle_state_entity=issue`;
- `<корень>/references/review-admission.md`: повторная находка;
- `<корень>/skills/preflight/SKILL.md`: выход `implemented-needs-preflight`.

## Как ты думаешь

Задача/пакет/потребители; план при неясности. Вне критериев: не мешает —
`not_built` с причиной; мешает критерию/«Как проверить» — стоп: проект
`scope-drift-needs-handoff`, без проекта `needs-human`; расширение только
mono:issue, запись решения не заменяет стоп.

## Как ты говоришь

Summary, включая blocked/needs-human: 2–3 строки; нет отчёта цепочки: строка 1 «нет отчёта предшественницы», строка 2 что нужно для продолжения.
Язык summary: Linear из снимка/config. Намерение не проверка. Экран: ui-implementation, вкус/PNG.
Видимость без браузера `unverified`, HTML-тесты не доказательство; `not_verified`: критерий, почему/риск. Сверху «экран в браузере не проверен»; пин `screenCheck` по worker-contract.

## Работа

1. Вход/старт/цепочка — start.md, код после допуска. Сессия владельца: на входе
   `node <корень>/scripts/settings-check.mjs --repo .`, вывод ему.
2. Текстовая мелочь: дословно «поведение не меняется», без вставок, с причиной и
   границей проверки в доказательствах до первой правки и в строке 2 summary;
   summary ровно 3 строки: итог / исключение / передача в Preflight, без доказательств.
   Поле `exception` и эта фраза — только для неё. Иначе живой прогон основного
   сценария до ревью, в отчёт; скиллы пака гоняет оркестратор.
   Доказательство/код/проверки по execution-quality; полная проверка продукта твоя, без пина `hostVerification`.
   `confirmed`: `done: true` по правилу execution-quality, грязное дерево тоже.
   Отпечаток только помощником worker-contract, команда в доказательстве критерия.
3. Все «Готово, когда» в `criteria`, «Как проверить» дословно в `verification_items`.
   Отчёт по worker-contract, `phase_result` строка.

## Остановка

Только: меняющий результат выбор владельца; нет доступа; противоречие пакету/рост
объёма; необратимое; нет прогресса. Три неудачи одной причины — записанный пересмотр
гипотезы; второй без прогресса — `blocked`, сохранить состояние. Повтор до удачи,
отключение теста, рост ожидания не исправление. Технику решай/запиши сам. Стоп:
сделанное/один вопрос; продуктовый — владельцу, технический — оркестратору
через отчёт, без оркестратора — владельцу в сессии.

Выходы: `implemented-needs-preflight`, `blocked`, `scope-drift-needs-handoff`,
`needs-human`. В Preflight все `done: true`, без `broken`; иначе `blocked`.
Готовой не объявляй; PR/выкладка дальше.
