# Рецепт QA: mobile (iOS Release-сборка и симулятор)

Используй изолированную копию из `bin/mono qa copy` с защитой настроек и одноразовым стендом синтетики из [web.md](web.md). Настоящие данные и облачные сборки (EAS, CI, TestFlight) не используй. Если свой Mac недоступен (не просто занят), запасной путь — [облачный Mac](../cloud-mac.md).

## 1. Место на симуляторе (`sim-seats.mjs`)

До подъёма мобильного стенда займи место в очереди симуляторов (или возьми `<id>` заявки из задания оркестратора); без заявки мобильный стенд не поднимай. `<seats>` = `node <корень>/scripts/sim-seats.mjs`:

1. Занять место (`--session <pid>` нужен только вне сессий `claude`/`codex`):
   ```bash
   <seats> hold --config <путь к .agents/mono.config.json> \
     --kind qa-pass --issue <KEY> --head <SHA> --scope task --continuation auto
   ```
   Выход `0` печатает `granted ticket=<id> ...`. Если стенд не запускался, отмени заявку до старта: `<seats> end --ticket <id>`.
2. До старта стенда: `<seats> mark --ticket <id> --stand starting --attempt <attempt-id>` (код выхода `4` — стенд уже поднят другой доставкой того же события, остановись без вердикта).
3. После готовности стенда и симулятора: `<seats> mark --ticket <id> --stand ready --udid <udid> --run <run-id>`.
4. Вокруг каждой проверки: `<seats> mark --ticket <id> --check started|ended --udid <udid> --evidence <запись>`.
5. После прогона запиши исход: `<seats> verdict --ticket <id> --outcome passed|failed|paused|stand-failure`.
6. После остановки своего стенда и удаления своего симулятора запиши JSON подтверждения остановки (`{"ticket":"<id>","run":"<run-id>","udid":"<udid>","checks":{"runFinished":true,"resourcesGone":true}}`) и освободи место:
   ```bash
   <seats> stopped --ticket <id> --evidence <файл.json>
   ```
   (код `7` — остановка не подтверждена; имена проверок: при `run-id` — `runFinished`, `resourcesGone`, без `run-id` при одном месте продукта — `"run": null` и `groupStopped`, `portSilent`, `simulatorGone`; при нескольких местах возврат требует `run-id`).

При `qa.seats > 1` два прогона живут рядом со своими портом, данными, симулятором и `run-id`; отказ «места заняты» — временная пауза, а не провал.

## 2. Локальная Release-сборка (пример Expo / iOS)

Release-сборка содержит JS-бандл (Metro и порт `8081` не нужны); API указывает только на `$QA_PORT` проверенного стенда.

1. Собери `ios/` только внутри копии и отключи OTA, чтобы сборка не обратилась в EAS Update:
   ```bash
   EXPO_NO_TELEMETRY=1 CI=1 npx expo prebuild --platform ios --no-install
   plutil -replace EXUpdatesEnabled -bool NO ios/<App>/Supporting/Expo.plist
   plutil -replace EXUpdatesCheckOnLaunch -string NEVER ios/<App>/Supporting/Expo.plist
   ```
2. В `ios/` выполни `LANG=en_US.UTF-8 pod install` (UTF-8 локаль обязательна для CocoaPods на новых Ruby).
3. Создай отдельный симулятор (симулятор владельца не трогай):
   ```bash
   xcrun simctl create "Mono QA <Product> iPhone" "iPhone 17" <runtime-id>
   xcrun simctl boot <udid>
   ```
4. Собери Release с `DerivedData` внутри `workspace`, установи и запусти на своём симуляторе:
   ```bash
   LANG=en_US.UTF-8 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_API_URL=http://127.0.0.1:<port> \
     xcodebuild -workspace <App>.xcworkspace -scheme <App> -configuration Release \
     -destination "platform=iOS Simulator,id=<udid>" -derivedDataPath <workspace>/DerivedData build
   xcrun simctl install <udid> <built-app>
   xcrun simctl launch <udid> <bundle-id>
   ```

## 3. Видео, тапы и очистка

- Запусти запись отдельным процессом и сохрани PID:
  ```bash
  xcrun simctl io <udid> recordVideo --codec h264 --force <evidence>/mobile-sim.mp4
  ```
- Выполни живой сценарий (инструмент iOS Simulator, Maestro — требует Java в `PATH` — или XCUITest), делая снимки до/после ключевых переходов и паузу ~3 с после каждого состояния. Без видео мобильные пункты остаются `unverified`.
- Останови запись строго **SIGINT** (`kill -INT <recording-pid>`) и дождись `Recording completed. Writing to disk.`.
- Проверь кадры MP4 по номерам кадров (метки времени `simctl` бывают неровными):
  ```bash
  ffmpeg -i <evidence>/mobile-sim.mp4 -vf "select=eq(n\,<номер>)" -fps_mode passthrough -frames:v 1 <evidence>/frame.png
  ```
- Замерь свободное место (`df -h .`) до сборки и после проверки (при < 10 ГБ предупреди в отчёте, чужое не чисти).
- После проверки останови свой стенд, выключи и удали только свой симулятор (`xcrun simctl shutdown <udid> && xcrun simctl delete <udid>`) и верни место `sim-seats.mjs stopped`.
