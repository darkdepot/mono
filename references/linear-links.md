# Ссылки в Linear

| Сущность | Формат |
| --- | --- |
| Проект | Голый `P-<TEAM>-N` |
| Задача | Голый `<TEAM>-N` |
| Документ или инициатива | `[точное название](<url>)` |

Linear превращает голые идентификаторы проектов и задач в чипы; сырые URL, именованные ссылки и ручные теги остаются текстом. У документов и инициатив нет чип-идентификаторов. Не пиши статус рядом с чипом. Сверяй сущности по `id` или `uuid`, никогда по названию.

В зафиксированных контрактах слово “chip” для документа означает именованную ссылку: IS-019/IS-021 (`references/contracts/issue.md`) подразумевают именно её для PRD и Tech Spec, их текст не меняется. Ссылки на проект, PRD и Tech Spec по-прежнему запрещены для задач без проекта (`issue-only`), включая именованные ссылки; обычная строка `Тематический проект:` остаётся разрешённой.

## Узкие запросы Linear MCP

Запрашивай только нужные поля через `select` / `selectByType`, окна через `offset` / `limit` и поиск маркеров через `grep` (`mode: "rich"` для блоков кода).

- **Обратное чтение статуса после `UpdateIssue` или `UpdateProject`** (без `comments` и `description`):
  ```json
  {"entities":[{"type":"Issue","id":"MONO-123"}],"selectByType":{"Issue":{"status":true,"updatedAt":true}}}
  ```
  Для проекта: `{"type":"Project","id":"<uuid>"}` с `selectByType: {"Project":{"status":true,"updatedAt":true}}`. Для проверки свежести PRD до записи: `{"type":"Document","id":"<uuid>"}` с `selectByType: {"Document":{"updatedAt":true}}`.
- **Открытые задачи проекта (`ListIssues`)**:
  ```json
  {"view":{"type":"Project","projectId":"<uuid>"},"filter":{"statusType":{"$not":["completed","canceled","duplicate"]}},"limit":25,"select":{"identifier":true,"title":true,"status":true,"labels":true,"updatedAt":true}}
  ```
- **Проекты команды в работе (`ListProjects`)**: сначала ищи по имени `Delivery`; если пусто (неизвестное имя статуса в обычном Linear молча возвращает пустой список), ищи по типу `started`. В пустом Linear и этот список может быть пустым, потому что первый проект останется в `Backlog`, поэтому из пустого списка нельзя делать вывод, что проектов в работе нет: тогда смотри незакрытые проекты команды (`statusType: {"$not":["completed","canceled"]}`) и их записи о старте (`mono-package: start`, `mono-idea: approved`):
  ```json
  {"view":{"type":"Team","teamId":"<uuid>"},"filter":{"status":{"$is":"Delivery"}},"limit":25,"select":{"identifier":true,"name":true,"status":true,"updatedAt":true}}
  ```
  ```json
  {"view":{"type":"Team","teamId":"<uuid>"},"filter":{"statusType":{"$is":"started"}},"limit":25,"select":{"identifier":true,"name":true,"status":true,"updatedAt":true}}
  ```
  ```json
  {"view":{"type":"Team","teamId":"<uuid>"},"filter":{"statusType":{"$not":["completed","canceled"]}},"limit":25,"select":{"identifier":true,"name":true,"status":true,"updatedAt":true}}
  ```
- **Окно комментариев (`RetrieveEntities`)**:
  ```json
  {"entities":[{"type":"Project","id":"<uuid>"}],"selectByType":{"Project":{"comments":{"offset":0,"limit":20,"select":{"id":true,"createdAt":true,"body":true}}}}}
  ```
- **Поиск машинного блока в документе через `grep`**:
  ```json
  {"entities":[{"type":"Document","id":"<uuid>"}],"selectByType":{"Document":{"url":true,"updatedAt":true,"parent":true,"workspaceLevel":true,"body":{"grep":{"pattern":"mono-brief","mode":"rich"}}}}}
  ```
  Для комментариев после `PostComment`/`EditComment` достаточно подтвердить запись по возвращённому `id` (или узким окном последних комментариев без `description`). Поле `status` у `Issue` это строка (`status: true`, без вложенного `select`), оператор равенства в фильтрах `$is`, отрицания `$not`.

## Статус проекта

Linear принимает статус проекта только как `status.id` (UUID). Отдельного инструмента со списком статусов нет, поэтому номер статуса узнавай из уже существующих проектов пространства, включая архивные (`ListProjects` с `view: {"type":"All"}`, `archiveMode: "all"`, `select: {"status":{"select":{"id":true,"name":true}},"statusType":true}`):

1. Сначала ищи статус Mono по точному имени (`filter: {"status":{"$is":"<имя>"}}`): `Idea`, `Discovery`, `Ready`, `Delivery`, `Completed`, `Canceled` (для отсрочки `Backlog`). Где статус есть, всё работает как раньше.
2. Нет такого имени (неизвестное имя молча возвращает пустой список): бери стандартный статус нужного типа (`filter: {"statusType":{"$is":"<тип>"}}`):
   - `Idea` -> `backlog`
   - `Discovery`, `Ready` -> `planned`
   - `Delivery` -> `started`
   - `Completed` -> `completed`
   - `Canceled` -> `canceled`
3. Номер статуса нигде не виден (например, в пустом Linear ещё нет проектов с таким статусом): новый проект создавай без поля `status`, а переход статуса у существующего пропускай, скажи об этом одной строкой в итоге этапа и продолжай. Отсутствующий статус работу не останавливает; создавать статусы в Linear не проси.

После смены статуса подтверждай запись узким обратным чтением (`status`, `updatedAt`). Разрешение на работу дают записи в комментариях проекта (`mono-idea`, `mono-package: start`), а не название статуса. Стандартный `Backlog` сам по себе не означает «отложен» (в нём оказывается и первый проект в пустом Linear): отложенный проект узнавай по записи в комментариях проекта.
