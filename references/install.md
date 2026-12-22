# Plugin Installation and Compatibility

## Design tools (MONO-319)

Connect Paper, Wonder and/or Figma (the owner's Figma connector, no new access)
to the session that runs `mono:design`; verify the selected tool is visible after
starting a fresh session. Owner words for this task override product `design.tool`.
With no `design.tool` and no tool named, Design asks once «Paper, Wonder or Figma»
with its advice and records the answer (or the tool named in that first task)
through `node <pack>/scripts/settings.mjs choose --repo <product> --set design.tool=<tool> --if-unset`: into the
choices file while the main file has the old shape, otherwise into the main file.
The product commits it its usual way. Missing selected tool stops with a reason
and a spoken offer of an alternative. Rebuild stage-agent exact allowlists for the
available tools of all three instruments; restart the orchestrator session before
launching the updated definitions.

The stage reads only the selected instrument's reference, uses its sandbox file
and a page per task, and stores sandbox links as service lines in product design
memory. Switching either way redraws from screenshots and preserves old versions;
a switch after approval needs a new round and approval. Wonder feedback arrives
in the stage session with consent before taste rules are stored. Its built-in
chat may lead the stage only when Mono and Linear are visible there.

Figma PNGs come from `get_screenshot`: its `image_url` is short-lived and is
downloaded at once with `curl -f -L`; the default long side is at most 1024 and
`maxDimension` raises it. Figma remarks arrive as stage-session messages, as in
Wonder. Page order, the «✓» mark and main-file assembly in Figma wait for the
first live task. Approval records `tool=figma canvas=<page link with node-id>`.

Wonder PNGs come from the client-saved full screenshot or a locally rendered
artboard with its context tokens, file fonts and root fill. The agent compares
the rendering with the Wonder screenshot; mismatch stops approval. Whole screens,
Codex file capture and built-in chat remain for the first live task after release.
The scenario harness stays on Paper; `paper.fileIds` explicitly lists allowed test
files, sandbox first. Do not use an owner file or add Wonder to this harness.

## Source Of Truth

Install from the GitHub marketplace repository `darkdepot/mono`, never a local
folder. The version cache is `packRoot`; the marketplace clone is
not. The plugin has the repository layout: `skills/`, `references/`, `templates/`,
`scripts/`, `hooks/`, `AGENTS.md`, `VERSION`. Plugin manifest versions
(`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`) track the stable
entrypoint independently from bundle `VERSION`.

### Stable Codex / ChatGPT entrypoint (`scripts/codex-entry.mjs`)

For side-by-side releases (`~/.mono-agent-workflow/releases/current.json`),
`scripts/codex-entry.mjs` connects a Codex profile (`CODEX_HOME`) through an
independent stable entrypoint (`<CODEX_HOME>/skills/mono-entry/`) without
modifying `<CODEX_HOME>/config.toml` or deleting existing plugin caches:

```bash
node scripts/codex-entry.mjs install --codex-home "$CODEX_HOME"
node scripts/codex-entry.mjs resolve --codex-home "$CODEX_HOME" --surface cli --session-id "$SID" --skill ship
node scripts/codex-entry.mjs inspect --codex-home "$CODEX_HOME"
```

Normal Mono releases switch `current.json` without restarting ChatGPT: already
running CLI, Desktop/ChatGPT, and Linear (`MONO_BOUND_PACK_ROOT`) tasks stay on
their bound release while new tasks read the active pointer. Updating the
entrypoint wrapper itself requires explicit `--update-entrypoint`, which defers
cleanly while ChatGPT or Codex is running.

### Side-by-side release store (`scripts/pack-releases.mjs`)

Side-by-side Mono versions live as immutable verified directories under
`~/.mono-agent-workflow/releases/<commit>/` (staged into a sibling temporary
directory first with a single relative-path `release-manifest.json`, then
published via atomic `rename(2)` without copying owner profiles or state).
New launches read a single atomically replaced pointer
`~/.mono-agent-workflow/releases/current.json` (guarded by a monotonic sequence
so late completion of an older operation never overwrites a newer selection),
and rollback switches `current.json` back to the verified previous release
without touching directories held by running tasks. Each task/session binds its
resolved `packRoot` once (keyed by host, profile, product and session ID) and
propagates it to children, helpers, reviewers, watchers and resumes via
`MONO_BOUND_PACK_ROOT`; legacy installations without `current.json` continue
reading their existing format during transition.

### Stable Claude and Antigravity entrypoints (`scripts/host-entry.mjs`)

For side-by-side releases (`~/.mono-agent-workflow/releases/current.json`),
`scripts/host-entry.mjs` connects all Claude profiles (`~/.claude`,
`~/.claude-depot`, custom profiles — preserving both `user` and `project`
scopes) and Antigravity (`~/.gemini/config/plugins/mono-entry`) without
rewriting plugins or running mandatory model `fresh` calls (`claude -p`,
`codex exec`, `agy -p --no-server`) during normal release updates:

```bash
node scripts/host-entry.mjs install --home "$HOME"
node scripts/host-entry.mjs verify --home "$HOME"
```

Normal updates switch `current.json` and verify locally (0 plugin rewrites, 0
model calls). Explicit `--update-entrypoint` updates the entrypoint itself,
preserves the previous Antigravity tag, defers while Antigravity is running,
and never invokes real `agy` under a temporary `HOME`.

## Plugin Updates

The Mono session installs a merged, tagged release `v<VERSION>` in every place:
each Claude Code profile and Codex, plus an optional Antigravity step
(`~/.gemini/config`, opt-in via `--antigravity` or `--antigravity-only`; skipped
cleanly when `agy` is absent). Follow this
file in a verified checkout of the release tag. Use that checkout's installer
for the first release with QA publication admission, including when updating
from an older installed pack.

### Release verification and publication (`releaseVerification`)

When `orchestration.delivery.releaseVerification` is `true` on the release commit
or on the previous published GitHub release (highest semver version strictly
below the tag with `draft: false`; tags without a release page do not count),
pack releases must be verified on the host and published through
`scripts/pack-release.mjs`:

1. Verify the release merge commit on the host:
   `node scripts/pack-release.mjs verify --root "$PRODUCT_STATE" --repo "$REPO" --commit "$RELEASE_COMMIT"`.
   When the commit configures a GitHub CI validation check (`ciVerification.check`
   or `landing.validation.check`) and runs Mono's `node scripts/verify.mjs`,
   `verify` checks green full GitHub CI for the exact same Git tree (verified
   against the repository and workflow provenance; red CI fails closed
   immediately; pending CI runs in parallel with host-only checks; absent CI
   refuses instead of silently re-running the full suite) and runs only the
   host-only checks CI cannot cover (`sandbox-exec` + `MAC_TESTS`, outside the
   shared host slot queue), working from anywhere (including a Workbench chat)
   without Terminal windows. Pass `--full` explicitly for a diagnostic full
   local run. It writes the shared CI+host provenance record (and phase timings)
   to `landing/release-verification/<tree>.json` without posting a status or
   creating a tag.
2. Publish the tag:
   `node scripts/pack-release.mjs publish --root "$PRODUCT_STATE" --repo "$REPO" --tag "v$RELEASE_VERSION" --commit "$RELEASE_COMMIT"`.
   It validates the green record for the commit's tree and configured command,
   posts GitHub commit status `mono/release-verification` (`success`), reads it
   back, then creates and pushes `v$RELEASE_VERSION`.
3. `.github/workflows/release.yml` requires green `mono/release-verification`
   before creating the release page whenever release verification is required.
4. `scripts/pack-install.mjs` checks both the local `landing/release-verification/<tree>.json`
   record and the green `mono/release-verification` GitHub status under its lock
   right before replacing files on every installer path (including `--check-admission`
   and `--antigravity-only`), even when `qa.beforeMerge` is off (`testerMode` is
   not `gate`).

Residual risk: manual host plugin update commands run directly outside
`scripts/pack-install.mjs` are not stopped by code; keeping updates on
`scripts/pack-install.mjs` is an operational rule of this instruction.

### Background update via launchd (`scripts/pack-update.mjs`)

Chats request a pack update without opening Terminal, without 20 s sleeps,
without a shared `codex plugin list --json` warmup and without a separate
`--check-admission` pass:

```bash
node "$PACK/scripts/pack-update.mjs" enqueue --tag "v$RELEASE_VERSION" \
  [--commit "$RELEASE_COMMIT"] --repo "$TAG_COPY" --root "$PRODUCT_STATE" \
  --config "$PRODUCT_CONFIG" [--antigravity]
# Equivalent shorthand:
node "$PACK/scripts/pack-install.mjs" --background --tag "v$RELEASE_VERSION" \
  [--commit "$RELEASE_COMMIT"] --repo "$TAG_COPY" --root "$PRODUCT_STATE" \
  --config "$PRODUCT_CONFIG" [--antigravity]
```

`pack-update.mjs enqueue` writes a structured request under
`<root>/workbench/updates/requests/<requestId>/request.json` (no shell
commands, no chat environment variables, no secrets), coalesces repeated
requests for the same target onto the same `requestId`, registers a temporary
user-domain `launchd` plist (`gui/<uid>`, mode `0600` in the request folder,
never `~/Library/LaunchAgents`) with `RunAtLoad=false` and
`KeepAlive.SuccessfulExit=false` via `launchctl bootstrap` + `kickstart`
(without `-k`), then returns `requestId` immediately. Publication serialization
and crash recovery stay in `pack-install.mjs` (no extra locks, no waiting on
session acks, `--commit` verified for both `--repo` and `--source`), and a
monotonic sequence prevents a late older request from overwriting a newer active
status. By default Codex stays separated (П4) so an open ChatGPT app keeps
running undisturbed: when ChatGPT or Codex is running, Codex is deferred
(`codexDeferred: true`, `codexActualVersion`, `codexCacheIntact: true`) without
running Codex CLI commands and is clearly reported by `pack-update.mjs status
--root "$PRODUCT_STATE" --request-id <id>`.

### QA admission before updating

`--check-admission` remains available as an optional read-only dry-run; normal
background updates verify release identity and integrity once directly inside
the single locked run without a separate preliminary pass:

```bash
node "$TAG_COPY/scripts/pack-install.mjs" --check-admission --repo "$TAG_COPY" \
  --tag "v$RELEASE_VERSION" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG" \
  --issue "$RELEASE_ISSUE"
```

Use absolute paths. Include any additional install profiles with `--profile DIR`.
A product with a QA recipe and `qa.beforeMerge` enabled must supply the release
Issue key. The install finds its unique Deploy record and requires its merge
to be the last change to `VERSION` on the tag's first-parent history. When the
release is in tester mode `gate`, admission uses the Deploy record's build and
Ship certificate. For an older record without the certificate, pass
`--ship-certificate FILE` with the real Ship certificate for that head.
Proceed after `admitted`. A `stopped` result leaves the installed versions
as observed and the Deploy run open. Restore the required evidence and rerun the check.
An unreadable command from a live process of the installing user makes admission wait unless a second snapshot confirms that PID and start time have disappeared. A Codex plugin-list read scopes to the queried marketplace (`--marketplace <name>`, falling back to the unscoped list if unsupported) with a 300 s timeout and retries a timeout once.
If a neighboring product root lacks `control.json`, remove the directory if it was a trial or restore the file for the product. The installer initializes missing state only under its own `--root`.

Automatic and `--wave` installs run the same admission on each attempt, even
when all places already match. They hold the QA and settings locks through
replacements. For [Mono in Linear Workbench](#mono-in-linear-workbench),
`--check-admission` only checks admission. The full installer is required
even for matching caches. Other manual updates use separate host commands.
The cache check and Deploy outcome still apply. A product without a QA recipe
or with `qa.beforeMerge` off can update without a release key. With a release
key and a tester mode other than `gate`, the install proceeds without QA
admission. A rollback proceeds without QA admission or a release key, including
when every place that will change receives a strictly older version. During a
manual rollback, leave places already verified at the target tag untouched.

On first install, admission may consult the legacy report and certificate
pairs eligible at that moment. A launch record still requires confirmed
publication. The installation records the permanent snapshot after the
successful replacements (step 6 for a manual update).

Folder condition, before any command: list the installed version folders each
update will overwrite or delete, pause launches in the affected products and run
`node <pack-root>/scripts/verify-pack-state.mjs before-update --folder DIR
--products-root DIR` for each folder; wait until no live or unknown session or
worker holds it. An incompatible release instead needs [Quiescence](#quiescence)
in every product.

For orchestrated Greptile in on-demand mode, install `flock` from util-linux
on Linux or make `python3` with `fcntl` available on macOS before launch. This
also applies to products that kept their own Greptile settings and disabled
automatic review. The start gate checks that the tool can lock a directory.

For Workbench follow [the full installation step](#mono-in-linear-workbench).
For manual plugin updates outside that path follow these steps.

0. Claude Code source ref, in each profile: read the `mono-marketplace` source in
   `settings.json` (`extraKnownMarketplaces`) and `plugins/known_marketplaces.json`.
   A `ref` left by the installer keeps the old release: set it to `v<VERSION>` in
   both files, or remove it from both (the current practice), then read both back.
1. Claude Code, in each profile (another profile via `CLAUDE_CONFIG_DIR`, with
   `--scope user` and `--scope project` where both are installed):
   `claude plugin marketplace update mono-marketplace`, then
   `claude plugin update mono@mono-marketplace`.
2. Codex: `codex plugin marketplace remove mono-marketplace`,
   `codex plugin marketplace add darkdepot/mono --ref v<VERSION>`, then
   `codex plugin add mono@mono-marketplace`.
3. Antigravity (optional separate step outside the Claude/Codex transaction,
   shared by `agy` CLI and Antigravity App): run `pack-install.mjs` with
   `--antigravity` (after Claude/Codex succeed) or `--antigravity-only`, or
   install manually into `~/.gemini/config/plugins/mono` with
   `agy plugin install` from a staged `git archive v<VERSION>` directory, then
   verify `agy plugin list --json` reports `mono` enabled at `<VERSION>`. The
   installer runs `agy login --status` first, records tag and tree digest in
   `.mono-agy-install.json`, verifies a fresh `agy -p --no-server` session, and
   rolls back only its own Antigravity copy on failure. It never updates or
   uninstalls a directory whose `.mono-agy-install.json` tag and digest do not
   match what it wrote: remove a manual copy with `agy plugin uninstall mono`
   or skip Antigravity with `--remove-place "$HOME/.gemini/config"` (or by
   omitting `--antigravity`).
4. Compare each place's version cache with `git archive v<VERSION>`: every path,
   type, mode and content must match. Allowed extras are only tool service
   objects: Claude's `.in_use/`, Codex's `.git/` and `.codex-marketplace-install.json`,
   and Antigravity's `plugin.json` and `.mono-agy-install.json`.
   Codex commit proof: take `source.path` of the Mono entry from
   `codex plugin list --json`; `revision` in its `.codex-marketplace-install.json`
   when the file exists, else `git -C <source.path> rev-parse HEAD`, must equal
   the full commit of `v<VERSION>`; otherwise the Codex place is not verified.
   Antigravity ownership proof requires `.mono-agy-install.json` inside `path`
   from `agy plugin list --json` with matching `source`, `tag`, `revision`, and
   tree `digest`.
5. Fresh run in each host: `claude -p`, `codex exec`, and (when opting in)
   `agy -p --no-server` must load a Mono skill from the new version folder.
   Running sessions keep old rules until restarted.
6. For each product with an orchestrator state root: `node <new version
   folder>/scripts/qa-setup.mjs installed --root <state root> --config <product
   settings file>`. It records once when the tester before merge became the
   default, whether the product had a recipe and which attempts had a confirmed
   green Ship then; those keep the earlier order. On the first install with the
   QA publication gate, run this step before starting any new QA. It records
   `qa/legacy-publications.json` once with the fingerprints of existing reports
   and their valid certificate strings. A pass with a progress file enters the
   snapshot only if the certificate already closed that file. A repeat or
   later install leaves both records intact. Passes missing from the snapshot
   need a new launch and confirmed Linear publication. If the first scan fails
   after its boundary was recorded, a retry seals an empty exception.

A mismatch or failed fresh run means the place is not installed: repeat the
commands, or report it with the reason. Deploy's `packResult` lists each place
([Pack](../skills/deploy/references/pack.md)).

The installer automates these steps with holders, pauses and rollback.
Run the following from the verified tag copy:
`node scripts/pack-install.mjs --root DIR --repo DIR --tag v<VERSION> --config FILE --issue KEY`
(`--wave`, `--profile`, `--remove-place`, `--watcher-config`, `--breaking`, `--antigravity`, `--antigravity-only`; see `--help`).

### Mono in Linear Workbench

Use one installation for all connected products. Before upgrading from
0.73.0, register the existing product and the others together. Keep all
caches, journals and user definitions for recovery. A machine with a
permanent Mono checkout passes `--repo` and `--config`; a machine without a
permanent Mono copy runs the same installer without `--config` (and
optionally without `--repo`, fetching verified tags from `darkdepot/mono` or
`--source` into a temporary bare repository that is removed on exit).

#### Register products outside chats

The operator maintains a private JSON array at
`$HOME/.mono-agent-workflow/orchestrator/mono-agent-workflow/workbench/products.json`.
Use an ordinary owner-controlled file (mode 600) in a private directory.
Keep it outside Git, sessions and worker grants. Never import instructions,
permissions or credentials from a branch, a previous definition or a message.
Here is one synthetic entry. Replace the paths, commit and identifiers.

```json
[{
  "product": "sample",
  "productRoot": "/Users/operator/projects/app",
  "repository": "example-owner/app",
  "anchor": "1111111111111111111111111111111111111111",
  "copies": ["/Users/operator/.linear/local-coding-worker/repositories/app"],
  "teamName": "Cloud House",
  "teamKey": "Q",
  "teamId": "00000000-0000-4000-a000-000000000010",
  "workspace": "test-space",
  "probe": {"project": "P-Q-23", "projectId": "00000000-0000-4000-a000-000000000001"}
}]
```

Use `productId` from the permanent product config (dispatch product or
the slug of `projectName`) and its `linearTeam` as `teamName`. Independently
verify the workspace slug in the canonical Linear URL, team UUID and actual
key there. Confirm both project identifiers, workspace and team for the
read-only probe in advance. Never infer the key from the name. Distinct
workspaces may use the same key. Multiple products may share one Linear
team when its UUID, workspace and key agree. Give each its own verified
probe target.

For a shared team add `targets` to each product in the private registry.
Verify ownership outside the chat. Include every assigned project UUID,
each standalone issue UUID and any assigned initiative UUID. For example,
a product with one existing project and no standalone assignments uses

```json
{"targets":{"projectIds":["00000000-0000-4000-a000-000000000001"],"standaloneIssueIds":[],"initiativeIds":[]}}
```

The three arrays are required together. Keep them disjoint across products,
including each product’s probe project. Probe access alone grants no work
access. Keep `targets` after retiring a team member product. A team used
by only one product from the start can omit the property. When present,
these lists restrict every existing assignment. Creating a project still
requires the verified team and immediate read-back. Register its new UUID
before assigning it in another launch. For every change repeat the full
installation and open fresh chats.

Use a unique product ID and canonical GitHub owner/repository per product. Register the permanent root and each
independent clone by exact physical path. Use `copies: []` for a single clone.
Workbench can create randomly named worktrees after registration from any
of these roots. Leave those ephemeral paths out of the registry. Each new tree
must link back and forth with Git metadata under the pinned common directory.
An unrelated clone with the same remote and history is ineligible. Use one
trusted full commit reachable from HEAD in every copy. Verify each copy
outside Workbench before registration. For example, check the following
against the known repository and a previously verified release commit.

```sh
git -C "$copy" rev-parse --show-toplevel
git -C "$copy" config --local --get-all remote.origin.url
git -C "$copy" merge-base --is-ancestor "$anchor" HEAD
PRODUCT_STATE="$HOME/.mono-agent-workflow/orchestrator/mono-agent-workflow"
registry="$PRODUCT_STATE/workbench/products.json"
node "$TAG_COPY/scripts/workbench-products.mjs" "$registry"
```

The check is offline. The installer pins physical directory identities,
Git metadata, repository, commit, settings and all profiles. A new clone,
a replacement at the same path, a changed binding or new choices need
the full install again. Changes to the desired list take effect at publication.
For another product append its entry, check and repeat the same command
below, including on the same tag. Keep each product's state, pause and
watcher configuration separate. Never clear a build pause to test roles.
An ID stays reserved for the same permanent root, repository, workspace and
team UUID even if removed from a later list. Its permanent root cannot
become another product’s root or independent copy. Preserve `workbench/owners.json`
beside the registry across downgrades. It also binds retired products’ watchers
during recovery. Keep their original checkout and config available while
their watchers are registered. The installer checks both before restart,
including on rollback to a tag without a registry. Only the ready pointer admits roles. Use a fresh ID and
state for a new product.
The installer’s own ID belongs only to its permanent checkout. The registered
config also determines the watcher config. A conflicting project-scoped
plugin must be aligned explicitly before use. Check the effective fetch
and push URLs with `git remote get-url --all origin` and
`git remote get-url --push --all origin` in each clone. The ancestry
check ignores local replacement objects and grafts.

#### Publish and recover

Keep pack launches paused. After admission use the full command
below in place of manual steps 0–6. It covers clean installs, updates and the
same tag already present after those steps. If the plugins have already been
updated manually, still run it. Do not edit agent files from a Claude session.

Use a persistent physical Mono checkout for `PRODUCT_CONFIG`
(`.agents/mono-workflow.config.json` in the product, including the current
model choices) when this machine owns a Mono checkout. A disposable tag
checkout is suitable for `TAG_COPY` only. On a machine without a permanent
Mono copy, omit `--config` (and optionally `--root` and `--repo`, using
`--source` only when mirroring `darkdepot/mono`): readiness records
`productRoot: null` and never requires a local Mono checkout for installation,
verification or rollback.
Use the same release inputs, profile flags, Ship certificate and breaking
conditions as for admission. For actual replacements, supply
`--watcher-config ROOT=FILE` for each neighbor whose config cannot be inferred.
In a profile with a project installation for the persistent Mono checkout,
verify both user and project scope, even if they share a cache. A mixed
upgrade needs admission. The journal keeps both original versions and
the previous marketplace settings. Leave unrelated project paths alone.
Keep the same profile exclusions when repeating the full command.
At least one Claude profile and the active Codex home are required. Antigravity
is a separate opt-in step (`--antigravity` or `--antigravity-only`) outside the
Claude/Codex transaction, rollback journals and Claude Workbench launch check;
errors in the Antigravity step are reported in `result.antigravity` and never
fail or roll back Claude, Codex or Claude Workbench, and machines without `agy`
skip it cleanly. When the Antigravity step completes for the active Workbench
release version, it registers `~/.gemini/config/plugins/mono` under
`packRoots.antigravity` in `workbench/ready.json` so Antigravity Workbench
sessions can verify their installed pack via `.mono-agy-install.json` without
reading `~/.claude`.
A project-only
installation of Mono gains its user copy during the full step. Keep the same
`CODEX_HOME` through Deploy. Its active catalog and release ref must still
point to the verified cache. After a rollback verify each profile's original
marketplace settings, including any unpinned source and automatic updates. When all places
already match, a compatible standalone run prepares roles without changing
plugins, waiting for an open Codex client or restarting neighboring watchers.

```bash
PRODUCT_STATE="$HOME/.mono-agent-workflow/orchestrator/mono-agent-workflow"
node "$TAG_COPY/scripts/pack-install.mjs" --repo "$TAG_COPY" \
  --tag "v$RELEASE_VERSION" --root "$PRODUCT_STATE" --config "$PRODUCT_CONFIG" \
  --issue "$RELEASE_ISSUE"

# Without a permanent Mono checkout on this machine:
node "$PACK/scripts/pack-install.mjs" --tag "v$RELEASE_VERSION" [--profile DIR]
```

Only a full `installed` result with `workbench.mode=work` can confirm this
update. Check the version and all profile fingerprints for each entry in `products` against
`$PRODUCT_STATE/workbench/ready.json`. The installer prepares every Claude
profile of the machine: `~/.claude` and each `~/.claude-<name>` with a plugin
registry, plus any directory passed via `--profile DIR`, listed in the optional
machine file `$PRODUCT_STATE/workbench/profiles.json` (a regular owner-controlled
JSON array of absolute directory paths, no symlinks), or set in the installer's
`CLAUDE_CONFIG_DIR`. Exclude one with `--remove-place`. Profiles outside
`~/.claude*` receive deterministic collision-free names
(`claude-dir-<slug>-<sha256-12>`) recorded in `ready.json` `profileDirs` and
follow the same real-directory, `agents`-link and three-tier connector rules as
`~/.claude*`. It reads each profile's connector names from its settings,
checks the exact roles and hooks and switches that file once. Its `packRoots`
keys are the machine's profile list. A chat whose `CLAUDE_CONFIG_DIR` is not in
it, or a machine without that file, gets a clear refusal; repeat the install. An open install or active pause still blocks
use. Give Deploy the complete result as `packResult` and run its outcome check
from the verified release with the same persistent config. Keep the release
open until the [private checks](../HANDBOOK.md#workbench-role-validation)
pass before release and again after installation. Open Workbench orchestrator
chats adopt the new publication read-only via U4 before their next action and
continue in the same conversation without visible transition notices; open a
new chat only when Mono was not yet installed or the profile was unprepared.
Work installations open a single machine operation record (`workbench/operation.json`
via `linkSync`), wait for the U5 operation boundary (finished turn, no pending tool or
helper calls, quiet subagent journals; dead sessions do not hold; 30-minute active-time
holder report without force-killing) before taking locks or pause, and enforce U3 hold
and U11 pre/post-switch selection while switching. Run `pack-install.mjs --detach` to
start the isolated installer process and return the operation ID immediately.
A temporary user-domain `launchd` agent (`scripts/workbench-agent.mjs`, `gui/<uid>`,
plist in the operation folder with mode `0600`, never in `~/Library/LaunchAgents`, no
sudo or login autostart) registers after U5 turn-boundary waiting and before the first
lock, verifies U2 clock, stale locks, repo/config access and read-only CLI logins, and
finishes close/rollback/collection if the installer dies or hangs. Locks are created
atomically via `linkSync` with continuous open descriptors, reclaimed only on proven
death (full `lockTreeDead`, positive-control `lsof` for empty locks/markers, prior boot
for group-less legacy `launch.lock`), and handed off gaplessly between agent and child
installer (`transferLock`). After reboot, logout or agent exit without `readyAt`,
returning processes decide read-only by SHA-256 against the active publication
(bypassing installer-tagged `halt` while preserving owner `halt`); after `readyAt`,
the releasing Mono orchestrator may invoke only the verified ready pack's
`pack-install.mjs` or `deploy.mjs` to finish collection. Until the atomic
decision (`installed` or `rolled-back`) is recorded in `operation.json` after
final under-lock verification (files/records SHA-256 and exact lock IDs first,
holders last — including M3 in-flight review rounds without a live worker and
M2 pack-directory processes with strict PID+start exemptions and descendant
model checks), product locks and Mono `halt` keep all launches closed, and
non-sandbox direct model launchers refuse while `launchesClosed` is set (M1);
found holders are never killed (forward waits with `ждёт держателя`, rollback
records `rollback-incomplete`). After the decision, bans release in order
(Mono `halt` first without clobbering owner edits, then per-product
`launch.lock` -> `dispatch.lock`) with a generation check before every step,
followed by `readyAt` and `progress.outcome`. Forward and rollback share this
order: place reconciliation (recording `returned` / `still-new` / `mixed`
states on rollback), login check before fresh-session calls (finishing mixed
places first without login and stopping with `«нужен вход»` before any fresh
call), mandatory fresh-session checks including retained profiles on rollback,
final under-lock verification, atomic decision, ordered ban release, `readyAt`,
and `progress.outcome`. Crash resume after the decision completes finalization
with zero replacement commands; incomplete rollbacks never clear pause or
product locks in `finally` or on repeat runs. Under П4 (`--codex-outside-workbench`),
Codex stays outside Workbench updates and rollbacks, watchers launch from the
verified Claude Mono tree (`watcherPackRoot`), Codex upgrades only after
`collected === true` with zero live Codex processes (otherwise `«Codex отложен»`),
and П5 (`--codex-incompatible-with-prior`) blocks incompatible deferred Codex
worker launches. `scripts/deploy.mjs` reads the operation record by `operationId`
(`waiting`, `collecting`, closed `collected` -> «выкатили и проверили», closed
`rolled-back` -> «откатили», closed `not-installed`/missing -> `stopped`). Check
outcome after adoption with `--operation-status <id>`.

From each new Workbench chat run the [session checks](workbench.md) with the
profile-specific verified pack path returned by `scripts/workbench-install.mjs`. Keep
the chat's own profile. For Research, Discovery and Handoff, after reading
the project and before creating the first Issue, load both schemas together
with `ToolSearch({"query":"select:mcp__linear__get_issue,mcp__linear__save_issue"})` (or `select:mcp__linear__RetrieveEntities,mcp__linear__CreateIssue` in the new Linear tool set).
Immediately read the new Issue by the returned UUID and compare its key.
Even if the report is empty or the guard refused `SubagentHandback`, run
`after` with the `agentId` returned by Agent to diagnose the refusal. Do not
repeat the assignment or action for diagnosis.

After an interruption repeat the full command for the same tag. A rollback
resumes first using the recorded rollback intent and publication number `N+1`
(restoring all places and fresh-session checks before switching `ready.json` last;
returning to publication 0 restores the preserved `ready.json` via `RENAME_SWAP`
or verified byte-copy fallback). Rollback carries forward `testIds` so probe and
acceptance sessions stay excluded from work selection and rollback, and probe-root
rollbacks return only their own root to its read-only baseline copy. Affected chats
that do not adopt a rollback within 60 s active time on the U2 clock, wait on an
incomplete rollback, predate the baseline, or return from unload continue in the same
conversation through the sha256-verified previous-rules adapter (rejecting revoked
rights before writes). If the restored caches and roles do not match the saved
pointer, or there was no previous plugin, the installer keeps work blocked until a
successful retry. On a name collision, changed
file or link, preserve the user's version outside the agents or hooks directory
and resolve the conflict explicitly before retrying. Never clear the journal
or force a pointer change. A failed attempt removes only unchanged files it
created. For a deliberate downgrade use the Workbench-aware installer with
the previous tag in the same verified Git repository. Versions 0.73.0 and
0.74.0 require their original pair of profiles and a permanent Mono copy;
0.75.x requires a permanent Mono copy and profiles under `~/.claude*`. An
unsupported profile or missing Mono copy stops the downgrade before any
settings change. The installer restores that tag's
roles or removes readiness for a tag without support. Check the restored
version in fresh sessions. On return to 0.73.0 verify its original single
`profiles` map and `productRoot` with that version's reader. A failed upgrade
restores the previous pointer from the journal, including on repeated recovery.
Keep Desktop and terminal definitions in place.

## Compatibility

Install Codex CLI 0.177.3 or later. Its bundled catalog includes the
[pack's default GPT model](model-policy.md#roles) even when the live catalog is unavailable.

Identity is `packVersion` from `VERSION`, positive integer `surfaceRevision` from
`scripts/runtime.mjs`, and optional 40-hex `sourceCommit`. Revision 6 moves Linear writes to the worker; old attempts cannot resume on it.
Start/resume accepts equal `surfaceRevision`; other version/commit values are
descriptive. Report/task correlation remains strict for every present identity
field. Resolve scripts and policy from the task's saved pack folder. If that
folder is gone or the format differs, refuse with **start a new attempt**; never
redirect the task to new files. Protect both roots from worker writes.
A product model alias (`gpt-latest` / `claude-latest`) follows the installed pack
for new attempts only: an attempt keeps the model names it pinned and its own pack
folder. A model the installed Codex catalog or the pack's Claude list does not have
refuses the launch before registration: update Codex or the pack, or pin the earlier
model by name in `models.roles.<role>.model`.

## Quiescence

An incompatible update requires stopped launches and each product's own
orchestrator confirming `control.state=idle` and empty `workers.json` with
`scripts/verify-pack-state.mjs quiescence --root /path/to/own/product-state`.
Include paused attempts: retain their branches, pending writes and evidence, then
retire them through their product orchestrator; continue only with a new attempt.
Each product confirms its own quiescence; never edit another product state.
Rollback installs the previous version under this same incompatible-update rule.
Missing/corrupt state, active/draining control or any attempt blocks. Model-benchmark roots (`mono-bench-*` under the products directory) count as active only when backed by a live non-watcher process, lock, or unreadable state; `pack-install.mjs` stops leftover watchers and removes abandoned `mono-bench-*` directories during installation. Restart
sessions after cut-over. Ordinary compatible updates use the folder condition
in [Plugin Updates](#plugin-updates); they do not require machine-wide quiescence.

## Install-Source Verification (Deploy)

Verify the expected GitHub merge SHA for per-merge, or T and every task's merge
ancestry for the optional wave-drain path, from its matching main checkout. A mismatch is a deploy
blocker. The checkout verifies Git objects; GitHub is the plugin copy source.

### Wave Installation Source

Optional wave path, not used now. Apply [Landing Install](landing.md#install): halt, retain landed/stopped records,
verify T/ancestry/validation, install released plugin, verify both tools, close,
then release halts. A changed GitHub tip requires matching checkout and complete
verification again. Record both installed folders/versions, T, tag target and
each `{issue, attempt, pr, mergeSha, installSha}`. Read the installed version:

```bash
node /path/to/installed/mono/scripts/verify-pack-state.mjs version
git show "$T:VERSION"
git rev-parse "v$(git show "$T:VERSION")^{commit}"
```

Both tools' versions must equal `VERSION` at T and the tag must resolve to T,
together with matching cache trees. [Migration](../HANDBOOK.md#migrate-from-the-local-installer)
and [plugin live proof](landing.md#plugin-installation-proof) own their boundaries.

## Project Config Contract

Product repos keep only `.agents/mono-workflow.config.json`; never vendor skill
bodies, wrappers, workflow lockfiles, checkers or updater CI. Use
`scripts/project-config.mjs --repo /path/to/product --write --clean` for config
migration and `--check` for shape, required fields, placeholders and forbidden files;
`scripts/settings-show.mjs --repo /path/to/product` shows effective settings and each value's source;
an old-shape file is rewritten only by `scripts/settings-check.mjs` after the owner's «да», never by `--write --clean`.
Config fields/policies: [handbook](../HANDBOOK.md#project-config). Use null for absent
workflows; without a deploy block merges close unverified. `workflows.deploy` has no Land alias.

## Project Policy

The review round is mandatory. Each CLI used by a pinned review role needs
a subscription login. The round runs [role:code-review](model-policy.md#roles), and
[role:code-review-checker](model-policy.md#roles) for P0/P1 of a risky task, pinned at launch from BASE config. Optional
`"orchestration"` selects transport/concurrency; model routes come from BASE config.

Transport `claude-cli` additionally requires the Claude Code CLI installed on the
machine and a completed native Anthropic subscription login, positively confirmed
before each launch; provider keys and address overrides are refused and CLI versions
are not checked. The worker writes its own Issue records through Linear, so Claude
Code also needs a connected `linear` MCP server in user or local scope or else the
connected «claude.ai Linear» connector; without either, choosing the transport is
refused and the launch refuses before the attempt counts. A missing tool or login
refuses the launch with the required action.
Codex remains required under every transport because review collection runs in its
sandbox.

## Release Policy

Use SemVer; pre-1.0 breaking minors require clear release notes. Plugin versions
equal `VERSION`; only release tasks change them. Try unreleased code per the [handbook](../HANDBOOK.md#install-or-update-a-release).
