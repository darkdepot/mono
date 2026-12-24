#!/usr/bin/env node
// Picks up what earlier runs left behind: interrupted removals, crashed attempts, copies made before cleanup existed.
// Judged by state, never by age. Only what Mono can prove it created is touched; everything else is counted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { atomicJson, findMonoStateRoot, isMain, runtimePackRoot, withLock } from "./runtime.mjs";
import { checkBusy, checkTreeClean, classifyIgnored, cleanAttempt, deleteKnownFolder, listWorktrees, measureTree, readBusySnapshot,
  readPlainJson, removeTempDir, removeWorktree, runGit, safeTrimTarget } from "./cleanup.mjs";
import { retireFiles } from "./orchestrator/command-state.mjs";
import { isOwnedCanonicalDir } from "./orchestrator/launch.mjs";
import { bindingsDirPath, listStagedReleases, readCurrentRelease, withPointerLock } from "./pack-releases.mjs";
import { cleanQaWorkspace, finishedWorkspaceIds, WORKSPACE_FILE_RE } from "./qa-workspace.mjs";
import { dropCodexSessions, reviewSessionsDirectory } from "./review-rounds.mjs";

const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u, ATTEMPT_RE = /^([A-Z][A-Z0-9]*-\d+)-a([1-9]\d*)$/u, HEX40_RE = /^[0-9a-f]{40}$/u;
const QA_DEPTH = 5, GITHUB_BATCH = 50, SCOPES = ["task", "project"];
const oneLine = error => String(error?.message ?? error).replace(/\s+/g, " ").trim();
const entriesOf = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return []; } };
const namesOf = dir => entriesOf(dir).map(entry => entry.name);
const exists = target => Boolean(fs.lstatSync(target, { throwIfNoEntry: false }));
const headOf = dir => { const res = runGit(dir, ["rev-parse", "--verify", "HEAD"]); return res.status === 0 ? res.stdout.trim() : null; };
const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const workersOf = root => {
  const { status, data } = readPlainJson(path.join(root, "workers.json"));
  return status === "missing" ? {} : status === "ok" && isRecord(data) ? data : null;
};

function readAttempts(root) {
  const names = new Set([...namesOf(path.join(root, "dispatch")), ...namesOf(path.join(root, "consumed"))].filter(name => ATTEMPT_RE.test(name)));
  return [...names].map(name => {
    const [, issue, number] = ATTEMPT_RE.exec(name), attempt = Number(number), files = retireFiles(root, issue, attempt);
    const own = value => (isRecord(value) && value.issue === issue && value.attempt === attempt ? value : null);
    const receipt = own(readPlainJson(files.receipt).data), entry = own(readPlainJson(path.join(files.archive, "entry.json")).data);
    const pins = readPlainJson(path.join(root, "dispatch", name, "pins.json")).data;
    const run = receipt?.mode === "closeout" && receipt.deployRun?.merge ? receipt.deployRun : null;
    return { name, issue, attempt, entry, retired: Boolean(receipt && entry), mergedHead: HEX40_RE.test(run?.head ?? "") ? run.head : null,
      worktree: entry?.worktree ?? pins?.worktree, evidenceRoot: entry?.evidenceRoot ?? pins?.evidenceRoot };
  });
}

