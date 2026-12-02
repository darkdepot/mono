# Settings check

The product's settings file may be of the old shape, or pin a role to an older
model name. One command notices both and prints what to propose; it writes
nothing. Run it at orchestrator session start (and every resume) and at the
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
