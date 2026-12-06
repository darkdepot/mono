# Model Policy

Defaults live in `scripts/settings-defaults.json`. Link roles to `#roles`.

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
Tool errors in the selected Codex turn or Claude session stop scouts, as do
unfinished MCP or web calls in that Codex turn.

## Reviewer and producer

`code-review` and `code-review-checker` use native subscriptions and default to
different families. A match warns on save and marks «одна семья» in the report.
Claude includes short names in `models.claudeModels`. A fallback stops either
role with its model and cause. `sameFamilyReview` marks a worker/reviewer match.
`models.pairingAccepted` decides nothing.

## Product overrides

`models.roles` accepts model names or `gpt-latest` and `claude-latest`.
Set engine or transport, effort and provider as needed. Omitted fields inherit.

Legacy `worker-claude` and `second-voice-alt` supply Claude defaults for
`worker-default` and `second-voice`. Legacy `autoreview` reads Claude, Codex,
Kimi and Pi. Ordinary attempts use `worker-default` on Codex and
`worker-claude` on Claude. Complex attempts with a recorded reason use
`worker-complex` on either transport. Models and effort follow the transport's
family. For an older config with an explicit transport and a role selected in
the other family, the explicit transport uses its family defaults, including
any applicable legacy Claude worker setting.
[Worker transport order](orchestration-dispatch.md#worker-transports).

[Checks at save and launch](settings-check.md#model-choices).
Check the catalog before registration. Claude refusal records `cause=model`.

## Audience profile

`workerAudience`: redundancy only; suitability unmeasured.

## Application boundary

`resolveRole(role, config)`: defaults → override. Dispatch/request/registry pin
`modelRoutes{base,configDigest,roles}` from immutable BASE with choices. Pin the
launch and review roles. Legacy `autoreview` pins remain valid. Resume and review
keep the attempt's pins and `packRoot`.
[Pack compatibility](install.md#compatibility).

## Orchestrator self-check

Use session evidence for «Модель оркестратора: <модель запуска> | не удалось определить».
`session-selected` sets no launch model.

`second-voice` defaults to the other host family (GPT without a host). A named
GPT route without an engine stays GPT. Use native providers. The [launch and
admission rules](second-voice.md) cover fresh sessions and mandatory checks.
A family match with the author warns on save and records «противовес той же семьи».

## Launch evidence

[GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md) runs before release.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
