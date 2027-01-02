# Рецепт QA: web (веб-приложение и синтетический стенд)

Примеры команд ниже показаны на вымышленном продукте **Example Ledger**. Подставляй реальные команды из блока `qa` в `.agents/mono.config.json` продукта.

## 1. Изолированная копия и сборка

1. Собери чистую копию командой `qa.mjs copy` из [qa-recipes.md](../qa-recipes.md#копия-и-данные) (в `ship` — тестовое слияние `base` + `head`, для сравнения с `base` — второй вызов с `--name base --version <base>`).
2. **До первого скрипта** создай пустой обычный `.env` внутри копии, чтобы build/dev-скрипты не подтянули общие настройки с боевой БД. После смены версии снова проверь отсутствие remote и ссылок на боевые настройки.
3. Установи зависимости и собери приложение из корня копии (пример):
   ```bash
   pnpm install --frozen-lockfile
   NEXT_TELEMETRY_DISABLED=1 pnpm build
   ```
4. Получи свободный loopback-порт (временный listener на порту `0`) и запусти одноразовый стенд с синтетикой на `$QA_PORT`:
   ```bash
   node qa/stand.mjs --port=<port>
   ```
   Стенд поднимает одноразовую БД с настоящими миграциями и синтетическими данными и слушает `127.0.0.1:<port>`. Настоящий бэкенд и боевые данные не трогай.

## 2. Проверка личности копии

Строка `READY` не заменяет проверку, что на порту отвечает именно твоя копия:

```bash
lsof -nP -iTCP:<port> -sTCP:LISTEN
lsof -a -p <listener-pid> -d cwd
```

- PID слушателя принадлежит запущенному серверу, `cwd` — корню копии.
- Проверь уникальный маркер сборки без правки кода (например, для Next.js `.next/BUILD_ID`: `GET /_next/static/<BUILD_ID>/_buildManifest.js` → `200`, чужой ID → `404`).
- Если стенд запускает Docker-контейнер и печатает его точное имя в `READY`, сверь его через `docker inspect --type container --format '{{.Name}} {{.State.Running}}' <container-name>`.
- Сохрани вывод в `<evidence>/web-identity-proof.txt`. Без подтверждённой личности копии пункты остаются `unverified`.

## 3. Проход, видео и трасса (Playwright CLI)

Используй отдельный QA-конфиг вне штатного `playwright.config.ts` (без `webServer` и `reuseExistingServer`), чтобы запускаться против уже поднятой проверенной копии:

| Настройка | Значение |
| --- | --- |
| `baseURL` | `http://127.0.0.1:<port>` |
| `webServer` | отсутствует |
| `video` | `{ mode: "on", size: { width: 1280, height: 800 } }` |
| `trace` | `"on"` |
| `screenshot` | `"on"` |
| `outputDir` | `<evidence>/playwright` |

```bash
QA_PORT=<port> QA_OUTPUT_DIR=<evidence>/playwright npx playwright test --config <qa-playwright-config>
```

- После каждого ключевого шага выдерживай паузу ~3 с, чтобы результат читался на видео.
- Переведи `video.webm` в MP4 системным `ffmpeg` (встроенный ffmpeg Playwright MP4 не пишет):
  ```bash
  node <корень>/scripts/orchestrator/qa.mjs video --from <evidence>/playwright/.../video.webm --to <evidence>/main.mp4
  ffmpeg -ss <секунда> -i <evidence>/main.mp4 -frames:v 1 <evidence>/frame.png
  ```
- Останови стенд по сохранённому PID (`kill -INT <launcher-pid>`) и убедись, что твоих процессов, портов и контейнеров не осталось.
