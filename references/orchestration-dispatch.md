# Orchestration Policy: Dispatch

Part of the `mono:orchestrate` control-plane policy. `references/orchestration.md`
holds the always-read part and the map of parts. Read this part before any worker
dispatch, spawn or resume.

## Orchestration Mode Precedence

Apply the Orchestration Mode Precedence section of `references/worker-contract.md`.
Apply Delivery Write Barriers in `references/orchestration-delivery.md`: the worker writes and reads back its own Issue records; consume final green/parked separately. The resume sweep is crash recovery,
never the normal application path. Direct start is the default: workers begin
implementation immediately without a two-phase ACK pause.
Never describe pending state as applied.

### Generated dispatch as audience adapter

The stage skills are one surface for every worker model. The generated dispatch
is the per-Issue layer that adapts it, so safety redundancy is tuned here and
never by editing a skill for one model's benefit. Two rules bound this:

- The dispatch may repeat, resolve, and enumerate. It may not soften, reword,
  or replace a rule. Split precedence above still holds — the skill wins on
  rules, the dispatch wins on facts — so a redundancy that paraphrases a gate
  is a defect, not an adaptation.
- The skill's tier-1 "Read now" ladder is a floor, not a ceiling. A dispatch may
  promote a "Read when" entry into a required read for that run when it knows
  the condition already holds; it may never demote a tier-1 entry.

Set `orchestration.workerAudience` in the project config (`gpt-worker` |
`claude-5`; default `gpt-worker`, which is the safe direction). It selects how
much redundancy the generator emits:

| Dispatch element | `gpt-worker` | `claude-5` |
| --- | --- | --- |
| Identity gate: fully resolved command literal, exit-0 success string, the confusable-pin warning | carried | carried |
| Byte-frozen paths with their expected hashes; the exact protected-surface list | carried | carried |
| Verification surface: one runnable command per item, or the item marked as a judgment check | carried | carried |
| Restating AFK gates the skill already binds — single-writer, no sub-delegation, never-ask, report-before-stop | restated inline | one pointer line to the stage skill and this section |
| Parked reason semantics (`blocked` vs `needs-human` vs `needs-decision` vs drift) | restated as an explicit decision list | named only where this Issue makes one likely |
| Worked output shapes (comment, certificate, report skeletons) | inlined in the dispatch | referenced by path, composed at write time |
| Per-step ordering the skill already fixes | re-enumerated | omitted |

Anything a worker cannot execute without guessing — an absolute path, a command
literal, a hash, a confusable pair of values in play — is carried in full to
both audiences. Facts are never compressed for either column.

### Orchestrator dispatch command

