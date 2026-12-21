# Ship Feedback Loop

## Review Bot Configuration Check

Check re-review-on-push/re-request; fix config or record its absence, without a round.
`orchestration.ship.botChecks` pins check names. The Greptile mode on the immutable
attempt base controls wait and call: `none` skips Greptile; `own` reads
`.greptile/config.json` on that base (empty `autoReview` = on-demand). With auto-review
or legacy default, Ship may call Greptile once if silent; legacy `botChecks: []` skips
both. Keep bot checks outside branch-required CI. Pass `--preflight` to
`ship-pr.mjs remarks` so remarks and draft exit share one policy.

## No-Code-Change Remarks

Send all bot decisions/evidence together via `ship-pr.mjs check --pins` (include
resolved threads; omit verified and carried urgent fixes; keep proposal and state
through Ship). The host collector verifies the PR and clean round with the pinned
checker; missing, stale or changed proof blocks exit. Repeat for new decisions after
draft exit. For an unfixed thread, publish the Ship marker, exact `decision` and
`evidence` on successive lines. In managed Ship, pipe judgment JSON once on `/dev/stdin`.
Keep judgment, config and manual check files outside worker grants, worktree and user
temp (pass `--products-root DIR` for a custom catalog).

## Loop

1. Match PR/Issue/preflight; refresh head before docs/waits. Each new head needs docs
   and proof. In on-demand mode `ready` waits for the collector decision (manual leader:
   `ship-pr.mjs decide`) and rechecks under lock. Right before `gh pr ready`, Ship checks
   the live PR head and stays draft on mismatch.
2. Leave draft, then run `gate.mjs ship`. Ship rechecks decision and calls under lock,
   calling once for managed code PRs and skipping release text. Calls survive restarts
   and fixes; only a manual `call` naming a new risk before an automatic decision on a
   new clean head allows another call.
3. A called Greptile has 5 min from the PR comment: only an exact-SHA Greptile review,
   inline comment or completed `Greptile Review` by its app counts. After 5 min it
   becomes advisory (`молчал`), Ship proceeds, and late comments go to late-PR-remarks.
   Security checks and SHA-less comments do not answer. Once the latest call settles, any
   timely answer gives «ответил»; a later `skip` keeps prior responses. Auto-review
   Greptile also waits 5 min from first green mandatory CI; other bots wait 30 min.
   Combine as «нет» (none expected), «молчал» (expected silent), or «ответил».
4. Settled findings get a published reference to the prior reply/commit, no round. Never
   weaken tests.
5. Finish quiet period and gates; pending CI is never green.

Evidence warning and quiet period (`orchestration.delivery`) run separately from bot
reply windows (5 min Greptile, 30 min others).

## Authorized Ship Fix

A ship fix stays in the worker session with the next gate attempt and new
head/stateFile/proof; preserve old state and task attempt (no gate-attempt cap).
Bot state: `reports/<Issue>-a<attempt>-ship-bot.json` (standalone:
`ship-bot-<owner>-<repo>-<PR>.json` beside stateFile). Preserve it and deadlines. On
restart, the gate ignores writable clocks, reads bot activity from GitHub and observes
a fresh quiet period; use `watch:true` so one process observes the full interval.

## Published Replies

Publish rationale; drafts stay unresolved. Own pending reviews must be empty:

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state=="PENDING")'
```

## Green Exit

Installed `gate.mjs ship --request <json>` decides green: stable head, sealed preflight,
pre-ship review/readiness, docs, CI, bot, no open threads/drafts/change requests/
unaddressed remarks, quiet pause, merge state. Rules 403/404 mean unavailable. Pending
evidence at `evidenceLimitSec` warns and repeats at that interval until complete.

Linear gets the full certificate with replies/successors, one «Бот: ответил|молчал|нет»,
«Вызовов Greptile: N, причины в PR», unmarked mention count when present, and
`Простой Greptile` (rounded minutes from calling attempt's first clean result to first
timely answer or first window end, min 0; manual retry does not extend it; «не звали»
without call; «не мерили» without timing).
Deploy uses the machine line to waive bot waits. Managed PRs still require
[late remark checks](orchestration-delivery.md#late-pr-remarks-before-merge).
Include urgent Greptile findings in `prRemarks` with original head and text (checked fix
on a new head, even on fast path). Greptile app identifies its checks (including
security) for ready, Ship and Deploy. CI and owner remarks stay gates.

## Exits

Conflicts, product/UX/scope decisions, unrelated dirty files or another writer's head
change: needs-human; Deploy owns merge approval. Missing tools/auth/context: blocked.
Red checks require a fix and another `gate.mjs ship`. Evidence deadlines warn while
waiting. Write Russian results/decisions/certificate yourself (dispatched:
worker-contract Linear Writes).
