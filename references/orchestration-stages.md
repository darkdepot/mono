# Orchestration Policy: Stages

Part of the `mono:orchestrate` control-plane policy. `references/orchestration.md`
holds the always-read part and the map of parts. Read this part before launching or
answering a pre-delivery stage agent, and before any `by=orchestrator` record.

## Director Discovery

Run the chain through stage agents one Project at a time while delivery waves
continue. Deferred Projects wait for their return condition or owner return.
Launch prompt states owner context, exact stage-agent and scout names, product,
source inputs and round. Owner-led next stages remain in the same session, except
Design in a separate session whose parent ran Discovery. A delegated stage ends
with a verified record and selected transition; the orchestrator launches the next
stage session. A Discovery callback from Design/Tech Evaluation is performed in
that session under Discovery rules, with orchestrator's version-bound reason and
countercheck for PRD approval. Preserve partial Design → Discovery → Design recovery;
return only after the stage's own record is confirmed.

Every PRD approval decides design then size; `next=design` goes to Design then
ordinary/large work to Tech Evaluation, tiny work to Handoff. Not-needed routes
by size. Read size through the mapping in `skills/discovery/references/prd.md`;
write new Russian names, never reassess or rewrite old PRDs without reapproval.
Routing follows recorded `next=`, not the size word.
Reapproval invalidates lower records when the route changes. Run `route`
before exemptions, then verify required records in chain order. PRD without
`next=` retains the router's old path. Handoff verifies effective `mono-tech` for
current PRD and consumes a valid record without another offer. Only absent/invalid
tech with ordinary/large size gets a contextual text question about starting Tech Evaluation.
Consent opens that old path; without it no package or continuation.
Tech Evaluation owns new Tech Specs; Handoff consumes them and owns package repair.
A changed tech page returns to its owner; class 3 repair needs a new authorized start.

Stage agents use the same dialogue as owner sessions. Their last turn contains
the result, position and one contextual question as its final message. Reply in words with a reason on that
version; agent records `by=orchestrator`, reason and countercheck outside fences,
then reads back. Idea requires the owner: show the stage description verbatim as the orchestrator's final message, then relay that text, the actual question and the verbatim owner reply. A paraphrase is insufficient; without the owner's words no Idea approval. The relay stays in the task; in Linear the stage writes «Решение владельца: …» per `references/owner-dialog.md`.
The same owner-only exception applies to `mono:issue`: show its short result
verbatim as the orchestrator's final message, relay the shown text, question and
verbatim owner reply to the stage. The orchestrator never approves a projectless
Issue, even under a Project delegation. The stage confirms the answer and returns
the authorized transition; the orchestrator launches the worker only after that.
Do not relay other stage questions to the owner. After every other stage send the owner
its R1 result (conclusion, decisions, exclusions/reason, next, link; 120 words,
Handoff 150), plus «Утвердил сам, потому что…». Decisions on their behalf come first:
«Решил за тебя: …, потому что …». Show exceptions and deferred/irreversible choices.

Handoff asks a contextual question about starting work.
Only explicit owner words delegating work record
`by=owner` and transfers delivery to the orchestrator. A delegated Project accepts
orchestrator start with reason/countercheck; under «веди до Handoff» relay the start
question to the owner. Ready alone never starts delivery.

## Stage agent permissions and visible dialogue

Use `templates/stage-agent.md` and its adjacent `templates/stage-helper-hook.mjs`.
The template is outside `agents/` so the plugin cannot register placeholders.
Build stage and scout definitions under `~/.claude/agents/` using product/stage-specific
names, distinct from owner-session scouts. Use only exact tool names
from current host connections, no server wildcard. Default categories: files,
terminal, helpers, Linear, Paper, Wonder and Figma for design, web search. No mail, finance, browser,
screen, Desktop sessions or windows without owner action. Host-added tools (e.g.
`advisor`) are not owner connections and are outside the list. This limits direct
calls, not isolation; terminal remains for verification and the isolated second model.

Desktop names `mcp__<uuid>__…` differ from CLI `mcp__claude_ai_<Имя>__…`: assemble
for the orchestrator's host; wrong names mean no access. Map each allowed exact
name to its category and leave all other connections absent. For Design, map
these operations to exact names for each tool available to the stage:

