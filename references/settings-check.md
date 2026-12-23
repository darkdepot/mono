# Проверка настроек

Диагностика маршрутов моделей, обновление старой формы файла настроек и старых пинов моделей, сбор выбора Greptile. Только чтение; запускай на старте и возобновлении оркестратора и на входе каждого этапа, пока в диалоге человек, до первого вопроса:

`node <pack-root>/scripts/settings-check.mjs --repo <копия продукта>`

- Пустой вывод: промолчи. Строки `Проверка настроек:` и `Проверка настроек не удалась:` передай владельцу; вход не блокируется (выход `0`; неверные флаги или нет `--repo`: `2`).
- Иначе покажи владельцу текст выше «Для агента» дословно и получи ответ по каждому пункту. Отвечает только владелец (агент этапа, исполнитель и оркестратор не отвечают за него, даже при делегировании; агент этапа и исполнитель проверку не запускают).
- Команды из «Для агента» запускай только после ответа владельца: `apply --consent <token>` для «да» (`--rewrite`, опционально `--follow ROLE,...` только с `--rewrite` и только для ролей со стандартной моделью, `--latest ROLE,...` только для ролей с «да`), `refuse --offer rewrite|model:<ROLE>` для каждого «нет» (хранится до следующего выпуска в `<stateRoot>/settings/refusals.json`). Без ответа ничего не запускай.
- Коды выхода `apply`/`refuse`: `0` успех; `3` файлы настроек, правила ветки или `.greptile/config.json` изменились после показа, отказ уже записан либо выбор модели/транспорта/оценок/CI отклонён (покажи проверку заново); `4` есть читатель, открытая сессия или незавершённая попытка на паке без нужной поддержки (назови, чего дождаться); `1` прочая ошибка.
- После `apply` закоммить изменённый файл настроек обычным способом продукта (откат начинается с возврата файла из прошлого коммита).
- Перепись не предлагается, пока любой локальный читатель, проектная копия, открытая сессия или незавершённая попытка использует пак без `"fullSet": true` в `scripts/settings-defaults.json`; другие компьютеры не опрашиваются.

## Выбор моделей

В `check` допустимы `--roles ROLE,...` и `--host claude-code|codex`; основной файл сливается с файлом выборов, неизвестные роли отклоняются.

`settings.mjs choose` и `settings-check.mjs apply` проверяют изменённые маршруты через `checkSettingsModels`: отклоняются кросс-семейные пары (`gpt-*` на `claude`, `claude-*` на `codex`), неизвестные роли и конфликт явного `orchestration.transport` с семьёй `worker-default`/`worker-complex` (без явного транспорта роли выбирают его независимо). Односемейная пара `code-review`/`code-review-checker` или `second-voice` той же семьи даёт предупреждение. Сохранение `stage-*` требует поддержки этих ролей всеми локальными читателями (код `4`). Запись атомарна под блокировкой; при отказе файлы не меняются.

Ручные проверки подписки запускаются только по явному запросу (Mono не держит списков моделей и не блокирует запуск по логину, о недоступной модели или входе сообщает хост):

| Движок | Команда | Признак подписки |
| --- | --- | --- |
| Codex | `codex login status` | `Logged in using ChatGPT`, код `0` |
| Claude | `claude auth status --json` | `loggedIn: true`, `authMethod: claude.ai`, код `0` |

## Greptile

Пункт появляется, пока нет `orchestration.ship.greptile`, а текущий пак и все читатели объявляют `none`, `own` и `on-demand` в `greptileModes` файла `scripts/settings-defaults.json`. `--greptile` не смешивается с `--rewrite`/`--follow`/`--latest`.

- «нет»: `apply --consent <token> --greptile none` (пишет `{"mode":"none"}`, вопрос закрыт между выпусками).
- «оставить свою»: `apply --consent <token> --greptile own --audience external|internal --security-review on|declined`.
- «по вызову»: `apply --consent <token> --greptile on-demand --audience external|internal --security-review on|declined --branch-consent <token>` (`--branch-consent` обязателен только для `on-demand`). Пишет `autoReview: []` в `.greptile/config.json`, сохраняя прочие ключи; изменения идут обычным PR продукта.
- Обязательная проверка Greptile в правилах ветки или нечитаемые правила скрывают `on-demand` с причиной; изменение правил или `.greptile/config.json` после показа даёт код `3`. Security Review настраивает владелец в Greptile (в Mono справочно).

## Оценки Linear

`linearEstimates.scale` в основном файле или `.agents/mono-workflow.choices.json` (чтение: `settings-show.mjs --repo <продукт> --json`) задаёт шкалу `scripts/linear-estimates.mjs`: `tshirt` (по умолчанию), `fibonacci`, `exponential`, `linear`. Неизвестная шкала, `null`, не-объект и лишние ключи отклоняются.

## Проверка по CI

`orchestration.delivery.ciVerification` (`{"check": "<имя>", "waitSec": <сек>}`, по умолчанию `null`) берёт полную проверку из CI на точном `head`. Допускается только при `orchestration.delivery.releaseVerification: true` и целях `deploy.targets` через шаг выпуска Mono (`pack`/`local`, опционально с `none`, минимум одна `pack`/`local`); `vercel` и только `none` отклоняются.

Попытка закрепляет `ciVerification` при диспатче. Выключать `releaseVerification` или менять `deploy.targets` на несовместимые нельзя, пока включён `ciVerification` или есть незавершённая попытка с пином CI (отказ в `settings-check.mjs`, `settings.mjs choose`, `dispatch.mjs --preapply`).