// Heads GitHub itself calls the last commit of a merged PR. No answer means nothing is known, so the copy stays.
export function askMergedHeads(repoDir, heads) {
  const merged = new Set(), origin = runGit(repoDir, ["remote", "get-url", "origin"]).stdout?.trim() ?? "";
  const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u.exec(origin);
  for (let at = 0; match && at < heads.length; at += GITHUB_BATCH) {
    const batch = heads.slice(at, at + GITHUB_BATCH);
    const query = `{repository(owner:"${match[1]}",name:"${match[2]}"){${batch.map((sha, i) =>
      `c${i}:object(oid:"${sha}"){...on Commit{associatedPullRequests(first:10){nodes{state headRefOid}}}}`).join(" ")}}}`;
    const res = spawnSync("gh", ["api", "graphql", "-f", `query=${query}`], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
    let commits = {};
    try { commits = JSON.parse(res.stdout).data.repository ?? {}; } catch {}
    batch.forEach((sha, i) => {
      if (commits[`c${i}`]?.associatedPullRequests?.nodes?.some(pr => pr.state === "MERGED" && pr.headRefOid === sha)) merged.add(sha);
    });
  }
  return merged;
}

function findQaCopies(dir, depth = 0) {
  const entries = entriesOf(dir);
  const git = entries.find(entry => entry.name === ".git");
  if (git) return git.isDirectory() ? [dir] : [];
  return depth >= QA_DEPTH ? [] : entries.filter(entry => entry.isDirectory() && entry.name !== "node_modules").flatMap(entry => findQaCopies(path.join(dir, entry.name), depth + 1));
}

// Until its report is published a pass may still use its copy, even when the task is already merged.
const isPassOpen = (dir, scope) => ["launch", "progress"].some(name => exists(path.join(dir, `${scope}-${name}.json`))) && !exists(path.join(dir, `${scope}-publication.json`)) &&
  !readPlainJson(path.join(dir, `${scope}-progress.json`)).data?.closedAt;

// An independent clone a tester made next to the evidence. It goes only when the product repository has every commit
// its refs and reflog point at and its HEAD is part of the merged history; a tester's own repository never qualifies.
function cleanQaCopy(copy, main, mergedHeads, { snapshot, dryRun }) {
  const out = (action, reason, extra = {}) => ({ path: copy, action, reason, files: 0, bytes: 0, ...extra });
  const head = headOf(copy);
  if (!isOwnedCanonicalDir(copy) || !head) return out("keep", "not a readable git copy");
  if (listWorktrees(copy)?.length !== 1) return out("keep", "has linked worktrees");
  const tips = runGit(copy, ["rev-list", "--no-walk", "--all", "--reflog", "HEAD"]);
  if (tips.status !== 0) return out("keep", "not a readable git copy");
  const missing = shas => {
    const res = runGit(main, ["cat-file", "--batch-check"], 60_000, `${shas.join("\n")}\n`);
    return res.status !== 0 || res.stdout.includes(" missing");
  };
  if (missing([head])) return out("keep", "not a copy of the product");
  if (missing(tips.stdout.trim().split("\n"))) return out("keep", "has commits the product does not");
  const unmerged = runGit(main, ["rev-list", "-1", head, "--not", ...mergedHeads, "--glob=refs/remotes/origin/HEA[D]"]);
  if (unmerged.status !== 0 || unmerged.stdout) return out("keep", "not merged");
  const clean = checkTreeClean(copy, head), ignored = clean.ok ? classifyIgnored(copy) : clean;
  if (!ignored.ok) return out("keep", ignored.reason);
  const action = !ignored.unknown.length ? "remove" : ignored.knownDirs.length ? "trim" : "keep";
  const reason = action === "remove" ? "qa copy of a merged task" : `unknown ignored: ${ignored.unknown.slice(0, 4).join(", ")}`;
  const busy = checkBusy(copy, snapshot, "qa copy");
  if (action === "keep" || !busy.ok) return out("keep", busy.ok ? reason : busy.reason);
  if (dryRun) return out(action, reason);
  const free = checkBusy(copy, readBusySnapshot(), "qa copy");
  if (!free.ok) return out("keep", free.reason);
  if (action === "remove") {
    const stats = measureTree(copy);
    fs.rmSync(copy, { recursive: true, force: true });
    return out(action, reason, stats);
  }
  const done = ignored.knownDirs.map(rel => [safeTrimTarget(copy, rel), rel]).filter(([target]) => target)
    .map(([target, rel]) => deleteKnownFolder(target, path.posix.basename(rel))).filter(res => res.deleted);
  return done.length ? out(action, reason, { files: done.reduce((sum, res) => sum + res.files, 0), bytes: done.reduce((sum, res) => sum + res.bytes, 0) }) : out("keep", "nothing trimmed");
}

// Copies of releases that another machine sent here for a background update. A folder Mono did not name after its commit is not one of them.
const listReleaseCopies = dir => namesOf(dir).filter(name => HEX40_RE.test(name)).map(name => path.join(dir, name))
  .filter(copy => isOwnedCanonicalDir(copy) && exists(path.join(copy, "VERSION")) && headOf(copy) === path.basename(copy))
  .map(copy => ({ commit: path.basename(copy), version: fs.readFileSync(path.join(copy, "VERSION"), "utf8").trim(), packRoot: copy, isCopy: true }));

// An update that has not finished, or failed with a host left to retry, still runs from its copy.
const isUpdateOpen = status => ["queued", "preparing", "waiting"].includes(status?.state) || Boolean(status?.deferredHost);
const awaitedCommits = root => {
  const requests = path.join(root, "workbench/updates/requests");
  return namesOf(requests).map(id => readPlainJson(path.join(requests, id, "status.json")).data).filter(isUpdateOpen).map(status => status.commit);
};

// The current and the previous version stay, and so does a newer one that is staged but not active yet, the one this
// process runs from, and any version a registered worker, a bound session, an open update or a live process still uses.
function sweepReleases(root, { snapshot, dryRun, record }) {
  const stateRoot = findMonoStateRoot(root), releasesRoot = stateRoot && path.join(stateRoot, "releases");
  if (!releasesRoot || !exists(releasesRoot)) return;
  const older = (a, b) => a.localeCompare(b, "en", { numeric: true }) < 0;
  const products = namesOf(path.join(stateRoot, "orchestrator")).map(name => path.join(stateRoot, "orchestrator", name));
  for (const release of [...listStagedReleases(releasesRoot), ...listReleaseCopies(path.join(stateRoot, "release-copies"))]) {
    const current = readCurrentRelease(releasesRoot, { verify: false });
    if (!current?.previous || !older(release.version, current.version) || !older(release.version, current.previous.version)) continue;
    const registries = products.map(workersOf);
    if (registries.includes(null)) return;
    const bindings = bindingsDirPath(releasesRoot), bound = namesOf(bindings).map(name => readPlainJson(path.join(bindings, name)).data);
    const used = new Set([fs.realpathSync(runtimePackRoot()), ...[...registries.flatMap(Object.values), ...bound].map(user => user?.packRoot)]);
    if (used.has(release.packRoot) || products.flatMap(awaitedCommits).includes(release.commit)) continue;
    const row = { path: release.packRoot, action: "remove", reason: `Mono ${release.version}`, files: 0, bytes: 0 };
    if (release.isCopy) {
      const clean = checkTreeClean(release.packRoot, release.commit), ignored = clean.ok ? classifyIgnored(release.packRoot) : clean;
      const reason = !ignored.ok ? ignored.reason : ignored.unknown.length ? `unknown ignored: ${ignored.unknown.slice(0, 4).join(", ")}` : null;
      if (reason) { record({ ...row, action: "keep", reason }); continue; }
    }
    const busy = checkBusy(release.packRoot, dryRun ? snapshot : readBusySnapshot(), "Mono version");
    if (!busy.ok) { record({ ...row, action: "keep", reason: busy.reason }); continue; }
    if (!dryRun) {
      Object.assign(row, measureTree(release.packRoot));
      const removed = withPointerLock(releasesRoot, () => {
        const now = readCurrentRelease(releasesRoot, { verify: false });
        if ([now?.commit, now?.previous?.commit].includes(release.commit)) return false;
        fs.rmSync(release.packRoot, { recursive: true, force: true });
        return true;
      });
      if (!removed) continue;
    }
    record(row);
  }
}

async function sweepLocked(root, { dryRun, askMerged }) {
  const rows = [], counts = { foreign: 0, unownedReviews: 0 };
  const record = (row, { issue = null, attempt = null, logged = false } = {}) => {
    const full = { at: new Date().toISOString(), issue, attempt, path: row.path, action: row.action, reason: row.reason, files: row.files ?? 0, bytes: row.bytes ?? 0 };
    rows.push(full);
    if (!dryRun && !logged && row.action !== "keep") fs.appendFileSync(path.join(root, "cleanup.jsonl"), `${JSON.stringify(full)}\n`, { mode: 0o600 });
  };
  // One failed item is a kept item: the rest of the sweep goes on.
  const step = async (target, owner, action) => {
    try { await action(); } catch (error) { record({ path: target, action: "keep", reason: `error: ${oneLine(error)}` }, owner); }
  };
  const workers = workersOf(root), snapshot = readBusySnapshot();
  if (!workers || !snapshot) return { rows, ...counts, skipped: workers ? "process list unavailable" : "workers.json unreadable" };
  const live = issue => Object.hasOwn(workers, issue), attempts = readAttempts(root), copies = new Map(), mains = new Map(), heads = new Map();

  for (const item of attempts) {
    if (item.mergedHead) heads.set(item.issue, (heads.get(item.issue) ?? new Set()).add(item.mergedHead));
    if (item.retired && typeof item.entry.tempDir === "string" && exists(item.entry.tempDir))
      await step(item.entry.tempDir, item, () => record(removeTempDir({ root, issue: item.issue, attempt: item.attempt, entry: item.entry, busy: dryRun ? snapshot : undefined, dryRun }), item));
    const { worktree, issue } = item, container = typeof worktree === "string" && path.isAbsolute(worktree) ? path.dirname(worktree) : "";
    if (path.basename(container) !== ".worktrees" || path.basename(worktree) !== issue) continue;
    const main = path.dirname(container);
    if (!exists(path.join(main, ".git"))) continue;
    mains.set(issue, main);
    const left = [worktree, `${worktree}.mono-trash.noindex`, `${worktree}.mono-trim.noindex`].find(exists);
    if (left && !live(issue)) copies.set(worktree, { issue, main, worktree, head: exists(path.join(left, ".git")) ? headOf(left) : null });
  }

  const qaCopies = namesOf(path.join(root, "qa")).filter(issue => KEY_RE.test(issue) && !live(issue))
    .map(issue => ({ issue, main: mains.get(issue) ?? [...mains.values()].at(-1), found: findQaCopies(path.join(root, "qa", issue)),
      heads: namesOf(path.join(root, "qa", issue)).filter(name => HEX40_RE.test(name)) }));
  const questions = new Map();
  const ask = (main, sha) => { if (main && sha) questions.set(main, (questions.get(main) ?? new Set()).add(sha)); };
  for (const copy of copies.values()) if (!heads.get(copy.issue)?.has(copy.head)) ask(copy.main, copy.head);
  for (const item of qaCopies) if (item.found.length && !heads.has(item.issue)) item.heads.forEach(sha => ask(item.main, sha));
  const merged = new Set([...questions].flatMap(([main, shas]) => [...askMerged(main, [...shas])]));

  for (const { issue, worktree, head } of copies.values()) {
    await step(worktree, { issue }, async () => {
      if (head && !heads.get(issue)?.has(head) && !merged.has(head)) record({ path: worktree, action: "keep", reason: "not merged" }, { issue });
      else record(await removeWorktree({ root, issue, worktree, mergedHead: head, snapshot, dryRun }), { issue });
    });
  }

  for (const { issue, main, found, heads: checked } of qaCopies) {
    const mergedHeads = [...heads.get(issue) ?? [], ...checked.filter(sha => merged.has(sha))], folder = path.join(root, "qa", issue);
    // Read again before every copy: a new pass can open while the sweep is running.
    const isOpen = () => namesOf(folder).filter(name => HEX40_RE.test(name)).some(head => SCOPES.some(scope => isPassOpen(path.join(folder, head), scope)));
    if (mergedHeads.length && main) for (const copy of found) await step(copy, { issue }, () => {
      if (!isOpen()) record(cleanQaCopy(copy, main, mergedHeads, { snapshot, dryRun }), { issue });
    });
    for (const head of checked) for (const scope of SCOPES) await step(null, { issue }, () => {
      const dir = path.join(root, "qa", issue, head), own = name => readPlainJson(path.join(dir, name)).data;
      const all = namesOf(dir).filter(name => WORKSPACE_FILE_RE.test(name) && own(name)?.scope === scope).map(name => WORKSPACE_FILE_RE.exec(name)[1]);
      for (const launchId of isPassOpen(dir, scope) ? finishedWorkspaceIds({ root, issue, head, scope }) : all) {
        const row = dryRun ? { path: own(`workspace-${launchId}.json`)?.path, action: "remove", reason: "qa workspace" } : cleanQaWorkspace({ root, issue, head, scope, launchId });
        if (row) record(row, { issue, logged: true });
      }
    });
  }

  for (const evidenceRoot of new Set(attempts.map(item => item.evidenceRoot).filter(dir => typeof dir === "string" && path.isAbsolute(dir)))) {
    const dir = reviewSessionsDirectory(evidenceRoot);
    for (const name of namesOf(dir)) await step(path.join(dir, name), {}, () => {
      const target = path.join(dir, name), saved = readPlainJson(path.join(target, "sessions.json")).data, pinsFile = saved?.pinsFile;
      const owner = attempts.find(item => pinsFile === path.join(root, "dispatch", item.name, "pins.json"));
      if (typeof pinsFile !== "string") counts.unownedReviews += 1;
      if (!owner?.retired || !isOwnedCanonicalDir(target)) return;
      const busy = checkBusy(target, dryRun ? snapshot : readBusySnapshot(), "review folder");
      if (!busy.ok) { record({ path: target, action: "keep", reason: busy.reason }, owner); return; }
      const stats = dryRun ? {} : measureTree(target);
      if (!dryRun) { dropCodexSessions(saved); fs.rmSync(target, { recursive: true, force: true }); }
      record({ path: target, action: "remove", reason: "review folder of a retired attempt", ...stats }, owner);
    });
  }

  await step(null, {}, () => sweepReleases(root, { snapshot, dryRun, record }));
  for (const main of new Set(mains.values())) counts.foreign += (listWorktrees(main) ?? []).slice(1)
    .filter(item => exists(item.path) && !(path.dirname(item.path) === path.join(main, ".worktrees") && mains.get(path.basename(item.path).split(".")[0]) === main)).length;
  if (!dryRun) atomicJson(path.join(root, "cleanup-sweep.json"), { at: new Date().toISOString(), kept: rows.filter(row => row.action === "keep" || (row.action === "trim" && exists(row.path))), ...counts });
  return { rows, ...counts };
}

export async function sweep(root, { dryRun = false, askMerged = askMergedHeads } = {}) {
  if (dryRun) return sweepLocked(root, { dryRun, askMerged });
  let started = false;
  try { return await withLock(path.join(root, "cleanup-sweep.lock"), () => { started = true; return sweepLocked(root, { dryRun, askMerged }); }, { reclaim: true }); }
  catch (error) { if (started) throw error; return { rows: [], skipped: "another sweep is running" }; }
}

const KEPT_WHY = [[/^not merged/u, "не влиты"], [/uncommitted/u, "есть несохранённые правки"], [/^unknown ignored/u, "есть незнакомые файлы"],
  [/process/u, "заняты"], [/product/u, "черновики приёмки"]];
// The one line for the project summary: what was removed since the given moment and what stayed after the last sweep.
export function summaryLine(root, since = null) {
  let files = 0, bytes = 0, text = "";
  try { text = fs.readFileSync(path.join(root, "cleanup.jsonl"), "utf8"); } catch {}
  for (const line of text.split("\n")) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.action === "keep" || (since && !(Date.parse(row.at) >= Date.parse(since)))) continue;
    files += row.files ?? 0; bytes += row.bytes ?? 0;
  }
  const last = readPlainJson(path.join(root, "cleanup-sweep.json")).data, why = new Map();
  for (const row of last?.kept ?? []) { const name = KEPT_WHY.find(([re]) => re.test(row.reason))?.[1] ?? "не прошли проверку"; why.set(name, (why.get(name) ?? 0) + 1); }
  const reasons = [...why].map(([name, count]) => `${name} ${count}`).join(", ");
  return `Уборка: убрано файлов ${files}, ${(bytes / 1e9).toFixed(1).replace(".", ",")} ГБ; оставлено копий ${last?.kept?.length ?? 0}${reasons ? ` (${reasons})` : ""}` +
    `; чужих копий ${last?.foreign ?? 0}${last?.unownedReviews ? `; папок ревью без хозяина ${last.unownedReviews}` : ""}.`;
}

