# Issue artifact contract

Normative source for Issue writers: Project-first package creation and repair
(`mono:handoff`), projectless one-PR tasks (`mono:idea`,
`skills/idea/references/task.md`), and accepted pre-ship drift (`mono:ship`).
Shared policy: [artifact rules](../artifact-rules.md),
[artifact quality](../artifact-quality.md),
[readiness gates](../readiness-gates.md), and
[execution quality](../execution-quality.md). Render every Issue in the unified
two-zone format of [templates/issue.md](../../templates/issue.md); do not
duplicate the template here.

## IS-001 — Issue routing

Use this contract to create or update a one-PR Linear Issue. `mono:handoff`
owns the Project-first branch from Project, Research, approved PRD, and package
record (legacy package: its approved set, IS-008); `mono:idea`
(`skills/idea/references/task.md`) owns projectless one-PR tasks and agent
findings; `mono:ship` owns accepted pre-ship drift sync.

## IS-002 — Execution contract

The Issue is the one-PR execution contract and single source of truth for its
requirements.

## IS-003 — Internal helper boundary

Issue writing stays behind its lifecycle owner. `mono:handoff` writes and
repairs Project-first packages before pre-ship; `mono:idea`
(`skills/idea/references/task.md`) owns projectless one-PR tasks without Project
relations or Project, PRD, or Tech Spec chips; `mono:ship` applies accepted
pre-ship drift.

## IS-004 — Targeted-use eligibility

Route Project-first creation and repair before pre-ship through `mono:handoff`.
Accepted pre-ship drift belongs to `mono:ship`. Projectless one-PR Issues are
created, clarified, or canceled under `mono:idea`
(`skills/idea/references/task.md`). No other direct mutation route is eligible.

## IS-005 — Issue-only branch