Select [execution Issues](lifecycle.md#задачи-этапов) before dispatch; never pass a task labelled
`Этап` to `dispatch.mjs`, which cannot inspect labels. This selection applies to
every dispatch path below, including retries and corrective work.

For [execution Issues](lifecycle.md#задачи-этапов), installed command: `scripts/orchestrator/dispatch.mjs --issue KEY --root DIR
--config FILE --snapshot DIR`. Keep the source snapshot and control JSON files outside worker grants
and macOS user temp, for example under `~/.mono-agent-workflow/decisions`.
Use real directories and single-link files; `--root` must belong to a catalog registered in `~/.mono-agent-workflow/product-catalogs.json`. Optional risk/critical, profile, handshake and
role/reason pin the attempt. --open-decisions N, --verification JSON or `orchestration.dispatch` defaults are
required (defaults also cover product, evidenceRoot, budget); `--moves JSON` and
`--gates JSON` are optional and default to `[]`. When `orchestration.dispatch.verification` is set, worker
dispatch without `--verification` uses it as default; passing an explicit
`--verification` that differs from `orchestration.dispatch.verification` prints
a warning, and release verification (`scripts/pack-release.mjs`) always uses
only `orchestration.dispatch.verification` from the released commit. --worker-writable-roots
JSON adds roots including temp; worktree/Git/mailbox roots are derived.
--skills-root overrides the installed root for scratch tests.

The config is at the project repo's `.agents/mono-workflow.config.json`.
The command fetches origin/main (time limit, no password prompt) as the pinned
base and creates `.worktrees/KEY` on `mono/key` from it, or on the existing branch,
or verifies that existing worktree branch. A branch that lacks the base gets it at
launch as one merge commit, nothing pushed; if merging `main` conflicts, launch
leaves the branch untouched, names the conflicted paths in the dispatch prompt and
ledger, and lets the worker run `git merge` (including `.agents/` updates) and
resolve conflicts in its worktree. A refusal (author or committer unset in git
settings, dirty tree, ignored file in the way, server branch ahead, server
unreachable, branch in another worktree) names the reason, changes nothing and
spends no attempt; a later pre-registration refusal undoes pre-application, then
the merge, or says «launch merge kept» and why ([Fresh main at launch](../HANDBOOK.md#fresh-main-at-launch)). Snapshot: `issue-KEY.md`, `approval.md`,
`project-brief.md`, `prd.md`, `tech-spec.md`. Before dispatch, read the Issue's
project relation and Project, then paginate every Project comment. Normalize:
`idea/project.json` = {id,createdAt,status,body,language}; language from
languages.linear (Russian→ru, English→en; otherwise configure ideaGate.headings).
`idea/idea-records.json` = {complete:true,comments:[{id,createdAt,body}]}; true only
after all pages. `issue-context.json` = {issueId,issueKey,projectId,blockedBy:[Issue keys]} from
all Linear Blocked by relations; explicit [] when absent. For package starts,
dispatch selects only blockers in approval.md's issues= set. Without that token
there is no declared package chain; ordinary external blockers produce no chain input. Before launching a
chain task, supply predecessors/<KEY>/code-report.json (final code phase report)
or code-report.md (legacy published report) and merge.json = {issue,mergeCommit,head}
from the merged PR. Dispatch verifies merge ancestry on fetched origin/main,
copies both into snapshot/predecessors/, writes chain.json and embeds the full
reports/commit inputs in the dispatch. Missing input refuses blocked «нет отчёта
предшественницы»; no predecessor means no chain files, even with stray sources.
A legacy report has no promised list; compare only its merged commit. Workers
start from these inputs and main, stop scope-drift-needs-handoff if promised code
is absent, never rebuild it. Scheduling remains Handoff/orchestrator-owned.
For a package record, `tech-spec.md` holds the content of the current record's
`mono-package` fence (its `- U<n>.` units, `## Кратко` and manifests stay
parseable; the dispatch label `Tech Spec:` stays) and `approval.md` is the authorized
start comment; before dispatch verify ordinary `by=owner` (PC-016: an answer to
the shown summary, or a named «Согласие наперёд:» whose `mono-forward: granted
scope=start` you check in Linear: not revoked before the start, same PRD and Design
versions, same words; the worker accepts the pinned
`approval.md` prose and is not BLOCKED by missing consent records), or delegated
`by=orchestrator` with reason/countercheck (latest Idea mark or earlier owner decision),
never bundling unapproved stale/legacy Idea: owner agreement/record/fresh check first; listing this
Issue, and names the record version it started with its `sha256`; the current
version is that one or is reached from it by a verified chain of class 1-2
versions with protected surfaces and Issue set unchanged. A class 3 version after
it needs a new authorized start; never rewrite the old start. A legacy package keeps
its Tech Spec and approval comment.
`approval.md` is the exact start or package approval comment; `approval.json` =
{commentId,createdAt,bodySha256}, SHA-256 of its UTF-8 bytes. That comment must
appear in this Project's comments with matching timestamp/body hash.
Require exactly one approval_status=approved and no other approval markers;
unmarked approval is allowed only before ideaGate.since, reported as
legacy-before-cutoff. `checkIdea` approved runs before attempt registration;
refusal names code/project and consumes no attempt. Issue-only keeps its existing
`issue-only.json` envelope (marker,label,fingerprint,config,ownerApproval,seam),
passes seam to checkIdea and needs no Project files. Right before dispatch, read the
Issue's comments again (`list_comments` or `RetrieveEntities` with `selectByType: {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"comments":{"select":{"body":true,"author":true,"createdAt":true}}}}`) into a file and pass it
as `--owner-comments`. Text in fences and quotes does not count. The saved approval
(`ownerApproval.id`) must still be there; every decision comment (a line starting
`Решение владельца:` or the older «Владелец: ответил «…»», `Owner principal:` or
`Старт:`; a plain sentence about the owner is none) is verified again by `resolve-issue-context.mjs
--verify-owner` and must name one owner; the latest one must carry the snapshot's
fingerprint and one «Старт: сейчас»; the latest marker must approve that fingerprint.
Otherwise the task does not start; the saved snapshot never stands in for this read.
For delegated small fixes from QA, also read the source Issue comments into
JSON and pass `--source-comments` to `dispatch.mjs` or `spawn.mjs --request`
for verification against the confirmed publication. For a code-review source,
the launch reads the named attempt's pins under `--root` and verifies the
finding against the host's review receipt. For a standing-permission release
(`--release true`), the launch verifies `orchestration.releases.permission`,
the exact `origin/main` candidate SHA against `База выпуска:`, every first-parent
commit and `changelog.d` fragment since the previous release tag, and each task's
owner approval (from host `dispatch/` or optional `--source-comments` keyed by
Issue; small fixes count only when `orchestration.releases.includeSmallFixes` is
`true`). Both standing-permission paths require the live permission setting, and
`releaseVerification` remains unchanged. For both flags create a new, unlinked JSON file directly in
`~/.mono-agent-workflow/decisions` (create the directory with mode 0700).
Use its absolute physical path and remove the file after the command returns.
Repeat the Linear reads for every saved request retry. Keep that directory and
`~/.mono-review-trees` outside all worker grants.

For a UI task with U2, its Read first must contain
`Дизайн: запись mono-design <id>,` and its full `images` hash. Prepare
`design.json` in the source snapshot: {issue,recordId,images,dump}; `dump`
points to fresh raw design-gate responses (Project, all comments/requests, PRD).
The dispatch command runs `idea-gate.mjs design` itself using the product config,
checks the selected record, its Project against the task’s verified Project,
and the copied design fingerprint, and writes PNGs and composition JSON files
to `snapshot/design/`, plus normalized `snapshot/design.json` and the consumed raw responses in
`snapshot/design-input/` for refused-attempt retries. It renders the final snapshot
path in the worker prompt. The AFK read exception covers only its pinned
`snapshot/design.json` and `snapshot/design/*.{png,json}`.
Copies stay outside the worktree and are never
committed. Without a U2 record omit this manifest: no PNGs are supplied.
An Issue naming U2 without its source manifest refuses dispatch. Textual
owner/product taste rules come from the Issue's context snapshot, including
UI work without mockups; home paths alone cannot substitute for those rules.

After the Idea check and before registering an attempt, dispatch checks Research.
For a Project package, read the Research document named by `id` or `url` in the
exact `approval.md` comment. Save the named document as snapshot inputs:

```text
research/document.json  {id,url,title,projectId} from the document metadata
research/document.md    body copied unchanged from the Linear read-back
```

Do not substitute another Project document titled «Исследование». The gate reads
only the one `mono-research` JSON fence in the named document: `project` must match
the Project UUID, `outcome` is `ready`, `hold` or `not-required`; `hold` and
`not-required` require a nonempty `reason`. Extra fields, including the older
record format, are allowed. Prose, `interface`, fact quality and PRD decisions
are not checked. Run `node <pack-root>/scripts/idea-gate.mjs research --snapshot <dir>
--config <path>` to inspect the same snapshot without network access; output is
one line, `research-gate: pass|fail: <code> project=<id>`.

`researchGate.since` optionally overrides `RESEARCH_GATE_DEFAULT_SINCE` with a
valid `YYYY-MM-DD` UTC date. The default is `2026-10-19`, 00:00 UTC, active since 0.33.0. A package whose `approval.createdAt` is strictly
before this date passes as `legacy-before-cutoff`; equality requires Research.
An Idea `issue-only` verdict with no Issue Project passes as `issue-only`.
Neither exemption reads `research/`, and the directory may be absent. When it
exists, dispatch copies it into the attempt snapshot; absence never triggers a
copy for an exempt package. Other packages require the named document. Any read
error refuses the launch. Research refusals name the code and Project and do
not register or consume an attempt. The closed codes are `pass`, `not-required`,
`issue-only`, `legacy-before-cutoff`, `research-missing`, `research-bad-record`,
`research-other-project`, `research-not-referenced`, `bad-since`, `read-failed`.
This is a dispatch-only check; preflight, ship and direct worker launch do not
add another Research gate.

Dispatch saves idea files, approval/context and selected-record.json plus the
cutoff/headings policy; pins.idea binds path/projectId/recordId/fingerprint/digest/
artifactDigest/verdict. artifactDigest covers canonical contents of every saved
idea file and its approval/context (or issue-only envelope). Resume keeps this
binding unchanged; a new idea record needs a new attempt. Collection requests
must carry the same idea. Preflight collection and ship reread files and require
the semantic/artifact digests and receipt binding to match. Launch pins
before 0.32.0 may omit idea; newer launches cannot. The worker still judges
authenticated approval and delivery readiness at its gates.

Artifacts live in `dispatch/KEY-aN/`: pins.json, pins.sha256, start-gate.json,
spawn.json, dispatch.md, moves.json and snapshot/. The command resolves modelRoutes
from immutable BASE through spawn --pins, renders every named placeholder from
`templates/orchestrator-dispatch.md`, runs gate start, then spawn and appends one
`date -u` ledger line. No pre-spawn refusal registers an attempt.
--full-snapshot retains complete documents.
Retrying a refused attempt replaces the snapshot directory with exactly its
current composition, after capturing all inputs; superseded files are removed.

Short snapshot: Issue, approval, brief, prd-extract.md and spec-extract.md. Extract
exact A/F/R/AE/U keys with numeric IDs and optional prime/Cyrillic suffixes;
expand ranges, follow “Покрывает …” and inline semicolon coverage transitively
with cycle protection. Boundaries and block opacity follow the [U12 snapshot markup contract](#snapshot-markup-contract-u12);
I slice definitions are boundaries; I remains outside PRD/Spec coverage lookup. Always retain PRD Кратко/Что не входит в MVP/Допущения and Spec
Кратко/Архитектура/Контракты и границы/Риски и защита/Что может сломаться и как
защищаемся/Валидация/Релиз и откат; absent optional sections are skipped. Unknown
keys refuse before fallback; duplicate definitions or unclosed fences retain full docs with a note. Full deep/risky
and explicitly full dispatches retain full documents; issue-only has no Project
documents.

## Snapshot Markup Contract (U12)

`scripts/orchestrator/snapshot.mjs` first parses each document into a source-backed
block tree, then selects definitions and coverage from that tree. This is the
extraction contract; other Markdown features do not extend it.

- Headings have levels 1–6, with 0–3 leading ASCII spaces and whitespace or end
  after the opening hashes. Empty headings and whitespace-separated closing
  hashes are recognized. More-indented heading-like lines remain text.
- List items use `- ` or `* ` at any indentation column. Tabs advance to the
  next multiple of four. A selectable definition starts at the beginning of a
  list item or level 2–3 heading, with an existing A/F/R/AE/U identifier followed
  by `.`, `(`, whitespace or end. The identifier grammar and suffixes are unchanged.
  `I<n>` is only a boundary, never a selectable identifier.
- A list definition ends at the next heading of any level, or the next definition
  of any boundary family at the same or smaller column. Nested items, fences and
  text remain inside it. A heading definition ends at the next heading of any level.
  Coverage in an unselected neighbouring definition does not enter the closure.
- Backtick and tilde fences open with at least three matching characters and
  0–3 leading ASCII spaces. A backtick opener's info contains no backticks.
  Closing fences use the same character, at least the opener's length and no info.
  Fence contents cannot define IDs, end definitions or supply coverage; their
  source lines remain verbatim inside an included interval. Fenced example
  definitions are not duplicates, and fenced-only IDs cannot satisfy coverage.
  Other text markup (tables, HTML, footnotes and quotes) is opaque.
- Selection expands the existing ranges and follows both `Покрывает …` and inline
  semicolon coverage transitively, with cycle protection. An unknown ID reached
  from Issue coverage or any reachable definition refuses dispatch (d-003),
  including when duplicate definitions or an unclosed fence also exist.
  Duplicates and unclosed fences otherwise retain full documents with `note`.
- The always-included sections listed above stay unchanged; missing optional
  sections are skipped. Overlapping source intervals appear once in source order.

Named `scripts/fixtures/snapshot-u12-*.json` cases exercise each rule, including
MONO-95's columns, indented headings, indented fences, empty/closed headings and
nested items. Template and MONO-92 fixtures remain supported. The package-byte
fixture records pre-change extracts; scratch dispatch compares its output bytes
against that baseline. The delivery reading corpus does not grow.

## Direct Start and Optional Handshake

Direct start (`handshake: direct`, default across `codex-cli`, `claude-cli`, `agy-cli`) launches the worker straight into `mono:deliver` with `gates: []` and no two-phase ACK pause, no mandatory watcher PID/pulse check, no `control.state` admission check, and no artificial worker cap.

- **Explicit owner stop stays:** `control.halt: true` (without installer `operationId`) still refuses new spawns and resumes without stopping live workers. Missing `control.json` or non-active `control.state` never blocks start.
- **Per-attempt locking only, zero network under lock:** `dispatch.mjs` runs `git fetch origin/main` and CLI login probes before locking, then holds only `<root>/locks/<ISSUE>.lock` while preparing that single attempt's worktree, snapshot, pins and spawn (`workers.json`/`attempts.json` updates take a brief `workers.lock`). Concurrent launches of different Issues do not block each other.
- **Stale PIDs never block, duplicates stay blocked:** `checkSpawnAvailability` checks live PID + `procStart` (`isLiveRegisteredWorker`); a dead or reused PID in `workers.json` does not block starting the next attempt, while a live worker or repeated delivery of the same `spawn.json` / pins digest refuses without double-launching.
- **Immutable launch pins:** launch/registry entries pin `handshake` (`direct|wait|resume`, default `direct`), `profile` (`short|full`, default `full`), `pins {file, digest}`, and `procStart`. Short requires tiny/standard, `critical: null`, `afk: true`, `openDecisions: 0`.
- **Optional legacy gate-ack:** if a caller explicitly passes `--gates` and `handshake: wait|resume`, `scripts/orchestrator/accept.mjs ack` and `consume-gate-ack.mjs` still consume `reports/<ISSUE-KEY>-gate-ack-a<N>.json` (writing private `consumed/<ISSUE-KEY>-gate-ack-a<N>.json`, renaming ack files, then clearing `gates`).

## Worker Transports

Three transport operations: spawn worker, continue worker, read worker
reports. For a new managed attempt, dispatch and launch use the following
precedence from immutable BASE.

1. Explicit `orchestration.transport` in the main product config.
2. An explicit family choice for the attempted role in the effective model
   settings, including the choices file. GPT uses `codex-cli`, Claude uses
   `claude-cli`, and Antigravity uses `agy-cli`. Ordinary attempts consult
   `worker-default`, complex attempts consult `worker-complex` and require a
   recorded reason.
3. `codex-cli` when neither setting selects a transport.

A new dispatch or launch stops if the attempted role explicitly selects a
family that conflicts with `orchestration.transport`. The error gives the
role, model, transport and the instruction to fix the worker settings.
An older `worker-claude` override supplies a Claude model without selecting
the transport. A compatible route uses the role's configured effort, with
the default effort used when the setting is absent. An active attempt uses
its recorded transport and pins.

Every transport is pinned to the installed pack identity. Before dispatch,
read `packVersion` from `VERSION`, `surfaceRevision` from runtime and optional
`sourceCommit` from plugin identity, and copy them verbatim into the dispatch
snapshot and the new `workers.json` entry. At the first start and every stage
resume the worker runs `verify-pack-state.mjs identity` under the compatibility
rule in [Versioning](install.md#compatibility). Retain the task's original
identity after a compatible update; reports must still match the task record
strictly. Incompatible surfaces block with a named recovery: a new attempt.

### Pack identity gate invocation

Use the executable shape, quoting, path base, success criterion and pin rules
in `references/worker-contract.md` (Pack identity gate invocation). Resolve the
command with absolute installed paths and dispatch pins before launch; emit it
in full for both audiences. Never substitute a checkout's `SURFACE_REVISION`.

### Sandbox ladder

A mono:deliver process needs the union of phase capabilities from launch:
host-native sandbox mode (`codex-cli` inherits the host's `sandbox_mode` rather than forcing `workspace-write`, so `.agents/` remains writable when the host permits it; hosts running `workspace-write` still receive `writable_roots` and `sandbox_workspace_write.network_access`), network, writable worktree, the worktree-specific Git directory and the common Git directory, derived from the worktree, and only <root>/reports as mailbox.
codex 0.153.4 protects the metadata directory of an explicitly listed linked worktree.
Keep workers.json, attempts.json, control.json, consumed/,
logs/ and dispatch/ outside worker grants. Spawn uses --add-dir <root>/reports;
resume uses the supported writable_roots config override. Persist the complete
write-grant list in the launch capsule; phase capsules copy these dispatch pins.
Phase authority still limits code to implement, commits to preflight, PR/push to
ship; broader process capability never widens the Issue. Standalone phase grants
follow the worker contract. Hidden directories need exact grants. Disabled sandbox
remains exceptional, recorded in the ledger with the owner mandate/reason.

### Worker model selection

For an ordinary Codex worker, select [role:worker-default](model-policy.md#roles).
The orchestrator may select [role:worker-complex](model-policy.md#roles) per
dispatch by judgment, recording the reason under «Решил сам:». There is no
automatic risk-class-to-worker mapping. Resolve model AND effort from the
selected role over immutable BASE config through installed spawn --pins; copy
modelRoutes into dispatch, launch and preflight requests. Spawn verifies them
before launch. Record the role, policy values, parameters actually set and
transport case in dispatch and registry per `templates/orchestrator-report.md`. On resume preserve the
recorded launch pins; do not resolve new policy values for an existing thread.

- `codex-cli`: use node '<pack-root>/scripts/orchestrator/spawn.mjs' --request <json>
  and node '<pack-root>/scripts/orchestrator/resume.mjs' --request <json>,
  never a product checkout or session helper.
  Run --help for request fields. Spawn enforces start gate, explicit owner `control.halt`,
  [attempt limit and progress](orchestration-delivery.md#monitoring-protocol), durable
  empty-log pre-registration and explicit model/effort.
  It persists launch metadata in the attempt log before execution, preserving
  price evidence after registry retirement. No shell interpolation: prompt is
  read from dispatchFile and passed as one argument; stdin is /dev/null.
  Observe thread.started within 120 seconds; failed startup keeps its attempt
  and process evidence for reconciliation, never overwrites logs. Do not call a
  null-thread entry live. Register pid promptly, then thread once observed.
  Keep startup gate list while waiting or same-attempt recovery; new attempts
  provide a fresh list. The watcher bounds incomplete startup independently.
  Dispatch takes `orchestration.tools` from BASE and pins the shared server list.
  It reads `orchestration.codex.mcpServers` when the shared key is absent.
  Codex matches configured server names and fingerprints of their full HTTP
  addresses. The pins carry no URL credentials. It checks tool discovery with
  its app-server under the worker's flags. Codex apps, plugins and the
  built-in `node_repl` are disabled on shared-list attempts. Unavailable optional MCP
  servers are named in `missingMcpServers` and in the worker's report prompt.
  Their absence leaves the attempt running with the available tools. Codex
  checks the mandatory Linear reads and writes before registering an attempt.
  The pack supplies isolated, headless
  Chromium for `playwright`.
  To add a tool at the owner's request, pass `addTool` with `{name, reason}` to
  resume. Mono saves the addition with that attempt's launch settings. Later
  resumes reuse it and a new attempt reads BASE again.
  Resume preserves launch pins and appends the same log, refuses a live writer
  and incompatible surface revisions, uses cwd plus sandbox/network writable-root overrides (sandbox_workspace_write.network_access).
  Reconcile a crash before another resume; never silently retry a possibly live
  detached process. A per-attempt lock (`<root>/locks/<ISSUE>.lock`) left by a crashed caller requires process and
  registry reconciliation before removal. No phase dispatches/resume templates.
  Use consume-gate-ack.mjs only after handshake read-back/resume registration;
  its durable private record precedes ack rename and gates cleanup. At deploy,
  remove old helpers/spawn-codex-gate.sh, helpers/resume-codex.sh and
  helpers/consume-gate-ack.mjs, recording the installed replacements. Workers do
  not delete the external helpers.
- `agy-cli`: managed Antigravity CLI launch and resume through installed
  spawn/resume scripts using `worker-default` or `worker-complex` with a native
  `antigravity` route. Launch runs `agy --print <prompt> --output-format
  stream-json --model <id> --effort <effort> --dangerously-skip-permissions
  --no-server` with `--add-dir <root>/reports`; resume passes `--conversation
  <id>` with the recorded launch pins and appends to the same log. Known split
  model + effort pairs map to `agy`'s fused `<model>-<effort>` id while
  preserving the requested pins in `model_policy` and `model_launch`;
  `init.model` is recorded as `actual_model` (`agy-cli init identity`), and
  resumed `result.usage` totals are counted without double-counting across
  turns. Pre-launch and readiness checks probe `agy mcp list` for an enabled
  `linear` MCP server and refuse before attempt registration when it is absent
  or disabled.

### Claude worker transports

An ordinary Claude worker uses [role:worker-claude](model-policy.md#roles)
with the Claude route for `worker-default`. Older Claude overrides still
apply. A complex managed Claude attempt uses [role:worker-complex](model-policy.md#roles)
with the Claude route and a recorded reason. Resolve managed worker pins
with installed spawn --pins from immutable BASE config. Record the case
in every generated dispatch and registry entry, with unknown values kept
separate from the policy target:

- `claude-cli`: managed launch and resume through installed spawn/resume scripts.
  New attempts use the same pinned `orchestration.tools` list as Codex.
  Mono matches user or local Claude definitions by name and checks any pinned
  address. A claude.ai connection can match a pinned address under a different
  display name. When a point has no address or local definition, its matching
  claude.ai connection supplies the address. Mono passes local definitions,
  including Paper when configured, and the pack's isolated headless Playwright
  through a private explicit `--mcp-config` file. The settings allow exactly
  the matched definitions and connector addresses. Claude connector launches
  omit `--strict-mcp-config` because it drops claude.ai connections.
  Missing optional names appear in the launch record and the worker prompt.
  A difference from the Codex inventory is a hint. Older attempts keep their
  recorded Linear path and settings.
  The immutable BASE selects this transport and role; incompatible role, pairing,
  provider endpoint or credential reference refuses before attempt registration.
  Only native Anthropic subscription login is supported. Before each launch,
  positively confirm `claude auth status` under a closed environment allowlist
  with `USER` and without provider key/address variables; do not check CLI versions.
  Fetch GitHub login with `gh auth token` outside the worker sandbox and pass it
  only as a real process environment variable. Prepare a private, owner-only
  GH_CONFIG_DIR inside the grants, reuse it on resume, and keep stored credential
  sources unreadable. Redact stdout/stderr before storing either stream.
  The CLI's own native session storage is owner-only and lies outside this journal-redaction boundary.
  Submit the task on stdin with print/stream-json, pinned session/model/effort.
  Success requires matching init session/model, dontAsk, no key source, every
  matched server connected and a first successful assistant response within 120
  seconds. A foreign server, a disconnected match or a broken Linear tool set
  refuses a new launch before registration and names the server or tool.
  For Linear the worker can read its Issue, comments and statuses and call
  `save_comment`/`save_issue` (or `PostComment`/`EditComment`/`UpdateIssue` in the new Linear MCP tool set). A resume retains its agreed Linear path.
  Record requested effort separately from observed model and subscription login.
  Generate managed-settings/<KEY>-a<N>.json inside orchestrator control from the
  same canonical grants check used at launch/resume. File-tool Edit permissions
  and Bash sandbox writes use that set; protected control/evidence/pack paths
  remain denied through symlinks. Require sandbox availability and keep
  `allowLocalBinding: false`. New shared-list launches allow network domains
  with `*` and allow WebFetch and WebSearch. The browser uses a separate profile.
  The host probe saw TLS certificate failures through the sandbox proxy on some
  sites with both wildcard and explicit domains. Node's built-in `fetch` can
  bypass proxy environment variables and fail DNS in the sandbox. Use the
  observed error when recording a limitation. Keep the worktree and writable
  roots outside Claude's session scratch directory, where sandbox writes are
  denied. Grant a separate short path for Claude's internal temporary files.
  The worker starts with user, project and local setting sources disabled.
  Resume regenerates settings from attempt pins, keeps the same session/model and
  refuses a live writer. Never adopt current project settings. Startup defaults to direct start
  (optional stop/resume if explicit legacy `gates` are supplied; `wait` is unsupported). Pre-PR review uses external committed-head collection only,
  without an in-worker pass because nested sandboxes cannot run. Dispatch,
  model_launch.delivery_differences and the ready certificate disclose both facts.
  Never print credentials: native session transcripts retain command output
  outside journal redaction. A refused shell command is retried once as the needed
  command alone, verbatim, with anything appended or chained removed (never an
  exit-code echo); only a second refusal of that command follows report-before-stop
  and names it.
  Review rounds use the plain pack blocking `wait-round` command
  in the foreground under the raised Bash timeout ceiling. The seam proves an
  outstanding Bash call by session, Issue/attempt, current runner PID/procStart
  and call ID. Each runner writes a mono.worker-instance marker before CLI output;
  a resume discards old outstanding calls. A tool result (including background
  handoff), permission denial or turn result closes the wait. A result bound to
  another request never advances the phase.
  Log mtime supplies liveness, including tool_progress appends during a command.
  A turn result without a correlated report is completion without a report,
  never green or parked. Sum result.usage once per completed turn across resumes;
  normalize cache reads/creation into input, and preserve unavailable/incomplete
  coverage when a turn lacks final usage. No monetary accounting.
- `claude-code-desktop`: spawn via task chip with a self-contained dispatch
  prompt (one user click; the platform provides the worktree). Continue or
  steer via session message with user confirmation. Workers stay visible as
  normal sessions the user can open. The owner selects the model manually in
  the interface: record "manually selected, actual model unverified". Model
  and effort launch parameters remain unknown unless actually observed; never
  fill them with policy intent.
- `fallback` (CLI/headless): named long-lived background subagents inside the
  orchestrator session; same contract and reporting. Set the Agent tool
  `model` parameter through the runtime alias for the resolved role; record
  that alias and the assumption about its mapping. Effort is not controllable:
  record runtime default, not the policy effort as applied. If the runtime
  cannot represent that model, report the unavailable route rather than
  silently select another row.

Worktree provisioning: for `codex-cli`, `claude-cli`, `agy-cli` and `fallback` the orchestrator
creates the worker's worktree before spawn
(`git worktree add <repo>/.worktrees/<ISSUE-KEY> -b <branch>`), keeps it
across stages, and removes it only after deploy closeout. An attempt leaves
`workers.json` only through `node '<pack-root>/scripts/orchestrator/retire.mjs'
--root <root> --issue <KEY> --attempt <N> --mode retry|closeout [--closeout
<Linear link>] [--repair <KEY>]`, never by hand. `closeout` after verified deploy
and Linear closeout, with the link of the closeout you confirmed; a rolled-back
outcome needs `--repair` after you confirm in Linear that the original Issue is
closed and linked to that repair. `retry` before a new attempt, only while no
deploy run of the Issue is open or merged. It stops the attempt's worker,
collector, gate, reviewers and host checks, moves its reports to
`consumed/KEY-aN/retired/`, writes `retired.json` and removes the entry last;
attempts.json and logs stay. Exit 2 names what is not done: nothing changed, or
the same command finishes the recorded plan. A blocked or incomplete closeout
does not retire the entry. Deploy merges a managed Issue only with
`workerAttempt` equal to the registered attempt and its confirmed Ship.
`claude-code-desktop` uses platform-provided worktrees.

State the chosen binding in the first status update, and never block on a
transport feature the runtime lacks.

## Pre-application by mandate

For [execution Issues](lifecycle.md#задачи-этапов), `dispatch.mjs --preapply` applies only approved manifest bytes under `.agents/`
before start gates and spawn, on a clean tree. The product config's
`orchestration.preapply.mandate` is the URL of an owner comment covering both
application and the repair procedure; absent/empty means no mandate. Establish
that value in a separate orchestrator action before a live pre-application wave.
Workers never bootstrap or change it.

Issue-only uses `# Предприменение` in the approved Issue. Project-first keeps a
nested `Предприменение:` list item within the covered Tech Spec or package-record
`U` unit; dispatch reads the full approved slot before extraction and materializes
only its wrapper as the Issue section in the snapshot. For each file, use one
list item with a backtick-quoted path, the word `sha256`, a backtick-quoted
64-character lowercase hex hash and nothing else, followed by a `text` fence.
List items allow any nesting indentation; blank lines may occur after the marker,
between items and before fences. Tables are refused. Candidate boundaries are
headings and neighboring items at the marker's column or less, except items
starting with a backtick-quoted path: collect those even when malformed and
validate the entire manifest before application. Opening/closing fences start at
column zero, even inside a nested unit; content has no added nesting indentation.
SHA-256 covers raw UTF-8 lines without trimming/dedenting, joined with `\n` and ending
with `\n`. Fence contents are opaque to the exported U12 block parser.

Reject multiple candidates, indented fences, unmatched path/fence pairs, hashes
that disagree, paths outside `.agents/`, `..`, symbolic links (including parents)
and nonregular targets before application. A section without mandate or without
--preapply refuses before spawn, without registering an attempt.

Hold the per-attempt lock (`<root>/locks/<ISSUE>.lock`) from spawn availability through application, start gates and
attempt registration; refused pre-registration launches restore the owned commit
and ledger entry under that lock. Stage approved ignored targets
explicitly; transformed staged blobs refuse and restore files/index before commit.

If both the pinned launch base and HEAD after the launch merge contain all approved
bytes, reuse the base. Name it in «Предприменённые изменения» with the paths and
hashes, and append `PREAPPLY <KEY> base <base-sha> per mandate <url>` to the UTC
ledger. If only HEAD matches, reuse a verified pre-application commit for this
Issue or refuse. If HEAD differs, write the bytes and commit
`<KEY>: pre-applied .agents changes (orchestrator)` before start gates. The commit
path names its SHA in the task and in `PREAPPLY <KEY> <sha> per mandate <url>`.
Workers compare the named revision's blobs to the dispatch and manifest at start,
then leave these files unchanged.

A review finding on manifest files parks blocked with exact replacement bytes.
Project-first: mono:handoff repairs the Spec under repair-machine classification
by meaning, with every class effect; issue-only: mono:issue renews the Issue
through create-then-approve. Dispatch the approved replacement as a NEW attempt
with --preapply; resume carries text only and never applies files.
