# Linear Lifecycle

## Order And Statuses

For a clear idea, one orchestrator session may prepare a short task package directly (short decision plus execution Issues with goal, dependencies, expected outcome and criteria) without running separate Idea → Research → Discovery → Tech → Handoff stages or mandatory separate `mono:review` before start. Open dedicated stage skills only when a real gap in facts, product choice, UI mockup or complex architecture exists. Delivery runs Implementation → review round (inside `mono:delivery`) → Ship → QA (when configured) → Deploy.

Project statuses: `Idea` until work/discovery starts; `Ready` once the package/Issues are ready (a workspace without `Ready` keeps `Discovery`); `mono:implementation` moves it to `Delivery`; `mono:deploy` completes it after the last shipment. Close sets `Canceled`; defer keeps the status. One owner consent on Idea (`mono-idea: approved ... consent=start`, or a legacy Idea record) authorizes preparation through work start (`by=idea`, plus legacy `by=owner`/`by=orchestrator` with reason) without separate stage/start consents; only owner-list questions ask the owner without blocking unrelated work. The owner's explicit stop always holds. Stage sessions and the orchestrator follow `references/owner-dialog.md` and `skills/orchestrator/references/stages.md`.

## Initiative

Owner intake has three routes: one projectless PR to `mono:issue`, one Project
idea to `mono:idea`, several Projects to `mono:initiative`. Initiative runs only
in the owner's session; the orchestrator neither launches nor approves it.
The stage first classifies the idea honestly as task, project or initiative and
routes the first two. For an initiative it sharpens the idea with the owner,
records the owner's approval of the shown initiative, then proposes a map of
Projects that each deliver complete value, records approval of the map and
creates/links map Projects in Idea. It never starts Projects.

Re-entry resumes from the first missing step and shows Project states from
Linear, status first: Canceled means отменён; Completed — завершён; Discovery,
Ready, Delivery and later work states — в работе. Idea with a valid recorded
Idea approval means разрешён к запуску; Idea without it — заведён; an item
without a Project — предложен. The path does not change Initiative status after
Planned or close it: completed Projects do not prove the result. Project
body/Brief exception is in PC-005/PC-013; stage writing and recovery live in
`skills/initiative/`.

## Idea

`mono:idea` (`skills/idea/SKILL.md`): turns a raw idea into an Idea Project with an
owner-approved, read-back `mono-idea` (`consent=start`) record and Brief, then
moves directly to Research without a second start question (or routes one-PR
projectless work to `mono:issue`). Optional check: `mono:review idea`.

## Research

`mono:research` (`skills/research/SKILL.md`): moves an approved Idea Project to
Discovery directly under Idea consent and writes one «Исследование» document.
Proceeds directly to `mono:discovery` (or `mono:handoff` on the old path)
without asking a start question, unless Research sets `outcome=hold`.

## Discovery

`mono:discovery` (`skills/discovery/SKILL.md`): turns the approved idea and
Research into a PRD with one `mono-prd: approved` (`by=idea`) route record
without a separate PRD consent, skipping Tech Evaluation by default
(`next=handoff` with a one-line reason; `next=tech-evaluation` only on an open
technical choice, irreversible change, or explicit request) and asking the owner
only on uninferable product/business/legal forks (or closes/defers the Project).
The old path is decided by records, never dates; product `discoveryGate.since`
no longer changes routing. Optional diagnostic: `skills/review/SKILL.md`, mode `discovery`.

## Design

`mono:design` (`skills/design/SKILL.md`): mockups for a PRD with
`design=needed next=design`, then one `mono-design: approved` (`by=idea`)
record routing onward (`next=handoff` with a one-line reason by default;
`next=tech-evaluation` only on an open technical choice, irreversible change, or
explicit request). Only first-product exemplars, new taste rules and
uninferable product choices ask the owner. Optional check: `mono:review design`.

### Record chain

When checking chain integrity on request or doubt (including opt-in `mono:review` readiness modes
`discovery`, `tech`, `handoff` and `delivery`), save raw Project and
complete comment responses with `offset` pagination and run:
`node <pack-root>/scripts/idea-gate.mjs route --mode fresh --dump <dir> --config <path>`.
Running `route` is optional for ordinary stages, not a mandatory pre-entry gate.
`requiredRecords` names the records to verify; route validates fields and
closed dictionaries, not freshness or stage completion. `bad-record` names the
writer stage to repair; it is never absence. The most recent approval by `createdAt`
wins; no fallback from a damaged newer one. A PRD without `design=` is the Design
old path, with or without `next=`. Records, never dates.

The chain follows the last approval: PRD → Design when required → Tech Evaluation
when named → Handoff. Record formats and
writing order live with their writers: `mono-prd: approved` in
`skills/discovery/references/prd.md`, `mono-design: approved` in
`skills/design/references/approval.md`, `mono-tech: approved` with its
`mono-tech-page` fence in `skills/tech-evaluation/references/spec.md`.

### Project Brief at stage entry

