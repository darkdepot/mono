# AGENTS.md

Mono (`darkdepot/mono`): skills and scripts taking ideas to shipped PRs via Linear and GitHub.

## Owner Policy

- **Host-native baseline:** Codex, Antigravity, and Claude Code set the limits. Mono adds no restrictions for workers, roles, stages, or orchestrator; remove existing Mono-made ones when touched — self-made walls break work and end up deleted.
- **No new gates:** Never propose a new gate, refusal, admission check, lock, narrower allowlist, mandatory step, extra review round, or "stricter" variant; a reviewer suggestion for one is a follow-up note, not a blocker — stacked gates cause multi-hour churn.
- **Speed first:** Targets: task start→`main` ≤30 min (1 h max), idea→package ≤30 min, 50 PR/day, release verify ≤3 min. Skip host re-runs when green GitHub CI already checked the same tree — duplicate runs waste hours.
- **Generous timeouts:** Give every time limit wide headroom; a check failing on its own timeout is a bug in the check — tight caps kill live work under load.
- **Bounded review:** Max 2 strict rounds, then recheck-only, then merge. Block only on reachable breakage (user-visible failure, data loss, security hole); note the rest — hypotheticals cause loops.
- **Delete over add:** Prefer deleting code and prose over adding; fix a false refusal by removing it, not layering another check — defensive layers multiply flakes.
- **Hard lines only:** Never destroy user data, close owner apps (e.g. ChatGPT), disable OS protection, leak secrets, or message anyone except the owner — irreversible or external harms.
- **No test writes on production:** Never test writes on production data, accounts, or live workspaces (create, edit, delete, or send nothing, even if reverted immediately); test writes only on test environments/accounts (a separate test workspace for Linear), use read-only checks on production, and verify targets are test before the first write — if unsure, do not write and mark the item «не проверено» with a reason (ordinary commissioned work like real Linear tracking or an approved deploy is not a test).

## Don't

- **Tighten tool/field allowlists:** PR #714 (`MONO-1068`) took 12 h / 8 rounds on over-strict Linear limits later removed; 17 restriction issues (`MONO-664`, `855`, `965`–`967`, `1041`, `1050`–`1052`, etc.) were canceled on 22.12.2026.
- **Re-run full host verify after green CI:** v0.75.9 release verify took ~16 min/run and failed 5× on host flakes before override (`MONO-1073`).
- **Set tight wall-clock limits:** 500 ms test caps and 1–8 s `codesign`/`lsof`/journal hooks caused 44+ verify timeouts (~30 h lost) and 42 hook refusals in 14 d (PR #684, #686, #717).
- **Let one refusal poison a stage:** Workbench `replay()` turned a transient hook/read error into a permanent lock, losing 13+ min (`P-MONO-423`, `MONO-1076`).
- **Block on stale PIDs or global locks:** 0.75.8/0.75.9 installs stalled on 7 and 13 retired holders with reused PIDs (`MONO-1074`); an O(N×M) scan under `launch.lock` froze dispatch 20–40 min (PR #706).
- **Churn review on hypotheticals:** PR #592 died on non-safety gaps; PR #714 hit 8 rounds on hypothetical bypasses (`MONO-1027`, `MONO-1075`).

## Source Of Truth

- **Linear** holds Projects, PRDs, Tech Specs, Issues, approvals; **GitHub** holds branches, PRs, reviews, CI, merge history.
- **Language:** All pack skills (`scripts/russian-stages.mjs`), `references/owner-dialog.md`, Linear artifacts/templates/examples are Russian; shared references and machine tokens stay English until translated.
- **Product repos** carry only `.agents/mono.config.json`; install via GitHub marketplace ([Installation](references/install.md)).

## Change Discipline

- Open a Linear Issue first; add `changelog.d/<ISSUE-KEY>.md` (one bullet ending `(<ISSUE-KEY>)`; [Landing](references/landing.md#сборка-changelog)). This applies to internal agents; external contributors go through GitHub Issues and PRs ([CONTRIBUTING.md](CONTRIBUTING.md)).
- Edit [HANDBOOK.md](HANDBOOK.md) only when behavior it describes changes. Keep `README.md` short for people (no release/task notes); release upgrades go in [UPGRADING.md](UPGRADING.md).
- Commits and PRs go out in the owner's name: author from their git settings, no agent signatures or co-authorship.
- Keep examples free of personal data and names of unrelated products; tools Mono works with (Linear, GitHub, Claude Code, Codex, and others) can be named as usual.

## Validation

- Fast: `node --test scripts/<target>.test.mjs`, `node scripts/validate-workflow.mjs --fast` (bare auto-picks fast for doc-only diffs, runs parallel shards otherwise; `--full` runs all fixtures), `node scripts/read-budget.mjs`, `node scripts/docs-check.mjs`.
- Full local: `node scripts/verify.mjs` (`MONO_VERIFY_JOBS=1` serial; `--report` / `--rerun-failed`; [Validation](HANDBOOK.md#validation)).

### Fixture Coupling

`scripts/validate-workflow.mjs` validates structure and scratch fixtures so prose stays free to reword: put required literals in `MACHINE_TOKENS` (never pin sentences), keep the four `references/contracts/` SHA-256 fingerprints unless explicitly changing a contract, and record removed pins + replacements in the PR.

## Native Binary (`native/`)

The Blood `0.0.30` workspace (`mono_posix` + `mono_cli`) lives under `native/`.
Its coding laws, UTF-8 rules, FFI isolation (`mono_posix` only), and `blood check`/`test`/`lint` commands are in `native/AGENTS.md`.

## Deeper Docs

[HANDBOOK.md](HANDBOOK.md) ([Skills](HANDBOOK.md#skills), [Documentation Map](HANDBOOK.md#documentation-map)), `references/contracts/`, `templates/`, `skills/<name>/SKILL.md`.
