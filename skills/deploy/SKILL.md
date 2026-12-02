---
name: deploy
description: Use after green mono:ship, or when asked «выкати» / «выпусти», to merge, prove delivery, check production, roll back and close out.
---

# Mono Deploy

Use product instructions already loaded.
Run in the product's session, owner or orchestrator. Never in a delivery worker.
Session owns Linear writes; scripts decide from facts.
No messages to people, live sends, production data writes or new bypass secrets.

Read first:

Read now:
- `references/output.md` — exact owner lines and Issue closeout.
- `references/project-update.md` — when delivery earns a project update.

Read when:
- `references/web.md` — affected vercel target.
- `references/local.md` — affected local target.
- `references/pack.md` — pack target or release.

## Run

1. Recover green Ship for current head; changed head returns to mono:ship.
   Before issue-only merge, reread live Issue/marker/label; verify its whole-body
   fingerprint against approval (../../references/issue-only-lane.md); changed or
   revoked approval: stop.
   Each product session writes its block with owner yes; Mono only reads others'
   blocks and may use delegated package approval/reason.
   No block: same merge gates, close unverified; invalid block refuses. Ignore
   legacy workflows.deploy / deployApproval.
2. Request JSON outside checkout: absolute root/config/worktree, repo, issue, head,
   certificate (full text), workerAttempt (registry attempt number) for an Issue in
   attempts.json; root is existing product state root. Run
   `node <pack-root>/scripts/deploy.mjs merge --request <file>`; merge waits up to
   8 min for the main check; `waiting-validation`: repeat the same call.
   Night: afk:true; destructive
   migration or web without fresh signed-in browser mark waits, no outcome.
3. Follow affected target references. Commands merge, prove, local, check, rollback,
   return, outcome use same request plus target index. Inspect returned JSON;
   an acknowledgement is not proof.
   Affected none: check surface none, scenario, id = merge, observed version (+release
   if stated). Verified only if observed is merge or tagged release; else «не проверено: <reason>».
4. outcome closes/read-backs supported categories, worst first. No targets: note,
   no outcome. No block: unverified with reason. Stop: no outcome, run open, other
   PRs wait. Keep state.
5. Closeout per output.md (ungated polish: close after `close-polish`); create/read
   back returned followup Issues. Repair gets Прод на откате; unverified closed Issue gets Не проверено. Resolve labels at
   first use. One recorded repair only while rolled back; no second failed repair
   at night; bind repairIssue via rollback, even on a closed run. Orchestrator
   retires the worker after closeout. No new registry.
6. Show exact owner lines.
