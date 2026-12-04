# Model Policy

Validate routes before commands/dispatches/certificates.
Link `role:<role>` to `#roles`; report values. Source:
`scripts/settings-defaults.json`; the table mirrors it.

## Roles

| Role | Model id | Reasoning effort | Applies to | Decided by |
| --- | --- | --- | --- | --- |
| `orchestrator` | `session-selected` | n/a | Unconstrained model/effort. | Owner. |
| `second-voice` | `gpt-6.2-astra` | `high` | Second Voice for Claude, cross-vendor. | Owner. |
| `second-voice-alt` | `claude-opus-5-5` | `high` | Second Voice for GPT, independent of worker. | Owner. |
| `worker-default` | `gpt-6.2-sol` | `high` | Codex. | Owner. |
| `worker-complex` | `gpt-6.2-sol` | `xhigh` | Complex Codex; require dispatch reason, never by risk. | Owner. |
| `worker-claude` | `claude-opus-5-5` | `high` | Claude worker; see below. | Owner. |
| `idea-helper` | claude-code: `claude-opus-5-5`; codex: `gpt-6.2-sol` | `high` | Read-only idea facts. | Owner. |
| `scout` | claude-code: `sonnet`; codex: `gpt-6-luna` | claude-code: `medium`; codex: `high` | Read-only scouts. | Owner. |
| `qa` | `claude-opus-5-5` | `high` | Independent QA; overridable. | Owner. |
| `code-review` | `gpt-6.1-sol` | `high` | Round reviewer. | Owner. |
| `code-review-checker` | `claude-opus-5-5` | `high` | Finding checker. | Owner. |
| `autoreview` | `claude-opus-5-5` | tiny: `low`; standard: `medium`; deep: `high`; risky: `high`; riskyCritical: `xhigh` | Legacy pins/configs; never runs. | Owner. |

`idea-helper`/`scout`: `resolveRole` takes actual `host: "claude-code"|"codex"` (default codex). Stages use `scout`;
`idea-helper` stays for configs; Claude scouts require the short alias.

## Reviewer and producer

`models.pairingAccepted` decides nothing. `code-review`, `code-review-checker`:
native, different families, checked before launch. Same-family worker/reviewer:
allowed, reported (`sameFamilyReview`).

## Product overrides

`models.roles` in the product config overrides a role route (engine|transport,
model, effort|effortByRisk, provider); omissions inherit, unknown fields/secrets fail
(HANDBOOK Project Config; matrix `ROLE_ENGINES`). `model`: a name (product-pinned)
or `gpt-latest`|`claude-latest` (the pack's model for that role; pins get the name).
`orchestrator` and `second-voice-alt` cannot be overridden; Second Voice requires
native Codex. Workers: codex-cli → worker-default|worker-complex; claude-cli →
worker-claude (native subscription, own Linear server).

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

Second Voice by actual family: Claude → `second-voice`, GPT → `second-voice-alt`;
others need a confirmed cross-family role. Unknown family never waives review.
`ROLE_ENGINES.orchestrator` proves no session model.

## Launch evidence

Policy/launch/served identity differ; Codex cannot prove served model.

The [GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md) records
client-observed rights for U14's stage route and the configured default GPT
[role:scout](model-policy.md#roles). Rerun the probe on the host before release
and require fresh evidence from the process receiving each launch's task.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
