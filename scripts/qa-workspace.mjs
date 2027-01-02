import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, ensureNoIndexMarker, findMonoStateRoot, isOwnedCanonicalDir, isSameOrAncestorPath, requireWorkingGit, resolvedLocation } from './runtime.mjs';
import { checkBusy, measureTree, readBusySnapshot } from './cleanup.mjs';
import { currentName } from './mono-home.mjs';
import { withTaskMutex } from './qa-mutex.mjs';

const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/, HEAD_RE = /^[a-f0-9]{40}$/, COPY_NAME_RE = /^[a-z0-9-]+$/;
const RUN_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const WORKSPACE_FILE_RE = /^workspace-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
export const QA_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SCOPES = ['task', 'project'], MODES = ['ship', 'given-version', 'main-final'];

const need = (ok, message) => { if (!ok) throw new Error(message); };
const oneLine = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeUnlink = file => { try { fs.unlinkSync(file); return null; } catch (e) { return e?.code === 'ENOENT' ? null : oneLine(e); } };
const qaStateRoot = realRoot => findMonoStateRoot(realRoot) ?? realRoot;
const qaPassFolder = (root, issue, head) => path.join(path.resolve(root), 'qa', issue, head);

export function hostGit(cwd, args, temp) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, temp ? { TMPDIR: temp, TMP: temp, TEMP: temp } : {}, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1',
  });
  const res = spawnSync(requireWorkingGit(env, { cwd }), ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=Mono QA', '-c', 'user.email=qa@mono.invalid', ...args],
  { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  need(res.status === 0, `git ${args[0]}: ${res.error?.code ?? res.stderr.trim()}`);
  return res.stdout.trim();
}

export function makeQaCopy({ repo, copy, expected, temp, version }) {
  const { head, base, mode } = expected;
  const target = version ?? head;
  const shipMerge = version === undefined && mode === 'ship' && HEAD_RE.test(base ?? '');
  if (version !== undefined) {
    need(HEAD_RE.test(version), 'version must be a full 40-char commit SHA');
    if (mode === 'given-version') hostGit(repo, ['merge-base', '--is-ancestor', version, head], temp);
  }
  fs.mkdirSync(copy);
  try {
    const git = (...args) => hostGit(copy, args, temp);
    git('init', '--template=');
    git('fetch', '--no-tags', '--', repo, ...(shipMerge && base !== head ? [base, head] : [target]));
    git('checkout', '--detach', shipMerge ? base : target);
    if (shipMerge) git('merge', '--no-edit', '--', head);
    const checkedHead = git('rev-parse', 'HEAD');
    if (version !== undefined) need(checkedHead === version, 'QA copy HEAD differs from requested version');
    else if (shipMerge) { git('merge-base', '--is-ancestor', base, checkedHead); git('merge-base', '--is-ancestor', head, checkedHead); }
    else need(checkedHead === head, 'QA copy HEAD differs from requested head');
    need(git('remote', '-v') === '', 'QA copy has a remote');
    if (version !== undefined || !shipMerge) {
      const history = (...args) => git('rev-list', ...args).split('\n').sort();
      need(isDeepStrictEqual(history('--all', '--reflog'), history(target)), 'QA copy contains history beyond the allowed version');
    }
    return checkedHead;
  } catch (error) { try { fs.rmSync(copy, { recursive: true, force: true }); } catch {} throw error; }
}

export function workspaceRecordFile(root, issue, head, launchId) {
  need(typeof launchId === 'string' && RUN_ID_RE.test(launchId), 'QA workspace: valid launchId required');
  return path.join(qaPassFolder(root, issue, head), `workspace-${launchId}.json`);
}

// Only a folder Mono names itself can be deleted: <KEY>-XXXXXX in the container.
function foreignReason(target, realRoot, issue) {
  const name = path.basename(target), container = resolvedLocation(path.join(qaStateRoot(realRoot), 'qa-copies.noindex'));
  const ours = path.dirname(target) === container && name.startsWith(`${issue}-`) && /^[A-Za-z0-9]{6}$/.test(name.slice(issue.length + 1));
  return ours && !isSameOrAncestorPath(target, realRoot) ? null : 'path is not a QA workspace created by Mono';
}

function validateRecord(file, { realRoot, issue, head, scope, launchId }) {
  const st = safeLstat(file);
  if (!st) return { status: 'missing' };
  if (st.isSymbolicLink() || !st.isFile()) return { status: 'invalid', reason: 'workspace record is not a regular file' };
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { status: 'invalid', reason: 'unreadable workspace record' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'invalid', reason: 'invalid workspace record' };
  const target = currentName(data.path);
  if (typeof target !== 'string' || !path.isAbsolute(target)) return { status: 'invalid', path: typeof target === 'string' ? target : null, reason: 'invalid workspace path' };
  if (data.issue !== issue || data.head !== head || data.launchId !== launchId || !SCOPES.includes(data.scope) || (scope !== undefined && data.scope !== scope))
    return { status: 'invalid', path: target, reason: 'workspace record fields do not match file location' };
  const bad = foreignReason(target, realRoot, issue);
  if (bad) return { status: 'invalid', path: target, reason: bad };
  return resolvedLocation(target) === target ? { status: 'ok', path: target, data } : { status: 'invalid', path: target, reason: 'non-canonical workspace path' };
}

export function recordQaWorkspace({ root, issue, head, scope = 'task', launchId, workspace }) {
  need(SCOPES.includes(scope) && typeof workspace === 'string' && path.isAbsolute(workspace) && isOwnedCanonicalDir(workspace), 'QA workspace: owned canonical directory required');
  const realRoot = fs.realpathSync(root), bad = foreignReason(workspace, realRoot, issue);
  need(!bad, `QA workspace: ${bad}`);
  const file = workspaceRecordFile(realRoot, issue, head, launchId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, { path: workspace, issue, head, scope, launchId });
  return file;
}

export function ensureQaWorkspace({ root, issue, head, scope = 'task', launchId = randomUUID() }) {
  need(SCOPES.includes(scope) && KEY_RE.test(issue ?? '') && HEAD_RE.test(head ?? ''), 'QA workspace: valid scope, issue and head required');
  fs.mkdirSync(path.resolve(root), { recursive: true });
  const realRoot = fs.realpathSync(root), file = workspaceRecordFile(realRoot, issue, head, launchId);
  return withTaskMutex(realRoot, issue, () => {
    const existing = validateRecord(file, { realRoot, issue, head, scope, launchId });
    if (existing.status === 'invalid') throw new Error(`QA workspace: ${existing.reason}`);
    if (existing.status === 'ok') {
      if (isOwnedCanonicalDir(existing.path)) return existing.path;
      need(!safeLstat(existing.path), 'QA workspace: recorded path is not an owned canonical directory');
    }
    const stateRoot = qaStateRoot(realRoot), container = path.join(stateRoot, 'qa-copies.noindex');
    if (findMonoStateRoot(realRoot)) ensureNoIndexMarker(stateRoot);
    fs.mkdirSync(container, { recursive: true, mode: 0o700 });
    const created = fs.mkdtempSync(path.join(fs.realpathSync(container), `${issue}-`));
    fs.chmodSync(created, 0o700);
    const workspace = fs.realpathSync(created);
    try { recordQaWorkspace({ root: realRoot, issue, head, scope, launchId, workspace }); }
    catch (error) { try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {} throw error; }
    return workspace;
  });
}

export function createQaCopy({ root, issue, head, base, mode, scope = 'task', launchId, repo, name = 'copy', version }) {
  need(SCOPES.includes(scope) && KEY_RE.test(issue ?? '') && HEAD_RE.test(head ?? ''), 'QA copy: valid issue, head and scope required');
  need(typeof name === 'string' && COPY_NAME_RE.test(name), 'QA copy: valid --name [a-z0-9-]+ required');
  need(typeof repo === 'string' && repo.length > 0 && fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory(), 'QA copy: --source must be a directory');
  fs.mkdirSync(path.resolve(root), { recursive: true });
  const realRoot = fs.realpathSync(root), realRepo = fs.realpathSync(repo);
  const runId = launchId ?? randomUUID();
  need(RUN_ID_RE.test(runId), 'QA copy: valid --launch-id UUID required');
  const dir = qaPassFolder(realRoot, issue, head);
  let effectiveMode = mode, effectiveBase = base;
  if (effectiveMode === undefined) effectiveMode = HEAD_RE.test(effectiveBase ?? '') ? 'ship' : 'given-version';
  need(MODES.includes(effectiveMode), 'QA copy: --mode must be ship, given-version or main-final');
  if (effectiveMode === 'ship' && version === undefined) {
    need(HEAD_RE.test(effectiveBase ?? ''), 'QA copy: --base full 40-char SHA required for ship mode');
  }
  if (effectiveBase !== undefined) need(HEAD_RE.test(effectiveBase), 'QA copy: --base must be a full 40-char SHA');
  if (version !== undefined) {
    need(HEAD_RE.test(version), 'QA copy: --version must be a full 40-char SHA');
    if (effectiveMode === 'given-version') hostGit(realRepo, ['merge-base', '--is-ancestor', version, head]);
  }
  const workspace = ensureQaWorkspace({ root: realRoot, issue, head, scope, launchId: runId });
  const copy = path.join(workspace, name);
  const evidence = path.join(dir, `copy-${runId}-${name}.json`);
  const free = () => need(!safeLstat(copy), `QA copy: ${name} already exists`);
  free();
  const partial = path.join(workspace, `.${name}-${randomUUID()}`);
  const checkedHead = makeQaCopy({ repo: realRepo, copy: partial, expected: { head, base: effectiveBase, mode: effectiveMode }, version });
  try {
    withTaskMutex(realRoot, issue, () => {
      free();
      fs.mkdirSync(dir, { recursive: true });
      atomicJson(evidence, {
        launchId: runId, issue, head, scope, name, mode: effectiveMode,
        ...(effectiveBase ? { base: effectiveBase } : {}),
        ...(version !== undefined ? { version } : {}),
        checkedHead, remotes: [],
        history: { ok: true, isolated: version !== undefined || effectiveMode !== 'ship', target: version ?? head },
      });
      fs.renameSync(partial, copy);
    });
  } catch (error) { try { fs.rmSync(partial, { recursive: true, force: true }); } catch {} throw error; }
  try { sweepExpiredQaWorkspaces({ root: realRoot }); } catch {}
  return { workspace, copy, checkedHead, evidence, launchId: runId };
}

const isOlderThanQaKeep = (target, nowMs = Date.now()) => {
  const st = safeLstat(target);
  return Boolean(st) && nowMs - st.mtimeMs >= QA_KEEP_MS;
};
const dirNames = dir => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };

