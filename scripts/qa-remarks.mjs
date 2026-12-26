// MONO-521 (U4): the host's remark ledger qa/<KEY>/remarks.json. A remark is a look item that failed (screen
// check `remark`, or a `visual` successor of a pass after Ship); it lives until the polish task. Only the host
// writes it: remarks of a screen check after each check, visual remarks of a certificate after it is published.
// Entries are keyed by id and never duplicated; evidence is copied into qa/<KEY>/<head>/ beside the build.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicJson } from "./runtime.mjs";
import { withTaskMutex } from "./qa-mutex.mjs";
import { findingOf } from "./qa-certificate.mjs";
import { designScreenPoints, readScreenDesign, SCREEN_NOISE, screenFindingKey, screenRemarkIssues } from "./qa-screen.mjs";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const SHA = /^[a-f0-9]{40}$/;
const text = value => typeof value === "string" && value.trim().length > 0;
const need = (ok, message) => { if (!ok) throw new Error(`remarks: ${message}`); };

export const remarksFile = (root, issue) => path.join(root, "qa", issue, "remarks.json");

// A missing ledger is empty; anything else unreadable is an error, never silently empty.
function readLedger(root, issue) {
  need(KEY.test(issue ?? ""), "issue key required");
  const file = remarksFile(root, issue);
  let stat; try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return { issue, remarks: [] }; throw error; }
  need(stat.isFile() && !stat.isSymbolicLink(), `ledger must be a regular file: ${file}`);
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

// qa/<KEY>/ and qa/<KEY>/<head>/ as real folders (created when missing); a symlink is refused.
function realFolder(root, parts) {
  let dir = fs.realpathSync(root);
  for (const part of parts) {
    dir = path.join(dir, part);
    let stat = null; try { stat = fs.lstatSync(dir); } catch {}
    if (!stat) { fs.mkdirSync(dir, { mode: 0o700 }); stat = fs.lstatSync(dir); }
    need(!stat.isSymbolicLink() && stat.isDirectory(), `symlink or non-directory in ${dir}`);
  }
  return dir;
}
function headFolder(root, issue, head) {
  need(SHA.test(head ?? ""), "head must be a full commit SHA");
  return realFolder(root, ["qa", issue, head]);
}

// Evidence already inside the build folder stays where it is; other files are copied under remarks/.
function keepEvidence(root, issue, head, id, files) {
  need(Array.isArray(files) && files.every(file => text(file) && path.isAbsolute(file)), `remark ${id} evidence must be absolute paths`);
  const folder = headFolder(root, issue, head);
  return files.map(file => {
    const actual = fs.realpathSync(file), stat = fs.statSync(actual);
    need(stat.isFile() && stat.size > 0, `remark ${id} evidence must be a nonempty file: ${file}`);
    if (actual.startsWith(folder + path.sep)) return actual;
    // The remarks/ folder is checked like the build folder; a copy is published by an exclusive temporary file and a
    // rename, so a planted symlink at the target is replaced, never followed.
    const content = fs.readFileSync(actual), short = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
    const target = path.join(realFolder(root, ["qa", issue, head, "remarks"]), `${id.replace(/[^A-Za-z0-9._-]+/g, "-")}-${short}-${path.basename(actual)}`);
    const known = fs.lstatSync(target, { throwIfNoEntry: false });
    if (known?.isFile() && !known.isSymbolicLink() && fs.readFileSync(target).equals(content)) return target;
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    fs.copyFileSync(actual, temp, fs.constants.COPYFILE_EXCL);
    fs.renameSync(temp, target);
    return target;
  });
}

function writeLedger(root, issue, ledger) {
  const file = path.join(realFolder(root, ["qa", issue]), "remarks.json");
  try { need(!fs.lstatSync(file).isSymbolicLink(), `symlinked ledger: ${file}`); } catch (error) { if (error.code !== "ENOENT") throw error; }
  atomicJson(file, ledger);
}

function latestScreenDesign(root, issue) {
  const manifests = [];
  try {
    const pattern = new RegExp(`^${issue}-a([1-9]\\d*)$`);
    for (const entry of fs.readdirSync(path.join(root, "dispatch"), { withFileTypes: true })) {
      const match = pattern.exec(entry.name);
      if (match && entry.isDirectory()) manifests.push([Number(match[1]), path.join(root, "dispatch", entry.name, "snapshot", "design.json")]);
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  manifests.sort((a, b) => b[0] - a[0]);
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, "qa", "state.json"), "utf8"));
    for (const entry of state?.tasks?.[issue]?.screenDesigns ?? []) if (typeof entry?.manifest === "string") manifests.push([0, entry.manifest]);
  } catch {}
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

// A complete comparison after a holding check is a refinement round for that screen.
// A continuation, another QA scope on the same build, or an older retried head spends nothing.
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

