# Execution Quality Layer

Linear owns package/approvals/drift; GitHub branch/PR/review/CI/deploy/merge. PRD WHAT, Spec HOW, Issue one PR.

## PRD Coverage

Cover actor -> capability -> benefit, sharpened before handoff; no default long user-story section. Proof intent is user-visible, without commands/test filenames.

## Durable Issue Writing

Current/desired behavior, observable contracts/invariants, stable type/config/endpoint/domain names, independent acceptance. No line numbers, brittle edit scripts/choreography or full-doc copies; paths only for stable required reading and dated change surfaces.

## Agent Readiness

AFK = package supports execution/proof without new judgment; HITL = decisions/design/access/manual-QA/risk remain. Prefer one Issue; split only for Handoff's named reasons; over three needs the owner; legacy slicing stays. Each completes a demoable/verifiable path across layers with `Blocked by` or `None - can start immediately`.

## Bug And Performance Proof

Before code, record a feedback-loop contract: repro, failing test/command, browser/CLI/curl/trace/fixture/benchmark loop, or reason unavailable. Before ship: symptom/baseline, fix/improvement proof, regression/test-seam gap, unrun manual/browser/prod/deploy/mobile. Passing tests never replace symptom proof.

## Tracer-Bullet Implementation

One behavior proof → smallest satisfying change → repeat; refactor after green. Never all tests then all code.

## Architecture Lens

Deep/risky: module = interface/implementation; interface = caller invariants/order/errors/config; the interface is the test surface; seam = interface location; adapter = implementation. Apply the deletion test: removal should redistribute meaningful complexity; reject pass-through/shallow modules. One adapter is hypothetical, two evidence a real seam.

## Implementation Proof

Before edits, choose proof for every acceptance criterion. Permissions/access,
user data, money, state transitions (including gates and pack delivery), external
services and releases: write significant states as a table in the report's evidence
layer before editing; test each state and break behavior on purpose to show each
test turns red. Working evidence, not a separate step or gate.
Other behavior: a test failing on old code or a characterization of existing behavior.
Text without behavior: record the exception «поведение не меняется» and why.
Startup/import failures and stub responses prove nothing about the target behavior.

Each test names the defect it catches, uses a real consumer and an expectation
independent of the tested code. A mismatch means fix code or stop, never fit the
expectation to the implementation. Unrun/skipped tests do not count. A sentence
in a skill file does not prove agent behavior; use behavioral scenarios.
After an edit touches checked behavior, rerun its proof on the delivered state.
Confirm only by exit 0 at recorded head/fingerprint after the last edit; failed-run
subtests never confirm, narrow passes can. Screens without browser stay unverified.
