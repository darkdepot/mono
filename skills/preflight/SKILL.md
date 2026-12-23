---
name: preflight
description: Mandatory review round and local check on the current diff before ship.
---

# Mono Preflight

[Landing](../../references/landing.md). Required before `mono:ship` and auto-merge in delivery: produce a passing review receipt for the exact `HEAD`.

Read first:

Read now:
1. `AGENTS.md`
2. `references/worker-contract.md`

Read when:
- `references/readiness-gates.md` — admission/risk.
- `references/human-friendly-output.md` — output.
- `references/issue-only-lane.md` — issue-only.
- `references/review-admission.md` — rounds/findings.

## Workflow

1. Run targeted checks or the chosen scenario on the current diff; note unchecked surfaces.
2. `review round` (required before Ship and auto-merge): commit, `scripts/ship-pr.mjs open|push`, and run read-only review via [role:code-review](../../references/model-policy.md#roles) and [role:code-review-checker](../../references/model-policy.md#roles) through `gate.mjs preflight` (under `ciVerification`, send `workerVerification` only on CI fallback).
3. Report status (`ready`, `blocked`, `drift-candidate`, `needs-human`) and proceed to `mono:ship` once a passing review receipt exists for `HEAD` (no manual Linear certificate).
