# Договор исполнителя

[Правила слияния и релиза](landing.md).

## Режим AFK

Работай только со своей задачей, веткой и рабочей копией. Не меняй ветку, не запускай подотчётных исполнителей, не управляй сессиями, не правь чужие задачи и состояние оркестратора (`ledger.md`, чужие отчёты и прежние read-only файлы `workers.json`, `control.json`, `dispatch/`, `consumed/`, `logs/`). Задачу, пакет и входы читай напрямую в Linear; утверждённые PNG и JSON дизайна читай из переданного `<root>/qa/<KEY>/design-snapshot/` (для уже начатых старых задач — из `snapshot/design.json`, `snapshot/design/*.{png,json}` и `snapshot/predecessors/*`). Не коммить секреты и `.orchestrator/`; вместо вопросов пиши рекомендацию в отчёт и останавливайся. Перед любой остановкой пиши отчёт. Одобренный Linear главнее черновиков, домашний каталог не сканируй, без входов паркуй `blocked`.

## Проверка идентичности пака

В прямых видимых сессиях папка пака закрепляется через `MONO_BOUND_PACK_ROOT`; если в задании явно переданы параметры совместимости ([совместимость](install.md#compatibility)), сверь их из закреплённого пака (код 0 и `pack-state: identity verified`, иначе `blocked`), добавив `--source-commit`, если передан:

```bash
node '<pack-root>/scripts/verify-pack-state.mjs' identity \
  --pack-root '<pack-root>' --pack-version '<dispatch packVersion>' \
  --surface-revision '<dispatch surfaceRevision>'
```

## Предприменённые файлы

На старте сверь файлы (`git show <sha>` из базового или предприменённого коммита) с путями, хешами задания и манифестом задачи; оставляй их как пришли. При расхождении: `blocked` с точными байтами замены; владелец артефакта (`mono:handoff` / `mono:idea`) чинит и открывает новую видимую сессию исполнителя, не продолжая старую.

## Прямой старт

Начинай код сразу после сверки задачи в Linear и проверки идентичности пака (если задана).

## Песочница и сеть

Сеть включена; на запись открыты рабочая копия и каталог Git. Крупное временное (сборки, скачанное и копии кода) складывай явным путём внутри папки сессии из `tmp=$(node '<pack-root>/scripts/session-temp.mjs')` (например `"$tmp/build"` или `mktemp -d "$tmp/work.XXXXXX"`; `TMPDIR` процесса не меняй, напрямую в `/tmp` не пиши и доказательства туда не клади) — после исчезновения рабочей копии Mono удалит эту папку сам. После проверки секретов и коммита открой черновой PR по `templates/pr-body.md` (`gh pr create --draft --body-file`). Коммиты и PR идут от имени владельца (автор из его настроек git), без подписей и соавторства агентов.

## Проба PR в Claude

Архив: `scripts/fixtures/claude-pr-replies/` (`2.1.316`, пак `0.42.0`). При отказе Bash повтори чистую команду; повторный отказ: остановка с причиной. Для PR вызывай голый `gh api`; повторный отказ: стоп «нет права публиковать ответы», не `green`.

## Контекстный шов

Новая задача без проекта стартует по строке согласия владельца (`Решение владельца: … Можно начинать.`) или `Решил сам: … Можно начинать.` (`skills/idea/references/task.md`), без документов проекта, маркера и отпечатка; отменённую или отозванную задачу не запускай. Для прежних задач со старым маркером сохраняется чтение по `skills/idea/references/task.md#прежние-задачи` (в старом локальном шве: `approval_status=approved-fresh`, совпадение отпечатков, владельца, допустимый риск и оракул; первый старт из `triage`, `backlog` или `unstarted`, продолжение в настроенном `started`). Завершённую или отменённую задачу не запускай.

Старт проекта: согласие на идею (`mono-idea: approved`, `consent=start` или прежнее) через `mono-package: start ... by=idea` (либо прямое согласие идеи для короткого пакета), а также `by=owner`, `by=orchestrator` с причиной или `mono-forward: granted` («Согласие наперёд:»). Устаревшая или `legacy-migrate` идея требует нового согласия владельца; одни документы старт не дают.

## Записи в Linear

В прямой видимой сессии статус и записи задачи в Linear ведёт сессия оркестратора; исполнитель в Linear ничего не пишет и возвращает итог сообщением. При самостоятельной работе без сессии оркестратора исполнитель пишет свою задачу в Linear MCP (`PostComment`/`EditComment`/`UpdateIssue`) и читает обратно (`RetrieveEntities`, `selectByType: {"Issue":{"status":true,"updatedAt":true}}`), иначе `write-unconfirmed`. Оркестратор пишет старты, «Изменение задачи», «Живой прогон: …» и подтверждения QA. Машинный блок в `>>> **Для агента**` внизу; маркеры читай из последнего комментария с маркером.

## Отчёты доставки и капсула

В прямой видимой сессии исполнитель передаёт итог сообщением сессии оркестратора (ссылка на черновой PR, полный `HEAD`, таблица критериев, решения и непроверенное); фоновый коллектор, `delivery-state.mjs` и `wait-round` удалены (MONO-1484, MONO-1485). При возобновлении сохраняй сделанное и чужие правки без `git reset` и повтора записей; по замечаниям ревью или QA правь в той же ветке. Принятый дрейф синхронизируй до вывода PR из черновика (`ship-pr.mjs ready` возвращает `prReport` и `status: "green"`). Старые файлы `reports/<ISSUE-KEY>-mono-deliver.json` остаются на диске только для чтения.

## Доказательства на выходе из реализации

Любой выход из реализации включает `criteria` по пунктам «Готово, когда:» из задачи Linear, `summary` (2–3 строки про продукт), `not_built`, `not_verified` и статус проверки. Для каждого пункта указывай: `done` (boolean), `outcome` (`confirmed`|`unverified`|`broken`), `proof`, `result`, `head` (40 hex). Для `confirmed` обязательны `done: true` и `item.head === report.head`.

- `not_built: [{what, reason}]`.
- `not_verified: [{what, why, risk}]`: для каждого `unverified` поле `what` дословно равно `criterion`. Реализовано без проверки: `done: true`, не закончено: `done: false`; `broken` никогда не `unverified`. Экран без браузера: «экран в браузере не проверен»; при `screenCheck` в `why` пиши «сверка экранов на хосте» (подтверждается только отчётом хоста на том же `head`).
- Текстовая мелочь без смены поведения: 3 строки `summary` с дословным «поведение не меняется», причиной и границей проверки.
- `environment_problems`: однострочные непустые `{what, impact, workaround}` (выводятся как «Среда: что случилось; чем мешало; как обошли»; битые записи предупреждают и не меняют вердикт).
- Критерии не выдумывай; при поломке или невыполненном критерии возвращай честный `blocked` с причиной.

## Отчёт исполнителя

В прямых видимых сессиях итог возвращается сообщением сессии оркестратора (формат ниже остаётся для чтения старых файлов `reports/<ISSUE-KEY>-mono-deliver.json` и `<worktree>/.orchestrator/<ISSUE-KEY>-mono-deliver.json`):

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

Причины `reason`: `blocked`, `needs-decision`, `needs-human`, `drift-candidate`, `timed-out`, `scope-drift-needs-handoff`, `write-unconfirmed`, `evidence-limit`. Пункты «Как проверить» переноси дословно в `verification_items` (`pass | deferred | not-run`; незапущенное не `pass`).
