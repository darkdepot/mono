# Правила слияния и релиза

## Общие файлы

Параллельные ветки не правят общие файлы релиза. Политика включается блоком `landing` в `.agents/mono.config.json`; отсутствующий подблок отключает свою часть. Пример: [landing-config.json](../examples/landing-config.json).

## Конфигурация

```json
"landing": {
  "serialPaths": ["CHANGELOG.md", "VERSION", "shared/"],
  "changelog": { "fragmentDir": "changelog.d", "target": "CHANGELOG.md", "heading": "## [Unreleased]" },
  "validation": { "check": "validate", "timeoutSec": 1800 },
  "install": "per-merge"
}
```

`serialPaths`: относительные пути файлов или каталоги с `/` (без glob). `changelog`: каталог фрагментов, целевой файл и точный заголовок. `validation`: имя проверки на коммите слияния и таймаут в секундах. `install`: `per-merge` (по умолчанию) или `wave-drain`. Если каждый мердж продукта идёт как релиз, вычисляй версию на сборке либо держи файл версии в `serialPaths` для задачи выпуска.

## Фрагмент задачи

Для видимого изменения запиши непустой файл `<fragmentDir>/<ISSUE-KEY>.md` (например `changelog.d/MONO-107.md`); ворота наличие фрагмента не требуют. В Mono общие пути `CHANGELOG.md` и `VERSION`, фрагменты в `changelog.d`.

Ворота берут политику из `pins.base` и сравнивают `merge-base..head` с `--no-renames`. Обычная ветка на общем пути получает отказ: `serial path touched: <path>`, `landing.serialPaths` и указание записать `<fragmentDir>/<KEY>.md` или запустить задачу выпуска. Запрос без пинов получает `landing policy requires pinned dispatch`.

## Задача выпуска

Задачу выпуска запускает только оркестратор прямой видимой сессией по отдельному утверждению. Только она правит `serialPaths` и собирает фрагменты; активной может быть одна задача выпуска одновременно.

По постоянному разрешению `orchestration.releases.permission` оркестратор запускает выпуск без нового запроса владельцу, только если фактический состав коммитов и фрагментов `changelog.d` от прошлого тега до кандидата `origin/main` содержит лишь ранее утверждённые владельцем задачи; самостоятельно одобренные починки входят в такой выпуск только при `orchestration.releases.includeSmallFixes: true` (иначе смешанный выпуск идёт к владельцу; ворота `releaseVerification` не меняются).

## Сборка changelog

В репозитории Mono при выпуске `bin/mono` собирает команду из исходников текущей копии через компилятор Blood `0.0.30` (без него и без `MONO_BIN` подхватится бинарник прошлого выпуска, где новой команды ещё нет):

```bash
[ -n "${MONO_BIN:-}" ] || command -v blood >/dev/null 2>&1 || [ -x "$HOME/.blood/bin/blood" ] || { echo "Установи Blood 0.0.30: .github/scripts/install-blood.sh" >&2; exit 1; }
bin/mono changelog --worktree . --config .agents/mono.config.json --check
bin/mono changelog --worktree . --config .agents/mono.config.json
```

В установленном паке после выпуска с этой командой путь `<pack-root>/bin/mono changelog` (также `--issues <VERSION>` возвращает задачи версии; без `landing.changelog` выводит `not configured` с кодом 0). `--check` печатает итог без записи. Имена фрагментов: `<PREFIX>-<NUM>.md` (`MONO-107.md`); записи помечаются `<!-- fragment: <KEY> sha256:<digest> -->` под первым `heading`, файл заменяется атомарно до удаления фрагментов (повтор после сбоя безопасен). После сборки перенеси записи в раздел версии (оставив пустой `## [Unreleased]`) и обнови `VERSION`; тег публикует `mono:deploy`.

## Проверка слияния

При `landing.validation` перед обычным слиянием проверь текущую вершину ветки на GitHub, после слияния проверь `merge_commit_sha` до следующего слияния или установки; перед установкой перечитай вершину снова.

```bash
node scripts/orchestrator/landing-guard.mjs check --repo OWNER/NAME --sha FULL_SHA --root ORCHESTRATOR_ROOT --config PRODUCT_CONFIG --json
```

Читает чеки точного 40-значного `--sha` с `filter=all` (без `landing.validation` возвращает `not configured` и код 0). Коды: `0` (успех), `2` (ждём до дедлайна: повторяй, не удаляй `landing/guard/<sha>.json`), `1` (провал или таймаут на дедлайне). После кода `1` обойти красный коммит может только одна исправляющая задача:

```bash
node scripts/orchestrator/landing-guard.mjs corrective --issue ISSUE_KEY --red-sha FULL_SHA --reason 'Причина' --root ORCHESTRATOR_ROOT
```

Записывает `LANDING-CORRECTIVE` в `ledger.md` и пускает ровно одно слияние. Если красный коммит у открытой выкладки `A` в `waiting-validation`, `deploy.mjs merge` пускает правку `B`; после зелёной проверки `B` выкладывается и закрывается, затем `A` закрывается на этом зелёном коммите с `correctedBy` (цепочки LIFO; при откате пускается задача починки отката).

## Установка

`landing.install: "wave-drain"` оставлен для совместимости конфига и ничего не делает; релизы ставятся по [обновлению плагинов](install.md#plugin-updates).

## Порядок слияния

При нарезке ставь задачи, правящие один файл, в явную цепочку зависимостей; независимые держи параллельными. Общие файлы релиза остаются за задачей выпуска.

## Журнал слияний

Записи в `ledger.md` с UTC-меткой `date -u`: `LANDED` (PR, SHA слияния, время, итог проверки), `LANDING-CORRECTIVE` (красный SHA, задача, причина), `DRAIN-CLOSE` (состав и доказательство).