// Adds remarks found on `head`. An id already in the ledger is kept as first found (its build and evidence);
// a later sighting is recorded in seenOn. Returns the ids added.
// MONO-529: every read-modify-write of the ledger runs under the task mutex (qa-mutex.mjs), shared with the pass
// progress files: two settles or a screen check beside a settle never lose each other's remarks.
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
    // MONO-529 (review 3): a remark without a bug (a screen check names it by its item) that was closed stays closed; a
    // later sighting, on another build or on the same one after a refreshed mockup, is a new finding: the open remark of
    // that item, or a new id <id>@<head12>[-n]. A repeat of a check adds nothing (it finds that open remark).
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
    // MONO-529 (finding 5): a remark of a certificate keeps the identity of its finding (bug, scope, pass); a screen
    // check remark has none and is a finding of its own.
    const identity = entry.bug !== undefined && entry.bug !== null ? { bug: entry.bug, scope: entry.scope ?? "task", ...(Number.isInteger(entry.pass) ? { pass: entry.pass } : {}) } : {};
    remarks.push({ id: entry.id, source: entry.source, item: entry.item ?? null, artboard: entry.artboard ?? null, mode: entry.mode ?? null,
      kind: entry.kind ?? null, expected: entry.expected ?? null, actual: entry.actual ?? null, head, ...identity,
      evidence: keepEvidence(root, issue, head, entry.id, entry.evidence), outcome: "open", foundAt: now });
    added.push(entry.id); changed = true;
  }
  if (changed) writeLedger(root, issue, ledger);
  return added;
}

// Outcomes a certificate gave to the open remarks it was handed: closed and repeated are recorded with the build;
// not-rechecked leaves the remark open with its own build.
export function applyRemarkOutcomes(root, issue, head, outcomes, now = new Date().toISOString()) {
  need(KEY.test(issue ?? ""), "issue key required");
  return withTaskMutex(root, issue, () => applyLocked(root, issue, head, outcomes, now));
}
function applyLocked(root, issue, head, outcomes, now) {
  const ledger = readLedger(root, issue), { remarks } = ledger;
  let changed = false;
  for (const entry of outcomes ?? []) {
    const remark = remarks.find(known => known.id === entry.id);
    if (!remark || entry.outcome === "not-rechecked") continue;
    const outcome = entry.outcome === "closed" ? "closed" : "open";
    if (remark.outcome === outcome && (remark.checks ?? []).some(check => check.head === head && check.outcome === entry.outcome)) continue;
    remark.outcome = outcome;
    remark.checks = [...(remark.checks ?? []), { head, outcome: entry.outcome, at: now,
      ...(entry.evidence?.length ? { evidence: keepEvidence(root, issue, head, remark.id, entry.evidence) } : {}) }];
    changed = true;
  }
  if (changed) writeLedger(root, issue, ledger);
}

// The id of a visual remark of a certificate: bug ids are unique only within one certificate, so the build and the
// pass number (when the host gave one) are part of it; a repeated transfer of the same certificate yields the same ids.
export const certificateRemarkId = (head, bug, pass, scope = "task") => `V-${head.slice(0, 12)}${scope === "project" ? "-project" : ""}${pass ? `-p${pass}` : ""}-${bug}`;

// MONO-521 (U4, U6): after a certificate is published the host moves its own visual remarks into the ledger
// (by id, without duplicates) and records the outcomes of the remarks it was handed. Idempotent: recovery repeats it.
// The marks (artboard, mode, kind) live in the saved expectations, not in the certificate's items.
export function transferCertificateRemarks(root, issue, cert, expected = {}) {
  // A project pass records its remarks in the ledger of the task whose build folder holds it (the final task).
  need(cert?.scope === "task" ? cert.issue === issue : cert?.scope === "project", "certificate of another task");
  return withTaskMutex(root, issue, () => transferLocked(root, issue, cert, expected));
}
function transferLocked(root, issue, cert, expected) {
  const marks = new Map((expected.expectedItems ?? []).map(item => [item.id, item]));
  const items = new Map((cert.items ?? []).map(item => [item.id, { ...marks.get(item.id), ...item }]));
  const own = (cert.bugs ?? []).filter(bug => bug?.class === "successor" && bug.why === "visual");
  const added = addRemarks(root, issue, cert.head, own.map(bug => {
    const item = items.get(bug.item);
    return { id: certificateRemarkId(cert.head, bug.id, cert.pass, cert.scope), source: "qa", bug: bug.id, scope: cert.scope, pass: cert.pass,
      item: bug.item ?? null, artboard: item?.artboard, mode: item?.mode,
      kind: item?.kind, expected: item?.expectation ?? null, actual: item?.reason ?? bug.summary, evidence: item?.evidence ?? [] };
  }));
  applyRemarkOutcomes(root, issue, cert.head, cert.remarks ?? []);
  return added;
}

