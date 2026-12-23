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
like other Idea Projects; Initiative approval does not start them or delegate
them to the orchestrator. An Idea Project with a verified approval record routes
to `mono:research` when the owner starts Research in words in reply to an explicit start question or by an explicit start request,
or the orchestrator starts it for a delegated Project defined in PC-019. An existing Project in Discovery without a Research document routes
to `mono:research`, except a package approved strictly before `researchGate.since` (config, otherwise `RESEARCH_GATE_DEFAULT_SINCE` in
`scripts/idea-gate.mjs`); without an approved PRD, a Project on the old path
(`skills/review/SKILL.md`, mode `discovery`, Old path) routes to `mono:handoff` unless
the owner explicitly requests Discovery, any other to `mono:discovery`. An approved PRD routes by one approval containing `design=needed|not-needed`
and `next=design|tech-evaluation|handoff`, with the design reason below it.
Needed always goes to Design; its approval then routes by PRD size: ordinary
and large Projects to Tech Evaluation, tiny work to Handoff. Not-needed routes
directly by size. At every reapproval Discovery decides design first, then size;
changed routes invalidate downstream approvals. Not-needed preserves absence
of `next=` only when the preceding PRD approval lacked it; a first record must
have `next=`. A PRD approval without `design=` is the Design old path, not a
stop or a date: keep its recorded Tech Evaluation route until reapproval.
No `next=` is the Tech Evaluation old path; the router remains unchanged. Handoff
first verifies any effective `mono-tech` for the current PRD and consumes a valid
record without another offer. Only without a valid tech record does ordinary or
large size require a contextual text question about starting Tech Evaluation. Consent from the owner
(or delegated orchestrator) is the request
that opens Tech Evaluation on the old path. Without consent, Handoff stops before
writing a package; discussion cannot bypass Tech Evaluation. Tiny work may skip it.
Handoff still consumes existing `mono-tech` on that old path.
Verify the recorded PRD route and any required Design or Tech approval by reading
them back in Linear (running standalone `idea-gate.mjs` `route`/`design`/`tech`
commands is an opt-in diagnostic). Package repairs stay with `mono:handoff`.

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
with a ceiling of about 1000 counted lines including tests. Additional recorded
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
The approval comment retains the approved snapshot and a Brief link instead of notes. The approved
Project stays in Idea until the owner starts Research, or the orchestrator starts
it for a delegated Project (PC-019); Idea approval always remains with the owner.

## PC-014 — Discovery state

`mono:research` moves an approved Idea Project to Discovery after its read-only
entry check, once the owner or delegated orchestrator starts it (PC-019). In Discovery, PRD is created and changed only
by `mono:discovery`. `mono:handoff` writes neither PRD nor Tech Spec; it writes the
package record. `mono:tech-evaluation` creates the short Tech Spec after page
approval, between Discovery and Handoff; tiny work and the Tech Evaluation old
path skip it. A legacy Tech Spec remains a valid input. These coexist before Delivery.

## PC-015 — Handoff readiness state

While the package is assembled, keep the Project in Discovery or an equivalent
configured pre-delivery state. After the package record and execution Issues
are written, Handoff sets Ready before the owner's start; pre-write package
review and `mono:review handoff` are opt-in diagnostics, and Ready never
authorizes implementation. Record readiness in comments or check output, not
in the Project body.

## PC-016 — Delivery state

Delivery begins only after `mono:implementation` verifies the Project, current PRD,
the current package record (a legacy package: Tech Spec or explicit no-spec
exception), execution Issue set, the start record bound to that Issue set and,
by one of two paths, to the owner (a legacy package: its approval), and readiness
to start from those Issues. Path one: the start answers the shown summary. Path two:
the start names outside fences («Согласие наперёд:») the owner's forward consent
`mono-forward: granted scope=start` of this Project, and a Linear read finds no
`mono-forward: revoked` for it before the start, its PRD version equal to the
latest `mono-prd: approved` before the start and to the PRD in `mono-tech: approved`
if any, its Design equal to the latest `mono-design: approved` before the start
(`none` without Design), and the start's owner line bound to the consent: a consent
with «Решение владельца: …» is repeated byte for byte next to the reference; under an
older consent quoting the words, the start repeats that quote or carries its own
decision line. A start on neither path fails. Both paths keep the
same machine record. Ordinary Projects require `by=owner`; only Projects delegated
with work start (PC-019, not the narrow mode) accept `by=orchestrator` with a reason
outside fences (plus the countercheck verdict when an optional countercheck was run).

## PC-017 — Ship state ownership

`mono:ship` synchronizes Issue and PR state. Project Updates are not the ship
state mechanism.

## PC-018 — Transition check

`mono:review <mode>` is an opt-in diagnostic for checking transition readiness;
it does not mutate artifacts and is not required before finishing a Project mutation.

## PC-019 — Delegated Project

Only the latest Idea approval comment's outside-fence line
«Ведёт оркестратор: владелец принёс идею оркестратору <дата>.» delegates a Project;
repeat it on Idea reapproval. A Project comment recording the owner's explicit
handover of the Project to the orchestrator also delegates it, from that comment on:
an outside-fence «Решение владельца: …» naming the scope (older comments quote the words).
Without either, the owner leads.
Do not add `by` to the strict `mono-idea` record. The owner always approves Idea
in words on the shown version. Through an orchestrator, the exact stage description
is shown verbatim as its final message; the shown text, actual question and verbatim
owner reply are relayed to the stage. Without those words Idea is not approved. A `stale` or `legacy-migrate` Idea record stops
autonomous Research and work starts: the orchestrator carries it to the owner,
waits for their new approval in words, confirmed record and fresh check. Its own
start cannot reapprove an Idea snapshot. After that the delegated orchestrator
may start Research and work, answer stages
and approve their shown versions with reasons, including irreversible decisions
and changes to earlier owner decisions. Every `by=orchestrator` approval requires
a reason outside fences in the same comment; an independent read-only countercheck
is opt-in (when run, record its model/version verdict outside fences, using at most
two countercheck rounds where round two only checks the first round's objections,
moving new topics to open questions or a follow-up, and the orchestrator decides
remaining disagreements and records the reason and the reviewer's disagreement in
the approval). Taste-memory consent and first-product exemplars stay with
the owner; their later words reopen approvals. Merge/release policy stays configured.

Narrow mode «веди до Handoff»: a Project comment with the owner's decision line
naming the handover up to Handoff (older comments quote the words) and the outside-fence line «Ведёт оркестратор до Handoff: <дата>. Старт работ за владельцем.»
delegates everything above except work start. The orchestrator may start Research,
answer stages and approve their shown versions with reasons (and optional
counterchecks when run) up to Handoff; Handoff stops at Ready with the start
question to the owner, and the start record stays `by=owner`. This mark never authorizes `by=orchestrator` work start.
The owner's correction in words reopens that stage; an orchestrator approval of the
earlier version no longer counts. The latest owner handover comment decides between
the two modes.
