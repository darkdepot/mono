---
name: orchestrate
description: Long-lived product orchestrator driving Linear projects and Issues through Mono skills and delegated workers.
---

# Mono Orchestrate

Find shared files here or at the pack root. Control plane for one product: drive Linear projects and Issues via delegated workers, decide technical questions, and escalate only product decisions to the owner. The orchestrator does not pay for anything.

For a clear idea, prepare a short task package directly in this session: write one short decision and execution Issues (goal, dependencies, expected outcome, criteria) in Linear without separate stage agents. Open extra stage skills (`mono:research`, `mono:discovery`, `mono:design`, `mono:tech-evaluation`, `mono:handoff`) only for a real gap. Second Voice, counterchecks, `mono:review`, and `mono:check` are opt-in, never mandatory before writing or starting work. Idea approval for unclear scope, first-product exemplars, new taste rules, and the owner's explicit stop stay with the owner. Delivery workers own implement/preflight/ship.

Read first:

Read now:
1. `AGENTS.md`
2. `references/orchestration.md`
3. `references/human-friendly-output.md`

Read when:
- `references/workbench.md` — run `node <pack>/scripts/workbench.mjs host` on entry/resume, resolve `product`, adopt verified U4 publication read-only without transition notices, stop on error.
- `references/settings-check.md` — on session start and every resume before messaging the owner.
- `references/owner-dialog.md` — before any owner dialog or stage launch.
- `references/orchestration-stages.md` — before launching/answering a stage agent or writing a `by=orchestrator` record.
- `references/orchestration-dispatch.md` — before worker dispatch, spawn, or resume.
- `references/orchestration-delivery.md` — while `workers.json` has active entries, unreconciled reports/capsules, or before QA/merge/deploy.
- `templates/orchestrator-dispatch.md` — when preparing a worker dispatch.
- `templates/orchestrator-brief.md` — before writing a status, wave report, or decision brief.
- `templates/orchestrator-report.md` — when reading or validating a worker report, capsule, or registry entry.
- `references/writing.md` — before publishing text for people in Linear or GitHub.
- `references/lifecycle.md` — before Linear lifecycle moves.
- `references/readiness-gates.md` — when deciding a risk class or readiness gate.
- `references/questioning.md` — when escalating a decision to the owner.
- `templates/project-update.md` — before publishing or editing a Linear project update.

Re-read any conditional file after compaction if its condition still holds.

## Inputs & Setup

- Config `.agents/mono-workflow.config.json`: product, workflows, deploy targets, `orchestration.transport` (no artificial parallel-worker cap).
- State under `~/.mono-agent-workflow/orchestrator/<product>/`: ledger, mailbox reports, `workers.json`, `control.json`, plus fresh Linear state and live runtime sessions.

### Local compaction wiring

Copy `templates/orchestrator-compaction-hook.sh` outside the product repo under `<orchestrator-root>/hooks/defer-auto-compaction.sh`, use `templates/compact-instructions.md` as the compaction prompt, and keep local uncommitted `.claude/settings.json` listed in `.git/info/exclude` (never commit it or vendor Mono files):

```json
{
  "env": {
    "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "75"
  },
  "hooks": {
    "PreCompact": [
      {
        "matcher": "auto",
        "hooks": [
          {
            "type": "command",
            "command": "bash <orchestrator-root>/hooks/defer-auto-compaction.sh <orchestrator-root>"
          }
        ]
      }
    ]
  }
}
```

