---
name: deploy
description: Use after green mono:ship, or when asked «выкати» / «выпусти», to merge, prove delivery, check production, roll back and close out.
---

# Mono Deploy

Run in the product's owner or orchestrator session (never in a delivery worker). Session owns Linear writes; scripts decide from facts.
Hard lines: no messages to people, live sends, production data writes, or new bypass secrets.

Read first:

Read now:
- `references/output.md` — exact owner lines and Issue closeout.
- `references/project-update.md` — when delivery earns a project update.

Read when:
- `references/web.md` — affected vercel target.
- `references/local.md` — affected local target.
- `references/pack.md` — pack target or release.

## Run

1. Verify green Ship for current `head` (changed `head` -> `mono:ship`). Before issue-only merge, reread live Issue/marker/label and verify whole-body fingerprint against approval (../../references/issue-only-lane.md); changed or revoked stops. Each product session writes or edits its deploy config block only with the owner's yes; Mono only reads others' blocks and may use delegated package approval/reason. Ignore legacy workflows.deploy / deployApproval. No deploy block: same merge gates, close unverified; invalid block refuses.
2. Put request JSON outside checkout (`root`, `config`, `worktree`, `repo`, `issue`, `head`, `pr` or `prReport` from green Ship (legacy: full `certificate`), `workerAttempt` when in `attempts.json`) and run `node <pack-root>/scripts/deploy.mjs merge --request <file>` (`waiting-validation`: repeat). At night set `afk: true` (destructive migration or stale browser session waits without outcome).
3. Follow affected target refs with the same request + target index (`prove`, `local`, `check`, `rollback`, `return`, `outcome`); inspect returned JSON (ack != proof). If affected is `none`, observed version must match merge/tagged release, else «не проверено: <reason>».
4. Run `outcome` (worst-first), close out per output.md (`close-polish` for ungated polish), create/read back followups (`Прод на откате` for repair, `Не проверено` for unverified close; max one repair while rolled back, bind `repairIssue` via `rollback`). Retire worker after closeout; show exact owner lines.
