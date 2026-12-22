# Delivery Worker Contract

[Landing](landing.md).

## AFK Contract

Dispatch Issue/branch/worktree only; no branch changes/sub-workers/session
management/other-Issue edits/orchestrator state (workers.json/ledger.md/
control.json/dispatch/consumed/logs/other reports). Read-only: own
consumed/<KEY>-gate-ack-a<N>.json, pinned own snapshot/design.json,
snapshot/design/*.{png,json}. No secrets/.orchestrator commits/questions: mailbox recommendation, stop.
Other registry/dispatch reads: gates only. Report before stops except passed pause
ack. Sequenced stops park; standalone keeps statuses/certificates.

## Orchestration Mode Precedence

Snapshot replaces Linear reads/resolver; skill rules/dispatch facts. Writes:
Linear Writes. No unapplied/inferred/skipped proof. Missing inputs block. Standalone needs-decision; interactive
keeps access/approval/handshake.

## Pack identity gate invocation

Before work/resume: all dispatch identity pins; exit 0 + pack-state: identity verified,
else block. [Compatibility](install.md#compatibility). Dispatched pack, never checkout;
single-quoted paths/pins; `--source-commit` if supplied.

```bash
node '<pack-root>/scripts/verify-pack-state.mjs' identity \
  --pack-root '<pack-root>' --pack-version '<dispatch packVersion>' \
  --surface-revision '<dispatch surfaceRevision>'
```

## Pre-applied files

At start match `git show <sha>` blobs from the named launch base or pre-application
commit to the dispatch paths and hashes and the Issue manifest. Leave the files
as dispatched. Findings: `blocked`, exact replacement bytes; artifact owner
(handoff: Spec/record; mono:issue renews issue-only) repairs, then NEW dispatch;
never a repaired manifest via resume.

## Two-Phase Dispatch Handshake

Initial moves only (also Issue activation in Delivery Project); pre-move snapshot valid.
Before ack: implement entry/approval/seam/lane pre-start delivery check.
Gate completion/blocker/stop: reports/<ISSUE-KEY>-gate-ack-a<N>.json;
denied: <worktree>/.orchestrator, same name, never both.

```json
{"issue":"<ISSUE-KEY>","phase":"gate","status":"gates-passed | blocked",
 "gates":[{"gate":"<gate name>","status":"pass | blocked","evidence":"<one line>"}]}
```

Unique/nonempty gate names. gates-passed: exact set/all pass; blocked: nonempty
subset/one blocked. Blocked ack precedes report (missing blocked; adverse needs-human),
no move. Passed: no code/move/write/report. Codex wait-ack warns after ackWaitSec and waits for consumption read-back. Applied read-backs update state; delivery check,
no identity rerun. Resume: Codex exits; desktop/fallback retains session; all move
read-backs and identity/check rerun. Never repeat moves. No-move retry: current
snapshot, no ack/update. Consumption is not approval.

## Sandbox ladder

Network on; writable worktree, derived/common Git dirs, <root>/reports, copied as
absolute paths to capsule.writable_roots. Orchestrator root/registry/control/consumed/logs: read-only.
No PR/push/unrelated network before preflight prepares the first round request;
it opens the draft, then pushes via scripts/ship-pr.mjs open|push (secrets first).
Standalone implement network by exception; preflight/ship network/.git; exact hidden grants.
Denied mailbox: same uncommitted JSON fallback.

## Claude PR probe

Claude Code 2.1.316/pack 0.42.0, `scripts/fixtures/claude-pr-replies/`.
Denied Bash: retry just the needed command verbatim; again: stop, named.
PR write: bare `gh api`; denied again: stop «нет права публиковать ответы»; no green.

## Context seam

Before lifecycle/scope gates snapshot Issue/marker/config/verified label/
authenticated approval/emitted fingerprint; no inferred oracle/lane. Project-first: approved
Project/PRD/Spec-record-or-exception/Issue; candidate is not proof.
Apply `references/issue-only-lane.md` (fingerprint, provenance, fallback, freeze,
exit): `approval_status=approved-fresh`, matching fingerprints/owner, eligible
risk, oracle; no Project docs. Phase outcomes: start.md, preflight step 1, ship step 1.

Project start: by=owner, also via «Согласие наперёд:» (checked pre-dispatch; snapshot
gaps not BLOCKED); PC-019 allows by=orchestrator with reason/countercheck (model/version
outside fence, same comment) only by «Ведёт оркестратор:» outside the last Idea
approval fence or an owner «веди сам» comment, never «до Handoff». Delegated
stale/legacy-migrate Idea needs new owner words, record, fresh check. Legacy
package/start or bundled approval can authorize code; «запускай реализацию»
permits Delivery/branch/code; documents alone do not.
[PC-016/PC-019](contracts/project.md).

## Delivery and pre-ship gates

Readiness-only: no findings/writes/repair/install; PASS/FAIL/BLOCKED per
human-friendly-output. Return mode/meaning/boundary/unblock;
failure: FAIL - Linear <mode> not ready.
Delivery: Delivery Project/current PRD/Spec-record-or-exception/approved Issues/start/
coherent risk-review; docs alone fail. Issue-only pre-activation: oracle/marker/
label/fresh authenticated approval/review; started/terminal fails. Retry/read-back:
configured started/nonterminal, no Project for issue-only.
Pre-ship: diff/Issue match, recoverable current preflight/review/artifacts, synced
drift, no stale PR chips/raw URLs; lane oracle/fingerprint replaces docs. Reject
wrong roles, mechanics, premature code/Delivery, missing review; no fail-closed package creation.

## Review contract

Read-only package/config/branch/PR; verdicts per readiness-gates Gate Outcomes,
findings per artifact-quality Review Findings, repair per Ownership. Check quality,
coherence/feasibility/one PR/durable AFK-HITL, applicable UI/security/data/ship/
deep-risky architecture. Missing disposition blocks; findings name the artifact.
Return verdict/meaning/mode/risk/gate-reason/inspected/boundary/next.

## Execution and artifact handling

Apply `references/execution-quality.md`/`references/artifact-quality.md`.
Intake: paths→snapshot/reviews→decisions→configured roots→gstack; no broad
scans; absent roots unavailable. Approved Linear > scratch; compatible stale
choices only. Missing/conflicting scope/proof/risk/slicing stops writes;
no stale certificates/local bodies. Translate roles. Nonempty notes:
read/unavailable/stale_or_ignored/conflicts/decisions_carried_forward/confidence_boundary:
one Russian sentence.

## Certificate recovery

Markers: latest marker-bearing Linear comment/resource only.
Apply `references/human-friendly-output.md` Machine Blocks In Linear Comments;
report/chat omit human lead.

## Linear Writes

Worker is sole writer of its Issue reports/comments/statuses via Linear MCP (`save_comment`/`save_issue`
or `PostComment`/`EditComment`/`UpdateIssue`; codex-cli: MCP/app; claude-cli: user server/connector). Orchestrator writes handshake
start moves, «Изменение задачи» (incl. screen-check mismatches; no comment for `passed`),
«Живой прогон: …», and tester report/certificate/main recording while it owns that publication.

First after handshake: one
Linear MCP read; failure/denial parks blocked before code. Before a write find the
existing comment/status, write only missing; after, read back (`list_comments`/`get_issue`
or `RetrieveEntities` with `selectByType.Issue.{identifier,url,status,comments}`), advance only on match. Code exit comment: `delivery-state.mjs comment
--report <published code report>` verbatim; revision names the stale comment. Park
comment before stop. No other Linear tools/Issues; no write queue.

## Delivery Reports and Capsule

Dispatch: green/parked terminal; ready/implemented-needs-preflight interim.
reports/<ISSUE-KEY>-phase-<code|preflight|ship>.json or denied-write .orchestrator,
never both. Final fields + phase/increasing positive sequence/kind:phase/head/
phase_result; capsule phase/head match; reports never wait. Publish: delivery-state.mjs.
Resume dispatch/capsule/branch; keep done/foreign changes; no reset/repeat moves/writes;
task change links «Изменение задачи»: follow, then request round.
Green needs all obligations: drift before ready, ready before review, In Review after ready.

Pin product/evidenceRoot/packRoot/skillsRoot/risk/critical/verification/grants.
Evidence root ~/.mono-agent-workflow/evidence/<product>/ outside all grants;
orchestrator runs collect:true, worker collect:false.

Commit; collect:false exit 2=pending. Write {issue,attempt,request:<publishRequest>}
to reports/<ISSUE-KEY>-round-a<N>.json, collectionId=preflight-collect:<head>:<n>;
run one plain foreground `delivery-state.mjs wait-round --request <file>` (same single-call
rule for `ship-pr.mjs ready`): no wrappers/chains/status polling (Codex: empty stdin, 30m
window; Claude: exact foreground Bash; agy: wait notification). Fails if collector dies
>60s past heartbeat or `evidenceLimitSec+waitSec` expires (refused/failed: new n).
Verify collect:false. Collection = review round; verify yourself unless hostVerification
or ciVerification (ciVerification alone: workerVerification only on fallback refusal, new
request). Gate line per review-admission; same head increments n/sequence.
Ship: preflight={full collect:false request}; judgment={head,preShipReview,
readinessCheck,documentation,documentationReason,closures,botRemarks}. Verify sealed
head/merge-base receipt before judgment; no string substitutes.

## Implementation exit evidence

Code exits (blocked/needs-human too): criteria, summary (2–3 product lines, prose-check first),
not_built/not_verified arrays (even empty), phase_result string.
After admission capture-criteria freezes «Готово, когда:» (snapshot/start-read) into
<root>/reports/<KEY>-criteria-a<N>.json (standalone: uncommitted .orchestrator), never report
fields. Immutable: compare before writes; no omit/add/reword/reorder (whitespace norm only).
criteria: criterion, done:boolean, outcome:confirmed|unverified|broken,
proof (before edits), result (observed), head (40 hex), worktree_fingerprint (64 hex):
`node <pack-root>/scripts/worktree-fingerprint.mjs --worktree <worktree> --delivery-root <delivery-root>`,
dirty tree too; unreadable: nonzero refusal, path/reason; reports/logs in delivery-root.
confirmed: done:true plus the execution-quality confirm rule.
not_built:[{what,reason}]; not_verified:[{what,why,risk}], one per unverified
criterion, what=criterion. unverified/done:true built/untested; done:false unfinished;
broken never becomes unverified. Screen without browser: summary «экран в браузере
не проверен»; pinned `screenCheck`: why «сверка экранов на хосте», confirmed only by a
host report on the same head. Tiny text-only: exactly 3 summary lines (result /
verbatim «поведение не меняется» with reason and check boundary / Preflight
handoff), evidence excluded.
Optional `environment_problems` items: nonempty single-line `what`/`impact`/`workaround`,
shown as «Среда: что случилось; чем мешало; как обошли»; invalid entries warn, omit from
comment, keep original verdict.
Issue comment: summary → optional environment lines → «Не проверено» → «Найдена поломка» → evidence
(criteria, significant-state table before edits, exclusions, decisions).
implemented-needs-preflight: all done:true/no broken; otherwise or on no progress:
blocked, save state.

Empty criteria only on pre-capture refusal: capture-refused (missing/ambiguous/unsupported
section)→blocked; start-refused→blocked|needs-human. pre_capture_stop: kind, command/exit/reason
(+absolute issue_file for capture; verdict for start). Exit 0/pass≠refusal. Comment: reason,
expected «# Критерии приемки»/«Готово, когда:», absent labels only. Never invent criteria; other
reports need capture+full ordered check.

## Worker Report

Path: ~/.mono-agent-workflow/orchestrator/<product>/reports/<ISSUE-KEY>-mono-deliver.json;
denied: <worktree>/.orchestrator/<ISSUE-KEY>-mono-deliver.json. English JSON.

```json
{
  "issue":"<ISSUE-KEY>","stage":"mono-deliver","attempt":1,
  "status":"<green | parked>","reason":"<parked reason|null if green>",
  "text":"<result/proof/next/owner>","packVersion":"<pin>",
  "sourceCommit":"<pin, omit if absent>","surfaceRevision":<repeat the dispatch pin, integer>,
  "branch":"<branch>",
  "head":"<sha>",
  "phase_result":"<result>",
  "summary":"<lines>",
  "criteria":[{"criterion":"<text>","done":true,"outcome":"confirmed","proof":"<proof>","result":"<result>","head":"<sha>","worktree_fingerprint":"<sha256>"}],
  "not_built":[],"not_verified":[],"changed_files":[],
  "environment_problems":[{"what":"<event>","impact":"<effect>","workaround":"<workaround>"}],
  "tests":{"run":"<cmd>","result":"<result>"},
  "verification_items":[{"item":"<item>","status":"pass | deferred | not-run","evidence":"<reason/owner>"}],
  "question":"<str|null>","recommendation":"<str|null>","linear_mutations_pending":[],
  "capsule":{"phase":"<code | preflight | ship>","head":"<sha>","open_queue":[],"decisions":[],"writable_roots":["<grant>"]},
  "certificate":"<str|null>","notes":"<str|null>","next":"<mono:deploy|owner>"
}
```

Parked reasons: blocked, needs-decision, needs-human, drift-candidate, timed-out,
scope-drift-needs-handoff, write-unconfirmed, evidence-limit (предел доказательств).
Decisions: exact question/recommendation. Orchestrator writes parks only for dead workers.

Issue «Как проверить»: verbatim/in order in verification_items;
pass | deferred | not-run, no unrun pass; deferred owner and judgment/state. Repeat pins; standalone dispatched status, sequenced intermediate.
