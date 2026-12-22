# Orchestration Policy: Delivery

Part of the `mono:orchestrate` control-plane policy. `references/orchestration.md`
holds the always-read part and the map of parts. Read this part before the watcher
starts, while `workers.json` holds an entry or a worker report or capsule is
unreconciled, and before QA, merge or deploy of a shipped Issue.

## Independent QA before merge

After every confirmed green ship, resolve the recipe from the product config's
`qa` block (with `.agents/mono-workflow.choices.json` laid over it) or the
product's explicit `<!-- mono-qa product: NAME -->` record in
`references/qa-recipes.md`. Examples, `workflows.qa`, `qaAuth`, assignment
files and a `qa` block of switches only do not connect a product. The gate is on
by default (`qa.beforeMerge`, pack default `true`). One line `"qa":
{"beforeMerge": false}` turns it off, recipe or not: merge does not wait for a
tester and closeout records «тестировщик по запросу»; run `mono:qa` on request
and once before a release.

On without a recipe: do not launch a tester; merge as before and record
«тестировщик ещё не настроен» (the gate's `setup: "recipe"`). After that task's
merge, compose the recipe on the host:
[Recipe setup](qa-recipes.md#recipe-setup-by-the-agent). A failure gets its
reason line and the next delivery task tries again while the gate stays on.
Attempts the host listed with a confirmed green Ship when the recipe was
written merge as before it. An attempt the install listed the same way when the
release turned the gate on (`qa/tester-default.json`, written once per state
root by `pack-install.mjs` or `qa-setup.mjs installed`; worker-written dates never count)
keeps the earlier order to the end: no recipe then means «тестировщик не
подключён», even after a recipe was written.

For connected products launch **mono:qa on the host**, on role `qa`, outside the
worker's copy. Use [Claude launch](qa-claude-launch.md) for Claude or
[`qa.mjs launch-gpt`](qa-gpt-launch.md) for GPT on a terminal recipe. Give the
tester the task, approved PRD/design, current PR head, confirmed
ship certificate, current main as test-merge base and recipe. Save its expectation
list before actions. The tester publishes the saved QA report, certificate and
main recording on the checked issue. The orchestrator reads them back and
confirms the publication. The project pass also publishes its report in the Project.
Worker self-assessment cannot replace this pass. With recipe
`earlyStart: true` (off by default) launch as soon as the code phase report is
confirmed and the PR head is published, before green ship; the certificate is
saved at once and checked with ship only after the same head's ship certificate is
read back. If the head changes first, that saved report is the carry source for the
new head (checked without ship, never a gate by itself).
Merge still waits for green ship and green QA of one and the same head.

Failed/unverified holds merge and wave installation. The certificate's `bugs` are
triaged: only `blocking` ones (an acceptance item fails, a passing item regressed,
data, security, crash) hold merge. Send them, with steps, expected/actual and
evidence, to the same worker session on the same branch: a plain resume whose
resume file lists them, no «Изменение задачи» and no new attempt; the task
contract does not change. The fix head passes the gate like any fix after a round
(fast path: the worker's full verification; strict path: the next round while
one is left, else the exits below). `successor` bugs never hold
merge: `qa-status` lists them as `successors`, and after merge the task's Linear
writer files each row of `lists.separate` without `link` as a new Issue; visual remarks
(`lists.polish`, `why: visual`) are not filed, they wait for the polish task. From the second pass on a task, before the pass,
write `purpose`, `recipeDigest` (`qa.mjs digest`, saved for every pass) and the
`recheck` block (prior head, its report/expectations, `live` items with reasons:
screens of touched files, `smoke`: a short smoke set) into `task-expected.json` per
`mono:qa`; failed/unverified, new and changed items run live too, the rest carry.
A full task pass instead needs `fullPass: {reason}`; the full list once more at the
last gate before merge is `fullPass: {reason, final: true}`, once per task. The
certificate check refuses a second pass with neither. Project, release and
acceptance passes stay full. Never narrow `expectedItems` by hand: the script
cannot catch that, the host is the trusted boundary. Recheck disputed items
yourself; keep false alarms in the report with the removal reason. Missing/contradictory expectations stay unverified until a
recorded decision; changed user-visible behavior goes to the owner before rerun.

### Current host inputs

In Workbench first apply [the dispatch and QA bindings](workbench.md#worker-and-qa-assignments)
to the snapshot, command flags and state refresh.

Only the host writes `<root>/qa/state.json`, always through `qa.mjs state-write --root
<root> --file <state.json> --expect <revision>` (under the state mutex `qa/state-mutex.db`, which Deploy
holds with one snapshot from its last QA check through the merge). Read the file's
`revision` (0 without one) before reading Linear and GitHub and pass it as `--expect`;
each write and each Deploy merge (under the same mutex, gated or not; it also marks the
merged row `mergedAt`) advances it, and a write over a newer revision exits 2 with `{state:
"stale", revision}`: read, refresh and write again. Refreshed from **all paginated**
Project Issues in Linear and their current GitHub heads before preparation,
merge, landing record, and installation verification. Missing/unknown facts are
blocking. Keep it outside every worker grant; never accept it from a worker.
Each `tasks[KEY]` has the exact current `head` and explicit `project` (ID or null).
For a task with approved screens, add `screenDesigns` to that row and save the
same `{manifest, images, files}` entries in its task expectations. `files` selects
the altered screen PNGs from a project-wide snapshot. Project expectations
include the bindings of every member task in the tested build.
Each `projects[ID].issues` row has `issue`, `head`, `statusType`, `labels` (names)
and `mergedAt`: the freshly read GitHub PR `merged_at`, or explicit null for an
unmerged PR. Missing merge progress blocks; Linear status never implies landing.
Include stage Issues too, with their actual labels. Build composition
contains every non-canceled/non-duplicate implementation and its source PR head,
including shipped work, excluding label `Этап`; it is independent of the QA result.

In Workbench include the [registered product and task identities](workbench.md)
in both task and project expectations before publishing.
Before QA, save `<root>/qa/<KEY>/<head>/task-expected.json` using the inputs of
`scripts/qa-certificate.mjs` (base, kind, evidenceRoot, expectedItems, taskCriteria).
`expectedItems` is an array of `{id, source, expectation}`; freeze exact text/source,
not IDs alone. With `qa.skills`, run `skills-select.mjs` with `configFile`, worktree,
base/head, `expectedFile` (independent task inputs), `taskExpectedFile` and `output`
before the pass. It appends scenario × host entries to the new task-expected.json.
`purpose: change` respects perChange; release/acceptance select the complete catalog.
Never call a selected scenario no-behavior or excluded; failed/unverified holds merge.
Save `task-report.json` with the certificate string before publishing to Linear.
For final QA use `project-expected.json` and `project-report.json` at the final
Issue/head. Save every `<scope>-expected.json` and `<scope>-report.json`, with or
without `kind`, only through `qa.mjs publish --root <root> --issue <KEY> --head <SHA>
[--scope task|project] --part expected|report --file <json>`: it writes under the task
mutex Deploy holds from its last QA check through the merge. Save expectations independently before the pass, never extract IDs,
kind or composition from the completed certificate. The gate overwrites task,
head, scope, recipe source, mode and task ship from current inputs; base remains
the tested base. Moving main alone does not restart QA.

### QA publication

Use the installed `scripts/orchestrator/qa.mjs` for each host step below. All
commands take `--root <state> --issue <KEY> --head <SHA> [--scope task|project]`.

1. Under orchestration use [Claude launch](qa-claude-launch.md) after saving
   expectations or [`launch-gpt`](qa-gpt-launch.md) with the expectations file.
   In an owner session run `open --config <file>
   --family gpt|claude --model <session model> --effort <session effort>
   --main-video <absolute path in the pass folder>`. For a short `no-behavior`
   pass use `--video-omission-reason <reason>` in place of the video flag.
   The opener records `<scope>-launch.json` with the launch id, video path or
   omission reason and returns any progress pass number. A resumed pass keeps
   the same launch id. Opening another pass gives a new id even on the same head.
2. GPT writes its report and certificate in `gpt-<launch-id>/` under the pass
   folder. Only this subfolder is writable by that session within the pass folder.
   The expectations, progress, launch and confirmation files are host-owned.
   `launch-gpt` validates, saves and settles its own result. With Claude or
   owner QA, the host uses `publish --part report --file <report.json>` and
   settles progress when present. The report carries the launch id and video path.
3. The tester publishes every verdict, including `failed` and `unverified`.
   GPT uses its separate publication turn. On Claude, continue the same helper
   by id with the task from `publication-claude-begin`. After the pass closes,
   that command verifies the model and the complete report returned in the
   helper's session journal. It records the verdict next to the launch and
   removes any previous publication confirmation for that launch. In an owner session,
   the tester saves, publishes and reads back within that session. Use
   `publication-body --launch-id <id>` for the comment body.
   It emits the saved report and certificate in two backtick fences, with each
   fence longer than any backtick run inside. Preserve LF and every byte of
   content, including trailing newlines. The main video goes into the checked
   issue's resources as a file. For `terminal` attach the full check's `.cast`.
   The owner's 07.12.2026 approval covers this upload to the checked issue in
   the product's Linear in both workflows. [Owner approval](https://linear.app/darkdepot/project/svobodnyj-vybor-modelej-6c78c2949125#comment-46e8edaa-c4b7-4eb3-bd42-e5f389ef4960)
4. The tester checks the existing comment for this launch id and the issue
   resources for the assigned filename. Write only missing items. Use the
   [attachment upload procedure](qa-recipes.md#linear-что-проверено-при-загрузке)
   and keep the filename as the resource title for subsequent lookups. The
   tester reads both records back and returns the launch, comment and attachment
   ids. For `no-behavior` return only the launch and comment ids. On failure,
   repeat publication with the same tester after the previous publisher exits.
5. Under orchestration, the orchestrator reads the comment and issue independently
   through its Linear connection. In an owner session the tester uses its own
   read-back. Write the exact comment body to a file and download the main
   attachment to a separate file. Only this read-back goes into
   `confirm-publication --launch-id <id> --comment-id <id>
   --body-file <read-back body> --attachment-id <read-back id>
   --downloaded-file <downloaded path>`. For `no-behavior`, omit the attachment
   flags and supply `--ship-report <file>` for Ship if the saved expectations
   lack the read-back Ship certificate. The command checks the short certificate
   and recorded omission reason. For a Claude helper it also requires a matching
   final verification of the helper and the saved report. The confirmation
   binds the final verification's SHA-256, which admission checks again.

A failed read-back or upload gives «не опубликовано». On a failed recheck of
the same launch the command removes that launch's previous confirmation. To
record a missing attachment after a retry, pass the fresh comment body and id
with no attachment flags. The gate expects the matching launch, report and
certificate fingerprints. An unchanged legacy pair from the one-time install
snapshot can also reach the verdict check. The same rule covers task, project
and `main-final` passes and is used for merge and release admission. Deploy
rechecks QA before executing an install, a deployment repeat or a promotion,
including a retry confirmed to have made no change. Older runs without a saved
QA basis check the current host state for the same issue and head. Deploy holds
the QA state and task locks through the release command. Recovery of
an action already executed and rollback remain available. A replaced local
recording needs a fresh Linear attachment and confirmation.

`delivery-state.mjs qa-status --root <root> --config <config> --report <ship-report>`
returns the same QA state used by deploy preparation, landing record/status and
wave verification: `waiting` (exit 2), `failed` (1), `passed` or `not-connected` (0).
A connected state also carries `lists` (`qaLists`, read before the verdict):
`passed`, `holding`, `polish` (visual remarks for the polish task; only with `kind`,
a kind-less visual successor stays in `separate` as in 0.58), `standGap`
(not verified by the stand) and `separate` (other successors and excluded items,
each its own Issue with its link). `qa-status` and `qa.mjs prepare` print them on
refusal too. `deploy.mjs merge` checks QA first, before the repair binding and any
run record: it writes the lists to `qa/<KEY>/<head>/gate.json` on pass and refusal,
and a refusal returns `blocked` with no run file, so the next head of the same PR
merges normally. It reads QA again right before `gh pr merge`, after the GitHub
checks and the landing guard, rewriting `gate.json`, and holds the task mutexes of
this task and its project's tasks from that check through `gh pr merge`; the repair
is bound only then, so a head refused at any check binds nothing, and a binding or
open run of a head of the same PR that never merged gives way to its next head. `outcome` adds `qa.lists` from the passed `gate.json` of the merged head, or of an
ungated merge whose tester pass finished (`qa.tester`; the merge decision stays `not-connected`), per scope
(`qa.scopes`: a finished task or project pass keeps its rows while the other waits or has none saved).
Expectations with `kind` (mockup items) follow `templates/qa-output.md`:
`action`, `value`, `state` and `task` items hold. Visual differences for approved
screens use `screenComparison`. In older passes a failed `look` is a visual
remark. `standGap` marks a look or state the recipe cannot reach.

Interrupted passes (host only; a pass the host started this way; expectations with
`kind`, `screenDesigns` or `screenNoiseOnly`). Host steps of one task (progress of every build and scope, and
`qa/<KEY>/remarks.json`) run under its mutex `qa/<KEY>/host-mutex.db` (SQLite `BEGIN
IMMEDIATE`, released when the host dies). Before the first
action use the opener in [QA publication](#qa-publication).
It opens `qa/<KEY>/<head>/<scope>-progress.json` with
the key (kind of pass, build, project composition, recipe digest, expectations digest)
and gives the pass number the certificate carries as `pass`. Record each item with
`progress step --pass <n> --item <id> --result <outcome>` and a step that found the stand not
answering with `--stand failed`; `step` and `pause` name the pass `start` gave, and a
step of a pass superseded since is refused. A request limit, a stand crash, a refusal although
the recipe has a way, or the host's sleep is a transient failure: `progress pause
--reason limit|stand|refused|sleep`, no certificate, restart the stand; the 60 and
120 minute limits are `--reason time-limit`, a pause too. Sleep is read from the
power journal of `pmset -g log` (a Sleep line inside the pass); without a journal a
gap over 10 minutes between adjacent steps after which the stand does not answer; a
long step that succeeded is not sleep; `qa.mjs sleep-check --from <ISO>` shows it
(without a journal add `--root --issue --head [--scope]` to read that pass's steps;
fewer than two steps answer `sleep: null`, cannot tell).
`progress start` again with the same key resumes from the first item without a
result. In [Workbench](workbench.md), pass `--launch-id <launch.id>` for
all progress commands and `publish --part report` in the launching session. A new pass requires `launch-claude` there. Elsewhere a change of
build, recipe or expectations closes the old file as superseded and starts
a full pass with the next number. While the file is open the gate answers
`waiting`, even over an older report on this build. After saving the local report
run `progress settle`: a report with the same pass number and a result for every
item first moves its visual remarks into `qa/<KEY>/remarks.json` (by id, no
duplicates, evidence beside the build, each with its finding: bug, scope, pass),
then closes the file with `closedAt` and the
certificate digest; a crash in between is settled by the next run, a report of
another pass never closes it. The closed file stays: pauses, resumes and the
artboards checked, for the measurement. Before a rollback to 0.58 `qa.mjs
rollback-check --root <root>` lists every pass that would still hold this gate and,
in `remarks`, every open ledger remark to file before the switch (UPGRADING has the procedure).
Ship green remains a code/review milestone **before QA**, not permission to merge.
Do not require QA in the worker's ship publication: the host launches it afterwards.
Save the green certificate read back from Issue comments/resources as host JSON
with `issue`, `head`, `certificate`; this is not a worker-registration requirement.
Run `scripts/orchestrator/qa.mjs prepare --root <root> --config <config> --issue <KEY>
--head <fresh-PR-head> --ship-report <read-back-ship.json>` before any merge, including per-merge products.
No recipe resolves before reading ship files or worker state, so the command also
works with only `--config` on that path. Connected standalone deployments supply
the same read-back JSON and host QA inputs without an orchestrator registry.
The landing queue retains its confirmed ship checks and rechecks QA before record
and wave verification. Default state readers use the trusted host config path
recorded as `entry.config` at launch. Legacy dispatches recover that exact path
from their correlated existing `spawn.json`; no worker checkout fallback exists.
Unavailable host metadata stays unknown/active, never inferred disconnected.
Explicit config must agree with a recorded host config when one is available.
A short no-behavior task certificate needs a reason and an independently selected
kind; it never substitutes for project coverage. Given-version or assignment-file
certificates never open gates, even if their verdict is green.

### Final project pass

When exactly one unmerged implementation without label `Этап` remains, run
final QA on its test merge over **all R and
AE of the approved PRD**. This Issue still needs its own task certificate. Hold
its merge and wave installation until the project certificate matches the current
build. The sole unmerged Issue is final even when a previous held chain has merged.
With multiple unmerged Issues, a nonempty held chain must contain every one of
them; otherwise preparation fails with a held-chain conflict. A matching chain
selects its last Issue; no chain means task QA only. Before wave installation,
when all PRs are merged, the latest GitHub merge is final, including held Issues;
ambiguous merge order blocks. Neither Linear lifecycle
nor a saved finalIssue selects it. The build lists all eligible implementation
Issues and heads, including merged held Issues. Require every build head only
when project QA is required; earlier task-only PRs may land while later unstarted
Issues have no PR/head (their mergedAt is null and they count as unmerged).
Changed tasks or heads invalidate the final
certificate; rerun the full final list and publish/read back the new project report.
Earlier tasks may deploy individually when merge deploys immediately, each after
its own green task certificate.

A blocking final-pass bug becomes a new approved implementation Issue (successor
bugs are filed after merge and never hold it), branched from the
held task's branch. Retain **both** in `heldIssues` in dependency order, with
each in `tasks` and `issues`; additional bugs extend the same held chain. Run task
QA for each, final QA at the last held successor's head/test merge with the whole build.
After green, merge held predecessors then the successor in dependency order;
all remain bound to the same final composition during landing and installation.
Keep its QA expected ship certificate bound to that successor's issue/head.
Do not repair product code in the tester session or silently waive a disputed item.

### Polish task

For work using the screen comparison, the polish task covers reported noise.
Build its input with `qa.mjs polish-remarks --root <root> --sources <file> --noise-only true`,
and save `polish: true` and `screenNoiseOnly: true` in its expectations. A
repeated noise finding stays in `lists.screenNotes`. The project QA still checks
the approved screens of the build. Already-started polish passes with their own
artboard expectations use the procedure below.

New tester rules switch on per task (MONO-522). Before saving expectations decide
`kind` with `node scripts/polish-gate.mjs kind --config <config> --dump <dump>`:
the dump is the comment pages of the project named by the **fresh Linear read of
the task** (never `qa/state.json` `project`); `kind: true` only when the effective
`mono-package: start` names a record version with a `доводка` task and no class 3
repair was recorded after it. A task without
a project passes `--started <ISO of its start approval>` instead of `--dump`: true
at or after `polishGate.since` (config) or `POLISH_RULES_DEFAULT_SINCE`
(`scripts/idea-gate.mjs`, an exact UTC instant the release sets; null keeps every
task on the old rules). Otherwise save expectations without `kind`: old verdicts.
The dump carries `project.json` (`project-missing` otherwise). A start that could
switch `kind` on counts only complete (project, the same as `project.json`; record,
the record's `sha256`, an issue for every task, `research` uuid, `by`, one
`approval_status=approved`): an incomplete one exits 1 with `start-incomplete`; repair the start record, never save `kind` by hand. A product
without a recipe (`no-tester`) gets no polish task and no `kind`.

The polish task carries label `Доводка` in its project row; a task without a
project gets `tasks[KEY].polish: true` from that label. Save `polish: true` in its
expectations too (settle and the CLI read them); the gate sets `expected.polish`
from the state, only for expectations with `kind`; with it the pass is final: every artboard,
`look` in `taskCriteria` and holding, each open remark repeated or closed (a stand
gap may stay with its reason). Its `remarks` input is `qa.mjs polish-remarks --root
<root> --sources <file: [{issue, head}] of every merged source build>`; it exits 1
on an empty list or a source build without a finished `gate.json` (`passed` or
`not-connected`; Deploy writes one at merge, reads a backfilled unfinished one again,
for a PR it finds already merged (reading again a record whose merge it never
confirmed) and for an ungated merge, with the lists of a pass that did run; run `deploy.mjs merge` for
that PR again; an ungated record counts only with a finished `tester` outcome: a pass
that passed or none saved; a failed or open one reaches the closeout only) (open
`remarks.json` entries and the `polish`/`standGap` rows of their `gate.json`, ids
prefixed by the source task, once each; a gate row is the ledger entry only for the
same finding: bug, build, scope and pass). Changes go through its own PR, ship, QA
and `mono:deploy`; for a polish task of a new-rule sized package (legacy-package
polish tasks are excluded per U3 and keep their prior flow without a Linear
estimate or `--size-forecast`), before launching a polish task that needs a PR,
the orchestrator does NOT edit the polish Issue body or the package record
(scope, record hash, and IS-003/IS-004 stay unchanged). Instead, it forecasts
the polish T-shirt size from the QA noise rows, reads effective
`linearEstimates.scale` via `settings-show.mjs --repo <product> --json` /
`readSettings` (merging `.agents/mono-workflow.choices.json` over
`.agents/mono-workflow.config.json`; default `tshirt`), sets the Linear
`estimate` using the same separate-update and read-back rule
(`scripts/linear-estimates.mjs`), records the forecast T-shirt line (and any S1
estimate-failure wording) in its QA/closeout comment, and passes
`--size-forecast <XS|S|M|L|XL>` to `dispatch.mjs` so launch pins carry
`sizeForecast` into every review line and the merge closeout `Размер:` line.
The project pass runs on its build, a defect there is a held-chain
task and touched looks are rechecked on the chain's last build. That project pass
carries the polish duty whenever a polish task on the new rules is held before it
or merged after its polish pass: save its `project-expected.json` with `polish: true`,
the touched `look` items with `kind` in `taskCriteria`; a failed look there holds.
A pass with the polish duty defers nothing as `visual`. A gate with a visual finding
left in `lists.polish` (either scope, or in the `gate.json` of a task merged after the
polish task, or no finished `gate.json` of such a task) never closes the project: it
answers `projectOpen` instead of `closesProject`; send those rows to a held-chain fix
like a project-pass defect, handing each to its project pass as a remark with the id
`qa.mjs polish-remarks` gives it for that source; `closed` with evidence there
(recorded as `closedRemarks` in its `gate.json`) clears it. A stand gap keeps its outcome in `standGap`.
With `qa.beforeMerge: false` the polish PR merges without the tester like any task
of that product; it then closes on main exactly as below (both `main-final` passes
on the main SHA that holds it, then `close-polish`), never by the merge alone.

Without changes: set the polish head (task and project row) to the fresh main SHA,
run the task pass and, in a project, the project pass in mode `main-final` on that
SHA, then `qa.mjs close-polish --root <root> --config <config> --issue <KEY> --head
<SHA> --repo <owner/name>`: exit 0 closed, 2 waiting, 1 blocked. It reads the main tip
again under its locks (a moved main waits) and refuses with a visual finding left in
`lists.polish`. A retry after closure answers closed for the task, but `closing` only
while every other task of the current composition merged; `qa.beforeMerge: false` does not skip it. A project polish waits until every
other task merged. It writes `gate.json` of the SHA with
the four lists and, on success, marks the row `closedWithoutChanges` with
`mergedAt`; the gates count it merged there with no PR and trust only that passed
`main-final` gate.json. A refresh keeps these fields from gate.json. A project-pass
defect on `main-final` is a fix task from current main with an ordinary PR; after it
merges, the polish closes on the new main SHA and touched looks are rechecked
there. Log the closure time in the ledger (measurement). Close the task and the
project with all four lists; for a new-rule sized package (excluding legacy-package
polish tasks), a polish task closed without a PR must remain without a Linear
estimate (clear it with `estimate: null` and read back if an estimate had already
been set) and its closeout comment carries «без прогноза, без PR». The
project closes without a proven mobile release by
the result's `closing` line verbatim: «мобильный выпуск решает владелец». Without a
project the polish task comes from `mono:issue` (`skills/issue/references/polish.md`);
a stand gap still out of reach closes with it in the final comment, no new polish.
After a rollback to 0.58 `main-final` is refused: a started polish without PR waits
for a new release, a closed one stays closed by its gate.json (0.58 cannot read it, so
its project's wave installation also waits for a new release).

## Deploy and closeout

After green Ship and Independent QA above, invoke `mono:deploy` in this product's
session; its script owns the merge, version proof, checks, rollback and outcome.
It closes the Issue on merge and publishes an update only after delivery; retain
proof and retire the worker after closeout. No deploy worker.
Merge waits up to 4 min for the main check; on `waiting-validation` repeat the same call, no polling.

## Monitoring Protocol

Configured `evidenceLimitSec` (7200 seconds), `ackWaitSec` (420 seconds) and
`quietSec` (120 seconds) keep their defaults. Expiry warns and the observer
repeats the advisory. Ship needs complete evidence and the quiet interval.
The start move needs its confirmed read-back.

The worker's launch and resume prompts show the attempt's UTC start, elapsed
minutes, counted attempt out of three and review round out of its path's limit.
The first launch displays attempt one, even when it does not count toward the
advisory limit. Continuing that attempt keeps the displayed number.
The strict path advises after two rounds and the fast path after one.
Round output and `wait-round` show UTC start and elapsed minutes. Evidence,
acknowledgment and quiet windows subtract every overlapping sleep interval from
the power log. After wake, only the remaining awake time counts toward silence.
Without a readable log the windows use wall time and the output says so.

Give each wait a deadline when it starts. Use the current attempt or launch
and the time its window started.

| Waiting for | Use this deadline |
| --- | --- |
| Helper | The deadline in its task, or the launcher timeout when the task gives none. |
| Stage agent | The launcher timeout, or the check-in time given in the task for an interactive stage. |
| Delivery worker or collector | The current protocol window, such as `ackWaitSec` or `stallSec` for a worker and `evidenceLimitSec` for a round. |
| Host run | The run's task deadline or launcher timeout. Use `evidenceLimitSec` for a pinned live run without its own deadline. |

At the deadline, check the current PID and process start time when available,
and inspect the age and latest entry of its log or transcript. Do this even
when a foreground command yielded or an event is still expected. If the
process has exited, read its result or exit log and reconcile any writes, then
restart the unfinished work or record the decision and next action. If it is
alive and progressing, use the next deadline for the remaining wait. If it is
alive with a stale log, inspect the stalled work and use the existing recovery
path. A deadline is an advisory to inspect, with the same gates and evidence
requirements.

Do not steer progressing workers, raise proof mid-flight or intervene for polling
alone. Intervene on reported questions/blockers, exhausted work, repeated failures
without progress, gross scope divergence or unsafe mutation; inspect latest state
first. An unconfirmed watcher alarm is a prompt to inspect, not an owner blocker.
A no-change wakeup (false alarm after inspection, already-consumed report, or no
events) produces no owner message and no routine ledger entry. Record actual
observation recovery and every healing step/result; retain escalation after the
healing ladder or an Always-ask decision. Check startup registry gates before ack/report routing: malformed/absent
with ack is a producer contract error; reconcile/retire and create a verified new
attempt with correct gates, never same-attempt nudge. After consumption, gates
must be absent. Finish private journal recovery before phase routing.

For a fresh attempt, do not infer death from a process search for its transport
thread ID: only resumed attempts carry that ID in their process arguments. Verify
liveness using the current attempt's registry PID and matching process start time
(`procStart`); a live PID with a different start time is not that attempt.

Read ack status before any report. Applied/rejected/blocked private records bind
only the current attempt. Rejected is terminal: reconcile, then new attempt within
cap, never nudge. Blocked ack without report waits for same-attempt report recovery;
preserve ack/gates until verified report exists, then consume blocked. Passed ack
with report or uncertain resume requires transport/worktree reconciliation, never
second lifecycle application/resume from an ack alone. Record recovery sync and
rename before gates removal; tombstones never authorize cleanup.

A fresh passed startup ack is a contracted pause, not death. Any stall/dead while
its ack remains unconsumed is a consumption boundary: reconcile writer/mailbox
before healing. Phase event: validate capsule/attempt; review rounds go through
the collector started with the attempt; do not resume a worker waiting on a round.
The watcher suppresses liveness only while a round request has no result and the
attempt's collector lives.
Startup suppression remains stallSec × 4 from log silence. With --config, watcher
--stall-sec defaults to product stallSec (120); an explicit flag overrides, minimum
90. Config ackWaitSec (420) must be ≤ stallSec × 4 − pollSec (10); watcher startup
also validates against its effective threshold. For wait + .applied, while log
mtime < last_wait.consumedAt, continuation is ≤ ONE stallSec from consumedAt:
finite, not future, 0 ≤ age < stallSec. Never renewable; log continuation or
expiry restores ordinary monitoring. These protocol deadlines take priority over
unfinished commands, including when a child process remains alive.

In ordinary work, a silent log with a live writer (`writerPidState`) and an
unfinished command defers stall using a fixed 60-minute best-effort diagnostic
from the watcher's first observation of that state. This is not a precise execution
deadline: observation, bounded scanning and restart effects can affect its timing. Codex tracks every `command_execution`
`item.started` by `item.id` until its `item.completed`, resetting on
`thread.started`; Claude reuses current-instance Bash `tool_use.id` /
`tool_result.tool_use_id` tracking. Completing one parallel command leaves the
others pending. Process descendants alone prove no command. No log timestamp
backdates this allowance; watcher restart starts it again. At the limit emit one
stall marked «идёт команда дольше 60 минут», then inspect progress as usual.
No unfinished command means ordinary stall; missing writer evidence and `dead`
remain unchanged. A hung command that keeps writing progress still has a fresh
log: detecting it remains outside this rule.

A `dead` or `failed` event records its cause beside the attempt pins in
`worker-deaths.json`. Resume all causes in the same attempt. The watcher names
the retry time (1, 5, 15 minutes, then every 15). A second consecutive death
with the same cause parks when there was no new commit, report or confirmed
Linear write. The event names the exits: `resume.mjs`, `retire.mjs` followed
by `dispatch.mjs --approach-changed`, or `retire.mjs` to remove the worker.

`attempt-cap.mjs show` prints the count and warns at 3 counted attempts.
Only `dispatch.mjs --approach-changed` counts. Other attempts record the last
death or park reason, or «без смены подхода». `progressStop` warns when open
blockers stop decreasing over two passes, a blocker comes back twice, or the
last reviewed change triggers any size threshold (naming every triggered reason
and their combination, without blocking the attempt or PR). GitHub and Linear
evidence still governs outcomes.
Size (`scripts/change-size.mjs`): counts fork-to-head changes with rename
detection (tests included with test share; lockfiles, snapshots, generated and
binary files excluded). Dispatch pins `sizeForecast` from the Issue's `Размер:`
line (`null` -> «прогноза нет» for legacy packages, projectless issues, and
unsized polish). Every review line carries `Размер: прогноз …, факт … строк (тесты …%), …`;
separate warning thresholds fire above 1000 lines («больше XL»), above 50 files,
or above 2 task changes, and never block the PR or next attempt. Legacy receipts
carrying only `oversized` remain readable. At merge, `deploy.mjs` carries the
same `size` and `sizeLine` (`Размер: прогноз M, факт 640 строк (тесты 41%), L`)
to the closeout comment.
Keep dirty work on same-thread resume. If that thread cannot resume, park
needs-decision with its capsule and preserved dirty tree; never loop new spawns,
discard changes or bypass the mandatory clean-tree start gate. A clean recovery
checkpoint needs the preflight owner before a verified new attempt. Halt refuses
new spawns/resumes, not running workers. Escalate only after the healing ladder
(nudge → respawn → session rotation) is exhausted or an Always-ask decision exists.
Keep actual decisions/results in ledger; a no-change wakeup is neither. Delivery budget is guidance, not a gate.
Material scope drift parks scope-drift-needs-handoff and goes to owner decision.
The task's own release fragment (`<landing.changelog.fragmentDir>/<KEY>.md`) is always in scope: never drift, a task change or out of contract; other fragments are not.

## Review rounds

A collection runs one read-only review round on the committed head (the reviewer;
a checker of another family for risky P0/P1 findings and urgent managed on-demand bot remarks) and writes one `gate-review-v3`
receipt with `verification.exitCode: null`: the worker runs the full product
verification and sends `workerVerification {head, exitCode}`; the receipt passes
only with exit 0 on its head. Receipts of older attempts keep their sandbox verification.
Host verification (pinned `hostVerification` from BASE
`orchestration.delivery.hostVerification`): the collection itself runs the pinned
verification in a clean checkout of the committed head in the host OS write sandbox before the round,
in its own process group (stopped whole when the command exits) with a private
temporary directory and a `.running` marker, and records
`verification {host: true, exitCode, log, tail}`; a red head spends no round and
runs no reviewer, a change to the head, worktree or this attempt's receipts
during the run fails consistency (receipts restored or quarantined), recovery
after a gate that died mid-run quarantines that collection's receipts, and the
fast path accepts a fixed head on this run. No orchestrator step: the worker requests without
`workerVerification` ([HANDBOOK](../HANDBOOK.md#host-verification)). For Mono on macOS, green merge validation tied to the exact PR head plus focused Mac tests
covers ordinary rounds when the pinned verification files are unchanged.
Missing evidence or changes to those files require the full command. A release
requires a full host pass once per head and base in the attempt. When an attempt
pins `ciVerification` (`orchestration.delivery.ciVerification`), `collector.mjs`
waits before `beginCollection` for the pinned check on the exact head (persisted
under `<evidenceRoot>/ci-wait/<head>.json`, logged as `ci wait start <sha>` /
`ci wait end <sha> <outcome>`, keeping host slots free): `success` skips host
verification with `verification.source: "ci"`; terminal non-`skipped`/`neutral`
failures (including `cancelled`) refuse without spending a round; a moved PR head
refuses the stale request; `skipped`, `neutral`, 10 min without the check
appearing (`never-appeared`), ceiling expiry (`waitSec`, 60 min on Mono), or
2 min of check-runs API silence (while Git remains reachable) takes host
fallback (with red-CI recheck overriding local pass) or worker fallback via
`ci-fallback/<head>.json` refusal and a follow-up `workerVerification` request.
For Mono with `ciVerification`, `collector.mjs` and `gate.mjs` start the selected
review immediately in parallel with `watchPinnedCiCheck` on the latest GitHub run
for the requested head without reserving a host-run or falling back to full host
verification before review: green CI (`push` matching `head^{tree}` or
`pull_request` verifying `head` merged with a base-branch commit) records
`source: "ci"`, any red/mismatched terminal check aborts review and refuses without
spending a round, and absent/missing CI responses keep waiting.
At draft exit under a `ciVerification` pin, `ship-pr.mjs ready` waits up to 60
minutes while required checks (pinned check plus Ship required checks) are
queued or running, stops after 10 minutes with a distinct `never appeared`
refusal if a required check never appears, and refuses while keeping the PR
draft on timeout or red check.
The collector uses native subscriptions
for the pinned review roles. The record marks «одна семья» if both roles share
a family. A logged-out CLI whose role has to run gives `not-reviewed` (the checker
runs for P0/P1 findings of a `risky` task and urgent managed on-demand bot
remarks even on the fast path. Elsewhere findings stand as the
reviewer reported them and unchecked P2/P3 leave as successors). The Claude login refreshes itself
on the host (before each Claude role and from the watcher); a role failed on it
reads «вход Claude истёк или не найден» and gets one refresh and one relaunch.
Spawn and resume first check each pinned role's CLI login in the profile it runs with (one refresh); a logged-out one refuses with `login-expired` naming engine and profile and registers nothing; the watcher re-checks hourly, one `login-expiring|login-expired` event per change.
Every failed role attempt names its cause in the receipt: `timeout` (the role
timer), `host-slept` (the wall clock ran more than 60 s ahead of the monotonic
one), `network` (an unresolved host, a reset or dropped connection in the CLI's
stderr), `login` (still failing after its refresh), `capacity` or `rate-limit`
(an overloaded model, 529, or a 429 in the CLI's error event or stderr, never in
the answer; the second attempt waits a minute first) or `other` (a malformed
answer, an output limit, a CLI that could not start). A `not-reviewed` receipt
carries `review.cause`: `environment` when a role failed and every failed
attempt of the round has one of the first six causes with every file read,
otherwise `review` (also every older receipt); and `review.host`, the host load
at the start and end of the round with a sleep flag, as facts, not a threshold.
Sandboxed host runs for distinct issues and heads can overlap. Each protects
its own controls, issue history and head receipt. Review roles share
`MONO_HOST_SLOTS` (default 2). Host runs have their own pool sized by
`MONO_HOST_RUN_SLOTS`, an explicit `MONO_HOST_SLOTS`, or one slot per four
cores rounded down (at least one), in that order. The wait is
outside the role timer and the gate's stuck ceiling and never yields `not-reviewed`.

The worker fixes open findings and requests the next round. Review blocks merge
only on real defects that happen in normal operation (data loss or corruption,
wrong result, security hole, or a demonstrable gate bypass). Rare and exotic
edge cases never block: the reviewer first runs the «это точно нужно, это не
усложнение ради гипотетики?» self-check; surviving items go to «В отдельную
задачу» (with Linear access the reviewer checks duplicates and files Triage
Issues directly with scenario, PR link, and «Почему нужно»; in the read-only
collector sandbox, `separateIssues` with `whyNeeded` pass as non-blocking
`must-file` successors for automatic Triage filing without manual work, while
dangerous or P0/P1 items placed there are promoted back to blockers). At Triage
review, the agent decides again whether each issue is needed. «Можно проще»
(`simplifications`) notes noticeable simplifications without losing behavior and
never blocks (the implementer decides). The strict path's
`ROUND_LIMIT` warns after two rounds. The fast path spends one round per
contract plus checked rounds for urgent managed on-demand bot remarks. It verifies
subsequent fixes on the host when pinned. First `clean`/`clean-with-successors`
is final for its head on the current base and contract: a new round runs only for
a dangerous finding (`data`, `security`, or unsettled urgent remark), a red CI
check, or an owner remark; anything else becomes a successor note. A task change
permits a new fast-path round even on the same head. A blocking finding gets a
checked fix. Recheck rounds (`fixes-and-open-findings`) check only prior blockers
and whether fixes broke adjacent behavior (never rechecking `separateIssues` or
`simplifications`, and not hunting for new topics), plus the
files named in a task change and reviewed files rewritten by more than half.
An unchanged head and contract reuse the round. `not-reviewed` spends nothing.
A new attempt on the same branch and risk carries the findings, last reviewed
head and spent round count. The same verified receipt governs green Ship.

An open `security`, `data` or reproduced P0/P1 `gate-bypass` finding (letting
unreviewed/failing code reach merge or a worker forge evidence; unverified
`gate-bypass` reclassifies as ordinary, while a confirmed or unchecked reproduced
bypass stays strict until fixed) holds work in and outside the task. Fix and request `gate.mjs preflight` in the same attempt. Repair a red
verification and repeat `gate.mjs preflight` on the repaired head.

Parks:
- blocked, `not-reviewed twice in a row on this head (environment: …)`: restore
  the environment (wait for the host to wake and the load to drop, the network,
  the CLI login; an overloaded model or a rate limit: wait 1, 5, 15 minutes,
  then every 15), then resume the worker with `reviewRetry: true` and no task
  change; the next collection on the same head runs a round. The retry is
  recorded in `dispatch/KEY-aN/review-retries.json` beside the launch pins,
  outside every worker grant; it cuts the streak recorded before it, never accepts a head, and changes neither the
  contract nor the round count. A retry dated after the collection is ignored,
  and a host verification run that plants, edits or removes it (or
  `task-changes.json`) fails consistency and is put back.
- blocked, `not-reviewed twice in a row on this head (review: …)`: the work itself
  kept the review from happening, and the line names which (unreadable or binary
  files, incomplete coverage, a malformed or incomplete answer, a single model
  family, a CLI that could not start; it asks to check the CLI login only when a
  login failed): fix it. A code fix is a new head; anything else is retried on
  the same head with `reviewRetry: true` as above. A collection again on the same
  head is never a task change: it would change the contract for nothing.

`clean-with-successors` passes. After the second strict round (counted across
attempts of the issue) every open non-dangerous finding is a required successor,
including serious findings and ones outside the task. File serious findings of
the task first. Open CI-sourced findings whose check is green on the current
head are dropped before convergence is judged. A raised risk is a warning. After
merge the task's Linear writer files the `must-file` entries of one PR as at
most two Triage Issues of the product's team, never one Issue per entry:
findings that reopen a money, security or data guard in one Issue with high
priority, the rest as a list in one Issue; each row names its finding key and
place, and both Issues are read back.

### Live run

Workers prove the main scenario of a behavior change in the code report before
the first round. When only the orchestrator can run it (pack skills and stages
in the test Linear workspace), use `dispatch.mjs --live-run` to pin `liveRun`.
With no pin, the orchestrator still runs it before the first round, Preflight
checks the proof, and review reports a missing run.

With the pin, request the first round as soon as the code report is ready.
The collector writes `consumed/KEY-aN/live-run-request/<head>.json` when that
head still needs a result. Review can proceed and does not report the missing
host run as a finding. The watcher emits `EVENT:live-run` with the head.

Run the scenario on that commit and publish a «Живой прогон: …» comment on the
Issue. After reading back the comment, record the outcome on the host:

```bash
node '<pack-root>/scripts/orchestrator/qa.mjs' live-run --pins '<dispatch/KEY-aN/pins.json>' \
  --head '<SHA>' --outcome passed --report '<comment URL>'
```

Use `--outcome failed --reason '<confirmed defect>'` for a reproduced defect.
For an environment problem, retry on the same head and leave the request open.
Use `--replace --reason '<correction>'` to correct a recorded outcome. The
host-only `consumed/KEY-aN/live-run/<head>.json` keeps the previous entries
and clears the request for that head. The run uses neither the host verification
lock nor the full verification command.

Ship waits for this head's result and writes its wait file immediately, so the
watcher also signals when a head had no collection. The evidence deadline
warns and waiting continues. A failed result refuses Ship with the reason and
comment link. Fix in the same attempt and run again on the new head.
A passed result lets the usual Ship checks proceed. The pin can be used with
`hostVerification` or with a [screen check](#screen-check-before-review).

### Screen check before review

A task with an approved mockup in a product with a QA recipe gets its screens
compared with the mockups before the first review round (on by default; the host
builds and runs worker code before any review; `qa.screenCheck: false` turns it
off). Dispatch pins `screenCheck` from BASE, like `hostVerification`, only when the
task snapshot holds `design.json`; the worker never takes screenshots and gets no
new park. It never runs with `hostVerification`, which could forge it: there the
default stays off without an error, and an explicit `screenCheck: true` is refused.

- Who and when: the orchestrator on the host runs `mono:qa` in `given-version`
  (never gate-eligible) on the head of the attempt's first preflight collection
  request: the first point where everything in the code report is committed and
  pushed. Use the [Claude tester launch](qa-claude-launch.md) for a Claude route.
  Never start it from the code report alone; it may describe uncommitted
  edits. Trigger: `EVENT:screen-check KEY screen check needed: KEY head <SHA>`
  from the watcher, repeated while the collector's note
  `consumed/KEY-aN/screen-check-request.json` stands (the collector log also
  says `screen check waiting: <head>`); stall and dead stay quiet meanwhile.
- What: compare composition first, then the build screenshot beside the working
  file PNG in the pinned capture environment. Apply the taste rules from
  «Снимок контекста». Use the [QA recipe](qa-recipes.md#сверка-состава-и-вида-экрана).
- Order: while the attempt's receipt history has no spent round, the collector
  keeps the round in flight without a gate launch until
  `consumed/KEY-aN/screen-check/<head>.json` exists for that head (the worker
  keeps waiting on `wait-round`; no collection retry is used, nothing counts
  toward `not-reviewed`). The result lives only in this host-owned ledger,
  outside every worker grant and outside evidenceRoot; only the host writes it:
  `node '<pack-root>/scripts/orchestrator/qa.mjs' screen-check --pins
  <dispatch/KEY-aN/pins.json> --head <SHA> --outcome passed|mismatches --report
  <link>` with the registered `<root>/dispatch/KEY-aN/pins.json` path. It binds
  the result to that file and digest, the attempt number and the digest of the
  snapshot's approved design (`design.json`, PNGs and paired JSON); a symlink anywhere in the
  path is refused. A result for another head, attempt or design does not count.
  The gate reads it fresh again after any host verification, right before the
  round, so a run that changes the approved design leaves the round waiting:
  no result refuses with «no result for this head yet», `mismatches` refuses
  with the report link; neither spends a round or runs the reviewer or host
  verification. `passed` lets the first round run. From the first spent round
  on, task changes included, the collection no longer waits.
- By items: approved snapshots with a design record require `--findings` with
  `items` and `comparison` per the [QA template](../templates/qa-output.md#сверка-экрана).
  For a project-wide snapshot save the PNG names of this task as `files`
  with `screen-items` before the first comparison.
  The verdict includes automatic composition differences and visible findings from
  the pictures. Only noise is a report line. Existing requests without a design
  record keep their previous input format. Before the first check
  of a head save the list with `qa.mjs screen-items --pins <pins> --head <SHA>
  --items <file>`: the task's artboards × drawn modes × `look`, `action`, `value`,
  `state` items, plus look fixes «Готово, когда» names outright as `task` items
  without `kind`; other task lines stay in QA after Ship. The list sits beside
  the result (`screen-check/<head>.items.json`), bound to head, attempt and
  mockup digest, and is fixed once the head has a result that still counts; after
  the approved snapshot is refreshed on the same head, `screen-items` sets the
  stale result and list aside (`stale-*`) and the head is checked anew; the new
  list keeps every item the stale result left held, blocked or unfinished. Then `qa.mjs
  screen-check --pins <pins> --head <SHA> --findings <file> --report <link>`:
  each item `passed`, `holds` (including a visible defect on an approved
  `look`), `blocked` (behind a broken transition), `remark` (legacy `look`
  without an approved snapshot), `transient` (the stand failed) or `stand-gap`
  (a `look` or `state` the recipe cannot reach). Any `holds` or `blocked`:
  `mismatches` to the worker. Otherwise an item or a whole drawn mode without an
  outcome, or `transient`: `continue`, the round keeps waiting and the watcher
  asks for the continuation; a check of the same head gives outcomes only to the
  items without one. `passed` only with every item finished. The next head carries
  `passed`, `remark` and `stand-gap` items not checked again; held, blocked and
  unfinished items keep their identity in its list and need an outcome there; name
  the items the fix touched in `recheck` of the items file, they never carry.
  With a list, `--outcome` is refused. The result keeps the request time and
  collection of the collector's note; remarks go to `qa/<KEY>/remarks.json` with
  their evidence copied beside the build. A sighting on an item whose remark was
  closed (on another build, or on this one after a refreshed mockup) is a new open
  remark `SC-<item>@<head12>`, never the closed one.
- Result: write the mismatches (artboard, expected/actual, snapshot) as one
  «Изменение задачи» comment on the Issue and pass its link as `--report`: the
  live worker gets it in the gate line and fixes without a resume (a stopped
  worker is resumed with that `taskChange` as usual). The fixed head is checked
  again before its first round. After two refinement rounds for a screen, the
  gate reports the decision instead of asking for another fix. A
  `passed` result needs no write: the first round's gate line ends with
  «screen check on the host passed on this head (report <link>)».
- Queue: a screen check on a simulator takes a seat of the machine's queue
  before its stand starts, like every mobile stand: [Simulator seat
  rule](#simulator-seat-rule). Web checks run on their own copy and port and
  never wait in this queue.
- Proof: the report names its head. The worker and Preflight count it as the
  visibility check only for the same head; otherwise the item stays
  `unverified` («сверка экранов на хосте»).
- QA after Ship checks the current test merge against the same approved design.
  Publish the report through `qa.mjs publish` to bind it to the bytes of the
  build screenshots and compositions. Replacing those files invalidates the pass.
  A failed comparison appears in `lists.holding`; noise and accepted differences
  appear in `lists.screenNotes`.

### Screen refinement decisions

The first held comparison opens refinement for that screen. A fresh check of a
new head after a held result counts one round per screen. Continuations and the
early and final checks of the same head spend no additional round. These rounds
are independent of code review. On the second unsuccessful round, keep the gate
closed and have the orchestrator choose one outcome. In owner-led work, send the
owner one question with the findings, choices and a recommendation. Include the
owner when the decision changes the product.

The outcomes are a code fix, a working-file update when the implementation is
approved as better, and an allowed difference. If a code fix is chosen after the
limit, record the choice before asking for the next head. For the other two,
record the exact accepted screen, point and description using
`qa.mjs screen-accept --root <root> --issue <KEY> --screen <name> --point <id>
--description <text> --decision accept|update-design --reason <text>`. An update
requires `--link <screen URL>`. Use the point and description from the result.
The lookup in `qa/<KEY>/remarks.json` uses those three fields and status
«принято» across builds. A different description at that point still holds.
When a polish snapshot names the original task in `polishOf`, both checks also
read that task's accepted remarks. In project QA the original task must be a
member of the current build.
During project QA and held-chain fixes use the task that supplied the screen
snapshot as `KEY`. Verification and refinement on a later task's build update
the screen history of that source task.
The immutable approved snapshot stays the reference. Re-read the early gate;
for final QA republish expectations with the accepted journal and issue the
current result. Read `screenDecisions` in the early result or the final gate
lists before routing another fix.

## Simulator seat rule

Every mobile stand the host raises takes a seat first: a screen check, a QA
pass (task or project), a pinned version and any other launch of the stand.
Web and terminal checks never take a seat. The queue, its exit codes and the
stop evidence: [Simulator seats](../HANDBOOK.md#simulator-seats). The stand
contract a product meets before it declares more than one seat:
[Стенд на несколько мест](qa-recipes.md#стенд-на-несколько-мест).

- Who files: the host, once, before it launches the tester or the check:
  `node '<pack-root>/scripts/sim-seats.mjs' hold --config <product config>
  --kind screen-check --issue <KEY> --attempt <N> --head <SHA> --collection
  <collectionId of the collector's note> --root <root>` or `--kind qa-pass
  --issue <KEY> --head <SHA> --scope task|project --expectations <digest of the
  saved expectations> --root <root>`, each with `--continuation auto`. Run it
  as a tracked background command: it exits only on a decision. Whoever raises
  another stand files it: a pinned version `--kind pinned --head <SHA>
  --expectations <digest> --repo <repo> [--trial <id>]` (the measurement, one
  per build), any other launch `--kind stand --issue <KEY>|--label <text>
  --launch <stable launch id>`.
- Launch: only on `granted` (exit 0). The host passes the ticket id in the
  tester's assignment; the tester writes the marks, the verdict and the stop.
  Exit 3 (another delivery already holds it): no launch, nothing to do; 5
  (abandoned: the request or the build changed): read the event again; 6
  closed: file again only for a new event.
- While the ticket waits nothing of the check exists: no `progress start`, no
  copy, no attempt, no review round, no 60/120 minute limit; an occupied seat
  never makes an item «не проверено стендом». The screen check round keeps
  waiting as before without spending a round. Each owner status carries the
  lines of `sim-seats.mjs status` verbatim under «Очередь на симулятор».
- A repeated delivery of the event is the same ticket and raises one stand:
  only the first `mark --stand starting` launches (exit 4 for any other).
- Pause and continuation: a paused pass (limit, stand failure, sleep, «места
  заняты» from the stand, which is a transient failure) writes `verdict
  --outcome paused` before `stopped`, stops its run and returns the seat. The
  host files the continuation with the same arguments and `--continuation
  auto`: the queue gives a new ticket once the previous one stopped without a
  final verdict (`paused`, `stand-failure`, or none because the session died),
  with or without a progress file, and the same ticket on a repeated event; a
  check with a final `passed` or `failed` answers exit 6. It waits by its own
  request time, with no priority. A pass without a progress file (expectations
  without `kind`) does not pause: at its 60/120 minute limit it ends with its
  report and final verdict as before.
  `stand-failure` is for a check that ends without a verdict because of the
  stand.
- The seat returns only on a confirmed stop of this run (`stopped --evidence`):
  with a run id by the recipe's own way (the run finished, none of its
  resources left); without one only for a product with one seat (group stopped,
  port silent, simulator gone). A ticket shown «ждёт подтверждения остановки»
  is the orchestrator's: stop that run by the recipe, check, confirm with
  `stopped`.

## Delivery Write Barriers

The worker is the sole writer of its Issue's reports, comments and statuses: it
writes them through Linear MCP and reads each back before advancing. The
orchestrator neither queues nor confirms worker writes.

For worker delivery, the orchestrator writes handshake start moves, «Изменение задачи» (including screen-check mismatches, with no Issue comment for `passed`), «Живой прогон: …» and the tester's report with its certificate and main recording while the orchestrator owns that publication.

Poll phase reports as well as events; events accelerate, never prove application.
Use installed `scripts/orchestrator/accept.mjs ack --root DIR --issue KEY
--attempt N`: validate the sole ack location, registry correlation, gate coverage
and outcome before exposing any plan. Without an existing consumption record,
the plan contains planDigest, plannedAt, ackDigest and moves with moveDigest.
After connector writes, --readback FILE requires that planDigest and one dated
read-back per move observed no earlier than the plan. Identical prior consumption
completes rename/gate cleanup without a new plan; contradictory records refuse.

Attempt launch (`spawn.mjs`, `dispatch.mjs`) starts the attempt's collector
outside all worker sandboxes, without an orchestrator turn, and resume starts a
stopped one; the launch result names it (`collector`). `scripts/orchestrator/
collector.mjs start|stop|status --root DIR --issue KEY --attempt N` restarts or
inspects it; it exits when the attempt leaves the registry. A review round: the
worker runs `gate.mjs preflight` collect:false, writes `{issue, attempt, request:
<publishRequest>}` to `reports/KEY-round-aN.json` and runs `delivery-state.mjs
wait-round --request FILE`, which returns the collector's result for exactly that
request and fails fast when no live collector holds the attempt lock.

The host-owned ledger `consumed/KEY-aN/rounds/` keeps `<n>.json` (ordinal,
collectionId, request digest, the request) and `<n>.result.json` (`done`,
`refused` or `failed`, bound to the same collectionId and digest). Admission
(launch.lock) is monotonic: a new collectionId only after every earlier round has
a result; the same collectionId never takes another request; an in-flight round is
finished first even when the worker overwrote its mailbox. A request off the
launch pins or before the code report is admitted only to record `refused`. The
gate's collect:true requires the admission bound to its request; collect:false
with a replaced request under an admitted collectionId refuses. Landing waits for
a result of every admitted round, and a refused or failed round never blocks it.
Inspect `reports/KEY-collector-aN.log` for admissions, results and attention.
The attempt lock `reports/KEY-collector-aN.lock` stores pid/procStart and the
active gate incarnation. Start reclaims only a dead holder and dead gate tree;
unknown process telemetry refuses. Collector and gate use separate dedicated process groups. A gate waits on stdin
until the collector durably records its incarnation; parent death before release
cannot launch an unregistered gate. Validation also registers its gate group in
the held per-head lock before release; reclamation checks both recorded trees.
Group membership preserves orphan descendants; a group left after the gate closes
is stopped before reconciliation. Stop verifies incarnation, requests graceful
shutdown and lets an active gate finish before releasing locks.

Before collection, find history by collectionId and compare actual receipt
bindings (including risk/critical, grants and verification) against the admitted
request. Under the per-head lock, restore the mutable head envelope from history
and record the result, including failed reviews, without repeating review. A
durable collection-start record in `consumed/KEY-aN/collections/<collectionId>.json`
stores launches and the active gate incarnation. Before a receipt exists, a dead
group permits `collectionRetries` (default 1) more launches of the same
collectionId; exhausted retries record `failed`. A live or unverified gate keeps
the round in flight, never failed. Any receipt, including provider failure, ends
retries; immutable history wins over mutable head evidence. Reclaim a stale
per-head lock only through its exclusive `.reclaim` marker after proving
holder/group descendants dead.

Receipts carry no signature: `evidenceRoot` sits outside every worker grant
(launch, gate and collector check it), so its regular files under `history/` are
the receipts; older signed envelopes still read. No command writes to Linear.

### Greptile decisions

Ship pins capture `orchestration.ship.botChecks` and the optional Greptile mode
from the immutable base. For `own`, the base's `.greptile/config.json` decides
whether `autoReview: []` requires an on-demand decision. `none` skips Greptile.
Auto-review and legacy products that expect Greptile keep the existing wait
from green mandatory CI and get one call from Ship if Greptile is silent. The
other configured bots keep the green-CI clock.

In on-demand mode dispatch pins the GitHub repository as `shipRepo`.
The collector finds the open PR for the attempt branch in that repository
and verifies the latest passing collection on its current head against the
live PR and base. It retries missing decisions on subsequent passes, including
after restart. Under the PR publication lock it checks all attempts' calls,
saves a pending decision before posting, then records the binding, publication and author IDs,
origin (`auto` or `manual`) and first clean result time in `evidenceRoot`.
A pending file cannot authorize a call. Recovery finishes the same decision
when the comment is already visible. An older file without origin is manual. The host verification
snapshot protects these files. Ship reads the decision under the lock that
serializes the start of host verification. It checks again under that lock at
draft exit and at publication of the call. The lock uses a read-only descriptor
on the orchestrator root. The start gate checks the locking tool for pinned
on-demand attempts: `flock` from util-linux on Linux and `python3` with `fcntl`
on macOS. Host verification takes the shared lock into account only when a pin
in the product's dispatch requires an on-demand decision. Worker requests cannot
supply this decision. An orchestrated worker cannot use `ship-pr.mjs decide` or `mention`.

Use [Quiescence](install.md#quiescence) when first installing this change over a
pack whose host verification does not share the lock. A host verification from
such a pack can open while the new Ship holds the lock.

The collector chooses `skip` for any previous call on this PR, including
the same head in another attempt. Otherwise only release text gets `skip`:
`CHANGELOG.md`, `VERSION`, `UPGRADING.md`, `changelog.d/**` and version-only
edits to `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json`. All
other changes, including Markdown skills and references, get `call`.

Only a named risk warrants a repeat on a new clean head. Run
`collector.mjs decide --root DIR --issue KEY --attempt N --repo OWNER/REPO
--pr N --head SHA --decision call --reason TEXT` before the automatic decision.
The first writer wins. Ship rechecks all calls under the PR lock after draft
exit and suppresses a duplicate automatic call. It waits up to five minutes
per call; after that Greptile becomes advisory for that head (`молчал`) and late
comments go through the late-PR-remarks / late-bot-feedback paths as successors.
A later skip preserves the earlier answer and idle time. Greptile's
security check is advisory and cannot answer a call. Use normal quiescence
for upgrade or rollback. Previous packs keep the files and resume manual decisions.

An urgent Greptile finding needs a verified fix in the next round, even
on the fast path. Keep the original head and text in `prRemarks`. P2 is fixed or answered in `botRemarks`.
The worker follows the same ship-fix path for failed CI, with a new gate
attempt/stateFile/head/proof and preserved previous state. The automatic bot
clock in `reports/<Issue>-a<attempt>-ship-bot.json` survives those changes.
The certificate keeps `Бот: ответил|молчал|нет` for Deploy. Branch-required CI
and owner remarks still apply.

### Late PR remarks before merge

For a managed attempt, the first green Ship publication starts the late-remark
check. A later Ship or head keeps outstanding remarks open. An edit after
first green Ship also counts. Deploy reads each remark separately. Early review
threads remain part of Ship.

Use `node scripts/pr-publications.mjs reply --root ROOT --issue KEY --attempt N
--repo OWNER/REPO --pr N --remark ID --class safe|dangerous|fixed --reason TEXT`.
For `fixed` add `--head SHA`. The command reads the PR back and registers
the exact response in `dispatch/KEY-aN/late-pr-replies.json`, next to the pins
and outside the worker's write grants. Deploy requires the posted marker and
its matching journal record. An edit to the remark needs a fresh response.

A `safe` reply closes the named bot or outside author's remark. A human with
write access also needs a subsequent Ship publication. For danger, record the
remark ID in «Изменение задачи» and use `resume.mjs`. The worker sends the
remark in `prRemarks` and requests a round through `gate.mjs preflight`.
The new head needs a checked fix and green `gate.mjs ship`. Publish `fixed`
for that head before Deploy. The current head must match the reply. A dangerous
remark cannot be lowered to `safe`. The head check at the merge call remains
part of Deploy.

### Late bot feedback

At every product deploy and orchestrator restoration, read bot reviews/comments
on merged PRs from the last processed point in the journal: last update time and id.
Read all pages and select updates after that point, with no age window; include inline reviews.
For reviews without updatedAt, reread prior reviews and compare their bodies and inline
comments with the last processed version; an edit is new feedback even for an older id.
Turn every late P1/P2 into a correction Issue, deduplicating by
PR/review id and finding. Record/read back the Issue before advancing the journal
cursor. Failed writes leave the point unchanged. On first adoption, create the four
known outstanding P1 Issues immediately; the PR worker does not own these writes.

Launch pins are immutable with their fingerprint (`effectivePins`, round binding);
pins versions no longer exist and an amended registry entry from an older pack is
refused. For a new obligation, write the «Изменение задачи» comment on the Issue in
words, then resume the same session with `resume.mjs` request `{root, issue,
resumeFile, taskChange: <comment link>}`; the resume file repeats the comment's
words and its link, since reviewers cannot open Linear.
Resume records the delivered text append-only in `dispatch/KEY-aN/task-changes.json`
and the review round reads it with the Issue; a refused resume records nothing.

- For a new clarification that adds no obligation, write a comment on the Issue
  with `Без нового обязательства: <причина>`. Put the clarification and its link
  in the resume file and omit `taskChange` from the resume request.
- To mark a clarification already recorded by `taskChange`, write and read back
  a decision comment on the same Issue. Include `Без нового обязательства: <причина>`,
  then `Обязательства: до и после одинаковы` followed by the shared list of
  obligations. Include this machine line on its own line:

  ```text
  mono-task-change: editorial issue=<KEY> attempt=<n> entry=<номер> url=<ссылка изменения> sha256=<sha256 текста записи>
  ```

  Read the Issue's comments (`list_comments` or `RetrieveEntities` with `selectByType: {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"comments":{"select":{"body":true,"author":true,"createdAt":true}}}}`) and save the fresh response
  as `{issueId, issueKey, comments}` using the ID and key of the Issue you read.
  The comment ID must match the decision link. The export must bind the comment
  to the pinned Issue. A project attempt can use a matching Issue key, a
  matching pinned Issue ID, or the canonical comment URL from the export.
  An issue-only attempt needs the Issue ID and either the key or the exported
  canonical comment URL.
  On the host, run `node <pack>/scripts/orchestrator/task-change.mjs mark --request <absolute-json>`.
  Supply `{root, issue, attempt, entry, entrySha256, decisionUrl, commentsFile}`,
  with absolute `root` and `commentsFile` paths. Hash the exact UTF-8 `text` of
  the saved task change. The command requires the last active entry, no receipt
  that reviewed it, and a clean receipt for the restored contract on the
  current clean head and pinned base. A host verification in this root or an
  unfinished round of this attempt blocks the operation. Repeat an interrupted
  command with the same decision. Once it passes, put the clarification in the
  resume file and omit `taskChange`. The journal
  `dispatch/KEY-aN/task-changes-editorial.json` keeps the decision and its outcome.
  Host collectors from the release introducing `mark` guard this file alongside
  `task-changes.json`. Older gates continue reading the active file.

After an environmental `not-reviewed` streak the request is `{root, issue,
resumeFile, reviewRetry: true}` instead (never both): resume records
`{number, recordedAt}` in `dispatch/KEY-aN/review-retries.json`, drops it when
the launch is refused and marks it `void` (with the reason, under the attempt's
own `review-retries.lock`, never the shared `launch.lock`) when its startup is
refused; a void retry never counts. Every read-modify-write of that file (record,
drop, void, the restore after a tampering host run, which keeps a later void)
holds `review-retries.lock`, after `launch.lock` where both are held. The
contract stays unchanged.
Resume carries no grants or network override: a risk, critical or grant change is
a new attempt on the same branch.

On spawn, pin evidenceRoot and the complete workerWritableRoots in the request/registry. Build collection and worker verification requests from the launch pins. Use ~/.mono-agent-workflow/evidence/<product>/ outside EVERY
worker-writable root (including the orchestrator root and temporary grants).
Only the collector outside all worker sandboxes runs collect:true. The gate runs the read-only review round ([Review rounds](#review-rounds)) on an export of the pinned tree and runs no verification. Keep all orchestrator control state read-only. Repository-configured executable Git filters are unsupported by privileged gate reads: the gate refuses before execution. If a product requires such filters, obtain a trusted isolation policy instead of disabling this check.
Publish enforces code → preflight → ship: read the latest earlier phase reports; missing or mismatched predecessors refuse. Fallback publication supplies --root. Worker collect:false must pass before ready.
A review fix uses a new head and collectionId: preflight-collect:<head>:<n>, with n incremented for each round request on that head, including a retry after a refused or failed round. Never let a worker collect or select new pins. Preserve failed receipts.
The gate locks collection per head in evidenceRoot. Spawn releases the registry lock after durable PID registration, waits for thread.started outside it, and registers the same attempt/PID thread under a short lock. Collector reclaim uses the incarnation/group checks and marker above; never remove a live or unverified lock or start a competing collector. Before the ship gate independently run preflight collect:false with the same dispatch request; Preflight and merge stay bound to the head (`deploy.mjs --match-head-commit`).
Keep reports as the sole writable mailbox; journal, registry and the round ledger remain outside the sandbox grant. Hostile local operator attestation remains out of scope.

The worker keeps in-phase order: drift sync before leaving draft (`ship-pr.mjs
ready`), ready certificate before formal review, In Review after leaving draft. Keep phase=code|preflight|ship and the same
delivery context/log. A retry after terminal parked archives a reconciled capsule
only after the new attempt has read the Issue's Linear state back; never erase old
receipts.

Consume final green only after current preflight/ship gates; landing still
requires the code and preflight reports and a result for every admitted round of
the attempt. For parked, read
the worker's park comment back; if the worker died without one, write the
reason/text and next action to Linear in this SAME turn, read it back,
and then decide/escalate; missing write access remains an explicit pending action,
never a hidden stop. No report → recovery, never implicit green.

## Heartbeat

The Monitoring Protocol defines when to intervene; the heartbeat is the
external pulse that notices dying workers without spending orchestrator
turns. The runtime is `scripts/watch-workers.mjs`, resolved from the dispatched
pack root; the same source serves development and fixtures. It reads worker
state and, in persistent mode, atomically writes its own `watcher.json` each tick: pid,
procStart, packVersion, startedAt, beatAt, intervalSec; while `workers.json` names a
worker it also keeps the Claude login fresh every five minutes (stderr only). It emits one stable
line per watcher event to stdout —
`<ISO time> EVENT:<stall|dead|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|gate-ack|halt|idle|login-expiring|login-expired> <ISSUE-KEY|-> <detail>`.
`phase-rejected` names the task and mismatched identity fields when a phase
report fails strict report-to-task correlation. It never accepts the report or
suppresses liveness on its strength.
`screen-check` («screen check needed: KEY head SHA») repeats while a round waits
for the host's screen check ([Screen check before review](#screen-check-before-review)).
`live-run` repeats while the collector request or Ship wait still needs a result
for that head ([Live run](#live-run)).
The watcher observes the active registry (`workers.json`), not the
directory's history; retired Issues' logs are outside its scope.

- At session start/restart, before any worker spawn or resume, the orchestrator must
  start the watcher against the mailbox root:
  `node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono-agent-workflow/orchestrator/<product> --config <cfg>`.
  Use the absolute product config path so watcher and worker share delivery clocks.
  Substitute `<pack-root>` with the dispatch pin or loaded plugin root;
  never use the product/worktree current directory.
  Keep it as a tracked background process of the session, with its stdout
  observed by the runtime's monitor primitive (Claude Code: Monitor with
  `persistent: true` or equivalent) continuously for the whole wave.
  Periodic wakeups are a fallback only as an explicitly recorded degradation;
  record the cause and binding in the ledger, and record actual monitoring recovery.
  Under `launch.lock`, spawn/resume require a pulse no older than three intervals,
  no more than one second in the future, and a live pid with matching procStart.
  `watcher-required` gives the start command; refusal registers no attempt and
  consumes no attempt allowance. Read-only `spawn --pins` is exempt.
  The common launch path rechecks the pulse before spawn under the same lock.
  Pre-spawn refusals register no attempt. At that boundary a launch registers its
  attempt and registry entry and keeps them if process creation then fails (the
  attempt is spent); a resume records its task change and drops it when the process
  never started. An indeterminate real launch retains its recovery evidence and
  refuses an automatic duplicate.
  If the session and watcher disappear together while a worker runs, the pack
  cannot detect that loss; the orchestrator environment owns that supervision.
- `parked` (detail `reason= next= phase=`) and `green` (ship) come from the
  attempt's newest correlated report or capsule and repeat every `--repeat-sec`
  until a resume, a new attempt or deregistration: act on them at once.
- Each changed phase report file emits `phase`, regardless of stage order.
  Deduplication stays per file/mtime/size; a round wait follows the round
  request file and its ledger result, not the phase reports.
- Watcher liveness events are Monitoring Protocol triggers: treat `stall`,
  `dead`, and `spawn-fail` lines as inspection triggers — read the worker's
  latest state first, then act on confirmed need. An alarm alone is no owner
  blocker; false alarms and other no-change wakeups stay silent in chat and ledger. `spawn-fail` feeds the spawn
  verification kill+retry rule in Worker Transports. Non-JSON contamination
  before later valid JSON events produces one diagnostic warning on stderr,
  not a repeated watcher event, and does not suppress stall/dead checks.
- `completed-without-report` and `failed` on Claude Code require recovery in the
  same session after reading the latest phase state; neither is a terminal task
  outcome. Only an attempt-correlated green/parked report supplies that outcome.
- `report` is emitted for managed `codex-cli` and `claude-cli` workers, whose JSONL log provides
  the correlation surface. The report must match the worker registry's A5
  identity and issue/stage, and must satisfy the exact v2 freshness predicate:
  report mtime is at least the log birthtime and at least log mtime minus the
  stall threshold. On `report`, read the correlated report and consume its final green/parked outcome.
  Report delivery is at-least-once across watcher restarts:
  one process suppresses an unchanged mtime+size version and emits an updated
  version, while a restarted watcher emits the current version once again.
  The consumer deduplicates by reading the report's current state.
  Desktop/fallback transports keep their existing report-polling contract; the watcher never
  emits `report` for `claude-code-desktop` or `fallback` entries.
- `gate-ack` rides the same correlation surface as `report` and the same
  at-least-once rule: managed CLI entries only, registry-matched identity and
  stage. Its freshness is deliberately NOT the report's, and the difference is
  load-bearing in both directions. Delivery asks only that the ack BELONG to
  this attempt — its mtime at or after the attempt log's birthtime — because a
  resumed worker's own execution advances that same log, and an ack left
  unconsumed by the crash window has to keep reaching the consumer precisely
  then; a delivered ack is therefore not a claim that the worker is still
  paused. Suppression asks the stricter question and applies the report
  predicate too, since only a current pause may silence liveness. A polling
  transport applies the same split: it must not discard a retained ack merely
  for lagging the log, or it discards the crash-recovery evidence.
  Delivery is at-least-once per watcher PROCESS, exactly as `report` is: an
  unchanged version is not re-emitted while that process lives, and a restarted
  watcher emits it once more. For a report that suffices because the
  orchestrator also polls the mailbox for reports; an ack needs the same poll
  for the same reason, and the orchestrator does poll for both. Never treat the
  event as the only route to an ack — a consumer that missed it while the
  watcher stayed up would otherwise see only the later `dead`, and the ack it
  must reconcile would sit unread. Its file is
  `reports/<ISSUE-KEY>-gate-ack-a<N>.json` or the worktree fallback path, whose
  minimal shape carries no identity fields, so its correlation comes from the
  registry entry and the log it belongs to. In the shared `readGateAck`
  boundary, the watcher validates the complete shape of
  `registryEntry.gates` before any set operation and then compares its names
  with the ack. When an ack exists, absent or malformed `registryEntry.gates`
  makes it unusable; there is no source-identity discriminator and no form-only
  legacy branch. Entries without an ack do not evaluate this gate-list consumer
  rule and keep their ordinary watcher liveness signaling. With a durable list,
  `gates-passed` requires exact set equality, while `blocked` accepts a
  non-empty subset with no foreign names; duplicates are invalid in both
  branches. Any mismatch produces neither delivery nor suppression. The
  watcher never mutates the registry snapshot. It also validates the ack whole
  and fails closed: a missing or malformed ack `gates` array, or
  `gates-passed` over a gate that did not pass, is treated as no ack at all. It is scoped to
  the delivery that can have a startup gate phase — a `mono-deliver` log — so an ack
  beside a legacy `mono-preflight` or `mono-ship` log, which carries no
  lifecycle move, is spurious and neither delivers nor suppresses.
  A fresh usable gate-ack suppresses `stall` and both `dead` branches for that
  worker during a bounded handoff: `gates-passed` waits for lifecycle
  application and wait-mode consumption or resume. A valid `blocked` ack gets the same bounded suppression until its stage
  report is observed or the ack is consumed, so the normal ack-before-report
  interval cannot start duplicate healing. That suppression is bounded twice
  over. Normally the
  consuming the ack ends the startup window. Wait-mode .applied gets only the
  fixed post-consumption continuation in Monitoring Protocol; legacy rename
  immediately re-arms the ladder. When both a `gate-ack` and a `report` are emitted for the
  same worker, the `gate-ack`
  comes first, because the consumer reads the ack's status before it acts on
  the report. But if lifecycle application succeeds and the resume, the
  registration, or that rename then fails, nothing would consume the ack at
  all, and freshness against the log never expires by itself: so suppression
  additionally lapses after a few stall thresholds of wall-clock, and the
  ladder re-arms on its own. While an unconsumed usable gate-ack is
  present that bound also governs over ordinary report suppression, which is
  unbounded by construction: otherwise a report left beside the ack — the
  very pairing this protocol sends to reconciliation — would silence the
  worker forever and reconciliation would never be triggered. That clock runs on the PAUSE — the worker's log
  going quiet — never on the ack's own timestamp: the ack sits at a
  worker-writable path, and a deadline the worker can refresh by touching
  the file is no deadline at all. That is an age window rather than a ceiling: an
  ack dated in the future buys no suppression at all, because the worker sets
  its own timestamps on the fallback path and a forged date would otherwise
  reopen the same unbounded silence. A gate pause that outlives that bound is a stuck
  handshake, not a healthy wait, and the orchestrator is meant to hear about
  it — reconcile the worker, then either retry the resume or consume the ack
  and treat it as the no-ack path. Suppression
  demands the same registry correlation delivery does: an ack the watcher would
  not deliver cannot silence liveness either. On `gate-ack`, read the
  exact correlated artifact, revalidate it against `registryEntry.gates` from
  the current attempt with the same status-asymmetric rule, and only then
  branch on its `status` —
  `gates-passed` runs step 4 onward
  of Two-Phase Dispatch Handshake, `blocked` applies nothing and waits for the
  ordinary stage report that path also writes. Either way it is a
  delivery event, never a Monitoring Protocol trigger. Every consumption
  branch atomically publishes the trusted private
  `<orchestrator-root>/consumed/<ISSUE-KEY>-gate-ack-a<N>.json` record first,
  then renames the attempt's ack candidates, and only then removes
  `registryEntry.gates`; a tombstone alone never authorizes cleanup.
  Non-Codex transports
  keep the polling contract here too.
- `idle` is product-wide (its issue-key slot is `-`) and fires after the active
  registry has been empty longer than `--idle-sec` (default 300). A5 retirement
  means `retire.mjs --mode closeout` removed the Issue entry; `control.json` state `idle`
  does not retire a remaining entry, and entries present while control is
  `active` or `draining` always block `idle`. `idle_since` is the later of the
  registry mtime and the last emitted watcher event, so any emitted event moves
  the clock forward; repeat emission is no more frequent than that idle window
  (and remains subject to `--repeat-sec`). On `idle`, the orchestrator records
  the idle period and its cause in `ledger.md`, satisfying the mandatory
  longer-than-five-minutes idle rule rather than treating it as routine polling.
- The stall threshold is at least 90 seconds (default 120); lower values
  misread normal turn gaps as stalls, and the watcher refuses them.
- Healing ladder, in order: nudge (resume the thread demanding a report) →
  respawn (rebuild stage state per the Monitoring Protocol) →
  session rotation (fresh thread and fresh attempt-numbered log). Alert the
  owner only when the ladder is exhausted (owner decision Q3); never page
  on the first stall.
- Forced worker termination is a process-tree operation: starting from the worker PID recorded in the registry, enumerate descendants recursively with `pgrep -P`, terminate the captured tree leaf-to-root and the wrapper last (never kill only the wrapper PID), then prove from the captured PID set plus an exact transport-thread-id process search that no survivor remains before resume, respawn, or session rotation. A survivor can retain the transport thread and hang every later resume.
- Every healing step and its result are mandatory ledger entries — a
  confirmed intervention is never routine polling. An inspected alarm with no
  change creates neither a routine ledger entry nor an owner message.
