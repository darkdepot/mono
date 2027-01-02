# Plugin Installation and Compatibility

## System Requirements (macOS)

Mono installs, updates, and runs on macOS using built-in OS tools and Node.js
22.13+ — **full Xcode and Apple Command Line Tools are not required**. A working
`git` from any installation must be on `PATH`; if `/usr/bin/git` is only an unbacked
Apple shim and no other `git` is available, Mono exits with a clear single-line
message without opening Apple's developer-tools install dialog. Xcode is needed
only when running iPhone or Mac app QA recipes (`references/qa-recipes/mobile.md`,
`references/qa-recipes/macos.md`).

## Design tools (MONO-319)

Connect Paper, Wonder and/or Figma (the owner's Figma connector, no new access)
to the session that runs `mono:design`; verify the selected tool is visible after
starting a fresh session. Owner words for this task override product `design.tool`.
With no `design.tool` and no tool named, Design asks once «Paper, Wonder or Figma»
with its advice and records the answer (or the tool named in that first task)
through `node <pack>/scripts/settings.mjs choose --repo <product> --set design.tool=<tool> --if-unset`: into the
choices file while the main file has the old shape, otherwise into the main file.
The product commits it its usual way. Missing selected tool stops with a reason and a spoken offer of an alternative.

The stage reads only the selected instrument's reference, uses its sandbox file
and a page per task, and stores sandbox links as service lines in product design
memory. Switching either way redraws from screenshots and preserves old versions;
a switch after approval needs a new round and approval. Taste rules are stored
with consent. Wonder's built-in chat may lead the stage only when Mono and Linear
are visible there.

Figma PNGs come from `get_screenshot`: its `image_url` is short-lived and is
downloaded at once with `curl -f -L`; the default long side is at most 1024 and
`maxDimension` raises it. Approval records `tool=figma canvas=<page link with node-id>`.

Wonder PNGs come from the client-saved full screenshot or a locally rendered
artboard with its context tokens, file fonts and root fill. The agent compares
the rendering with the Wonder screenshot; mismatch stops approval.
The scenario harness stays on Paper; `paper.fileIds` explicitly lists allowed test
files, sandbox first. Do not use an owner file or add Wonder to this harness.

## Source Of Truth

Install from the GitHub marketplace repository `darkdepot/mono`, never a local
folder. The version cache is `packRoot`; the marketplace clone is
not. The plugin has the repository layout: `skills/`, `references/`, `templates/`,
`scripts/`, `agents/`, `AGENTS.md`, `VERSION`. Plugin manifest versions
(`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`) are validated as
semver (`scripts/validate-plugin.mjs`) and may track the stable entrypoint
independently from bundle `VERSION` (release tasks currently bump both).

### Stable Codex / ChatGPT entrypoint (`scripts/codex-entry.mjs`)

For side-by-side releases (`~/.mono/releases/current.json`),
`scripts/codex-entry.mjs` connects a Codex profile (`CODEX_HOME`) through an
independent stable entrypoint (`<CODEX_HOME>/skills/mono-entry/`) without
modifying `<CODEX_HOME>/config.toml`:

```bash
node scripts/codex-entry.mjs install --codex-home "$CODEX_HOME"
node scripts/codex-entry.mjs resolve --codex-home "$CODEX_HOME" --surface cli --session-id "$SID" --skill ship
node scripts/codex-entry.mjs inspect --codex-home "$CODEX_HOME"
```

Normal Mono releases switch `current.json` without restarting ChatGPT: already
running CLI, Desktop/ChatGPT, and Linear (`MONO_BOUND_PACK_ROOT`) tasks stay on
their bound release while new tasks read the active pointer. An
ordinary update also refreshes an older entrypoint wrapper. Rewriting a current
one requires explicit `--update-entrypoint`, which defers while ChatGPT or Codex
is running.

### Side-by-side release store (`scripts/pack-releases.mjs`)

Side-by-side Mono versions live as immutable verified directories under
`~/.mono/releases/<commit>/` (staged into a sibling temporary
directory first with a single relative-path `release-manifest.json`, then
published via atomic `rename(2)` without copying owner profiles or state).
New launches read a single atomically replaced pointer
`~/.mono/releases/current.json` (guarded by a monotonic sequence
so late completion of an older operation never overwrites a newer selection),
and rollback switches `current.json` back to the verified previous release
without touching directories held by running tasks. Each task/session binds its
resolved `packRoot` once (keyed by host, profile, product and session ID) and
propagates it to children, helpers, reviewers and resumes via
`MONO_BOUND_PACK_ROOT`; legacy installations without `current.json` continue
reading their existing format during transition.

### Stable Claude and Antigravity entrypoints (`scripts/host-entry.mjs`)

For side-by-side releases (`~/.mono/releases/current.json`),
`scripts/host-entry.mjs` connects all Claude profiles (`~/.claude`,
`~/.claude-second`, custom profiles — preserving both `user` and `project`
scopes) and, optionally, Antigravity (`~/.gemini/config/plugins/mono-entry`)
without rewriting plugins or running mandatory model `fresh` calls (`claude -p`,
`codex exec`, `agy -p --no-server`) during normal release updates:

```bash
node scripts/host-entry.mjs install --home "$HOME"
node scripts/host-entry.mjs verify --home "$HOME"
```

Without flags, `install` and `verify` include Antigravity only if its Mono
entrypoint is already installed (or when `--agy` / `--host agy` is passed);
clean installs without Antigravity neither create `~/.gemini` directories nor
report Antigravity's absence as an error. `--no-agy` is still accepted and
always skips Antigravity (taking precedence over `--agy`, `--host agy`, and an
existing entrypoint).

Normal updates switch `current.json` and verify locally (0 plugin rewrites, 0
model calls). Explicit `--update-entrypoint` updates the entrypoint itself,
preserves the previous Antigravity tag, defers while Antigravity is running,
and never invokes real `agy` under a temporary `HOME`.

## Plugin Updates

The Mono session installs a merged, tagged release `v<VERSION>` for every
available agent — one agent (`claude` or `codex`) is enough: all Claude Code
profiles when `claude` is on `PATH`, and the active Codex home when `codex` is
on `PATH` or its existing place is already in the active install record, plus an
optional Antigravity step (`~/.gemini/config`, opt-in via `--antigravity` or
`--antigravity-only`; skipped cleanly when `agy` is absent). If a second agent
is added later, the next install or update picks it up. When `codex` is not on
`PATH` (for example, inside an app bundle or after upgrading from `0.113.1`)
and its recorded folder still exists on disk, Mono updates Codex there and
prints a single-line hint to exclude it with `--remove-place` if unused (and
never recreates a deleted folder without `codex`); when `claude` disappears from
`PATH` after a prior install, the installer refuses explicitly naming Claude
Code. Releases older than `0.114.0` require both Claude and Codex places and
refuse before any writes if only one agent is present. Follow this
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
   `verify` requires green full GitHub CI for the exact same Git tree (red or
   absent CI refuses, pending CI is awaited) and runs once the tests only a Mac
   can run: `MAC_TESTS` inside `sandbox-exec`, `RELEASE_MAC_RUNS` outside it.
   It writes the CI+host record to `landing/release-verification/<tree>.json`
   (passed macOS tests in `host.tests`); no status, no tag. QA then reads it with
   `pack-release.mjs check-record`. Repeat tests only when one failed
   (`verify.mjs --rerun-failed`), the flaky tests themselves changed, the tree
   has no record, or the environment changed. `--full` replaces CI with `verify.mjs`
   on the Mac, outside the sandbox; name the reason in the release Issue.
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
node "$TAG_COPY/scripts/pack-update.mjs" enqueue --tag "v$RELEASE_VERSION" \
  [--commit "$RELEASE_COMMIT"] --repo "$TAG_COPY" --root "$PRODUCT_STATE" \
  --config "$PRODUCT_CONFIG" [--antigravity]
# Equivalent shorthand:
node "$TAG_COPY/scripts/pack-install.mjs" --background --tag "v$RELEASE_VERSION" \
  [--commit "$RELEASE_COMMIT"] --repo "$TAG_COPY" --root "$PRODUCT_STATE" \
  --config "$PRODUCT_CONFIG" [--antigravity]
```

First upgrade from `0.111.0`: wait for any active `0.111.0` background update to finish and run `scripts/pack-install.mjs` directly from the new tag checkout instead of the `0.111.0` queue (which otherwise fails with `fresh new-version watcher pulse unavailable` and rolls back).

`pack-update.mjs enqueue` writes a structured request under
`<root>/workbench/updates/requests/<requestId>/request.json` (no shell
commands, no secrets; from the environment only a `CODEX_HOME` other than
`~/.codex`), coalesces repeated
requests for the same target onto the same `requestId`, registers a temporary
user-domain `launchd` plist (`gui/<uid>`, mode `0600` in the request folder,
never `~/Library/LaunchAgents`) with `RunAtLoad=false` and
`KeepAlive.SuccessfulExit=false` via `launchctl bootstrap` + `kickstart`
(without `-k`), then returns `requestId` immediately. Publication serialization
and crash recovery stay in `pack-install.mjs` (no extra locks, no waiting on
session acks, `--commit` verified for both `--repo` and `--source`), and a
monotonic sequence prevents a late older request from overwriting a newer active
status. Codex is updated in the same run through the release store and its
`mono-entry` entrypoint, also on a first install and without closing ChatGPT
or Codex: open tasks stay on their release, new ones read the new one. Then the
old plugin leaves: `codex plugin remove mono@mono-marketplace` and
`codex plugin marketplace remove mono-marketplace`, and the `plugin-install-*`
folders Codex left in that plugin's cache are deleted. If a started task still reads
the plugin folder, `config.toml` lists plugins as `plugins = {…}` (Codex breaks
such a file) or the removal fails, the plugin stays until the next update, the
update succeeds and its summary and `codexDeferredReason` name the cause. Codex
is deferred (`codexDeferred: true` with the reason) only if the release store or
its entrypoint cannot be installed; `pack-update.mjs status --root "$PRODUCT_STATE" --request-id <id>`
reports it.

With `--antigravity`, live Antigravity work can keep its plugin busy. The
request then stays `waiting` with the reason, while Claude and Codex already use
the new version. The same background job retries only Antigravity until the work
ends and only then reports `active`; a newer version or a rollback replaces the
wait. If the machine restarted meanwhile, repeat the same `enqueue` to continue.
If that Antigravity step fails or its background job cannot start, the request is
`failed` with the reason, never `active`; the same `enqueue` repeats only this step.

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
QA result (`qaAdmission.qa` or a legacy `mono-qa certificate` on disk).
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
key and a tester mode other than `gate` (a pack release has mode `release`), the
install proceeds without QA admission. A rollback proceeds without QA admission or a release key, including
when every place that will change receives a strictly older version. During a
manual rollback, leave places already verified at the target tag untouched.

Legacy non-side-by-side folder condition (only when manually overwriting an
in-place cache without `current.json`): list the installed version folders each
update will overwrite or delete, pause launches in the affected products and run
`node <pack-root>/scripts/verify-pack-state.mjs before-update --folder DIR
--products-root DIR` for each folder; wait until no live or unknown session or
worker holds it. An incompatible release instead needs [Quiescence](#quiescence)
in every product. Work installs through `pack-install.mjs` serialize only via
`pack-install.lock` without holder polling or installer pauses (see below).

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
2. Codex, from a clone of the tag: `node scripts/pack-releases.mjs publish
   --repo "$PWD" --tag v<VERSION>`, then `node scripts/codex-entry.mjs install`.
3. Antigravity (optional separate step outside the Claude/Codex transaction,
   shared by `agy` CLI and Antigravity App): run `pack-install.mjs` with
   `--antigravity` (after Claude/Codex succeed) or `--antigravity-only`, or
   install manually into `~/.gemini/config/plugins/mono` with
   `agy plugin install` from a staged `git archive v<VERSION>` directory, then
   verify `agy plugin list --json` reports `mono` enabled at `<VERSION>`. The
   installer runs `agy login --status` first, records tag and tree digest in
   `.mono-agy-install.json`, runs a fresh `agy -p --no-server` check only on
   legacy non-side-by-side updates (skipped when `current.json` / side-by-side
   is active), and
   rolls back only its own Antigravity copy on failure. It never updates or
   uninstalls a directory whose `.mono-agy-install.json` tag and digest do not
   match what it wrote: remove a manual copy with `agy plugin uninstall mono`
   or skip Antigravity with `--remove-place "$HOME/.gemini/config"` (or by
   omitting `--antigravity`).
4. Compare each place's version cache with `git archive v<VERSION>`: every path,
   type, mode and content must match. Allowed extras are only tool service
   objects: Claude's `.in_use/`
   and Antigravity's `plugin.json` and `.mono-agy-install.json`.
   Codex commit proof: `commit` in `~/.mono/releases/current.json`
   must equal the full commit of `v<VERSION>`; otherwise the Codex place is not verified.
   Antigravity ownership proof requires `.mono-agy-install.json` inside `path`
   from `agy plugin list --json` with matching `source`, `tag`, `revision`, and
   tree `digest`.
5. Legacy non-side-by-side fresh check (skipped when side-by-side `current.json`
   is active, see `shouldSkipFreshCalls`): `claude -p` and (when opting in)
   `agy -p --no-server` load a Mono skill from the new version folder. Codex has
   no model check: its `mono-entry` and `current.json` are verified instead.
   In Claude, an open orchestrator chat checks `pack-releases.mjs current` after
   a pack release/update or at new session start (not on every turn) and, when
   `current.version` differs from `<pack-root>/VERSION`, reads
   `<current.packRoot>/skills/orchestrator/SKILL.md` directly, switches its
   `<pack-root>` to `current.packRoot` for references, scripts and subsequent
   version checks, and continues without re-invoking the skill (re-invoking can
   return the cached old version; live workers stay on their bound version); in
   Codex and Antigravity in-session reload is unverified, so running sessions keep
   old rules until restarted.
   After a compaction the orchestrator always rereads that file in full. In Claude
   the plugin's `SessionStart` hook (`compact`, `scripts/compact-hint.mjs`) names the
   installed version and the path; it stays silent for a session bound to a version.
   A chat opened on a plugin version without the hook gets it only after
   `/reload-plugins` or a restart (checked on Claude Code 2.1.355); later updates need
   neither. Codex has no such hook, only the rule in the skill.

A mismatch or failed fresh run means the place is not installed: repeat the
commands, or report it with the reason. Deploy's `packResult` lists each place
([Pack](../skills/deploy/references/pack.md)).

The installer automates these steps with `pack-install.lock` serialization and rollback.
Run the following from the verified tag copy:
`node scripts/pack-install.mjs --root DIR --repo DIR --tag v<VERSION> --config FILE --issue KEY`
(`--wave`, `--profile`, `--remove-place`, `--breaking`, `--antigravity`, `--antigravity-only`; legacy `--watcher-config` is accepted only when stopping running pre-0.112.0 watchers on upgrade; see `--help`).

### Other machines

To install every release on more machines, list them on the machine that runs the
release, in `~/.mono/machines.json`. Without this file the step
does not exist:

```json
[{ "ssh": "HOST", "args": ["--config", "/absolute/path/on/that/machine.json"], "path": "/extra/bin" }]
```

`ssh` is a host that opens without a password prompt. Optional `args` are
`enqueue` options for that machine (its own `--config`, `--root`, `--profile`), with that machine's absolute paths. Optional `path` is added
to `PATH` there when a login shell does not find `node`, `git` or `gh`.

`enqueue` (and `pack-install.mjs --background`) then sends the release to all
listed machines at once: it clones the tag from GitHub into a new folder
`~/.mono/release-copies/<commit>-<id>`, checks the commit, copies the
release verification record of this machine and starts the same background update
there. That update removes only its own folder, once the version is installed; while
it waits, or after a failure, the folder stays. With a list, `enqueue` returns after every machine has answered (up to 15
minutes). An unreachable machine does not affect the others: `enqueue` exits with 1
and names it in `machines`; repeat the same `enqueue` to send again. `status`
asks every machine and sets `installedEverywhere: true` only when the version
selected now on every machine, this one included, is the new one; until then the
release is not finished.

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
`~/.mono/orchestrator/mono/workbench/products.json`. A machine set up before
`~/.mono` keeps `orchestrator/mono-agent-workflow` there, and
`node scripts/mono-home.mjs installer` prints the folder in use.
The last step of a successful install renames such a folder to `~/.mono` once
and leaves links under the old names. It waits for the next install when the
previous version does not know the new folder, a worker of any product is live
or a full check runs on the host; the install summary gives the reason. A
`~/.mono` that is not Mono's stays untouched.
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
team when its UUID and workspace agree. Give each its own verified
probe target. Renaming the team or changing its key in Linear does not
require reinstalling Mono or updating `products.json`, because binding uses
`teamId`, product ID and repository. You can update `linearTeam` in the
product config whenever convenient. Rolling back to 0.103.1 or older still
checks the team name, so `linearTeam` must match `products.json` for that
rollback.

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
PRODUCT_STATE="$(node "$TAG_COPY/scripts/mono-home.mjs" installer)"
registry="$PRODUCT_STATE/workbench/products.json"
node "$TAG_COPY/scripts/workbench-products.mjs" "$registry"
```

The check is offline. The installer pins physical directory identities,
Git metadata, repository, commit, settings and all profiles. A new clone,
a replacement at the same path, a changed binding or new choices need
the full install again. Changes to the desired list take effect at publication.
For another product append its entry, check and repeat the same command
below, including on the same tag. Keep each product's state separate. Never clear a build pause to test roles.
An ID stays reserved for the same permanent root, repository, workspace and
team UUID even if removed from a later list. Its permanent root cannot
become another product’s root or independent copy. Preserve `workbench/owners.json`
beside the registry across downgrades (including on rollback to a tag without a registry). Only the ready pointer admits roles. Use a fresh ID and
state for a new product.
The installer’s own ID belongs only to its permanent checkout. A conflicting project-scoped
plugin must be aligned explicitly before use. Check the effective fetch
and push URLs with `git remote get-url --all origin` and
`git remote get-url --push --all origin` in each clone. The ancestry
check ignores local replacement objects and grafts.

#### Publish and recover

After admission (or directly inside a single locked run) use the full command
below in place of manual steps 0–6. It covers clean installs, updates and the
same tag already present after those steps. If the plugins have already been
updated manually, still run it. Do not edit agent files from a Claude session.

Use a persistent physical Mono checkout for `PRODUCT_CONFIG`
(`.agents/mono.config.json` in the product, including the current
model choices) when this machine owns a Mono checkout. A disposable tag
checkout is suitable for `TAG_COPY` only. On a machine without a permanent
Mono copy, omit `--config` (and optionally `--root` and `--repo`, using
`--source` only when mirroring `darkdepot/mono`): readiness records
`productRoot: null` and never requires a local Mono checkout for installation,
verification or rollback.
Use the same release inputs, profile flags, Ship PR binding (or legacy certificate) and breaking
conditions as for admission.
In a profile with a project installation for the persistent Mono checkout,
verify both user and project scope, even if they share a cache. A mixed
upgrade needs admission. The journal keeps both original versions and
the previous marketplace settings. Leave unrelated project paths alone.
Keep the same profile exclusions when repeating the full command.
One installed agent is enough: either Claude Code (all Claude profiles of this
machine when `claude` is on `PATH`) or Codex (the active `CODEX_HOME` when
`codex` is on `PATH`, or an existing recorded Codex place on disk — updated with
a single-line hint to pass `--remove-place` if Codex is not needed). An empty
`.claude` or `.codex` folder without its program does not count as an installed
agent, and a missing recorded `.codex` directory is not recreated without
`codex`; if `claude` disappears from `PATH` after a prior install, the installer
refuses explicitly naming it. Installing or rolling back to a release older than
`0.114.0` requires both Claude and Codex places together and refuses before any
writes if either is absent. Antigravity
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
`CODEX_HOME` through Deploy. Its `mono-entry` must still
open the verified release. After a rollback verify each profile's original
marketplace settings, including any unpinned source and automatic updates. When all places
already match, a compatible standalone run prepares roles without changing
plugins or waiting for an open Codex client.

```bash
PRODUCT_STATE="$(node "$TAG_COPY/scripts/mono-home.mjs" installer)"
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
keys are the machine's profile list. A chat whose `CLAUDE_CONFIG_DIR` is not in it, or a machine without that file, gets a clear refusal; repeat the install. Give Deploy the complete result as `packResult` and run its outcome check from the verified release with the same persistent config. Keep the release open until the [private checks](#workbench-role-validation) pass before release and again after installation. Live workers stay on their bound release without U3/U4/U5/U11 adoption hooks, history scans, or entry locks (in Claude, an open orchestrator chat checks `pack-releases.mjs current` after a pack release/update or at new session start and, on a version change, reads `<current.packRoot>/skills/orchestrator/SKILL.md` directly and switches `<pack-root>` to `current.packRoot` instead of re-invoking the skill; in Codex and Antigravity in-session reload is unverified), and an unfinished update journal never locks Workbench entry or blocks a newer tag (newer installs supersede older unfinished `.progress.json` records cleanly).

Work installations serialize only via `pack-install.lock` (no global product `dispatch.lock`/`launch.lock`, no installer `halt` on `control.json` — explicit owner `halt` stays untouched — no holder polling, no direct-launch ban, no mass watcher stop/restart, no abandoned `mono-bench-*` cleanup, and no first-install QA task-directory locking). Run `pack-install.mjs --background` (or `pack-update.mjs enqueue`) for the background `launchd` publisher: if a newer update arrives while a live operation is running, it stays queued (`waiting`) without bootout and installs automatically once the running operation finishes; if an install is interrupted mid-switch, `launchd` restart or the next `pack-install.mjs` / `pack-update.mjs` run finishes recovery or rollback cleanly, restoring the previous verified copies and pointer. Codex always stays outside the Workbench transaction and its rollback, and is updated in the same run whether or not ChatGPT/Codex is open (`«Codex отложен»` only without the release store or if installing its entrypoint fails). `scripts/deploy.mjs` reads the operation record by `operationId` (`waiting` while open pre-`readyAt`, closed/ready `installed` -> «выкатили и проверили», closed `rolled-back` -> «откатили», closed `not-installed`/missing -> `stopped`) without waiting on open chats. Check outcome with `--operation-status <id>`.

From each new Workbench chat run the [session checks](workbench.md) with the
profile-specific verified pack path returned by `scripts/workbench-install.mjs`. Keep
the chat's own profile. For Research, Discovery and Handoff, after reading
the project and before creating the first Issue, load both schemas together
with `ToolSearch({"query":"select:mcp__linear__RetrieveEntities,mcp__linear__CreateIssue"})`.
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
rollbacks return only their own root to its read-only baseline copy. Running work
chats stay on their bound release without U2/U3/U4 adoption clocks or previous-rules
adapters. If the restored caches and roles do not match the saved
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

#### Workbench role validation

After installation, verify the installed pack in fresh private chats on every
installed profile, reading only one preassigned project per product:

- Pass the exact project key and expected UUID to Handoff and its scout; keep
  one chat open while checking another, then return to the first.
- Confirm the loaded version changed, the actual child and nested model and
  effort match before acting and at completion, and that a neighboring project,
  an old role, and a foreign helper are rejected.
- Never issue live writes during the check.
- Shared plugin roles (`mono:idea`, `mono:research`, `mono:discovery`,
  `mono:design`, `mono:tech-evaluation`, `mono:handoff`, `mono:qa`) and plugin
  scouts (`mono:linear-scout`, `mono:code-scout`) load from `agents/*.md` in
  the plugin cache without writing files to `~/.claude*/agents`; `web-scout`
  runs via quarantined `claude-cli` (`scripts/agent-launch.mjs scout --role scout --kind web`,
  see [scout launch](scout-launch.md)).

## Compatibility

Identity is `packVersion` from `VERSION`, positive integer `surfaceRevision` from
`scripts/runtime.mjs`, and optional 40-hex `sourceCommit`.
Each visible session binds its pack folder via `MONO_BOUND_PACK_ROOT`; legacy
attempts on disk remain read-only.
A product model alias (`gpt-latest`, `claude-latest` or `gemini-latest`) follows the latest model
for new launches; each open session stays on its bound pack folder and model.
Mono passes configured model identifiers directly to the host without
pre-launch catalog allowlist refusals; if the host rejects an unknown model, update
the host/pack or pin an earlier model in `models.roles.<role>.model`.

## Quiescence

An incompatible (`--breaking`) update requires each product's state to have no
live legacy workers in `workers.json` and `control.state=idle` (checked via
`scripts/verify-pack-state.mjs quiescence --root /path/to/own/product-state`).
Each product confirms its own quiescence; never edit another product state.
Rollback installs the previous version under the same installer checks.
Model-benchmark roots (`mono-bench-*` under the products directory) count as active only when backed by a live non-watcher process, lock, or unreadable state; `pack-install.mjs` stops any live legacy `watch-workers.mjs` without restarting it and never deletes benchmark roots during installation. Restart
sessions after cut-over. Ordinary compatible updates use the folder condition
in [Plugin Updates](#plugin-updates); they do not require machine-wide quiescence.

## Install-Source Verification (Deploy)

Verify the expected GitHub merge SHA for per-merge, or T and every task's merge
ancestry for the optional wave-drain path, from its matching main checkout. A mismatch is a deploy
blocker. The checkout verifies Git objects; GitHub is the plugin copy source.

## Project Config Contract

Product repos keep only `.agents/mono.config.json`; never vendor skill
bodies, wrappers, workflow lockfiles, checkers or updater CI. A repo that still has
`.agents/mono-workflow.config.json` keeps working: every command finds the file under
either name, and the new name wins when both exist. Rename the `choices` file beside it
in the same commit. Use
`scripts/project-config.mjs --repo /path/to/product --write --clean` for config
migration and `--check` for shape, required fields, placeholders and forbidden files;
`scripts/settings-show.mjs --repo /path/to/product` shows effective settings and each value's source;
an old-shape file is rewritten only by `scripts/settings-check.mjs` after the owner's «да», never by `--write --clean`.
The optional `projectLabels` section needs no manual setup: the orchestrator offers a scheme once
([project labels](project-labels.md#первая-настройка)).
Config fields/policies: [handbook](../HANDBOOK.md#project-config). Use null for absent
workflows; without a deploy block merges close unverified. `workflows.deploy` has no Land alias.

## Project Policy

Code review runs in a separate visible session via
[role:code-review](model-policy.md#roles) using `models.roles` and the personal
profile. Workers run in direct visible sessions with model routes from
`models.roles` and the personal profile; optional `"orchestration"` still
accepts legacy `orchestration.transport` for schema compatibility, with no
effect on visible sessions.

Auxiliary non-interactive Claude runs (`claude --print`) use `--dangerously-skip-permissions`
with the pinned model/effort and inherit normal host session settings and subscription
login. If the Claude CLI or login is unavailable, the host surfaces the error when the
auxiliary run starts.

## Uninstall

Stop all running Mono sessions (orchestrators, workers, and active stage sessions)
first so live processes do not keep writing to `~/.mono/` or product worktrees.
Do **not** delete shared directories (`~/.claude`, `~/.codex`, `~/.codex/skills`,
or `.agents/`) as a whole, because they may hold settings and skills for other
tools.

1. **Claude Code** (repeat in each profile where Mono was installed, passing
   `CLAUDE_CONFIG_DIR` for non-default profiles):
   ```bash
   claude plugin uninstall mono@mono-marketplace
   claude plugin marketplace remove mono-marketplace
   ```
   After `claude plugin uninstall`, the plugin cache may remain in
   `~/.claude/plugins/cache`, and that is harmless.
2. **Codex:** move `mono-entry` outside `~/.codex/skills` (replace `~/.codex`
   with `$CODEX_HOME` if customized), for example:
   ```bash
   mv ~/.codex/skills/mono-entry ~/mono-entry.backup
   ```
3. **Antigravity** (if installed): run `agy plugin uninstall mono`; if the
   stable entrypoint was installed, move `~/.gemini/config/plugins/mono-entry`
   outside the `plugins` directory (for example,
   `mv ~/.gemini/config/plugins/mono-entry ~/mono-agy-entry.backup`).
4. **Mono state and releases:** `~/.mono` holds logs, review reports, and design
   memory for all products (the same data lives in `~/.mono-agent-workflow` on
   older machines). Once all sessions are stopped, leave the directory in place
   or rename it:
   ```bash
   mv ~/.mono ~/.mono.backup
   ```
5. **Product repositories:** delete `.agents/mono.config.json` (and
   `.agents/mono.choices.json` if present) and commit the removal; clean up any
   active worktrees under `.worktrees/` with `git worktree remove`.

## Release Policy

Use SemVer; pre-1.0 breaking minors require clear release notes. Release tasks
update `VERSION` and the plugin manifests (`.claude-plugin/plugin.json`,
`.codex-plugin/plugin.json`; `scripts/validate-plugin.mjs` validates semver in each).
See [Try unreleased code](#try-unreleased-code) to test changes from a checkout
without installing a release.

### Try unreleased code

To try unreleased code without installation, launch Claude from the checkout with
`claude --plugin-dir "$PWD"`, or open `skills/<skill>/SKILL.md` from Codex in that
checkout. These sessions do not change the installed pack.
