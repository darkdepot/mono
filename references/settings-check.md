# Проверка настроек

Диагностика маршрутов моделей, запись явного выбора, выбор Greptile и обновление старой формы файла настроек. Проверка только читает и запускается **только по явному запросу владельца** (не автоматически на каждом входе или возобновлении):

`<pack-root>/bin/mono settings check --repo <копия продукта>`

- Пустой вывод: всё в порядке. Строки `Проверка настроек:` и `Проверка настроек не удалась:` передай владельцу (выход `0`). Нет `--repo` или неизвестная команда: код `2`. Неизвестный флаг или пропущенное значение: код `1`.
- Если есть предложение по Greptile, покажи владельцу текст выше «Для агента» и дождись его явного «да». Без ответа владельца запись не запускай.
- Запись выбора Greptile после «да» владельца: `<pack-root>/bin/mono settings greptile --repo <копия> --mode none|own|on-demand [--audience external|internal --security-review on|declined]`.
- Обновление файла старой формы (пока прежней командой): проверь `node <pack-root>/scripts/settings-check.mjs --repo <копия>`, покажи владельцу «было / станет» выше «Для агента» и после его «да» запусти `node <pack-root>/scripts/settings-check.mjs apply --repo <копия> --rewrite [--follow ROLE,...]` (`--follow` только с `--rewrite` для ролей со стандартной моделью).
- Коды выхода `choose`, `greptile` и `apply --rewrite`: `0` успех; `3` файл настроек, правила ветки или `.greptile/config.json` не позволяют применить изменение либо выбор модели/CI отклонён; `1` прочая ошибка; `2` неполная команда.
- После записи закоммить изменённый файл настроек обычным способом продукта. Для просмотра действующих настроек и их источников используй `node <pack-root>/scripts/settings-show.mjs --repo <копия продукта>`.

## Выбор моделей

В `mono settings check` допустимы `--roles ROLE,...`, `--available LIST|path` и `--host claude-code|codex|antigravity` (без него хост берётся по чату); основной файл сливается с файлом выборов, неизвестные роли отклоняются. При одном подключённом агенте в `--available` выводится строка уведомления, а предупреждения «одна семья» для автоматического маршрута не шумят.

`<pack-root>/bin/mono settings choose --repo <продукт> --set FIELD=VALUE [--set ...] [--if-unset]` проверяет изменённые маршруты моделей: отклоняются кросс-семейные пары (`gpt-*` на `claude`, `claude-*` на `codex`) и неизвестные роли (устаревшее поле `orchestration.transport` принимается схемой без ошибок и не конфликтует с видимыми ролями). Односемейная пара `code-review`/`code-review-checker` или `second-voice` той же семьи даёт предупреждение. Запись атомарна под блокировкой; при отказе файлы не меняются.

Ручные проверки подписки запускаются только по явному запросу:

| Движок | Команда | Признак подписки |
| --- | --- | --- |
| Codex | `codex login status` | `Logged in using ChatGPT`, код `0` |
| Claude | `claude auth status --json` | `loggedIn: true`, `authMethod: claude.ai`, код `0` |

## Greptile

Пункт появляется, только если в файле продукта ещё нет `orchestration.ship.greptile`, в репозитории есть признаки Greptile (`.greptile/`, `greptile.json` или обязательная проверка Greptile в правилах основной ветки), а текущий пак объявляет `none`, `own` и `on-demand` в `greptileModes` файла `scripts/settings-defaults.json`. Явный вызов `mono settings greptile --repo <копия> --mode none|own|on-demand` работает и без этих признаков.

- «нет»: `mono settings greptile --repo <копия> --mode none`.
- «оставить свою»: `mono settings greptile --repo <копия> --mode own --audience external|internal --security-review on|declined`.
- «по вызову»: `mono settings greptile --repo <копия> --mode on-demand --audience external|internal --security-review on|declined`. Пишет `autoReview: []` в `.greptile/config.json`, сохраняя прочие ключи; при обязательной проверке Greptile в правилах ветки или нечитаемых правилах `on-demand` отклоняется (код `3`).

## Оценки Linear, лейблы проектов и CI

- `linearEstimates.scale` (`tshirt`, `fibonacci`, `exponential`, `linear`) сохраняется для обратной совместимости старых конфигов и принимается без ошибки; новые задачи числовые оценки Linear не пишут.
- `projectLabels` (необязательный) задаёт схему лейблов проектов (`<pack-root>/bin/mono settings choose --repo <продукт> --set 'projectLabels=<JSON>'`; [Лейблы проектов](project-labels.md)).
- `orchestration.delivery.ciVerification` требует `orchestration.delivery.releaseVerification: true` и совместимые `deploy.targets` (`pack`/`local`/`command`).
