import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { atomicJson, canonical, isMain, readJson, reclaimLock, validateEvidenceGrants, withLock } from "../runtime.mjs";
import { extractCommentsPayload } from "../linear-tools.mjs";
import { evaluateProcessReturn } from "../workbench-operation.mjs";
import { foreignHeadSources, hostRunsInProgress, inFlight, readLedger } from "../review-rounds.mjs";
import { allowedFlags, commandFlags, effectivePins, registryEntry, requireControlDirectory } from "./command-state.mjs";

const sha256 = text => crypto.createHash("sha256").update(text).digest("hex");
const sha = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const same = (a, b) => canonical(a) === canonical(b);
const requireThat = (condition, reason) => { if (!condition) throw new Error(reason); };
const activeName = "task-changes.json";
const journalName = "task-changes-editorial.json";
const jsonBytes = value => JSON.stringify(value, null, 2) + "\n";

function bytes(file, optional = false, skipReadError) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (optional && error.code === "ENOENT") return null; throw error; }
  requireThat(stat.isFile(), `not a regular file: ${file}`);
  try { return fs.readFileSync(file, "utf8"); }
  catch (error) { if (skipReadError?.(error)) return null; throw error; }
}

function commentLink(url, issue) {
  const match = typeof url === "string" &&
    /^https:\/\/linear\.app\/([^/\s]+)\/issue\/([A-Z][A-Z0-9]*-[1-9][0-9]*)(?:\/[^/?#\s]+)?#comment-([a-f0-9-]+)$/u.exec(url);
  requireThat(match && match[2] === issue, `expected a Linear comment link for ${issue}`);
  return { workspace: match[1], id: match[3] };
}

function decision(request, change, snapshot) {
  const { issue, attempt, entry, entrySha256, decisionUrl, commentsFile } = request;
  const link = commentLink(decisionUrl, issue);
  requireThat(commentLink(change.url, issue).workspace === link.workspace && decisionUrl !== change.url,
    "decision must be a separate comment on the same Linear Issue");
  const read = JSON.parse(bytes(commentsFile));
  const extracted = extractCommentsPayload(read);
  const comments = extracted?.complete ? extracted.comments : null;
  requireThat(Array.isArray(comments), "commentsFile must hold a fresh RetrieveEntities comments read of the Issue");
  const readIssueId = read?.issueId ?? extracted?.entityId ?? null;
  const readIssueKey = read?.issueKey ?? extracted?.entityKey ?? null;
  const matches = comments.filter(comment => comment?.url === decisionUrl || comment?.id === link.id);
  const comment = matches[0];
  // Linear RetrieveEntities is scoped by issueId and may return an id without a URL.
  // The supplied decision URL locates the comment, but only the export can
  // establish that the comment was read from this Issue.
  requireThat(matches.length === 1 && comment.id === link.id && (comment.url == null || comment.url === decisionUrl) &&
    typeof comment.body === "string" && (comment.issueKey == null || comment.issueKey === issue) &&
    (readIssueKey == null || readIssueKey === issue), "decision comment missing or ambiguous in the fresh Issue comments");
  const issueIds = [readIssueId, comment.issueId].filter(value => value != null);
  const issueScope = readIssueKey === issue || comment.issueKey === issue || comment.url === decisionUrl;
  requireThat(issueScope || issueIds.length, "decision comment missing or ambiguous in the fresh Issue comments: Issue binding required");
  const mismatch = "decision comment missing or ambiguous in the fresh Issue comments: Issue ID differs";
  if (bytes(path.join(snapshot, "issue-only.json"), true) !== null) {
    // The issue-only snapshot has no Linear UUID. The scoped export must
    // supply it and tie it to the registered Issue key or decision link.
    const issueId = issueIds[0];
    requireThat(typeof issueId === "string" && issueId.trim() && issueIds.every(id => id === issueId), mismatch);
    requireThat(issueScope,
      "decision comment missing or ambiguous in the fresh Issue comments: Issue key or decision link required");
  } else {
    const context = JSON.parse(bytes(path.join(snapshot, "issue-context.json")));
    requireThat(context.issueKey === issue && typeof context.issueId === "string" && context.issueId &&
      issueIds.every(id => id === context.issueId), mismatch);
  }
  const lines = comment.body.split(/\r?\n/u).map(line => line.trim());
  const machine = `mono-task-change: editorial issue=${issue} attempt=${attempt} entry=${entry} url=${change.url} sha256=${entrySha256}`;
  requireThat(same(lines.filter(line => line.startsWith("mono-task-change:")), [machine]), "decision machine line does not match the task change");
  const reasons = lines.filter(line => line.startsWith("Без нового обязательства:"));
  const reason = reasons[0]?.slice("Без нового обязательства:".length).trim();
  requireThat(reasons.length === 1 && reason, "decision must give one «Без нового обязательства: <причина>» line");
  const heading = "Обязательства: до и после одинаковы";
  const comparisons = lines.filter(line => line.startsWith("Обязательства:"));
  const obligations = [];
  for (const line of lines.slice(lines.indexOf(heading) + 1)) {
    if (!line) continue;
    if (!/^(?:[-*+]|\d+\.)\s+\S/u.test(line)) break;
    obligations.push(line);
  }
  requireThat(same(comparisons, [heading]) && obligations.length, "decision must give «Обязательства: до и после одинаковы» followed by the list");
  return { url: decisionUrl, machine, reason, obligations };
}

// Each transfer appends a mark, then a completion or a void. The mark alone is a restart point.
function readJournal(file) {
  const raw = bytes(file, true), events = raw === null ? [] : JSON.parse(raw), marks = new Map();
  const invalid = () => new Error(`invalid ${journalName}`);
  if (!Array.isArray(events)) throw invalid();
  let pending = null;
  for (const event of events) {
    if (!event || !iso(event.at)) throw invalid();
    if (event.status === "mark") {
      const { change, decision, receipt, entrySha256, remainingSha256 } = event;
      if (pending || typeof decision?.url !== "string" || marks.has(decision.url) ||
        typeof decision.machine !== "string" || typeof decision.reason !== "string" || !decision.reason.trim() ||
        !Array.isArray(decision.obligations) || !decision.obligations.length ||
        !positive(change?.number) || typeof change.url !== "string" || typeof change.text !== "string" ||
        !iso(change.recordedAt) || entrySha256 !== sha256(change.text) || !sha(remainingSha256) || !sha(receipt?.contractDigest) ||
        !/^[a-f0-9]{40}$/u.test(receipt.head) || !/^[a-f0-9]{40}$/u.test(receipt.base) ||
        typeof receipt.collectionId !== "string" || typeof receipt.runId !== "string") throw invalid();
      pending = { mark: event, end: null };
      marks.set(decision.url, pending);
    } else {
      if (!pending || event.decisionUrl !== pending.mark.decision.url ||
        (event.status !== "complete" && (event.status !== "void" || typeof event.reason !== "string" || !event.reason.trim())))
        throw invalid();
      pending.end = event;
      pending = null;
    }
  }
  return { raw, events, marks, pending };
}

async function pinnedPack(pins) {
  requireThat(path.isAbsolute(pins.packRoot ?? ""), "absolute pinned packRoot required");
  const module = name => import(pathToFileURL(path.join(pins.packRoot, "scripts", name)).href);
  const [runtime, gate, state] = await Promise.all([module("runtime.mjs"), module("gate.mjs"), module("orchestrator/command-state.mjs")]);
  const identity = runtime.packLayout(pins.packRoot).identity();
  requireThat(identity.packVersion === pins.packVersion && identity.surfaceRevision === pins.surfaceRevision,
    "pinned pack identity mismatch");
  return { reviewContext: gate.reviewContext, requireCleanTree: gate.requireCleanTree, validatePreflight: gate.validatePreflight,
    judgeHeadVerification: gate.judgeHeadVerification,
    digest: runtime.digest, producer: runtime.REVIEW_PRODUCER, taskChanges: state.taskChanges, verifyIdeaArtifact: state.verifyIdeaArtifact };
}

function rollbackWithAppendedChanges(active, mark) {
  const index = mark.change.number - 1;
  const prefix = active.slice(0, index), added = active.slice(index);
  const first = added[0];
  // Resume may reuse the old comment link and slot. The saved text hash
  // identifies the original text; recordedAt distinguishes a later replay.
  const originalPresent = first?.number === mark.change.number &&
    sha256(first.text) === mark.entrySha256 && first.recordedAt === mark.change.recordedAt;
  if (!first || originalPresent || sha256(jsonBytes(prefix)) !== mark.remainingSha256 ||
    !added.every(change => iso(change.recordedAt) && change.recordedAt >= mark.at &&
      change.text.includes(change.url))) return null;
  // Resume uses the length of the active list for numbering, so the first
  // appended entry has occupied the unfinished mark's slot.
  return [...prefix, mark.change, ...added.map(change => ({ ...change, number: change.number + 1 }))];
}

function readReceipts(pins, binding, digests, entry, producer) {
  const receipts = new Map(), historyReceipts = [];
  const evidenceRoot = pins.evidenceRoot, history = path.join(evidenceRoot, "history");
  const isEvidenceDirectory = directory => {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    requireThat(!stat || stat.isDirectory(), `not a regular evidence directory: ${directory}`);
    return !!stat;
  };
  if (!isEvidenceDirectory(evidenceRoot)) return [];
  for (const directory of isEvidenceDirectory(history) ? [history, evidenceRoot] : [evidenceRoot]) {
    const inHistory = directory === history;
    for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".json"))) {
      const file = path.join(directory, name);
      const raw = bytes(file, false, inHistory ? undefined : error =>
        foreignHeadSources(file, error, binding.file, historyReceipts).length > 0);
      if (raw === null) continue;
      const { receipt } = JSON.parse(raw);
      if (inHistory) historyReceipts.push({ receipt });
      if (receipt?.pins?.file !== binding.file) continue;
      // History is authoritative. A mutable copy can corroborate a known collection.
      const previous = receipts.get(receipt.collectionId);
      if (!inHistory && !previous) continue;
      requireThat(same(receipt.pins, binding), `receipt pins digest mismatch: ${file}`);
      requireThat(receipt.producer === producer && typeof receipt.runId === "string" &&
        typeof receipt.collectionId === "string", `ambiguous attempt receipt: ${file}`);
      // The gate captures the reviewed contract before running review. Its
      // size advisory can count changes appended while review was in flight.
      const count = digests.indexOf(receipt.review?.contractDigest);
      requireThat(count >= 0, `cannot reconstruct the contract of receipt ${file}`);
      requireThat(count < entry, `task change ${entry} already entered receipt ${file}`);
      requireThat(!previous || same(previous, receipt), `conflicting receipts for ${receipt.collectionId}`);
      if (inHistory) receipts.set(receipt.collectionId, receipt);
    }
  }
  return [...receipts.values()];
}

