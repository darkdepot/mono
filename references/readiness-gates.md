# Readiness Gates

## Risk Classification

Use the higher of the latest approved risk (Project, review, Spec or Issue) and the final-diff class:

- `tiny`: one narrow artifact, no `risky` area or multi-surface UX; explicit PRD-lite/no-spec may qualify.
- `standard`: normal product/workflow; approved Project/PRD/Spec or record/Issue (issue-only substitutes its contract).
- `deep`: cross-cutting artifacts/abstractions/multi-step behavior; explicit architecture review of stable interfaces/real seams/tests.
- `risky`: strict path; installer, delivery, deploy/release, prod scripts, user data/migrations, security/auth/billing, public API, review-gate changes.

Ambiguity moves up; unclassified non-tiny is `deep`. Reclassify after scope/risk changes; upward risk or a stronger
critical signal stales earlier clean evidence. Critical escalation of `risky` needs a recorded concrete signal
(irreversible production/data mutation, complex security, near-limit dispersed scope, a release blocker after
conflicting credible reviews); importance alone is not one.

## Review Gate Policy

Pre-write `mono:review` (artifact quality or readiness mode) and Second Voice counterchecks before writing or starting are **opt-in** at every risk (`tiny`, `standard`, `deep`, `risky`) and task count, including single-Issue and issue-only work. Check gaps inline; invoke review only on request or for a contested decision, with no mandatory repeat rounds to write. When run, `scripts/orchestrator/rounds.mjs` is available as an optional counter (not a write gate; at round 2 the stage lead decides and records reason and disagreement). `mono:review` is report-only across its artifact, readiness, and code modes; issue-only checks only its self-contained contract.

## Gate Outcomes

ready = review ran with no remaining blockers; advisory-ready = opt-in/advisory review or skip with no blocking risk; needs-fixes = fixes/decisions remain; blocked = artifacts/permissions/context unavailable.

## Tiny Output Profile

Tiny or short tiny/standard: outcome/link/next + boundary delta; start facts in the
code report. Retain the passing review receipt. Ship/deploy always include
full Проверено/Не проверено and the PR-based Ship report (or legacy certificate when present); optional narrative omitted.

## Ownership

PRD: `mono:discovery`; new Tech Spec: `mono:tech-evaluation`; package record, legacy Tech Spec and Project Issues: `mono:handoff`; issue-only body: `mono:issue`; accepted pre-PR drift: `mono:ship`; review is report-only, check readiness-only.
