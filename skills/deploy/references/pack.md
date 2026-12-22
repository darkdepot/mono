# Pack

Ordinary pack PR: outcome «влито, ждёт выпуска»; Issue Done on merge. A registered
attempt's pending-install record stays open and does not block retirement.

Release PR: [Claude launch](../../../references/qa-claude-launch.md) or
[`qa.mjs launch-gpt`](../../../references/qa-gpt-launch.md). When
`releaseVerification` is active, run `scripts/pack-release.mjs` (`verify`, `publish`).
Update via `scripts/pack-update.mjs enqueue` per `references/install.md` (background launchd; Codex deferred while ChatGPT runs).
Pass full `packResult` after cache/fresh checks for Claude profiles and Codex.
Mono checks Workbench profiles, private checks, Plugin Updates, tag merge -> «выкатили и проверили».
On `waiting`/`collecting` (`open: true`), repeat `outcome`, do not close.
Refusal/mismatch -> `stopped` (open); `rolled-back` -> «откатили».

## Release closeout

If the release PR's `outcome` returns `projectUpdateAllowed: true`, run in the
verified `v<VERSION>` checkout:

```bash
node scripts/changelog-assemble.mjs --worktree . --config .agents/mono-workflow.config.json --issues <VERSION>
```

Use the [feed rules](project-update.md) for each key in `issues` except the
release Issue. Read every page of that feed. Match the exact Issue key in the last
line of an update (link or chip). A match gives «уже был». Otherwise publish and
read back an ordinary «Выкладка». Skip project completion and its title prefix.

Write a new closeout comment on the release Issue on every run. List each Issue
as «опубликован» or «уже был» with the link, or «не опубликован» with its reason.
Record command failure there. Continue after individual failures. Keep the outcome.
