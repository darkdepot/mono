---
name: deliver
description: One approved Issue from code to green PR in one worker context.
---

# Mono Deliver

One Issue, context, and worktree; scripts at dispatched pack root. Phase owners: implement, preflight (required review round), ship (deploy outside). Fix error classes without scope creep; review rounds follow `references/review-admission.md`.

Read first:

Read now:
1. `AGENTS.md`
2. `references/worker-contract.md`

Read when:
- `skills/implement/SKILL.md` — code.
- `skills/preflight/SKILL.md` — mandatory review round before Ship.
- `skills/ship/SKILL.md` — PR.

## Sequence and Recovery

On start/resume, reconcile worktree, HEAD, gh PR, and Linear per worker-contract; new head stales proof. Start via `gate.mjs start --request <file>`; direct start goes straight to implementation (only legacy gate-carrying dispatch writes a gate-ack).

1. Implement and run targeted checks; publish via `delivery-state.mjs publish` and post Linear comment. Never advance broken work.
2. Preflight (required before Ship and auto-merge): commit, open/push draft PR (`scripts/ship-pr.mjs open|push`), request the review round (`reports/<ISSUE>-round-a<N>.json`), run one foreground `delivery-state.mjs wait-round`, and verify `gate.mjs preflight collect:false` on the exact `HEAD` (under `ciVerification`, `workerVerification` only on CI fallback); cap 2 strict rounds + 1 recheck-only pass, remainder to one Triage issue.
3. Ship: with the passing review receipt on `HEAD`, run `ship-pr.mjs ready --preflight <file>` (no Greptile wait or second checks poll) and `gate.mjs ship` against branch protection and latest `HEAD` checks, then `ship-pr.mjs report` without a manual certificate.

When running manually without an orchestrator, apply your Issue's records from `linear-sync.mjs pending --root <orchestrator-root>` (or any `linear-sync:` line printed when no root exists) via Linear MCP and confirm with `linear-sync.mjs ack --root <orchestrator-root>`.

Keep context across phases; final worker Report includes factual verification items.
