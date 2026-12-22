# Second Voice launch

Use [role:second-voice](model-policy.md#roles) for an orchestrator countercheck,
a Handoff package review or an owner-led stage. Pass the actual host and the
family of the content author. For a package this is the Handoff author. For an
approval check it is the author of the exact version under review. In an
owner-led stage with one model it is the family of the stage session.

For [approval counterchecks](orchestration-stages.md#approval-countercheck) and
pre-write package review, count every round first with
`node "<pack>/scripts/orchestrator/rounds.mjs" next --root "<orchestrator-root>" --subject "<project-uuid>:<stage|package>"`
(hard limit: 2 rounds per subject; a new text version does not reset the count;
round 3 refuses). Use round 2 only to check first-round objections or targeted
blocker fixes; route new topics to open questions or a follow-up. After round 2
with `block`, the stage lead decides and records the reason and reviewer
disagreement (owner-list disputes go to the owner).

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
`--round <number> --round-limit 2` for both package review and counterchecks. The task shows the helper's UTC start and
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
An observed Codex helper call, including an unfinished call, returns
«второе мнение вызвало помощника» with empty stdout. The call leaves the
mandatory check without a conclusion.

Keep `recordNote`, when present, for either verdict. Add it verbatim as the
visible line «противовес той же семьи» in the stage document, approval
comment or package record, as directed by the stage. Confirm the line during
read-back.

For a mandatory approval countercheck or pre-write package review, a missing
conclusion holds approval or the write. After round 2 with `block`, the stage
lead decides and records the reason and the reviewer's disagreement (owner-list
disputes go to the owner).

For advisory checks, identify the check as advisory in the stage record and
explain how each blocker was addressed or remains a limit on the recommendation.
The stage or orchestrator owns the record and read-back.
