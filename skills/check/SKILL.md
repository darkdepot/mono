---
name: check
description: Используй mono:check, чтобы проверить реальные недостающие входы для этапа, пакета, ремонта или выпуска. Только отчёт, артефакты не меняет.
---

# Mono Check

Добровольная проверка реальных недостающих входов по свежему Linear и GitHub, не обязательный шлюз перед записью или стартом. Ничего не меняет (находки качества пишет `mono:review`). Пути: `references/...` рядом, `<корень>` = `../..`.

Прочитай сразу:
1. `<корень>/references/readiness-gates.md`
2. `<корень>/templates/check-output.md`

Прочитай, когда:
- `references/before-work.md` — режимы `idea`, `discovery`, `design`, `tech`, `handoff`, `repair`.
- `references/delivery.md` — режимы `delivery`, `issue`, `pre-ship`, `project-config`.
- `<корень>/references/execution-quality.md` — проверяемое включает diff или реализацию.
- `<корень>/references/human-friendly-output.md` — вердикт видит человек.
- `<корень>/references/artifact-rules.md` — проверяемое включает тело артефакта Linear.
- `<корень>/references/repair-machine.md` — режим `repair`.

Режимы:

- `idea`
- `discovery`
- `tech`
- `delivery`
- `issue`
- `handoff`
- `design`
- `pre-ship`
- `project-config`
- `repair`

## Правила и отчёт

- Проверяй свежие Linear/GitHub (`project-config` — конфиг продукта). Форму документа суди по смыслу, не по написанию заголовка. FAIL, когда у документа
  чужая ответственность (PRD придумывает КАК, Tech Spec — ЧТО, задача копирует PRD/Spec целиком, проект стал панелью процесса) или не хватает обязательного входа.
- Задачи реализации исключают `Этап`; отсутствие добровольного `mono:review`, второго мнения или апдейта проекта не делает пакет `FAIL`.
- Отчёт по `<корень>/templates/check-output.md`: режим, статус (`PASS` | `FAIL` | `BLOCKED`), короткий смысл по-русски и граница «проверено / не проверено».
