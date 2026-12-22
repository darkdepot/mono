# Orchestration Policy: Stages

Part of the `mono:orchestrate` control-plane policy. `references/orchestration.md`
holds the always-read part and the map of parts. Read this part before launching or
answering a pre-delivery stage agent, and before any `by=orchestrator` record.

## Director Discovery

### Short package in one context

For a clear idea, one orchestrator session prepares the whole package directly:
write one short decision (goal, key constraints, non-goals, risk) and the
execution Issues (each with its goal, dependencies/`Blocked by`, expected outcome
and verification criteria) in Linear, without spinning up separate stage agents
or retelling context across Idea → Research → Discovery → Tech → Handoff.
Check gaps inline while writing; do not run mandatory separate `mono:review`,
`mono:check` or Second Voice before writing or starting.

Open an additional stage skill only for a real gap:
- missing internal/external facts → `mono:research`
- open product choice or trade-off → `mono:discovery`
- UI screens or visual states → `mono:design`
- risky/irreversible architecture choice → `mono:tech-evaluation`
- large slicing or package repair → `mono:handoff`

### Optional stage-agent chain

When a Project explicitly needs separate stage sessions, run only the needed
stages while delivery waves continue. Deferred Projects wait for their return
condition or owner return. A delegated stage ends with a verified record and
selected transition; the orchestrator continues from it. Unclear Idea scope,
first-product exemplars, new taste rules and the owner's explicit stop stay
with the owner; their words reopen any approval.

Ordinary Projects and «веди до Handoff» require owner start (`by=owner`).
Delegated Projects allow orchestrator start (`by=orchestrator`) with a reason;
no mandatory countercheck is required. Ready alone never starts delivery. After
a delegated stage or short package, send the owner a concise summary with
«Утвердил сам, потому что…» and lead with «Решил за тебя: …, потому что …» for
owner-visible choices.

## Stage agent permissions and visible dialogue

In Workbench first apply [the session checks](workbench.md).
Use the active bundle and its exact names, skip manual rendering and
session-view copies. Keep the visible owner dialogue. The following
manual assembly and session-view instructions apply to other hosts.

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
options as `check`, plus `--prompt <file> --log <new-jsonl> --work-started <stage-start-ISO>`. It explicitly passes
the resolved `--effort` to `claude -p --agent`, reads the model from `init` and
the response, and checks any recorded effort in the transcript from the same launch.
For later verification, use the saved stream with `verify --transcript <file>`.
Codex cannot select a restricted role/type for its subagent. Tell the owner
«Этапы делегированного проекта идут в Claude Code».

Outside Workbench append every stage/orchestrator message immediately to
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

## Workbench role bundles

For every registered product use the [full installation](install.md#mono-in-linear-workbench)
and a new chat in the selected profile. Never prepare files during a stage.
A missing or incomplete installation stops the role until recovery.

For isolated probes follow the [candidate setup](../HANDBOOK.md#workbench-role-validation)
outside chats. Keep the real HOME and profile. Use only the temporary names
and the candidate's `--probe` commands. Pass scout tasks as text.
Only Discovery may call its builder. Workbench uses only `mcp__linear__`.
If an independent pre-write package review (`mono:review handoff` or Second Voice) is explicitly requested, run it read-only on the draft before publication under [its review rules](../skills/handoff/references/review.md). Never add a reviewer to the stage's helper list or substitute a scout.
See the [bundle and release checks](../HANDBOOK.md#workbench-role-validation).
Do not change working profiles or the Desktop and CLI launch paths.

## Approval countercheck

Independent countercheck via [Second Voice launch](second-voice.md) is **opt-in**:
run it only when explicitly requested by the owner or orchestrator, or when a
decision is genuinely contested. It is never mandatory before stage approvals,
package writes, delegated small fixes, or work start.

When requested, count every round with `scripts/orchestrator/rounds.mjs next --root <orchestrator-root> --subject <project-uuid>:<stage>` (hard limit: 2 rounds per subject; a new text version does not reset the count; round 3 refuses). Run Second Voice read-only on the exact text/version (pass text or local paths, never Linear links), address useful objections, and record the verdict, model, reviewed version and any `recordNote` outside fences in the approval comment. Do not run repeat rounds solely to satisfy a write gate: after round 2 (or earlier if disagreement remains), the stage lead decides and records its reason and the reviewer's disagreement (owner-list disputes go to the owner).

For an issue-only approval, apply the [delegated small-fix rule](issue-only-lane.md#delegated-small-fix).
The orchestrator checks that the fix restores the approved criterion within
scope and records its reason. Other issue-only work waits for the owner.

### Second Voice

When an independent critique of a draft package or contested decision is
requested, invoke [Second Voice launch](second-voice.md) in a fresh read-only
session with the actual host and author family. Read the JSON even on exit 1.
When Second Voice compares files (for example with `diff`), exit code 1 means
differences were found — a normal result, not a tool failure; only exit code
above 1 or a launch/execution failure is a tool error. Carry any `recordNote`
into the visible record.

#### Unavailable route

Because Second Voice is opt-in, an unavailable route or absent conclusion does
not block writing a package or starting work unless the owner explicitly asked
to wait for it. Record «без второго мнения» with the reason and proceed.
When package review runs, count rounds via `scripts/orchestrator/rounds.mjs next --root <orchestrator-root> --subject <project-uuid>:package` (hard limit: 2 rounds; new text version does not reset count; after round 2 the stage lead decides and records reason/disagreement).

Boundaries: Second Voice never talks to the user, never writes Linear, and never
dispatches or steers workers.

### Pre-write package review

Pre-write package review (`mono:review handoff` and/or Second Voice) is
**opt-in** at every risk level, including single-Issue and `tiny`/`standard`/`deep`/`risky`
packages. Write and start straightforward packages directly after inline gap
checking; invoke pre-write review only when explicitly requested or when the
slicing/risk is contested.

- When invoked, the reviewer inspects the draft package record and execution
  Issue bodies read-only against approved inputs (their absence from Linear is
  expected) per `skills/handoff/references/review.md`.
- No mandatory repeat round is required to write: apply accepted fixes, record
  dispositions when relevant, and publish.
- Workers never run this review.
