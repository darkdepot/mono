# Ship Feedback Loop

## Review Bot Configuration Check

Check re-review-on-push/re-request; fix config or record its absence, without a review round.
`orchestration.ship.botChecks` pins the check names. The Greptile mode on the
immutable attempt base controls its wait and call. `none` skips Greptile.
`own` reads `.greptile/config.json` on that base. An empty `autoReview` uses the
on-demand flow. With auto-review or with the legacy default, Ship can call
Greptile once if the bot is silent. Legacy `botChecks: []` skips both actions.
Other configured bots keep their rule. Keep bot checks outside branch-required
CI. Run `ship-pr.mjs remarks` with the current `--preflight` request so remarks
and draft exit use the same policy.

## Remarks settled without a code change

Send bot decisions and evidence in one `ship-pr.mjs check --pins`
call. Keep proposals and state path through Ship. The host collector checks the current PR against its
clean round and runs the pinned checker. A missing or superseded result,
a changed proposal or PR, or an unconfirmed verdict keeps the PR in draft.
Include resolved threads. Omit fixes verified in the clean round.
Use `prRemarks` only for fixes in a changed tree. Repeat the check for new bot
decisions after draft exit. Manual checks without pins need both remarks and
state outside the worktree, worker grants and user temp. For managed Ship set
`judgmentFile` to `/dev/stdin` and pipe the JSON directly into `gate.mjs ship`
once. Keep judgment and configuration files outside user temp and worker grants.
Checks cover `~/.mono-agent-workflow/orchestrator/*` and the supplied root.
Other 0.75.0 roots are unknown.

## Loop

1. Match PR/Issue/preflight. Refresh head before docs/waits. Each new head needs
   docs and proof. In on-demand mode `ready` waits for the collector's
   decision on that head. A manual leader without a collector still uses
   `ship-pr.mjs decide`. Ready rechecks the
   decision under the host verification launch lock at draft exit.
   Immediately before `gh pr ready`, Ship reads the current PR head from GitHub
   and keeps the PR in draft if it differs from `--head`.
2. Leave draft, then run `gate.mjs ship`. Ship rechecks the decision and PR calls
   under lock. It calls once for a managed code PR and skips release text.
   A call from any attempt survives restarts and fixes. Only a manual
   `call` naming a new risk recorded before the automatic decision on a new
   clean head allows another call.
3. A called Greptile has thirty minutes from the PR comment. Only an exact-SHA
   Greptile review, inline review comment or completed `Greptile Review` by
   its app within that window counts. Security checks and SHA-less comments
   do not answer. Once the latest call settles, any timely answer on the PR
   gives «ответил». A later `skip` leaves earlier responses intact. Auto-review
   and other expected bots keep their clock from the first fully green mandatory
   CI of the attempt. Combine outcomes as «нет» if no bot was expected,
   «молчал» if an expected bot was silent, and «ответил» otherwise.

4. Previously settled findings get a published reference to the prior reply/commit,
   without a round. Never weaken tests.
5. Finish the quiet period and gates; pending CI is never green.

The evidence warning and quiet period (`orchestration.delivery`) run separately
from the bot's thirty-minute reply window.

## Authorized Ship Fix

A ship fix stays in the worker session and names the next gate attempt, new
head/stateFile/proof; preserve old state and task attempt. No gate-attempt cap.
Automatic and other-bot state: reports/<Issue>-a<attempt>-ship-bot.json (standalone:
ship-bot-<owner>-<repo>-<PR>.json beside stateFile, kept). Preserve it and old
deadlines. On restart the gate ignores writable clocks, reads bot activity
from GitHub and observes a fresh quiet period.

## Published Replies

Publish rationale; drafts stay unresolved. Own pending reviews must be empty:

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state=="PENDING")'
```

## Green Exit

Installed gate.mjs ship --request <json> decides green: stable head, sealed preflight,
pre-ship review/readiness, docs, CI, bot, no open threads/drafts/change requests/
unaddressed remarks, quiet pause, merge state. Rules 403/404 are treated as
unavailable. When evidence is still pending at `evidenceLimitSec`, the gate
warns and keeps waiting. It repeats the warning at that interval and passes only
with complete evidence.

Linear gets the full certificate with replies/successors and exactly one
«Бот: ответил|молчал|нет» from the gate's bot outcome. Record «Вызовов Greptile:
N, причины в PR» and the separate count of unmarked mentions when present.
Copy `Простой Greptile` to the certificate and report. Round minutes from
the first clean result of the calling attempt to the first timely answer
or the end of that first window, with a minimum of zero. A later manual
retry does not extend that interval. Use «не звали» for no call and
«не мерили» without collection timing.
Deploy uses the machine line to waive bot waits. Managed PRs still require
[late remark checks](orchestration-delivery.md#late-pr-remarks-before-merge).
Before green, include an urgent Greptile finding in `prRemarks` with its original
head and text. Ship requires a checked fix on a new head, even on the fast path.
The
Greptile app identifies its checks, including security, for ready, Ship and Deploy.
CI and owner remarks remain gates.

## Exits

Conflicts, product/UX/scope decisions, unrelated dirty files or another writer's
head change: needs-human; Deploy owns merge approval. Missing tools/auth/context:
blocked. Red checks require a fix and another `gate.mjs ship`. Evidence
deadlines warn while Ship waits for a confirmed result. Write Russian results/decisions/certificate yourself (dispatched:
worker-contract Linear Writes).
