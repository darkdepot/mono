# Ship Feedback Loop

## Review Bot Configuration Check

- Neither `ship-pr.mjs ready` nor `gate.mjs ship` waits for Greptile or other optional review bots, and no per-PR lock is held across network calls.
- Optional bot checks (including `Greptile Review` and Greptile app security checks) never block Ready or Ship unless explicitly required by GitHub branch protection (`requiredShipChecks`).
- Any bot remarks that arrive on the PR are shown in the PR (`ship-pr.mjs remarks`, `ship-pr.mjs report`). Publish each reply or optional manual call at most once; never weaken tests to silence feedback.

## Published Replies

Own pending reviews must be empty before leaving draft or finishing Ship:

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state=="PENDING")'
```

## Green Exit

- `gate.mjs ship --request <json>` runs in a single pass with optional `preflight`, optional `targetVerification`, and optional `judgmentFile` (in orchestrated delivery, the code review round produces a passing receipt for `HEAD` before Ship and auto-merge; standalone `gate.mjs ship` requires no manual Linear certificate, `mono:review pre-ship`, `mono:check pre-ship`, `quietSec` pause, or second checks polling loop (`checkReadyChecks`)).
- Checks evaluate the **latest event per check name on `HEAD`** (`latestChecksForHead`), respecting GitHub branch protection and enforced rulesets (`requiredShipChecks`).
- Required conditions: open PR on `HEAD`, host-required and non-bot latest checks passing, no own unpublished `PENDING` review, no outstanding `CHANGES_REQUESTED`, no open owner remarks, and `MERGEABLE` / `CLEAN` (or `UNSTABLE` when only optional/accepted-non-blocking checks failed).
- Build the Ship report directly from the PR via `ship-pr.mjs report --repo <R> --pr <N>` (no manual certificate or second Linear write).

## Exits

Conflicts, product/UX/scope decisions, or another writer's head change → `needs-human`. Missing tools/auth/context → `blocked`. Red required/CI checks → fix, push, and re-check on the new `HEAD`.
