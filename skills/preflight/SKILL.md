---
name: preflight
description: Optional local check or requested review on the current diff before ship.
---

# Mono Preflight

[Landing](references/landing.md). Optional: ordinary fixes go straight from `mono:implement` + targeted checks to `mono:ship`.

Read first:

Read now:
1. `AGENTS.md`
2. `references/worker-contract.md`

Read when:
- `references/readiness-gates.md` — admission/risk.
- `references/human-friendly-output.md` — output.
- `references/issue-only-lane.md` — issue-only.
- `references/review-admission.md` — requested rounds/findings.

## Workflow

1. Run targeted checks or the chosen scenario on the current diff; note unchecked surfaces.
2. `review round` (only when explicitly requested): commit, `scripts/ship-pr.mjs open|push`, and run read-only review via [role:code-review](references/model-policy.md#roles) and [role:code-review-checker](references/model-policy.md#roles) through `gate.mjs preflight` (under `ciVerification`, send `workerVerification` only on CI fallback).
3. Report status (`ready`, `blocked`, `drift-candidate`, `needs-human`) and proceed to `mono:ship` — no mandatory receipt, round count, or Linear certificate.
