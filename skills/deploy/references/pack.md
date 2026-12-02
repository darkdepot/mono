# Pack

Ordinary pack PR: outcome «влито, ждёт выпуска»; Issue Done on merge. A registered
attempt's pending-install record stays open and does not block retirement.

Release: a separate approved PR assembles changelog, version, plugin manifests
and upgrade steps. Before the tag, run `mono:qa` on the release PR head. After
merge and tag, install per `<pack-root>/references/install.md`, then pass to THIS
release PR's run `packResult`
`{"outcome":"installed","places":[{"place":"<profile>","expected":"<VERSION>","actual":"<VERSION>","verified":true}]}`:
one place per Claude Code profile and Codex; expected tag version, actual cached;
verified only when cache equals the tag tree and a fresh session loaded it. Then «выкатили и проверили»; the tag must contain
this merge. A place that does not match: send `stopped` with the place and
reason; no outcome, run stays open. `rolled-back` means «откатили».
