# Plugin Installation and Compatibility

## Quick Install and Update

One command installs Mono from scratch or updates an existing installation (including transitions from `0.113.1`, `0.114.0`, and `0.115.0`) across all Claude Code profiles, Codex, Antigravity (add `--antigravity` when piping through `curl … | sh`; running `bin/mono install` directly in a terminal without `current.json` asks interactively), and listed remote machines (`~/.mono/machines.json`), without requiring Node.js:

```bash
curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install
```

- **With Antigravity:** append `--antigravity` (`curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install --antigravity`).
- **Specific version:** append the version number (`curl -fsSL https://raw.githubusercontent.com/darkdepot/mono/main/bin/mono | sh -s -- install <VERSION>`), or run `bin/mono install <VERSION>` from a checkout of the new tag (running `bin/mono install` from an installed release works starting with `0.116.0`; `0.115.0` and older do not have `install`).
- **Rollback (from saved releases under `~/.mono/releases/`, without re-downloading the Mono archive):** `bin/mono rollback` (previous version) or `bin/mono rollback --version 0.115.0` (Claude Code refreshes its plugin catalog during rollback, and other machines need `ssh`, so network access may still be required).
- **Legacy compatibility shim (`scripts/pack-update.mjs` from a `0.116.0` checkout):** `node "$TAG_COPY/scripts/pack-update.mjs" enqueue ...` delegates directly to `bin/mono install` and prints the final JSON result; `status` reads `~/.mono/releases/current.json`, installed places, and `~/.mono/releases/.machines-status.json`.

## System Requirements (macOS)

Mono installs and updates on macOS using built-in OS tools without Node.js;
Node.js 22.13+ is still needed to run the remaining JavaScript scripts. **Full
Xcode and Apple Command Line Tools are not required.** A working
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
through `<pack>/bin/mono settings choose --repo <product> --set design.tool=<tool> --if-unset`: into the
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
semver (`bin/mono validate-plugin`) and may track the stable entrypoint
independently from bundle `VERSION` (release tasks currently bump both).

### Side-by-side release store (`~/.mono/releases/`)

Side-by-side Mono versions live as immutable verified directories under
`~/.mono/releases/<commit>/` (staged into a sibling temporary
directory first with `release-manifest.json`, then published via atomic
`rename(2)` without copying owner profiles or state).
New launches read a single atomically replaced pointer
`~/.mono/releases/current.json` (guarded by a monotonic sequence
so late completion of an older operation never overwrites a newer selection),
and `bin/mono rollback` switches `current.json` back to the verified previous
release without touching directories held by running tasks. Each task/session
binds its resolved `packRoot` once and propagates it to children, helpers,
reviewers and resumes via `MONO_BOUND_PACK_ROOT`.

## Plugin Updates

`bin/mono install` installs a merged, tagged release `v<VERSION>` for every
available agent — one agent (`claude` or `codex`) is enough: all Claude Code
profiles (`~/.claude`, `~/.claude-*`, or custom `--profile DIR`) when `claude`
is on `PATH`, and the active Codex home (`~/.codex` or `CODEX_HOME`, writing
`<CODEX_HOME>/skills/mono-entry/SKILL.md` without modifying `config.toml`) when
`codex` is on `PATH` or `~/.codex` already exists. Antigravity
(`~/.gemini/config/plugins/mono`) is opt-in via `--antigravity` (or interactive
prompt on first terminal install without `current.json`), updates automatically
once installed, and is skipped cleanly with `--no-antigravity` or when `agy` is
absent. If a second agent is added later, the next `bin/mono install` picks it
up.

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
   can run directly in a clean checkout with temporary `HOME` (`MAC_TESTS` and
   `RELEASE_MAC_RUNS`).
   It writes the CI+host record to `landing/release-verification/<tree>.json`
   (passed macOS tests in `host.tests`); no status, no tag. QA then reads it with
   `pack-release.mjs check-record`. Repeat tests only when one failed
   (`verify.mjs --rerun-failed`), the flaky tests themselves changed, the tree
   has no record, or the environment changed. `--full` replaces CI with `verify.mjs`
   on the Mac; name the reason in the release Issue.
