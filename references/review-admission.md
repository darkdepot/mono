# Review Admission

A collection runs one read-only round on committed head (reviewer; checker on
either path for `risky` P0/P1, urgent any-bot PR remarks in managed on-demand
Greptile or `remark-check` escalation, and task-change P0/P1 remarks). Gate
line is the result (`review.record.findings`). Behavior changes: live
main-scenario run before round 1 (`liveRun`: host run may pend until Ship).

Pinned `risky` work converges in <=2 rounds across attempts; only a dangerous
finding, owner instruction or red CI forces another round. Fast path spends one
round per contract, then verifies fixes. Round 1 reviews the full diff; later
rounds check only prior blockers (never `separateIssues` or `simplifications`).
Same head reuses its round while contract and remarks hold.

- `review clean` or `clean-with-successors` with verification: pass.
- For a blocking finding, fix, verify, commit and run `gate.mjs preflight`
  for the next round in the same attempt.
- Fast path after its round: fix, verify and request the final head
  (`hostVerification`/`ciVerification`: without `workerVerification`).
- `worker verification missing` / CI fallback refusal: verify and send a new request.
- `not-reviewed:` (a role failed or coverage incomplete): no round spent;
  request this head again. `blocked:` (twice in a row): park blocked. The line
  says `(environment: …)` for a host failure (timeout, sleep, network, login,
  model capacity or rate limit), which the orchestrator restores and retries
  without a task change, or `(review: …)` for a failure on the work (malformed
  or incomplete answer, incomplete coverage, a refused model fallback, unreadable
  or binary files, a CLI that could not start; login only when a login failed),
  which needs a task change.

Merged `mergeKey` findings count once at heaviest weight and close when all
members close. Real normal-operation defects block and close when omitted on a
new head (checked ones need checker proof); `separateIssues` (rare edge cases)
and `simplifications` («Можно проще») never block. Fixed PR remarks go in
`prRemarks`; P0/P1 need a fix.

On the strict path after round two (across attempts), open non-dangerous findings
go to required successor Issues; green CI findings drop. Open `security`, `data`
and reproduced P0/P1 `gate-bypass` findings (unverified ones reclassify as
ordinary; confirmed or unchecked reproduced bypasses stay strict) block inside
and outside the task. Owner PR instructions and red checks still hold Ship.
Record successors by priority in the certificate and report. After merge, the
task’s Linear writer files `must-file` entries in Triage as at most two Issues
per PR ([review rounds](orchestration-delivery.md#review-rounds)).
