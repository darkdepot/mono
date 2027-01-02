# Проверка настроек

Диагностика маршрутов моделей, обновление старой формы файла настроек и выбор Greptile. Только чтение; запускается **только по явному запросу владельца** (не автоматически на каждом входе или возобновлении):

`node <pack-root>/scripts/settings-check.mjs --repo <копия продукта>`

- Пустой вывод: всё в порядке. Строки `Проверка настроек:` и `Проверка настроек не удалась:` передай владельцу (выход `0`). Нет `--repo` или неизвестная команда: код `2`. Неизвестный флаг или пропущенное значение: код `1`.
- Если есть предложения (обновление старой формы файла или Greptile), покажи владельцу текст выше «Для агента» и дождись его явного «да». Без ответа владельца `apply` не запускай.
- Применение после «да» владельца: `apply --repo <копия> --rewrite [--follow ROLE,...]` (перепись старой формы, `--follow` только с `--rewrite` для ролей со стандартной моделью) или `apply --repo <копия> --greptile none|own|on-demand ...` (отдельно от `--rewrite`).
- Коды выхода `apply`: `0` успех; `3` файл настроек, правила ветки или `.greptile/config.json` не позволяют применить изменение либо выбор модели/CI отклонён; `4` есть читатель, открытая сессия или незавершённая попытка на паке без нужной поддержки; `1` прочая ошибка.
- После `apply` закоммить изменённый файл настроек обычным способом продукта. Для просмотра действующих настроек и их источников используй `node <pack-root>/scripts/settings-show.mjs --repo <копия продукта>`.

## Выбор моделей

В `check` допустимы `--roles ROLE,...` и `--host claude-code|codex|antigravity` (без него хост берётся по чату); основной файл сливается с файлом выборов, неизвестные роли отклоняются.

`settings.mjs choose` и `settings-check.mjs apply` проверяют изменённые маршруты через `checkSettingsModels`: отклоняются кросс-семейные пары (`gpt-*` на `claude`, `claude-*` на `codex`) и неизвестные роли (устаревшее поле `orchestration.transport` принимается схемой без ошибок и не конфликтует с видимыми ролями). Односемейная пара `code-review`/`code-review-checker` или `second-voice` той же семьи даёт предупреждение. Сохранение `stage-*` требует поддержки этих ролей всеми локальными читателями (код `4`). Запись атомарна под блокировкой; при отказе файлы не меняются.

Ручные проверки подписки запускаются только по явному запросу:

| Движок | Команда | Признак подписки |
| --- | --- | --- |
| Codex | `codex login status` | `Logged in using ChatGPT`, код `0` |
| Claude | `claude auth status --json` | `loggedIn: true`, `authMethod: claude.ai`, код `0` |

## Greptile

Пункт появляется, только если в файле продукта ещё нет `orchestration.ship.greptile`, в репозитории есть признаки Greptile (`.greptile/`, `greptile.json` или обязательная проверка Greptile в правилах основной ветки), а текущий пак и все читатели объявляют `none`, `own` и `on-demand` в `greptileModes` файла `scripts/settings-defaults.json`. `--greptile` не смешивается с `--rewrite`/`--follow`; явный вызов `apply --greptile none|own|on-demand` работает и без этих признаков.

- «нет»: `apply --repo <копия> --greptile none`.
- «оставить свою»: `apply --repo <копия> --greptile own --audience external|internal --security-review on|declined`.
- «по вызову»: `apply --repo <копия> --greptile on-demand --audience external|internal --security-review on|declined`. Пишет `autoReview: []` в `.greptile/config.json`, сохраняя прочие ключи; при обязательной проверке Greptile в правилах ветки или нечитаемых правилах `on-demand` отклоняется (код `3`).

## Оценки Linear, лейблы проектов и CI

- `linearEstimates.scale` (`tshirt`, `fibonacci`, `exponential`, `linear`) сохраняется для обратной совместимости старых конфигов и принимается без ошибки; новые задачи числовые оценки Linear не пишут.
- `projectLabels` (необязательный) задаёт схему лейблов проектов (`settings.mjs choose --repo <продукт> --set 'projectLabels=<JSON>'`; [Лейблы проектов](project-labels.md)).
- `orchestration.delivery.ciVerification` требует `orchestration.delivery.releaseVerification: true` и совместимые `deploy.targets` (`pack`/`local`/`command`).
