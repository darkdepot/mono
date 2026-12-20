# Pack

Ordinary pack PR: outcome «влито, ждёт выпуска»; Issue Done on merge. A registered
attempt's pending-install record stays open and does not block retirement.

Release PR: [Claude launch](../../../references/qa-claude-launch.md) or
[`qa.mjs launch-gpt`](../../../references/qa-gpt-launch.md). When
`releaseVerification` is active (tag or prior release), run
`scripts/pack-release.mjs` (`verify`, `publish`). Install from the verified
tag per `references/install.md`, starting with admission.
Pass full `packResult` after cache and fresh-run checks
for all Claude profiles and Codex. Mono needs Workbench profiles,
private checks and read-back per Plugin Updates. Tag contains this merge. Then «выкатили и проверили».
A refusal or mismatch yields `stopped` with reason; the run stays open.
`rolled-back` means «откатили».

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