- Figma: `whoami` from Figma, `create_new_file`, `create_session`,
  `get_libraries`, `search_design_system`, `use_figma`, `get_metadata`,
  `get_design_context`, `get_screenshot`. Include `get_figma_skill` when the
  host connector serves the skill.
- Wonder: `get_skills`, `get_design_context`, `create_file`, `open_file`,
  `create_page`, `get_components`, `create_components`, `update_components`,
  `get_design_tokens`, `create_design_tokens`, `update_design_tokens`,
  `get_artboards`, `create_artboard`, `update_elements`, `duplicate_elements`,
  `rename_elements`, `find_elements`, `get_element_tree`, `get_element_code`,
  `take_screenshot`, `finish_artboard`.
- Paper: `get_guide`, `create_file`, `open_file`, `create_page`, `get_basic_info`,
  `update_pages`, `arrange_pages`, `get_tokens`, `create_tokens`, `set_tokens`,
  `create_artboard`, `write_html`, `duplicate_nodes`, `get_jsx`, `export`,
  `list_comment_threads`, `get_comment_thread`, `set_comment_thread_status`.

The stage takes the tool from its task journal, owner words or product
`design.tool`. Otherwise it asks once and records the answer;
in a delegated project the orchestrator answers that question with a reason. Missing
selected tools stop the stage with an explicit alternative, never a silent switch.
New connections stay excluded until explicitly added. Scouts get their own exact allowlists plus read-only
restrictions. Launch prompt supplies their private names; stage uses only those.
`Agent(type)` does not restrict helpers: stage frontmatter must carry PreToolUse
matcher `Agent|Task`, invoking the hook with the allowed scout names. It reads
`tool_input.subagent_type`, rejects other types on stderr with exit 2. Copy the hook
to `<orchestrator-root>/hooks/` when building definitions and put its absolute path
in the header; never use a versioned plugin-cache or session-temp operational path.

Fill the product, stage, scout names, tool list and hook placeholders. For each
definition, render the model and effort from current product settings:
`node <pack-root>/scripts/agent-launch.mjs render --host claude-code --role <role> --config <config> --definition <draft>`.
Use `stage-<stage>` for the stage and `scout` for each scout built from `agents/`.
Write the rendered bytes to the selected user definition only when they differ.

Before every stage launch run:
`node <pack-root>/scripts/agent-launch.mjs check --host claude-code --role stage-<stage> --config <config> --definition <file> --name <name> --session-started <ISO>`.
Use the actual host session start and loaded definition. Check exact tool names
against live host connections, hook bytes/path, scout names, current session
visibility and definition precedence. Launch the exact Agent name with its own
model and effort. If stale, rebuild and require a fresh orchestrator session
before delegation. Missing or unverified input stops that launch with the reason
while other Projects proceed. The stage checks every scout per
`references/scout-launch.md`. Before accepting the stage turn, verify its own
session record with `agent-launch.mjs verify --role stage-<stage> --host claude-code --config <config> --log <stage-log> --native`.
The record must show the resolved model. The verifier rejects any recorded
effort mismatch and reports `effort: null` when Claude did not record it.
An interactive Agent uses
its own transcript. For a print-mode startup probe with a neutral prompt, run
`agent-launch.mjs stage-probe` with the same role, definition, name and session
options as `check`, plus `--prompt <file> --log <new-jsonl>`. It explicitly passes
the resolved `--effort` to `claude -p --agent`, reads the model from `init` and
the response, and checks any recorded effort in the transcript from the same launch.
For later verification, use the saved stream with `verify --transcript <file>`.
Codex cannot select a restricted role/type for its subagent. Tell the owner
«Этапы делегированного проекта идут в Claude Code».

Append every stage/orchestrator message immediately to
`.claude/session-views/<этап>-<ключ проекта>-<круг>.md` in the product working
directory; link that file in each owner stage result. Not the orchestrator root:
Desktop opens chat file links only inside session folders. Check `git check-ignore`;
if unignored, append `.claude/session-views/` to the product `.git/info/exclude`,
leaving `.gitignore` unchanged. Do not use a child Desktop session for delegation:
the tested orchestrator session cannot launch it and messages cannot reach a
session launched by the orchestrator. Design under delegation is an agent too;
its end of turn returns control. Owner-led separate-session Design stays separate.

