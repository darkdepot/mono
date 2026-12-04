# Model Policy

Resolve routes before launch and link role references to `#roles`. Both
families and role defaults come from `scripts/settings-defaults.json`.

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

`idea-helper` and `scout` follow the host. Claude scouts require the short alias.

## Reviewer and producer

The review pair uses native subscriptions from different families.
Same-family worker/reviewer is allowed and reported (`sameFamilyReview`).
`models.pairingAccepted` decides nothing.

## Product overrides

`models.roles` accepts names or `gpt-latest` and `claude-latest`. Exact routes
can specify engine or transport, effort and provider. Omitted fields inherit.
The settings view shows stage defaults. Stage choices and launches wait for
the settings and launch changes.

Old `worker-claude` and `second-voice-alt` model values supply the Claude model
for `worker-default` and `second-voice` when no model is chosen on that route.
`autoreview` still reads Claude, Codex, Kimi and Pi. Dispatch uses
`worker-default` or `worker-complex` for codex-cli and `worker-claude` for
claude-cli. Complex dispatch requires a reason.

Before registration, check the Codex bundled catalog or `models.claudeModels`.
A refusal spends no attempt. Claude startup refusal records `cause=model`.

## Audience profile

`workerAudience` controls redundancy.

## Application boundary

Resolve from immutable BASE with its choices. Pin `modelRoutes{base,configDigest,roles}`
(launch role and the review pair, or legacy `autoreview`). Resume and review
keep the attempt's pins and pack. [Pack compatibility](install.md#compatibility).

## Orchestrator self-check

Report «Модель оркестратора: <модель запуска> | не удалось определить» from
session evidence. `session-selected` supplies no launch parameter.

`second-voice` defaults to the other family on an explicit host. With no host,
the launch resolver keeps the historical GPT default. A named GPT route
without an engine keeps its family. Explicit routes use native providers.
Unknown session family never waives review.

## Launch evidence

Rerun the [GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md)
before release.

| Transport | Model | Effort | Served model |
| --- | --- | --- | --- |
| `codex-cli` | Pinned id. | Pinned effort. | Unknown. |
| `claude-cli` | Pin id; match startup. | Explicit, unobserved. | Init + first response; check subscription login separately. |
| `fallback` | Alias; record alias/id assumption. | Runtime default. | Unknown. |
| `claude-code-desktop` | Owner selects. | Unverified. | Unverified. |
