// Remark ledger qa/<KEY>/remarks.json for screen checks and polish passes.
// Entries are keyed by id and never duplicated; evidence is copied into qa/<KEY>/<head>/remarks/ when outside the build folder.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicJson } from "./runtime.mjs";
import { withTaskMutex } from "./qa-mutex.mjs";
import { designScreenPoints, readScreenDesign, SCREEN_NOISE, screenFindingKey, screenRemarkIssues } from "./qa-screen.mjs";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const SHA = /^[a-f0-9]{40}$/;
const text = value => typeof value === "string" && value.trim().length > 0;
const need = (ok, message) => { if (!ok) throw new Error(`remarks: ${message}`); };

export const remarksFile = (root, issue) => path.join(path.resolve(root), "qa", issue, "remarks.json");

// A missing ledger is empty; anything else unreadable is an error, never silently empty.
function readLedger(root, issue) {
  need(KEY.test(issue ?? ""), "issue key required");
  const file = remarksFile(root, issue);
  if (!fs.existsSync(file)) return { issue, remarks: [] };
  const ledger = JSON.parse(fs.readFileSync(file, "utf8"));
  need(ledger?.issue === issue && Array.isArray(ledger.remarks), `ledger of another task or without remarks: ${file}`);
  return ledger;
}
export const readRemarks = (root, issue) => readLedger(root, issue).remarks;
export const acceptedScreenRemarks = (root, issue) => readRemarks(root, issue).filter(row => row.status === "принято");

export function screenPassIssues(issue, scope, build = [], designs = []) {
  if (scope === "task") return [...new Set([issue, ...designs.flatMap(entry => {
    const design = readScreenDesign(entry.manifest, issue);
    need(entry.images === design.images, "approved screen design version mismatch");
    return screenRemarkIssues(design);
  })])];
  need(Array.isArray(build) && build.length > 0 && build.every(row => KEY.test(row?.issue ?? "")),
    "project screen pass needs the member issue keys");
  return [...new Set([issue, ...build.map(row => row.issue)])];
}

export function acceptedScreenPassRemarks(root, issue, scope, build, designs) {
  return screenPassIssues(issue, scope, build, designs).flatMap(key => acceptedScreenRemarks(root, key).map(row =>
    scope === "project" || key !== issue ? { ...row, issue: key } : row));
}

function ensureFolder(root, parts) {
  const dir = path.join(path.resolve(root), ...parts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return fs.realpathSync(dir);
}

function headFolder(root, issue, head) {
  need(SHA.test(head ?? ""), "head must be a full commit SHA");
  return ensureFolder(root, ["qa", issue, head]);
}

function validateEvidence(id, files) {
  need(Array.isArray(files) && files.every(file => text(file) && path.isAbsolute(file)), `remark ${id} evidence must be absolute paths`);
  return files.map(file => {
    let actual, stat;
    try { actual = fs.realpathSync(file); stat = fs.statSync(actual); }
    catch { need(false, `remark ${id} evidence file not found: ${file}`); }
    need(stat.isFile() && stat.size > 0, `remark ${id} evidence must be a nonempty file: ${file}`);
    return actual;
  });
}

const MAX_EVIDENCE_NAME_BYTES = 160; // keeps "<target>.<uuid>.tmp" safely below 255-byte NAME_MAX

function truncateUtf8(value, maxBytes) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let out = "";
  for (const ch of value) {
    if (Buffer.byteLength(out + ch, "utf8") > maxBytes) break;
    out += ch;
  }
  return out;
}

function safeEvidenceFileName(id, short, actual) {
  let idPart = id.replace(/[^A-Za-z0-9._-]+/g, "-");
  if (Buffer.byteLength(idPart, "utf8") > 60) {
    const idHash = crypto.createHash("sha256").update(id).digest("hex").slice(0, 8);
    idPart = `${truncateUtf8(idPart, 51)}-${idHash}`;
  }
  const base = path.basename(actual);
  const rawExt = path.extname(base);
  const ext = rawExt && Buffer.byteLength(rawExt, "utf8") <= 16 ? rawExt : "";
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  const prefix = `${idPart}-${short}-`;
  const maxStemBytes = Math.max(1, MAX_EVIDENCE_NAME_BYTES - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(ext, "utf8"));
  const safeStem = truncateUtf8(stem, maxStemBytes) || "file";
  return `${prefix}${safeStem}${ext}`;
}

