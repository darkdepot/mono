# Review Admission

A collection is one read-only review round on the committed head (reviewer, and
for P0/P1 of a `risky` task the configured checker). The gate line is
the result; findings are in the receipt (`review.record.findings`).
Behavior changes: a live main-scenario run before round 1. With `liveRun`,
the orchestrator's run can be pending during review and Ship needs its result.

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

On the strict path after round two (counted across attempts of the issue), open
non-dangerous findings go to required successor Issues. CI-sourced findings whose
check is green on the current head are dropped. Open `security`, `data` and
reproduced P0/P1 `gate-bypass` findings (letting unreviewed/failing code reach
merge or a worker forge evidence; unverified ones reclassify as ordinary, while
a confirmed or unchecked reproduced bypass stays strict until fixed) block inside and outside the task. The owner’s PR instructions
and red checks still hold Ship. Record successors by priority in the certificate
and report. After merge, the task’s Linear writer files each `must-file` entry.