export function acceptedReceipt(receipts, context, restoredDigest, pins, pack, previous, binding = null) {
  const { head, base } = context;
  const candidates = receipts.filter(receipt => receipt.head === head && receipt.base === base &&
    receipt.review.contractDigest === restoredDigest && receipt.risk === pins.risk &&
    (receipt.critical ?? null) === (pins.critical ?? null) && receipt.packRoot === pins.packRoot &&
    same(receipt.idea ?? null, pins.idea ?? null) &&
    ["clean", "clean-with-successors"].includes(receipt.review.outcome))
    .sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)) || a.collectionId.localeCompare(b.collectionId));
  for (const receipt of candidates) {
    const result = { head, base, contractDigest: restoredDigest, collectionId: receipt.collectionId, runId: receipt.runId };
    if (previous && !same(previous, result)) continue;
    if (typeof pack.judgeHeadVerification === "function") {
      pack.validatePreflight(receipt, head, base, { pins, binding: binding ?? receipt.pins ?? null });
    } else {
      requireThat(!pins.hostVerification || receipt.verification?.host === true, "receipt is missing pinned host verification");
      pack.validatePreflight(receipt, head, base);
    }
    return result;
  }
  throw new Error("no clean receipt on the current head and pinned base for the restored contract");
}

export async function markTaskChange(request) {
  const { root, issue, attempt, entry, entrySha256, decisionUrl, commentsFile } = request;
  requireThat(typeof root === "string" && path.isAbsolute(root) && fs.statSync(root).isDirectory() &&
    typeof commentsFile === "string" && path.isAbsolute(commentsFile) && positive(attempt) && positive(entry) && sha(entrySha256),
  "mark requires {root, issue, attempt, entry, entrySha256, decisionUrl, commentsFile} with absolute paths");
  commentLink(decisionUrl, issue);
  const lock = path.join(root, "launch.lock");
  // A killed mark (or dead installer operation under «Возврат процесса» item 4) can leave
  // launch.lock. Reclaim only with runtime proof that the holder and its process group are gone.
  if (fs.existsSync(lock)) {
    let reclaimOpts = {};
    try {
      const held = readJson(lock);
      if (held?.operationId) {
        const monoRoot = request.monoRoot ?? path.join(path.dirname(root), "mono-agent-workflow");
        const pr = evaluateProcessReturn(monoRoot, { expectedOperationId: held.operationId });
        if (pr.applies && pr.dead && !pr.hasReadyAt && pr.allowLockReclaim) {
          reclaimOpts = { allowDeadOperationReclaim: true, operation: pr.operation };
        }
      }
    } catch { /* fall through to strict reclaimLock */ }
    try { reclaimLock(lock, reclaimOpts); }
    catch (error) { throw new Error(`operation locked: ${lock}; ${error.message}`); }
  }
  return withLock(lock, async () => {
    const worker = registryEntry(root, issue, attempt);
    const directory = path.join(root, "dispatch", `${issue}-a${attempt}`);
    requireControlDirectory(directory);
    const pinsFile = path.join(directory, "pins.json");
    requireThat(worker.pins?.file === pinsFile, "registered dispatch pins file mismatch");
    bytes(pinsFile);
    const binding = worker.pins, pins = effectivePins(worker);
    requireThat(pins.root === root && pins.worktree === worker.worktree && pins.branch === worker.branch &&
      pins.packRoot === worker.packRoot && pins.packVersion === worker.packVersion && pins.surfaceRevision === worker.surfaceRevision,
    "registered attempt does not match dispatch pins");
    const running = hostRunsInProgress(root);
    requireThat(!running.length, `host verification ${running[0]} is running or unrecovered`);
    const open = inFlight(readLedger(root, issue, attempt));
    requireThat(!open.length, `review round ${open[0]?.admission.collectionId} has no result yet`);
    const activeFile = path.join(directory, activeName), journalFile = path.join(directory, journalName);
    const snapshot = pins.fullSnapshot?.directory ?? path.join(directory, "snapshot");
    const issueContext = pins.idea?.path ?? snapshot;
    const journal = readJournal(journalFile), existing = journal.marks.get(decisionUrl);
    if (existing) requireThat(existing.mark.change.number === entry && existing.mark.entrySha256 === entrySha256,
      "request does not match the recorded editorial mark");
    if (existing?.end?.status === "void") throw new Error(`editorial mark is void: ${existing.end.reason}`);
    requireThat(!journal.pending || existing === journal.pending, "another editorial mark is pending");
    if (existing?.end?.status === "complete") {
      requireThat(same(decision(request, existing.mark.change, issueContext), existing.mark.decision), "decision changed after the editorial mark");
      return existing.mark.receipt;
    }
    const other = [...journal.marks.values()].find(({ mark, end }) => end?.status === "complete" &&
      mark.change.number === entry && mark.entrySha256 === entrySha256 && mark.decision.url !== decisionUrl);
    requireThat(!other, "this change already has a different editorial decision");

    let mark = existing?.mark, events = journal.events;
    const append = event => {
      const current = readJournal(journalFile);
      requireThat(same(current.events, events), "editorial journal changed during mark");
      events = [...events, { ...event, at: new Date().toISOString() }];
      atomicJson(journalFile, events);
    };
    const voidMark = error => {
      append({ status: "void", decisionUrl, reason: error.message });
      throw error;
    };

    let activeBefore, remaining, pack, reviewRequest, alreadyRemoved, rollback;
    try {
      activeBefore = bytes(activeFile, true);
      alreadyRemoved = !!mark && activeBefore !== null && sha256(activeBefore) === mark.remainingSha256;
      if (alreadyRemoved) rollback = [...JSON.parse(activeBefore), mark.change];
      const evidenceRoot = validateEvidenceGrants(pins.evidenceRoot, [root, pins.worktree, ...(pins.workerWritableRoots ?? [])]);
      requireThat(evidenceRoot === pins.evidenceRoot, "evidence root changed during resolution");
      pack = await pinnedPack(pins);
      if (pins.idea) pack.verifyIdeaArtifact(pins.idea, issue);
      const active = pack.taskChanges(directory);
      if (activeBefore !== null) {
        requireThat(!JSON.parse(activeBefore).some(item => item?.status === "pending"), "pending task change startup has not settled yet");
      }
      requireThat(!alreadyRemoved || active.length === entry - 1, "removed entry does not match the editorial mark");
      if (mark && !alreadyRemoved) {
        rollback = rollbackWithAppendedChanges(active, mark);
        requireThat(!rollback, "a new task change was recorded after the unfinished editorial mark");
      }
      const change = alreadyRemoved ? mark.change : active.at(-1);
      requireThat(change?.number === entry, "the task change is not the last active entry");
      requireThat(iso(change.recordedAt) && sha256(change.text) === entrySha256, "task change SHA-256 or recordedAt does not match");
      const approved = decision(request, change, issueContext);
      if (mark) requireThat(same(change, mark.change) && same(approved, mark.decision), "task change or decision changed after the editorial mark");
      remaining = alreadyRemoved ? active : active.slice(0, -1);

      const worktree = fs.realpathSync(pins.worktree);
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: worktree, env, encoding: "utf8" }).trim();
      requireThat(branch === pins.branch, "wrong delivery branch");
      pack.requireCleanTree(worktree);
      reviewRequest = { worktree, baseRef: pins.baseRef, evidenceRoot, pins: binding, risk: pins.risk, critical: pins.critical };
      const context = pack.reviewContext(reviewRequest, pins);
      const file = path.join(snapshot, `issue-${issue}.md`);
      let contract = bytes(file);
      const digests = [pack.digest(contract)];
      for (const item of [...remaining, change]) {
        contract += `\n\n## Изменение задачи ${item.number} (${item.url})\n${item.text}`;
        digests.push(pack.digest(contract));
      }
      const restoredDigest = digests[entry - 1];
      requireThat(context.contractDigest === (alreadyRemoved ? restoredDigest : digests[entry]), "cannot reconstruct the current contract using the pinned pack");
      const receipts = readReceipts(pins, binding, digests, entry, pack.producer);
      const receipt = acceptedReceipt(receipts, context, restoredDigest, pins, pack, mark?.receipt, binding);
      requireThat(bytes(activeFile, true) === activeBefore && bytes(journalFile, true) === journal.raw,
        "task change files changed during validation");
      if (!mark) {
        append({ status: "mark", change, entrySha256, remainingSha256: sha256(jsonBytes(remaining)), decision: approved, receipt });
        mark = events.at(-1);
      }
    } catch (error) {
      if (mark) {
        if (rollback && bytes(activeFile, true) === activeBefore) atomicJson(activeFile, rollback);
        voidMark(error);
      }
      throw error;
    }

    // Resume and collection use launch.lock. Compare again on each side of the active write
    // so a substituted file is neither overwritten nor accidentally certified.
    try {
      requireThat(bytes(activeFile, true) === activeBefore, "task-changes.json changed before the transfer");
    } catch (error) { voidMark(error); }
    if (!alreadyRemoved) atomicJson(activeFile, remaining);
    try {
      requireThat(same(readJournal(journalFile).events, events) && bytes(activeFile) === jsonBytes(remaining) &&
        same(pack.taskChanges(directory), remaining),
        "task change files differ on read-back");
      pack.requireCleanTree(reviewRequest.worktree);
      const { head, base, contractDigest } = pack.reviewContext(reviewRequest, pins);
      requireThat(head === mark.receipt.head && base === mark.receipt.base && contractDigest === mark.receipt.contractDigest &&
        bytes(activeFile) === jsonBytes(remaining), "restored contract differs from the receipt on read-back");
    } catch (error) {
      // Roll back only our own write. A substituted file belongs to whoever changed it.
      if (fs.existsSync(activeFile) && fs.lstatSync(activeFile).isFile() && bytes(activeFile) === jsonBytes(remaining))
        atomicJson(activeFile, [...remaining, mark.change]);
      voidMark(error);
    }
    append({ status: "complete", decisionUrl });
    return mark.receipt;
  });
}

if (isMain(import.meta.url)) {
  try {
    const [command, ...argv] = process.argv.slice(2);
    const args = commandFlags(command === "--help" ? [command, ...argv] : argv);
    allowedFlags(args, ["request"]);
    if (args.help) {
      console.log("Usage: task-change.mjs mark --request <json>\nHost orchestrator only. Request: {root, issue, attempt, entry, entrySha256, decisionUrl, commentsFile} with absolute paths. Read back the decision in Linear and save the fresh RetrieveEntities comments result as {issueId, issueKey, comments} (or the RetrieveEntities Issue payload) using the Issue you read. mark moves the last editorial change out of the review contract only when it restores a clean receipt on the current head and base. Then resume with the change text in the resume file and omit taskChange.");
    } else {
      requireThat(command === "mark" && path.isAbsolute(args.request ?? ""), "use task-change.mjs mark --request <absolute json>");
      const result = await markTaskChange(readJson(args.request));
      console.log(`task-change mark: pass: ${JSON.stringify(result)}`);
    }
  } catch (error) {
    console.error(`task-change mark: refused: ${error.message}`);
    process.exitCode = 1;
  }
}
