---
name: session-audit
description: Weekly audit of Mono sessions in the mono repository. Use when the owner says «разбери сессии». Maps real Mono sessions since the last pass, inspects signals and a random sample, checks findings against source, writes one weekly report and up to five Triage issues without quotes, and prints the summary. Project skill, not part of the pack.
---

# Session audit

Project skill of the mono repository, run in Claude Code in a mono checkout. Scripts count and read; this session judges. Host and pack files are read-only; all writes stay inside the data root. No script calls Linear.

Read when:
- `references/formats.md` — data root files, `collect` load-matching rules, `map.json`, `extract`, `cost`, and `measure` details.
- `references/weekly-pass.md` — step-by-step protocol for the 12-step weekly pass, finding schema, Linear reconciliation, and commit rules.
- `references/opening-brief.md` — brief for subagents opening signals and random sample sessions.

## Commands

```bash
node .claude/skills/session-audit/scripts/session-audit.mjs collect --session ${CLAUDE_SESSION_ID}
node .claude/skills/session-audit/scripts/session-audit.mjs extract <session id> --session ${CLAUDE_SESSION_ID} [--from <event|ISO>] [--to <event|ISO>]
node .claude/skills/session-audit/scripts/session-audit.mjs cost --pass <pass uuid>
node .claude/skills/session-audit/scripts/session-audit.mjs cost <session id>...
node .claude/skills/session-audit/scripts/session-audit.mjs measure --product <name> --from <UTC date|ISO> --to <UTC date|ISO> [--repo <owner/repo>] [--compare]
```

Weekly pass commands (`signals`, `opened`, `check`, `confirm`, `candidates`, `register`, `select`, `plan`, `op`, `commit`, `summary`) all take `--session ${CLAUDE_SESSION_ID}`; input files must sit inside `<data root>/runs/<pass uuid>/` (e.g. `inbox/`). Output is JSON on stdout; refusals write JSON on stderr with non-zero exit (`2`: stop with reason, `3`: pass/lock belongs to another session).

## Hard Rules

- **Data root:** `SESSION_AUDIT_HOME`, else `<MONO_WORKFLOW_STATE_ROOT or ~/.mono-agent-workflow>/orchestrator/mono-agent-workflow/session-audit/`. Scripts refuse any root inside a git checkout, mono repo, or pack install dir, and refuse symlinks, `..`, or hard-linked targets.
- **Lock & ownership:** Never work around an exit 2/3 refusal. Run pass commands one at a time (subagents only read chunk files and write inbox JSON). Never pass `--take-over` on your own — tell the owner and run `collect --take-over` only after their explicit words «забери проход».
- **Linear safety:** Never publish quotes (8+ consecutive digest words or any stored quote), non-pointer local paths, foreign team keys, credentials, or non-Linear/non-mono links (`plan` refuses them). Execute `op sent <key>` and the exact MCP call back-to-back, one operation at a time; on error/timeout run `op lost <key>` and reconcile instead of recreating. Only run `op resume <key> --owner-said` after the owner confirms the object is absent in Linear.
- **Unknown record kinds:** If `collect` stops on an unknown session record kind, inspect the record before adding it to `config.json`.

## Weekly Pass Overview

Follow `references/weekly-pass.md` in order:

1. `collect` — stop if `nothingNew: true`; resume an unfinished pass of this session.
2. Read mandatory layer via subagents (`map.sources.ledger` + owner lines of top-level `owner`/`orchestrator` extracts) and save interventions to `runs/<uuid>/inbox/extra.json`.
3. `signals --extra <file>` — rank mechanical + owner signals by cost and pick 3 seeded random sessions.
4. Open the 3 random sessions and signals in order (one subagent each with `references/opening-brief.md`, chunks, tag `SKILL.md`/refs, and `candidates`), calling `opened` after each until `budget.exhausted`.
5. `check <file>` on each subagent finding file from `runs/<uuid>/inbox/`.
6. Read existing Linear issues referenced by `sameAs` (`RetrieveEntities`) into `inbox/linear.json`, then run `register --linear <file>`.
7. `select` — pick up to 5 Triage issues from confirmed recurring/high-cost pack findings still present in the latest release.
8. `plan` — build sanitized `plan.json` (requires `reportTeam`/`projectId` and `triageTeam` in `<data root>/config.json`).
9. Apply `plan.json` sequentially via `op next` → `op sent` → verbatim MCP call → read-back → `op confirm` (or `op lost` + `op reconcile`).
10. `summary` — if findings await owner confirmation («От тебя»), ask the owner, run `confirm <id> --yes|--no`, then re-run `register`, `select`, `plan`, and apply new ops.
11. `commit` — once every planned op is confirmed, update registry/queue/boundary and present `summary.text` to the owner in Russian product language.
