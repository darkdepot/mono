import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { designArtifactNames, designArtifactFingerprint } from '../design-artifacts.mjs';
import { withTaskMutex } from '../qa-mutex.mjs';
import { atomicJson, readJson } from '../runtime.mjs';
import { section } from './snapshot.mjs';

export function copyDesignSnapshot(source, target, issue, body, config, projectId) {
  const readFirst = section(body, 'Прочитать сначала');
  const manifest = path.join(source, 'design.json');
  if (!fs.existsSync(manifest)) {
    if (readFirst.includes('Дизайн: запись mono-design ')) throw new Error('UI task design snapshot is missing');
    return null;
  }
  const input = readJson(manifest);
  if (input.issue !== issue || typeof input.recordId !== 'string' || !input.recordId ||
      !/^[a-f0-9]{64}$/.test(input.images ?? '') || typeof input.dump !== 'string' || !input.dump ||
      !readFirst.includes(`Дизайн: запись mono-design ${input.recordId},`) || !readFirst.includes(input.images))
    throw new Error('UI task does not bind the supplied design snapshot');
  const dump = path.resolve(source, input.dump);
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('../idea-gate.mjs', import.meta.url)),
    'design', '--mode', 'fresh', '--dump', dump, '--config', config], { encoding: 'utf8' });
  const checked = JSON.parse(output.trim().split('\n').at(-1));
  if (!checked.ok || checked.code !== 'pass' || checked.recordId !== input.recordId)
    throw new Error('UI task design record is not the current approved record');
  // The host names the task that owns the approved design's journal. Project work still requires the same project.
  const polishOf = /^[A-Z][A-Z0-9]*-\d+$/.test(input.polishOf ?? '') && input.polishOf !== issue;
  if (projectId == null ? !polishOf : checked.projectId !== projectId)
    throw new Error('UI task and design record belong to different Projects');
  const names = designArtifactNames(checked.directory);
  const prepared = fs.mkdtempSync(path.join(target, 'design-'));
  try {
    for (const name of names) fs.copyFileSync(path.join(checked.directory, name), path.join(prepared, name));
    const images = designArtifactFingerprint(prepared, names);
    if (images !== input.images) throw new Error('UI task approved design files changed or do not match its version');
    const result = { issue, recordId: checked.recordId, projectId: checked.projectId, images, tool: checked.tool, ...(polishOf ? { polishOf: input.polishOf } : {}),
      dump: 'design-input', directory: 'design', files: names };
    const savedDump = path.join(target, result.dump);
    fs.mkdirSync(savedDump);
    for (const name of ['project.json', 'prd.json', ...fs.readdirSync(dump)
      .filter(name => /^comments-[1-9][0-9]*(?:\.request)?\.json$/.test(name))])
      fs.copyFileSync(path.join(dump, name), path.join(savedDump, name));
    fs.renameSync(prepared, path.join(target, 'design'));
    atomicJson(path.join(target, 'design.json'), result);
    return result;
  } finally { fs.rmSync(prepared, { recursive: true, force: true }); }
}

// MONO-1480: direct-session design snapshot under <root>/qa/<KEY>/design-snapshot/ reusing copyDesignSnapshot
// without creating dispatch pins or workers.json.
export function prepareDirectDesignSnapshot({ root, issue, config, issueFile, dump, projectId = null, polishOf }) {
  if (!path.isAbsolute(root ?? '')) throw new Error('design-snapshot: absolute --root required');
  if (!/^[A-Z][A-Z0-9]*-\d+$/u.test(issue ?? '')) throw new Error('design-snapshot: valid --issue KEY required');
  if (!config || !issueFile || !dump) throw new Error('design-snapshot: --config, --issue-file and --dump required');
  if (projectId == null && !polishOf) throw new Error('design-snapshot: --project-id or --polish-of required');
  const resolvedRoot = path.resolve(root);
  const body = fs.readFileSync(path.resolve(issueFile), 'utf8');
  const readFirst = section(body, 'Прочитать сначала');
  const designLine = readFirst.split('\n').find(row => row.includes('Дизайн: запись mono-design ')) ?? '';
  const recordId = /Дизайн: запись mono-design ([^,\s]+),/.exec(designLine)?.[1] ?? '';
  const images = /\b([a-f0-9]{64})\b/.exec(designLine)?.[1] ?? '';
  if (!recordId || !images) throw new Error('UI task does not bind an approved design record');
  const resolvedDump = path.resolve(dump);
  const resolvedConfig = path.resolve(config);
  return withTaskMutex(resolvedRoot, issue, () => {
    let cur = resolvedRoot;
    for (const seg of ['qa', issue, 'design-snapshot']) {
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`design-snapshot: symlink in path: ${cur}`);
    }
    const taskQaDir = path.join(resolvedRoot, 'qa', issue);
    fs.mkdirSync(taskQaDir, { recursive: true });
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-direct-design-src-'));
    const staged = fs.mkdtempSync(path.join(taskQaDir, '.design-snapshot-'));
    const target = path.join(taskQaDir, 'design-snapshot');
    try {
      atomicJson(path.join(source, 'design.json'), {
        issue, recordId, images, dump: resolvedDump, ...(polishOf ? { polishOf } : {}),
      });
      const result = copyDesignSnapshot(source, staged, issue, body, resolvedConfig, projectId ?? null);
      if (!result) throw new Error('UI task design snapshot is missing');
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(staged, target);
      return {
        ...result,
        manifest: path.join(target, 'design.json'),
        directory: path.join(target, 'design'),
      };
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(staged, { recursive: true, force: true });
    }
  });
}
