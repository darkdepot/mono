import { configFile as repoConfig, configRepo, readBaseConfig, settingsFile } from '../settings.mjs';
import { greptileModeAtBase } from '../greptile-ship.mjs';
import fs from "node:fs";
import { normalizeShipBinding, shipBinding } from "../ship-certificate.mjs";
import { qaDeliveryState, requireQaPassed } from '../qa-gate.mjs';
import path from "node:path";
import { currentName, samePath, sameRecord } from "../mono-home.mjs";
import crypto from "node:crypto";
import { commentsPath, decisionScratch, protectedInput, workerGrants } from "../decision-storage.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { extractCommentsPayload } from "../linear-tools.mjs";
import { fileURLToPath } from "node:url";
import { atomicJson, canonical, digest, readJson, identity, IDENTITY_FIELDS, syncDir, withLock, withLockSync, shipBotChecks, baseModelConfig, processStart, workerDeathCause, MODEL_CAUSE, INFRA_CAUSES, resolvedLocation } from "../runtime.mjs";
import { visibleState, readLegacyWorkerDeaths, configParseDeath } from "../legacy-workers.mjs";
import { attemptReportFiles, findShipReportFile, readUniquePhaseReport, requirePredecessors } from "../delivery-state.mjs";
import { readLedger, inFlight, admissionFor, admitRound, requestDigest, validRoundRequest, collectionReceiptFiles, issueSpentRounds, TASK_CHANGES_LOCK, isValidPendingTaskChangeMeta, isConfirmedTaskChange, isPendingTaskChange, confirmedTaskChangeOf, pendingTaskChangeKey, taskChangeResolutionsFile, readTaskChangeResolutions } from "../review-rounds.mjs";
import { checkIdea, isDirectIdeaApproval, readSnapshotReferences, IDEA_GATE_DEFAULT_SINCE } from '../idea-gate.mjs';
import { readConfigFile, choicesBeside, withQaChoices, validateCiVerification } from '../settings.mjs';
import { roundLimit } from '../timing.mjs';

export function dispatchIdea(directory, config, issue, lane = null) {
  let project = null;
  const refuse = code => { throw new Error(`idea-gate: fail: ${code} project=${project?.id ?? null}`); };
  try {
    const since = config.ideaGate?.since ?? IDEA_GATE_DEFAULT_SINCE;
    if (lane) {
      const result = checkIdea({ mode: 'approved', since, issueOnlySeam: lane.seam });
      if (!result.ok) refuse(result.code);
      return result;
    }
    const required = ['idea/project.json', 'idea/idea-records.json', 'approval.json', 'approval.md', 'issue-context.json'];
    const absent = required.filter(rel => !fs.existsSync(path.join(directory, rel)));
    if (absent.length) throw new Error(`idea-gate: fail: read-failed project=null (missing: ${absent.join(', ')})`);
    project = readJson(path.join(directory, 'idea/project.json'));
    const records = readJson(path.join(directory, 'idea/idea-records.json'));
    const approval = { ...readJson(path.join(directory, 'approval.json')), body: fs.readFileSync(path.join(directory, 'approval.md'), 'utf8') };
    const issueContext = readJson(path.join(directory, 'issue-context.json'));
    if (typeof issueContext.issueId !== 'string' || !issueContext.issueId || issueContext.issueKey !== issue) refuse('read-failed');
    if (approval.bodySha256 !== sha256File(path.join(directory, 'approval.md'))) refuse('read-failed');
    const references = readSnapshotReferences(directory);
    const result = checkIdea({ mode: 'approved', project, records, approval, issueContext, since, headings: config.ideaGate?.headings, references });
    if (!result.ok) refuse(result.code);
    const isIdeaConsentApproval = result.code === 'pass' && isDirectIdeaApproval(approval.body) && result.recordId === approval.commentId;
    const statuses = [...approval.body.matchAll(/\bapproval_status\s*=\s*([\w-]+)/gu)].map(match => match[1]);
    if (!isIdeaConsentApproval && (statuses.length ? statuses.length !== 1 || statuses[0] !== 'approved' :
      !(Number.isFinite(Date.parse(approval.createdAt)) && Date.parse(approval.createdAt) < Date.parse(since)))) refuse('read-failed');
    if (!isIdeaConsentApproval && (!statuses.length || result.code === 'legacy-before-cutoff')) console.error(`idea-gate: pass: legacy-before-cutoff project=${project.id}`);
    return result;
  } catch (error) {
    if (error.message.startsWith('idea-gate: fail:')) throw error;
    refuse('read-failed');
  }
}

