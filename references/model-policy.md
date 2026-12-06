# Model Policy

Routes come from `scripts/settings-defaults.json`. Link roles to `#roles`.

## Roles

| Role | Model id | Reasoning effort | Applies to | Decided by |
| --- | --- | --- | --- | --- |
| `orchestrator` | `session-selected` | n/a | Unconstrained model/effort. | Owner. |
| `second-voice` | `gpt-6.2-astra` | `high` | Second Voice | Owner. |
| `second-voice-alt` | `claude-opus-5-5` | `high` | Legacy Claude voice | Owner. |
| `worker-default` | `gpt-6.2-sol` | `high` | Worker | Owner. |
| `worker-complex` | `gpt-6.2-sol` | `xhigh` | Complex worker | Owner. |
| `worker-claude` | `claude-opus-5-5` | `high` | Legacy Claude worker | Owner. |
| `idea-helper` | claude-code: `claude-opus-5-5`; codex: `gpt-6.2-sol` | `high` | Read-only idea facts. | Owner. |
| `scout` | claude-code: `sonnet`; codex: `gpt-6-luna` | claude-code: `medium`; codex: `high` | Read-only scouts. | Owner. |
| `qa` | `claude-opus-5-5` | `high` | Independent QA; overridable. | Owner. |
| `code-review` | `gpt-6.1-sol` | `high` | Round reviewer. | Owner. |
| `code-review-checker` | `claude-opus-5-5` | `high` | Finding checker. | Owner. |
| `autoreview` | `claude-opus-5-5` | tiny: `low`; standard: `medium`; deep: `high`; risky: `high`; riskyCritical: `xhigh` | Legacy pins/configs; never runs. | Owner. |
| `stage-idea` | `claude-opus-5-5` | `high` | Idea | Owner. |
| `stage-research` | `claude-opus-5-5` | `high` | Research | Owner. |
| `stage-discovery` | `claude-opus-5-5` | `high` | Discovery | Owner. |
| `stage-design` | `claude-opus-5-5` | `high` | Design | Owner. |
| `stage-tech-evaluation` | `claude-opus-5-5` | `high` | Tech Evaluation | Owner. |
| `stage-handoff` | `claude-opus-5-5` | `high` | Handoff | Owner. |

`idea-helper` and `scout` default to the host. See [stage and scout launches](scout-launch.md).
Scout evidence rejects tool errors in the selected Codex turn or the Claude session. A direct MCP or web call still awaiting a result at the end of the selected Codex turn also stops the scout.

## Reviewer and producer

`models.pairingAccepted` decides nothing. `code-review`, `code-review-checker`:
native subscriptions, different families by default. A pair on one family warns
on save and marks «одна семья» in the report. Claude short names from
`models.claudeModels` count as Claude. A fallback event stops either review role
with the requested model and cause. Worker/reviewer family matches are reported
as `sameFamilyReview`.

## Product overrides

`models.roles` accepts names, `gpt-latest` or `claude-latest`. Exact routes can
set engine or transport, effort and provider. Omitted fields inherit.

Legacy `worker-claude` and `second-voice-alt` supply the Claude model for
`worker-default` and `second-voice` when no model is chosen. `autoreview` reads
Claude, Codex, Kimi and Pi. Dispatch uses `worker-default` or `worker-complex`
(reason required) for codex-cli and `worker-claude` for claude-cli.
Until MONO-584, worker models must match the transport's family.

[Model checks](settings-check.md#model-choices) cover saves, startup and rollout.
Check the catalog before registration. Claude refusal records `cause=model`.

## Audience profile

`workerAudience`: redundancy only; suitability unmeasured.

## Application boundary

`resolveRole(role, config)`: defaults → override. Launch from immutable BASE (with
its choices file); pin `modelRoutes{base,configDigest,roles}` (launch role, `code-review`,
`code-review-checker`; legacy `autoreview` pins valid) in dispatch/request/registry.
Resume and review keep pins and the attempt's `packRoot`; edits reach new launches only.
[Pack compatibility](install.md#compatibility).

## Orchestrator self-check

Report «Модель оркестратора: <модель запуска> | не удалось определить» from
session evidence. `session-selected` supplies no launch parameter.

`second-voice` defaults to the other family on an explicit host. With no host,
the launch resolver keeps the historical GPT default. A named GPT route
without an engine keeps its family. Explicit routes use native providers. The
[Second Voice launch](second-voice.md) runs the selected family in a fresh
session and requires a conclusion with no blocker for approval or a mandatory
package write. A family match with the content author warns at save and records
«противовес той же семьи».

## Launch evidence

Rerun the [GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md)
before release.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
