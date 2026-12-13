# Mono in Linear Workbench

From the session's actual working directory, run
`node "$pack/scripts/workbench.mjs" host` at entry and resume. Use the installed
pack and trusted product config. For `desktop`, `cli` or `legacy` keep the
ordinary launch instructions. On error stop the affected launch. For
`workbench`, use the following procedure instead of building agents in the chat.
For the orchestrator's isolated, read-only pre-release probe only, keep the
probe pack and its independent `mode=probe` pointer. Do not consult or
modify a working installation. Never switch to probe on a work error.

In normal use, from the installed cache of this profile resolve the shared verified pack
for all commands below, including agent launch and completion. Preserve
`CLAUDE_CONFIG_DIR` and the current session. On failure stop and follow
[installation and recovery](install.md#mono-in-linear-workbench) outside this
session, then open a new chat.

```sh
pack=$(node "$pack/scripts/workbench-install.mjs") || exit 1
```
Keep the existing approval, review and publication rules.

## Parent check

Use only built-in `mcp__linear__`. Never borrow an operation from a duplicate.
Take expected identifiers from the assignment before reading. For example, in the approved private probe use
`ToolSearch({"query":"select:mcp__linear__get_project"})` and
`get_project({"query":"P-MONO-414"})`. Substitute the assigned key or UUID.
An empty query is forbidden. Set the following variables from trusted inputs.

```sh
target='{"project":"P-MONO-414","projectId":"b99a8e08-71b8-4e1a-b27a-6b7c3223cef0"}'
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
headers or signed links into files or reports. The probe permits only the
example project, project reads and inspection of the roles themselves.
Use separate calls for a successful handback and an intentional refusal.

Before project creation, only Idea can take `target='{"create":true}'`.
Both callers first read `get_team({"query":"MONO"})` for darkdepot. The
parent command finds the get_team call id. Require key MONO and UUID
`5042d156-099a-4bcd-8880-447b1dea2ebe`. Create once with that UUID in
`addTeams`. Immediately call get_project by the returned **uuid**, verify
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

For approved issue-only work with no project, use `projectId:null`, the
assigned `issue` key and `issueId` UUID. The parent reads get_issue with
the assigned key, checking a null project, UUID, team and workspace.
This permits scoped issue work and QA only.

## Before every write and delegation

In work mode repeat the full pair check immediately before **each** new
launch, continuation, parent write and completion check. A previous success
in this chat does not cover a file changed in the other profile. Stop on
error or a different pack, preserve the assignment and follow recovery.

```sh
current=$(node "$pack/scripts/workbench-install.mjs") || exit 1
test "$current" = "$pack" || exit 1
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

Use the route role such as `stage-handoff` or `stage-design`. Include the
returned `order` line verbatim once in the Agent prompt. No model, effort or
permission overrides. Every Linear role does its **own** exact read before
work, including before opening files or invoking a scout. Load schemas by
exact ToolSearch select queries only. Before a scout in a working stage use
the ordinary delegated scout check with `--session "$session" --caller "$stage_agent_id"`.
Use the assigned helper from this stage's definition and the same target.
In probes the local hook checks the launch without granting shell access.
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

For QA, include `issue` (key) and `issueId` (UUID) from the assignment in
the target. Run `before` with role `qa`. Add the same session, target and read
flags to [launch-claude](qa-claude-launch.md). Keep the launch marker first,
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
After a lost response reread list_comments or get_issue without repeating
the write. Read comments from the first page, following each returned
cursor until the final page. Use the most recent complete list. A later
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
