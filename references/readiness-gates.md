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

Require review for standard/deep/risky handoff/pre-ship; created/materially rewritten PRD/Spec/Issue; material pre-ship drift/drift-candidate; bug/perf missing repro/baseline/loop; AFK with unresolved judgment; risky domains; or legacy no-spec beyond tiny/low-risk. Tiny/accepted PRD-lite/explicit low-risk no-spec may be advisory with reason. Single-Issue handoff is always required.

Handoff reviews record/Issue drafts against approved PRD before writing or queue: one Issue, any risk, both reviewers in one round; wording fixes need no round, P0/P1 substance fixes an author-only targeted recheck (round 2), rejection a source refutation. Multiple Issues: up to two rounds (counted by `scripts/orchestrator/rounds.mjs next`; new text version does not reset count; after round 2 the stage lead decides and records reason and disagreement, escalating owner-list disputes to owner), only tiny advisory skip with reason. Handoff fixes; review reports. Worker mode precedence applies. Issue-only review/check requires only its self-contained contract: standard ready, tiny advisory/reason, no Project/docs.

## Gate Outcomes

ready = required review/no blockers or owner-applied accepted fixes; advisory-ready = optional skip/non-blocking FYI; needs-fixes = fixes/decisions remain; blocked = artifacts/permissions/context unavailable.

## Tiny Output Profile

Tiny or short tiny/standard: outcome/link/next + boundary delta; start facts in the
code report. Retain `mono-preflight certificate`. Ship/deploy always
full Проверено/Не проверено and complete certificates; optional narrative omitted.

## Ownership

PRD: `mono:discovery`; new Tech Spec: `mono:tech-evaluation`; package record, legacy Tech Spec and Project Issues: `mono:handoff`; issue-only body: `mono:issue`; accepted pre-PR drift: `mono:ship`; review is report-only, check readiness-only.
