# Mono Handbook

Index map for `darkdepot/mono`: where skills, references, templates, product settings, and checks live. Each stage owns its own rules in `skills/<name>/SKILL.md` and `templates/`; this file is a short map, not a second copy of those rules.

## Workflow

Mono takes an idea from intake to a shipped PR using Linear as the source of truth (Projects, PRDs, Tech Specs, Issues, owner decisions) and GitHub for branches, PRs, reviews, CI, and merges.

- **Default execution model:** direct visible sessions in Linear Workbench ([places.md](references/places.md), [workbench.md](references/workbench.md)). One top-level session carries a new idea through framing, planning, and task slicing, then hands the ready package to the orchestrator session.
- **Stage order:** `mono:idea` → `mono:research` → `mono:discovery` → `mono:design` (when needed) → `mono:tech-evaluation` (when needed) → `mono:handoff` → `mono:delivery` → `mono:review` → `mono:qa` → `mono:deploy`.
- **Full lifecycle rules and statuses:** [references/lifecycle.md](references/lifecycle.md), [references/linear-links.md](references/linear-links.md), [references/landing.md](references/landing.md).

## Skills

Invoke pack skills with the plugin namespace (`/mono:<skill>`).

| Skill | Role and entry point |
| --- | --- |
| [mono:idea](skills/idea/SKILL.md) | Single entry point: frames raw ideas, chooses scope (decline, single task via [task.md](skills/idea/references/task.md), Project, or Initiative), and records owner consent |
| [mono:research](skills/research/SKILL.md) | Adaptive facts gathering (skip / short / deep with quarantined `web-scout`), Research document with recommendation |
| [mono:discovery](skills/discovery/SKILL.md) | Two-path product verification (clear short path ≤6k chars; full path with fresh code checks, 100% promise reconciliation, real cases, and blind critic with code), `design=` routing, and version-approved PRD |
| [mono:design](skills/design/SKILL.md) | Mockups in Paper, Wonder, or Figma, consented design memory, and PNG approval snapshots |
| [mono:tech-evaluation](skills/tech-evaluation/SKILL.md) | Technical choice checked on real cases, one-page summary, and short Tech Spec |
| [mono:handoff](skills/handoff/SKILL.md) | Reconciles approved inputs, slices goal-based Issues with T-shirt sizes (`XS`–`XL`), moves Project to `Ready`, records start, or repairs packages |
| [mono:review](skills/review/SKILL.md) | Independent read-only cross-family PR code review (`code`) and optional second opinion |
| [mono:delivery](skills/delivery/SKILL.md) | Unified worker skill: implements one approved Issue, proves criteria, and opens a draft PR with green GitHub CI |
| [mono:qa](skills/qa/SKILL.md) | Independent host verification on a clean copy with video and live evidence before merge |
| [mono:deploy](skills/deploy/SKILL.md) | One-command guarded merge, release proof, read-only production check, re-check + immediate rollback with full repair issue, and Linear closeout |
| [mono:orchestrator](skills/orchestrator/SKILL.md) | Product coordinator: runs visible project, worker, review, QA, and deploy sessions |

## Roles and Decisions

