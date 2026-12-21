# Mono Review Rubric

Use this rubric from `mono:review` to inspect Linear Project, PRD, Tech Spec, and Issue packages.

`mono:review` is report-only. It must not create, update, delete, or silently repair Linear artifacts.

## Inputs

- Fresh Linear Project.
- Fresh PRD document, when expected.
- Fresh Tech Spec document, when expected.
- Package record (current Project comment version, or its draft in pre-write `handoff`), when expected; its `U` units and Issues carry failure modes, validation, rollout and rollback where a Tech Spec would.
- Fresh Issue(s), when expected.
- Discovery and review context when available.
- Preflight certificate when running `pre-ship` and one exists.
- Project config for language, team, and configured workflows.
- Execution quality expectations from `references/execution-quality.md`.

## Persona Lenses

Always apply:

- Coherence: artifact sections agree with each other.
- Feasibility: the proposed delivery can be implemented and verified.
- Scope: Issue slicing and non-goals keep each Issue to one independent verifiable goal and a one-PR contract.
- Agent readiness: Issues are durable, independently verifiable, and honest about `AFK` vs `HITL`.

Apply conditionally:

- Product: problem, operator, workflow, and acceptance are clear enough.
- Design: UI/product-surface flows, states, and edge cases are represented.
- Security/data: auth, permissions, privacy, migration, production data, or public API risks exist.
- Ship: preflight certificate, pre-ship review, documentation-before-green, PR mapping, and green certificate state are coherent.
- Architecture: deep/risky work has a real seam or stable interface and avoids shallow pass-through abstractions.

## Checks

Project:

- Lifecycle status matches current stage.
- Active docs are Brief («Бриф»), PRD, Tech Spec (only when it exists), and Research («Исследование»); the package record is a Project comment.
- Active Issues represent current approved execution plan.
- No stale PR chips or raw PR URLs remain.

PRD:

- Defines WHAT and target operator.
- Requirements are stable and checkable.
- Requirements and scenarios cover actor, capability, and benefit.
- Flows and acceptance examples cover stateful or conditional behavior.
- Behavior-validation intent gives Tech Spec and Issue a product-facing proof target.
- Non-goals and assumptions prevent downstream invention.

Package record:

- Input versions name the approved PRD and Research; reconciliation findings are resolved; `U` decisions include every Spec decision needed by the Issues (deep/risky: at least one); a single Issue uses their numbers without retelling, omitted work is in non-goals.
- Goal-based slicing with no cap on Issue count: each Issue has reason `цель`, `shared-base`, `probe`, or `доводка` (last Issue of a mockup package on the polish rules); flag an Issue without its own verifiable goal or sliced by layer; every non-polish Issue carries `размер:` (after `зависит от:`, plus `неделимая:` when > 1000) and `Размер:` in its body, while `доводка` stays without size at package creation; legacy records with `одна`/`too-big` and without size fields stay valid; every PRD requirement has an Issue and every Issue a requirement.
- No `approval_status`, `mono-idea:` or `mono-idea-snapshot` inside it.

Tech Spec:

- Defines HOW and traces to PRD requirements.
- Implementation units are stable and independently understandable.
- New Specs are written only by Tech Evaluation after page approval; legacy repair is Handoff, accepted pre-ship drift Ship. The effective `mono-tech` record and fresh Spec read-back agree.
- Only non-inferable, expensive-to-redo details remain, with concrete validation and applicable failure/release/rollback decisions; no empty sections.
- Deep/risky specs use the interface as the test surface and pass the deletion-test smell check.
- No-spec exception is justified when present; it cannot replace the Spec on the Tech Evaluation route. Old-path/tiny package records retain their `U` decisions.
- Handoff carries approved Spec decisions into `U` units, referenced by single-Issue key contracts without retelling; any change to a page line returns to Tech Evaluation (after start, class 3 repair first).

Issue:

- One independent verifiable goal and one PR contract (new package Issues carry `Размер:` in `Зависимости`, except `доводка`; issue-only and legacy package Issues do not require it).
- Includes `Прочитать сначала` / Read first context, context snapshot, validation, acceptance, and non-goals.
- States `AFK` or `HITL`, dependencies, and blockers.
- For bug/perf work, includes current vs desired behavior and a reproduction, baseline, or feedback-loop expectation.
- Is durable: no line numbers, brittle edit scripts, or procedural choreography.
- Uses Project and PRD references, Tech Spec when it exists, and a package-record comment link; entity formats follow [references/linear-links.md](linear-links.md).
- Does not attach PRD or Tech Spec docs.

