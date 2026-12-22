# Session Audit Formats and Commands

Detailed storage layout, load-matching semantics, and command output schemas for `.claude/skills/session-audit/SKILL.md`.

## Data Root

`SESSION_AUDIT_HOME`, else `<MONO_WORKFLOW_STATE_ROOT or ~/.mono-agent-workflow>/orchestrator/mono-agent-workflow/session-audit/`.
Every command stops when the root (after resolving symlinks) lies inside a git checkout, the mono repository, or a pack install directory (`packInstallDirs` of `config.json`, or any directory with a Mono plugin manifest), respecting real folder case. Ids and path segments must match `[A-Za-z0-9._-]` (no `..`); every write/delete traverses plain directories inside the root, never symlinks or hard-linked files.

`collect` and `extract` hold `<data root>/lock` (created atomically with holder pid and unique token) and write only while `state.json` names their pass and session. An existing lock is never auto-reclaimed: the command stops with `holderPid`, `holderSession`, `lockAgeMinutes`, and `holderAlive`. Only after the owner says «забери проход», run `collect --take-over`, which acquires the lock and appends to `<data root>/lock.log`.

Files in the data root:
- `<data root>/config.json` overrides repo `config.json` key by key: `runPrefixes`, `standCodexHomes`, `excludedSessions`, `reportTeam` (Linear team for the weekly report document; `projectId` is legacy fallback), `triageTeam` (Linear team for Triage). Missing `reportTeam`/`projectId` or `triageTeam` stops `plan`.
- `state.json`: `boundary`, `deferredTails`, and `pending` (`uuid`, `windowStart`, `windowEnd`, `startedAt`, `sessionId`, `deferredTails`, plus `takenOverAt`, `takenOverFrom`, `holders` after takeover). Moving `boundary` moves `pending.deferredTails` to `state.deferredTails` so records mid-write (`file`, `offset`) are read as new on the next pass regardless of timestamp.
- `queue.json`: `{signals: []}` of unopened signals (`collect` counts, `signals` writes, `commit` removes opened).
- `findings.json`: persistent findings registry (U7).
- `runs/<pass uuid>/`: `map.json`, `collect-report.json`, `log`, `extract/<session>/chunk-NN.md`, `signals.json`, `opened.json`, `checked/`, `checks.json`, `findings.json`, `F-<uuid>/finding.json`, `selection.json`, `plan.json`, `summary.json`.

## collect

Window: `(boundary, now]` (first pass uses `firstPassDays`, default 7). Events are new by their own timestamp; file mtimes only skip untouched files.
- Resumes an unfinished pass of this session (same uuid/window). Another session's unfinished pass stops with `passUuid`, `holderSession`, and `silentMinutes`.
- Empty window + empty queue prints `nothingNew: true` and writes nothing.
- Unknown session record kind stops with every file and line.
- Writes `collect-report.json` (`read` sessions and `skipped` files with `compressed`, `unreadable`, or `unparsable`) and prints `прочитано N, пропущено M`.

Mono load matching:
- Counts Claude `isMeta` user records starting with `Base directory for this skill: <dir>/skills/<name>` whose body (after blank line, excluding trailing `ARGUMENTS: …`) equals `skills/<name>/SKILL.md` of a tag without frontmatter or has a Mono pack root `<dir>`, and Codex reads of `…/skills/<name>/SKILL.md`.
- Partial reads (`Read` offset/limit, `sed -n`, `head`, `tail`, truncated output) count with a pack root path or ≥10 non-empty body lines; full reads match a tag only on whole-text equality, partial reads only on a single contiguous range. Search output (`rg`, `grep`) is not a read.
- JSON-encoded Codex outputs are unpacked first; reads with known output are judged on that output (mismatch → `unconfirmed`), ambiguous outputs only match a uniquely fitting read. Relative paths resolve against command cwd.
- Excluded: quoted load lines, `invoked_skills` attachments, foreign skills with Mono names, sessions without loads, and audit sessions (`.claude/skills/session-audit` plus their subagents, forks, and headless runs). Codex items without id are distinguished by time/position; fork copies are skipped only when matching a parent item in the initial copy burst.

## map.json

