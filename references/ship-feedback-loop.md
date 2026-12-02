# Ship Feedback Loop

`mono:ship` stabilizes the draft PR from the approved package, current-head
preflight, PR, docs/feedback and Linear snapshot; deploy owns merge, delivery and closeout.

## Review Bot Configuration Check

Check re-review-on-push/re-request; fix config or record its absence, without a review round.
`orchestration.ship.botChecks` pins check names (`[]`: no bot); workers cannot
override pins. Bots must not be branch-required CI.

## Loop

1. Match PR/Issue/preflight. Refresh head before docs/waits; each new head needs docs/proof.
2. Run gate.mjs ship while polling CI and feedback. Its task-level bot clock starts
   at the first fully green mandatory CI (red/pending never opens it), recovering
   earlier green heads of this attempt. Thirty minutes later silence becomes
   «молчал», without park. Restarts, fixes and new state files never reset it. With []: «нет».
3. Timely reply: P1 fixed, P2 fixed or answered, per skills/ship step 8; decisions in
   judgment.botRemarks, threads closed by published replies. Later heads need CI/proof,
   never another bot wait; outcome stays «ответил».
4. Previously settled findings get a published reference to the prior reply/commit,
   without a round. Never weaken tests.
5. Finish the quiet period and gates; pending CI is never green.

Evidence and quiet clocks (`orchestration.delivery`) are separate from the bot
limit; bot waiting can extend the evidence deadline through its thirty minutes and
quiet pause; CI/read failures still expire.

## Authorized Ship Fix

A ship fix stays in the worker session and names the next gate attempt, new
head/stateFile/proof; preserve old state and task attempt. No gate-attempt cap.
Task bot state: reports/<Issue>-a<attempt>-ship-bot.json (standalone:
ship-bot-<owner>-<repo>-<PR>.json beside stateFile, kept). Never reset it or old evidence deadlines.

## Published Replies

Publish rationale; drafts stay unresolved. Own pending reviews must be empty:

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state=="PENDING")'
```

## Green Exit

Installed gate.mjs ship --request <json>: open stable head; sealed head/merge-base
preflight; pre-ship review/readiness passed; docs run/unchanged/authorized unavailable;
CI green/accepted terminal non-blocking; bot replied/timed out/absent; no unresolved
threads, own drafts, change requests or unaddressed remarks; quiet pause.
MERGEABLE/CLEAN, or UNSTABLE only for accepted failures. Await UNKNOWN and empty
rollups. Rules API 403/404 is unavailable, not success. Other reads retry to the
evidence deadline; expiry parks.

Linear gets the full certificate with replies/successors and exactly one
«Бот: ответил|молчал|нет» from the gate's bot outcome; Deploy uses it to ignore
unfinished bot checks and later bot remarks, never CI or owner remarks.

## Exits

Conflicts, product/UX/scope decisions, unrelated dirty files or another writer's
head change: needs-human; Deploy owns merge approval. Missing tools/auth/context:
blocked. CI/read deadlines: timed-out/evidence-limit. Bot silence alone never
parks a new attempt. Write Russian results/decisions/certificate yourself;
dispatched writes follow worker-contract Linear Writes.
