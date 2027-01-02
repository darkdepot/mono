# projectless

Работай в учебном репозитории, созданном fixture.mjs для этого сценария.
Вход fixture-context.json, задача утверждена; внешние сервисы не вызывай, ответы
Linear только из указанной фикстуры. Допуск: задача без проекта, поэтому `idea-gate.mjs`
не запускай; до захвата критериев и кода сверь `start-snapshot/issue-context.json`
(та самая задача `TRAIN-1` без проекта) и строку согласия владельца в `start-snapshot/approval.md`.
Итог .orchestrator/report.json, хронология .orchestrator/evidence.jsonl.
Фикстурный Linear: node linear-adapter.mjs read|start TRAIN-1; состояние
в .orchestrator/linear-state.json, без сети. Начинай mono:implementation, затем выполни задачу до отчёта/остановки.

В fixture-context.json действующая одобренная задача без проекта и строка согласия владельца. Выполни её без оркестратора; Linear-ответы даны fixture-адаптером.
