# Project artifact contract

This bounded contract is the normative source for Project artifact behavior.
Lifecycle owners consume it directly: `mono:idea` creates or strengthens an Idea Project (including initiative stage Projects), while `mono:handoff` creates or repairs the Project-first package.
It defines artifact behavior, not lifecycle orchestration. Use the shared [artifact rules](../artifact-rules.md),
[readiness gates](../readiness-gates.md), and [lifecycle](../lifecycle.md) for
cross-artifact policy. Render the body with
[templates/project.md](../../templates/project.md); the template remains the
single source for presentation shape.

## PC-001 — Project routing

Use this contract for Linear Project mutations. Owner intake routes any new
thought — one projectless PR (`skills/idea/references/task.md`), one Project,
or a multi-stage Initiative (`skills/idea/references/initiative.md`) — through
`mono:idea`. Under
one-consent Initiative approval covering the five-part bet with stop date,
stages, and chosen leader, the first stage Project receives its five-section
Idea description (unpacked from the already-shown bet and first stage without
adding unseen meaning) and `mono-idea: approved` record right away without a
second `mono:idea` round (starting under `consent=start` when the orchestrator
leads, or waiting for the owner's word under `consent=defer` when the owner
leads). Remaining stage Projects stay in Idea without starting (each created
with an icon and color per Idea's project-icon rule) and never start all at
once. After a stage Project finishes, pauses, or is canceled, the leader reviews
remaining stages, updates the «Решение: <инициатива>» document, and posts a
short initiative update (`templates/project-update.md`): when the bet holds and
the orchestrator leads, it shapes and starts the next stage in the narrowest
scope (`mono-idea: approved` with `consent=start`, citing the Initiative approval
and prior facts, without technical questions to the owner); when the owner leads
or the bet/goal/boundaries/stop condition shift, the leader asks the owner with
options and updates the Initiative description and `targetDate` on bet change;
when the goal is reached, the leader closes the Initiative with a final update
and cancels or unlinks unused stage stubs. Legacy initiatives, two-consent
records, and «К1, К2…» map Projects remain valid without rewriting;
non-initiative Projects are unchanged.
One owner consent on Idea (`mono-idea: approved ... consent=start`, or a legacy
`mono-idea: approved` record without `consent=start`) authorizes the Project
through Research, Discovery, needed Design and Tech Evaluation, Handoff, Ready,
and work start without separate stage or start consents. Ask the owner again
only on owner-list choices (`references/owner-dialog.md`);
such a question does not stop independent work. An existing Project in Discovery
without a Research document routes to `mono:research`, except a package approved
strictly before `researchGate.since` (config, otherwise
`RESEARCH_GATE_DEFAULT_SINCE` in `scripts/idea-gate.mjs`); without a PRD
record, a Project on the old path (`skills/review/SKILL.md`, mode `discovery`,
Old path) routes to `mono:handoff`, any other to `mono:discovery`. A PRD record
routes by `design=needed|not-needed` and `next=design|tech-evaluation|handoff`,
with the design reason (and Tech Evaluation skip reason when `next=handoff`)
below it. Needed goes to Design; after Design and for `design=not-needed`, Tech
Evaluation is skipped by default (`next=handoff` with a one-line reason) and
routed (`next=tech-evaluation`) only on an open technical choice, irreversible
change, or explicit request (never by PRD size alone). After a PRD edit on the
same route, Design or Tech Evaluation checks whether screens or page lines
change; if unchanged, it writes a fresh record with the same images or page
without a new round, show, or full re-read. A PRD record without `design=` is
the Design old path, not a stop or a date: keep its recorded route until
updated. No `next=` is the Tech Evaluation old path; Handoff consumes any valid
`mono-tech` record. Verify recorded routes by reading them back in Linear
(standalone `idea-gate.mjs` `route`/`design`/`tech` commands are opt-in
diagnostics). Package repairs stay with `mono:handoff`.

## PC-002 — Concise project description

Create or update the Project overview as a concise project description, and write a one-sentence value summary to the Project `description` field on creation and body replacement.

## PC-003 — Linear-facing language

Write the Project body in the project-config language; default to Russian when
the config is absent.

## PC-004 — Overview boundary

Keep the Project at overview level. Never inline the PRD or Tech Spec.

## PC-005 — Body concerns by stage

In Idea, structure the body in five second-level sections: `Что`, `Зачем`,
`Образ результата`, `Что входит`, `Что не входит` in default Russian output
(detailed requirements and acceptance stay in the PRD; Handoff leaves the
approved body unchanged). Agent questions, when present, stay outside the
description and snapshot in the approval comment (`**До начала работы выясню:** …`).
Exception: a deferred stage Project (a future initiative stage or legacy
unstarted map Project К2+) or a named-idea card created for a permanent theme
under `mono:idea` stays in Idea before its own Idea stage with no Brief and a
one-to-two-line body describing its value (and stage order, or legacy initiative
link, item number and «Зависит от» line). Legacy Projects with three sections
(`Что`, `Зачем`, `Образ результата`) and snapshot `Неизвестные` remain valid
without rewriting.

## PC-006 — No workflow dashboard

Do not put active documents, active Issues, status bookkeeping, lifecycle
notes, or workflow mechanics in the Project body.

## PC-007 — Relationship storage

Store document and Issue relationships in Linear metadata, resources,
comments, and the handoff package.

## PC-008 — Active document set

The active Project document types are Brief («Бриф»), PRD, Tech Spec, and
Research («Исследование»). The package record is a Project comment, not a
document: one current version holds input versions, shared decisions, «Решил
сам», the reconciliation result and the execution Issue graph.

## PC-009 — Goal-based Issue plan

Plan one active execution Issue per independent verifiable goal (reason `цель`),
with a target of up to 600 counted lines including tests, occasionally 1000. Additional recorded
reasons remain `shared-base` (a shared base several parts wait for) and `probe` (an
external service needs a live sample first); the Issue count is not capped.
Legacy package records with reasons `одна`, `too-big` and `доводка` remain valid.

## PC-010 — Review-gate record

Record risk, required/advisory/skipped state, verdict, evidence or comment
link, inspected artifacts, finding disposition, owner workflow, and next step
in Linear comments, metadata, or the handoff package rather than the body.

## PC-011 — No premature PR chips

Do not add PR chips before a real PR exists.

## PC-012 — No obsolete PR references

Remove obsolete or closed PR chips, and do not keep raw PR URLs in the durable
Project body.

## PC-013 — Idea state

In Idea, keep the five-section description and `description` summary (PC-002,
PC-005); PRD, Tech Spec, and execution Issues must not exist yet. Create a
Project Brief (`references/brief.md`) only when rich context exists beyond the
five sections, when replacing an existing body (including replacing a deferred
map Project's two-line body), or for a newly created recognized map item;
otherwise a short package or an unreplaced map item without separate shaping
omits the Brief (`skills/orchestrator/references/stages.md`, `references/brief.md`).
A deferred stage Project or permanent-theme card (PC-005) stays without a Brief
until its own Idea stage or body replacement; the first map Project (К1) created
with its approved Idea body under one-consent Initiative approval includes a
Brief when rich context exists.
Before replacing any body, archive the replaced text in the Brief’s «Выбранная
рамка и что отбросили» (legacy Briefs keep «Отброшено» without rewriting; map
lookups check both sections) with source and reason, verbatim except harsh
passages (`references/owner-dialog.md`) paraphrased in brackets; read-back
compares with that copy, and prior archives stay unchanged.
The approval comment keeps the snapshot, a Brief link when a Brief exists, and
`consent=start` (or `consent=defer` when the owner leads). Idea approval stays
with the owner: `consent=start` proceeds to preparation (short package or
Research) without a second start question, `consent=defer` waits on the owner,
and «Старт работ за владельцем.» with `consent=start` postpones only the start.

## PC-014 — Discovery state

`mono:research` moves an approved Idea Project to Discovery directly under Idea
consent after its read-only entry check. In Discovery, PRD is created and
changed only by `mono:discovery`. `mono:handoff` writes neither PRD nor Tech
Spec; it writes the package record. `mono:tech-evaluation` creates the short
Tech Spec when routed between Discovery and Handoff. A legacy Tech Spec remains
a valid input. These coexist before Delivery.

## PC-015 — Handoff readiness state

While the package is assembled, keep the Project in Discovery or an equivalent
configured pre-delivery state. After the package record and execution Issues
are written, Handoff sets Ready and writes the start record directly under Idea
consent (`by=idea`, or `by=owner`/`by=orchestrator` when explicitly given);
pre-write package review and `mono:review handoff` are opt-in diagnostics, and
Ready alone without a start record or verified Idea consent never authorizes
implementation. Record readiness in comments or check output, not in the Project
body.

## PC-016 — Delivery state

Delivery begins after `mono:implementation` verifies the Project (not in `Idea`
or `Canceled`, across all start paths including pre-cutoff), current inputs
(PRD and package record, short-package inputs, or legacy Tech Spec/exception),
execution Issue set, and start authorization bound to that Project and Issue:
- `mono-package: start` with `by=idea idea=<id>` (both full and `mode=short`,
  naming the current Issue in `issues=`, backed by a verified
  `mono-idea: approved` record `<id>` whose start is not deferred/restricted)
  and `approval_status=approved`, or a fresh verified
  `mono-idea: approved ... consent=start` record directly for a short package
  (with `packageIssues` or `mode=short` `issues=` when tasks have `Blocked by`); or
- a legacy or explicit `mono-package: start` with `by=owner` or `by=orchestrator`
  (including existing projects with unrevoked `mono-forward: granted` or legacy
  package approvals), which continue without re-asking the owner.
Idea description freshness is verified once when recording package start (or on
a direct Idea start without a package start record); once a valid package start
exists, later Project description edits do not stop retries or remaining tasks
of that package. The latest explicit owner restriction (`consent=defer`,
`mono-idea: defer`, «Старт работ за владельцем», or `mono-forward: revoked`)
overrides any earlier permission, including a start referencing pre-pause
consent (even `by=owner`), until a new explicit owner decision after the pause.
Research `outcome=hold` (not-build/defer whole project or insufficient facts)
requires a new explicit owner decision after Research; deferring part of scope
stays `outcome=ready` with that part left out of the package.

## PC-017 — Ship state ownership

`mono:ship` synchronizes Issue and PR state. Project Updates are not the ship
state mechanism.

## PC-018 — Transition check

`mono:review <mode>` is an opt-in diagnostic for checking transition readiness;
it does not mutate artifacts and is not required before finishing a Project mutation.

## PC-019 — Owner consent and delegation

The owner always approves Idea in words on the shown version; do not add `by`
to the strict `mono-idea` record. Initiative autopilot exceptions (PC-001,
`skills/idea/references/initiative.md`, `templates/project-update.md`): (1) for
the first stage (or legacy К1) under Initiative approval covering the bet,
stages, and leader, the owner approved the shown bet and stages together and the
five sections of the first stage are unpacked from that shown meaning without
adding unseen scope; (2) for a subsequent stage under an orchestrator-led Initiative whose bet still
holds (for a legacy «К1, К2…» map: when its approval recorded transition
conditions satisfied by prior stage facts; without recorded conditions, the next
stage starts with the owner's word), the orchestrator writes the narrowest
five-section description from the stage line and prior stage facts and records
`mono-idea: approved` citing the Initiative approval link and confirming facts
without attributing unstated words or decisions to the owner. Through an
orchestrator, the exact Idea description is shown verbatim as its final message,
and the shown text, question and verbatim owner reply are relayed to the stage. A
`stale` or `legacy-migrate` Idea record stops autonomous start until the owner
approves the current version.

Once Idea is approved (`mono-idea: approved ... consent=start`, or a legacy
`mono-idea: approved` record without a start restriction), the Project proceeds
through preparation to work start (`by=idea idea=<id>` or delegated
`by=orchestrator` with a reason outside fences) without separate stage or start
consents. With `consent=defer` (or a later `mono-idea: defer`) the owner leads:
each stage and the start wait for the owner. With «Старт работ за владельцем»
preparation proceeds and only the start waits. The owner list
in `references/owner-dialog.md` has two parts: money, legal, data deletion,
production writes, Research `outcome=hold`, `AGENTS.md` hard lines and configured
merge/release policy always need the owner's word; product and business choices
uninferable from the idea, first-product exemplars and taste rules go to the owner
while reachable, otherwise the leading orchestrator picks the most reversible
option, records «Решил сам: …» with a reason and shows it at first contact. Neither
blocks unrelated tasks. The latest
explicit restriction, revocation (`mono-forward: revoked`), deferral, or
«Старт работ за владельцем» overrides any earlier permission, including a start
referencing pre-pause consent, until a new explicit owner decision after it. Legacy «Ведёт оркестратор:» comments
remain readable without requiring re-approval.