export function sweepExpiredQaWorkspaces({ root, nowMs = Date.now(), busy } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return [];
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch { return []; }
  const qaRoot = path.join(realRoot, 'qa');
  const candidates = [];
  for (const issue of dirNames(qaRoot)) {
    if (!KEY_RE.test(issue)) continue;
    const issueDir = path.join(qaRoot, issue);
    for (const head of dirNames(issueDir)) {
      if (!HEAD_RE.test(head)) continue;
      const headDir = path.join(issueDir, head);
      for (const name of dirNames(headDir)) {
        const match = WORKSPACE_FILE_RE.exec(name);
        if (!match) continue;
        const launchId = match[1];
        const recordFile = path.join(headDir, name);
        let data;
        try { data = JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { continue; }
        const target = typeof data?.path === 'string' ? currentName(data.path) : null;
        if (target && safeLstat(target) && (!isOlderThanQaKeep(target, nowMs) || !isOlderThanQaKeep(recordFile, nowMs))) continue;
        if (!target && !isOlderThanQaKeep(recordFile, nowMs)) continue;
        candidates.push({ issue, head, scope: data?.scope, launchId });
      }
    }
  }
  if (!candidates.length) return [];
  const snapshot = busy === undefined ? readBusySnapshot() : busy;
  const rows = [];
  for (const item of candidates) {
    const row = cleanQaWorkspace({ root: realRoot, ...item, busy: snapshot });
    if (row) rows.push(row);
  }
  return rows;
}

export function cleanQaWorkspace({ root, issue, head, scope, launchId, busy } = {}) {
  const record = ({ path: targetPath = null, action, reason, files = 0, bytes = 0 }) => {
    const row = { at: new Date().toISOString(), issue: issue ?? null, attempt: null, launchId: launchId ?? null, path: targetPath, action, reason, files, bytes };
    if (typeof root === 'string' && path.isAbsolute(root) && safeLstat(root)?.isDirectory())
      try { fs.appendFileSync(path.join(root, 'cleanup.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
    return row;
  };
  const keep = (reason, extra = {}) => record({ action: 'keep', reason, ...extra });
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !KEY_RE.test(issue ?? '') || !HEAD_RE.test(head ?? '') ||
        !RUN_ID_RE.test(launchId ?? '') || (scope !== undefined && !SCOPES.includes(scope))) return keep('invalid arguments');
    const realRoot = fs.realpathSync(root), file = path.join(qaPassFolder(realRoot, issue, head), `workspace-${launchId}.json`);
    const checked = validateRecord(file, { realRoot, issue, head, scope, launchId });
    if (checked.status === 'missing') return null;
    if (checked.status === 'invalid') return keep(checked.reason, { path: checked.path ?? null });
    const target = checked.path;
    if (!safeLstat(target)) {
      const err = safeUnlink(file);
      return err ? keep(`record unlink failed: ${err}`, { path: target }) : record({ path: target, action: 'remove', reason: 'qa workspace absent; record removed' });
    }
    if (!isOwnedCanonicalDir(target)) return keep('not a real canonical directory of current user', { path: target });
    const busyCheck = checkBusy(target, busy === undefined ? readBusySnapshot() : busy, 'qa workspace');
    if (!busyCheck.ok) return keep(busyCheck.reason, { path: target });
    const stats = measureTree(target);
    if (!isOwnedCanonicalDir(target)) return keep('workspace changed before remove', { path: target });
    try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) { return keep(`remove failed: ${oneLine(e)}`, { path: target }); }
    if (safeLstat(target)) return keep('workspace still exists after remove', { path: target });
    const err = safeUnlink(file);
    return err ? keep(`record unlink failed: ${err}`, { path: target, ...stats }) : record({ path: target, action: 'remove', reason: 'qa workspace', ...stats });
  } catch (error) { return keep(`error: ${oneLine(error)}`); }
}