2. Publish the tag:
   `node scripts/pack-release.mjs publish --root "$PRODUCT_STATE" --repo "$REPO" --tag "v$RELEASE_VERSION" --commit "$RELEASE_COMMIT"`.
   It validates the green record for the commit's tree and configured command,
   posts GitHub commit status `mono/release-verification` (`success`), reads it
   back, then creates and pushes `v$RELEASE_VERSION`.
3. `.github/workflows/release.yml` requires green `mono/release-verification`
   before creating the release page and release assets (`SHA256SUMS.txt`,
   `mono-<VERSION>-pack.tar.gz`, `mono-<VERSION>-manifest.json`, and platform
   binaries) whenever release verification is required.

### Transition shim (`scripts/pack-update.mjs`)

For one transition release, `scripts/pack-update.mjs` acts as a thin shim to
`bin/mono install` so the legacy update command from `UPGRADING.md` keeps
working with its existing flags and exit codes:

```bash
# Preferred single command (no Node required):
bin/mono install <VERSION> [--antigravity]

# Legacy compatibility shim (runs bin/mono install synchronously and returns the final JSON):
node "$TAG_COPY/scripts/pack-update.mjs" enqueue --tag "v$RELEASE_VERSION" \
  [--commit "$RELEASE_COMMIT"] --repo "$TAG_COPY" --root "$PRODUCT_STATE" \
  --config "$PRODUCT_CONFIG" [--antigravity]
node "$TAG_COPY/scripts/pack-update.mjs" status --root "$PRODUCT_STATE"
```

When an older background `launchd` update is still live, `bin/mono install`
waits for it to finish before starting the new update, and only boots out dead
Mono one-shot `launchd` jobs by exact label without touching `workbench/`,
`operations/`, `op/`, `products.json`, `owners.json`, `landing/install/`, or
`releases/bindings/`. Legacy installer helper records are cleaned up only after
both the active release and the previous release were installed by the new
installer.

`pack-update.mjs status` reads `~/.mono/releases/current.json`, the installed
places, and `~/.mono/releases/.machines-status.json` directly and reports
`code`, `state`, `requestId`, `selected`, `places`, `machines`, and
`installedEverywhere`.

### In-session reload and compaction hint

<<<<<<< HEAD
In Claude, an open orchestrator chat checks `pack-releases.mjs current` after a
pack release/update or at new session start (not on every turn) and, when
`current.version` differs from `<pack-root>/VERSION`, reads
`<current.packRoot>/skills/orchestrator/SKILL.md` directly, switches its
`<pack-root>` to `current.packRoot` for references, scripts and subsequent
version checks, and continues without re-invoking the skill (live workers stay
on their bound version); in Codex and Antigravity in-session reload is
unverified, so running sessions keep old rules until restarted.
=======
Legacy `scripts/pack-install.mjs` admission (normal `0.116.0` updates use
`bin/mono install`, which verifies `SHA256SUMS.txt` and the release manifest
directly without a tag checkout or `--check-admission`).

`--check-admission` remains available as an optional read-only dry-run; normal
background updates verify release identity and integrity once directly inside
the single locked run without a separate preliminary pass:
>>>>>>> origin/main

After a compaction the orchestrator always rereads that file in full. In Claude
the plugin's `SessionStart` hook (`compact`, `bin/mono compact-hint` with
`MONO_NO_DOWNLOAD=1`, reading the cached binary in `<mono_home>/bin/<version>/`
without Node and without downloading) names the installed version and the path;
it stays silent for a session bound to a version. Codex has no such hook, only
the rule in the skill.

Deploy's `packResult` carries the installer's JSON report (`version`, `commit`,
`places`, `machines`) and verifies it against the GitHub release tag and
`~/.mono/releases/current.json` ([Pack](../skills/deploy/references/pack.md)).

### Other machines

To install or roll back every release on more machines, list them on the machine
that runs the release, in `~/.mono/machines.json`. Without this file the step
does not exist:

```json
<<<<<<< HEAD
[{ "ssh": "HOST", "args": ["--profile", "/absolute/path/on/that/machine"], "path": "/extra/bin" }]
```

`ssh` is a host that opens without a password prompt. Optional `args` are
`bin/mono install` / `bin/mono rollback` options for that machine (for example
`--profile` or `--codex-home`; legacy `--root`, `--config`, `--watcher-config`
flags are ignored safely). Optional `path` is prepended to `PATH` there when a
login shell does not find `git`, `claude`, `codex`, or `agy`.

