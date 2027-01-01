#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, isMain, readJson } from '../runtime.mjs';
import { unwrapMcpPayload, entityTypeOf, extractEntities, normalizeProjectEntity, normalizeIssueEntity } from '../linear-tools.mjs';
import { checkResearchSnapshot, isDirectIdeaApproval, parsePackageStart, readCommentDump, recordTime } from '../idea-gate.mjs';
import { readConfigFile, settingsFile } from '../settings.mjs';
import { dispatchIdea } from './command-state.mjs';
import { copyChainSnapshot, predecessorDir } from './chain-snapshot.mjs';
import { sameIssueNumber } from '../workbench-linear.mjs';

const ISSUE_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const FULL_MSG = 'полный пакет собирай как раньше по справке';
const sha256 = v => crypto.createHash('sha256').update(v, 'utf8').digest('hex');
const writeText = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t, 'utf8'); };
const normLang = raw => ({ Russian: 'ru', English: 'en' })[raw] ?? (['ru', 'en'].includes(raw) ? raw : 'ru');

// The issue keys this issue is blocked by, from any shape Linear returns.
function extractBlockedBy(issue) {
  if (Array.isArray(issue?.blockedBy)) {
    return issue.blockedBy.map(entry => typeof entry === 'string' ? entry : entry?.identifier ?? entry?.id).filter(Boolean);
  }
  if (Array.isArray(issue?.relations?.blockedBy)) {
    return issue.relations.blockedBy.map(entry => typeof entry === 'string' ? entry : entry?.identifier ?? entry?.id).filter(Boolean);
  }
  const relList = Array.isArray(issue?.relations) ? issue.relations
    : (Array.isArray(issue?.relations?.items) ? issue.relations.items : null);
  if (relList) {
    return relList
      .filter(rel => rel !== null && typeof rel === 'object' && (
        (rel.relationType === 'blockedBy' && rel.direction !== 'outbound') ||
        (rel.relationType === 'blocks' && rel.direction === 'inbound')
      ))
      .map(rel => typeof rel.issue === 'string' ? rel.issue : (rel.issue?.identifier ?? rel.issue?.id))
      .filter(Boolean);
  }
  return [];
}
function loadCommentsViaDump(projectUuid, rawPages, inDir) {
  if (inDir && fs.existsSync(path.join(inDir, 'comments-1.json')) && fs.existsSync(path.join(inDir, 'comments-1.request.json'))) {
    return readCommentDump(inDir, { entityType: 'Project', entityId: projectUuid });
  }
  if (!rawPages.length) throw new Error('no project comments payload provided');
  const sorted = [...rawPages].sort((a, b) => (a.comments?.page?.offset ?? 0) - (b.comments?.page?.offset ?? 0));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prep-comments-'));
  try {
    sorted.forEach((ent, i) => {
      const off = ent.comments?.page?.offset;
      atomicJson(path.join(tmp, `comments-${i + 1}.json`), { entities: [ent] });
      atomicJson(path.join(tmp, `comments-${i + 1}.request.json`), Number.isInteger(off) && off > 0 ? { offset: off } : {});
    });
    return readCommentDump(tmp, { entityType: 'Project', entityId: projectUuid });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function prepareSnapshot({ issue, out, approvalComment, config: configFile, inputs = [], inDir, predecessorsRoot, packageIssues, repo, base, ghJson } = {}) {
  if (!ISSUE_KEY.test(issue ?? '')) throw new Error('valid --issue required');
  if (!out) throw new Error('--out required');
  if (!approvalComment || typeof approvalComment !== 'string') throw new Error('--approval-comment <id> required');
  if (fs.existsSync(out) && (!fs.statSync(out).isDirectory() || fs.readdirSync(out).length > 0))
    throw new Error(`--out must be a new or empty directory: ${out}`);
  const missing = [], notes = [], written = [];
  const cfg = configFile && fs.existsSync(settingsFile(configFile)) ? readConfigFile(configFile) : {};
  const language = normLang(cfg?.languages?.linear);
  const allInputs = [...inputs];
  if (inDir) {
    if (!fs.existsSync(inDir) || !fs.statSync(inDir).isDirectory()) missing.push({ item: 'in-dir', file: inDir, reason: 'input directory not found' });
    else for (const name of fs.readdirSync(inDir).sort()) {
      const f = path.join(inDir, name);
      if (name.endsWith('.json') && !/^comments-[1-9]\d*(?:\.request)?\.json$/.test(name) && !fs.lstatSync(f).isSymbolicLink() && fs.statSync(f).isFile()) allInputs.push(f);
    }
  }
  const projects = new Map(), issues = [];
  for (const file of allInputs) {
    let raw;
    try { raw = readJson(file); } catch (e) { missing.push({ item: 'input-json', file, reason: e.message }); continue; }
    for (const ent of extractEntities(unwrapMcpPayload(raw))) {
      const kind = entityTypeOf(ent);
      if (kind === 'Project') {
        const p = normalizeProjectEntity(ent);
        if (!p?.uuid) continue;
        const prev = projects.get(p.uuid) ?? { norm: p, commentEntities: [] };
        prev.norm = { ...prev.norm, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null)) };
        if (ent.comments !== undefined) prev.commentEntities.push(ent);
        projects.set(p.uuid, prev);
      } else if (kind === 'Issue') issues.push({ norm: normalizeIssueEntity(ent), raw: ent });
    }
  }
  let targetIssue = issues.find(i => i.norm?.key === issue) ?? null;
  if (!targetIssue && issues.length === 1 && !issues[0].norm?.key) {
    targetIssue = issues[0];
    notes.push(`issue.identifier absent; bound sole Issue entity to ${issue}`);
  }
  if (!targetIssue?.norm?.uuid || targetIssue.norm.trashed) missing.push({ item: 'issue', file: `issue-${issue}.md`, reason: `Issue ${issue} not found in inputs` });
  else if (typeof targetIssue.norm.description !== 'string') missing.push({ item: 'issue-body', file: `issue-${issue}.md`, reason: `Issue ${issue} lacks description` });
  const issueProjId = targetIssue?.norm?.projectId ?? null;
  const targetProject = (issueProjId && projects.get(issueProjId)) || (!issueProjId && projects.size === 1 ? [...projects.values()][0] : null);
  let pBody = null;
  if (!targetProject || targetProject.norm.trashed) {
    missing.push({ item: 'project', file: 'idea/project.json', reason: issueProjId ? `Project ${issueProjId} not found in inputs` : 'target Project not found in inputs' });
  } else {
    const p = targetProject.norm;
    pBody = typeof p.body === 'string' ? p.body : (typeof p.shortDescription === 'string' ? p.shortDescription : null);
    if (typeof p.body !== 'string' && typeof p.shortDescription === 'string') notes.push('project.content absent; used project.description');
    if (!Number.isFinite(recordTime(p.createdAt))) missing.push({ item: 'project-createdAt', file: 'idea/project.json', reason: 'Project lacks valid createdAt' });
    if (typeof p.statusName !== 'string' || !p.statusName) missing.push({ item: 'project-status', file: 'idea/project.json', reason: 'Project lacks status' });
    if (pBody === null) missing.push({ item: 'project-body', file: 'idea/project.json', reason: 'Project lacks content/description' });
  }
  let comments = null;
  if (targetProject) {
    try { comments = loadCommentsViaDump(targetProject.norm.uuid, targetProject.commentEntities, inDir); }
    catch (e) { missing.push({ item: 'project-comments', file: 'idea/idea-records.json', reason: e.message }); }
  }
  const selected = comments?.find(c => c.id === approvalComment) ?? null;
  if (comments && !selected) missing.push({ item: 'approval-comment', file: 'approval.md', reason: `approval comment ${approvalComment} not found` });
  let parsedStart = null, startErr = null;
  if (selected) { try { parsedStart = parsePackageStart(selected.body); } catch (e) { startErr = e; } }
  const directIdea = Boolean(selected && isDirectIdeaApproval(selected.body));
  const shortAttempt = Boolean(parsedStart?.mode === 'short' || directIdea || (startErr && /\bmode=short\b/.test(selected.body)));
  if (selected && !shortAttempt) return { ok: false, code: 'full-package-unsupported', message: FULL_MSG, issue, out, approvalCommentId: selected.id, files: [], missing: [], notes };
  const blockedBy = targetIssue ? [...new Set(extractBlockedBy(targetIssue.raw))].sort() : [];
  const startIssues = parsedStart?.issues ? parsedStart.issues.split(',').map(p => p.split(':')[1]).filter(Boolean) : [];
  const explicitMembers = packageIssues?.length ? packageIssues : null;
  const members = startIssues.length ? startIssues : (explicitMembers ?? []);
  if (blockedBy.length && !members.length)
    missing.push({ item: 'package-issues', file: 'issue-context.json', reason: 'Issue has Blocked by; pass --package-issues or include issues= in start comment' });
  const inMembers = key => members.some(member => sameIssueNumber(member, key));
  for (const key of blockedBy) {
    if (!inMembers(key)) { notes.push(`cross-package blocker ${key}`); continue; }
    const src = predecessorDir(predecessorsRoot, key);
    const hasMerge = Boolean(src && fs.existsSync(path.join(src, 'merge.json')));
    const hasRep = Boolean(src && (fs.existsSync(path.join(src, 'code-report.json')) || fs.existsSync(path.join(src, 'code-report.md'))));
    if (!hasMerge || !hasRep) missing.push({ item: 'predecessor', file: `predecessors/${key}`, reason: `in-package blocker ${key} requires merge.json and code-report.json|md` });
  }
  if (missing.length) return { ok: false, code: 'missing-inputs', issue, out, approvalCommentId: selected?.id ?? null, files: [], missing, notes };
  // Stage short-package snapshot in a temp dir, run exact dispatch gates, and copy to --out only on pass.
  const p = targetProject.norm;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prep-stage-'));
  const verifyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prep-verify-'));
  try {
    writeText(path.join(stage, `issue-${issue}.md`), targetIssue.norm.description);
    atomicJson(path.join(stage, 'issue-context.json'), { issueId: targetIssue.norm.uuid, issueKey: issue, projectId: p.uuid, blockedBy, ...(explicitMembers ? { packageIssues: explicitMembers } : {}) });
    atomicJson(path.join(stage, 'idea/project.json'), { id: p.uuid, createdAt: p.createdAt, status: p.statusName, body: pBody, language, ...(p.key ? { key: p.key } : {}), ...(p.url ? { url: p.url } : {}) });
    atomicJson(path.join(stage, 'idea/idea-records.json'), { complete: true, comments });
    writeText(path.join(stage, 'approval.md'), selected.body);
    atomicJson(path.join(stage, 'approval.json'), { commentId: selected.id, createdAt: selected.createdAt, bodySha256: sha256(selected.body) });
    written.push(`issue-${issue}.md`, 'issue-context.json', 'idea/project.json', 'idea/idea-records.json', 'approval.md', 'approval.json');
    for (const key of blockedBy.filter(inMembers)) {
      const src = predecessorDir(predecessorsRoot, key), dst = path.join(stage, 'predecessors', key);
      fs.mkdirSync(dst, { recursive: true });
      for (const n of ['merge.json', 'code-report.json', 'code-report.md']) if (fs.existsSync(path.join(src, n))) { fs.copyFileSync(path.join(src, n), path.join(dst, n)); written.push(`predecessors/${key}/${n}`); }
    }
    const ideaVerdict = dispatchIdea(stage, cfg, issue);
    const resVerdict = checkResearchSnapshot(stage, cfg, ideaVerdict);
    if (!resVerdict.ok) return { ok: false, code: resVerdict.code, gate: 'research-gate', issue, out, approvalCommentId: selected.id, files: [], missing, notes };
    copyChainSnapshot(stage, verifyTmp, issue, selected.body, repo ?? process.cwd(), base ?? 'HEAD', ghJson ? { ghJson } : {});
    fs.mkdirSync(out, { recursive: true });
    fs.cpSync(stage, out, { recursive: true });
  } catch (err) {
    const code = /idea-gate: fail: ([^\s]+)/.exec(err.message)?.[1] ?? 'gate-failed';
    return { ok: false, code, error: err.message, issue, out, approvalCommentId: selected.id, files: [], missing, notes };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(verifyTmp, { recursive: true, force: true });
  }
  return { ok: true, mode: 'short', issue, out, approvalCommentId: selected.id, files: written, missing: [], notes };
}