- **Owner vs autonomous decisions:** reversible engineering choices are made autonomously; product direction, money, external/production risk, and hard lines go to the owner ([references/owner-dialog.md](references/owner-dialog.md), [AGENTS.md](AGENTS.md#owner-policy)).
- **Model routing:** pack defaults live in [scripts/settings-defaults.json](scripts/settings-defaults.json) and policy in [references/model-policy.md](references/model-policy.md). Resolve any role with:

```bash
node scripts/agent-launch.mjs route --role <role> --config .agents/mono.config.json
```

- **Code review:** runs in a separate visible session on another model family (`mono:review code`), capped at 2 strict rounds + 1 `recheck-only` pass ([skills/review/references/code.md](skills/review/references/code.md)).
- **Independent helpers:** scout definitions sit in [agents/](agents/) and launch rules in [references/scout-launch.md](references/scout-launch.md) and [references/second-voice.md](references/second-voice.md).

## Owner Rules

Core owner policy is maintained in one place: [AGENTS.md](AGENTS.md#owner-policy).

- **Host-native baseline & no new gates:** rely on Codex, Antigravity, and Claude Code defaults; never layer new Mono-made restrictions or extra gates.
- **Speed first:** target ≤30 min from task start to `main` and avoid duplicate local full re-runs when GitHub CI already verified the same tree.
- **Bounded review:** block only on reachable breakage (user-visible failure, data loss, security hole); max 2 strict rounds + 1 `recheck-only`.
- **Hard lines & production safety:** never destroy user data, leak secrets, message third parties, or run test writes against production data/accounts/workspaces.
- **Human-facing output:** plain product language for the owner ([references/human-friendly-output.md](references/human-friendly-output.md), [references/writing.md](references/writing.md)); commits and PRs go out in the owner's git identity without agent attribution.

## Plugin Installation

Mono installs and updates with one command across Claude Code, Codex, Antigravity, and listed remote machines; product repositories keep only `.agents/mono.config.json`.

- **Install, update, rollback, and multi-host layout:** [references/install.md](references/install.md) (including [trying unreleased code](references/install.md#try-unreleased-code) and [Workbench role validation](references/install.md#workbench-role-validation))
- **Upgrade steps between releases:** [UPGRADING.md](UPGRADING.md)
- **Key commands:**

```bash
# Install or update Mono (one copy-pasteable command, no Node required; add --antigravity for Antigravity)
curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install

# Install a specific version or roll back offline from ~/.mono/releases/
bin/mono install <VERSION>
bin/mono rollback
```

## Project Config

Product settings live in `.agents/mono.config.json` (optional local choices overlay in `.agents/mono.choices.json`); unspecified fields fall back to [scripts/settings-defaults.json](scripts/settings-defaults.json).

- **Required fields:** `schemaVersion` (`1`), `projectName`, `linearTeam`, `languages` (`linear`, `repo`).
- **Common optional blocks:** `models.roles`, `design`, `qa`, `deploy`, `landing`, `orchestration`, `projectLabels`.
- **Key commands:**

```bash
# Create or validate product config (see references/install.md#project-config-contract)
bin/mono project-config --repo /path/to/product --write
bin/mono project-config --repo /path/to/product --check

# Print effective settings with their sources (pack / product / profile)
bin/mono settings show --repo /path/to/product
```

Schema and legacy-key compatibility live in [native/mono_settings/](native/mono_settings/) (with legacy JS helpers in [scripts/project-config.mjs](scripts/project-config.mjs) and [scripts/settings.mjs](scripts/settings.mjs)).

## Deploy targets

Post-merge delivery is configured under `deploy.targets` in `.agents/mono.config.json` and executed by [mono:deploy](skills/deploy/SKILL.md) via `scripts/deploy.mjs`.

- **Supported target kinds:** `pack`, `local`, `command`, `vercel`, `none` (validated by [scripts/deploy-config.mjs](scripts/deploy-config.mjs)).
- **Merge & release rules:** guarded merge on exact `HEAD`, read-only post-deploy check, immediate rollback on production failure, and changelog assembly from `changelog.d/<ISSUE-KEY>.md` ([references/landing.md](references/landing.md), `bin/mono changelog`).

## QA перед вливанием

Independent QA (`mono:qa`) verifies `risky` tasks (and explicit QA requests) on a clean isolated copy of the exact commit before merge, producing live evidence and MP4 recordings without ever writing to production data. For `risky` merges with `qa.beforeMerge !== false`, `scripts/deploy.mjs` requires `qa: { verdict: "passed", head, report }` (legacy `mono-qa certificate` reports remain readable).

- **Skill and platform recipes:** [skills/qa/SKILL.md](skills/qa/SKILL.md), [references/qa-recipes.md](references/qa-recipes.md) (`references/qa-recipes/{web,mobile,macos,terminal}.md`), [references/cloud-mac.md](references/cloud-mac.md).
- **Host utilities:** `bin/mono qa` (`polish-remarks`, `close-polish`), `scripts/orchestrator/qa.mjs` (`copy`, `clean`, `video`, `release-scope`, `design-snapshot`, `screen-compare`, `screen-items`, `screen-check`, `screen-accept`, `live-run`, `sleep-check`), `scripts/sim-seats.mjs`, `scripts/qa-screen.mjs`, `scripts/qa-sleep.mjs`.

## Documentation Map

| Area | Primary files |
| --- | --- |
| Lifecycle, links, landing | [lifecycle.md](references/lifecycle.md), [linear-links.md](references/linear-links.md), [landing.md](references/landing.md), [readiness-gates.md](references/readiness-gates.md) |
| Artifacts and templates | [artifact-rules.md](references/artifact-rules.md), [artifact-intake.md](references/artifact-intake.md), [brief.md](references/brief.md), [simplicity.md](references/simplicity.md), [templates/](templates/) (`project.md`, `prd.md`, `tech-spec.md`, `issue.md`, `pr-body.md`, `project-update.md`) |
| Dialogue and writing | [owner-dialog.md](references/owner-dialog.md), [writing.md](references/writing.md), [human-friendly-output.md](references/human-friendly-output.md) |
| Execution and repair | [worker-contract.md](references/worker-contract.md), [execution-quality.md](references/execution-quality.md) |
| Models, settings, install | [model-policy.md](references/model-policy.md), [install.md](references/install.md), [settings-check.md](references/settings-check.md), [project-labels.md](references/project-labels.md) |
| Orchestrator internals | [skills/orchestrator/references/](skills/orchestrator/references/) (`orchestration.md`, `stages.md`, `dispatch.md`, `delivery.md`), [orchestrators-talk.md](references/orchestrators-talk.md) |
| Native Blood CLI (`bin/mono`) | [native/AGENTS.md](native/AGENTS.md), [native/mono_cli/](native/mono_cli/) |
| Wiki & release history | [docs/README.md](docs/README.md), [UPGRADING.md](UPGRADING.md), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md) |

### Key runtime scripts

- **PR & merge:** `bin/mono ship` (`body`, `ready`, `decide`, `mention`), `scripts/pr-checks.mjs`, `scripts/deploy.mjs`, `scripts/orchestrator/landing-guard.mjs`
- **Releases & install:** `bin/mono install`, `bin/mono rollback`, `bin/mono compact-hint`, `scripts/pack-update.mjs` (temporary shim), `scripts/pack-release.mjs`, `scripts/pack-releases.mjs`, `scripts/host-verification.mjs`, `bin/mono changelog`
- **Settings & routing:** `bin/mono project-config`, `bin/mono settings check|choose|greptile|role|show`, `scripts/settings-check.mjs` (old-shape rewrite), `scripts/model-profiles.mjs`, `scripts/agent-launch.mjs`
- **Checks & diagnostics:** `bin/mono validate-workflow`, `bin/mono validate-plugin`, `bin/mono read-budget`, `bin/mono docs-check`, `bin/mono skills` (`catalog`, `select`, `trace`, `probe`, `report`), `scripts/verify.mjs`

## Validation

Run focused checks locally while editing; GitHub Actions ([validate.yml](.github/workflows/validate.yml)) runs the full sharded suite on every PR and push to `main`.

```bash
# Fast structural check (manifests, live file links, .agents/mono.config.json, skill frontmatter)
bin/mono validate-workflow
bin/mono validate-plugin

# Diagnostic skill read-size report
bin/mono read-budget

# Focused unit tests
node --test scripts/validate-workflow.test.mjs scripts/project-config.test.mjs

# Native Blood CLI checks (when touching native/ or bin/mono)
(cd native && blood check && blood test && blood lint)
node --test scripts/mono-settings-parity.test.mjs scripts/mono-skills-parity.test.mjs

# Wiki check (run when updating docs/ or syncing the wiki)
bin/mono docs-check

# Full local verification (serial with MONO_VERIFY_JOBS=1; supports --report / --rerun-failed)
node scripts/verify.mjs
```
