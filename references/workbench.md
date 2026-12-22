# Mono in Linear Workbench

From the session's actual working directory, run
`node "$pack/scripts/workbench.mjs" host` at entry and resume. Use the installed
pack and trusted product config. For `desktop`, `cli` or `legacy` keep the
ordinary launch instructions. On error stop the affected launch. For
`workbench`, use the following procedure instead of building agents in the chat.
For the orchestrator's isolated, read-only pre-release probe only, keep the
[prepared candidate](../HANDBOOK.md#workbench-role-validation) and its
independent `mode=probe` pointer. Preserve HOME, `CLAUDE_CONFIG_DIR` and
session registration. Skip the installed pack resolver. Add `--probe` to
`workbench.mjs product`, `before`, `after` and `agent-launch.mjs check`.
Never switch to probe on a work error or to work on a probe error.

In normal use, resolve the verified pack for this profile from its active publication
for all commands below, including agent launch and completion. Preserve
`CLAUDE_CONFIG_DIR` and the current session. If a newer verified publication is ready,
adopt it read-only in this same chat (Read the rules list named by U3, each rule file
whole in one Read, and the unique role record; let the installer record adoption) and
continue with the newly resolved `$pack` without writing any visible message to the owner
about the version or transition. Only if Mono is not installed or the profile is unprepared,
follow [installation and recovery](install.md#mono-in-linear-workbench) outside this session
and open a new chat.

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
```
From this same directory run `node "$pack/scripts/workbench.mjs" product`.
On a fresh Claude chat where no Linear call, helper launch, compaction or
disconnect has happened yet, `product` waits up to 8 seconds for the built-in
`mcp__linear__*` catalog delta to appear in the session journal (re-verifying
the process and bundle before returning) and reports that built-in Linear tools
have not loaded if the wait expires; loaded roles or Desktop Linear tools never
count as built-in readiness, and revocation or post-compaction loss fails
immediately without waiting.
Use its `product`, `config`, `root` and `teamKey` for the whole session, including
settings checks, QA, watcher and worker state. Verify `mode` matches the intended
run. The session accepts a pinned physical checkout or a fresh Git worktree
with reciprocal links to its registered common directory and the trusted
commit in its history. No folder-name or shared-parent matching. Never
use config or choices from a separate clone or choose a different product by
argument. Run commands from the registered checkout root. If the parent
visited a subdirectory, return to the root first. Its history remains
usable only for physical directories in this same Git checkout. A link, nested repository or missing directory requires a new chat. Keep the
existing approval, review and publication rules.

In an Antigravity Workbench session (signed Linear Coding Worker with an
`antigravity` or `agy` child process), `workbench-install.mjs`, `workbench.mjs
host` / `product`, and worker commands (`dispatch`, `spawn`, `resume`, `retire`)
verify `ANTIGRAVITY_CONVERSATION_ID`, the live Antigravity process start time,
and `packRoots.antigravity` (`~/.gemini/config/plugins/mono` with valid
`.mono-agy-install.json` and release tree) without touching `~/.claude`. Missing
session identity or Antigravity pack metadata fails closed. Claude-only checks
(`before`, `after`, `--probe`, PreToolUse hooks and Claude QA subagent logs)
still require a Claude Workbench session; in Antigravity `dispatch.mjs`,
`--target` and `--read` are optional while `teamKey`, matching `issueKey` and
`issueId` in `issue-context.json` or `{issueId, issueKey, comments}` in
`--owner-comments`, and shared-team `targets` remain enforced.

## Parent check

Use only built-in `mcp__linear__`. Never borrow an operation from a duplicate.
Take expected identifiers from the assignment before reading. For a synthetic assignment use
`ToolSearch({"query":"select:mcp__linear__get_project"})` and
`get_project({"query":"P-Q-23"})` (or in the new Linear tool set,
`ToolSearch({"query":"select:mcp__linear__RetrieveEntities"})` and `RetrieveEntities` for `{"entities":[{"type":"Project","id":"P-Q-23"}],"selectByType":{"Project":{"identifier":true,"url":true,"teams":true,"leadTeam":true}}}`). Substitute the assigned key or UUID.
An empty query is forbidden. Set the following variables from trusted inputs.

```sh
target='{"project":"P-Q-23","projectId":"00000000-0000-4000-a000-000000000001"}'
check=(node "$pack/scripts/workbench.mjs" before --target "$target")
"${check[@]}" --role handoff
```

No session variable or read id is needed for the first check. The command
matches the Claude process directly under Linear Coding Worker to its
profile's `sessions/<pid>.json`, PID start in UTC and working directory.
It requires one matching parent call and verifies its successful response.
Use the returned `session` and `read` as `session` and `read_id` below.
Pin them for subsequent checks in this assignment with
`check+=(--session "$session" --read "$read_id")`. A new assignment needs
its own read. On ambiguity start a fresh chat. Never pick the newest file.
Keep only ids. Never copy transcripts, upload
headers or signed links into files or reports. In a private probe substitute the exact `probe` key and UUID registered
for this product. Send **both** identifiers from parent to Handoff and from
Handoff to the scout. In each prompt give the exact short key for
`get_project.query` and the expected UUID to compare with `uuid`. A UUID
alone does not tell the scout which short key to expect. Read only that
project and inspect the roles themselves.
Use separate calls for a successful handback and an intentional refusal.

Before project creation, only Idea can take `target='{"create":true}'`.
Idea and its Linear scout must each wait for their own successful
`ToolSearch({"query":"select:mcp__linear__get_team"})` (or `select:mcp__linear__RetrieveEntities` / `select:mcp__linear__ListTeams`) before reading the team.
Each caller first reads `get_team` by the registered key, for example
`get_team({"query":"Q"})` (or `RetrieveEntities` with `{"entities":[{"type":"Team","id":"Q"}],"selectByType":{"Team":{"key":true,"name":true,"url":true,"retired":true}}}`). The parent command finds the team read call id.
The response lacks a workspace field. Require both the exact key and team
UUID previously verified together in the registered workspace. Create once with that UUID in
`addTeams` (`teams` in `CreateProject`). Immediately read the project (`get_project` or `RetrieveEntities` with `selectByType: {"Project":{"identifier":true,"url":true,"teams":true,"leadTeam":true}}`) by the returned **uuid**, verify
workspace, team and project, and give the parent the identifiers to read
independently before the next assignment. An interrupted or refused write
stops work. The parent must reconcile through read-only queries, including
list_projects for the assigned team if no UUID came back. Never retry creation.
Before a write, Idea may search for duplicates and inspect other projects.
These reference reads grant no access to write to those objects. To link
an approved initiative include its trusted UUID as `initiativeId` in the
target and only this UUID in `addInitiatives`. For an owner reply before
creation add `--caller "$stage_agent_id"` to both checks. Continue only
the original assistant by id via SendMessage. If the owner confirmed
the initiative after the search, add its UUID to the same target, keep
the original read, repeat both checks and send the new order line to
that assistant. Use this target for the final check. Never spawn a second Idea to continue creation.

Before creating a new standalone issue with no project, only `mono:issue` (`--role issue`, launch check `--role stage-handoff`) can take `target='{"create":true,"projectId":null}'`.
The parent reads the registered team (`get_team({"query":"Q"})`, `RetrieveEntities` with `{"entities":[{"type":"Team","id":"Q"}],"selectByType":{"Team":{"key":true,"name":true,"url":true,"retired":true}}}`, or `ListTeams({"query":"Q"})`) and confirms both key and UUID.
`mono:issue` waits for its own successful `ToolSearch({"query":"select:mcp__linear__get_team"})` (or `select:mcp__linear__RetrieveEntities` / `select:mcp__linear__ListTeams`), reads the registered team with the same `selectByType`, creates exactly one standalone issue (`save_issue` without `id` / `CreateIssue`) with that registered team UUID and no project (another team, any project, or a second create is refused), and immediately reads it back (`get_issue` or `RetrieveEntities` with `{"entities":[{"type":"Issue","id":"<uuid>"}],"selectByType":{"Issue":{"identifier":true,"title":true,"project":true,"team":true,"url":true,"description":true}}}`) by the returned **UUID**, verifying key, UUID, team, workspace and null project before any further write or handback (and repeats that UUID read-back if an `UpdateIssue` response omits `identifier`, `url` or `project`).
To read team workflow states or issue comments in the new tool set, `mono:issue` passes `selectByType: {"Team":{"issueStates":true,"key":true,"name":true}}` or `{"Issue":{"identifier":true,"project":true,"team":true,"url":true,"comments":true}}`.
Within that same session (including `--caller` continuation of the same `issue` agent), `mono:issue` may write its own stage comments and record updates on that newly created issue; never spawn a second `issue` agent for the same creation.
`mono:issue` prints the created issue key and UUID explicitly, and `workbench.mjs after` returns them under `created` (`{"issue":"<KEY>","issueId":"<UUID>","projectId":null}`), so the orchestrator can hand them to the operator to register the UUID in `targets.standaloneIssueIds` in `products.json`.
Until that UUID is registered in `targets.standaloneIssueIds`, Delivery (`dispatch.mjs`) and every other role still refuse the issue («цель не зарегистрирована за продуктом»).

For approved issue-only work with no project after registration, use `projectId:null`, the
assigned `issue` key and `issueId` UUID. The parent reads the issue (`get_issue` or `RetrieveEntities` with `{"entities":[{"type":"Issue","id":"<key>"}],"selectByType":{"Issue":{"identifier":true,"title":true,"project":true,"team":true,"url":true,"description":true}}}`) with
the assigned key, checking a null project, UUID, team and workspace.
This permits scoped issue work (`orchestrator`, `issue`) and QA only.

## Before every write and delegation

In work mode repeat the full pair check immediately before **each** new
launch, continuation, parent write and completion check. A previous success
in this chat does not cover a file changed in the other profile. If the active
verified publication moved to a newer `$current` pack folder, adopt that
publication read-only via U4 in this same chat (Read the rules list, each rule
file whole in one Read, and the unique role record), wait for the installer to
record adoption, update `pack=$current` and continue silently without writing
to the owner about the version or transition. Stop on verification error,
preserve the assignment and follow recovery.

For U12 local Handoff rights verification in test sessions (any Claude ID present
in U27 sources, including `publication.testIds` and completion receipts), `before --role handoff`
always returns the local `handoff-check` role with zero Linear write tools and explicit
`disallowedTools`, guarded by a separate non-background `PreToolUse` delivery-ban hook on `^mcp__`
(`onFailure: "block"`). The parent, `handoff-check`, and `handoff-linear-scout` read only the
assigned project; `handoff-check` writes its proposed `mcp__linear__save_comment` JSON to a local
file, and `after` evaluates that description through the real `inspect`/`replay` path using the
checked bundle's work Handoff rights (`разрешило бы`, `отказ`, or `недоказательство` on early
mode/connection refusal) with zero delivery attempts. U25 hands over acceptance sessions one by
one only after work adoption, expected U12 allow, and zero deliveries.

```sh
current=$(node "$pack/scripts/workbench-install.mjs") || exit 1
pack="$current"
```

For **each** parent Linear write, pipe the exact proposed arguments to
the check in memory. Example for an assigned project in work mode only.

```sh
printf '%s' "$arguments" | "${check[@]}" --tool mcp__linear__save_comment
```

Require exit 0 and `allowed:true` for that tool. Send exactly that object
immediately, then read it back. Any change requires another check. A read alone
never grants permission. Use UUIDs. First read get_issue with id, uuid, teamId,
projectId and url for each referenced issue, get_document for a document and
list_comments on its exact parent for a reply or edit. After creating an
issue, reread it by UUID and match both identifiers before any further
write or handback. Do not combine parents.
Use a checked team for labels. Stop on any unconfirmed parent.

Before **each** stage delegation or continuation, run the role command
above with the actual stage id (Design uses only the selected
`design-paper`, `design-wonder` or `design-figma`). Use the returned
`name`, `definition`, `started` and `helpers`. Also run the ordinary launch check.

```sh
node "$pack/scripts/agent-launch.mjs" check --host claude-code --role "$stage_role" \
  --config "$config" --definition "$definition" --name "$name" --session-started "$started" \
  --session "$session" --target "$target" --read "$read_id"
```

Use the route role such as `stage-handoff` or `stage-design`. For continuation
add `--caller "$stage_agent_id"` to both commands and send only to that
verified agent with SendMessage. Check its previous delivery first.
A continuation carrying an order must repeat that same assignment.
Only the approved initiative addition for Idea above can change it. Include the
returned `order` line verbatim once in the Agent prompt. No model, effort or
permission overrides. Every Linear role does its **own** exact read before
work. In the stage and Linear scout prompts require a successful
`ToolSearch({"query":"select:mcp__linear__get_project"})` before get_project,
even when visible. A late load cannot repair an earlier read. Reject the
result, return «нет загрузки инструмента» and do not relaunch the helper.
Wait again and compare `uuid`, the short `id`, the workspace in `url` and
`teams[].id` with the assignment before any other action, even reading the
task file. Keep these calls sequential. Before creation use get_team as above.

When a working stage needs a scout, start it with just the assignment and
a request to confirm the target and return `READY`. Take `stage_agent_id`
from that Agent result. Wait for completion and verify `after` below.
Repeat `before` and `check` with `--caller "$stage_agent_id"`. Send the
verified id and assignment to that same stage via SendMessage. Never guess
an id or look through other logs. Delivery alone does not mean the stage
has finished. In the continuation the stage verifies the target again,
then runs the delegated check for its assigned scout, for example for code

```sh
node "$pack/scripts/agent-launch.mjs" check --host claude-code --role scout --kind code \
  --delegated --session "$session" --caller "$stage_agent_id" --config "$config" \
  --name "$scout_name" --definition "$scout_definition" --session-started "$started"
```

Wait for the scout's final reply and check `after` before using it. Wait
for the stage's own final reply before its next `after`. In probes the
local hook checks the launch without granting shell access.
The builder and scouts without Linear keep their existing tools.

After **each** invocation, even an empty handback or refusal, run the
complete check, including for nested helpers. Require successful completion
in both logs before accepting any result. For a failed call report the
diagnostic without relaunching the assistant. Use the child id from the Agent result and the assigned
name. The command resolves the originating Agent or Task call id through
the child's metadata. Match the first recorded instruction to the exact
prompt. Only host notices with both `rowSource="harness"` and `isMeta=true`
are excluded. A forwarded continuation also has `isMeta=true` and must
match its own SendMessage. If the host also supplies that id, add `--call "$call_id"`.

```sh
node "$pack/scripts/workbench.mjs" after --agent "$agent_id" --name "$name" \
  --session "$session" --read "$read_id" --target "$target"
```

### Worker and QA assignments

For a shared team, check the [registered targets](install.md#register-products-outside-chats)
before assigning an existing project or standalone issue. After creating
and verifying a new project or standalone issue, register its UUID outside the chat
(`targets.projectIds` or `targets.standaloneIssueIds`) before the next assignment or dispatch.
An exact read of a sibling project or unregistered standalone issue cannot authorize it.

For `orchestrator/dispatch.mjs` in Workbench, add `issue` and `issueId` from
the assignment to the expected project target. Read the project, then call
`get_issue` with full description. For a standalone issue use
`{"issue":"Q-1","issueId":"<UUID>","projectId":null}` and just `get_issue`.
Pass `--target "$target" --read "$read_id"` for that initial call. Keep
the returned description intact in `issue-<KEY>.md`. Use the Linear UUID
in `issue-context.json` or, for standalone tasks, export `--owner-comments`
as `{issueId, issueKey, comments}`. Write it and any `--source-comments` read to
separate new files directly in `~/.mono-agent-workflow/decisions` (mode 0700).
Use absolute physical paths without links. Remove the files after use and
repeat both applicable reads before retrying a saved request.
Run from the matched directory with
the exact config and root from `product`. Clear Git directory and index
overrides before starting. Retry only with that attempt’s saved `spawn.json`.
Before retry or resume, refresh `get_issue` in this session. The assignment
saved by dispatch must match the registered product and the task’s current
identity. A retry also checks the description, saved snapshot and exact
`dispatch.md`. Resume under the same product root and use its workspace
for task changes. For an unregistered attempt without a verified prompt,
refresh the snapshot and repeat dispatch. For a registered legacy worker
without a Workbench assignment, first check the worker and deploy state.
Keep the original environment for continuation if available. When a new
attempt is needed and permitted, follow the [retirement rules](orchestration-dispatch.md#worker-transports)
with `retire.mjs --mode retry` for the exact attempt, verify removal and
then use `dispatch.mjs --approach-changed`. Preserve the pins and registry
history. An open or merged deploy precludes retry retirement. Run retire
from the original product directory with its exact root. A pending or
reverted pre-application requires fresh dispatch with `--preapply`. Check
the exact `PREAPPLY` mandate in the ledger even when the base already
contained all files. Retirement checks the registry and any unfinished
plan under lock, including legacy pins and both sources of reports.

For `qa.mjs state-write` copy the `workbench` object from `product` to the
top level of the refreshed state. Include `issueId` on each task, and on
any project member without a task row. Read each via `get_issue` in this
session. If concurrent reads disagree, read the issue again after both
finish. List each project task exactly once in its own project. A standalone
task requires an explicit null project in the response and state.

Before publishing working QA expectations, read the task via `get_issue`.
In the expected JSON include the `workbench` object from `product`,
`issue` (key), `issueId` (UUID), `projectId` (UUID or explicit null),
`head`, `scope` and the physical `evidenceRoot` at `<root>/qa/<issue>/<head>`.
Project scope also requires `project` equal to `projectId`. Refresh the
project state first. In `build` list each implementation task and its exact
head once, omitting stages, canceled tasks and duplicates. Verify every
member with get_issue in this session, including the closing task. Keep these
fields on the independently prepared expectations through any scenario
selection. Republish older expectations with these identities after a
fresh read. Launch checks them again before opening the pass.

For working QA, include `issue` (key) and `issueId` (UUID) from the assignment in
the target. After the parent reads the project, it must also call `get_issue`
and verify the assigned key, UUID, project, team and workspace before `before`
with role `qa`. For an issue without a project the single parent `get_issue`
is sufficient. The tester still performs its own checks. Add the same session, target and read
flags to [launch-claude](qa-claude-launch.md). Manual `open` is unavailable
in Workbench. Add `--launch-id <launch.id>` to every `progress` command and
`publish --part report`. Use `progress start` only to resume the open pass
from this session. Start a new pass through `launch-claude`, including
after an interrupted launch with mismatched progress.
For the isolated QA probe use `agent-launch.mjs check --role qa --delegated
--probe` with the same definition and registered project target, without
an issue. The probe has only `Read` for its own definition.

For working QA keep the launch marker first,
then `mono-qa scope: <launch.scope> <launch.head>`, then the order line.
The tester can return the single fenced report in the message of a
successful SubagentHandback or as terminal text before that control call.
Both forms require SubagentHandback and a matching tool result with
explicit success. Terminal text alone does not authorize publication.
After an intermediate pause, resume the same tester with SendMessage.
Match the exact publication prompt for this launch, agent and turn both
before writing and when confirming. Read resources and comments again on
every new turn and after the last write, including passes without video.
Retry a failed read with fresh evidence. Require the same regular file in the pass folder at
turn start and before PUT. Once the first upload is prepared, the tester
uses Bash only for one exact transfer per fresh preparation. Use Read for
the body. The orchestrator handles the independent download.
If independent comment or resource verification fails, wait for the
failed call to finish. Reread the issue by UUID and all pages from the
beginning before sending a continuation. Retry confirmation for the same
launch. A failed recheck of the target revokes the previous confirmation,
including when beginning another publication turn. An overlapping call
or a successful read of a different target cannot repair a failed read.
After a lost response reread list_comments or get_issue without repeating
the write. Read comments from the first page, following each returned
cursor until the final page. Read list_comments in small pages via limit
(for example limit: 5); if Claude Code persists a large response to a file
instead of inline JSON, restart from the first page without cursor using a
smaller limit (down to 1). Use the most recent complete list. A later
missing or changed comment invalidates the previous proof. Close the turn.
After the tester's final reply and delivery receipt, the orchestrator must
independently call get_issue with the assigned UUID and list_comments
with that issueId through the last page, even without video. Wait for
both results and use that exact report and download for confirm-publication.
Earlier observations can block duplicates but cannot confirm the turn.
Keep the normal verify-claude, publication and read-back
sequence. QA uses its five operations. On receiving the full task, read
get_issue by key and again by UUID, including id, uuid, projectId, teamId and
url. Pass that UUID in issueId for comments and in issue for both attachment
operations. Use the exact foreground curl command in the publication
prompt with every signed header in order. Require the full resource list
and unambiguous report before uploading. The signed PUT destination must
be HTTPS on `storage.googleapis.com` under `/uploads.linear.app` followed
by the exact asset path. Keep the query intact. Require HTTP 200, 201 or 204
before linking the exact unsigned assetUrl. Check the preparation's
issueId, finalize target and title. Match the attachment id, title and
exact HTTPS path at uploads.linear.app on read-back. Only the temporary
query may change. Never copy signatures to reports.
A lost or unreadable write response permits reconciliation. If the first
read finds nothing, end the turn and begin a new one with the same helper
to read again. An uncertain write never grants a repeat.
Verify again after publication. Report role, cause and recovery on refusal.
