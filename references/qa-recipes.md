# Рецепты QA: копия, запись и загрузка

Индекс рецептов QA. Выбери **один** файл своей платформы и прочитай только его:

| Платформа | Рецепт |
| --- | --- |
| `web` | [qa-recipes/web.md](qa-recipes/web.md) — веб-приложение, стенд с синтетикой, Playwright CLI |
| `mobile` | [qa-recipes/mobile.md](qa-recipes/mobile.md) — iOS Release-сборка, `simctl`, очередь `sim-seats.mjs` |
| `macos` | [qa-recipes/macos.md](qa-recipes/macos.md) — нативное приложение macOS, XCUITest, экран Mac |
| `terminal` | [qa-recipes/terminal.md](qa-recipes/terminal.md) — CLI, локальные сервисы и полный рецепт пака Mono |

У продукта с несколькими поверхностями (телефон, сайт, плагин) рецепт берётся по поверхности задачи; вердикт открывает слияние независимо от источника рецепта и режима прохода, лишь бы совпадал точный `HEAD`.

## Копия и данные

Создай чистую копию вне worktree исполнителя одной командой:

```bash
node <корень>/scripts/orchestrator/qa.mjs copy --root <корень оркестратора> --issue <KEY> --head <head> --source <исходная копия> [--base <base>] [--mode ship|given-version] [--name <имя>] [--version <SHA>]
```

- Команда создаёт изолированную рабочую папку (`qa-copies.noindex/<KEY>-XXXXXX`, права `0700`, пустой remote, точный SHA): при `--base` и `--mode ship` (по умолчанию при `--base`) делает тестовое слияние `base` + `head`, без `--base` или при `--mode given-version` / `--version <SHA>` — точную версию без более новых коммитов.
- Всё временное (копии, сборки, `DerivedData`) храни в `workspace`; доказательства пиши в `<корень оркестратора>/qa/<KEY>/<head>/`.
- Выполняй только рецепт: продукт ради запуска не исправляй. Исключение — досев на одноразовом стенде с синтетикой средствами самой версии (формы/API стенда, без прямого SQL/правки файлов БД), с журналом шагов досева в папке доказательств.
- До первых скриптов убедись, что копия изолирована (пустой `.env`, нет remote и ссылок на боевые настройки, OTA выключены). Подтверди личность копии (PID/cwd/маркер сборки или SHA). Останавливай только свои процессы.

## Безопасность и общие правила

- **Никаких тестовых записей на боевом:** на проде только чтение; пишущие проверки только на тестовых данных, аккаунтах и в отдельном тестовом пространстве Linear.
- **Удаление Mono не проверяется никогда** (ни на настоящем `HOME`, ни на временном) — такой пункт сразу `unverified` с этой причиной. Проверку установки и обновления запускай с временным `HOME` (`mktemp -d`) на весь скрипт целиком.
- **`rm` только по проверенному абсолютному временному пути** внутри своей рабочей папки; учебные чаты Claude запускай с `DISABLE_AUTOUPDATER=1`.

## Главное видео и загрузка в Linear

Нужны системные `ffmpeg` (и `agg` для `.cast`). Запись симулятора iOS и XCUITest — уже MP4; `.webm` и `.cast` переведи в MP4 и просмотри кадры:

```bash
node <корень>/scripts/orchestrator/qa.mjs video --from <запись> --to <файл.mp4>
ffmpeg -ss <секунда> -i <файл.mp4> -frames:v 1 <evidence>/frame.png
```

Загрузка главного видео MP4 в ресурсы задачи Linear (по постоянному разрешению владельца для шага публикации QA):
1. `PrepareFileUpload` (MIME `video/mp4`).
2. `curl -X PUT --data-binary @<файл.mp4>` со всеми подписанными заголовками (подписанные URL и заголовки в репозиторий не сохраняй).
3. `CreateAttachmentFromUpload` — загрузки достаточно, скачивать видео обратно не нужно.

## Сверка состава и вида экрана

При утверждённом макете оркестратор собирает снимок `qa/<KEY>/design-snapshot/design.json` + `design/` командой `qa.mjs design-snapshot` ([состав дампа](../skills/orchestrator/references/dispatch.md#дамп-для-design-snapshot)).
- Состав сверяй командой `node <корень>/scripts/orchestrator/qa.mjs screen-compare --approved <paired.json> --build <build.json> [--tool paper|wonder|figma|page]`.
- Вид сверяй глазами (или попиксельно на одном движке и шрифтах), фиксируя среду (браузер/симулятор, размер, тема, шрифты). Видимое расхождение (`visible`) держит слияние; шум (`antialiasing`, `font-1px`) идёт заметкой в доводку.
- Раннюю сверку и принятые отличия ведут `qa.mjs screen-items`, `screen-check`, `screen-accept`; открытые замечания для доводки собирает `qa.mjs polish-remarks`.

## Настройки в конфиге (`qa`)

- **`qa.beforeMerge`** (boolean, по умолчанию `true`): до слияния в `deploy.mjs merge` QA обязателен только для задач с риском `risky` (передаётся `qa: { verdict: "passed", head, report }`). Задачи `tiny`/`standard`/`deep` и выпуск пака проверяются в составе выпуска; `false` выключает ворота до слияния одной строкой (`{"qa": {"beforeMerge": false}}`).
- **`qa.enabled`** (boolean): согласие владельца на QA в новом продукте; управляется через `scripts/qa-setup.mjs` (`status`, `ask`, `answer`, `write`, `fail`).
- **`qa.earlyStart`** (по умолчанию `true`): запуск QA параллельно ревью. **`qa.screenCheck`** (по умолчанию `true`): ранняя сверка экранов до ревью (конфликтует с `hostVerification: true`). **`qa.seats`** (целое ≥ 1, только `mobile`): число мест симулятора. **`qa.skills`**: настройки проверки скиллов (`skills-select.mjs`).

## terminal: Mono

<!-- mono-qa product: Mono -->

Полный рецепт пака Mono описан в [qa-recipes/terminal.md](qa-recipes/terminal.md).