For a projectless one-PR task, apply
[skills/idea/references/task.md](../../skills/idea/references/task.md) in the
same two-zone format: classify risk via
[references/readiness-gates.md](../readiness-gates.md) before showing (`deep`
and `risky` route to a Project); short summary (up to 120 words), one launch
question, and one comment line (`Решение владельца: … Можно начинать.` or
`Старт за владельцем.`); clarification without changing outcome, scope, or risk
needs no second approval, while changing any of those does; agent findings
follow the four outcomes, with autonomous small-fix launch only under active
`orchestration.smallFixes.permission` (`Решил сам: … Можно начинать.`).
Standing releases follow
[references/landing.md#задача-выпуска](../landing.md#задача-выпуска)
(`orchestration.releases.includeSmallFixes` controls autonomous small fixes).
Legacy `issue-only` tasks remain readable per «Прежние задачи». A later owner
stop or revocation always controls start and merge.

## IS-006 — Linear-facing language

Write Issue content in the project-config language; default to Russian when
absent.

## IS-007 — Goal-based Issue slicing

Create one Issue per independent verifiable goal with reason and size under
IS-023 (except legacy polish Issues). Never bundle heterogeneous leftovers; when
splitting a mixed list, create all resulting Issues at once and set them as
`Blocked by` on the dependent Issue.

## IS-008 — Project-first sources

In `mono:handoff`, build a project-first Issue from Project, Research, approved
PRD, and package record; Tech Spec and design when present. A legacy package
keeps its approved set (Project, PRD, Tech Spec or explicit exception, Research
or allowed exception); repair never forces migration.

## IS-009 — Read-first context

Inside `>>> **Для агента**`, name Project-first inputs when present (Project,
PRD, Tech Spec, Research, package record) and UI design record plus taste rules
when UI changes (omit without UI). Legacy `# Прочитать сначала` stays readable.

## IS-010 — Risk and review record

Place risk once at the bottom of the human zone (`Риск: tiny|standard|deep|risky`).
Put voluntary review outcomes/links inside `>>> **Для агента**` only when run.
Legacy `# Ревью-гейт` remains readable.

## IS-011 — Two-zone structure and context snapshot

Top zone: startup product-announcement prose for humans (no paths, function
names, hashes, or internal codes; `tiny` merges «Что делаем» and «Готово, когда»
into 100–150 words). Folded `>>> **Для агента**` holds critical context, code
traps, invariants, preserved behavior, and proportional details; keep repo-wide
rules in `AGENTS.md`.

## IS-012 — Extract, do not copy

Do not copy PRD or Tech Spec wholesale. Extract the one-PR goal, scope,
surfaces, validation, acceptance, and non-goals.

## IS-013 — Scope trace

Map Issue scope to PRD requirement IDs (required in package-record packages;
legacy keeps previous tracing) and `U` units when available, inside
`>>> **Для агента**`.

## IS-014 — Agent readiness

Without a human-dependency line an Issue is `AFK` (executable without new human
judgment). Otherwise add `Нужен человек (HITL): <exact dependency>` in the top
zone naming the product, design, external-access, manual-QA, or risk dependency.

## IS-015 — Dependencies

Name `Blocked by` dependencies in the metadata line. Issues touching the same
surfaces are chained and never run in parallel; a `probe` blocks dependent
Issues.

## IS-016 — Bug and performance proof

For bug or performance work, put current/desired behavior, reproduction or
baseline loop (relative thresholds against baseline on the same data, not
brittle ms), and fix-proof expectation inside `>>> **Для агента**`. Omit on
other tasks; if not reproducible yet, say so explicitly.

## IS-017 — Key contracts and preserved behavior

Inside `>>> **Для агента**`, state invariants (state/domain ownership, parsing,
stable contracts, `U` references) without a file-by-file edit script. For
deletions, migrations, and refactors, list live behavior, compatibility, and
fixtures under «Обязано выжить». Without a Tech Spec, external integrations
carry live response samples or wait for a `probe`.

## IS-018 — Verification boundary

Put concrete acceptance under `# Готово, когда` (EN: `Done when`) and mandatory
non-empty `# Не входит` (EN: `Out of scope`) in the top zone. Inside
`>>> **Для агента**`, split pre-PR checks (`Как проверить`) from post-PR checks
(`После PR`). Without a Tech Spec, the Issue and its `U` units carry failure
modes, validation, rollout, and rollback.

## IS-019 — Project-first chips

Use Project, PRD, and Tech Spec chips only in `mono:handoff` (inside
`>>> **Для агента**`). Projectless tasks omit them.

## IS-020 — Document resources

Add PRD and Tech Spec as Linear resources or links when supported.

## IS-021 — Prefer chips to raw URLs

Do not put raw PRD or Tech Spec URLs in the body when chips can represent them.

## IS-022 — No attached documents

Do not attach PRD or Tech Spec documents to the Issue.

## IS-023 — Vertical slicing

Only `mono:handoff` slices work, by independent verifiable goal, never by layer.
Reasons: `цель` (target <=600 counted lines with tests, occasionally 1000),
`shared-base`, or `probe`. New package Issues except legacy `доводка` carry
`Размер:` (`XS`–`XL`; tests included, lockfiles/snapshots/generated/binaries
excluded; >1000 stays `XL` with `Неделимая:`). Numeric Linear estimates are not
written; `linearEstimates` in existing configs remains accepted without error.
Legacy `одна`, `too-big`, `доводка`, and unsized records remain valid. Slicing
requests route to a Project through `mono:handoff`.

## IS-024 — Ready before coding

Do not start coding until the Issue is sufficient for another agent.

## IS-025 — No premature PR chips

Do not add PR chips before a real PR exists.

## IS-026 — No raw-discovery creation

Do not create Issues from raw discovery plans before Project, Research, approved
PRD, and package record (or legacy approved set, IS-008) are current.

## IS-027 — No Delivery transition

Projectless intake under `mono:idea` never moves a Project to Delivery.
`mono:implementation` owns Delivery Start after approval.

## IS-028 — Durable instructions

Exclude line numbers and brittle choreography. Keep file paths and dated change
surfaces inside `>>> **Для агента**`.

## IS-029 — Zero-context self-review

Verify a zero-context agent can start without the discovery transcript.

## IS-030 — Readiness self-review

Verify `AFK` has no unresolved human judgment and `HITL` names the exact
dependency.

## IS-031 — Feedback-loop self-review

Verify bug and performance work carries a feedback-loop contract.

## IS-032 — Acceptance self-review

Verify acceptance criteria are concrete enough to check after the PR.

## IS-033 — Scope-drift and body-update self-review

When requirements of an existing Issue change, update the Issue body in full and
post a short «Было / Стало» comment so the body stays the single source of
truth. Return Project-first pre-ship scope additions to `mono:handoff` repair;
`mono:ship` applies accepted pre-ship drift. Ask the owner or move to a Project
if a projectless task grows beyond one PR.

## IS-034 — Issue check

`mono:review issue` is an opt-in diagnostic, not required before finishing an
Issue mutation.