function copyEvidenceFile(root, issue, head, folder, id, actual) {
  if (actual.startsWith(folder + path.sep)) return actual;
  const content = fs.readFileSync(actual), short = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
  const target = path.join(ensureFolder(root, ["qa", issue, head, "remarks"]), safeEvidenceFileName(id, short, actual));
  if (fs.existsSync(target) && fs.readFileSync(target).equals(content)) return target;
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  fs.copyFileSync(actual, temp, fs.constants.COPYFILE_EXCL);
  fs.renameSync(temp, target);
  return target;
}

// Evidence already inside the build folder stays where it is; other files are copied under remarks/.
function keepEvidence(root, issue, head, id, files, { allowMissing = false, fallbackReport = null } = {}) {
  const folder = headFolder(root, issue, head);
  if (!allowMissing) {
    const actuals = validateEvidence(id, files);
    return actuals.map(actual => copyEvidenceFile(root, issue, head, folder, id, actual));
  }
  const list = Array.isArray(files) ? files : [];
  const kept = [];
  let missing = false;
  for (const file of list) {
    if (!text(file)) { missing = true; continue; }
    let actual, stat;
    try { actual = fs.realpathSync(file); stat = fs.statSync(actual); }
    catch { missing = true; continue; }
    if (!stat.isFile() || stat.size <= 0) { missing = true; continue; }
    kept.push(copyEvidenceFile(root, issue, head, folder, id, actual));
  }
  if (missing && text(fallbackReport) && !kept.includes(fallbackReport)) kept.push(fallbackReport);
  return kept;
}

function writeLedger(root, issue, ledger) {
  const file = path.join(ensureFolder(root, ["qa", issue]), "remarks.json");
  atomicJson(file, ledger);
}

