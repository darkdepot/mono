# Политика моделей

Значения по умолчанию в `scripts/settings-defaults.json`. Ссылки на роли ведут на `#roles`.

## Roles

| Role | Model id | Reasoning effort | Applies to | Decided by |
| --- | --- | --- | --- | --- |
| `orchestrator` | `session-selected` | n/a | Выбор владельца | Владелец |
| `second-voice` | `gpt-6.3-astra` | `high` | Второе мнение | Владелец |
| `second-voice-alt` | `claude-opus-5-5` | `high` | Старое Claude | Владелец |
| `worker-default` | `gpt-6.3-astra` | `high` | Исполнитель | Владелец |
| `worker-complex` | `gpt-6.3-astra` | `xhigh` | Сложный исполнитель | Владелец |
| `worker-claude` | `claude-opus-5-5` | `high` | Старый Claude | Владелец |
| `idea-helper` | claude-code: `claude-opus-5-5`; codex: `gpt-6.3-astra` | `high` | Факты Idea | Владелец |
| `scout` | claude-code: `sonnet`; codex: `gpt-6.3-astra` | claude-code: `medium`; codex: `high` | Разведчики | Владелец |
| `qa` | `claude-opus-5-5` | `high` | QA | Владелец |
| `code-review` | `claude-opus-5-5` | `high` | Ревьюер | Владелец |
| `code-review-checker` | `gpt-6.3-astra` | `high` | Перепроверяющий | Владелец |
| `autoreview` | `claude-opus-5-5` | tiny: `low`; standard: `medium`; deep: `high`; risky: `high`; riskyCritical: `xhigh` | Старые пины | Владелец |
| `stage-idea` | `claude-opus-5-5` | `high` | Idea | Владелец |
| `stage-research` | `claude-opus-5-5` | `high` | Research | Владелец |
| `stage-discovery` | `claude-opus-5-5` | `high` | Discovery | Владелец |
| `stage-design` | `claude-opus-5-5` | `high` | Design | Владелец |
| `stage-tech-evaluation` | `claude-opus-5-5` | `high` | Tech Evaluation | Владелец |
| `stage-handoff` | `claude-opus-5-5` | `high` | Handoff | Владелец |

`idea-helper` и `scout` следуют за хостом; ошибки инструментов и незавершённые вызовы MCP/веба останавливают разведчика ([разведчики](scout-launch.md), [QA](../skills/orchestrator/references/delivery.md#публикация-qa)).

## Ревьюер и автор

`code-review` и `code-review-checker` работают по штатным подпискам в разных семействах по умолчанию; совпадение предупреждает и ставит «одна семья» (совпадение с исполнителем: `sameFamilyReview`). Короткие имена Claude из `models.claudeModels`; отказ запасного маршрута останавливает роль.

## Переопределения продукта

`models.roles` принимает имена моделей, `gpt-latest`, `claude-latest`, `engine`/`transport`/`effort`/`provider` (пропущенное наследуется; у ролей ревью движок без `engine` следует за моделью), а для исполнителей и этапов и `antigravity`/`agy-cli` (`<id>-<effort>`). Модель Claude в Antigravity требует явного `engine`; этап на Antigravity открывается только в Workbench. Старые `worker-claude`/`second-voice-alt` подставляют Claude. Конфликт транспортов отклоняется при запуске; отказ Claude пишет `cause=model`. `workerAudience` валидируется, но запуском не читается. Подробнее: [транспорты](../skills/orchestrator/references/dispatch.md#транспорты-и-модели-исполнителей), [настройки](settings-check.md#выбор-моделей).

## Личный профиль

`~/.mono-agent-workflow/model-profiles.json` хранит профили моделей владельца на этом компьютере: `active`, `previous`, `profiles.<имя>.roles` (роли как в `models.roles`). Активный профиль ложится последним, поверх продукта и его выборов, на новые запуски этапов, разведчиков, второго голоса, QA, исполнителей и ревью; запуск берёт из него только свою роль.

`node <pack-root>/scripts/model-profiles.mjs show | set --role ROLE,... [--model M] [--engine gpt|claude|antigravity] [--effort E] [--profile ИМЯ] | unset --role ROLE,... | on --profile ИМЯ | off | back`

- Только `effort`: модель продукта. Только `engine`: стандартная модель этого движка. Та же семья: усилие продукта остаётся. Другая семья: движок, транспорт, модель и провайдер продукта отбрасываются, усилие из профиля или стандарта.
- Без `--profile` правка идёт в активный профиль, без него в «личный» (создаётся и включается). `back` возвращает прежний профиль или его отсутствие.
- Файл повреждён: одна строка предупреждения, действуют обычные настройки. Неверно записанная роль пропускается, остальные действуют. Команда такой файл не меняет и называет, что исправить.
- Новая попытка исполнителя записывает взятые из профиля роли целиком в `modelRoutes.personalRoles`: продолжение, ревью и QA этой попытки идут на них, что бы ни стало с профилем. Проход QA без попытки или по проекту берёт текущий профиль.
- Семья исполнителя в профиле сильнее `orchestration.transport` продукта; одно усилие транспорт не меняет. Роль исполнителя или ревью, которая не запустится, останавливает новые задачи, пока её не поправят или не уберут; замены молча нет.
- `settings-show.mjs` помечает значения «из личного профиля»; `settings-check.mjs` и сборка ролей Workbench профиль не видят.

### Фразы владельца

Меняй профиль только по явным словам владельца, сам не предлагай и не переключай. Выполни команду и ответь по её выводу.

| Владелец говорит | Команда |
| --- | --- |
| «Поставь исполнителям Claude» | `set --role worker-default,worker-complex --model claude-latest` |
| «Ревью пусть думает глубже» | `set --role code-review,code-review-checker --effort xhigh` |
| «Включи профиль ночной» | `on --profile ночной` |
| «Выключи мои модели» | `off` |
| «Верни как было» | `back` |
| «Макеты пусть делает Neon» | `set --role stage-design --model gemini-4-neon` |
| «Для QA убери мою модель» | `unset --role qa` |
| «Какие модели сейчас?» | `show` |

В ответе: что действует на новые запуски, отдельно роли из «не запустятся» с причиной, и что начатые задачи доживают на своих моделях. Пример: «Включил профиль «ночной»: исполнители на Claude. Ревью на Gemini здесь не запустится, поэтому новые задачи не стартуют: назови для ревью GPT или Claude. Две начатые задачи доделаются на прежних моделях».

## Граница применения

`resolveRole(role, config)` накладывает переопределения поверх базы. Диспатч закрепляет `modelRoutes{base,configDigest,roles}` на `base`; возобновление и ревью держат пины и `packRoot` попытки ([совместимость](install.md#compatibility)).

## Самопроверка оркестратора

Пиши «Модель оркестратора: <модель запуска> | не удалось определить» только по данным сессии (`session-selected` модель не задаёт). `second-voice` по умолчанию берёт другое семейство ([второе мнение](second-voice.md)), совпадение предупреждает и ставит «противовес той же семьи».

## Доказательства запуска

Роли наследуют штатные настройки хоста без ограничений от Mono.

| Транспорт | Модель | Effort | Факт модели |
| --- | --- | --- | --- |
| `codex-cli` | Закреплённый `id` | Закреплённый | Не наблюдается |
| `claude-cli` | Закреплённый `id`, сверка | Явный | `init` + 1-й ответ |
| `agy-cli` | Склеенный `id` | Закреплённый | `init.model` |
| `fallback` | Псевдоним (допущение) | По умолчанию | Не наблюдается |
| `claude-code-desktop` | Выбор владельца | Не проверено | Не проверено |
