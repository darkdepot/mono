# Review Admission

A collection runs one read-only round on committed head (reviewer; checker on
either path for `risky` P0/P1, urgent any-bot PR remarks in managed on-demand
Greptile or `remark-check` escalation, and task-change P0/P1 remarks). Gate
line is the result (`review.record.findings`). Behavior changes: live
main-scenario run before round 1 (`liveRun`: host run may pend until Ship).

Pinned `risky` work converges in at most two rounds across attempts of the issue;
only a dangerous finding, owner instruction or failing CI check forces another round.
The fast path spends one round per contract, then verifies its fixes.
Round 1 reads the whole change. Later rounds read fixes and open findings.
The same head reuses its round until the contract or remarks change.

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

Findings merged under one `mergeKey` count as one open finding at the heaviest
weight, closed when every merged report closes. A fixed finding closes when the
reviewer stops reporting it on a new head (a checked one also needs the
checker's verified fix). Fixed PR remarks (bot, CI, owner) go in `prRemarks` as
open findings; a P0/P1 one needs a fix.

On the strict path after round two (across attempts), open non-dangerous findings
go to required successor Issues; green CI findings drop. Open `security`, `data`
and reproduced P0/P1 `gate-bypass` findings (unverified ones reclassify as
ordinary; confirmed or unchecked reproduced bypasses stay strict) block inside
and outside the task. Owner PR instructions and red checks still hold Ship.
Record successors by priority in the certificate and report. After merge, the
task’s Linear writer files `must-file` entries in Triage as at most two Issues
per PR ([review rounds](orchestration-delivery.md#review-rounds)).