- Top-level: `schema`, `passUuid`, `startedAt`, `window` (`start`, `end`), `tags`, `deferredTails[]` (`session`, `file`, `offset`, `line`), `queueLength`.
- `sessions[]`: `id`, `ids` (joined by resume copies), `host` (`claude`, `codex`), `profile`, `files`, `cwd`, `product` (linked worktrees resolve via `.git` file; deleted folders keep folder name; `orchestrator/<product>` for registered workers; else `unknown`), `kind` (`owner`, `orchestrator`, `stage-agent`, `worker`, `review`), `run` (`marked`, `reasons`: `qa-load` when not loading orchestrate, `prefix:<p>`, `stand-home:<h>`), `loads[]` (`skill`, `at`, `path`, `partial`, `version`), `links` (`parent` `{id, via}`, `orchestrator` `{product, via}`, `task`, `stages`), `linkStatus` (`linked` | `none`), `newEvents`, `forkedFrom`, `forkTime`, `forkCopiesSkipped`, `revisitKeys`, `firstNewEvent`, `lastNewEvent` (`key`, `ts`).
- `version`: `{status: "confirmed", tags, range}` (tag or `first..last`) or `{status: "unconfirmed", pathHint}` based on exact tag match of loaded `SKILL.md` and subsequent pack files read.
- `links.parent.via`: `subagent-meta`, `codex-thread-spawn`, `codex-fork`, `parent-output` (child id printed in exactly one parent output); ambiguous links stay empty.
- `sources`: `ledger[]` (`product`, `path`, `line`, `ts`) and `reports[]` (`kind`: `phase-report`, `candidate-report`, `review-receipt`, `qa-report`; `product`, `path`, `ts`), including review receipts in `history/*.json` of evidence roots timed by `receipt.recordedAt`.
- `counters`: `sessions`, `newEvents`, `byProduct`, `byKind`, `byVersion`, `byHost`, `sources`, `excluded` (`noMonoLoad`, `audit`, `configured`, `noNewEvents`).

## extract

Writes digest chunks to `runs/<uuid>/extract/<session>/` and lists `chunks[]` (`file`, `bytes`, `contextBytes`, `entries`, `first`, `last`).
- Line format: `[time #key] kind: text`, where `key` is the Claude record uuid or Codex item id (`check` accepts with or without `#`).
- Kinds: `owner` (or `prompt` in subagents/headless) verbatim with commands, `assistant` visible text, `question` (options + `status`), `answer` (at reply time), `load` with version, `op` (plan/helper/write tool names only), `second-model` (`codex exec` / `claude -p` command + output up to 20 KB). No other tool results or reasoning.
- Split at stage loads and at 200 KB (`[part i/n #key]` for oversized entries); each chunk carries up to 20 KB of prior context (last stage load + earlier owner words).

## cost

Sums Claude usage for pass sessions (matched by pass uuid) or given session ids + `subagents/`, deduplicating `message.id` (largest usage wins) per `scripts/token-usage.mjs`: `usage`, `tokens` (input + output), `cacheReadTokens` separately. With `--pass`, counts records from pass start across all `holders` (`budgetTokens` excludes cache reads).

## measure

Repeatable delivery metrics for any UTC window and product, independent of `collect`:
- Enters tasks by PR merge UTC timestamp (`--from`..`--to`), including all attempts.
- Computes the 5 R9 metrics + cache share: first-launch-to-merge (median, p90); verification/wait + CI share (interval union without double counting, using `review.startedAt` only when `review.spent === true` and ≥ `admitted round N`, else `verification.log` mtime, else `round N ... done`, plus `ci wait start/end`); worker input tokens/task + cache share; waiting input-token share; CI readiness (earliest check-suite `created_at` to first/last initial conclusion, gap to round request, reruns separate).
- Reads Claude/Codex `.jsonl` and `.jsonl.zst` (`zlib.zstdDecompressSync`), taking cumulative deltas on resumed sessions, deduplicating by id, ignoring unknown record kinds, and reporting corrupt/unreadable files in `skipped`.
- Reports per-executor inter-call intervals inside waits and share violating the 5-minute goal (excluding result call).
- Classifies release-verification stops from `<orchestrator>/<product>/landing/release-verification/<tree>.json` (U3) into environment failures, repeats, distinct failures, or «записей нет».
- Saves `observations.json`, `report.json`, `section.md` under `<data root>/measurements/<product>/<window>/`; re-runs reuse `observations.json` deterministically. `--compare` prints the 01–14.12.2026 baseline and flags missing metrics.
