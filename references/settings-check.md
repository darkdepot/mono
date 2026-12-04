# Settings check

The settings check offers updates for old file shapes and model pins, and
collects the product's Greptile choice when the installed packs support it.
The check only reads. Run it at orchestrator session start (and every resume) and at the
entry of each stage while a person is in the conversation, before your first
question:

`node <pack-root>/scripts/settings-check.mjs --repo <product checkout>`

- Empty output: say nothing. A line `Проверка настроек …`: tell the owner in
  one line; the stage goes on either way.
- Otherwise show the owner the text above «Для агента» as printed, and get an
  answer on each item. The owner alone answers: a stage agent, a worker and the
  orchestrator never answer for them, delegated work included.
- Run the lines under «Для агента» only after the owner's own answer to that
  item: `apply` with the shown `--consent` for the «да» items (`--follow`,
  `--latest` only for the roles they agreed to), `refuse` for each «нет». A
  «нет» holds until the next pack release. No answer: nothing runs.
- `apply` exit 3: the files changed after the show; run the check again and
  show the new text. Exit 4: a reader of the file is still on an older pack;
  tell the owner what to wait for.
- After `apply` the settings file in the working tree changed: commit it the
  product's usual way. Rolling the pack back after that starts by restoring the
  file from the previous commit.
- No rewrite is offered while any installation, project copy, open session of
  the product or unfinished attempt reads the file with a pack that lacks the
  `fullSet` marker in `scripts/settings-defaults.json`; the text names what to
  wait for. Other computers are not polled: the text asks the owner.
- A stage agent launched by the orchestrator, and a delivery worker, do not run
  the check: the orchestrator runs it at its session start and carries the text
  to the owner.

## Greptile

The Greptile item can appear while `orchestration.ship.greptile` is absent from
`.agents/mono-workflow.config.json`. Showing it and running `apply --greptile`
require the running pack and every local reader to list `none`, `own` and
`on-demand` in `greptileModes` in `scripts/settings-defaults.json`. The first
release of the setting supports `none` and `own`, so the item remains hidden
until the release that supports all three.

- For «нет», use `apply --greptile none` with the displayed consent. It writes
  `{"mode":"none"}` to the main file, which ends the question across releases.
- For «оставить свою», use `apply --greptile own`. For «по вызову», use
  `apply --greptile on-demand` with the displayed `--branch-consent`.
  Both answers include `--audience external|internal` and
  `--security-review on|declined`. Ask for these choices if the product uses
  Greptile. The owner controls Security Review in the repository settings in
  Greptile. Mono records the answer and treats it as advisory.
- The check reads classic branch protection and effective rulesets for the
  default branch. A required Greptile check or unreadable rules hide the
  on-demand option and show the reason. Before applying on-demand, the
  command rereads the rules and checks the displayed token. Changed rules or a
  changed `.greptile/config.json` give exit 3 and require showing the question again.
- An on-demand answer also sets `autoReview: []` in `.greptile/config.json`
  and preserves its other keys. The answering session commits the settings
  through an ordinary product PR. Both files take effect from the default
  branch when the PR merges.
