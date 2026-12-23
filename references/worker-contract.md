# Договор исполнителя

[Правила слияния и релиза](landing.md).

## Режим AFK

Работай только со своей задачей, веткой и рабочей копией. Не меняй ветку, не запускай подотчётных исполнителей, не управляй сессиями, не правь чужие задачи и состояние оркестратора (`workers.json`, `ledger.md`, `control.json`, `dispatch/`, `consumed/`, `logs/`, чужие отчёты). На чтение открыты только свой `consumed/<KEY>-gate-ack-a<N>.json`, закреплённый `snapshot/design.json` и `snapshot/design/*.{png,json}`. Не коммить секреты и `.orchestrator/`; вместо вопросов пиши рекомендацию в отчёт и останавливайся. Перед любой остановкой (кроме пройденной паузы старого ack) пиши отчёт. Снимок диспатча заменяет чтение Linear, правила из скилла, факты из задания; одобренный Linear главнее черновиков, домашний каталог не сканируй, без входов паркуй `blocked`.

## Проверка идентичности пака

На старте и возобновлении сверь пины пака (код 0 и `pack-state: identity verified`, иначе `blocked`; [совместимость](install.md#compatibility)) из закреплённого пака, значения в одинарных кавычках, добавь `--source-commit`, если передан:

```bash
node '<pack-root>/scripts/verify-pack-state.mjs' identity \
  --pack-root '<pack-root>' --pack-version '<dispatch packVersion>' \
  --surface-revision '<dispatch surfaceRevision>'
```

## Предприменённые файлы

Файлы предприменения (`git show <sha>`) оставляй как пришли. При расхождении: `blocked` с байтами замены; владелец артефакта (`mono:handoff` / `mono:issue`) чинит и делает новый диспатч, не возобновление.

## Прямой старт

`handshake: direct` начинает код сразу после проверки пака и `gate.mjs start`. При старых непустых `gates` пиши `reports/<ISSUE-KEY>-gate-ack-a<N>.json` (запасной `<worktree>/.orchestrator/`, не оба) и следуй `wait`/`resume`.

## Песочница и сеть

Сеть включена; на запись открыты рабочая копия, каталог Git и `<root>/reports` (скопируй в `capsule.writable_roots`). До первого запроса круга ревью не делай `push` и PR; черновик и пуши идут через `scripts/ship-pr.mjs open|push` после проверки секретов. При отказе записи в `<root>/reports` пиши тот же незакоммиченный JSON в `<worktree>/.orchestrator/`.

## Проба PR в Claude

Архив: `scripts/fixtures/claude-pr-replies/` (`2.1.316`, пак `0.42.0`). При отказе Bash повтори чистую команду; повторный отказ: остановка с причиной. Для PR вызывай голый `gh api`; повторный отказ: стоп «нет права публиковать ответы», не `green`.

## Контекстный шов

До проверок цикла зафиксируй снимок задачи, маркер, конфиг, метку, согласие и отпечаток (не угадывай путь и оракул). Для `issue-only` требуется `approval_status=approved-fresh` и совпадение отпечатков. Старт проекта требует `by=owner` («Согласие наперёд:» тоже годится) либо делегированный `by=orchestrator` с причиной по `PC-016`/`PC-019` (не «до Handoff»); одни документы старт не дают.

## Записи в Linear

Исполнитель единственный пишет свою задачу в Linear MCP (`PostComment`/`EditComment`/`UpdateIssue`) с обратным чтением (`RetrieveEntities` с `selectByType.Issue.{identifier,url,status,comments}`). Оркестратор пишет старые старты, «Изменение задачи», «Живой прогон: …» и подтверждения QA. Сразу после старта сделай одно чтение Linear (сбой -> `blocked`); перед записью проверь существующее, пиши только недостающее, комментарий реализации бери дословно из `delivery-state.mjs comment --report <файл>`, при парковке оставь комментарий. Машинный блок ставь в `>>> **Для агента**` внизу; маркеры читай из последнего комментария с маркером.

## Отчёты доставки и капсула

Фазовые отчёты (`code|preflight|ship`) пиши через `delivery-state.mjs` в `reports/<ISSUE-KEY>-phase-<phase>.json` (или `.orchestrator/`) с растущим `sequence`, `kind: "phase"`, `head`, `phase_result` и совпадающей `capsule`. При возобновлении сохраняй сделанное и чужие правки без `git reset` и повтора записей; по «Изменению задачи» поправь и запроси круг.

`evidenceRoot` (`~/.mono-agent-workflow/evidence/<product>/`) вне прав записи исполнителя: коллектор запускает `collect:true`, исполнитель `collect:false`. При коде 2 запиши `{"issue","attempt","request":<publishRequest>}` в `reports/<ISSUE-KEY>-round-a<N>.json` (`preflight-collect:<head>:<n>`) и один раз запусти на переднем плане `delivery-state.mjs wait-round --request <файл>` (так же одиночно `ship-pr.mjs ready`: Codex с пустым stdin и 30m, Claude чистым Bash, agy ждёт уведомления; таймаут `evidenceLimitSec+waitSec` или смерть коллектора >60 с). Затем подтверди `collect:false`. Прогоняй проверку сам, если нет `hostVerification`/`ciVerification` (при одном `ciVerification` передавай `workerVerification` только после отказа по `fallback`). На Ship `gate.mjs ship` идёт одним проходом; до Ship и автослияния подтверди квитанцию ревью на точном `head`.

## Доказательства на выходе из реализации

Любой выход из реализации включает `criteria`, `summary` (2–3 строки про продукт), `not_built`, `not_verified`, `phase_result`. После допуска `capture-criteria` замораживает «Готово, когда:» в `reports/<KEY>-criteria-a<N>.json` (порядок и текст неизменны). Для каждого пункта: `done`, `outcome` (`confirmed`|`unverified`|`broken`), `proof`, `result`, `head` (40 hex), `worktree_fingerprint` (64 hex от `node <pack-root>/scripts/worktree-fingerprint.mjs --worktree <worktree> --delivery-root <delivery-root>`).

- `not_verified`: запись `[{what, why, risk}]` на каждый `unverified` (`broken` никогда не `unverified`). Экран без браузера: «экран в браузере не проверен»; при `screenCheck` в `why` пиши «сверка экранов на хосте».
- Текстовая мелочь без смены поведения: 3 строки `summary` с дословным «поведение не меняется», причиной и границей проверки.
- `environment_problems`: однострочные `{what, impact, workaround}` (не меняют вердикт).
- `implemented-needs-preflight`: все `done: true` и нет `broken`; иначе `blocked`. Пустой `criteria` допустим только при `pre_capture_stop` (`capture-refused`/`start-refused`); критерии не выдумывай.

## Отчёт исполнителя

Путь: `~/.mono-agent-workflow/orchestrator/<product>/reports/<ISSUE-KEY>-mono-deliver.json` (запасной `<worktree>/.orchestrator/<ISSUE-KEY>-mono-deliver.json`).

```json
{
  "issue": "<ISSUE-KEY>", "stage": "mono-deliver", "attempt": 1,
  "status": "<green | parked>", "reason": "<parked reason|null if green>",
  "text": "<result/proof/next/owner>", "packVersion": "<pin>",
  "sourceCommit": "<pin, omit if absent>", "surfaceRevision": <repeat the dispatch pin, integer>,
  "branch": "<branch>",
  "head": "<sha>",
  "phase_result": "<result>",
  "summary": "<lines>",
  "criteria": [{"criterion": "<text>", "done": true, "outcome": "confirmed", "proof": "<proof>", "result": "<result>", "head": "<sha>", "worktree_fingerprint": "<sha256>"}],
  "not_built": [], "not_verified": [], "changed_files": [],
  "environment_problems": [{"what": "<event>", "impact": "<effect>", "workaround": "<workaround>"}],
  "tests": {"run": "<cmd>", "result": "<result>"},
  "verification_items": [{"item": "<item>", "status": "pass | deferred | not-run", "evidence": "<reason/owner>"}],
  "question": "<str|null>", "recommendation": "<str|null>", "linear_mutations_pending": [],
  "capsule": {"phase": "<code | preflight | ship>", "head": "<sha>", "open_queue": [], "decisions": [], "writable_roots": ["<grant>"]},
  "certificate": "<str|null>", "notes": "<str|null>", "next": "<mono:deploy|owner>"
}
```

Причины `reason`: `blocked`, `needs-decision`, `needs-human`, `drift-candidate`, `timed-out`, `scope-drift-needs-handoff`, `write-unconfirmed`, `evidence-limit`. Пункты «Как проверить» переноси дословно в `verification_items` (`pass | deferred | not-run`; незапущенное не `pass`). Оркестратор паркует только за погибшего исполнителя.