Pre-ship:

- Preflight certificate is consumed when present, or missing local readiness is called out.
- Branch or PR scope still matches Linear artifacts.
- Bug/perf PRs report original symptom or baseline, fix proof, and regression proof or documented test-seam gap.
- Material drift is synced or explicitly accepted.
- Review feedback and unresolved decisions are represented.
- Documentation workflow ran before the final green certificate when configured.
- Green certificate records the reviewed head SHA and next `mono:deploy`.

Repair classification:

- The proposed class is checked against the exact stable-ID diff, not the
  repair author's label alone.
- Class 1 evidence proves the edit is non-semantic and preserves approvals and
  Issues.
- Class 2 evidence proves unchanged R/AE/AC, non-goals, visible behavior, risk,
  and Issue set, and names all three effects: snapshot-sync with fingerprint
  re-derivation, stale-preflight-cert disposition, and stale worker stop.
- Class 3 evidence covers requirement/acceptance/non-goal/risk/Issue-set or
  visible-behavior change and the ordered rollback: worker stop, approval or
  start supersession, dependent invalidation, Delivery to Discovery (legacy
  package) or to Ready (package record), owner re-approval or a new owner start.
- Ambiguity or risk growth is class 3. A mixed or unanchored diff cannot receive
  a lower advisory classification.

Single-Issue handoff, any risk including tiny: both reviewers, one full round;
wording fixes without a new round; blocking P0/P1 substance fixes rechecked only
by their finder on that finding. Reject a blocker only with source refutation,
never “it was so before”. Multiple Issues keep up to three rounds and tiny advisory
with reason. Check every needed Spec decision is in U; do not duplicate it in the Issue.

## Code Review Rubric

For pre-PR code review rounds (`skills/code-review/reviewer.md`, collector and manual review):

1. **Block only on real defects in normal operation:** data loss or corruption, wrong result, security hole, or a demonstrable gate bypass (with concrete breaking input/state -> wrong result, file, and line). No redesign, style, wishes, untouched legacy complaints, or defensive code for hypotheticals. Dangerous findings (P0/P1 with a real scenario, `data`, `security`, reproduced `gate-bypass`) always block.
2. **Rare and exotic edge cases never block («В отдельную задачу»):** for each rare/exotic case, the reviewer first asks «это точно нужно, это не усложнение ради гипотетики?». Drop it if not genuinely needed. Surviving items go to Triage without blocking merge: with Linear access the reviewer itself checks duplicates and files a Triage Issue with the concrete scenario, PR link, and «Почему нужно» line; inside the read-only collector sandbox, the reviewer returns them in `separateIssues` (with `whyNeeded`) so the collector records non-blocking `must-file` successors for Triage without manual work. During Triage review, the agent decides again whether each issue is needed (owner decision 2026-12-21).
3. **Simplification («Можно проще»):** answer «можно ли проще» in `simplifications` — places where the change (or a bloated fix) can be noticeably simplified without losing behavior. Non-blocking; the implementer decides.
4. **Recheck rounds check only prior blockers:** later rounds verify whether each prior blocker is closed and whether the fix broke adjacent behavior. Do not recheck «В отдельную задачу» or «Можно проще», and do not hunt for new topics.

## Finding Format

Each finding must include:

- Tier: `blocking`, `proposed-fix`, `decision`, or `fyi`.
- In handoff, finder marks «по сути» or «по формулировке»; absent mark means substance. Blocking findings carry priority P0/P1.
- Artifact: Project, PRD, Tech Spec, Issue, or Ship.
- Evidence: short quote or artifact section reference.
- Impact: what goes wrong if ignored.
- Recommendation: concrete next action.
- Owner workflow: `mono:tech-evaluation`, `mono:discovery`, `mono:handoff`, `mono:implement`, `mono:preflight`, `mono:ship`, `mono:deploy`, `mono:issue`, or human decision.

## Report Shape

Use `templates/review-output.md`.

Do not emit `PASS`, `FAIL`, or `BLOCKED` as the main review status. Those words belong to `mono:check`.

Allowed review verdicts:

- `ready`
- `advisory-ready`
- `needs-fixes`
- `blocked`
