# Рецепт QA: terminal (CLI, локальные сервисы и пак Mono)

## Общий порядок для CLI / локального сервиса

- Собери чистую копию проверяемого коммита командой `qa.mjs copy` с отдельной тестовой базой/временным `HOME` (`mktemp -d`).
- **Никогда** не указывай боевые файлы, боевые конфиги или реальный `~/.mono`, даже «на секунду». Пишущие проверки — только на изолированном тестовом файле/папке; на боевых файлах — только чтение или `unverified`.
- Запускай реальные CLI-команды, проверяй коды выхода, `stdout`/`stderr` и состояние файлов на диске после команд.
- Сохраняй живую запись (`asciinema rec`) и транскрипт команд в папке доказательств, переводи `.cast` в MP4 через `qa.mjs video`.

## Полный рецепт пака Mono

1. Собери изолированную копию проверяемого `head`:
   ```bash
   node <корень>/scripts/orchestrator/qa.mjs copy --root <корень оркестратора> --issue <KEY> --head <head> --source <исходная копия> --version <head>
   ```
   Убедись, что `git -C <qa-copy> rev-parse HEAD` совпадает с целевым SHA.
2. Запиши живую терминальную сессию (`asciinema rec`) и выполни из `<qa-copy>` с `MONO_HOST=cli`:
   ```bash
   cd <qa-copy>
   asciinema rec --headless --overwrite \
     -c "bash -c 'echo worktree=\$PWD; git rev-parse --short HEAD; MONO_HOST=cli node scripts/validate-workflow.mjs --fast && node scripts/validate-plugin.mjs && node scripts/read-budget.mjs --skill qa; echo exit=\$?'" \
     <evidence>/mono-pack-session.cast
   ```
   Переведи запись в главное видео MP4 и проверь кадр:
   ```bash
   node <корень>/scripts/orchestrator/qa.mjs video --from <evidence>/mono-pack-session.cast --to <evidence>/main.mp4
   ffmpeg -ss 1 -i <evidence>/main.mp4 -frames:v 1 <evidence>/frame.png
   ```
   При правке `docs/` дополнительно выполни `node scripts/docs-check.mjs`.
3. Проверь поведение изменённых команд из `<qa-copy>` на отдельном временном `HOME` (абсолютный путь из `mktemp -d`, реальный `~/.mono` не трогать) и профильных тестах.
   - Для выпуска полную матрицу заново не гоняй — сверь сохранённую запись проверки дерева:
     ```bash
     node scripts/pack-release.mjs check-record --root <корень оркестратора>
     ```
   - Если сценарий требует пишущей проверки в Linear или видимой сессии исполнителя/ревьюера — выполняй её только в отдельном тестовом пространстве Linear и тестовом репозитории.
   - **Ограничения безопасности:** никогда не проверяй удаление Mono и переустановку после удаления; `rm` только по проверенному абсолютному временному пути внутри своей рабочей папки; учебные чаты Claude запускай с `DISABLE_AUTOUPDATER=1`.
4. Останови все свои процессы в `workspace` до завершения прохода.