`bin/mono install` and `bin/mono rollback` send the executing version's
`bin/mono` launcher over SSH to all listed machines concurrently (up to 15
minutes, with `MONO_UPDATE_THIS_MACHINE_ONLY=1` so remote machines never loop).
An unreachable machine does not roll back the others: the command exits with `1`
and names the failed machine in `machines`; repeat the same `bin/mono install`
or `bin/mono rollback --version <VERSION>` to bring all machines to the same
version. The remote summary is saved in `~/.mono/releases/.machines-status.json`
and cleared before the next dispatch so `pack-update.mjs status` never reports a
stale success.
=======
[{ "ssh": "HOST", "args": ["--profile", "/absolute/path/to/extra/claude-profile"], "path": "/extra/bin" }]
```

`ssh` is a host that opens without a password prompt. Optional `args` are extra
`bin/mono install` / `rollback` options for that machine (such as `--profile` or
`--codex-home`); legacy `--root`, `--config`, and `--watcher-config` entries are
skipped automatically. Do not keep `--antigravity` in `machines.json`: an
already installed Antigravity plugin is detected and updated automatically, while
remote `bin/mono rollback` rejects `--antigravity` (for a first-time Antigravity
install, pass `--antigravity` once and remove it before rolling back). Optional
`path` is prepended to `PATH` there when a login shell does not find `claude`,
`codex`, `git`, or `curl`.

`bin/mono install` and `bin/mono rollback` (as well as the `pack-update.mjs
enqueue` transition shim) send the current `bin/mono` launcher over `ssh` to all
listed machines in parallel without requiring Node.js or a repository checkout
on the remote host, and wait up to 15 minutes per machine. An unreachable
machine does not affect the others: the command exits with 1 and names it in
`machines`. For `install`, repeat the same command to retry; for `rollback`,
retry with the explicit target version (`bin/mono rollback --version 0.115.0`),
because repeating bare `bin/mono rollback` without a version switches the local
machine forward again. Set `MONO_UPDATE_THIS_MACHINE_ONLY=1` to update only the
local machine. `pack-update.mjs status` reads
`~/.mono/releases/.machines-status.json` from the last run and sets
`installedEverywhere: true` only when every listed machine confirmed the active
version.
>>>>>>> origin/main

### Mono in Linear Workbench

Linear Workbench uses the same single `bin/mono install` installation and
discovers products directly from each checkout's `.agents/mono.config.json`
(`scripts/workbench.mjs product`) and session/worker context
(`scripts/workbench.mjs host`), without a separate product registry or
`workbench/ready.json`. Open Workbench chats stay on their bound release while
new sessions pick up the updated `current.json` / plugin version.

#### Workbench role validation

After installation, verify the installed pack in fresh private chats on every
installed profile, reading only one preassigned project per product:

- Pass the exact project key and expected UUID to Handoff and its scout; keep
  one chat open while checking another, then return to the first.
- Confirm the loaded version changed.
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

## Install-Source Verification (Deploy)

Verify the expected GitHub merge SHA from its matching main checkout. A mismatch is a deploy
blocker. The checkout verifies Git objects; GitHub is the plugin copy source.

## Project Config Contract

Product repos keep only `.agents/mono.config.json`; never vendor skill
bodies, wrappers, workflow lockfiles, checkers or updater CI. A repo that still has
`.agents/mono-workflow.config.json` keeps working: every command finds the file under
either name, and the new name wins when both exist. Rename the `choices` file beside it
in the same commit. Use `bin/mono project-config --repo /path/to/product --write` to create a
config and `--check` for shape, required fields, placeholders and forbidden files;
`bin/mono settings show --repo /path/to/product` shows effective settings and each value's source;
an old-shape file is rewritten only by `scripts/settings-check.mjs` after the owner's «да».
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
`.codex-plugin/plugin.json`; `bin/mono validate-plugin` validates semver in each).
See [Try unreleased code](#try-unreleased-code) to test changes from a checkout
without installing a release.

### Try unreleased code

To try unreleased code without installation, launch Claude from the checkout with
`claude --plugin-dir "$PWD"`, or open `skills/<skill>/SKILL.md` from Codex in that
checkout. These sessions do not change the installed pack.
