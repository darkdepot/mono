# Вход и старт

Читай config/Git/базу; диспатч задаёт ветку/контекст, иначе свежие Linear/комментарии.
Допуск/Context seam/PC-016/PC-019 — worker-contract; Handoff-находки закрыты/приняты/отложены.

До capture-criteria и любой записи кода — одна проверка старта:
без диспатча `node <pack-root>/scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>`;
с диспатчем — start gate и сразу к работе (двухфазный handshake только если диспатч явно передал `gates`). Установленный пак,
свежий снимок. Отказ/ненулевой код/не `pass`: нет входа `blocked`, целостность
`needs-human`. Утверждение из контекста/фикстуры отказ не заменяет; legacy-migrate
не допуск. Отчёт остановки в файл и сессию, публикация по worker-contract.
Чужая задача/проект в снимке или утверждении — `needs-human` до кода/захвата.

Диспатч: прямой старт по `worker-contract` (без паузы на подтверждение; при явных legacy `gates` — ack/read-back). Самостоятельно:
утверждённый пакет/старт, Ready (старый Discovery без Ready) → Delivery и обратное чтение
(отдельный `mono:check delivery` добровольный); issue-only-lane: только Issue → started/read-back.

После допуска, до кода, из корня рабочей копии:
`node <корень>/scripts/delivery-state.mjs capture-criteria --issue <KEY> --attempt <N> --issue-file <file> --root <delivery-root>`
(file: snapshot/issue-<KEY>.md либо стартовое чтение Issue; самостоятельно
`--root .orchestrator` абсолютным путём). `<delivery-root>/reports/<KEY>-criteria-a<N>.json`
неизменно, не коммить. Отказ захвата — blocked, без выдуманных критериев.
Чужие движки/помощник уроков не нужны.

Устаревшее задание/иной риск/пакет — стоп. Старт в capsule.decisions/отчёте,
без комментария. Resume: сохранить сделанное/чужое, не повторять применённое.
Blocked by в пакете: сначала отчёт/влитой коммит предшественницы, main после посадки.
Нет входа — blocked, summary дословно «нет отчёта предшественницы»; обещанного нет —
scope-drift-needs-handoff, не строй заново. Старый отчёт без criteria: только коммит.
Самостоятельно входы из Linear/GitHub.
