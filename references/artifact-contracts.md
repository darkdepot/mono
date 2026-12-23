# Artifact contracts

This index is the stable entry point for the four bounded Linear artifact
contracts. A contract owns artifact-specific normative behavior; shared policy
continues to live in the linked `references/` documents, and presentation shape
continues to live in `templates/`.

- [project](contracts/project.md)
- [prd](contracts/prd.md)
- [tech-spec](contracts/tech-spec.md)
- [issue](contracts/issue.md)

Rule IDs are permanent addresses. New rules receive new IDs; removed rules stay
reserved rather than being renumbered. The parity ledger maps every normative
purpose, routing, rule, lifecycle/status, and finish-check statement to exactly
one contract rule. `Read first` lists are dependency metadata, not artifact
rules, and are intentionally outside the ledger.

The consumers column names the stage skills and guards that own adoption.
Project, PRD, Tech Spec, and Issue now use their bounded contracts as the active
rule source after the compatibility adapters were retired. Validator pins cover
every bounded contract and its direct lifecycle consumers.

## Project parity

MONO-260 / U7 explicitly changes PC-001, PC-005 and PC-013: the owner routes
several Projects to Initiative; map Projects may remain in Idea with an item
and dependency line and no Brief until their own Idea stage. That stage preserves
the old body in the Brief. The Project fingerprint is renewed for these rules;
PC-019 and the other three contracts are unchanged. `mono:initiative` consumes
the Project contract conditionally before Project writes.

MONO-357 / U6 explicitly changes PC-002, PC-008 and PC-013: the body is a
concise description; the active Brief document replaces Idea approval notes and
preserves replaced text. The bounded Project fingerprint changes with these rules;
the Idea approval fingerprint and reader do not change.

MONO-446 / U5 explicitly changes PC-016 and PC-019: beside «веди сам», the narrow
mode «веди до Handoff» (the owner's handover, recorded as MONO-568 below, plus the outside-fence mark
«Ведёт оркестратор до Handoff: <дата>. Старт работ за владельцем.») delegates the
stages up to Handoff but not work start, which stays `by=owner`. The bounded Project
fingerprint changes with these rules; record formats and scripts do not change.

MONO-485 explicitly changes PC-016: an owner start (`by=owner`) is admitted by one
of two paths, the answer to the shown summary or the owner's forward consent
`mono-forward: granted scope=start` named outside fences («Согласие наперёд:») and
checked by reading Linear (no revoke, same PRD and Design versions, the consent
words). The `mono-package: start` machine form, `by=owner`
and the dispatch scripts do not change; forgery resistance is not a goal. The bounded
Project fingerprint changes with this rule.

MONO-568 explicitly changes PC-016 and PC-019: the owner's reply reaches Linear as one
outside-fence line «Решение владельца: …», a business paraphrase with every limit and
condition (`references/owner-dialog.md`). A start under a forward consent repeats the
consent's decision line byte for byte next to the reference; under an older quoted
consent it repeats the quote or carries its own decision line. Handover comments name
their scope in the decision line. Older quoted records stay valid; machine lines, the
relay of the real reply to Idea and `mono:issue`, and the other three contracts do not
change. The bounded Project fingerprint changes with this rule.

MONO-569 explicitly changes PC-013: the replaced body goes to the Brief's «Отброшено»
whole and verbatim except harsh passages (`references/owner-dialog.md`), each replaced
by a bracketed paraphrase with the same meaning; Idea's read-back compares the archive
with that copy. Archive entries already written stay unchanged; machine lines and the
other three contracts do not change. The bounded Project fingerprint changes with this rule.

MONO-976 explicitly changes PC-009 (and IS-007, IS-023 below): Handoff plans and
slices by independent verifiable goal (reason `цель`, ceiling about 1000 counted
lines including tests, no Issue count cap, T-shirt sizes `XS`–`XL`, unsized
`доводка`), replacing the previous single-Issue default, line/file split guide,
and count-limit wording. Legacy records with `одна`, `too-big` and without size
fields remain valid. The Project and Issue contract fingerprints change with
these rules; PRD and Tech Spec contracts do not change.

MONO-1132 explicitly changes PC-001, PC-015, PC-016, PC-018, PC-019, PR-032, TS-035 and
IS-034: `mono:check`, pre-write `mono:review`, standalone `idea-gate.mjs route`/`design`/`tech`
checks and independent counterchecks are opt-in diagnostics rather than mandatory
write or approval gates (owner approval, read-back verification and orchestrator
reason requirements stay intact). All four bounded contract fingerprints change
with these rules.

MONO-1133 refreshes the skill names referenced in all four bounded contracts
(`mono:check` -> `mono:review`, `skills/check/SKILL.md` -> `skills/review/SKILL.md`,
`mono:implement` -> `mono:implementation`) without changing normative obligations;
all four contract fingerprints update accordingly.

MONO-1124 (PR 1) explicitly changes PC-001, PC-013, PC-014, PC-015, PC-016, PC-019 and
PR-021: one owner consent on Idea (`mono-idea: approved ... consent=start`) authorizes
the Project through Research, Discovery, needed Design and Tech Evaluation, Handoff,
Ready and work start (`by=idea`) without separate stage/start consents or forward-consent
machinery; only owner-list choices ask the owner without blocking unrelated work. Legacy
approval records (`mono-idea: approved` without `consent=start`, `mono-forward: granted`,
`by=owner`, `by=orchestrator`) continue without re-asking under unified rules A-D. Project
and PRD bounded contract fingerprints change with these rules.