// MONO-548 (orchestrator addition): an issue-only start re-checks the owner's approval on a fresh read of the Issue's
// comments (RetrieveEntities: {comments:[...]} or the list), never on the saved snapshot. Only text outside code fences and
// quotes counts. A decision is the saved approval or any comment with an owner decision line («Решение владельца:»,
// MONO-567), the older owner words line («Владелец: ответил»), an `Owner principal:` line or a `Старт:` line (a stop or a deferral is one too); the marker is not. The saved approval must
// still be there; every decision must pass resolve-issue-context.mjs --verify-owner against the product config and name
// one owner (so the saved approval's owner); the latest decision must carry the snapshot's fingerprint and exactly one
// `Старт: сейчас`; the latest marker must approve that fingerprint. Otherwise the task does not start. Markers are read
// by the resolver itself (resolve-issue-context.mjs --marker-approval: both marker names, standalone, outside fences).
// MONO-567: an HTML comment block (a line starting `<!--`, outside fences and quotes) hides its lines only when it
// closes, so a fence opener inside it cannot hide the visible lines after it; text after its `-->` stays visible.
// Other lines are read as written: an inline comment never joins text into a decision or a start line. A closing fence
// carries no info string, as in CommonMark.
const plainLines = body => {
  const raw = body.split(/\r?\n/u), lines = []; let fence = null;
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (open) { fence = open[1]; continue; }
    if (/^ {0,3}>/u.test(line)) continue;
    if (/^ {0,3}<!--/u.test(line)) {
      const from = at => (at === index ? line.indexOf("<!--") + 4 : 0);
      const end = raw.findIndex((candidate, at) => at >= index && candidate.indexOf("-->", from(at)) >= 0);
      if (end >= 0) {
        // Everything after the first close is visible text, read as written.
        const after = raw[end].slice(raw[end].indexOf("-->", from(end)) + 3);
        if (after.trim()) lines.push(after.trimStart());
        index = end;
        continue;
      }
    }
    lines.push(line);
  }
  return lines;
};
const DECISION_LINE = /^ {0,3}(?:Решение (?:владельца|оркестратора):[ \t]*\S|Владелец: ответил «|Owner principal:|Старт:)/u;
const RESOLVER = () => fileURLToPath(new URL("../resolve-issue-context.mjs", import.meta.url));
// A broken marker block is a marker that approves nothing (fail closed).
function markerOf(body, directory) {
  const file = path.join(directory, `marker-${crypto.randomUUID()}.md`);
  fs.writeFileSync(file, body);
  try { return JSON.parse(execFileSync(process.execPath, [RESOLVER(), "--marker-approval", file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })); }
  catch { return { marker: true, approval: "" }; }
  finally { fs.rmSync(file, { force: true }); }
}
export function verifyIssueOnlyOwner(lane, commentsFile, configFile, { root, sourceComments, risk, release = false, repo, base, workerWritableRoots = [] } = {}) {
  if (!path.isAbsolute(commentsFile ?? "")) throw new Error("issue-only start requires --owner-comments: an absolute file with a fresh RetrieveEntities comments read of the Issue");
  workerWritableRoots = [...workerWritableRoots, ...workerGrants(root)];
  if (sourceComments !== undefined) commentsPath(sourceComments, "--source-comments", workerWritableRoots);
  const read = readJson(commentsPath(commentsFile, "--owner-comments", workerWritableRoots));
  const extracted = extractCommentsPayload(read);
  const comments = extracted?.complete ? extracted.comments : null;
  if (!Array.isArray(comments)) throw new Error("owner approval: --owner-comments must hold the Issue's comments");
  protectedInput(settingsFile(configFile), "--config", workerWritableRoots);
  const fingerprint = typeof lane?.fingerprint === "string" ? lane.fingerprint.trim() : "";
  const savedId = typeof lane?.ownerApproval?.id === "string" ? lane.ownerApproval.id : null;
  const deny = reason => new Error(`owner approval: ${reason}; the task does not start`);
  if (!savedId) throw deny("the snapshot's ownerApproval names no comment id");
  if (!comments.some(comment => comment?.id === savedId)) throw deny(`the saved approval ${savedId} is not in the fresh Issue comments`);
  const time = comment => { const value = Date.parse(comment.createdAt); return Number.isFinite(value) ? value : Infinity; };
  const texts = comments.filter(comment => typeof comment?.body === "string").sort((a, b) => time(a) - time(b));
  const directory = decisionScratch("mono-owner-", workerWritableRoots), file = path.join(directory, "approval-comment.json");
  try {
    const markers = new Map(texts.map(comment => [comment, markerOf(comment.body, directory)]));
    const decisions = texts.filter(comment => !markers.get(comment).marker &&
      (comment.id === savedId || plainLines(comment.body).some(line => DECISION_LINE.test(line))));
    if (!decisions.length) throw deny("no owner decision in the fresh Issue comments");
    // The latest decision is a start now of exactly this body; a later stop, deferral or another body refuses.
    const latest = decisions.at(-1), plain = plainLines(latest.body);
    const starts = plain.map(line => /^ {0,3}Старт:[ \t]*(.*)$/u.exec(line)?.[1]).filter(value => value !== undefined);
    if (!fingerprint || !plain.some(line => line.includes(fingerprint)) || starts.length !== 1 || !/^сейчас(?!\p{L})/u.test(starts[0].trim()))
      throw deny(`the latest decision (comment ${latest.id ?? "without id"}) is not one «Старт: сейчас» for fingerprint ${fingerprint}`);
    // A later marker that supersedes or revokes this body's approval (any name the resolver reads) cancels the start.
    const marker = texts.filter(comment => markers.get(comment).marker).at(-1);
    if (marker) {
      const approval = markers.get(marker).approval;
      if (approval !== fingerprint) throw deny(`the latest marker (comment ${marker.id ?? "without id"}) approves ${approval || "nothing"}, not ${fingerprint}`);
    }
    let owner = null;
    const laneRisk = lane?.seam?.risk_class;
    const approvalRisk = ["tiny", "standard"].includes(laneRisk) ? (risk ?? laneRisk) : laneRisk;
    const sourceArgs = [
      ...(approvalRisk ? ["--risk", approvalRisk] : []),
      ...(root ? ["--root", root] : []),
      ...(sourceComments ? ["--source-comments", sourceComments] : []),
      ...(release ? ["--release"] : []),
      ...(repo ? ["--repo", repo] : []),
      ...(base ? ["--base", base] : []),
    ];
    let standingRelease = null;
    for (const comment of decisions) {
      const refuse = reason => new Error(`owner approval not verified on the fresh read (comment ${comment.id ?? "without id"}): ${reason}; the task does not start`);
      fs.writeFileSync(file, JSON.stringify({ body: comment.body, author: { id: comment.author?.id ?? "" } }));
      let parsed;
      try {
        // Older decisions establish the principal. Only the active approval needs current delegation proof.
        const mode = comment === latest ? ["--verify-owner", file, ...sourceArgs] : ["--verify-owner-identity", file, ...(root ? ["--root", root] : [])];
        parsed = JSON.parse(execFileSync(process.execPath, [RESOLVER(), ...mode, "--config", configFile],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      } catch (error) { throw refuse(String(error.stderr || error.message).trim()); }
      const verified = parsed.owner;
      if (comment === latest && parsed.standingRelease) standingRelease = parsed.standingRelease;
      if (owner !== null && verified !== owner) throw refuse(`it names another owner ${verified} than the earlier decision's ${owner}`);
      owner = verified;
    }
    return { owner, approval: latest.id ?? null, ...(standingRelease ? { standingRelease } : {}) };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// Canonical contents, including all saved idea files, are distinct from the
// semantic checkIdea digest: approved intentionally tolerates later body edits.
export function ideaArtifactDigest(directory) {
  const files = {};
  const read = name => {
    const file = path.join(directory, name), stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('idea artifact must not contain symbolic links');
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) read(`${name}/${child}`);
    } else {
      if (!stat.isFile()) throw new Error('idea artifact must contain regular files');
      files[name] = name.endsWith('.json') ? readJson(file) : fs.readFileSync(file, 'utf8');
    }
  };
  for (const name of ['idea', 'approval.md', ...(fs.existsSync(path.join(directory, 'issue-only.json')) ?
    ['issue-only.json'] : ['approval.json', 'issue-context.json'])]) read(name);
  return digest(files);
}

export function ideaBinding(directory, result) {
  return { path: directory, projectId: result.projectId, recordId: result.recordId, fingerprint: result.fingerprint,
    digest: result.digest, artifactDigest: ideaArtifactDigest(directory), verdict: result.code };
}

export function verifyIdeaArtifact(idea, issue) {
  if (!path.isAbsolute(idea?.path ?? '')) throw new Error('absolute saved idea path required');
  const config = readJson(path.join(idea.path, 'idea/gate-config.json'));
  const lane = fs.existsSync(path.join(idea.path, 'issue-only.json')) ? readJson(path.join(idea.path, 'issue-only.json')) : null;
  const result = dispatchIdea(idea.path, config, issue, lane);
  const selected = result.recordId ? readJson(path.join(idea.path, 'idea/idea-records.json')).comments.find(comment => comment.id === result.recordId) : null;
  if (canonical(selected) !== canonical(readJson(path.join(idea.path, 'idea/selected-record.json')))) throw new Error('saved idea selected record differs');
  if (canonical(ideaBinding(idea.path, result)) !== canonical(idea)) throw new Error('saved idea artifact differs from pins');
  return idea;
}

export const sha256File = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
export function commandFlags(argv, booleans = [], repeat = []) {
  const args = {};
  for (let n = 0; n < argv.length; n++) {
    const token = argv[n];
    if (!token.startsWith("--")) throw new Error(`invalid argument ${token}`);
    const key = token.slice(2);
    if (Object.hasOwn(args, key) && !repeat.includes(key)) throw new Error(`duplicate argument ${token}`);
    const value = booleans.includes(key) || key === "help" ? true : argv[++n];
    if (value === undefined || (typeof value === "string" && value.startsWith("--"))) throw new Error(`missing value ${token}`);
    if (repeat.includes(key)) (args[key] ??= []).push(value); else args[key] = value;
  }
  return args;
}
export function allowedFlags(args, names) {
  for (const key of Object.keys(args)) if (![...names, "help"].includes(key)) throw new Error(`unknown argument --${key}`);
}
export function registryEntry(root, issue, attempt) {
  if (!path.isAbsolute(root ?? "") || !/^[A-Z][A-Z0-9]*-\d+$/.test(issue) || !Number.isInteger(attempt) || attempt < 1)
    throw new Error("absolute root, issue and positive attempt required");
  const entry = readJson(path.join(root, "workers.json"))[issue];
  if (!entry || entry.issue !== issue || entry.attempt !== attempt || entry.stage !== "mono-deliver" || !identity(entry))
    throw new Error("request not registry-correlated");
  return entry;
}
export function attemptDirectory(root, report) { return path.join(root, "consumed", `${report.issue}-a${report.attempt}`); }

// Launch pins are immutable: a task change is a Linear comment plus resume, a risk or grant change a new attempt.
export function effectivePins(entry) {
  if (!entry.pins || sha256File(entry.pins.file) !== entry.pins.digest) throw new Error("launch pins digest mismatch");
  if ((entry.pinsVersion ?? 0) !== 0) throw new Error("amended attempt from an older pack: pins versions no longer exist; start a new attempt on the same branch");
  const base = readJson(entry.pins.file);
  if (base.release !== undefined && typeof base.release !== "boolean") throw new Error("release pin must be boolean");
  if (base.ciVerification !== undefined) validateCiVerification(base.ciVerification);
  // The first release containing the machine idea gate is 0.32.0. Compare the
  // launch identity, never the current pack/config, to finish older attempts.
  const versionParts = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(base.packVersion ?? entry.packVersion ?? '');
  if (!base.idea && versionParts && (Number(versionParts[1]) > 0 || Number(versionParts[2]) >= 32)) throw new Error('idea pin required for this pack version');
  return base;
}

// Consumes sealed ship evidence, never the open-PR gate: that PR may be merged.
export function confirmedShip(root, entry) {
  const files = attemptReportFiles([path.join(root, "reports"), path.join(entry.worktree, ".orchestrator")], entry.issue, "ship", entry.attempt);
  const report = readUniquePhaseReport(files, "ship report");
  const registered = registryEntry(root, report.issue, report.attempt);
  if (IDENTITY_FIELDS.some(key => registered[key] !== report[key])) throw new Error("phase pack identity mismatch");
  const published = Date.parse(report.publishedAt);
  if (!Number.isFinite(published) || published > Date.now() || published < Date.parse(registered.spawned_at)) throw new Error("phase publication time invalid");
  if (report.issue !== entry.issue || report.attempt !== entry.attempt || report.phase !== "ship" || report.status !== "green")
    throw new Error("ship report is not green for this attempt");
  // The phase chain still holds: earlier reports of this attempt exist.
  requirePredecessors(report, root, path.dirname(files[0]), "landing");
  // Host-owned round ledger: every admitted review round has a terminal result (done, refused or failed).
  const open = inFlight(readLedger(root, entry.issue, entry.attempt));
  if (open.length) throw new Error(`review round ${open[0].admission.collectionId} has no result yet; landing waits for every admitted round`);
  shipBinding(report);
  return { report };
}

function qaConfig(root, entry, provided) {
  let file = entry.config;
  if (file === undefined && entry.pins) {
    const launchFile = path.join(path.dirname(entry.pins.file), 'spawn.json');
    if (fs.existsSync(launchFile)) {
      const launch = readJson(launchFile);
      if (currentName(launch.root) !== root || launch.issue !== entry.issue || launch.attempt !== entry.attempt ||
          launch.worktree !== entry.worktree || canonical(launch.pins) !== canonical(entry.pins))
        throw new Error('QA: host configuration launch identity mismatch');
      file = launch.config;
    }
  }
  if (file === undefined && provided !== undefined) return provided;
  if (!path.isAbsolute(file ?? '')) throw new Error('QA: trusted host configuration unavailable');
  // Raw against raw (MONO-545, U1): the settings reader's main file, no choices overlay or defaults.
  const current = readConfigFile(file), gate = withQaChoices(current, choicesBeside(file));
  // MONO-532 (U9): the gate then reads the tester switch and a pack-written recipe of the choices file too; a caller
  // that already laid them over (attemptState before landedShip) passes the same overlay.
  if (provided !== undefined && canonical(current) !== canonical(provided) && canonical(gate) !== canonical(provided))
    throw new Error('QA: host configuration mismatch');
  return gate;
}

export function attemptDeployContext(root, entry, report, overrides = {}) {
  const { config: overrideConfig, repo: overrideRepo } = overrides;
  const normalizedRoot = path.isAbsolute(root ?? "") ? path.resolve(root) : root;
  let trustedConfig = null;
  if (typeof entry?.config === "string" && path.isAbsolute(entry.config)) {
    trustedConfig = entry.config;
  } else if (entry?.pins && typeof entry.pins.file === "string" && path.isAbsolute(entry.pins.file)) {
    const launchFile = path.join(path.dirname(entry.pins.file), "spawn.json");
    if (fs.existsSync(launchFile)) {
      const launch = readJson(launchFile);
      const launchRoot = typeof launch.root === "string" && path.isAbsolute(launch.root) ? path.resolve(currentName(launch.root)) : launch.root;
      if (launchRoot !== normalizedRoot || launch.issue !== entry.issue || launch.attempt !== entry.attempt ||
          launch.worktree !== entry.worktree || canonical(launch.pins) !== canonical(entry.pins))
        throw new Error("deploy: host configuration launch identity mismatch");
      if (typeof launch.config === "string" && path.isAbsolute(launch.config)) trustedConfig = launch.config;
    }
  }
  let discoveredConfig = null;
  if (!trustedConfig && typeof entry?.worktree === "string" && path.isAbsolute(entry.worktree)) {
    const wt = path.resolve(entry.worktree);
    if (path.basename(path.dirname(wt)) === ".worktrees") {
      const candidate = repoConfig(path.dirname(path.dirname(wt)));
      if (fs.existsSync(candidate)) discoveredConfig = candidate;
    }
  }
  let config = trustedConfig ?? discoveredConfig;
  if (overrideConfig !== undefined) {
    if (!path.isAbsolute(overrideConfig)) throw new Error("deploy: absolute --config path required");
    if (config && resolvedLocation(settingsFile(overrideConfig)) !== resolvedLocation(settingsFile(config)))
      throw new Error(`deploy: --config (${overrideConfig}) differs from recorded attempt config (${config})`);
    config ??= overrideConfig;
  }
  let pins = null;
  if (entry?.pins) pins = effectivePins(entry);
  let pinsRepo = null;
  if (pins?.shipRepo !== undefined) {
    if (typeof pins.shipRepo !== "string" || !/^[\w.-]+\/[\w.-]+$/u.test(pins.shipRepo))
      throw new Error("deploy: invalid shipRepo in launch pins");
    pinsRepo = pins.shipRepo;
  }
  const binding = pinsRepo ? shipBinding(report, pinsRepo) : shipBinding(report);
  let repo = pinsRepo ?? binding.repo ?? null;
  if (overrideRepo !== undefined) {
    if (!/^[\w.-]+\/[\w.-]+$/u.test(overrideRepo)) throw new Error("deploy: --repo must be OWNER/REPO");
    if (repo && overrideRepo !== repo) throw new Error(`deploy: --repo (${overrideRepo}) differs from recorded attempt repo (${repo})`);
    repo ??= overrideRepo;
  }
  return { config, repo, pr: binding.pr, release: pins?.release === true };
}

export function landedShip(root, entry, repo, config) {
  const { report } = confirmedShip(root, entry);
  const ship = normalizeShipBinding(report, { issue: entry.issue, head: report.head, ...(repo !== undefined ? { repo } : {}) });
  if (!ship.repo) throw new Error("numeric ship certificate requires the record repository");
  const pins = effectivePins(entry);
  const branch = pins.baseRef?.replace(/^refs\/remotes\//, "").replace(/^origin\//, "").replace(/^refs\/heads\//, "");
  if (!branch || branch.startsWith("-") || /[\s~^:?*\[\\]/.test(branch)) throw new Error("landing branch unavailable in pins");
  requireQaPassed({ root, config: qaConfig(root, entry, config), issue: entry.issue, head: report.head, ship });
  return { repo: ship.repo, pr: ship.pr, head: ship.head, branch };
}

export function landingRecords(root) {
  const pending = path.join(root, "landing/pending-install.json"), installed = path.join(root, "landing/installed");
  const records = fs.existsSync(pending) ? readJson(pending) : [];
  if (!Array.isArray(records)) throw new Error("invalid pending installation records");
  for (const file of fs.existsSync(installed) ? fs.readdirSync(installed).filter(name => name.endsWith(".json")) : []) {
    const batch = readJson(path.join(installed, file));
    if (!Array.isArray(batch.records)) throw new Error("invalid installed batch records");
    records.push(...batch.records);
  }
  return records;
}

export function attemptState(root, entry, config) {
  let qa;
  const active = reason => ({ issue: entry?.issue, attempt: entry?.attempt, state: "active", reason, ...(qa ? { qa } : {}) });
  try {
    if (!identity(entry) || entry.stage !== "mono-deliver") return active("attempt identity unavailable");
    effectivePins(entry);
    config = qaConfig(root, entry, config);
    if (findShipReportFile(root, entry)) {
      const { report } = confirmedShip(root, entry);
      const pinsRepo = effectivePins(entry)?.shipRepo;
      const ship = normalizeShipBinding(report, { issue: entry.issue, head: report.head, ...(pinsRepo ? { repo: pinsRepo } : {}) });
      qa = qaDeliveryState({ root, config, issue: entry.issue, head: report.head, ship });
      if (!['passed', 'not-connected'].includes(qa.state)) return active(qa.reason);
    }
    const visible = visibleState(entry);
    if (visible === "live") return active("visible session is live");
    if (!visible && (!Number.isInteger(entry.pid) || entry.pid <= 0 || !entry.thread_id)) return active("unfinished start or suspended attempt");
    let stopped = visible === "stopped";
    if (!stopped) try { process.kill(entry.pid, 0); }
    catch (error) { if (error.code === "ESRCH") stopped = true; else return active("process state unreadable"); }
    if (!stopped) {
      const start = processStart(entry.pid);
      if (!start || !entry.procStart) return active("process start unavailable");
      if (start === entry.procStart) return active("worker process is live");
    }
    const landed = landingRecords(root).filter(record => record.issue === entry.issue && record.attempt === entry.attempt);
    if (landed.length !== 1) return active("matching landing record absent, malformed or ambiguous");
    const ship = landedShip(root, entry, landed[0].repo, config);
    if (["repo", "pr", "head"].some(key => landed[0][key] !== ship[key]) ||
        !/^[a-f0-9]{40}$/.test(landed[0].mergeSha ?? "") || !Number.isFinite(Date.parse(landed[0].mergedAt)))
      return active("matching landing record absent, malformed or ambiguous");
    return { issue: entry.issue, attempt: entry.attempt, state: "landed", reason: "matching landing recorded and worker stopped", ...(qa ? { qa } : {}) };
  } catch (error) { return active(error.message); }
}

// MONO-883 (U6, U15): unfinished attempts in workers.json whose immutable launch pins carry ciVerification.
// Fails closed if workers.json is malformed or an unfinished attempt's pins cannot be verified.
export function unfinishedCiPinnedAttempts(root, { attemptState: checkAttemptState = attemptState } = {}) {
  if (!root) return [];
  if (!path.isAbsolute(root)) throw new Error("absolute --root required");
  const file = path.join(root, "workers.json");
  if (!fs.existsSync(file)) return [];
  let workers;
  try { workers = readJson(file); }
  catch (error) { throw new Error(`реестр попыток ${file} не прочитан: ${error.message}`); }
  if (!workers || typeof workers !== "object" || Array.isArray(workers)) {
    throw new Error(`реестр попыток ${file} повреждён`);
  }
  const active = [];
  for (const [key, entry] of Object.entries(workers)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`реестр попыток ${file} содержит неверную запись ${key}`);
    }
    if (entry.issue && Number.isInteger(entry.attempt) && retireState(root, entry.issue, entry.attempt).retired) continue;
    const status = checkAttemptState(root, entry);
    if (status?.state === "landed") continue;
    if (!entry.pins) continue;
    let pins;
    try { pins = effectivePins(entry); }
    catch (error) {
      throw new Error(`пины незавершённой попытки ${entry.issue ?? key} a${entry.attempt ?? "?"} не прочитаны: ${error.message}`);
    }
    if (pins.ciVerification) {
      active.push({ issue: entry.issue ?? key, attempt: entry.attempt ?? null, check: pins.ciVerification.check });
    }
  }
  return active;
}

export function collectionPinsBinding(entry) {
  return { file: entry.pins.file, digest: sha256File(entry.pins.file) };
}
export function collectionPinMismatch(request, pins) {
  if (Object.hasOwn(request, 'greptileDecision')) return { field: 'greptileDecision', expected: 'collector decide' };
  for (const key of ["product", "root", "worktree", "packRoot", "skillsRoot", "baseRef", "evidenceRoot", "modelRoutes", "verification", "risk", "critical", "workerWritableRoots", "idea"]) {
    if (!sameRecord(request[key], pins[key])) return { field: key, expected: pins[key] ?? null };
  }
  return null;
}
const requestMismatch = (field, expected) => { throw new Error(`collection request mismatch: ${field}; expected ${canonical(expected)}`); };

// Gate-side admission comparison: reads registry/dispatch/admission/history.
// No launch lock, admission record or worker phase is created here.
export function checkCollectionRequest(request, { checkHistory = true } = {}) {
  const root = currentName(request.pins?.file ? path.dirname(path.dirname(path.dirname(request.pins.file))) : request.root);
  const registryFile = path.join(root, "workers.json");
  if (!fs.existsSync(registryFile) && !request.pins) {
    if(request.collect===true)requestMismatch('admission','registered orchestrator admission before collection');
    return null;
  }
  const registered = readJson(registryFile);
  const named = request.pins?.file && /^([A-Z][A-Z0-9]*-\d+)-a([1-9][0-9]*)$/u.exec(path.basename(path.dirname(request.pins.file)));
  const entries = named ? [registered[named[1]]].filter(entry => entry?.attempt === Number(named[2])) :
    Object.values(registered).filter(entry => entry.worktree === request.worktree && entry.stage === "mono-deliver");
  if (entries.length !== 1) {
    requestMismatch("registry", "one registered attempt for worktree");
  }
  const entry = registryEntry(root, entries[0].issue, entries[0].attempt);
  if (!entry.pins && !request.pins) {
    if(request.collect===true)requestMismatch('admission','registered pins and orchestrator admission before collection');
    return null;
  }
  if (!/^[a-f0-9]{40}$/.test(request.head??'') || !new RegExp(`^preflight-collect:${request.head}:[1-9][0-9]*$`,'u').test(request.collectionId ?? "")) requestMismatch("collectionId", "preflight-collect:<head>:<n>");
  const admission = admissionFor(readLedger(root, entry.issue, entry.attempt), request.collectionId)?.admission ?? null;
  const pins = effectivePins(entry);
  if (admission && admission.requestDigest !== requestDigest(request)) requestMismatch("admission", "the admitted round request for collectionId");
  const expected = collectionPinsBinding(entry);
  if (currentName(expected.file) !== path.join(root, "dispatch", `${entry.issue}-a${entry.attempt}`, "pins.json")) requestMismatch("pins.file", "registered dispatch pins file");
  if (!request.pins) requestMismatch("pins", expected);
  if (!samePath(request.pins.file, expected.file)) requestMismatch("pins.file", expected.file);
  if (!sameRecord(request.pins, expected)) requestMismatch("pins.digest", expected.digest);
  const mismatch = collectionPinMismatch(request, pins);
  if (mismatch) requestMismatch(mismatch.field, mismatch.expected);
  if (request.collect !== false && request.collect !== true) requestMismatch("collect", false);
  if(request.collect===true) {
    if(!admission)requestMismatch('admission','collector admission of the round request before collection');
    if (checkHistory) assertCollectionNotExecuted(request);
  }
  return pins;
}
// Read current attempt decisions even when preflight recovers an older admission.
export function pinnedShipPolicy(request) {
  if (!checkCollectionRequest(request)) return null;
  const root = request.pins?.file ? path.dirname(path.dirname(path.dirname(request.pins.file))) : request.root;
  const entries = Object.values(readJson(path.join(root, "workers.json"))).filter(entry => entry.worktree === request.worktree && entry.stage === "mono-deliver");
  if (entries.length !== 1) throw new Error("ship policy requires one registered attempt");
  const entry = registryEntry(root, entries[0].issue, entries[0].attempt), pins = effectivePins(entry);
  const config = pins.shipBotChecks === undefined ? (pins.base ? baseModelConfig(request.worktree, pins.base) : {}) :
    { orchestration: { ship: { botChecks: pins.shipBotChecks } } };
  return { botChecks: shipBotChecks(config), botUnavailable: null,
    ...(pins.liveRun === true ? { liveRun: true } : {}),
    ...(pins.shipBotMode === undefined ? {} : { shipBotMode: pins.shipBotMode }),
    ...(pins.shipBotMode === 'own' ? { effectiveGreptileMode: greptileModeAtBase('own',
      () => readBaseConfig(request.worktree, pins.base, '.greptile/config.json')) } : {}) };
}
export function assertCollectionNotExecuted(request) {
  if (collectionReceiptFiles(request.evidenceRoot, request.collectionId, request.pins).length)
    throw new Error('collection already executed; reconcile the same request with collect:false');
}

// The collector's admission transaction, serialized on launch.lock. A round request is
// admitted into the host-owned ledger only when it matches the launch pins and every
// earlier round has a terminal result; a refused request still gets its terminal result.
export class CollectionAdmissionRefusal extends Error {}
export async function admitCollection(root, round, reportsDir = path.join(root, "reports")) {
  return withLock(path.join(root, "launch.lock"), () => admitUnderLock(root, round, reportsDir));
}
export function admitUnderLock(root, round, reportsDir = path.join(root, "reports")) {
  validRoundRequest(round);
  const entry = registryEntry(root, round.issue, round.attempt), request = round.request;
  if (fs.realpathSync(request.root) !== fs.realpathSync(root)) throw new CollectionAdmissionRefusal("round request root differs from the orchestrator root");
  const ledger = readLedger(root, entry.issue, entry.attempt), prior = admissionFor(ledger, request.collectionId);
  if (prior) {
    if (prior.admission.requestDigest !== requestDigest(request)) throw new CollectionAdmissionRefusal(`collectionId ${request.collectionId} already admitted for another request`);
    return { admission: prior.admission, refusal: null };
  }
  if (inFlight(ledger).length) throw new CollectionAdmissionRefusal(`round ${inFlight(ledger)[0].admission.collectionId} has no result yet`);
  const pins = effectivePins(entry);
  let refusal = null;
  try {
    // The code report of this attempt precedes its review round.
    requirePredecessors({ ...Object.fromEntries(IDENTITY_FIELDS.map(key => [key, entry[key]])), issue: entry.issue, attempt: entry.attempt,
      phase: "preflight", capsule: { writable_roots: entry.workerWritableRoots } }, root, reportsDir, "requesting a review round for");
    if (!sameRecord(request.pins, collectionPinsBinding(entry))) throw new Error("collection pin mismatch: pins");
    const mismatch = collectionPinMismatch(request, pins);
    if (mismatch) throw new Error(`collection pin mismatch: ${mismatch.field}`);
  } catch (error) { refusal = error.message; }
  // The refusal is part of the admission: a collector restart records it, never runs the request.
  const admission = admitRound(root, entry.issue, entry.attempt, request, { manifestDigest: digest(pins), refusal });
  return { admission, refusal };
}

// A task change is an «Изменение задачи» comment on the Issue plus resume of the same session
// with its link. Resume records the delivered text append-only beside the launch pins, so the
// review round reads it with the Issue; pins, risk and grants never change within an attempt.
const taskChangesFile = pinsDirectory => path.join(pinsDirectory, "task-changes.json");
export const taskChangesLock = pinsDirectory => path.join(pinsDirectory, TASK_CHANGES_LOCK);
const LINEAR_URL = /^https:\/\/linear\.app\/\S+$/u;
export function requireControlDirectory(directory) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`invalid attempt directory: ${directory}`);
}
function readRawTaskChanges(pinsDirectory) {
  requireControlDirectory(pinsDirectory);
  const file = taskChangesFile(pinsDirectory);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [];
  const changes = readJson(file);
  if (!Array.isArray(changes) || changes.some((change, index) => {
    const number = index + 1;
    if (index === changes.length - 1 && (change?.status !== undefined || change?.pending !== undefined)) {
      return !isPendingTaskChange(change, number);
    }
    return !isConfirmedTaskChange(change, number);
  })) throw new Error("invalid task-changes.json");
  return changes;
}
export function taskChanges(pinsDirectory) {
  return readRawTaskChanges(pinsDirectory).filter(change => change.status !== "pending");
}
// A proven refused spawn delivered nothing: drop exactly the change it recorded.
export function dropTaskChange(pinsDirectory, change, options) {
  withLockSync(taskChangesLock(pinsDirectory), () => {
    const changes = readRawTaskChanges(pinsDirectory);
    if (canonical(changes.at(-1) ?? null) === canonical(change)) atomicJson(taskChangesFile(pinsDirectory), changes.slice(0, -1));
  }, options);
}
// MONO-483: a review retry is a resume with reviewRetry after the orchestrator restored the environment
// (a role timeout, a sleeping host, the network, a login). Resume records it append-only beside the launch pins,
// outside every worker grant like task-changes.json; the gate lets it cut a not-reviewed streak recorded before it (MONO-502: either cause).
// It never changes the contract, the round count or the acceptance of a head.
// A retry whose startup was refused stays in the file marked void (with the reason) and never counts.
const reviewRetriesFile = pinsDirectory => path.join(pinsDirectory, "review-retries.json");
const validRetry = (retry, index) => retry?.number === index + 1 && typeof retry.recordedAt === "string" &&
  !Number.isNaN(Date.parse(retry.recordedAt)) && new Date(retry.recordedAt).toISOString() === retry.recordedAt &&
  Object.keys(retry).every(key => ["number", "recordedAt", "void"].includes(key)) &&
  (retry.void === undefined || (typeof retry.void === "string" && retry.void.trim() !== ""));
