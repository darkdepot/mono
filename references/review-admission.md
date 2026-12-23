# Review Admission

A collection runs one read-only round on committed head (reviewer; checker on
either path for `risky` P0/P1, urgent any-bot PR remarks in managed on-demand
Greptile or `remark-check` escalation, and task-change P0/P1 remarks). Gate
line is the result (`review.record.findings`). Behavior changes: live
main-scenario run before round 1 (`liveRun`: host run may pend until Ship).

Hard limit, no exceptions: 2 strict rounds across attempts, then 1 recheck-only
pass of the fixes (`recheck-only`, cannot open new blockers), then merge.
Anything remaining or new goes into one Triage issue per PR. Fast path spends
one round per contract, then verifies fixes. Round 1 reviews the full diff;
round 2 checks prior blockers; round 3 only checks whether round 2's blockers
are fixed. Same head reuses its round while contract and remarks hold.

- `review clean` or `clean-with-successors` with verification: pass.
- For a reachable blocker in rounds 1–2, fix, verify, commit and run
  `gate.mjs preflight` for the next round (or final recheck-only pass after
  round 2) in the same attempt.
- Fast path after its round: fix, verify and request the final head
  (`hostVerification`/`ciVerification`: without `workerVerification`).
- `worker verification missing` / CI fallback refusal: verify and send a new request.
- `not-reviewed:` (a role failed or coverage incomplete): no round spent;
  request this head again. `blocked:` (twice in a row): park blocked. The line
  says `(environment: …)` for a host failure (timeout, sleep, network, login,
  model capacity or rate limit), which the orchestrator restores and retries
  without a task change, or `(review: …)` for a failure on the work, which needs
  a task change.

Merged `mergeKey` findings count once at heaviest weight and close when all
members close. Only reachable breakage (user-visible failure, data loss,
security hole) blocks in rounds 1–2; "could be stricter", missing edge-case
tests, incomplete coverage, new restrictions/checks, `separateIssues`, and
`simplifications` never block. Fixed PR remarks go in `prRemarks`; open green
CI findings drop. Record successors by priority in the certificate and report.
After merge, the task's Linear writer files all `must-file` entries in Triage
as one Issue per PR ([review rounds](../skills/orchestrate/references/delivery.md#круги-ревью-и-доработка)).
