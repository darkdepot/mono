---
name: deliver
description: Use for one approved Issue from code to a green PR in one worker context.
---

# Mono Deliver

Files: here or pack root.

One Issue/context/worktree. Phase owners: implement/preflight/ship; deploy outside.
Use existing tools or literal conservative solutions, no custom parsers/heuristics
or extra mechanisms beyond the Issue. Correct the error class; review rounds and
parks follow `references/review-admission.md`.

Read first:

Read now:
1. `AGENTS.md`
2. `references/worker-contract.md`

Read when:
- `skills/implement/SKILL.md` — entering code.
- `skills/preflight/SKILL.md` — entering readiness or rechecking code changes.
- `skills/ship/SKILL.md` — entering/resuming PR work.

Scripts: dispatched pack root.

## Sequence and Recovery

Resume/restart/compaction: identity, own capsule/round request, grants, gh PR and
Linear facts per worker-contract; missing/conflicting inputs park. New head stales proof.
Start: gate.mjs start --request <file>; implement handshake; wait mode runs wait-ack after ack.
Linear: worker-contract Linear Writes.

1. Implement; publish the code report and post its comment. No broken/unfinished work advances.
2. Preflight/commit (no pre-request verify with hostVerification/ciVerification; workerVerification
   only on CI fallback, new request); round request, wait-round, gate.mjs preflight collect:false
   per worker-contract/review-admission; ready certificate once.
3. Ship. Hard limit: 2 strict rounds + 1 recheck-only pass, then merge; anything
   remaining or new goes into one Triage issue. First `clean`/`clean-with-successors`
   is final for its head (within the limit, only an unsettled urgent remark, red CI,
   or owner remark opens another round).
   gate.mjs ship --request <file> → pass/decision/deadline; ready, In Review, certificate.
   Orchestrator rechecks collect:false at green.

Keep context/dispatch between phases.
Publish: delivery-state.mjs publish --report <candidate> --output <own phase path>.
Round/ready wait: one plain foreground wait-round or ship-pr.mjs ready, no wrappers/polling; re-read capsule; advance on exit 0.

Final: worker Report green/parked, every verification item.