// MONO-522 (U13): the input of the polish task's final pass. Every source task (in a project each implementation
// task, without a project the one source task) gives its open remarks from qa/<KEY>/remarks.json and the rows «в доводку»
// and «не проверено стендом» of gate.json of its merged build. Ids carry the source task (bug and remark ids are unique
// only within one task), and one finding is listed once: a gate row naming a ledger remark, or the same item on the same
// build, is the ledger entry. Stand gaps are marked so the pass may leave them out of reach again, with a reason.
export function polishRemarks(root, sources, { noiseOnly = false } = {}) {
  need(Array.isArray(sources) && sources.length > 0 && sources.every(source => KEY.test(source?.issue ?? "") && SHA.test(source?.head ?? "")),
    "sources need at least one source task with issue and merged head");
  const result = [], seen = new Set(), ledger = [];
  // Ledger entries are distinct by id, even several on one item. MONO-529 (finding 5): a gate row is dropped only when
  // it names a ledger id or is the same finding as a ledger entry: the same bug on the same build, scope and pass. A
  // screen check remark on the same item and build is another finding and drops nothing.
  const known = value => value !== undefined && value !== null;
  const sameFinding = (issue, row, entry) => entry.issue === issue && known(row.bug) && row.bug === entry.bug && (row.head ?? null) === entry.head
    && (row.scope ?? "task") === entry.scope && (!known(row.pass) || !known(entry.pass) || row.pass === entry.pass)
    && (!known(entry.item) || row.item === entry.item);
  const add = (issue, id, row, extra = {}, fromLedger = false) => {
    const key = `${issue}:${id}`;
    if (seen.has(key) || (!fromLedger && !row.remark && extra.standGap !== true && ledger.some(entry => sameFinding(issue, row, entry)))) return;
    seen.add(key);
    const finding = fromLedger ? findingOf({ ...row, id }) : null;
    if (finding) ledger.push({ issue, ...finding, head: row.head ?? null, item: row.item ?? null });
    result.push({ id: key, source: issue, item: row.item ?? null, artboard: row.artboard ?? null, mode: row.mode ?? null, kind: row.kind ?? null,
      expected: row.expected ?? null, actual: row.actual ?? null, head: row.head ?? null, evidence: row.evidence ?? [],
      ...(known(row.bug) ? { bug: row.bug, scope: row.scope ?? "task", ...(known(row.pass) ? { pass: row.pass } : {}) } : {}), ...extra });
  };
  for (const { issue, head } of sources) {
    if (!noiseOnly) for (const remark of readRemarks(root, issue))
      if (remark.outcome === "open") add(issue, remark.id, remark, {}, true);
    // MONO-529 (finding 10): every source build has its gate.json (Deploy writes it at merge, also for a PR merged
    // before Deploy saw it and for an ungated merge); a missing one stops the input instead of looking empty.
    const file = path.join(root, "qa", issue, head, "gate.json");
    need(fs.existsSync(file), `no gate.json of ${issue} on ${head}: run deploy.mjs merge for its PR again (it records the gate of a merged PR), then repeat`);
    const gate = JSON.parse(fs.readFileSync(file, "utf8"));
    need(gate?.issue === issue && gate.head === head, `gate.json of another task or build: ${file}`);
    // Only a finished gate is a complete source: passed, or an ungated merge. A waiting or failed one (a backfill before
    // the host had QA state or a report) is refused until Deploy reads it again.
    need(["passed", "not-connected"].includes(gate.state), `gate.json of ${issue} on ${head} is ${gate.state ?? "without a state"}: finish QA of that build, run deploy.mjs merge for its PR again, then repeat`);
    // MONO-529 (review 3): an ungated merge is a finished source only with a finished tester outcome (a pass that
    // passed or failed with its rows, or none saved); an open pass or a record without the outcome is refused.
    need(gate.state !== "not-connected" || gate.tester?.finished === true, `gate.json of ${issue} on ${head} records an ungated merge without a finished tester outcome (${gate.tester?.state ?? "none recorded"}): finish or settle the pass on that build, run deploy.mjs merge for its PR again, then repeat`);
    if (noiseOnly) {
      for (const row of gate.lists?.screenNotes ?? []) if (SCREEN_NOISE.includes(row.kind))
        add(issue, row.item, row, { screen: row.screen, point: row.point, kind: row.kind });
      continue;
    }
    // A row linked to a ledger remark keeps that id; other rows are unique per scope and build (bug ids repeat across reports).
    for (const row of gate.lists?.polish ?? []) add(issue, row.remark ?? `${row.scope ?? "task"}:${row.head ?? head}:${row.bug ?? row.item}`, row);
    // A row names its scope (task or project pass); the same item id in both scopes is two findings.
    for (const row of gate.lists?.standGap ?? []) add(issue, `stand:${row.scope ?? "task"}:${row.remark ?? row.item}`, { ...row, item: row.item ? `${row.scope ?? "task"}/${row.item}` : row.item }, { standGap: true });
  }
  return result;
}
