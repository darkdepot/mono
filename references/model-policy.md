# Model Policy

Validate routes before commands/dispatches/certificates.
Link `role:<role>` to `#roles`; report values. Source:
`scripts/settings-defaults.json`. Each selectable role has a pack model and effort
for Claude and GPT. The table shows the default routes.

## Roles

| Role | Model id | Reasoning effort | Applies to | Decided by |
| --- | --- | --- | --- | --- |
| `orchestrator` | `session-selected` | n/a | Unconstrained model/effort. | Owner. |
| `second-voice` | `gpt-6.2-astra` | `high` | Default from Claude Code. Codex defaults to the Claude route. | Owner. |
| `second-voice-alt` | `claude-opus-5-5` | `high` | Legacy Claude name for Second Voice. | Owner. |
| `worker-default` | `gpt-6.2-sol` | `high` | Default worker. | Owner. |
| `worker-complex` | `gpt-6.2-sol` | `xhigh` | Complex worker. Requires a dispatch reason. | Owner. |
| `worker-claude` | `claude-opus-5-5` | `high` | Legacy Claude worker route for dispatch and old configs. | Owner. |
| `idea-helper` | claude-code: `claude-opus-5-5`; codex: `gpt-6.2-sol` | `high` | Read-only idea facts. | Owner. |
| `scout` | claude-code: `sonnet`; codex: `gpt-6-luna` | claude-code: `medium`; codex: `high` | Read-only scouts. | Owner. |
| `qa` | `claude-opus-5-5` | `high` | Independent QA; overridable. | Owner. |
| `code-review` | `gpt-6.1-sol` | `high` | Round reviewer. | Owner. |
| `code-review-checker` | `claude-opus-5-5` | `high` | Finding checker. | Owner. |
| `autoreview` | `claude-opus-5-5` | tiny: `low`; standard: `medium`; deep: `high`; risky: `high`; riskyCritical: `xhigh` | Legacy pins/configs; never runs. | Owner. |
| `stage-idea` | `claude-opus-5-5` | `high` | Idea model default. | Owner. |
| `stage-research` | `claude-opus-5-5` | `high` | Research model default. | Owner. |
| `stage-discovery` | `claude-opus-5-5` | `high` | Discovery model default. | Owner. |
| `stage-design` | `claude-opus-5-5` | `high` | Design model default. | Owner. |
| `stage-tech-evaluation` | `claude-opus-5-5` | `high` | Tech Evaluation model default. | Owner. |
| `stage-handoff` | `claude-opus-5-5` | `high` | Handoff model default. | Owner. |

`idea-helper`/`scout`: `resolveRole` takes actual `host: "claude-code"|"codex"` (default codex). Stages use `scout`;
`idea-helper` stays for configs; Claude scouts require the short alias.

## Reviewer and producer

`models.pairingAccepted` decides nothing. `code-review`, `code-review-checker`:
native, different families, checked before launch. Same-family worker/reviewer:
allowed, reported (`sameFamilyReview`).

## Product overrides

`models.roles` in the product config overrides a role route (engine|transport,
model, effort|effortByRisk, provider); omissions inherit, unknown fields/secrets fail
(HANDBOOK Project Config). `model`: a name (product-pinned)
or `gpt-latest`|`claude-latest` (the pack's model for that role; pins get the name).
An explicit family uses that family's pack effort unless the product sets one.
The orchestrator uses its Claude Code session. The settings view shows the stage
defaults for both hosts. Saving a stage choice and launching a stage from it
require the next settings and launch changes.

Existing `worker-claude` and `second-voice-alt` values supply the Claude model for
`worker-default` and `second-voice` respectively when the canonical role has no
model choice and resolves to Claude. Use canonical names for new choices.
`autoreview` still reads existing Claude, Codex, Kimi and Pi routes.
Worker dispatch still uses `worker-default` or `worker-complex` for codex-cli
and `worker-claude` for claude-cli (native subscription, own Linear server).

Before registration: Codex model/effort in `codex debug models --bundled`, Claude
in `models.claudeModels`; refusal spends no attempt. Claude Code refusing it at
first run: `cause=model`.

## Audience profile

`workerAudience`: redundancy only; suitability unmeasured.

## Application boundary

`resolveRole(role, config)`: defaults → override. Launch from immutable BASE (with
its choices file); pin `modelRoutes{base,configDigest,roles}` (launch role, `code-review`,
`code-review-checker`; legacy `autoreview` pins valid) in dispatch/request/registry.
Resume and review keep pins and the attempt's `packRoot`; edits reach new launches only.
[Pack compatibility](install.md#compatibility).

## Orchestrator self-check

Report «Модель оркестратора: <модель запуска> | не удалось определить» at start
from authoritative launch data; no verdict. Launch ignores `session-selected`.

The settings resolver defaults `second-voice` to the opposite family of its host.
An explicit route works on either host and requires a native provider. A legacy
named GPT route without an engine keeps its historical family. The launch recipes
still follow [Orchestration Stages](orchestration-stages.md).
Unknown session family never waives review.

## Launch evidence

Policy/launch/served identity differ; Codex cannot prove served model.

Rerun the [GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md)
before release.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
