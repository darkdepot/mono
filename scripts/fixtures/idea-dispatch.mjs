import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkIdea, isDirectIdeaApproval, readSnapshotReferences, IDEA_GATE_DEFAULT_SINCE } from '../idea-gate.mjs';
import { canonical, digest, readJson, sha256File } from '../runtime.mjs';

const source = fileURLToPath(new URL('./idea-gate/project/', import.meta.url));
export const ideaProjectId = '59c079b6-fc26-40a6-ba19-9467674fa637';
export const hash = value => createHash('sha256').update(value).digest('hex');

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
  return {
    path: directory, projectId: result.projectId, recordId: result.recordId, fingerprint: result.fingerprint,
    digest: result.digest, artifactDigest: ideaArtifactDigest(directory), verdict: result.code,
  };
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

export function ideaDispatchFixture(directory, issueKey = 'MONO-999', change = () => {}) {
  const json = name => JSON.parse(fs.readFileSync(path.join(source, name), 'utf8'));
  const input = { project: json('idea/project.json'), records: json('idea/idea-records.json'),
    approval: json('approval.json'), context: { ...json('issue-context.json'), issueKey },
    body: 'approval_status=approved\nApproved package and start; current project Delivery.' };
  change(input);
  input.approval.bodySha256 = hash(input.body);
  const comment = input.records.comments.find(value => value.id === input.approval.commentId);
  if (comment) Object.assign(comment, { createdAt: input.approval.createdAt, body: input.body });
  fs.mkdirSync(path.join(directory, 'idea'), { recursive: true });
  for (const [name, value] of Object.entries({ 'idea/project.json': input.project, 'idea/idea-records.json': input.records,
    'approval.json': input.approval, 'issue-context.json': input.context }))
    fs.writeFileSync(path.join(directory, name), JSON.stringify(value, null, 2) + '\n');
  fs.writeFileSync(path.join(directory, 'approval.md'), input.body);
  return input;
}

export function ideaAttemptFixture(directory, issueKey = 'MONO-999') {
  const input = ideaDispatchFixture(directory, issueKey);
  const config = JSON.parse(fs.readFileSync(path.join(source, 'config.json'), 'utf8'));
  const result = dispatchIdea(directory, config, issueKey);
  fs.writeFileSync(path.join(directory, 'idea/gate-config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(directory, 'idea/selected-record.json'),
    JSON.stringify(input.records.comments.find(comment => comment.id === result.recordId) ?? null));
  return ideaBinding(directory, result);
}