Research, Discovery, Design, Tech Evaluation and Handoff (including repair) read
the project Brief first, through the `Бриф:` URL in the Idea approval record.
No such line means the preserved old path. A URL requires its actual document with
the terminal `mono-brief` block bound to this project; missing/unreadable/wrong
binding is FAIL → Idea, never a substitute Brief or silent fallback. Format and
consent rules live in `references/brief.md`.

## Tech Evaluation

`mono:tech-evaluation` (`skills/tech-evaluation/SKILL.md`): skipped by default (`next=handoff` with a one-line reason); runs only on an open technical choice, irreversible change (`next=tech-evaluation`), or explicit request. Chooses one technical solution and writes the Tech Spec and `mono-tech: approved` (`mono-tech-page`, `by=idea`) directly under Idea consent without separate page approval (asking the owner only on owner-list choices). On PRD edit re-entry, checks whether page lines change first and re-records the same page immediately if unchanged. Optional check: `mono:review tech`.

## Задачи этапов

Задачи реализации (execution Issues) не включают задачи с меткой `Этап`.
Это определение действует для набора задач пакета, одобрения, ревью, проверок,
Issue set во всех классах правки и запуска работы. Создание задачи этапа само по
себе не меняет набор задач реализации и класс правки пакета.

Своя задача есть у Research, Discovery, Design и Tech Evaluation. У Idea и
Handoff задачи этапа нет. Роли: Idea — проджект-менеджер; Research и Discovery —
продакт; Design — дизайнер; Tech Evaluation — техлид; Handoff — тимлид;
Implementation — инженер.

Каждый этап первым шагом (Research сразу после проверки входа и перехода из Idea) ищет свою задачу по проекту, метке `Этап` и началу
названия: `Research:`, `Discovery:`, `Design:` или `Tech Evaluation:`. Название
целиком: `Research: <проект>`, `Discovery: <проект>` и так же для остальных.
Открытую берёт, закрытую при повторном входе открывает. Исключение для Discovery:
перенос отложенного пункта по утверждённой странице техлида дописывает комментарий
решений закрытой задачи без открытия (`skills/discovery/references/prd.md`).
Другое исключение: отложенная,
у которой условие возврата не наступило и владелец её не вернул; этап говорит,
до чего отложено, и останавливается, задачу не открывает. Нет задачи: заводит по
[шаблону задачи этапа](../templates/stage-task.md), исполнитель — владелец.
Предыдущий этап задач не заводит; каждый отвечает только за свою.
При создании и смене статуса передавай в `state` точное имя из списка статусов команды. Тип статуса для этого не подходит.

Метку `Этап` ищет в команде первый этап, которому она нужна; если её нет,
создаёт. Задача этапа без ветки и PR: поручение роли, журнал в комментариях,
результат в документе проекта. В конце этапа задача закрывается в Done.
Research проверяет вход до любых записей и при отказе задачу не заводит: причина
только в сессии. У остальных этапов при отказе входа (проверка идеи или Research)
в задаче записываются причина и куда дальше, затем она закрывается. Каждая запись
читается обратно.

## Handoff

`mono:handoff` (`skills/handoff/SKILL.md`): reconciles the inputs, slices
execution Issues, writes one package record, sets Ready and writes the start
record (`by=idea`, or `by=owner`/`by=orchestrator`) directly under Idea consent
without asking a separate start question (asking only on open owner-list items).
It writes no PRD or Tech Spec, changes no code and never moves the Project to
Delivery. A legacy package keeps its Tech Spec, approval and repair rules.

Optional diagnostics: `mono:review handoff` on request only.

## Artifact Repair

Repair an existing Project-first package through `mono:handoff` and
`references/repair-machine.md` without reopening ordinary package creation.

Required:

- Exact before/after preview grouped by stable ID and a proposed class with
  evidence.
- Class 1 preserves approval and Issues.
- Class 2 stops or quiesces every affected active worker before any repair
  mutation, then synchronizes affected implementation-critical Issue snapshots,
  re-derives fingerprints, and stales review receipts / preflight results issued before the
  repair.
- Class 3 stops workers, supersedes approvals, invalidates dependent artifacts,
  and requires a new authorized start on a new summary. A legacy package moves a Delivery
  or Ready Project back to Discovery and needs a new approval in its old format; a
  package record keeps or returns it to Ready. After the start a PRD change waits
  until Handoff has stopped affected work; then Discovery writes it.

Forbidden:

- Downgrading ambiguity or risk growth below class 3.
- Using handoff repair for issue-only body renewal; that belongs to
  `mono:issue` and its create-then-approve transaction.
- Using handoff repair for accepted pre-ship drift; that remains owned by
  `mono:ship`.
- Letting a stale-contract worker continue or shipping on a pre-repair
  review receipt.

Optional diagnostics: `mono:review artifact` and `mono:review repair` on request or when class is contested.

## Issue

Create the one-PR execution contract.

Required:

- Issue attached to the Project.
- `Прочитать сначала` / Read first context.
- `AFK` or `HITL` readiness with the exact human dependency when present.
- Dependencies and blockers.
- Review-gate record.
- Context snapshot from Project, PRD, and the package record (legacy: Tech Spec or exception).
- Current vs desired behavior plus reproduction or baseline for bug/perf work.
- Key contracts when they matter for implementation.
- Concrete validation.
- Project, PRD and Tech Spec references per [references/linear-links.md](linear-links.md).

