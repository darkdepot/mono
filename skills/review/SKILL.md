---
name: review
description: Use when reviewing Linear Project, PRD, Tech Spec, Issue, a proposed artifact repair classification, or pre-ship readiness quality without mutating Linear artifacts.
---

# Mono Review

Find shared files here or at the pack root.

Use this skill to review the quality of Mono workflow artifacts before handoff, delivery, issue creation, or ship.

`mono:review` is report-only. It finds drift, gaps, and decisions. It must not create, update, delete, or silently repair Project, PRD, Tech Spec, Issue, or PR state.

Read first:

Read now — every run of this stage loads all of these:

1. `AGENTS.md`
2. `references/review-rubric.md`
3. `references/artifact-quality.md`
4. `references/readiness-gates.md`
5. `templates/review-output.md`

Read when — load the file only when its condition is true for this run:

- `references/artifact-rules.md` — when the reviewed subject includes a Linear artifact body or a Linear-facing comment.
- `references/execution-quality.md` — when the reviewed subject includes a diff, implementation, or verification evidence.
- `references/human-friendly-output.md` — when the review outcome is rendered for a human or queued as Linear-facing text.
- `references/repair-machine.md` — when the review classifies or feeds an artifact repair transaction.

Every "Read when" entry is a real requirement once its condition holds: the tier exists to defer a read, never to make it optional.

Modes:

- `handoff`
- `delivery`
- `issue`
- `issue-only`
- `pre-ship`
- `artifact`

Workflow:

1. Fetch fresh Linear Project, PRD, Tech Spec, and Issue state relevant to the mode. In pre-write `handoff` mode the draft package supplied by `mono:handoff` is that state: review the draft bodies handed to you and read Linear only for the surrounding Project context.
2. Fetch PR, branch, review, and merge state only when running `pre-ship`.
3. Read project config for Linear-facing language and configured ship, documentation, review feedback, and deploy targets.
4. Classify risk using `references/readiness-gates.md`.
5. Decide whether the review gate is `required` or `advisory`.
6. Apply the rubric in `references/review-rubric.md`.
7. Return the report in `templates/review-output.md`.
8. Recommend the next owner workflow.

In `artifact` mode, inspect the proposed repair class against the exact
stable-ID diff and evidence in `references/repair-machine.md`. Confirm the
class 1/2 guard set is unchanged, fail closed to class 3 on ambiguity or risk
growth, and report every required class effect. This remains report-only:
`mono:review` neither applies the repair nor mutates approvals, snapshots,
certificates, workers, Issues, or Project lifecycle.

Rules:

- Package Issue membership and slicing mean execution Issues: Issues labelled `Этап` (stage tasks) never count.
- In `issue` mode apply the one-PR contract rubric to execution Issues.

