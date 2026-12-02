# Issue-Only Lane Foundation

A one-PR change without Project/PRD/Tech Spec uses the versioned marker, the
5-field context contract, deterministic resolver and no-promotion fallback below.

## The Marker

All required: config issueOnlyLane.enabled: true, nonempty ownerPrincipal,
verified exact issue-only Linear label and a fresh authenticated marker approval.
Missing opt-in fails closed to project-first; nobody may infer/write config opt-in.
The label is the filterable human signal, the marker the machine receipt.

A Linear Issue comment starts with an outcome sentence in the configured language
(Russian by default), then the unchanged machine block, per
references/human-friendly-output.md and references/artifact-quality.md:

```text
Пакет переведён в issue-only: один PR, риск обычный.

mono-issue-only marker
Marker version: 1
Scope fingerprint: 3f8a1c0b9d2e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c
Acceptance IDs: AC1, AC2
Risk class: standard
Approval: 3f8a1c0b9d2e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c (approved by owner 2026-07-11)
```

Exactly five fields, no extras:
- Marker version: 1; unknown version is a hard violation, never downgrade.
- Scope fingerprint: full 64-hex SHA-256 of the whole normalized Issue body
  without marker blocks. Never truncate approval hashes.
- Acceptance IDs: stable AC1, AC2, ... matching the Issue's criteria.
- Risk class: the Issue's Ревью-гейт class tiny|standard|deep|risky, never a new
  classifier; downgrades fail, standard→deep uses the higher. Only tiny/standard
  are eligible; valid deep/risky falls back.
- Approval: owner's start-approved fingerprint or none; self-attested until the
  caller's matching --approval-verified (Trust boundary).

The latest standalone mono-issue-only marker line outside fences wins. Prose
mentions/fenced examples never opt in. Remove all inline marker blocks, superseded
too, before hashing/risk parsing. Approved linear-issue-only receipts stay
readable; new or renewed comments write mono-issue-only marker.

## Marker ≠ Route-Record

маркер ≠ route-record: approved unchanged one-PR scope only. Fields
route_revision, assurance_vector, required_artifacts make it malformed.

## Trust boundary

Create-then-approve intake alone writes markers: create a non-startable Issue,
record verified owner approval of the full-contract fingerprint, authenticate
comment author against ownerPrincipal, read back, write marker and issue-only
label. Intake never activates delivery; mono:implement owns its check and move.
Before showing the Issue to the owner, validate the reread live body with a draft
five-field marker through the resolver; its review-gate names exactly one class.

Resolver is pure: structure, freshness, eligibility and provenance-agreement,
not identity authentication. The caller supplies trusted --label issue-only and
--approval-verified <fingerprint> after reading Linear and checking the canonical
stable Linear owner user ID, not merely a matching public hash. Marker approval,
live scope and verified approval must all agree; absent signals fall back.

## The Context Contract (the seam)

Every consumer first resolves exactly this 5-field contract:

| Field | Domain | Meaning |
| --- | --- | --- |
| package_kind | issue-only \| project-first | Lane authority. |
| lifecycle_state_entity | issue \| project | Lifecycle carrier. |
| behavioral_oracle | {kind: issue-verification, acceptance_ids, verify_steps} or null | Nonempty Issue criteria and verify steps; a holistic suite is valid. Project-first: null. |
| risk_class | tiny \| standard or null | Recorded review-gate class, never re-derived. Project-first: null. |
| approval_status | approved-fresh \| absent | approved-fresh only when owner-approved, live and caller-verified fingerprints match. |

Fail-closed: no marker ⇒ package_kind=project-first; any missing signal above or
valid deep/risky returns project-first, never a silent lane.

## The Resolver

Runtime: installed <pack-root>/scripts/resolve-issue-context.mjs (products never
vendor it). Inputs: --issue <path> (required); --marker <path> (default Issue
body); --config <path> (opt-in per The Marker, ownerPrincipal a stable Linear
user ID; malformed lane hard-fails); --label <names> (caller-verified comma-separated
full labels, exact issue-only); --approval-verified <fingerprint>; --emit-fingerprint
(whole-body hash for marker authoring and fixtures; never hash yourself).

Output: 5-field JSON, exit 0. Any edit to the body (scope, criteria, verification,
non-goals, review-gate, headings, indentation, prose) renews approval.

- No usable marker, or a valid marker without opt-in, eligible risk, verified
  label or matching fresh approval: project-first, exit 0.
- Present invalid marker: exit 1, one stderr line, never downgrade; integrity is
  checked before opt-in. Prefixes: issue-only-lane: broken marker, issue-only-lane:
  stale marker (fingerprint mismatch), issue-only-lane: invalid config.

It reads recorded risk/approval; no classification or route computation.

## Theme project

An issue-only Issue names its theme project in the `Связи` line
`Тематический проект: <name>`, or `Тематический проект: нет — <причина>` when no
theme fits, so `mono:deploy` publishes the closeout update in that project's
feed. Not a marker or seam field, not parsed, not a Project relation. The
fingerprint covers it: adding or changing it renews approval through
create-then-approve. An older Issue without the line is valid; closeout records `n/a`.

## Deterministic Project-first fallback

Promotion mode: forbidden

No in-place Issue-to-Project promotion: an issue-only Issue never becomes, joins
or serves as the execution Issue of a Project. Triggers: seam no longer
issue-only, stale/absent approval at Delivery Start, a second outcome or PR,
unresolved product/UX/architecture/operations judgment, or a preflight diff
classed `deep`/`risky`. Marker-integrity failures stay hard failures.

Callers keep the provenance they read (parent Project; verified marker/label/
approval inputs present). It is no sixth field and never turns project-first into
issue-only; a parentless escaped candidate without approved Project artifacts
takes this fallback, not Project lifecycle operations.

### Pre-code exit

Exit disposition: park-and-restart-project-first

Before any implementation code exists:

1. Park the Issue non-startable; record why it left the lane.
2. Without editing the approved contract, write a newest five-field marker
   matching the live body with `Approval: superseded`, and remove the `issue-only`
   label. The original approval is annulled and never authorizes the restart.
3. Restart through `mono:idea` → discovery/handoff as a new Project-first package
   with new approval, adding nothing Project-related to the parked Issue; or cancel.

### Post-`ready` exit

Frozen slice disposition: ship-unchanged-or-cancel

Expansion destination: separate-follow-up-project

After a `ready` preflight certificate, freeze the Issue body, acceptance IDs, marker fingerprint and PR scope; approval stays valid only while the fingerprint matches. Ship and deploy that slice as-is; every expansion goes to a separate follow-up Project with its own PRD, Tech Spec, Issue, review and approval, lead and Issue assignees set to the acting user (`lead: "me"`, `assignee: "me"`) at creation, never overwriting an existing assignment. A slice that cannot stay independently shippable or matching is cancelled, not promoted.

Escalation after code but before `ready` exits preflight as `drift-candidate`: cancel and restart Project-first, or stop for the orchestrator's risk decision.