export function reviewRetries(pinsDirectory) {
  requireControlDirectory(pinsDirectory);
  const file = reviewRetriesFile(pinsDirectory);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [];
  const retries = readJson(file);
  if (!Array.isArray(retries) || !retries.every(validRetry)) throw new Error("invalid review-retries.json");
  return retries;
}
// Every read-modify-write of review-retries.json (record, drop, void, and the evidence restore after a host run)
// holds the attempt's own review-retries.lock, retried with a bounded backoff; where launch.lock is held too it is
// always taken first. The void after a refused startup never depends on launch.lock, which another issue may hold.
export const reviewRetriesLock = pinsDirectory => path.join(pinsDirectory, "review-retries.lock");
export function recordReviewRetry(pinsDirectory, options) {
  return withLockSync(reviewRetriesLock(pinsDirectory), () => {
    const retries = reviewRetries(pinsDirectory);
    const retry = { number: retries.length + 1, recordedAt: new Date().toISOString() };
    atomicJson(reviewRetriesFile(pinsDirectory), [...retries, retry]);
    return retry;
  }, options);
}
// A proven refused spawn delivered nothing: drop exactly the retry it recorded.
export function dropReviewRetry(pinsDirectory, retry, options) {
  withLockSync(reviewRetriesLock(pinsDirectory), () => {
    const retries = reviewRetries(pinsDirectory);
    if (canonical(retries.at(-1) ?? null) === canonical(retry)) atomicJson(reviewRetriesFile(pinsDirectory), retries.slice(0, -1));
  }, options);
}
// A refused startup: the retry it recorded is marked void wherever it stands; returns whether it was found.
export function voidReviewRetry(pinsDirectory, retry, reason, options) {
  return withLockSync(reviewRetriesLock(pinsDirectory), () => {
    const retries = reviewRetries(pinsDirectory);
    const index = retries.findIndex(item => item.number === retry.number && item.recordedAt === retry.recordedAt);
    if (index < 0) return false;
    retries[index] = { ...retries[index], void: String(reason || "startup refused").replace(/\s+/g, " ").slice(0, 300) };
    atomicJson(reviewRetriesFile(pinsDirectory), retries);
    return true;
  }, options);
}
// Advisory threshold for counted attempts.
// An attempt-cap-raises.json left by an older pack and orchestration.delivery.attemptCap are ignored.
export const ATTEMPT_LIMIT = 3;
const REASON_LIMIT = 500;
const filledText = (value, limit) => typeof value === "string" && value.trim() !== "" && value.length <= limit;
// MONO-504: attempts that do not count toward the cap, beside attempts.json: {ISSUE: [{attempt, reason, recordedAt}]}.
// The launch still advances the attempt number and records why it did not count.
export const uncountedFile = root => path.join(root, "attempts-uncounted.json");
export function uncountedAttempts(root, issue) {
  const file = uncountedFile(root), all = fs.existsSync(file) ? readJson(file) : {};
  const list = all?.[issue] ?? [];
  if (!all || typeof all !== "object" || Array.isArray(all) || !Array.isArray(list) ||
      !list.every(item => Number.isSafeInteger(item?.attempt) && item.attempt > 0 && filledText(item.reason, REASON_LIMIT)))
    throw new Error("invalid attempts-uncounted.json");
  return { all, list };
}
// Only a stated change of approach counts.
export function uncountedReason(root, issue, used, approach) {
  if (approach?.changed === true) return null;
  const death = used > 0 ? readLegacyWorkerDeaths(root, issue, used).at(-1) : null;
  const { archive } = retireFiles(root, issue, used);
  const names = ["mono-deliver", "phase-ship", "phase-preflight", "phase-code"];
  const parked = [path.join(root, "reports"), path.join(archive, "reports"), path.join(archive, "fallback")]
    .flatMap(directory => names.map(name => path.join(directory, `${issue}-${name}.json`)))
    .filter(file => fs.existsSync(file)).map(readJson)
    .filter(report => report.issue === issue && report.attempt === used && report.status === "parked" && report.reason)
    .sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt))).at(-1);
  if (parked && (!death || Date.parse(parked.publishedAt) > death.at)) return `attempt ${used}: ${parked.reason}`;
  if (death) return `attempt ${used}: cause=${death.cause}`;
  if (used > 0) {
    // A launch from a pack predating the journal can still name a known failure.
    const log = path.join(root, "logs", `${issue}-mono-deliver-a${used}.jsonl`);
    const cause = workerDeathCause(log);
    if (INFRA_CAUSES.includes(cause) || cause === MODEL_CAUSE) return `attempt ${used}: cause=${cause}`;
    if (configParseDeath(log)) return `attempt ${used}: failed loading Codex config.toml before thread.started`;
  }
  return "без смены подхода";
}
export const attemptLimitWarning = ({ counted, exhausted }) => exhausted
  ? `warning: ATTEMPT_LIMIT (${counted} counted attempts, advisory threshold ${ATTEMPT_LIMIT})` : null;
