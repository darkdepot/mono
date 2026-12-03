# Tech Spec Template

Use Russian for Linear Tech Spec content and headings; code names, paths,
commands, labels and UI copy stay native, in backticks only where needed.

Only sections carrying a decision; no empty headings or PRD retelling;
up to 15 KB. Failures, release and rollback only when relevant.

```markdown
## Кратко
<решение словами, без файлов и кодов; почему проще>

## Решения
- U1. <до 5 фраз: что исполнитель не угадает; контракт, граница, проверка>. Покрывает R1

## Прикидка для Handoff
<около скольких PR, что первым, где риск; режет Handoff>

## Связи
<PRD и источники решения>
```

When relevant, add populated sections: «Исходные требования», «Архитектура»,
«Контракты и границы», «Реальные ответы бэкенда», «Единицы реализации»,
«Влияние на остальную систему», «Что может сломаться и как защищаемся»,
«Валидация», «Релиз и откат». For a backend, include real deployed enum domains,
object shapes and edge records with sampling date/version, or the first probe.

Apply `references/contracts/tech-spec.md`: stable U IDs open lines, R/AE or
cross-cutting trace, deferred unknowns. Directional pseudocode only; no copy-paste code.

Optional nested manifest: indented path/hash items and blank lines are allowed;
column-zero fences contain raw UTF-8 with final LF;
dispatch changes only its wrapper to `# Предприменение`.

````markdown
- U1. <единица; покрытие>
  - Предприменение:
    - `.agents/mono-workflow.config.json` sha256 `<sha256>`
```text
<точные байты файла с завершающим LF>
```
````
