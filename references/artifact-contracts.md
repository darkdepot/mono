# Договоры артефактов Linear

Оглавление четырёх ограниченных договоров артефактов Linear. Договор задаёт правила конкретного документа; общие правила процесса лежат в `references/`, шаблоны оформления в `templates/`.

- [project](contracts/project.md): проект (`PC-001`..`PC-019`; потребители: `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `mono:implementation`, `mono:orchestrator`, `scripts/lint-mono-artifacts.mjs`).
- [prd](contracts/prd.md): PRD (`PR-001`..`PR-032`; потребители: `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs`).
- [tech-spec](contracts/tech-spec.md): Tech Spec (`TS-001`..`TS-035`; потребители: `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs`).
- [issue](contracts/issue.md): задача (`IS-001`..`IS-034`; потребители: `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs`).

Идентификаторы правил (`PC-*`, `PR-*`, `TS-*`, `IS-*`) постоянные: новое правило получает новый номер, удалённый номер остаётся зарезервированным и не переиспользуется. Целостность всех четырёх файлов (SHA-256 отпечатки, отсутствие дублей и пропусков номеров, привязка к шаблонам и потребителям) проверяет `scripts/validate-workflow.mjs`.
