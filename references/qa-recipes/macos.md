# Рецепт QA: macos (нативное приложение на экране Mac)

Режим для нативных приложений macOS. `$QA_PORT` и `sim-seats.mjs` не используются. Работай на чистой копии из `bin/mono qa copy`, `DerivedData` и `.xcresult` держи в `workspace`, запускай приложение с вымышленными данными и отдельным хранилищем. Если свой Mac недоступен (не просто занят), запасной путь — [облачный Mac](../cloud-mac.md).

## 1. Проверки до сборки (остановка до `xcodebuild`)

Если хотя бы одно условие не выполнено, **сборку не начинай**, остановись (`unverified`) и скажи человеку, что нужно включить. Разрешения macOS выдаёт только человек.

1. **Режим автоматизации Xcode:**
   ```bash
   automationmodetool | grep -i "does not require user authentication"
   ```
   `Automation Mode is disabled.` + `DOES NOT REQUIRE user authentication` — норма (включится сам). Если требует пароль — остановись и попроси включить режим без пароля.
2. **Разблокированный экран и графический вход:**
   ```bash
   ioreg -n Root -d1 | grep -oE '"(IOConsoleLocked|kCGSSessionOnConsoleKey|kCGSessionLoginDoneKey|CGSSessionScreenIsLocked)" ?= ?(Yes|No)'
   ```
   Норма: `"IOConsoleLocked" = No`, `"kCGSSessionOnConsoleKey"=Yes`, `"kCGSessionLoginDoneKey"=Yes`, без `CGSSessionScreenIsLocked`.
3. **По одной проверке на экран:**
   - нет активного `xcodebuild` для macOS: `pgrep -fl '^([^ ]*/)?xcodebuild .*platform=macOS'` (код `1` = свободно);
   - нет чужих окон, запущенных из временной папки или `Build/Products` (читается через `CGWindowListCopyWindowInfo` и `ps -o command= -p <PID>`).

## 2. Сборка, XCUITest и видео

- Собирай и прогоняй через `xcodebuild build-for-testing` и `xcodebuild test-without-building` с `-destination "platform=macOS"`, `-derivedDataPath <workspace>/DerivedData` и `-resultBundlePath <workspace>/result.xcresult`. Выдерживай паузу ~3 с после каждого состояния.
- **Раскладка клавиатуры:** не меняй раскладку владельца; проверяй, что введённый текст реально появился в поле (или используй раскладконезависимый ввод).
- **Экспорт видео:** в схеме тестов должно стоять `systemAttachmentLifetime="keepAlways"`. Извлеки MP4 из `.xcresult`:
  ```bash
  xcrun xcresulttool export attachments --path <workspace>/result.xcresult --output-path <workspace>/attachments
  ```
  Найденный `.mp4` уже готовое главное видео (перевод через `ffmpeg` не нужен).
- **Посторонние окна и личное в кадре:** XCUITest снимает весь экран. Чужие приложения **не закрывай и не завершай** — до прогона скрой их через `NSRunningApplication.hide()` (не `System Events`), после прогона верни через `unhide()`. **Перед публикацией просмотри кадры MP4 целиком** (`ffmpeg`): если попали личные окна, уведомления или секреты, удали запись, видео не публикуй, поставь `unverified` и сообщи человеку.
- Замерь свободное место до сборки и после проверки (`df -h .`; при < 10 ГБ предупреди в отчёте). После прогона закрой проверяемое приложение и свои процессы, удали `DerivedData` и `.xcresult` в `workspace`.
