# Model Policy

Validate routes before commands/dispatches/certificates.
Link `role:<role>` to `#roles`; report values.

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

`idea-helper`/`scout`: `resolveRole` takes actual `host: "claude-code"|"codex"` (default codex). `models.roles.<role>` overrides; omissions inherit. Stages use `scout`;
`idea-helper` stays for configs; Claude scouts require the short alias.

## Reviewer and producer

Owner approves pairs; disclose equal-model review.

## Product overrides

`.agents/mono-workflow.config.json` `models.roles` overrides a role route (engine|transport,
model, effort|effortByRisk, provider); omissions inherit, unknown fields/secrets fail
(fields and efforts: HANDBOOK Project Config; engine matrix `ROLE_ENGINES`).
`orchestrator` and `second-voice-alt` cannot be overridden; Second Voice requires
native Codex. Workers: codex-cli → worker-default|worker-complex; claude-cli →
worker-claude (native subscription).

`models.pairingAccepted[]` binds producer and reviewer routes field for field across
five risks (`requiredPairings(config,{reviewerRole:'code-review'})`: reviewer.role
and reviewer.checker); any change renews owner acceptance. Default: legacy
`autoreview`. Acceptance never waives native auth or different families.

## Audience profile

`workerAudience`: redundancy only; suitability unmeasured.

## Application boundary

`resolveRole(role, config)`: table → override; fingerprint binds route/config digest.
Launch from immutable BASE; pin `modelRoutes{base,configDigest,roles}` in
dispatch/request/registry; roles: launch role, `code-review`, `code-review-checker`
(legacy pins: `autoreview`, valid). Resume keeps route pins; edits
reach new launches only. Change role models only between waves.
[Pack compatibility](install.md#compatibility).

## Orchestrator self-check

Report «Модель оркестратора: <модель запуска> | не удалось определить» at start
from authoritative launch data; no verdict. Self-ID is no proof; no session
switching. Launch ignores `session-selected`.

Second Voice by actual family: Claude → `second-voice`, GPT → `second-voice-alt`;
others need a confirmed cross-family role. Unknown family never waives review.
`ROLE_ENGINES.orchestrator` proves no session model.

## Launch evidence

Policy/launch/served identity differ; Codex cannot prove served model.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
