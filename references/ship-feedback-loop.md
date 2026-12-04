# Ship Feedback Loop

## Review Bot Configuration Check

Check re-review-on-push/re-request; fix config or record its absence, without a review round.
`orchestration.ship.botChecks` pins the check names. The pinned
`orchestration.ship.greptile.mode` controls Greptile's wait and mention. With
`none`, Ship skips Greptile. Workers cannot override pins. Keep bot checks
outside branch-required CI. Run `ship-pr.mjs remarks` with the current
`--preflight` request so the remarks and draft exit use the same bot policy.

## Loop

1. Match PR/Issue/preflight. Refresh head before docs/waits; each new head needs docs/proof.
2. Run gate.mjs ship while polling CI and feedback. Its task-level bot clock starts
   at the first fully green mandatory CI (red/pending never opens it), recovering
   earlier green heads of this attempt. Thirty minutes later silence becomes
   «молчал», without park. Restarts, fixes and new state files never reset it.
   An empty wait list gives «нет».
3. Timely reply per skills/ship step 8; decisions in judgment.botRemarks, threads
   closed by published replies. Later heads need CI/proof,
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

Installed gate.mjs ship --request <json> decides green: stable head, sealed preflight,
pre-ship review/readiness, docs, CI, bot, no open threads/drafts/change requests/
unaddressed remarks, quiet pause, merge state. Rules 403/404: unavailable. Other
reads retry to the evidence deadline, then park.

Linear gets the full certificate with replies/successors and exactly one
«Бот: ответил|молчал|нет» from the gate's bot outcome; Deploy uses it to ignore
unfinished bot checks and later bot remarks, never CI or owner remarks.

## Exits

Conflicts, product/UX/scope decisions, unrelated dirty files or another writer's
head change: needs-human; Deploy owns merge approval. Missing tools/auth/context:
blocked. CI/read deadlines: timed-out/evidence-limit. Bot silence alone never
parks a new attempt. Write Russian results/decisions/certificate yourself (dispatched:
worker-contract Linear Writes).