if (isMain(import.meta.url)) {
  try {
    const args = {}, argv = process.argv.slice(2), switches = ["--dry-run", "--summary"], values = ["--root", "--issue", "--attempt", "--since"];
    for (let i = 0; i < argv.length; i += 1) {
      if (switches.includes(argv[i])) args[argv[i].slice(2)] = true;
      else if (values.includes(argv[i]) && argv[i + 1] !== undefined) { args[argv[i].slice(2)] = argv[i + 1]; i += 1; }
      else throw new Error("Usage: cleanup-sweep.mjs --root DIR [--issue KEY --attempt N] [--dry-run] | --root DIR --summary [--since ISO]");
    }
    if (!path.isAbsolute(args.root ?? "") || !exists(args.root)) throw new Error("absolute existing --root required");
    const root = fs.realpathSync(args.root), dryRun = Boolean(args["dry-run"]);
    if (args.summary) console.log(summaryLine(root, args.since));
    else {
      try { os.setPriority(0, 19); } catch {}
      if (args.issue) console.log(JSON.stringify(await cleanAttempt(root, args.issue, Number(args.attempt), { dryRun })));
      console.log(JSON.stringify(await sweep(root, { dryRun })));
    }
  } catch (error) { console.error(`cleanup-sweep: ${oneLine(error)}`); process.exitCode = 1; }
}
