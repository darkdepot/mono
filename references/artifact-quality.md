# Artifact Quality Bar

Require zero-context execution without invented behavior or proof.

## Project

Body: what/why/outcome (`PC-005`; scope boundaries live in PRD; legacy packages may keep in/out); lifecycle, document/Issue references and risk/gate/verdict/evidence/disposition/owner/next go to metadata/resources/comments/handoff (`PC-006/007/010`). Use [references/linear-links.md](linear-links.md). Separate overview/full docs; no obsolete PRs/raw URLs where chips exist.

## PRD

Apply `references/contracts/prd.md`. PRD-lite explicitly lowers confidence. Architecture only where an agent-workflow product's mechanism explains operator experience.

## Tech Spec

Apply `references/contracts/tech-spec.md` (owners, U IDs, PRD trace, dated deployed API
evidence, applicable sections, seams, no archaeology); `mono-tech` binds page/PRD/Spec body; relevant
contracts/impact/proof. Legacy no-spec only tiny/low risk.

## Issue

One PR: Read first, AFK/HITL/human dependency, source/blockers/startability, snapshot, surfaces/proof/acceptance/non-goals/links, risk/gate/verdict/evidence/disposition/owner/next. Bug/perf: current/desired/repro/baseline/fix proof. Stable contracts, no brittle edits. Format: `references/linear-links.md`; no attached PRD/Spec or premature PR chips.

## Preflight Certificate

Use the passing review receipt and preflight result recorded by Preflight, worker recovery, review [role:code-review](model-policy.md#roles)/[role:code-review-checker](model-policy.md#roles) (no manual Linear certificate required); no later-stage claims.

## Ship Green Certificate

Build the Ship report directly from the live PR (`ship-pr.mjs report`) as recorded by Ship and worker recovery (legacy `mono-ship green certificate` remains readable); no delivery/prod claims.

## Deploy Closeout

Record matching green/current head, merged SHA, target/version proof and checks, one of five outcomes or open Stop, unverified reason/checker/date, rollback/repair and project-update state; close Issue on confirmed merge, truth in its comment.

## Review Findings

Separate blocking/proposed-fix/decision/fyi; each has artifact, evidence, impact, recommendation and owner.
