# Second Voice launch

Use [role:second-voice](model-policy.md#roles) for an orchestrator countercheck,
a Handoff package review or an owner-led stage. Pass the actual host and the
family of the content author. For a package this is the Handoff author. For an
approval check it is the author of the exact version under review. In an
owner-led stage with one model it is the family of the stage session.

Write the task and exact draft to a prompt file. Include needed source text or
absolute paths into the product repo. Pass Linear material as text because the
review process has no connectors. Use a new log file per call and keep it
alongside the draft in the stage scratch directory.

```bash
node "<pack>/scripts/agent-launch.mjs" second-voice --host <claude-code|codex> \
  --author-family <claude|gpt> --config "<repo>/.agents/mono-workflow.config.json" \
  --prompt "<prompt-file>" --log "<new-log.jsonl>"
```

The launcher resolves the current product choice and starts a fresh process
on that family. Claude uses `claude -p --strict-mcp-config` with read tools and
an empty MCP config. GPT uses `codex exec` with the [U1 probe flags](../scripts/fixtures/codex-gpt-rights-probe/README.md#флаги-и-изоляция)
and a private Codex home using the existing subscription login. Its rollout
is copied next to the stream log. Keep the command on the foreground where
required by the stage and allow the full command timeout.

An exit of 0 returns JSON with `verdict: approve`, the `conclusion`, model and
session evidence. Use it for that version only. Read the conclusion and
resolve its objections before the approval or package write. Include
`recordNote` verbatim when present, as the line «противовес той же семьи» in
the same record. This also applies to the owner-led stage record when the
check ran successfully. An incomplete result, launch refusal or `block`
returns a nonzero exit with the role, model and reason. When a check is
mandatory, stop before approval or package writes until there is an
unblocked conclusion. For an advisory check, follow the stage's rules for
logging the outcome and proceeding. The stage or orchestrator owns the
record and its read-back.
