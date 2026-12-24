# Project artifact contract

This bounded contract is the normative source for Project artifact behavior.
Lifecycle owners consume it directly: `mono:initiative` creates map Projects,
`mono:idea` creates or strengthens an Idea Project, while `mono:handoff` creates or repairs the Project-first package.
It defines artifact behavior, not lifecycle orchestration. Use the shared [artifact rules](../artifact-rules.md),
[readiness gates](../readiness-gates.md), and [lifecycle](../lifecycle.md) for
cross-artifact policy. Render the body with
[templates/project.md](../../templates/project.md); the template remains the
single source for presentation shape.

## PC-001 — Project routing

Use this contract for Linear Project mutations. Owner intake routes one
projectless PR to `mono:issue`, an idea for one Project to `mono:idea`, and an idea
for several Projects to `mono:initiative`. Map Projects in Idea enter `mono:idea`
like other Idea Projects; Initiative approval does not start them.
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

Create or update the Project overview as a concise project description.

## PC-003 — Linear-facing language

Write the Project body in the project-config language; default to Russian when
the config is absent.

## PC-004 — Overview boundary

Keep the Project at overview level. Never inline the PRD or Tech Spec.

## PC-005 — Body concerns by stage

In Idea, limit the body to what, why, and target outcome, with second-level
headings: `Что`, `Зачем`, `Образ результата` in default Russian output. Unknowns
live in the approval comment snapshot. Scope boundaries live in the PRD; Handoff
leaves the approved body unchanged. Exception: a map Project created by
`mono:initiative` stays in Idea before its own Idea stage with no Brief and a
body consisting of its initiative link, item number and value, plus a
«Зависит от» line when dependencies exist. Legacy packages may keep the in scope
and out of scope sections (`Что входит`, `Что не входит`) they already added.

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
reasons remain `shared-base` (a shared base several parts wait for), `probe` (an
external service needs a live sample first), and `доводка` (one final polish
Issue for a mockup package on the polish rules); the Issue count is not capped.
Legacy package records with reasons `одна` and `too-big` remain valid.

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

In Idea, keep the three-section concise description defined in PC-005 and a
Project Brief document following `references/brief.md`; PRD, Tech Spec, and
execution Issues must not exist yet. The PC-005 map Project exception applies
until its own Idea stage: an item line and optional «Зависит от» line, no Brief.
Idea then handles it as a Project without the three sections: preserve the
whole replaced body in the Brief’s «Отброшено», then write the three sections
and Brief under the ordinary approval rules. Before replacing the body, preserve the
whole replaced text in the Brief’s «Отброшено», with its source and reason: verbatim
except harsh passages (`references/owner-dialog.md`), each replaced by a bracketed
paraphrase with the same meaning. Idea's read-back compares the archive with that
copy, not with the original body; archive entries already written stay unchanged.
The approval comment retains the approved snapshot, a Brief link, and `consent=start`
(or `consent=defer` when the owner leads the Project).
Idea approval always remains with the owner; with `consent=start` the Project moves
directly to Research without a second start question, while with `consent=defer`
each stage and the start wait for the owner. An owner who only postpones the start
keeps `consent=start` plus the visible line «Старт работ за владельцем.».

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
to the strict `mono-idea` record. Through an orchestrator, the exact Idea
description is shown verbatim as its final message, and the shown text, question
and verbatim owner reply are relayed to the stage. A `stale` or `legacy-migrate`
Idea record stops autonomous start until the owner approves the current version.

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
