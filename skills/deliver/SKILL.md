---
name: deliver
description: Use for one approved Issue from code to a green PR in one worker context.
---

# Mono Deliver

Files: here or pack root.

One Issue/context/worktree. Phase owners: implement/preflight/ship; deploy outside.
Use existing tools or literal conservative solutions, no extra mechanisms beyond the Issue.
Requested review rounds follow `references/review-admission.md`.

Read first:

Read now:
1. `AGENTS.md`
2. `references/worker-contract.md`

Read when:
- `skills/implement/SKILL.md` — entering code.
- `skills/preflight/SKILL.md` — optional local scenario check or requested review before PR.
- `skills/ship/SKILL.md` — entering/resuming PR work.

Scripts: dispatched pack root.

## Sequence and Recovery

Resume/restart/compaction: verify identity, worktree, git HEAD, and live PR/Linear facts; missing/conflicting inputs park. New head stales proof.
Start: `gate.mjs start --request <file>`; direct start goes straight to implementation (only an explicit legacy gate-carrying dispatch writes a gate-ack).
Linear: worker-contract Linear Writes.

1. Implement and run targeted checks; publish the code report (`delivery-state.mjs publish`) and post its comment. No broken/unfinished work advances.
2. Optional Preflight: only when explicitly requested (e.g. deep/risky review or a chosen scenario). When running a requested review round, use `wait-round` and `gate.mjs preflight collect:false` in one foreground command (under `ciVerification`, send `workerVerification` only on CI fallback); hard limit: 2 strict rounds + 1 recheck-only pass, then merge, anything remaining/new into one Triage issue.
3. Ship: open/push PR, run `ship-pr.mjs ready` (without waiting for Greptile or a second checks poll) and `gate.mjs ship` against host branch protection and the latest check events on `HEAD`, then build the report from the PR (`ship-pr.mjs report`) without a second Linear write or manual certificate.

Keep context/dispatch between phases.
Publish: `delivery-state.mjs publish --report <candidate> --output <own phase path>`.
Final: worker Report green/parked with factual verification items.