Forbidden:

- Attached PRD or Tech Spec documents on the Issue.
- Bare document URLs without their exact titles (`references/linear-links.md`).
- Code changes before the Issue is sufficient for another agent.

Optional diagnostic: `mono:review issue` on request only.

## Delivery

`mono:implementation` (`skills/implementation/SKILL.md`) starts Delivery from approved
execution Issue(s) after the authorized start per PC-016/019 (legacy: package
approval) covers the current Issue set. Start from Ready; Discovery is accepted for a
legacy Project or a workspace without Ready, with package checks passed. It moves the
Project to Delivery and never creates PRs, runs pre-ship review/check, deploys or
closes out. The code review round (`scripts/code-review.mjs` roles) runs inside `mono:delivery`;
independent QA (`mono:qa`) starts in parallel with review from the confirmed code
report by default (`qa.earlyStart`, opt out with `false`), and merge waits for both.

Optional diagnostic: `mono:review delivery` on request only.

## Preflight

Prepare the local implementation branch for ship without taking over PR lifecycle.

Required:

- Approved Linear Issue(s) and implementation output.
- Branch/worktree state inspected.
- Local diff compared against Project, PRD, Tech Spec, and Issue.
- Targeted tests/checks run or explicitly reported as not run.
- The collection's read-only review round by [role:code-review](model-policy.md#roles) ([role:code-review-checker](model-policy.md#roles) for P0/P1 of a `risky` task, urgent PR remarks from any bot in a managed Greptile on-demand attempt or escalated by `remark-check`, and serious PR remarks named in a task change, on either path) ends `clean` or `clean-with-successors` within two rounds and verification passes, or preflight parks.
- Commit state reported, with commits created only when safe and configured.
- Passing review receipt and preflight status reported (`ready`, `blocked`, `drift-candidate`, or `needs-human`; no manual Linear certificate).

In orchestrated delivery (`mono:delivery`), the code review round (`gate.mjs preflight`) is mandatory before `mono:ship` and auto-merge to produce a passing review receipt for `HEAD`; standalone `gate.mjs ship` accepts optional `preflight` in the JSON request without a manual Linear certificate.

## Ship

`mono:ship` (`skills/ship/SKILL.md`) moves the PR out of draft and checks host branch-protection requirements and latest `HEAD` checks in one pass (without waiting for Greptile, a second checks poll, second admission, manual certificate, or duplicate Linear write). The Ship report is built directly from the PR (`ship-pr.mjs report`). It never merges, deploys, closes Issues or records deploy evidence.

Next: `mono:deploy`.

## Deploy

After green Ship, `mono:deploy` merges, proves delivery, closes the Issue and retires the worker after closeout.
Rules, outcomes and owner lines live in [skills/deploy/SKILL.md](../skills/deploy/SKILL.md) and its references.

## Orchestration

Optional mode: `mono:orchestrator` runs one control-plane session per
product, prepares short task packages directly for clear ideas (opening stage
skills only on real gaps), and sequences delivery through delegated workers.

Required:

- Delivery workers write and read back their own Issue reports, comments and
  statuses. For worker delivery, the orchestrator writes handshake start moves, «Изменение задачи» (including screen-check mismatches, with no Issue comment for `passed`), «Живой прогон: …», and confirms QA publications (each tester publishes its own saved report, certificate and main recording; the orchestrator reads back and runs `confirm-publication`).
  When optional pre-delivery stage agents run, they write and read back their own records.
- Honor the owner's explicit stop at any point. Idea approval, uninferable product/business/legal forks, new taste rules, first-product exemplars and `AGENTS.md` hard lines stay with the owner (without blocking unrelated work). After Idea consent (`mono-idea: approved ... consent=start`, or legacy approval records), preparation and work start proceed directly (`by=idea` or `by=orchestrator` with reason).
- Second Voice / countercheck and `mono:review` are opt-in (on explicit request or for contested decisions), never mandatory before approval, writing or starting work. When run, `scripts/orchestrator/rounds.mjs` is available as an optional counter (not a write gate; after round 2 the stage lead decides and records reason/disagreement); record verdict, model, version and any «противовес той же семьи» outside fences in the comment.
- In Workbench never store chats or link conversation files.
- Deploy approval follows configured policy.

Forbidden:

- The orchestrator performing implement/preflight/ship feature-code work itself.
- Workers orchestrating: spawning sub-workers or managing other sessions.
- Moving delivery stage ownership: Delivery Start stays with `mono:implementation`, PR
  lifecycle with `mono:ship`, merge/deploy and closeout with `mono:deploy`.

## One Delivery Context

For orchestrated work dispatch `mono:delivery` once. Its code, preflight and ship phases retain the owners and order above. Each phase publishes its capsule; the worker writes its Linear records and advances only after reading them back, and a review round request waits for its result with `wait-round`. In-phase barriers preserve drift-before-ready, ready-before-review and In-Review-after-ready ordering. Recover the same phase after interruption; final status is green or parked with a dictionary reason, read back from Linear in the same orchestrator turn.
