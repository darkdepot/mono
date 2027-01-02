import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { currentProduct, monoHome, productFolder } from './mono-home.mjs';
import {
  extractCommentsPayload,
  isAnyUuid,
  normalizeDocumentEntity,
  normalizeProjectEntity,
  unwrapSingleEntity,
} from './linear-tools.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isoDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value);
};
const designHome = (home = os.homedir()) => path.join(monoHome(home), 'design');

export function designArtifactNames(directory) {
  const names = fs.readdirSync(directory).filter(name => name.endsWith('.png') || name.endsWith('.json')).sort();
  const pngs = names.filter(name => name.endsWith('.png'));
  const hasComposition = names.length > pngs.length;
  const pattern = hasComposition
    ? /^[0-9]{2}-(?:[A-Za-z0-9]+-)+[A-Za-z0-9]+\.(?:png|json)$/
    : /^[0-9]{2}-[A-Za-z0-9-]+\.png$/;
  if (!pngs.length || names.some(name => !pattern.test(name) || !fs.lstatSync(path.join(directory, name)).isFile()))
    throw new Error('approved design files are missing or named incorrectly');
  if (hasComposition) {
    const files = new Set(names);
    if (pngs.some(name => !files.has(name.replace(/\.png$/, '.json'))))
      throw new Error('an approved PNG is missing its composition');
  }
  return names;
}

export function designArtifactFingerprint(directory, names) {
  return sha256(names.map(name => `${sha256(fs.readFileSync(path.join(directory, name)))}  ${name}\n`).join(''));
}

export function designProductDirectory(config, repository, designRoot = designHome()) {
  if (typeof config?.projectName !== 'string' || !config.projectName.trim() || !repository)
    throw new Error('bad-record: projectName and repository required');
  const slug = config.projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!slug) throw new Error('bad-record: projectName slug is empty');
  const first = productFolder(designRoot, currentProduct(slug));
  for (let n = 1; ; n++) {
    const directory = first + (n === 1 ? '' : `-${n}`);
    const memory = path.join(directory, 'memory.md');
    if (!fs.existsSync(memory)) return directory;
    if (fs.readFileSync(memory, 'utf8').split(/\r?\n/)[0] === `Репозиторий: ${repository}`) return directory;
  }
}

function fencedBlocks(markdown) {
  const out = [];
  let fence = null;
  for (const raw of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (match && match[1][0] === fence.char && match[1].length >= fence.len && /^[ \t]*$/.test(match[2])) {
        out.push({ info: fence.info, content: fence.lines.join('\n') });
        fence = null;
      } else {
        fence.lines.push(raw);
      }
      continue;
    }
    if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
      fence = { char: match[1][0], len: match[1].length, info: match[2].trim(), lines: [] };
    }
  }
  return out;
}

function latestApproval(comments, marker, required, optional = []) {
  const prefix = marker.slice(0, marker.indexOf(':') + 1);
  const candidates = comments.map(comment => {
    const blocks = fencedBlocks(comment.body);
    const records = blocks.flatMap(block => block.info === 'mono-tech-page' ? []
      : block.content.split(/\r?\n/).map(line => line.trim())
        .filter(line => line.startsWith(prefix)).map(line => ({ line, info: block.info })));
    return { comment, records };
  }).filter(c => c.records.length)
    .sort((a, b) => isoDate(b.comment.createdAt) - isoDate(a.comment.createdAt));
  if (!candidates.length) return null;
  if (candidates.length > 1 && isoDate(candidates[0].comment.createdAt) === isoDate(candidates[1].comment.createdAt))
    throw new Error('bad-record: duplicate approval timestamp');
  const { comment, records } = candidates[0];
  if (records.length !== 1 || records[0].info !== 'text' || !records[0].line.startsWith(marker + ' '))
    throw new Error('bad-record: malformed approval block');
  const fields = {};
  for (const token of records[0].line.slice(marker.length + 1).split(' ')) {
    const match = token.match(/^([^=]+)=(.+)$/);
    if (!match || Object.hasOwn(fields, match[1]) || ![...required, ...optional].includes(match[1]))
      throw new Error('bad-record: unexpected approval field');
    fields[match[1]] = match[2];
  }
  if (required.some(key => !Object.hasOwn(fields, key)) || !['owner', 'orchestrator', 'idea'].includes(fields.by))
    throw new Error('bad-record: missing required approval field');
  return { comment, fields };
}

function figmaPage(text) {
  let url;
  try { url = new URL(text); } catch { return false; }
  const ids = url.searchParams.getAll('node-id');
  return url.protocol === 'https:' && ['www.figma.com', 'figma.com'].includes(url.hostname) &&
    url.href.startsWith(`${url.origin}/design/`) && text.startsWith(`${url.origin}${url.pathname}`) &&
    /^\/design\/[A-Za-z0-9]+(\/[^/]+)?$/.test(url.pathname) && ids.length === 1 && /^\d+-\d+$/.test(ids[0]);
}

