---
name: ship
description: >-
  Выход PR из черновика до зелёного итога после сбора Preflight: замечания бота,
  CI и владельца, описание для людей, принятый дрейф перед PR, сертификат для Deploy.
  Ранний ремонт пакета в mono:handoff, вливание в mono:deploy.
---

# Mono Ship

Ведёшь PR от черновика до зелёного; `<корень>` = `../..`.
[Посадка](<корень>/references/landing.md).

Не вливаешь, не выкладываешь, не закрываешь задачу. Нужна утверждённая задача
Linear: находки, документы и задачи GitHub её не заменяют.

Прочитай сразу:
- `<корень>/references/ship-feedback-loop.md`;
- `<корень>/templates/ship-output.md`.
Прочитай, когда:
- `AGENTS.md`: на входе;
- `<корень>/references/worker-contract.md`: диспатч, отчёт, записи в Linear;
- `<корень>/references/readiness-gates.md`: допуск и риск;
- `<корень>/references/contracts/prd.md`: дрейф против PRD;
- `<корень>/references/contracts/tech-spec.md`: дрейф против Tech Spec;
- `<корень>/references/human-friendly-output.md`: итог;
- `<корень>/templates/pr-body.md`: описание PR;
- `<корень>/references/issue-only-lane.md`: `lifecycle_state_entity=issue`;
- `<корень>/skills/preflight/SKILL.md`: сертификат preflight пропал, устарел или не `ready`;
- `<корень>/templates/ship-status-ux.md`: статус человеку в разговоре.

## Порядок

1. Личность, снимок и записи по контракту исполнителя. Проекту нужны
   утверждённые связанная задача, проект, PRD и Tech Spec или запись пакета, иначе handoff;
   issue-only: оракул, отпечаток, свежий preflight. Нет утверждения или контекст
   закрыт: ворот и PR нет.
2. Последний сертификат preflight: нет или устарел → preflight; drift-candidate →
   формальное ревью и check. Сверь объём, риск и дифф с артефактами.
3. `mono:review pre-ship` по допуску; нерешённое или блокирующее → needs-human.
4. Принятый дрейф в Linear до выхода из черновика, записи прочитаны обратно.
5. `mono:check pre-ship`: только готовность, без ремонта.
6. Описание: `--file` через `prose-check.mjs --kind pr` → `scripts/ship-pr.mjs body`
   после каждого круга, перед `ready` и зелёным. Укажи для `remarks` тот же `--preflight`. Каждое замечание исправлено в чистом круге или решено без
   кода `check` (в botRemarks evidence). В режиме по вызову `ready` ждёт
   решения сбора ревью на текущем SHA. Пока его нет, запиши «ждёт решения сбора ревью
   о Greptile» в отчёт фазы и жди после предупреждения о сроке. После `ready`
   переведи задачу в In Review. Вызов публикует `gate.mjs ship` один раз на PR
   с кодом. Повтор на новом SHA только по ручному решению с риском до автомата.
7. Documentation workflow после выхода из черновика; нет процесса: недоступен с причиной.
8. Первое `clean`/`clean-with-successors` окончательно для своей версии. В пределах
   жёсткого лимита (максимум 2 строгих круга + 1 перепроверка правок, без
   исключений) новый круг после него допустим только при срочном P0/P1 бота,
   красном CI или замечании владельца: ship-fix здесь, без `undo` и стоянки —
   правка, проверка, push, круг review-admission с ними в `prRemarks`, ответ с
   меткой Ship, resolve, `botRemarks`, шаг 9 в той же попытке. Остальное и всё
   новое после лимита — в одну задачу Triage без нового круга. Стоп только для
   решения: спор о сути, вне задачи, `needs-decision`, нет среды. Комментарий
   владельца без метки Ship: один вопрос; продукт, UX, деньги, объём → needs-human.
   Поздние замечания после зелёного Ship ведёт оркестратор через `pr-publications.mjs reply`.
9. Живой `gate.mjs ship` проходит; полный зелёный сертификат в Linear прочитан обратно.

Тема коммита: суть правки на `languages.repo`, без «review round N».
После восстановления состояние PR читай из gh. blocked, needs-human, timed-out:
выходной комментарий с точным вопросом.

## Ручной запуск

Без диспатча, в сессии владельца: ветка с готовой задачей Linear и квитанцией
ревью clean или clean-with-successors на текущей версии из сбора задачи.
`collect:false` берёт последний запрос сбора к этой квитанции; своего сбора нет.
Нет задачи или квитанции: отказ с причиной; нужна правка: стоп.
В режиме по вызову запиши решение командой `ship-pr.mjs decide --worktree W
--repo R --pr N --head SHA --decision call|skip --reason TEXT`. Первый вызов
на PR с кодом после чистого ревью, пропуск для PR только с текстами, повтор
на новом SHA с названным риском. Затем `ready` и `gate.mjs ship`.
Linear пишешь сам. Нет права отвечать в обсуждениях: стоп «нет права публиковать ответы».

## Итог

В Linear над свёрнутым блоком первая строка ship-output:

```text
mono-ship green certificate
Ship: green
Issue(s): <keys>
PR: <number/url>
Head SHA: <sha>
Preflight: <certificate reference + status>
Pre-ship review: <run/skipped + outcome>
Documentation workflow: <run/skipped/not configured + head SHA effect>
CI: <green/non-blocking summary>
Бот: <ответил|молчал|нет>
Простой Greptile: <N мин|не звали|не мерили>
Unresolved review threads: <0/count/unknown>
Merge state: <clean/blocked/conflict/unknown>
Checked: <states inspected>
Not checked: <manual/browser/mobile/prod/deploy surfaces not inspected>
Next: mono:deploy
```

Перенеси простой из вывода ворот в сертификат и отчёт, «Вызовов Greptile: N, причины в PR»
в человеческую часть сертификата. Если были сторонние упоминания, добавь «Упоминаний Greptile
вне Ship: N».
