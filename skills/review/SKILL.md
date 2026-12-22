---
name: review
description: Use when reviewing Linear Project, PRD, Tech Spec, Issue, a proposed artifact repair classification, or pre-ship readiness quality without mutating Linear artifacts.
---

# Mono Review

Find shared files here or at the pack root.

Optional, report-only quality review for Mono artifacts when explicitly requested or when a package/decision is contested. `mono:review` is never mandatory before writing a package or starting work; it finds concrete defects, gaps, and open decisions without creating, updating, or mutating Linear or PR state.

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

Modes:

- `handoff`
- `delivery`
- `issue`
- `issue-only`
- `pre-ship`
- `artifact`

Workflow:

1. Read the relevant artifacts (in pre-write `handoff` or draft `issue-only`, review the supplied draft bodies directly; their absence from Linear is expected).
2. Fetch PR/branch/CI state only for `pre-ship`.
3. Apply `references/review-rubric.md` and `references/readiness-gates.md` for risk and real defects (data loss, missing goal/criteria, unresolved owner decision, broken dependencies).
4. Return the report in `templates/review-output.md` with findings, impact, location, and checked/not-checked boundary.

Rules:

- Report-only: never mutate Linear artifacts, record comments, or create Issues/PRs.
- Execution Issues exclude `Этап` stage tasks.
- Do not use `PASS`, `FAIL`, or `BLOCKED` as the main review status (those belong to `mono:check`).
- Pre-write `handoff` and `issue-only` reviews are opt-in at every risk class (including single-Issue and `tiny`/`standard`/`deep`/`risky`), with no mandatory repeat rounds just to write; when run, hard-capped at 2 rounds via `scripts/orchestrator/rounds.mjs` (new text version does not reset count; after round 2 the stage lead decides and records reason and disagreement).
- In `artifact` mode, check the proposed repair class against `references/repair-machine.md` and report class effects.
- Keep Linear-facing findings in the project config language (Russian by default).

Verdicts:

- `ready`: review ran and no blocking findings remain.
- `advisory-ready`: opt-in review found no blocking risk.
- `needs-fixes`: concrete defects or decisions need attention.
- `blocked`: required inputs or permissions are unavailable.

Final response must include:

- Review verdict and short human meaning.
- Mode and risk classification.
- Inspected artifacts and checked / not checked boundary.
- Findings grouped as blocking findings, proposed fixes, decisions, and FYI.