- Do not use `PASS`, `FAIL`, or `BLOCKED` as the main review status. Those belong to `mono:check`.
- Translate the review verdict into a short human meaning before recommending the next workflow.
- Do not mutate Linear artifacts.
- Do not record Linear comments.
- Do not create Issues or PRs.
- Do not replace `mono:check`; run or recommend `mono:check` for readiness status after accepted fixes land.
- Keep Linear-facing report content in the project config language; use Russian when no project config is present.
- Keep repo skill instructions and docs in English.
- Treat Project, PRD, Tech Spec, and Issue as source of truth.
- Treat GitHub as PR, review, CI, deploy, and merge history only.
- Include a compact "checked / not checked" boundary. For `pre-ship`, distinguish inspected PR/review/CI state from manual QA, browser QA, deployment verification, or production smoke that did not run.
- For PRD review, check actor -> capability -> benefit coverage and behavior-validation intent.
- For Issue review, check two axes: whether a zero-context agent can execute it, and whether the Issue is durable rather than procedural or stale-prone.
- `handoff` has a pre-write mode, entered when `mono:handoff` submits its drafted package — the draft package record (input versions, reconciliation, shared `U` decisions, «Решил сам», task graph) and draft execution Issues bodies, with the approved PRD, Research and any Tech Spec read-only — as the review input before the drafted content is written to Linear; the approved PRD already exists. Authorization comes from that invoking `mono:handoff` run, the same way intake authorizes the issue-only draft review below; the reviewer never needs the artifacts to exist in Linear first. In this mode an absent package record or Issue in Linear (and no Tech Spec at all) is the expected state, never a missing artifact and never grounds for `blocked`: judge the supplied draft bodies exactly as if they were the written artifacts. One execution Issue requires both reviewers in one round at every risk, including tiny (never advisory); multiple Issues keep up to two rounds (counted by `scripts/orchestrator/rounds.mjs next`; a new text version does not reset the count; after round 2 the stage lead decides and records the reason and disagreement, escalating owner-list disputes to the owner) and tiny advisory with reason. The finder labels each finding «по сути» or «по формулировке»; absent label means substance. Wording fixes need no round. P0/P1 substance fixes get only a targeted recheck by their finder; rejection requires source refutation, never “it was so before”. Verify every needed Spec decision is in a record U and a single Issue references U numbers without retelling. Risk classification and verdict set stay unchanged. This mode is also report-only: findings go back to `mono:handoff`, which fixes its draft. An approved PRD is read-only, never a draft: findings needing a PRD change return through `mono:handoff` to the owner's answer and `mono:discovery`, with renewed approval in the same touch. Check slicing too: goal-based slicing by independent verifiable goal (never by layer, no Issue count cap), recorded reason `цель`, `shared-base`, `probe`, or the last `доводка` Issue of a mockup package on the polish rules (legacy records with `одна`/`too-big` and without size fields stay valid); ceiling about 1000 counted lines including tests; flag any Issue without its own verifiable goal or sliced by layer, and check that `L`/`XL` Issues were checked for a second goal; verify `размер:` (and `неделимая:` when > 1000) in the record after `зависит от:` and `Размер:` in each Issue except `доводка` (which stays without size at package creation); same surfaces chained; each Issue with PRD IDs and «Готово, когда».
- For issue-only work, the self-contained Issue is the sole artifact and source of truth: review it against the issue-only contract — objective/scope/desired behavior, acceptance criteria with stable IDs, verification, non-goals, the recorded risk class, and a non-vacuous behavioral oracle — and do not require or expect a Project, PRD, or Tech Spec. This mode is entered in two situations. (a) Intake-authorized draft: `mono:issue` invokes it to run the mandatory pre-approval review on the drafted, non-startable Issue before the marker, `issue-only` label, and approval exist — the resolver still returns project-first at that point, so authorization comes from intake, not from the resolver, and the intentionally absent Project/PRD/Tech Spec is never treated as a missing artifact. (b) Resolved: the resolver already returns `package_kind=issue-only` for an activated package. In both situations, standard issue-only still needs a `ready` verdict; tiny stays advisory.
- For bug and performance work, check that the Issue or PR carries a reproduction or feedback-loop contract and that pre-ship status reports fix proof.
- For `delivery` and `pre-ship`, check live proof of the main scenario of a behavior change, including changes to skills and delivery. The code report carries proof before the first round, and the orchestrator runs pack skills and stages in the test Linear workspace. For an orchestrator run with pin `liveRun`, leave its result to Ship on the same head. Report missing proof for the runs due before review.
- For deep or risky work, apply the architecture lens from `references/execution-quality.md`: interface as test surface, deletion test, and no shallow pass-through modules.

Verdicts:

- `ready`: required review ran and no blocking findings remain.
- `advisory-ready`: review was advisory and no blocking risk was found; single-Issue handoff cannot be advisory.
- `needs-fixes`: blocking findings, proposed fixes, or decisions should be handled before moving forward.
- `blocked`: required artifacts, permissions, or context are unavailable.

Owner workflows:

- `mono:handoff`: applies accepted Project-first package fixes and executes the
  reviewed repair transaction before creating or resuming execution Issues.
- `mono:implement`: owns Delivery Start and implementation-start approval, then executes from approved Issue(s).
- `mono:preflight`: owns local branch readiness, targeted verification, the mandatory review round, commit state, and preflight certificate.
- `mono:discovery`: PRD fixes; `mono:handoff`: package record, legacy Tech Spec and Issue fixes; accepted pre-ship drift stays with `mono:ship`.
- `mono:issue`: applies accepted Issue-only fixes when explicitly invoked.
- `mono:ship`: handles formal pre-ship review/check, accepted pre-ship drift sync, PR/review state, documentation-before-green, and green certificate.
- `mono:deploy`: handles guarded merge, version proof, production checks, rollback/return, outcome and Linear closeout.
- Human decision: handles product, UX, business, or scope questions.

Hard boundaries:

- If the only issue is project config or legacy vendored workflow drift, recommend `mono:check project-config`; use `node scripts/project-config.mjs --repo <project> --check` from upstream when available.
- If the package is missing a required artifact, report `blocked` or `needs-fixes`; do not create it. In the issue-only lane the sole required artifact is the self-contained Issue — an absent Project, PRD, or Tech Spec is expected there, not a missing artifact. In pre-write `handoff` mode the required artifacts are the draft bodies supplied as input; their absence from Linear is expected, not a missing artifact, and never `blocked`.
- If a review is advisory because the work is tiny, say why it is advisory and what would make it required.
- If scope is standard, deep, or risky, missing `mono:review` should be treated by `mono:check` as a readiness problem until review runs or an explicit exception is recorded. The pre-write handoff gate admits no such exception: at standard, deep, or risky no recorded exception substitutes for it, because the package must not be written before it runs. Only multi-Issue `tiny` packages may skip it there, with the advisory reason recorded. Single-Issue handoff is always required, including tiny.

Final response must include:

- Review verdict.
- Human meaning of the verdict.
- Mode.
- Risk classification.
- Whether the gate is required or advisory.
- Inspected artifacts.
- What was checked and what was not checked.
- Findings grouped as blocking findings, proposed fixes, decisions, and FYI.
- Recommended next workflow.