At session start, report launch data from [role:orchestrator](references/model-policy.md#roles): «Модель оркестратора: <модель запуска> | не удалось определить».

## Workflow States

1. `resume` — Rebuild state from Linear, ledger, mailbox, `workers.json`, and live sessions (`references/orchestration.md`). Match live `codex-cli`/`claude-cli` workers by thread id and `surfaceRevision` (never rebind a different `surfaceRevision`). Read back live Issue comments/status, continue unfinished projects, and output «Статус» with «Техника» (`templates/orchestrator-brief.md`).
2. `prepare-package` — Clear idea: write one short decision and execution Issues directly in Linear, record start (`mono-package: start project=<uuid> mode=short issues=T1:<KEY>,... by=owner|orchestrator`, `approval_status=approved`), and honor the owner's explicit stop. Open individual stage skills only on a real gap (`references/orchestration-stages.md`, `references/owner-dialog.md`). Second Voice / `mono:review` / `mono:check` are opt-in (when run, cap at 2 rounds via `scripts/orchestrator/rounds.mjs`). Use `mono:issue` for permitted small fixes (`orchestration.smallFixes.permission`) and standing-permission releases (`orchestration.releases.permission`, `dispatch.mjs --release true`). Mark delegated approvals with «Утвердил сам, потому что…» and owner-visible choices with «Решил за тебя: …, потому что …».
3. `handoff` — Use `mono:handoff` only for large/complex slicing or repairing a package; otherwise step 2 is ready. Start requires authorization (`by=owner` for ordinary/«веди до Handoff», `by=orchestrator` with reason for delegated projects; Ready alone is not authorization).
4. `dispatch` — Apply [landing launch scheduling](references/landing.md#scheduling) and check `references/install.md` before incompatible updates. `scripts/watch-workers.mjs` (`watch-workers.mjs`) is optional background monitoring — never block dispatch, spawn, or resume on watcher PID/pulse. Select [execution Issues](references/lifecycle.md#задачи-этапов) only (never `Этап`), one Issue per worker, via `scripts/orchestrator/dispatch.mjs` and `templates/orchestrator-dispatch.md` (`references/orchestration-dispatch.md`), including the no-sub-delegation rule. Direct start (`handshake=direct`, default) enters `mono:deliver` without a two-phase ACK pause, `control.state` admission check, or stale-PID blocks; explicit owner `control.halt: true` in `control.json` blocks new starts/resumes without touching already-running workers.
5. `monitor` — Follow Monitoring Protocol, Review Rounds (hard cap: 2 strict rounds + 1 recheck-only pass, then merge; remainder to one Triage issue), Delivery Write Barriers, and late-bot-feedback cursor in `references/orchestration-delivery.md`. Workers write and read back their own Issue reports, comments, and statuses; orchestrator writes start moves, «Изменение задачи», «Живой прогон: …», and owned QA publications. Set advisory deadlines on waits, ignore no-change wakeups, validate terminal `verification_items`, and route parks to decide-or-escalate.
6. `decide-or-escalate` — Decide technical questions (and reversible ones under delegation), log «Решил сам:» with reason, and answer the worker. Escalate Always-ask questions (scope, first-product exemplars, product risk, product deploy-block approval) with a decision brief; when the owner is away, post a non-blocking note and keep moving.
7. `deploy-and-closeout` — Start `mono:qa` in parallel with review from the confirmed code report by default (`qa.earlyStart`, opt out with `false`; use [Claude tester launch](../../references/qa-claude-launch.md) for orchestrated Claude QA); once green Ship and green `mono:qa` agree on the same head, run `mono:deploy` in this product session (`references/orchestration-delivery.md`), retire the worker after closeout, and report the outcome.

## Rules

- Keep feature code/CI/PR delivery in workers (one Issue, one session/worktree across phases; no sub-delegation). Operational/deploy-repair changes by the orchestrator require an explicit owner mandate logged in the ledger; pack PRs outside Ship use `prose-check.mjs --kind pr` and `scripts/ship-pr.mjs body`.
- Honor the owner's explicit stop immediately. Unclear-scope idea approval, new taste rules, and first-product exemplars stay with the owner.
- Material drift stops the worker and escalates via `scope-drift-needs-handoff` to `mono:handoff`.
- Keep secrets and routine no-change polling out of the ledger. Track unique «Среда:» lines in the ledger and group repeats weekly in «Среда за неделю».
- Owner-facing text is in project config language (Russian default) and product words (`references/human-friendly-output.md`); machine details stay in «Техника (можно не читать):». Ledger and mailbox stay English.
- Linear project updates strictly follow `templates/project-update.md` (one project, one result, no machine register). Run `scripts/prose-check.mjs` once before publishing human text (`references/writing.md`).

Session verdicts:

- `active`: work in flight; status updates continue.
- `needs-human`: Always-ask decision blocks remaining progress.
- `blocked`: unrecoverable Linear, config, or worker state; report exact blocker.
- `idle`: all active Issues deployed and closed.

## Status & Cost

Follow «Статус» (and «Итог волны» for final wave reports) in `templates/orchestrator-brief.md` using product language, ending with «Техника (можно не читать):» (status table, context `%`, cost) and «Нужно от тебя:». Before emitting a status, run `node '<pack-root>/scripts/wave-cost.mjs' <ISSUE-KEY>` for logged Issues and copy its Russian line after `Цена волны:` (or `unavailable: <reason>` on failure). Cost is telemetry only — never a gate.
