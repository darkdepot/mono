# Settings check

The settings check diagnoses model routes, offers updates for old file shapes and model pins, and
collects the product's Greptile choice when the installed packs support it.
The check only reads. Run it at orchestrator session start (and every resume) and at the
entry of each stage while a person is in the conversation, before your first
question:

`node <pack-root>/scripts/settings-check.mjs --repo <product checkout>`

- Empty output: say nothing. Tell the owner about lines beginning with
  `Проверка настроек`. The stage goes on.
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

## Model choices

The startup check reports model and login problems for the roles the session
can call. A caller that knows its roles can pass `--roles ROLE,...`.
Use `--host claude-code|codex` when the session host needs to be explicit.
The check merges the main file with its choices file before resolving routes
and reports unknown role names in either file.

`settings.mjs choose` and `settings-check.mjs apply` probe only model routes
the save changes. For Codex, the probe reads the bundled list and the live list
of account models. The live list is available when `codex debug models` succeeds
and the model identifiers and supported reasoning levels match the profile's
`models_cache.json`. A model in both lists uses the live list for its reasoning
effort. When the live list is unavailable, the bundled list can still admit
models and the probe reports «живой список недоступен» for a model missing
from the bundled list. For Claude, the probe uses the pack's
`models.claudeModels`. It then checks the subscription login for each
profile used by the changed routes. A Claude CLI worker and the process that
checks its PR remarks use the default profiles, including the default Codex
catalog when the PR remark checker runs on Codex. Review route changes also
check the existing constraints for the reviewer and checker as a pair.
An explicit `orchestration.transport` in the main settings file can conflict
with the selected family of `worker-default` or `worker-complex`. A change
to the transport or worker roles must resolve any such conflict. Other saves
warn that the affected worker will fail to launch until its settings are fixed.
Startup reports a conflict as an error for each callable worker it affects.
Without an explicit transport, the ordinary and complex roles select their
transports independently, and startup checks each transport they use.
Unknown names, the wrong family, unsupported effort, a
missing CLI, a logged-out CLI and API-key login are reported with the role.
An inconclusive login check reports «вход проверить не удалось» and allows
the save. A CLI returning ENOENT is reported as missing.

The probes run before the settings lock. Under the lock Mono compares the
bytes and presence of both product files with what it probed. On a concurrent
edit, `choose` computes and checks the new result. `apply` needs fresh consent
when either file changed since the owner saw it. A refused model choice
leaves both files as they were.
An approved rewrite can move a saved model, engine or transport, and effort
from the choices file into the main settings file.

Saving a stage role requires every local Mono reader to understand that role.
The same inventory used for `fullSet` covers installed packs, project copies,
open sessions, and unfinished attempts. A wait names the affected reader.

Mono uses the existing read-only subscription probes.

| Engine | Command | Subscription response |
| --- | --- | --- |
| Codex | `codex login status` | `Logged in using ChatGPT`, exit 0 (observed in 0.172.0). |
| Claude | `claude --safe-mode --setting-sources '' auth status --json` | `loggedIn: true`, `authMethod: claude.ai`, exit 0 (observed in 2.1.335). |

`models.unreleasedGptRoles` lists the six stage roles and `scout`. A save
refuses an explicit GPT choice for those roles with «вынесено в отдельный
проект». A rewrite also checks saved choices in the effective settings of
both files, including choices whose routes stay the same. The scout follows
its host by default, including GPT in Codex. Owner-led stages in Codex run
in the host session. `models.claudeCodeGptScoutKinds` is empty. Run the
[GPT rights probe](../scripts/fixtures/codex-gpt-rights-probe/README.md)
before releasing stages or scouts on GPT.

GPT QA for `web` and `mobile` receives the same refusal. For a recipe found
only in the pack registry, a GPT choice receives «перенеси рецепт в конфиг
продукта». A terminal recipe in the effective product settings allows saving
the GPT choice. [Launch](qa-gpt-launch.md) requires that recipe on `origin/main`.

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

## Linear estimates

`linearEstimates.scale` in `.agents/mono-workflow.config.json` (or
`.agents/mono-workflow.choices.json` on old-shape configs, read via
`settings-show.mjs --repo <product> --json` / `readSettings`) selects the
Linear estimate mapping table used by Handoff and post-QA polish (`scripts/linear-estimates.mjs`):
`tshirt` (default when omitted), `fibonacci`, `exponential`, or `linear`.
The setting is only needed when a team uses a scale other than T-shirt.
`project-config.mjs --check`, `settings-check.mjs`, `settings-show.mjs`, and
`settings.mjs choose` reject unknown scale values, `null`, non-objects, and
unknown keys inside `linearEstimates`. Zero and extended scale values are
never produced.

## CI verification boundary

`orchestration.delivery.ciVerification` (`{ "check": "<name>", "waitSec": <seconds> }`,
default `null`) lets review rounds read full verification from CI on the exact head
instead of running full verification on the host. The settings check accepts it only
when `orchestration.delivery.releaseVerification` is `true` and every releasing target
in `deploy.targets` goes through a Mono release step (`pack` or `local`, optionally
alongside `none`, with at least one `pack` or `local` target); merge-released targets
such as `vercel` and `none`-only target lists are refused with a reason.

Each attempt pins `ciVerification` from BASE at dispatch; turning it off applies only
to new attempts while in-flight attempts finish under their pin. Turning off
`orchestration.delivery.releaseVerification` is refused by the settings check and by
`dispatch.mjs --preapply` while `ciVerification` is enabled or any unfinished attempt
in the product registry carries a `ciVerification` pin; `pack-release.mjs` and
`pack-install.mjs` keep treating release verification as enabled and report the reason.
