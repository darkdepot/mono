# Model Policy

Defaults live in `scripts/settings-defaults.json`. Link roles to `#roles`.

## Roles

| Role | Model id | Reasoning effort | Applies to | Decided by |
| --- | --- | --- | --- | --- |
| `orchestrator` | `session-selected` | n/a | Unconstrained model/effort. | Owner. |
| `second-voice` | `gpt-6.3-astra` | `high` | Second Voice | Owner. |
| `second-voice-alt` | `claude-opus-5-5` | `high` | Legacy Claude voice | Owner. |
| `worker-default` | `gpt-6.3-astra` | `high` | Worker | Owner. |
| `worker-complex` | `gpt-6.3-astra` | `xhigh` | Complex worker | Owner. |
| `worker-claude` | `claude-opus-5-5` | `high` | Legacy Claude worker | Owner. |
| `idea-helper` | claude-code: `claude-opus-5-5`; codex: `gpt-6.3-astra` | `high` | Read-only idea facts. | Owner. |
| `scout` | claude-code: `sonnet`; codex: `gpt-6.3-astra` | claude-code: `medium`; codex: `high` | Read-only scouts. | Owner. |
| `qa` | `claude-opus-5-5` | `high` | Independent QA; overridable. | Owner. |
| `code-review` | `claude-opus-5-5` | `high` | Round reviewer. | Owner. |
| `code-review-checker` | `gpt-6.3-astra` | `high` | Finding checker. | Owner. |
| `autoreview` | `claude-opus-5-5` | tiny: `low`; standard: `medium`; deep: `high`; risky: `high`; riskyCritical: `xhigh` | Legacy pins/configs; never runs. | Owner. |
| `stage-idea` | `claude-opus-5-5` | `high` | Idea | Owner. |
| `stage-research` | `claude-opus-5-5` | `high` | Research | Owner. |
| `stage-discovery` | `claude-opus-5-5` | `high` | Discovery | Owner. |
| `stage-design` | `claude-opus-5-5` | `high` | Design | Owner. |
| `stage-tech-evaluation` | `claude-opus-5-5` | `high` | Tech Evaluation | Owner. |
| `stage-handoff` | `claude-opus-5-5` | `high` | Handoff | Owner. |

`idea-helper` and `scout` default to the host. An explicit GPT choice for a stage
or scout is refused with «вынесено в отдельный проект». Owner-led stages in
Codex run in the host session. See [stage and scout launches](scout-launch.md).
Tool errors in the selected Codex turn or Claude session stop scouts, as do
unfinished MCP or web calls in that Codex turn.

QA binds family, model and effort to the launch. Under orchestration,
[Claude](qa-claude-launch.md) uses a helper and [GPT](qa-gpt-launch.md) uses
`qa.mjs launch-gpt` for terminal recipes in the product config on `origin/main`.
Each tester publishes its own saved
result. GPT publishes in a separate turn through the authorized `linear` MCP
server. The orchestrator independently reads back and confirms the publication.
For a Claude helper, confirmation and admission require a final model
verification covering the same helper's completed report.
Owner QA checks the active session before testing and confirms its own publication.
For a gated pack release, install rechecks the release task's publication
from the tagged checkout before replacing any installed version.
[QA publication](orchestration-delivery.md#qa-publication)

## Reviewer and producer

`code-review` and `code-review-checker` use native subscriptions and default to
different families. A match warns on save and marks «одна семья» in the report.
Claude includes short names in `models.claudeModels`. A fallback stops either
role with its model and cause. `sameFamilyReview` marks a worker/reviewer match.
`models.pairingAccepted` decides nothing.

## Product overrides

`models.roles` accepts model names or `gpt-latest` and `claude-latest`.
Set engine or transport, effort and provider as needed. Omitted fields inherit.

Legacy `worker-claude` and `second-voice-alt` supply Claude models for
`worker-default` and `second-voice`. Legacy `autoreview` reads Claude, Codex,
Kimi and Pi. [Worker roles and transport order](orchestration-dispatch.md#worker-transports).

Worker roles also accept `antigravity`/`agy-cli` (native Google; split `<id>`+effort fuses to `<id>-<effort>`).

Startup reports worker transport conflicts. Launches reject them and pin effort.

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
GPT route without an engine stays GPT. Use native providers. See [launch and
admission rules](second-voice.md) for fresh sessions and mandatory checks.
A family match with the author warns on save and records «противовес той же семьи».
Codex uses the code reviewer's delegation settings. A helper call invalidates
the conclusion.

## Launch evidence

Run the [GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md)
before releasing stages or scouts on GPT.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `agy-cli` | Pinned (fused). | Pinned. | `init.model`. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