export function latestDesignApproval(comments) {
  const approval = latestApproval(comments, 'mono-design: approved',
    ['project', 'prd', 'prd-updatedAt', 'images', 'next', 'by'], ['paper', 'canvas', 'tool', 'idea']);
  if (!approval) return null;
  const d = approval.fields;
  if (Object.hasOwn(d, 'paper')) {
    if (Object.hasOwn(d, 'canvas') || Object.hasOwn(d, 'tool')) throw new Error('bad-record: mixed paper and canvas');
    d.canvas = d.paper;
    d.tool = 'paper';
    delete d.paper;
  } else if (!Object.hasOwn(d, 'canvas') || !Object.hasOwn(d, 'tool')) {
    throw new Error('bad-record: canvas and tool required');
  }
  if (!isAnyUuid(d.project) || !isAnyUuid(d.prd) || !Number.isFinite(isoDate(d['prd-updatedAt'])) ||
      !/^[a-f0-9]{64}$/.test(d.images) || !['tech-evaluation', 'handoff'].includes(d.next) ||
      !/^https:\/\/[^\s]+$/.test(d.canvas) || !['paper', 'wonder', 'figma', 'page'].includes(d.tool)) {
    throw new Error('bad-record: invalid design approval fields');
  }
  if (d.tool === 'figma' && !figmaPage(d.canvas)) throw new Error('bad-record: invalid figma canvas URL');
  return approval;
}

export function readDumpComments(dumpDir) {
  const names = fs.readdirSync(dumpDir)
    .filter(name => /^comments-([1-9][0-9]*)\.json$/.test(name))
    .sort((a, b) => Number(a.slice(9, -5)) - Number(b.slice(9, -5)));
  const seen = new Set();
  const comments = [];
  for (const name of names) {
    const raw = JSON.parse(fs.readFileSync(path.join(dumpDir, name), 'utf8'));
    const extracted = extractCommentsPayload(raw);
    const items = extracted?.items ?? (Array.isArray(raw?.comments) ? raw.comments : []);
    for (const item of items) {
      if (!item || typeof item !== 'object' || item.trashed === true) continue;
      if (item.id && seen.has(item.id)) continue;
      if (item.id) seen.add(item.id);
      comments.push(item);
    }
  }
  return comments;
}

export function checkDesignDump(dumpDir, config, repository, designDir = null) {
  let projectId = null;
  try {
    const rawProject = JSON.parse(fs.readFileSync(path.join(dumpDir, 'project.json'), 'utf8'));
    const project = normalizeProjectEntity(unwrapSingleEntity(rawProject, 'Project') ?? rawProject);
    projectId = project?.uuid ?? null;
    if (!project || project.trashed || !isAnyUuid(projectId))
      return { ok: false, code: 'bad-record', projectId };
    const comments = readDumpComments(dumpDir);
    const design = latestDesignApproval(comments);
    if (!design) return { ok: false, code: 'no-record', projectId };
    const d = design.fields;
    if (d.project !== projectId) return { ok: false, code: 'bad-record', projectId, recordId: design.comment.id };
    const prdApproval = latestApproval(comments, 'mono-prd: approved',
      ['project', 'document', 'updatedAt', 'by'], ['next', 'design', 'idea']);
    const rawPrd = JSON.parse(fs.readFileSync(path.join(dumpDir, 'prd.json'), 'utf8'));
    const prd = normalizeDocumentEntity(unwrapSingleEntity(rawPrd, 'Document') ?? rawPrd);
    if (!prd || prd.trashed || !isAnyUuid(prd.id) || (prd.projectId && prd.projectId !== projectId) || !prd.updatedAt)
      return { ok: false, code: 'bad-record', projectId, recordId: design.comment.id };
    if (d.prd !== prd.id || d['prd-updatedAt'] !== prd.updatedAt ||
        (prdApproval && (prdApproval.fields.project !== projectId || prdApproval.fields.document !== prd.id ||
          prdApproval.fields.updatedAt !== prd.updatedAt || isoDate(design.comment.createdAt) <= isoDate(prdApproval.comment.createdAt)))) {
      return { ok: false, code: 'stale-prd', projectId, recordId: design.comment.id };
    }
    if (designDir !== null && (typeof designDir !== 'string' || !path.isAbsolute(designDir)))
      return { ok: false, code: 'bad-record', projectId, recordId: design.comment.id };
    const designRoot = designDir !== null ? path.resolve(designDir) : designHome();
    const stopAt = designDir !== null ? path.dirname(designRoot) : path.dirname(path.dirname(designRoot));
    const directory = path.join(designProductDirectory(config, repository, designRoot), 'approved', projectId, d.images.slice(0, 12));
    let images;
    try {
      for (let entry = directory; entry !== stopAt; entry = path.dirname(entry)) {
        if (fs.lstatSync(entry).isSymbolicLink()) throw new Error('symlink');
        if (entry === path.dirname(entry)) break;
      }
      images = designArtifactFingerprint(directory, designArtifactNames(directory));
    } catch {
      const detail = fs.existsSync(directory) ? 'архив изменился' : 'архива нет';
      return { ok: false, code: 'stale-images', detail, projectId, recordId: design.comment.id };
    }
    const code = images === d.images ? 'pass' : 'stale-images';
    return { ok: code === 'pass', code, ...(code === 'pass' ? {} : { detail: 'архив изменился' }), projectId, recordId: design.comment.id, directory, tool: d.tool };
  } catch (error) {
    return { ok: false, code: 'bad-record', detail: error.message, projectId };
  }
}