// The issue's attempt state: used attempts, those that count and the fixed limit.
export function attemptCapState(root, issue) {
  const attemptsFile = path.join(root, "attempts.json");
  const used = (fs.existsSync(attemptsFile) ? readJson(attemptsFile) : {})[issue] ?? 0;
  if (!Number.isInteger(used) || used < 0) throw new Error("invalid attempt registry");
  const uncounted = uncountedAttempts(root, issue).list.filter(item => item.attempt <= used).length, counted = used - uncounted;
  return { issue, used, counted, uncounted, limit: ATTEMPT_LIMIT, exhausted: counted >= ATTEMPT_LIMIT };
}

// Read-only timing for an existing attempt. Older or unavailable telemetry is advisory.
export function deliveryTiming(root, issue, { entry, round, next = false } = {}) {
  try {
    entry ??= readJson(path.join(root, 'workers.json'))[issue];
    if (entry?.stage !== 'mono-deliver') return;
    const pins = entry.pins && effectivePins(entry);
    const { counted, limit: cap } = attemptCapState(root, issue);
    const evidenceRoot = pins?.evidenceRoot ?? entry.evidenceRoot;
    const spent = entry.pins && evidenceRoot && round === undefined
      ? issueSpentRounds({
          evidenceRoot,
          pinsFile: entry.pins.file,
          worktree: pins?.worktree ?? entry.worktree,
          branch: pins?.branch ?? entry.branch,
          base: pins?.base ?? entry.base,
          head: null,
          risk: pins?.risk ?? entry.risk,
          critical: pins?.critical ?? null,
        })
      : undefined;
    return { start: entry.spawned_at, counted, cap, round: round ?? Math.max(1, (spent ?? 0) + Number(next)),
      ...(spent !== undefined ? { spent } : {}),
      limit: roundLimit(pins?.risk ?? entry.risk) };
  } catch { return undefined; }
}
// MONO-542: the retire files of an attempt, outside every worker grant. The plan is written before the first move;
// until it has completedAt, resume and deploy of that attempt refuse. The receipt marks a retired attempt.
export function retireFiles(root, issue, attempt) {
  const directory = path.join(root, "consumed", `${issue}-a${attempt}`);
  return { directory, plan: path.join(directory, "retire-plan.json"), archive: path.join(directory, "retired"), receipt: path.join(directory, "retired.json") };
}
export function retireState(root, issue, attempt) {
  const files = retireFiles(root, issue, attempt);
  const plan = fs.existsSync(files.plan) ? readJson(files.plan) : null;
  return { unfinished: Boolean(plan && !plan.completedAt), retired: fs.existsSync(files.receipt) };
}
// MONO-542: the confirmed Ship of a retired attempt, from its retire receipt and archive (a pending installation
// record may outlive the registry entry). Issue, attempt and head must agree across receipt, entry and Ship report.
export function retiredShip(root, issue, attempt, repo) {
  const files = retireFiles(root, issue, attempt);
  if (!fs.existsSync(files.receipt)) throw new Error(`${issue} a${attempt} is neither registered nor retired`);
  const receipt = readJson(files.receipt), entry = readJson(path.join(files.archive, "entry.json"));
  if (receipt.issue !== issue || receipt.attempt !== attempt || entry.issue !== issue || entry.attempt !== attempt)
    throw new Error(`retire receipt or archived entry of ${issue} a${attempt} names another attempt`);
  const reports = attemptReportFiles(["reports", "fallback"].map(place => path.join(files.archive, place)), issue, "ship", attempt);
  const report = readUniquePhaseReport(reports, `archived ship report of ${issue} a${attempt}`);
  if (report.issue !== issue || report.attempt !== attempt || report.phase !== "ship" || report.status !== "green")
    throw new Error(`archived ship report of ${issue} a${attempt} is not green for this attempt`);
  const receiptShipHead = receipt.deployRun?.shipHead ?? receipt.deployHead;
  if (receiptShipHead && receiptShipHead !== report.head) throw new Error(`retire receipt head differs from the archived Ship of ${issue} a${attempt}`);
  const { repo: certificateRepo, pr } = shipBinding(report, repo);
  if (!certificateRepo) throw new Error("numeric ship certificate requires the record repository");
  const branch = effectivePins(entry).baseRef?.replace(/^refs\/remotes\//, "").replace(/^origin\//, "").replace(/^refs\/heads\//, "");
  if (!branch || branch.startsWith("-") || /[\s~^:?*\[\\]/.test(branch)) throw new Error("landing branch unavailable in pins");
  return { repo: certificateRepo, pr, head: report.head, branch };
}
export function validateTaskChange(pinsDirectory, url, text) {
  if (!LINEAR_URL.test(url ?? "") || !text.includes(url))
    throw new Error("taskChange must be the Linear URL of the «Изменение задачи» comment, quoted in the resume file");
  return taskChanges(pinsDirectory);
}
export function recordTaskChange(pinsDirectory, url, text, options) {
  return withLockSync(taskChangesLock(pinsDirectory), () => {
    const changes = validateTaskChange(pinsDirectory, url, text);
    const change = { number: changes.length + 1, url, text, recordedAt: new Date().toISOString() };
    atomicJson(taskChangesFile(pinsDirectory), [...changes, change]);
    return change;
  }, options);
}
// For transports that verify startup identity after releasing launch.lock (agy-cli), record a pending entry
// while still inside launch.lock so concurrent host checks snapshot it; confirmStartup then flips it to
// confirmed or removes it on refusal.
export function recordPendingTaskChange(pinsDirectory, url, text, pending, options) {
  if (!isValidPendingTaskChangeMeta(pending)) throw new Error("invalid pending task change identity");
  return withLockSync(taskChangesLock(pinsDirectory), () => {
    const confirmed = validateTaskChange(pinsDirectory, url, text);
    const change = {
      number: confirmed.length + 1,
      url,
      text,
      recordedAt: new Date().toISOString(),
      status: "pending",
      pending: {
        attempt: pending.attempt,
        thread_id: pending.thread_id,
        pid: pending.pid,
        procStart: pending.procStart,
        logOffset: pending.logOffset,
      },
    };
    atomicJson(taskChangesFile(pinsDirectory), [...confirmed, change]);
    return change;
  }, options);
}
function writeTaskChangeResolution(pinsDirectory, pendingChange, outcome) {
  const resolutionsFile = taskChangeResolutionsFile(pinsDirectory);
  if (!resolutionsFile) return;
  const resolutions = readTaskChangeResolutions(resolutionsFile);
  const key = pendingTaskChangeKey(pendingChange);
  if (resolutions[key] === outcome) return;
  if (resolutions[key] !== undefined) throw new Error(`pending task change already resolved as ${resolutions[key]}`);
  atomicJson(resolutionsFile, { ...resolutions, [key]: outcome });
}
export function confirmPendingTaskChange(pinsDirectory, pendingChange, options) {
  return withLockSync(taskChangesLock(pinsDirectory), () => {
    const raw = readRawTaskChanges(pinsDirectory);
    const tail = raw.at(-1) ?? null;
    if (canonical(tail) !== canonical(pendingChange)) {
      throw new Error("pending task change missing or changed before startup confirmation");
    }
    const resolutionsFile = taskChangeResolutionsFile(pinsDirectory);
    if (resolutionsFile && readTaskChangeResolutions(resolutionsFile)[pendingTaskChangeKey(tail)] === "refused") {
      throw new Error("pending task change was already refused");
    }
    const confirmed = confirmedTaskChangeOf(tail);
    atomicJson(taskChangesFile(pinsDirectory), [...raw.slice(0, -1), confirmed]);
    writeTaskChangeResolution(pinsDirectory, tail, "confirmed");
    return confirmed;
  }, options);
}
export function dropPendingTaskChange(pinsDirectory, pendingChange, options) {
  return withLockSync(taskChangesLock(pinsDirectory), () => {
    const resolutionsFile = taskChangeResolutionsFile(pinsDirectory);
    if (resolutionsFile && readTaskChangeResolutions(resolutionsFile)[pendingTaskChangeKey(pendingChange)] === "confirmed") {
      return false;
    }
    if (options?.recordRefusal) {
      writeTaskChangeResolution(pinsDirectory, pendingChange, "refused");
    }
    const raw = readRawTaskChanges(pinsDirectory);
    const tail = raw.at(-1) ?? null;
    const matched = canonical(tail) === canonical(pendingChange);
    if (!matched) return false;
    if (!options?.recordRefusal) {
      writeTaskChangeResolution(pinsDirectory, pendingChange, "refused");
    }
    const remaining = raw.slice(0, -1);
    const file = taskChangesFile(pinsDirectory);
    if (remaining.length === 0) {
      fs.rmSync(file, { force: true });
      syncDir(pinsDirectory);
    } else {
      atomicJson(file, remaining);
    }
    return true;
  }, options);
}

export const attemptLockFile = (root, issue) => path.join(root, "locks", `${issue}.lock`);

const GIT_SAFE = ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const gitEnv = () => ({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" });
function gitRevParse(cwd, ...args) {
  const result = spawnSync("git", [...GIT_SAFE, "-C", cwd, "rev-parse", "--path-format=absolute", ...args], {
    encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  });
  return result.status === 0 ? result.stdout.trimEnd().split("\n") : null;
}
function readGitFileLine(file) {
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1) return null;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size <= 0 || stat.size > 65536) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes) !== stat.size) return null;
    const value = bytes.subarray(0, stat.size).toString("utf8").replace(/\r?\n$/u, "");
    return value && !/[\0\r\n]/u.test(value) ? value : null;
  } finally { fs.closeSync(fd); }
}
const pathPresent = file => { try { fs.lstatSync(file); return true; } catch { return false; } };
export function isRepoWorktree(repo, worktree) {
  try {
    repo = path.resolve(repo);
    worktree = path.resolve(worktree);
    if (!fs.statSync(repo).isDirectory() || !fs.lstatSync(worktree).isDirectory()) return false;
    const realRepo = fs.realpathSync(repo), realWorktree = fs.realpathSync(worktree);
    const repoInfo = gitRevParse(realRepo, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    const wtInfo = gitRevParse(realWorktree, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    if (!repoInfo || repoInfo.length !== 3 || !wtInfo || wtInfo.length !== 3) return false;
    const [repoTop, repoGitDir, repoCommon] = repoInfo.map(p => fs.realpathSync(p));
    const [wtTop, wtGitDir, wtCommon] = wtInfo.map(p => fs.realpathSync(p));
    if (repoTop !== realRepo || wtTop !== realWorktree || wtCommon !== repoCommon) return false;
    if (realWorktree === realRepo) return wtGitDir === repoGitDir;
    const dotGit = path.join(realWorktree, ".git");
    const link = readGitFileLine(dotGit);
    if (!link?.startsWith("gitdir: ") || link.length <= 8) return false;
    const adminDir = path.resolve(realWorktree, link.slice(8));
    if (!fs.lstatSync(adminDir).isDirectory()) return false;
    const realAdmin = fs.realpathSync(adminDir);
    const worktreesDir = path.join(repoCommon, "worktrees");
    if (realAdmin !== wtGitDir || !fs.lstatSync(worktreesDir).isDirectory() || path.dirname(realAdmin) !== worktreesDir) return false;
    const commonLine = readGitFileLine(path.join(realAdmin, "commondir"));
    const reverseLine = readGitFileLine(path.join(realAdmin, "gitdir"));
    if (!commonLine || !reverseLine) return false;
    const linkedCommon = fs.realpathSync(path.resolve(realAdmin, commonLine));
    const reverseTarget = path.resolve(realAdmin, reverseLine);
    return linkedCommon === repoCommon &&
      path.basename(reverseTarget) === ".git" &&
      fs.realpathSync(path.dirname(reverseTarget)) === realWorktree &&
      fs.realpathSync(reverseTarget) === dotGit;
  } catch { return false; }
}
function expectedRepo(entry) {
  if (typeof entry?.config === "string" && path.isAbsolute(entry.config)) {
    const repo = configRepo(path.resolve(entry.config));
    if (repo) return repo;
  }
  if (typeof entry?.worktree === "string" && path.isAbsolute(entry.worktree)) {
    const wt = path.resolve(entry.worktree);
    if (path.basename(path.dirname(wt)) === ".worktrees") return path.dirname(path.dirname(wt));
  }
  return null;
}
export function checkStandaloneWorktree(entry) {
  const repo = expectedRepo(entry);
  if (!repo || !path.isAbsolute(entry?.worktree ?? "")) return;
  const worktree = path.resolve(entry.worktree);
  if (!pathPresent(worktree)) return;
  if (!isRepoWorktree(repo, worktree)) throw new Error(`${worktree} exists but is not a worktree of ${repo}`);
  const fallback = path.join(worktree, ".orchestrator");
  if (pathPresent(fallback) && !fs.lstatSync(fallback).isDirectory()) throw new Error(`${fallback} is not a directory`);
}