MONO-1124 (PR 2) explicitly changes PC-001, TS-004 and TS-018: Tech Evaluation is
skipped by default (`next=handoff` with a one-line reason) and runs
(`next=tech-evaluation`) only on an open technical choice, irreversible change, or
explicit request (both after Discovery and after Design, never by PRD size alone),
and PRD-edit re-entry in Design/Tech Evaluation cheaply re-records unchanged
screens or page without a new round, show, or full re-read. Project and Tech Spec
bounded contract fingerprints change with these rules; PRD and Issue contracts do
not change.

| Contract source | Rule ID | Named consumers |
| --- | --- | --- |
| `references/contracts/project.md#PC-001` | `PC-001` | `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-002` | `PC-002` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-003` | `PC-003` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-004` | `PC-004` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-005` | `PC-005` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-006` | `PC-006` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-007` | `PC-007` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-008` | `PC-008` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-009` | `PC-009` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-010` | `PC-010` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-011` | `PC-011` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-012` | `PC-012` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-013` | `PC-013` | `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-014` | `PC-014` | `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-015` | `PC-015` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-016` | `PC-016` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-017` | `PC-017` | `mono:initiative`, `mono:idea`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/project.md#PC-018` | `PC-018` | `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |

| `references/contracts/project.md#PC-019` | `PC-019` | `mono:initiative`, `mono:idea`, `mono:research`, `mono:handoff`, `mono:review`, `mono:implementation`, `mono:orchestrator` |

## PRD parity

| Contract source | Rule ID | Named consumers |
| --- | --- | --- |
| `references/contracts/prd.md#PR-001` | `PR-001` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-002` | `PR-002` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-003` | `PR-003` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-004` | `PR-004` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-005` | `PR-005` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-006` | `PR-006` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-007` | `PR-007` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-008` | `PR-008` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-009` | `PR-009` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-010` | `PR-010` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-011` | `PR-011` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-012` | `PR-012` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-013` | `PR-013` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-014` | `PR-014` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-015` | `PR-015` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-016` | `PR-016` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-017` | `PR-017` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-018` | `PR-018` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-019` | `PR-019` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-020` | `PR-020` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-021` | `PR-021` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-022` | `PR-022` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-023` | `PR-023` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-024` | `PR-024` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-025` | `PR-025` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-026` | `PR-026` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-027` | `PR-027` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-028` | `PR-028` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-029` | `PR-029` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-030` | `PR-030` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-031` | `PR-031` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/prd.md#PR-032` | `PR-032` | `mono:discovery`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |

## Tech Spec parity

| Contract source | Rule ID | Named consumers |
| --- | --- | --- |
| `references/contracts/tech-spec.md#TS-001` | `TS-001` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-002` | `TS-002` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-003` | `TS-003` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-004` | `TS-004` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-005` | `TS-005` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-006` | `TS-006` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-007` | `TS-007` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-008` | `TS-008` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-009` | `TS-009` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-010` | `TS-010` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-011` | `TS-011` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-012` | `TS-012` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-013` | `TS-013` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-014` | `TS-014` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-015` | `TS-015` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-016` | `TS-016` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-017` | `TS-017` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-018` | `TS-018` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-019` | `TS-019` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-020` | `TS-020` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-021` | `TS-021` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-022` | `TS-022` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-023` | `TS-023` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-024` | `TS-024` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-025` | `TS-025` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-026` | `TS-026` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-027` | `TS-027` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-028` | `TS-028` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-029` | `TS-029` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-030` | `TS-030` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-031` | `TS-031` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-032` | `TS-032` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-033` | `TS-033` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-034` | `TS-034` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/tech-spec.md#TS-035` | `TS-035` | `mono:tech-evaluation`, `mono:handoff`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |

## Issue parity

MONO-976 explicitly changes IS-007 and IS-023: Issues are sliced by independent
verifiable goal (`цель`, ceiling about 1000 counted lines including tests, T-shirt
sizes `XS`–`XL`, indivisible > 1000 stays `XL` with reason, `доводка` unsized at
package creation), removing the previous single-Issue default, line/file split
guide, and count-limit wording. Legacy records with `одна`, `too-big` and without
size fields remain valid. The bounded Issue fingerprint changes with these rules.

| Contract source | Rule ID | Named consumers |
| --- | --- | --- |
| `references/contracts/issue.md#IS-001` | `IS-001` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-002` | `IS-002` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-003` | `IS-003` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-004` | `IS-004` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-005` | `IS-005` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-006` | `IS-006` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-007` | `IS-007` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-008` | `IS-008` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-009` | `IS-009` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-010` | `IS-010` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-011` | `IS-011` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-012` | `IS-012` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-013` | `IS-013` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-014` | `IS-014` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-015` | `IS-015` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-016` | `IS-016` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-017` | `IS-017` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-018` | `IS-018` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-019` | `IS-019` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-020` | `IS-020` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-021` | `IS-021` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-022` | `IS-022` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-023` | `IS-023` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-024` | `IS-024` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-025` | `IS-025` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-026` | `IS-026` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-027` | `IS-027` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-028` | `IS-028` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-029` | `IS-029` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-030` | `IS-030` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-031` | `IS-031` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-032` | `IS-032` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-033` | `IS-033` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
| `references/contracts/issue.md#IS-034` | `IS-034` | `mono:handoff`, `mono:issue`, `mono:implementation`, `mono:delivery`, `mono:ship`, `mono:review`, `scripts/lint-mono-artifacts.mjs` |
