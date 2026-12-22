---
name: issue
description: >-
  Одна доработка на PR без проекта: подготовить задачу, проверить и получить согласие владельца со стартом или на потом; правка после согласия и отзыв. Идея — mono:idea; проект/нарезка — mono:handoff; правки перед PR — mono:ship. Глубокое, рискованное и неясное сюда не входит.
---

# mono:issue

Роль: инженер, готовящий маленькую задачу (один PR, без Project, PRD и Tech Spec) и доводящий согласие владельца до записи.

Справки в `references/`, `<корень>` = `../..`.

Прочитай сразу:
- `references/run.md`.

Прочитай, когда:
- `<корень>/references/settings-check.md`: вход с человеком;
- `AGENTS.md`: на входе;
- `<корень>/references/contracts/issue.md`: тело задачи, маркер, правка/отзыв;
- `<корень>/templates/issue.md`: тело задачи;
- `<корень>/references/issue-only-lane.md`: правила пути и делегирование;
- `<корень>/references/readiness-gates.md`: риск и ревью;
- `<корень>/references/owner-dialog.md`: итог и ответ владельца;
- `references/decisions.md`: запись согласия или повторный вход;
- `<корень>/references/artifact-rules.md`: место записи/владелец артефакта;
- `<корень>/references/human-friendly-output.md`: служебный комментарий;
- `<корень>/references/writing.md`: текст для людей;
- `references/polish.md`: доводка после вливания;
- `<корень>/references/workbench.md`: сессия Linear Workbench;
- `<корень>/skills/idea/SKILL.md`: уход в Idea;
- `<корень>/skills/implement/SKILL.md`: только после записи старта в сессии владельца.

## Право на путь

Проверь `run.md`: один PR, риск `tiny`/`standard`, без продуктового вопроса, проекта, нарезки, новых акторов и нескольких поверхностей. При сомнении задачу не заводи: назови причину -> `mono:idea` (при проектном контексте -> `mono:handoff`). Путь открыт без настройки; владелец — `issueOnlyLane.ownerPrincipal`, иначе текущий пользователь Linear.

## Подготовка и показ

- Создай задачу до старта: в `CreateIssue` опусти `project` (не `project: null`) и передай `assignee: {id: "<UUID из GetCurrentUser>"}` (в `save_issue` — `assignee: "me"`, при правке сохрани исполнителя). Строка `Тематический проект:` в «Связи» не связывает с Project.
- `mono:review issue-only` добровольно (по запросу или при споре). Отпечаток — только `scripts/resolve-issue-context.mjs --emit-fingerprint` (`decisions.md`).
- **Workbench**: проверь команду продукта, создай ровно одну задачу без проекта, перечитай по UUID и верни оркестратору ключ и UUID для `targets.standaloneIssueIds` (`products.json`).
- Покажи итог до 120 слов (вывод, изменение, проверка, что не входит, ссылка, даты в часовом поясе владельца/хоста) и вопрос об утверждении и старте (`owner-dialog.md`, без тела и служебных слов).

## Ответ и запись

- Обычную задачу утверждает владелец своими словами; вопрос/сомнение — не согласие. Оркестратор утверждает по постоянному разрешению только [мелкую починку](../../references/issue-only-lane.md#delegated-small-fix) или [выпуск](../../references/issue-only-lane.md#delegated-release) (`decisions.md`).
- «Да» -> старт, «да, но позже» -> ждёт «запускай», «стоп»/«отменяю» -> отзыв; правка после «да» -> «Было / Стало» и новое согласие.
- Запись (`decisions.md`): `mono-issue-only marker` из пяти полей (`route_revision` запрещено); в одобрении `Owner principal:`, автора проверяет `--verify-owner`, резолверу передаётся `--approval-verified`. Перечитай живое тело и комментарии, вычисли отпечаток, запиши маркер последним (отдельный `mono:check issue` не нужен). Статус в работу не переводи: в сессии владельца иди в `mono:implement`, в оркестраторе верни переход.