function parseCli(argv) {
  const opts = { inputs: [] };
  const map = { '--issue': 'issue', '--out': 'out', '--approval-comment': 'approvalComment', '--config': 'config',
    '--in': 'inDir', '--predecessors-root': 'predecessorsRoot', '--package-issues': 'packageIssues', '--repo': 'repo', '--base': 'base' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help') return { help: true };
    if (a === '--input' && argv[i + 1]) { opts.inputs.push(argv[++i]); continue; }
    if (map[a] && argv[i + 1] && !argv[i + 1].startsWith('--')) { opts[map[a]] = argv[++i]; continue; }
    throw new Error(`unknown or incomplete flag: ${a}`);
  }
  if (typeof opts.packageIssues === 'string') opts.packageIssues = opts.packageIssues.split(',').map(s => s.trim()).filter(Boolean);
  return opts;
}

if (isMain(import.meta.url)) {
  try {
    const opts = parseCli(process.argv.slice(2));
    if (opts.help) { console.log('Usage: prepare-snapshot.mjs --issue KEY --out DIR --approval-comment ID [--config FILE] [--input FILE ...] [--in DIR] [--predecessors-root DIR] [--package-issues K1,K2] [--repo DIR] [--base REF]'); process.exit(0); }
    const result = prepareSnapshot(opts);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) { console.error(`prepare-snapshot: ${error.message}`); process.exitCode = 1; }
}
