# Issue artifact contract

This bounded contract is the normative source for the Issue lifecycle writers:
Project-first package creation and repair owned by `mono:handoff`, projectless
one-PR task intake owned by `mono:idea` (`skills/idea/references/task.md`), and accepted pre-ship drift
owned by `mono:ship`. Use the shared
[artifact rules](../artifact-rules.md), [artifact quality](../artifact-quality.md),
[readiness gates](../readiness-gates.md), and
[execution quality](../execution-quality.md) for cross-artifact policy. Render
the description with [templates/issue.md](../../templates/issue.md); do not
duplicate the template here.

## IS-001 — Issue routing

Use this contract to create or update a one-PR Linear Issue. `mono:handoff`
owns the Project-first branch from Project, Research, approved PRD, and package
record context (a legacy package: its approved set, IS-008);
`mono:idea` (`skills/idea/references/task.md`) owns projectless one-PR tasks and agent findings;
`mono:ship` owns accepted pre-ship drift sync.

## IS-002 — Execution contract

The Issue is the one-PR execution contract.

## IS-003 — Internal helper boundary

Issue writing stays behind its lifecycle owner. `mono:handoff` writes and
repairs the Project-first package before pre-ship; `mono:idea` (`skills/idea/references/task.md`)
owns projectless one-PR tasks without Project relations or Project, PRD, or Tech Spec
chips; `mono:ship` applies accepted pre-ship drift.

## IS-004 — Targeted-use eligibility

Route Project-first Issue creation and repair before pre-ship through
`mono:handoff`, including reviewer-feedback updates or maintenance. Accepted
pre-ship drift is the terminal override and belongs to `mono:ship`. A projectless
one-PR Issue is created, clarified, or canceled under `mono:idea`
(`skills/idea/references/task.md`). No other direct Issue mutation route is
eligible.

## IS-005 — Issue-only branch

For a one-PR task without a Project, apply
[skills/idea/references/task.md](../../skills/idea/references/task.md): classify
risk via [references/readiness-gates.md](../readiness-gates.md) before showing
(`deep` and `risky` route to a Project); owner request with a short summary (up
to 120 words), one launch question, and one comment line (`Решение владельца: …
Можно начинать.` or `Старт за владельцем.`); clarification without changing
outcome, scope, or risk needs no second approval, while changing any of those
does; agent findings follow the four outcomes, with autonomous launch of small
reversible technical improvements allowed only when the change falls within an
active `orchestration.smallFixes.permission` at launch (`Решил сам: … Можно
начинать.`). Releases under `orchestration.releases.permission` follow
[references/landing.md#задача-выпуска](../landing.md#задача-выпуска) (actual
git/changelog composition verified; autonomous small fixes included only when
`orchestration.releases.includeSmallFixes` is `true`).
Legacy tasks carrying the `issue-only` label, marker, and fingerprint remain
readable per the «Прежние задачи» section of `skills/idea/references/task.md`.
A later owner stop or revocation always controls start and merge.

## IS-006 — Linear-facing language

Write Issue content in the project-config language; default to Russian when the
config is absent.

## IS-007 — Goal-based Issue slicing

Create one Issue per independent verifiable goal, naming its reason and T-shirt
size under IS-023 (except a polish Issue, which stays unsized at package
creation).

## IS-008 — Project-first sources

In the `mono:handoff` branch, build a project-first Issue from Project,
Research, approved PRD, and the package record; Tech Spec and design when they
exist. A legacy package keeps its approved set: Project, PRD, Tech Spec or an
explicit no-spec exception, Research or its allowed exception; repair never
forces migration. These sources keep the package on the Project-first route.

## IS-009 — Read-first context

Include a localized Read first section naming Project, PRD, Tech Spec when it
exists, supporting documents or code paths, and for a package-record package also
Research and the package record.

## IS-010 — Review-gate record

Carry the risk classification and review-gate disposition: verdict, evidence
or comment link, finding disposition, owner workflow, and next step. A tiny
advisory exception must be explicit.

## IS-011 — Context snapshot

Put implementation-critical context directly in the Issue.

## IS-012 — Extract, do not copy

Do not copy PRD or Tech Spec wholesale. Extract the one-PR goal, scope,
surfaces, validation, acceptance, and non-goals.

## IS-013 — Scope trace

