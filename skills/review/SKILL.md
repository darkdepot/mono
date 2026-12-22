---
name: review
description: Optional report-only quality review of Linear Project, PRD, Tech Spec, Issue, repair class, or pre-ship readiness without mutating Linear or PR state.
---

# Mono Review

Opt-in, report-only quality review when explicitly requested or when a package/decision is contested. Never mandatory before writing or starting work; never mutates Linear or PR state.

Read first:

Read now:
1. `AGENTS.md`
2. `references/review-rubric.md`
3. `references/artifact-quality.md`
4. `references/readiness-gates.md`
5. `templates/review-output.md`

Read when:
- `references/artifact-rules.md` — subject includes a Linear artifact body or comment.
- `references/execution-quality.md` — subject includes a diff, implementation, or verification evidence.
- `references/human-friendly-output.md` — outcome is rendered for a human or Linear comment.
- `references/repair-machine.md` — review classifies or checks an artifact repair transaction.

Modes:
- `handoff`
- `delivery`
- `issue`
- `issue-only`
- `pre-ship`
- `artifact`

## Rules and Output

- Read the supplied draft bodies directly for pre-write `handoff` / `issue-only`; fetch PR/branch/CI only for `pre-ship`. Execution Issues exclude `Этап` stage tasks.
- Apply rubric and gates only for real defects (data loss, missing goal/criteria, unresolved owner decision, broken dependencies). In `artifact` mode verify the repair class against `references/repair-machine.md`.
- Hard-capped at 2 rounds via `scripts/orchestrator/rounds.mjs` (new text does not reset count; after round 2 the stage lead decides and records reason and disagreement).
- Report in `templates/review-output.md` (Linear-facing findings in project config language, Russian by default): verdict (`ready` | `advisory-ready` | `needs-fixes` | `blocked` — never `PASS`/`FAIL`/`BLOCKED`), mode/risk, inspected vs not-checked boundary, and findings with impact and location.
