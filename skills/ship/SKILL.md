---
name: ship
description: >-
  Выход PR из черновика до зелёного итога по фактам PR и требованиям защиты ветки хоста,
  без второго допуска, ожидания Greptile и ручного сертификата. Вливание в mono:deploy.
---

# Mono Ship

Ведёшь PR от черновика до зелёного; `<корень>` = `../..`.
[Посадка](<корень>/references/landing.md).

Не вливаешь, не выкладываешь, не закрываешь задачу.

Прочитай сразу:
- `<корень>/references/ship-feedback-loop.md`;
- `<корень>/templates/ship-output.md`.
Прочитай, когда:
- `AGENTS.md`: на входе;
- `<корень>/references/worker-contract.md`: диспатч, отчёт, записи в Linear;
- `<корень>/references/contracts/prd.md`: дрейф против PRD;
- `<корень>/references/contracts/tech-spec.md`: дрейф против Tech Spec;
- `<корень>/templates/pr-body.md`: описание PR;
- `<корень>/references/issue-only-lane.md`: `lifecycle_state_entity=issue`;
- `<корень>/skills/preflight/SKILL.md`: запрошен локальный прогон или ручное ревью перед PR;
- `<корень>/templates/ship-status-ux.md`: статус человеку в разговоре.

## Порядок

1. Проверь фактический diff, результат целевой проверки и статус PR на текущем `HEAD`.
   Preflight и квитанция сборщика не обязательны; если ревью было запрошено отдельно,
   передай `--preflight` в `ship-pr.mjs` и `gate.mjs ship` (жёсткий лимит: 2 строгих
   круга + 1 перепроверка правок, остальное и всё новое — в одну задачу Triage).
2. Обнови описание PR для людей через `scripts/ship-pr.mjs body` (при необходимости).
3. Переведи PR из черновика: `scripts/ship-pr.mjs ready --repo <R> --pr <N> --head <SHA>`
   (с опциональным `--preflight`). Готовность не ждёт Greptile, не держит сетевую
   блокировку PR и не запускает второй цикл опроса проверок — берётся последнее событие
   для `HEAD`. Переведи задачу в In Review, если ещё не там.
4. Сверь состояние PR и требования защиты ветки хоста одним проходом `gate.mjs ship`
   (без повторного `mono:review pre-ship`, `mono:check pre-ship`, паузы тишины и ожидания
   необязательных ботов). Замечания, уже пришедшие в PR, показываются в PR.
5. Сформируй итог Ship прямо из PR (`scripts/ship-pr.mjs report --repo <R> --pr <N>`)
   без ручного сертификата и повторной записи в Linear.

Тема коммита: суть правки на `languages.repo`, без «review round N».
blocked / needs-human: остановись с точным вопросом владельцу.

Next: mono:deploy