Settings check (`references/settings-check.md`): a stage agent you launch talks to
no person and does not run it; you run it at session start and every resume and
carry its text to the owner as is. You never answer it, delegated work included.

## Approval countercheck

Research start `by=orchestrator` is not approval: reason, no second model.
Before each orchestrator approval (PRD/renewals/Design callbacks, mockup, tech page,
package repair) and work start, run a different-family second model per
`references/model-policy.md`, read-only, foreground. It alone checks Discovery,
Design or Tech Evaluation versions; stage agents run no second model. Give result, exact approved text/version
(tech page with the Tech Spec draft, sources and scout report; ask what is
excess, which case is uncovered, any hidden owner decision, what breaks nearby,
whether Spec answers every PRD open question, whether the page reads without
technical words), PRD, earlier owner decisions, package review report for work
start and proposed reason. Ask the checker to label each objection «по сути» or
«по формулировке» itself; no label means substance. Pass text/local paths, never Linear links: no owner
connections. Resolve model/effort by policy; invoke:

```bash
codex exec --ignore-user-config --disable apps --skip-git-repo-check -m <модель> -c model_reasoning_effort=<усилие> -s read-only "<задание>" < /dev/null
claude -p --strict-mcp-config --model <модель> --effort <усилие> "<задание>" < /dev/null
```

`--disable apps` blocks default ChatGPT connectors even with user config ignored.

Record verdict with model and reviewed-text version outside fences in that same
approval comment, alongside reason; machine lines unchanged. Text or reason changes:
check again, with this sole exception at any size (mockups, repairs and
projectless Issues excluded). If all objections are explicitly
«по формулировке», agree to those named fixes; the stage applies only them as a
minor correction per `references/owner-dialog.md`, without another check round.
The approved version is the shown text plus only those fixes; bind the approval
to the corrected updatedAt/hash. In that same comment outside fences keep verdict,
model, reviewed version and «Поправки по формулировке: было → стало» with each fix.
Any substance objection or other text/reason change requires another round.
In a Project expecting one Issue reject a blocker only by source refutation
proving it wrong; “it was so before” is not refutation. Only the owner approves issue-only.
Explain objections without approving. Repeated objection on the same
point: decide (one-Issue blockers still require source refutation), retain
objection/rejection reason in record; first owner-result line:
«Решил за тебя: … вопреки второй модели, потому что …». No response after one retry:
no approval; report reason and continue other Projects. This countercheck is separate
from the unchanged package Second Voice dialogue below.

### Second Voice

For pre-write package review, delegate the critique to an independent fresh-context
Second Voice with the product brief, Linear links and repo read access. It reviews
the package; the orchestrator answers as product director. This dialogue protocol
does not run the Idea, Research or Discovery stages.

Model selection is mandatory and cross-vendor: the Second Voice runs on
a different model family from the orchestrator. A fresh context on the same
model is not a second voice. Resolve the model AND reasoning effort from the
selected policy row; never copy an effort literal into this consumer.

#### Claude orchestrator

