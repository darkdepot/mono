# PRD Template

Use Russian for Linear PRD content.

Default sections:

```markdown
## Кратко

<что изменится для пользователя, без кодов>
Размер: небольшой | средний | большой; признак: <что определило размер>

## Акторы

## Проблема

## Текущий процесс

## Целевой процесс

## Сценарии

## Требования

- R1. <до трёх предложений>

## Примеры приемки

## Что должна доказать проверка

## Критерии успеха

Что не должно ухудшиться; когда смотрим.

## Что не входит в MVP

## Допущения

Главное первым.

## Что решили по неизвестным Research

Н<n> <словами>: <решение>.

## Открытые вопросы

Кто решает.

## Связи

«Исследование»; задача этапа.
```

Rules:

Apply `references/contracts/prd.md`; omit irrelevant sections. Stable A/F/R/AE IDs open lines; prose uses words, not codes; conditions go to examples, sources to «Откуда:» and «Связи». PRD-lite: 1-3 bullets. Actor: `A1. <кто>: <контекст/боль>`. Observable requirements, or structural with reason. Acceptance: `- AE1 (безопасное сохранение). Покрывает R1, R2. Дано ..., когда ..., тогда ...`. Proof intent excludes commands/paths/test names/HOW. Leave HOW to Tech Spec. Size: chosen solution only, up to 15 KB, 10 R, 4 AE.
