# Оркестрация: запуск исполнителей

Часть политики `mono:orchestrator`. Передавай только [задачи исполнения](<корень>/references/lifecycle.md#задачи-этапов) (не `Этап`).

## Основной путь: прямая видимая сессия

Управляющая сессия открывает исполнителя отдельной видимой сессией в своей рабочей копии (выбор модели, запуск, сообщения и архив — в `<корень>/references/workbench.md#видимые-сессии-ролей-основной-путь`). Реестр `workers.json`, снимок контекста, сторож и сборщик не создаются. При старте поставь задаче `In Progress` и `dueDate` в Linear.

- **Короткое задание исполнителю** (человеческий текст без отдельного снимка):
  - ссылка на задачу в Linear (тело задачи, «Прочитать сначала», «Что сделать», «Критерии приемки» и «Ревью-гейт» исполнитель читает в Linear сам) и на актуальную запись пакета, если есть;
  - если у задачи есть утверждённый макет — собери манифест и папку экранов командой `node '<корень>/scripts/orchestrator/qa.mjs' design-snapshot --root <root> --issue <KEY> --config <конфиг> --issue-file <файл задачи> --dump <папка дампа> --project-id <uuid проекта>` (для доводки без проекта — `--polish-of <KEY>`; для старых записей с `tool=page` сначала скачай PNG и JSON из комментария Linear в локальный архив и сверь `images` по `<корень>/skills/design/references/approval.md`) и передай исполнителю и QA путь `<root>/qa/<KEY>/design-snapshot/design.json` рядом с `<root>/qa/<KEY>/design-snapshot/design/` и пути правил вкуса (`~/.mono/design/owner-taste.md`, `~/.mono/design/<slug>/memory.md`; в репо PNG не копируются);
  - база (`origin/main`), имя ветки, черновой PR со связью с задачей и способ проверки (профильные тесты, команда проверки из `AGENTS.md`, зелёный CI, `prose-check` на текст PR);
  - границы: чего не трогать, запрет тестовых записей на боевом, без личных путей, секретов и подписей ИИ;
  - что вернуть сообщением: ссылку на PR, полный `HEAD`, таблицу «критерий: статус: чем доказано», принятые решения и непроверенные места.
- **Возобновление, переключение модели, открытый PR и архив**: перед запуском нового исполнителя получи все открытые PR (`gh pr list --state open --limit 500 --json number,title,headRefName` — без `--limit` отдаются только 30) и сверь ключ отдельным словом без учёта регистра в имени ветки или заголовке (`mono/mono-12` совпадает с `MONO-12`, не с `MONO-123`): если PR уже открыт (в том числе из другой сессии), продолжай работу в его ветке и не открывай второй PR. Слияние и выкладка идут обычным `deploy.mjs merge --request <файл>` с полем `pr` без `workerAttempt`; подхваченный чужой PR публикуй и сливай под аккаунтом GitHub его автора, иначе проверка Ship откажет (`<корень>/skills/deploy/SKILL.md`). После сна или обрыва напиши той же сессии; если не отвечает или кончился лимит модели — открой новую видимую сессию на доступной модели в той же ветке и PR (указав, что уже сделано). После слияния и закрытия задачи убери сессию в архив (`<корень>/references/workbench.md`).
- **Независимые задачи** без общих файлов запускай параллельно; зависимые и пересекающиеся по файлам — по очереди от свежего `origin/main` после слияния основы (`<корень>/references/landing.md#порядок-слияния`).

## Для уже начатых работ (фоновый путь)

Разделы ниже действуют только для уже начатых фоновых попыток (в `workers.json` и `attempts.json`). Новые задачи этим путём не запускай; прежний режим `--visible-session` поверх реестра не развивается и доживает вместе с фоновым контуром.

### Приоритет правил и адаптер аудитории

Скилл этапа побеждает по правилам, задание — по фактам (`<корень>/references/worker-contract.md`); поле `orchestration.workerAudience` проверяется схемой, но не читается при запуске.

### Прямой старт

Исполнитель фоновой попытки сразу входит в `mono:delivery` без проверки `control.state`, без пульса сторожа и без блокировки на старых PID (проверяется живая пара PID + `procStart`). Останавливает новые запуски только `control.halt: true` (`scripts/orchestrator/control.mjs halt`).

### Команда запуска и снимок контекста

Команда: `node <корень>/scripts/orchestrator/dispatch.mjs --issue <KEY> --root <DIR> --config <FILE> --snapshot <DIR>` (`--root` зарегистрирован в `~/.mono/product-catalogs.json`; снимок в `~/.mono/decisions`, `0700`). Флаги: `--risk`, `--critical`, `--profile short|full`, `--role`, `--reason`, `--preapply`, `--full-snapshot`, `--live-run`, `--visible-session "<название>"`, `--exhausted <движки>`, `--release true|false`, `--approach-changed`, `--size-forecast`, `--open-decisions`, `--verification`, `--moves`, `--worker-writable-roots`, `--branch <ветка>`, `--source-comments` (починки из QA).

Для короткого пути снимок собирает `scripts/orchestrator/prepare-snapshot.mjs --issue <KEY> --out <DIR> --approval-comment <ID> --config <FILE> --input <файл...>`; для задачи без проекта передай свежие комментарии в `--owner-comments` (проверяет `Решение владельца:` через `resolve-issue-context.mjs --verify-owner`) и удали файл после запуска. `profile=short` вырезает пункты по U12; `deep`/`risky` и `--full-snapshot` сохраняют документы целиком.

### Транспорты и модели исполнителей

Семья из [личного профиля](<корень>/references/model-policy.md#личный-профиль) сильнее настроек продукта; иначе приоритет: явный `orchestration.transport`, семейство роли, затем `codex-cli`.

#### Выбор модели исполнителя

Для обычной задачи бери [role:worker-default](<корень>/references/model-policy.md#roles), для сложной — [role:worker-complex](<корень>/references/model-policy.md#roles) с причиной в «Решил сам:». Модель и effort разрешаются через `spawn.mjs --pins` и фиксируются в `workers.json` (`templates/orchestrator-report.md`).

- `codex-cli` / `agy-cli`: `scripts/orchestrator/spawn.mjs` и `resume.mjs` (`codex-cli` ждёт `thread.started` и пробрасывает `orchestration.tools` с откатом на `orchestration.codex.mcpServers`, `missingMcpServers` и `addTool` в `resume.mjs`; `agy-cli` получает `--add-dir <root>/reports`).

#### Транспорты Claude

Обычный исполнитель Claude — [role:worker-claude](<корень>/references/model-policy.md#roles) (или маршрут Claude для `worker-default`), сложный — [role:worker-complex](<корень>/references/model-policy.md#roles): `claude-cli` (`spawn.mjs`/`resume.mjs`, `--add-dir <root>/reports`), `claude-code-desktop` (карточка), `fallback` (субагент без молчаливой подмены).

### Песочница и проверка пака

Исполнитель наследует настройки хоста (запись только в `--add-dir <root>/reports`, рабочая копия `git worktree add <repo>/.worktrees/<ISSUE-KEY> -b <branch>`). На старте и возобновлении проверяет `verify-pack-state.mjs identity`.

### Переход на запасную модель, остановка и снятие

При конце лимита или перегрузке (`EVENT:parked`): `stop.mjs <KEY> --root <DIR> --reason <TEXT>` (видимую попытку закрой по `<корень>/references/workbench.md`), затем `retire.mjs --root <DIR> --issue <KEY> --attempt <N> --mode retry` и `dispatch.mjs` со свежим снимком и `--exhausted claude|codex|antigravity` (`codex@<ISO>`).

- Остановка: `scripts/orchestrator/stop.mjs <ISSUE> --root <DIR> --reason <TEXT>`. Снятие из `workers.json`: только через `scripts/orchestrator/retire.mjs --root <DIR> --issue <KEY> --attempt <N> --mode retry|closeout|cancel [--closeout <URL>] [--repair <KEY>] [--reason <TEXT>]`. `attempts.json` и `logs/` не удаляй; после `closeout` копия удаляется в фоне.
- **Предприменение по мандату**: `dispatch.mjs --preapply` применяет утверждённые байты под `.agents/` при заданном `orchestration.preapply.mandate` с записью `PREAPPLY` в `ledger.md`.
