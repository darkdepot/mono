---
name: preflight
description: Optional local readiness check or chosen-scenario run on the current diff before ship.
---

# Mono Preflight

Shared files: here or pack root.

[Landing](references/landing.md).

Preflight is optional: ordinary fixes can go straight from `mono:implement` and targeted checks to `mono:ship`. Use Preflight when you want an explicit local verification pass, chosen scenario run, or requested manual review on the current diff.

Read first:

Read now:

1. `AGENTS.md`
2. `references/worker-contract.md`
3. `references/readiness-gates.md`
4. `references/human-friendly-output.md`

Read when:

- `references/issue-only-lane.md` — Issue lifecycle or lane decisions.
- `references/review-admission.md` — requested review rounds or findings.

## Workflow

1. Run targeted checks or the chosen verification scenario on the current diff; note any unavailable/manual surfaces.
2. `review round` (optional, when explicitly requested for deep/risky work or on demand): commit, open/push the draft PR via `scripts/ship-pr.mjs open|push`, and run read-only review with [role:code-review](references/model-policy.md#roles) and [role:code-review-checker](references/model-policy.md#roles) via `gate.mjs preflight` (under `ciVerification`, send `workerVerification` only on CI fallback).
3. Report concise status (`ready`, `blocked`, `drift-candidate`, or `needs-human`) and proceed to `mono:ship` — no mandatory collector receipt, fixed round count, or separate preflight certificate in Linear is required.
