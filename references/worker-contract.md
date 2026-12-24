# Договор исполнителя

[Правила слияния и релиза](landing.md).

## Режим AFK

Работай только со своей задачей, веткой и рабочей копией. Не меняй ветку, не запускай подотчётных исполнителей, не управляй сессиями, не правь чужие задачи и состояние оркестратора (`workers.json`, `ledger.md`, `control.json`, `dispatch/`, `consumed/`, `logs/`, чужие отчёты). На чтение открыты только свой `consumed/<KEY>-gate-ack-a<N>.json`, закреплённый `snapshot/design.json`, `snapshot/design/*.{png,json}` и `snapshot/predecessors/*`. Не коммить секреты и `.orchestrator/`; вместо вопросов пиши рекомендацию в отчёт и останавливайся. Перед любой остановкой (кроме пройденной паузы старого ack) пиши отчёт. Снимок диспатча заменяет чтение Linear, правила из скилла, факты из задания; одобренный Linear главнее черновиков, домашний каталог не сканируй, без входов паркуй `blocked`.

## Проверка идентичности пака

На старте и возобновлении сверь пины пака (код 0 и `pack-state: identity verified`, иначе `blocked`; [совместимость](install.md#compatibility)) из закреплённого пака, значения в одинарных кавычках, добавь `--source-commit`, если передан:

```bash
node '<pack-root>/scripts/verify-pack-state.mjs' identity \
  --pack-root '<pack-root>' --pack-version '<dispatch packVersion>' \
  --surface-revision '<dispatch surfaceRevision>'
```

## Предприменённые файлы

На старте сверь файлы (`git show <sha>` из базового или предприменённого коммита) с путями, хешами задания и манифестом задачи; оставляй их как пришли. При расхождении: `blocked` с точными байтами замены; владелец артефакта (`mono:handoff` / `mono:issue`) чинит и делает новый диспатч, не возобновление.

## Прямой старт

`handshake: direct` начинает код сразу после проверки пака и `gate.mjs start`. При старых непустых `gates` пиши `reports/<ISSUE-KEY>-gate-ack-a<N>.json` (запасной `<worktree>/.orchestrator/`, не оба) и следуй `wait`/`resume`.

## Песочница и сеть

Сеть включена; на запись открыты рабочая копия, каталог Git и `<root>/reports` (скопируй абсолютными путями в `capsule.writable_roots`). Временные сборки и копии складывай только в `$TMPDIR`, не напрямую в `/tmp`; доказательства туда не клади. До подготовки первого круга ревью не делай `push` и PR. После проверки секретов и коммита открой или обнови черновик через `scripts/ship-pr.mjs open|push`, затем отправь первый запрос круга. При отказе записи в `<root>/reports` пиши тот же незакоммиченный JSON в `<worktree>/.orchestrator/`.

## Проба PR в Claude

Архив: `scripts/fixtures/claude-pr-replies/` (`2.1.316`, пак `0.42.0`). При отказе Bash повтори чистую команду; повторный отказ: остановка с причиной. Для PR вызывай голый `gh api`; повторный отказ: стоп «нет права публиковать ответы», не `green`.

## Контекстный шов

До проверок цикла зафиксируй снимок задачи, маркер, конфиг, метку, согласие и отпечаток (не угадывай путь и оракул). Для `issue-only` требуется `approval_status=approved-fresh`, совпадение отпечатков, владельца, допустимый риск и оракул; без документов проекта. Первый старт `issue-only` допускается из `triage`, `backlog` или `unstarted`. При продолжении и обратном чтении нужен настроенный `started`. Завершённую или отменённую задачу не запускай.

Старт проекта: согласие на идею (`mono-idea: approved`, `consent=start` или прежнее) через `mono-package: start ... by=idea` (либо прямое согласие идеи для короткого пакета), а также `by=owner`, `by=orchestrator` с причиной или `mono-forward: granted` («Согласие наперёд:»). Устаревшая или `legacy-migrate` идея требует нового согласия владельца; одни документы старт не дают ([PC-016/PC-019](contracts/project.md)).

## Записи в Linear

`In Progress` и `dueDate` при запуске ставит оркестратор; дальше исполнитель единственный пишет свою задачу в Linear MCP (`PostComment`/`EditComment`/`UpdateIssue`): статус подтверждай узким `RetrieveEntities` (`selectByType: {"Issue":{"status":true,"updatedAt":true}}`), комментарий по возвращённому `id` (или узкому окну), иначе `write-unconfirmed`. Оркестратор пишет старые старты, «Изменение задачи», «Живой прогон: …» и подтверждения QA. Сразу после старта сделай одно чтение Linear (сбой -> `blocked`); существующие записи проверяй только при возобновлении/повторе, не перед первой записью. Комментарий реализации бери из `delivery-state.mjs comment --report <файл>`, при парковке оставь комментарий. Машинный блок в `>>> **Для агента**` внизу; маркеры читай из последнего комментария с маркером.

## Отчёты доставки и капсула

На попытку пишется один отчёт в `reports/<ISSUE-KEY>-mono-deliver.json` (запасной `<worktree>/.orchestrator/<ISSUE-KEY>-mono-deliver.json`, не оба) через `delivery-state.mjs publish`. По фазам (`code` -> `preflight` -> `ship`) он пополняется с растущим `sequence` (>= 1), `kind: "phase"`, `head` (40 hex), `phase_result` и `capsule` (`phase`, `head`, `decisions: []`, непустые абсолютные `writable_roots`). При обновлении `publish` сам переносит прежние поля (`summary`, `criteria`, `not_built`, `not_verified`, `changed_files`, `tests`, `verification_items`, `branch`, `capsule`), так что на `preflight`/`ship` передавай только изменившиеся поля. Для `code` ставь `phase_result` (`implemented-needs-preflight`|`blocked`|`scope-drift-needs-handoff`|`needs-human`|`in-progress`), для `preflight`: `ready`, `drift-candidate`, `blocked` или `needs-human`, для зелёного `ship`: `status: "green"`, `phase_result: "green"` и `prReport` от `ship-pr.mjs ready` (или `gate.mjs ship`). `linear_mutations_pending` и `capsule.open_queue` всегда `[]`, старые поля `review_dispositions`, `behaviour_matrices`, `checkpoint`, `progress_claim` запрещены. При возобновлении сохраняй сделанное и чужие правки без `git reset` и повтора записей; по «Изменению задачи» поправь и запроси круг. Принятый дрейф синхронизируй до `ready`, задачу переводи в `In Review` после `ready`.

`evidenceRoot` (`~/.mono-agent-workflow/evidence/<product>/`) вне прав записи исполнителя: коллектор запускает `collect:true`, исполнитель `collect:false`. При коде 2 запиши `{"issue","attempt","request":<publishRequest>}` в `reports/<ISSUE-KEY>-round-a<N>.json` (`preflight-collect:<head>:<n>`) и один раз запусти на переднем плане `delivery-state.mjs wait-round --request <файл>` (так же одиночно `ship-pr.mjs ready`: Codex с пустым stdin и 30m, Claude чистым Bash, agy ждёт уведомления; таймаут `evidenceLimitSec+waitSec` или смерть коллектора >60 с). Затем подтверди `collect:false`. Прогоняй проверку сам, если нет `hostVerification`/`ciVerification` (при одном `ciVerification` передавай `workerVerification` только после отказа по `fallback`). Выход из черновика, проверку Ship и сбор `prReport` делает один вызов `ship-pr.mjs ready --preflight <файл>`; до Ship и автослияния подтверди квитанцию ревью на точном `head`.

## Доказательства на выходе из реализации

Любой выход из реализации включает `criteria`, `summary` (2–3 строки про продукт), `not_built`, `not_verified`, `phase_result`. После допуска `capture-criteria` замораживает «Готово, когда:» в `<root>/reports/<KEY>-criteria-a<N>.json` (автономно в незакоммиченный `.orchestrator/`, порядок и текст неизменны). Для каждого пункта: `done` (boolean), `outcome` (`confirmed`|`unverified`|`broken`), `proof`, `result`, `head` (40 hex), `worktree_fingerprint` (64 hex от `node <pack-root>/scripts/worktree-fingerprint.mjs --worktree <worktree> --delivery-root <delivery-root>`). Для `confirmed` обязательны `done: true` и `item.head === report.head`.

- `not_built: [{what, reason}]`.
- `not_verified: [{what, why, risk}]`: для каждого `unverified` поле `what` дословно равно `criterion`. Реализовано без проверки: `done: true`, не закончено: `done: false`; `broken` никогда не `unverified`. Экран без браузера: «экран в браузере не проверен»; при `screenCheck` в `why` пиши «сверка экранов на хосте» (подтверждается только отчётом хоста на том же `head`).
- Текстовая мелочь без смены поведения: 3 строки `summary` с дословным «поведение не меняется», причиной и границей проверки.
- `environment_problems`: однострочные непустые `{what, impact, workaround}` (выводятся как «Среда: что случилось; чем мешало; как обошли»; битые записи предупреждают и не меняют вердикт).
- `implemented-needs-preflight`: все `done: true` и нет `broken`; иначе `blocked`.
- Пустой `criteria` допустим только при отказе до захвата критериев (`pre_capture_stop`): `pre_capture_stop` содержит `kind`, `command`, `exit`, `reason`. Для `capture-refused` добавь абсолютный `issue_file` и ставь `blocked`, для `start-refused` добавь `verdict` и ставь `blocked` или `needs-human` (`exit: 0` и `verdict: "pass"` отказом не считаются). Критерии не выдумывай.

## Отчёт исполнителя

Тот же `reports/<ISSUE-KEY>-mono-deliver.json` (запасной `<worktree>/.orchestrator/<ISSUE-KEY>-mono-deliver.json`):

```json
{
  "issue": "<ISSUE-KEY>", "stage": "mono-deliver", "attempt": 1,
  "phase": "<code | preflight | ship>", "sequence": 1, "kind": "phase",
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
  "prReport": {"repo": "<owner/repo>", "pr": 1, "url": "https://github.com/<owner>/<repo>/pull/1", "issue": "<ISSUE-KEY>", "head": "<sha>"},
  "notes": "<str|null>", "next": "<mono:deploy|owner>"
}
```

Причины `reason`: `blocked`, `needs-decision`, `needs-human`, `drift-candidate`, `timed-out`, `scope-drift-needs-handoff`, `write-unconfirmed`, `evidence-limit`. Пункты «Как проверить» переноси дословно в `verification_items` (`pass | deferred | not-run`; незапущенное не `pass`). Оркестратор паркует только за погибшего исполнителя.