function latestScreenDesign(root, issue) {
  const manifests = [];
  const direct = path.join(root, "qa", issue, "design-snapshot", "design.json");
  if (fs.existsSync(direct)) manifests.push([Number.MAX_SAFE_INTEGER, direct]);
  try {
    const pattern = new RegExp(`^${issue}-a([1-9]\\d*)$`);
    for (const entry of fs.readdirSync(path.join(root, "dispatch"), { withFileTypes: true })) {
      const match = pattern.exec(entry.name);
      if (match && entry.isDirectory()) manifests.push([Number(match[1]), path.join(root, "dispatch", entry.name, "snapshot", "design.json")]);
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  manifests.sort((a, b) => b[0] - a[0]);
  for (const [, manifest] of manifests) {
    try { return readScreenDesign(manifest, issue); } catch {}
  }
  return null;
}

function screenPointWarning(root, issue, ledger, screen, point) {
  if (ledger.remarks.some(entry => entry.status === "принято" && entry.screen === screen && entry.point === point)) return null;
  const roundPoints = new Map();
  for (const entry of ledger.screenRounds ?? []) {
    if (!text(entry?.screen) || !Array.isArray(entry.holding)) continue;
    const pts = new Set();
    for (const raw of entry.holding) {
      try { const parsed = JSON.parse(raw); if (Array.isArray(parsed) && text(parsed[1])) pts.add(parsed[1]); } catch {}
    }
    if (pts.size) roundPoints.set(entry.screen, [...pts]);
  }
  const design = latestScreenDesign(root, issue);
  const designByScreen = design ? designScreenPoints(design) : new Map();
  const holding = roundPoints.get(screen) ?? [];
  const designPts = designByScreen.get(screen) ? [...designByScreen.get(screen).points] : [];
  if (holding.includes(point) || designPts.includes(point)) return null;
  const candidates = holding.length ? holding : designPts;
  if (candidates.length) {
    const clean = point.trim(), suffix = `/${clean}`;
    const ranked = [...candidates].sort((a, b) => Number(!a.endsWith(suffix)) - Number(!b.endsWith(suffix)) || Number(!a.includes(clean)) - Number(!b.includes(clean)));
    const shown = ranked.slice(0, 8).join(", ") + (ranked.length > 8 ? ` … (всего ${ranked.length})` : "");
    return `Предупреждение: точка "${point}" не найдена в последнем снимке экрана "${screen}" (ожидается вид <state>/<point>); подходящие точки: ${shown}`;
  }
  const knownScreens = [...new Set([...roundPoints.keys(), ...designByScreen.keys()])];
  if (knownScreens.length) {
    return `Предупреждение: экран "${screen}" не найден в последнем снимке задачи ${issue} (ожидается точка вида <state>/<point>); доступные экраны: ${knownScreens.slice(0, 8).join(", ")}`;
  }
  return `Предупреждение: для задачи ${issue} нет последнего снимка экрана — точка "${point}" для экрана "${screen}" записана без сверки (используйте вид <state>/<point>).`;
}

export function acceptScreenRemark(root, issue, { screen, point, description, decision, reason, link }) {
  need([screen, point, description, reason].every(text) && ["accept", "update-design"].includes(decision),
    "screen, point, description, decision and reason are required");
  need(decision !== "update-design" || /^https:\/\/\S+$/.test(link ?? ""), "updated working file needs the screen link");
  return withTaskMutex(root, issue, () => {
    const ledger = readLedger(root, issue);
    const row = { screen, point, description, status: "принято", decision, reason, ...(link ? { link } : {}) };
    const key = screenFindingKey(row);
    const known = ledger.remarks.find(entry => entry.status === row.status && screenFindingKey(entry) === key);
    if (known) return known;
    const warning = screenPointWarning(root, issue, ledger, screen, point);
    ledger.remarks.push(row);
    writeLedger(root, issue, ledger);
    return warning ? { ...row, warning } : row;
  });
}

const REFINEMENT_LIMIT = 2;
export function screenRoundStatus(root, issue, head, comparison, { record = false, accepted = [] } = {}) {
  need(SHA.test(head ?? ""), "refinement rounds need a full head");
  const update = () => {
    const ledger = readLedger(root, issue);
    const progress = new Map((ledger.screenRounds ?? []).map(row => [row.screen, row]));
    const acceptedKeys = new Set([...accepted, ...ledger.remarks.filter(row => row.status === "принято")].map(screenFindingKey));
    const blocked = new Map();
    for (const row of comparison.holding) {
      const keys = blocked.get(row.screen) ?? [];
      keys.push(screenFindingKey(row));
      blocked.set(row.screen, keys);
    }
    let changed = false;
    for (const screen of new Set(comparison.screens.map(row => row.screen))) {
      const holding = blocked.get(screen) ?? [];
      const prior = progress.get(screen);
      if (!prior && !holding.length) continue;
      const seen = prior?.heads ?? [];
      if (seen.includes(head) && seen.at(-1) !== head) continue;
      const fresh = !seen.includes(head);
      const pending = prior?.holding.some(key => !acceptedKeys.has(key)) === true;
      const rounds = Math.min(REFINEMENT_LIMIT, (prior?.rounds ?? 0) + Number(fresh && pending));
      if (fresh || JSON.stringify(holding) !== JSON.stringify(prior?.holding)) {
        progress.set(screen, { screen, heads: fresh ? [...seen, head] : seen, rounds, holding });
        changed = true;
      }
    }
    if (record && changed) writeLedger(root, issue, { ...ledger, screenRounds: [...progress.values()] });
    return [...blocked.keys()].flatMap(screen => {
      const rounds = progress.get(screen)?.rounds ?? 0;
      return rounds < REFINEMENT_LIMIT ? [] : [{ screen, rounds, outcomes: ["fix-code", "update-design", "accept"],
        recommendation: "Исправить код по утверждённому экрану, если отличие не меняет согласованное решение." }];
    });
  };
  return record ? withTaskMutex(root, issue, update) : update();
}

export function screenPassRoundStatus(root, head, comparison, options) {
  const issues = new Set(comparison.screens.map(row => row.issue));
  return [...issues].sort().flatMap(issue => screenRoundStatus(root, issue, head, {
    screens: comparison.screens.filter(row => row.issue === issue),
    holding: comparison.holding.filter(row => row.issue === issue),
  }, options).map(row => ({ ...row, issue })));
}

export function addRemarks(root, issue, head, entries, now = new Date().toISOString()) {
  need(KEY.test(issue ?? ""), "issue key required");
  return withTaskMutex(root, issue, () => addLocked(root, issue, head, entries, now));
}
function addLocked(root, issue, head, entries, now) {
  const ledger = readLedger(root, issue), { remarks } = ledger, added = [];
  let changed = false;
  for (let entry of entries) {
    need(text(entry?.id) && text(entry.source), "remark needs id and source");
    let known = remarks.find(remark => remark.id === entry.id);
    if (known && (entry.bug === undefined || entry.bug === null) && known.outcome === "closed") {
      const open = remarks.find(remark => (remark.id === entry.id || remark.id?.startsWith(`${entry.id}@`)) && remark.outcome !== "closed");
      if (open) known = open;
      else {
        const base = `${entry.id}@${head.slice(0, 12)}`;
        let id = base; for (let n = 2; remarks.some(remark => remark.id === id); n++) id = `${base}-${n}`;
        entry = { ...entry, id }; known = null;
      }
    }
    if (known) {
      if (known.head !== head && !(known.seenOn ?? []).includes(head)) { known.seenOn = [...(known.seenOn ?? []), head]; changed = true; }
      continue;
    }
    const identity = entry.bug !== undefined && entry.bug !== null ? { bug: entry.bug, scope: entry.scope ?? "task", ...(Number.isInteger(entry.pass) ? { pass: entry.pass } : {}) } : {};
    remarks.push({ id: entry.id, source: entry.source, item: entry.item ?? null, artboard: entry.artboard ?? null, mode: entry.mode ?? null,
      kind: entry.kind ?? null, expected: entry.expected ?? null, actual: entry.actual ?? null, head, ...identity,
      evidence: keepEvidence(root, issue, head, entry.id, entry.evidence), outcome: "open", foundAt: now });
    added.push(entry.id); changed = true;
  }
  if (changed) writeLedger(root, issue, ledger);
  return added;
}

export function validateRemarkOutcomes(root, issue, head, outcomes) {
  need(KEY.test(issue ?? ""), "issue key required");
  need(SHA.test(head ?? ""), "head must be a full commit SHA");
  const { remarks } = readLedger(root, issue);
  for (const entry of outcomes ?? []) {
    const remark = remarks.find(known => known.id === entry?.id);
    need(Boolean(remark), `unknown remark ${issue}:${entry?.id ?? ""}`);
    if (entry.evidence !== undefined) validateEvidence(`${issue}:${entry.id}`, entry.evidence);
  }
}

export function applyRemarkOutcomes(root, issue, head, outcomes, now = new Date().toISOString(), options = {}) {
  need(KEY.test(issue ?? ""), "issue key required");
  return withTaskMutex(root, issue, () => applyLocked(root, issue, head, outcomes, now, options));
}
function applyLocked(root, issue, head, outcomes, now, { allowMissingEvidence = false, fallbackReport = null } = {}) {
  const ledger = readLedger(root, issue), { remarks } = ledger, applied = [];
  let changed = false;
  for (const entry of outcomes ?? []) {
    const remark = remarks.find(known => known.id === entry.id);
    if (!remark || entry.outcome === "not-rechecked") continue;
    const outcome = entry.outcome === "closed" ? "closed" : "open";
    if (remark.outcome === outcome && (outcome === "closed" || (remark.checks ?? []).some(check => check.head === head && check.outcome === entry.outcome))) continue;
    remark.outcome = outcome;
    const evidence = entry.evidence?.length
      ? keepEvidence(root, issue, head, remark.id, entry.evidence, { allowMissing: allowMissingEvidence, fallbackReport })
      : [];
    remark.checks = [...(remark.checks ?? []), { head, outcome: entry.outcome, at: now,
      ...(evidence.length ? { evidence } : {}) }];
    changed = true;
    applied.push(remark.id);
  }
  if (changed) writeLedger(root, issue, ledger);
  return applied;
}

function findingOf(remark) {
  if (remark?.bug !== undefined && remark.bug !== null) {
    return { bug: remark.bug, scope: remark.scope ?? "task", pass: Number.isInteger(remark.pass) ? remark.pass : null };
  }
  const parts = typeof remark?.id === "string" && (remark.source === undefined || remark.source === "qa")
    ? /^V-[0-9a-f]{12}(-project)?(?:-p([1-9][0-9]*))?-(.+)$/.exec(remark.id) : null;
  return parts ? { bug: parts[3], scope: parts[1] ? "project" : "task", pass: parts[2] ? Number(parts[2]) : null } : null;
}

// Collects open remarks from qa/<KEY>/remarks.json and optional legacy gate.json lists for a polish pass.
export function polishRemarks(root, sources, { noiseOnly = false } = {}) {
  need(Array.isArray(sources) && sources.length > 0 && sources.every(source => KEY.test(source?.issue ?? "") && SHA.test(source?.head ?? "")),
    "sources need at least one source task with issue and merged head");
  const result = [], seen = new Set(), ledger = [], noiseItems = new Set();
  const known = value => value !== undefined && value !== null;
  const sameFinding = (issue, row, entry) => entry.issue === issue && known(row.bug) && row.bug === entry.bug && (row.head ?? null) === entry.head
    && (row.scope ?? "task") === entry.scope && (!known(row.pass) || !known(entry.pass) || row.pass === entry.pass)
    && (!known(entry.item) || row.item === entry.item);
  const add = (issue, id, row, extra = {}, fromLedger = false) => {
    const key = `${issue}:${id}`;
    if (seen.has(key) || (!fromLedger && !row.remark && extra.standGap !== true && ledger.some(entry => sameFinding(issue, row, entry)))) return;
    seen.add(key);
    result.push({
      id: key, source: issue, item: row.item ?? null, artboard: row.artboard ?? null, mode: row.mode ?? null,
      kind: row.kind ?? null, expected: row.expected ?? null, actual: row.actual ?? null, head: row.head ?? null,
      evidence: row.evidence ?? [],
      ...(known(row.bug) ? { bug: row.bug, scope: row.scope ?? "task", ...(known(row.pass) ? { pass: row.pass } : {}) } : {}),
      ...extra,
    });
  };
  for (const { issue, head } of sources) {
    // Register every ledger remark (open AND closed) first so legacy gate.lists never resurrects a closed remark or duplicates a finding.
    for (const remark of readRemarks(root, issue)) {
      if (remark.id) {
        const finding = findingOf(remark);
        if (finding) ledger.push({ issue, ...finding, head: remark.head ?? null, item: remark.item ?? null });
        if (SCREEN_NOISE.includes(remark.kind) && remark.item) noiseItems.add(`${issue}:${remark.item}`);
        if (remark.outcome !== "open") {
          seen.add(`${issue}:${remark.id}`);
          continue;
        }
        if (noiseOnly && !SCREEN_NOISE.includes(remark.kind)) continue;
        add(issue, remark.id, remark, {}, true);
      }
    }
    const file = path.join(path.resolve(root), "qa", issue, head, "gate.json");
    if (!fs.existsSync(file)) continue;
    const gate = JSON.parse(fs.readFileSync(file, "utf8"));
    need(gate?.issue === issue && gate.head === head, `gate.json of another task or build: ${file}`);
    if (noiseOnly) {
      for (const row of gate.lists?.screenNotes ?? []) if (SCREEN_NOISE.includes(row.kind) && !noiseItems.has(`${issue}:${row.item}`)) {
        add(issue, row.item, row, { screen: row.screen, point: row.point, kind: row.kind });
      }
      continue;
    }
    for (const row of gate.lists?.polish ?? []) add(issue, row.remark ?? `${row.scope ?? "task"}:${row.head ?? head}:${row.bug ?? row.item}`, row);
    for (const row of gate.lists?.standGap ?? []) add(issue, `stand:${row.scope ?? "task"}:${row.remark ?? row.item}`, { ...row, item: row.item ? `${row.scope ?? "task"}/${row.item}` : row.item }, { standGap: true });
  }
  return result;
}
