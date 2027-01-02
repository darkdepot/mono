# Среда работы Mono

Mono работает на Mac в Linear Workbench: шаги скиллов действуют как написаны, а подробности видимых сессий и названия инструментов Workbench собраны в [references/workbench.md](workbench.md). Отдельного выбора места проекта нет.

## Граница между правилами этапов и средой

- Правила этапов не называют инструменты Workbench — они живут только здесь и в [references/workbench.md](workbench.md).
- Исполнителю и ревьюеру в видимой сессии [references/workbench.md](workbench.md) читать не нужно: `workbench.mjs host`, `workbench-install.mjs` и `workbench.mjs product` они не запускают (их один раз делает сессия оркестратора), в `~/.claude*/agents` не пишут и работают только через встроенный сервер Linear без дублей (в Claude `mcp__linear__`, в Antigravity `linear`).
- Сессия оркестратора, сессии проектов, этапов и QA берут команды и названия инструментов Workbench из [references/workbench.md](workbench.md); помощник этапа, `before`/`after` и помощник QA бывают только в чате Claude.
- Вне Workbench скиллы работают по обычным правилам хоста; кодом среду работы не угадывают.