Map Issue scope to PRD requirement IDs (required in a package-record package;
a legacy package keeps its previous tracing) and to package-record or Tech Spec
`U` units when available.

## IS-014 — Agent readiness

Mark `AFK` only when another agent can execute from the artifact set without
new human judgment. Otherwise mark `HITL` and name the exact product, design,
external-access, manual-QA, or risk-acceptance dependency.

## IS-015 — Dependencies

Name the parent or source package, `Blocked by` dependencies, and whether the
Issue can start immediately. Issues touching the same surfaces are chained and
never run in parallel; a probe blocks the Issues that depend on it.

## IS-016 — Bug and performance proof

For bug or performance work, include current behavior, desired behavior,
reproduction or benchmark loop, and fix-proof expectation. If the original
symptom is not reproducible yet, say so explicitly.

## IS-017 — Key contracts

When material, name stable types, config shapes, endpoints, domain contracts,
invariants, or external behavior. Do not turn them into a file-by-file edit
script. Without a Tech Spec, an Issue integrating an external service carries
live response samples or waits for its probe Issue.

## IS-018 — Verification boundary

Include concrete validation, acceptance criteria starting «Готово, когда»,
and non-goals. Without a Tech Spec, the Issue and its package-record units carry
the relevant failure modes, validation, rollout and rollback.

## IS-019 — Project-first chips

Use Project, PRD, and Tech Spec chips only in the `mono:handoff` Project-first
branch. Projectless tasks omit them.

## IS-020 — Document resources

Add PRD and Tech Spec as Linear resources or links when the connector supports
it.

## IS-021 — Prefer chips to raw URLs

Do not put raw PRD or Tech Spec URLs in the body when chips can represent the
documents.

## IS-022 — No attached documents

Do not attach PRD or Tech Spec documents to the Issue.

## IS-023 — Vertical slicing

Only `mono:handoff` may slice work, by independent verifiable goal, never by
layer. Each Issue carries one recorded reason: `цель` (an independent verifiable
goal, target up to 600 counted lines including tests, occasionally 1000), `shared-base` (a shared
base several parts wait for), or `probe` (an external service needs a live
sample first). Every new package Issue except `доводка` carries a T-shirt size
forecast (`XS`–`XL`) by the shared counting categories (tests included;
lockfiles, snapshots, generated and binary files excluded); an indivisible goal
over 1000 lines stays `XL` with a recorded indivisibility reason. The Issue count
is not capped. Legacy package records with `одна` and `too-big` and without size
fields remain valid. A request for slicing routes to a Project through `mono:handoff`
rather than a single projectless task. A legacy
`доводка` Issue (label `Доводка`) stays valid without a size.

## IS-024 — Ready before coding

Do not start coding until the Issue is sufficient for another agent.

## IS-025 — No premature PR chips

Do not add PR chips before a real PR exists.

## IS-026 — No raw-discovery creation

Do not create Issues directly from raw discovery plans before Project,
Research, approved PRD, and the package record (a legacy package: its approved
set, IS-008) are current.

## IS-027 — No Delivery transition

Projectless task intake under `mono:idea` never moves a Project to Delivery.
`mono:implementation` owns Delivery Start after approval to execute from the Issue.

## IS-028 — Durable instructions

Exclude line numbers, brittle implementation choreography, and open-file-at-line
instructions. File paths are allowed as stable read-first surfaces and in the
change surfaces section marked with the slicing date.

## IS-029 — Zero-context self-review

Verify another zero-context implementation agent can start without the
discovery transcript.

## IS-030 — Readiness self-review

Verify `AFK` contains no unresolved human judgment and `HITL` names the exact
human dependency.

## IS-031 — Feedback-loop self-review

Verify bug and performance work carries a feedback-loop contract.

## IS-032 — Acceptance self-review

Verify acceptance criteria are concrete enough to check after the PR.

## IS-033 — Scope-drift self-review

If a Project-first Issue introduces scope absent from PRD, the package record or
Tech Spec before pre-ship, return to `mono:handoff` repair. At pre-ship, `mono:ship`
applies accepted drift and routes unaccepted scope change back through handoff repair. If
a projectless task grows beyond one PR, ask the owner or move to a Project
instead of silently expanding it.

## IS-034 — Issue check

`mono:review issue` is an opt-in diagnostic for checking Issue readiness; it is not required before finishing an Issue mutation.