Orchestrator on Claude → [role:second-voice](model-policy.md#roles).
Resolve from the immutable BASE config with the installed runtime before launch:

```bash
node <installed-runtime>/runtime.mjs --role second-voice --worktree <repo> --base <base-commit>
```

Require `modelRoutes.roles["second-voice"].engine` to be `codex` for this recipe.
Use its model/effort in a fresh Codex thread:

```bash
codex exec --json -c 'model="<second-voice-model>"' -c 'model_reasoning_effort="<second-voice-effort>"' "$(cat <review-prompt-file>)" < /dev/null
```

Replace both placeholders from the resolved route and record its fingerprint/base. Continue
with `codex exec resume`, preserving the requested launch pins. This is a
reviewer, not a worker: no worktree, Issue or registry entry. Record its
thread id, resolved role, requested model and effort, and round count in
discovery notes. On resume rebind or deliberately restart the dialogue and
end orphaned reviewer processes.

#### GPT orchestrator

Orchestrator on GPT → [role:second-voice-alt](model-policy.md#roles).
Use its exact model id and row effort through the Claude CLI, never an
alias or a floating latest selector:

```bash
claude -p --model <second-voice-alt-model> --effort <second-voice-alt-effort> "$(cat <review-prompt-file>)" < /dev/null
```

Replace both placeholders from this row before launch and continue the same
review session with its launch pins. This role is independent of the
Claude worker row; changing a worker never selects the alternative reviewer.

#### Unavailable route

A required pre-write package reviewer cannot be replaced by this fallback:
if the cross-vendor reviewer is unavailable, stop before package/Issue writes.
Only multi-Issue tiny packages may skip the advisory review with a recorded reason.

- Fallback, only when the cross-vendor model is unreachable (no Codex
  auth, or no Claude access): run the lens review in-session (product,
  engineering, and design lenses) and record the substitution and its
  reason in the discovery notes.
  A same-model Second Voice is not an acceptable fallback; an in-session
  lens pass is.

Dispatch shape per skill run: the reviewer role and the named skill; the
product brief and Linear links; repo read access; the instruction to
deliver questions and challenges as its final message — never through
user-question tools, there is no user on its side; and the required
closing verdict: strengths, top risks, contested items, recommendation.

Dialogue protocol: rounds of ask → answer → challenge, capped at 3
rounds per skill (guidance, not a gate), except single-Issue package review:
exactly one full round at any risk, including tiny, with both reviewers. Its
wording fixes need no round; P0/P1 substance fixes go only to their finder for
targeted recheck, rejection needs source refutation. Unresolved blockers stop
writing. Multiple-Issue packages keep the prior limit and tiny advisory reason.
After the cap, unresolved
disagreements that are Always-ask class go to the user as checkpoint
items; the rest the orchestrator decides, recording both positions under
«Решил сам:».

Boundaries: the Second Voice never talks to the user, never writes
Linear, and never dispatches or steers workers; it is discovery work and
pre-write package review, not stage work. Both roles carry the same
boundaries: reviewing a draft package never grants it a Linear write, an
owner conversation, or any authority over workers.

### Pre-write package review

The orchestrator's `mono:handoff` state has one mandatory Second Voice run
that is not discovery: the drafted package record and [execution Issues](lifecycle.md#задачи-этапов)
bodies, checked against the approved PRD read-only, go to an independent reviewer
next to `mono:review handoff`, BEFORE the orchestrator writes any of it to Linear.
Order, not preference: synthesize the draft, review it, fix the draft, then write,
set Ready and bring the owner the summary.

- The reviewer is a discovery agent under the Second Voice protocol above —
  fresh context, cross-vendor model, no worktree, no Issue, no registry
  entry — and it has no Linear-write capability and no owner contact.
  Findings return to the orchestrator, which applies accepted fixes to the
  draft package per `skills/handoff/references/review.md`. Reviewers also check
  every needed Tech Spec decision is in U and the single Issue references U
  numbers without retelling. Each finder labels substance/wording objections.
- Obligation follows `references/readiness-gates.md`: required for
  every risk with one Issue (both reviewers, one round); with multiple Issues,
  required for `standard`, `deep`, and `risky`, advisory for `tiny` with reason. The orchestrator cannot decide this gate away under «Решил
  сам:»; only findings inside it are its to accept.
- The reviewed subject is the draft, so none of the drafted bodies — package
  record, [execution Issues](lifecycle.md#задачи-этапов) — is written to Linear at review time.
  The Project entity itself may already exist, and stays available to the
  reviewer as surrounding context; what is absent is the drafted content, not
  necessarily the container. That absence is expected and is never reported as
  a missing artifact. Approved PRD already exists read-only; a PRD finding returns
  to Discovery for renewed yes in the package touch, per the pre-write `handoff` mode in
  `skills/review/SKILL.md`.
- Workers never run this review. They cannot spawn agents, and a worker is
  not independent of the package it was dispatched from.
- The work-start checkpoint stays a single owner touch, because the verdict
  is already applied when the summary is written.
