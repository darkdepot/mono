# Second Voice launch

Use [role:second-voice](model-policy.md#roles) on request or for a contested
decision (an optional orchestrator countercheck, package review or stage check).
Second Voice is opt-in, never mandatory before writing a package, approving a
stage or starting work. Pass the actual host and the family of the content
author (the Handoff author for a package, the version author for an approval,
or the stage session family).

When invoked for an optional [approval countercheck](orchestration-stages.md#approval-countercheck),
one pass is usually enough (at most two rounds if a follow-up check is requested).
The orchestrator decides any remaining disagreement and records its reason and
the reviewer's note with the approval.

Write the task and exact draft to a prompt file. Include needed source text or
absolute paths into the product repo. Pass Linear material as text because the
review process has no connectors. Save the prompt, a new log and the result of each call directly in
`~/.mono-agent-workflow/decisions` (create the directory with mode 0700).
Codex requires this location for the stream and the matching rollout.

```bash
node "<pack>/scripts/agent-launch.mjs" second-voice --host "<claude-code|codex>" \
  --author-family "<claude|gpt>" --config "<repo>/.agents/mono-workflow.config.json" \
  --work-started "<stage-or-approval-start-ISO>" \
  --prompt "<prompt-file>" --log "<new-log.jsonl>" > "<new-result.json>"
```

The launcher resolves the current product choice and starts a fresh process
on that family. Claude uses `claude -p --strict-mcp-config` with read tools and
an empty MCP config. GPT uses `codex exec` with the [U1 probe flags](../scripts/fixtures/codex-gpt-rights-probe/README.md#флаги-и-изоляция)
and a private Codex home using the existing subscription login. It uses the
code reviewer's tool overrides and bundled model catalog rewrite to disable
delegation. Its rollout is copied next to the stream log. Keep the command on the foreground where
required by the stage. Each review process gets 600 seconds. Allow extra time
for route checks before launch. If the host yields while the command is
running, wait for that command to finish.

Pass the original stage start for package and page reviews, or the start of
the approval for its countercheck. Keep it across rounds. Pass
`--round <number> --round-limit 3` for package review and `--round <number>
--round-limit 2` for counterchecks. The task shows the helper's UTC start and
600-second limit, time since the case started and «попытки нет». For a delivery
helper pass its context using `--delivery-root` and `--delivery-issue` as well.
For a custom catalog pass the installer's registered absolute `--products-root DIR` or
`--root PRODUCT` even without a delivery. All catalogs in `~/.mono-agent-workflow/product-catalogs.json` apply.
Without a case start the prompt reports elapsed time from helper launch.

Keep the exit status and read the result file, including exit 1 with a blocker.
The JSON carries the `verdict`, objections in `conclusion`, model and session
evidence. Exit 0 accompanies `approve`. A `block` returns exit 1 and names the
role, model and blocker on stderr. A launch refusal or incomplete answer
returns nonzero with a reason on stderr and empty stdout.
Inside a read-only Codex check, finished commands exiting nonzero — including
`diff` exit 1 ("differences found") and empty searches — are normal results,
not tool failures; only real tool failures (such as `diff` exit > 1, launch
failure, an unfinished command or a broken tool call) fail the check.
An observed Codex helper call, including an unfinished call, returns
«второе мнение вызвало помощника» with empty stdout.

Keep `recordNote`, when present, for either verdict. Add it verbatim as the
visible line «противовес той же семьи» in the stage document, approval
comment or package record, as directed by the stage. Confirm the line during
read-back.

Second Voice is opt-in and advisory: an unavailable route, missing conclusion or
`block` does not force repeat rounds or stop writing unless the owner explicitly
asked to wait for it. Record how any relevant objection was addressed or why the
author proceeded, and keep the record owned by the stage or orchestrator.
