# Pack

Ordinary pack PR: outcome «влито, ждёт выпуска»; Issue Done on merge. A registered
attempt's pending-install record stays open and does not block retirement.

Release PR: before the tag, run `mono:qa` on the release PR head. After
merge and tag, install per `<pack-root>/references/install.md`, then pass to THIS
release PR's run `packResult`
`{"outcome":"installed","places":[{"place":"<profile>","expected":"<VERSION>","actual":"<VERSION>","verified":true}]}`:
one place per Claude Code profile and Codex; expected tag version, actual cached;
verified only when cache equals the tag tree and a fresh session loaded it. Then «выкатили и проверили»; the tag must contain
this merge. A place that does not match: send `stopped` with the place and
reason; no outcome, run stays open. `rolled-back` means «откатили».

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
