import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, ensureNoIndexMarker, findMonoStateRoot, isOwnedCanonicalDir, isSameOrAncestorPath, requireWorkingGit, resolvedLocation } from './runtime.mjs';
import { checkBusy, measureTree, readBusySnapshot } from './cleanup.mjs';
import { currentName } from './mono-home.mjs';
import { withTaskMutex } from './qa-mutex.mjs';
import { sweepSessionTempDirs } from './session-temp.mjs';

const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/, HEAD_RE = /^[a-f0-9]{40}$/, COPY_NAME_RE = /^[a-z0-9-]+$/;
const RUN_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const WORKSPACE_MARKER_FILE = '.mono-qa-workspace';
export const WORKSPACE_FILE_RE = /^workspace-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const SCOPES = ['task', 'project'], MODES = ['ship', 'given-version', 'main-final'];

const need = (ok, message) => { if (!ok) throw new Error(message); };
const oneLine = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeUnlink = file => { try { fs.unlinkSync(file); return null; } catch (e) { return e?.code === 'ENOENT' ? null : oneLine(e); } };
const qaStateRoot = realRoot => findMonoStateRoot(realRoot) ?? realRoot;
const qaPassFolder = (root, issue, head) => path.join(path.resolve(root), 'qa', issue, head);
const hasEntry = target => {
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined; }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
};
const isPathAbsent = target => {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return false;
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) === undefined; }
  catch (error) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'; }
};
const readDirSorted = dir => {
  try { return fs.readdirSync(dir).sort(); }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
};
const appendCleanupLog = (root, row) => {
  if (typeof root === 'string' && path.isAbsolute(root) && safeLstat(root)?.isDirectory()) {
    try { fs.appendFileSync(path.join(root, 'cleanup.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
  }
  return row;
};
const ensureWorkspaceSubdirs = workspace => {
  const dirs = {};
  for (const name of ['tmp', 'home']) {
    const dir = path.join(workspace, name);
    if (!hasEntry(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    need(isOwnedCanonicalDir(dir), `QA workspace: ${name} is not an owned canonical directory`);
    fs.chmodSync(dir, 0o700);
    dirs[name] = dir;
  }
  return dirs;
};

const isEmptyDir = dir => { try { return fs.readdirSync(dir).length === 0; } catch { return false; } };

function removeWorkspaceDir(target) {
  for (const entry of fs.readdirSync(target)) {
    if (entry === WORKSPACE_MARKER_FILE) continue;
    fs.rmSync(path.join(target, entry), { recursive: true, force: true });
  }
  const markerFile = path.join(target, WORKSPACE_MARKER_FILE);
  if (hasEntry(markerFile)) fs.unlinkSync(markerFile);
  fs.rmdirSync(target);
}

function readWorkspaceMarker(target) {
  const markerFile = path.join(target, WORKSPACE_MARKER_FILE);
  const st = safeLstat(markerFile);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
  try {
    const value = fs.readFileSync(markerFile, 'utf8').trim();
    return RUN_ID_RE.test(value) ? value : null;
  } catch { return null; }
}

function writeWorkspaceMarker(workspace, marker = randomUUID()) {
  need(typeof marker === 'string' && RUN_ID_RE.test(marker), 'QA workspace: valid marker required');
  const markerFile = path.join(workspace, WORKSPACE_MARKER_FILE);
  const st = safeLstat(markerFile);
  need(!st || (!st.isSymbolicLink() && st.isFile()), 'QA workspace: marker path is not a regular file');
  if (st && readWorkspaceMarker(workspace) === marker) return marker;
  const tmp = `${markerFile}.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, `${marker}\n`, { mode: 0o600 });
  fs.renameSync(tmp, markerFile);
  return marker;
}

function hasLegacyMonoProof(realRoot, target, { issue, head, launchId }) {
  const passDir = qaPassFolder(realRoot, issue, head);
  const prefix = `copy-${launchId}-`;
  for (const name of readDirSorted(passDir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    let ev;
    try { ev = JSON.parse(fs.readFileSync(path.join(passDir, name), 'utf8')); } catch { continue; }
    if (!ev || ev.launchId !== launchId || ev.issue !== issue || ev.head !== head ||
        typeof ev.name !== 'string' || !COPY_NAME_RE.test(ev.name) || !HEAD_RE.test(ev.checkedHead ?? '')) continue;
    const copyDir = path.join(target, ev.name);
    if (!isOwnedCanonicalDir(copyDir)) continue;
    const gitDir = safeLstat(path.join(copyDir, '.git'));
    if (!gitDir || gitDir.isSymbolicLink() || !gitDir.isDirectory()) continue;
    try {
      if (hostGit(copyDir, ['rev-parse', 'HEAD']) === ev.checkedHead && hostGit(copyDir, ['remote', '-v']) === '') return true;
    } catch {}
  }
  return false;
}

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
  if (data.marker !== undefined && (typeof data.marker !== 'string' || !RUN_ID_RE.test(data.marker)))
    return { status: 'invalid', path: target, reason: 'invalid workspace marker' };
  const bad = foreignReason(target, realRoot, issue);
  if (bad) return { status: 'invalid', path: target, reason: bad };
  return resolvedLocation(target) === target ? { status: 'ok', path: target, data } : { status: 'invalid', path: target, reason: 'non-canonical workspace path' };
}

function gitCheckoutInfo(dir) {
  if (typeof dir !== 'string' || !dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  try {
    const out = hostGit(dir, ['rev-parse', '--show-toplevel', '--git-common-dir']);
    const [top, common] = out.split(/\r?\n/);
    if (!top || !common) return null;
    return { top: fs.realpathSync(top), common: fs.realpathSync(path.resolve(dir, common)) };
  } catch { return null; }
}

function gitCommonDir(dir) {
  if (typeof dir !== 'string' || !dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  try {
    const common = hostGit(dir, ['rev-parse', '--git-common-dir']);
    return common ? fs.realpathSync(path.resolve(dir, common)) : null;
  } catch { return null; }
}

function gitOriginUrl(dir) {
  try {
    const raw = hostGit(dir, ['config', '--get', 'remote.origin.url']);
    return raw ? raw.trim().replace(/\/+$/, '').replace(/\.git$/, '') : null;
  } catch { return null; }
}

function resolveCallerCheckout(cwd, realRepo) {
  const cwdInfo = cwd ? gitCheckoutInfo(cwd) : null;
  if (!cwdInfo) return null;
  const repoCommon = gitCheckoutInfo(realRepo)?.common ?? gitCommonDir(realRepo);
  if (repoCommon && cwdInfo.common === repoCommon) return cwdInfo.top;
  const cwdOrigin = gitOriginUrl(cwdInfo.top), repoOrigin = gitOriginUrl(realRepo);
  if (cwdOrigin && repoOrigin && cwdOrigin === repoOrigin) return cwdInfo.top;
  return null;
}

export function recordQaWorkspace({ root, issue, head, scope = 'task', launchId, workspace, checkout, marker }) {
  need(SCOPES.includes(scope) && typeof workspace === 'string' && path.isAbsolute(workspace) && isOwnedCanonicalDir(workspace), 'QA workspace: owned canonical directory required');
  const realRoot = fs.realpathSync(root), bad = foreignReason(workspace, realRoot, issue);
  need(!bad, `QA workspace: ${bad}`);
  const value = writeWorkspaceMarker(workspace, marker ?? readWorkspaceMarker(workspace) ?? randomUUID());
  const file = workspaceRecordFile(realRoot, issue, head, launchId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, {
    path: workspace, issue, head, scope, launchId, marker: value,
    ...(typeof checkout === 'string' && path.isAbsolute(checkout) ? { checkout } : {}),
  });
  return file;
}

function verifyWorkspaceState(file, { realRoot, issue, head, scope, launchId, trigger }) {
  const checked = validateRecord(file, { realRoot, issue, head, scope, launchId });
  if (checked.status !== 'ok') return checked;
  if (trigger) {
    const byIssue = trigger.issue !== undefined && issue === trigger.issue;
    const byVanishedCheckout = typeof checked.data.checkout === 'string' &&
      path.isAbsolute(checked.data.checkout) && isPathAbsent(checked.data.checkout);
    if (!byIssue && !byVanishedCheckout) return { status: 'skip', path: checked.path, reason: 'cleanup reason no longer applies' };
  }
  const target = checked.path;
  if (!hasEntry(target)) return { status: 'absent', path: target, data: checked.data };
  if (!isOwnedCanonicalDir(target)) return { status: 'foreign', path: target, reason: 'not a real canonical directory of current user' };
  if (checked.data.marker !== undefined) {
    if (readWorkspaceMarker(target) !== checked.data.marker && !isEmptyDir(target)) {
      return { status: 'foreign', path: target, reason: 'workspace marker mismatch' };
    }
  } else if (!hasLegacyMonoProof(realRoot, target, { issue, head, launchId }) && !isEmptyDir(target)) {
    return { status: 'foreign', path: target, reason: 'legacy workspace lacks Mono copy proof' };
  }
  return { status: 'ok', path: target, data: checked.data };
}

export function ensureQaWorkspace({ root, issue, head, scope = 'task', launchId = randomUUID(), checkout }) {
  need(SCOPES.includes(scope) && KEY_RE.test(issue ?? '') && HEAD_RE.test(head ?? ''), 'QA workspace: valid scope, issue and head required');
  fs.mkdirSync(path.resolve(root), { recursive: true });
  const realRoot = fs.realpathSync(root), file = workspaceRecordFile(realRoot, issue, head, launchId);
  return withTaskMutex(realRoot, issue, () => {
    const existing = verifyWorkspaceState(file, { realRoot, issue, head, scope, launchId });
    if (existing.status === 'invalid') throw new Error(`QA workspace: ${existing.reason}`);
    if (existing.status === 'ok') {
      ensureWorkspaceSubdirs(existing.path);
      if (existing.data.marker && readWorkspaceMarker(existing.path) !== existing.data.marker) {
        writeWorkspaceMarker(existing.path, existing.data.marker);
      }
      const nextCheckout = checkout === undefined ? undefined : (typeof checkout === 'string' && path.isAbsolute(checkout) ? checkout : null);
      if (nextCheckout !== undefined && (existing.data.checkout ?? null) !== nextCheckout) {
        recordQaWorkspace({
          root: realRoot, issue, head, scope, launchId, workspace: existing.path,
          checkout: nextCheckout ?? undefined, marker: existing.data.marker,
        });
      }
      return existing.path;
    }
    const stateRoot = qaStateRoot(realRoot), container = path.join(stateRoot, 'qa-copies.noindex');
    if (findMonoStateRoot(realRoot)) ensureNoIndexMarker(stateRoot);
    fs.mkdirSync(container, { recursive: true, mode: 0o700 });
    const created = fs.mkdtempSync(path.join(fs.realpathSync(container), `${issue}-`));
    fs.chmodSync(created, 0o700);
    const workspace = fs.realpathSync(created);
    try {
      ensureWorkspaceSubdirs(workspace);
      recordQaWorkspace({ root: realRoot, issue, head, scope, launchId, workspace, checkout });
    } catch (error) { try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {} throw error; }
    return workspace;
  });
}

export function createQaCopy({ root, issue, head, base, mode, scope = 'task', launchId, repo, name = 'copy', version, cwd = process.cwd() }) {
  need(SCOPES.includes(scope) && KEY_RE.test(issue ?? '') && HEAD_RE.test(head ?? ''), 'QA copy: valid issue, head and scope required');
  need(typeof name === 'string' && COPY_NAME_RE.test(name), 'QA copy: valid --name [a-z0-9-]+ required');
  need(name !== 'tmp' && name !== 'home', 'QA copy: --name cannot be tmp or home');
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
  const checkout = resolveCallerCheckout(cwd, realRepo);
  const workspace = ensureQaWorkspace({ root: realRoot, issue, head, scope, launchId: runId, checkout });
  const { tmp, home } = ensureWorkspaceSubdirs(workspace);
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
  sweepQaWorkspaces({ root: realRoot, excludeLaunchId: runId });
  return { workspace, copy, tmp, home, checkedHead, evidence, launchId: runId };
}

function listWorkspaceRecords(realRoot, { issue, head, launchId, onError } = {}) {
  const qaRoot = path.join(realRoot, 'qa');
  const safeRead = (dir, issueKey) => {
    try { return readDirSorted(dir); }
    catch (error) {
      if (onError) { onError(error, issueKey ?? null); return []; }
      throw error;
    }
  };
  const issues = issue !== undefined ? [issue] : safeRead(qaRoot, null).filter(name => KEY_RE.test(name));
  const records = [];
  for (const key of issues) {
    const issueDir = path.join(qaRoot, key);
    const heads = head !== undefined ? [head] : safeRead(issueDir, key).filter(name => HEAD_RE.test(name));
    for (const sha of heads) {
      const headDir = path.join(issueDir, sha);
      let files;
      if (launchId !== undefined) {
        const name = `workspace-${launchId}.json`;
        try { files = hasEntry(path.join(headDir, name)) ? [name] : []; }
        catch (error) {
          if (onError) { onError(error, key); files = []; }
          else throw error;
        }
      } else {
        files = safeRead(headDir, key);
      }
      for (const name of files) {
        const match = WORKSPACE_FILE_RE.exec(name);
        if (!match) continue;
        records.push({ issue: key, head: sha, launchId: match[1], recordFile: path.join(headDir, name) });
      }
    }
  }
  return records;
}

export function cleanQaWorkspaces({ root, issue, head, scope, launchId, busy } = {}) {
  need(typeof root === 'string' && path.isAbsolute(root), 'QA clean: absolute --root required');
  need(KEY_RE.test(issue ?? ''), 'QA clean: valid --issue KEY required');
  if (head !== undefined) need(HEAD_RE.test(head), 'QA clean: --head must be a full 40-char SHA');
  if (launchId !== undefined) need(RUN_ID_RE.test(launchId), 'QA clean: --launch-id must be a valid UUID');
  if (scope !== undefined) need(SCOPES.includes(scope), 'QA clean: --scope must be task or project');
  if (!safeLstat(root)) return { issue, removed: 0, kept: 0, results: [] };
  const realRoot = fs.realpathSync(root);
  const records = listWorkspaceRecords(realRoot, { issue, head, launchId });
  if (!records.length) return { issue, removed: 0, kept: 0, results: [] };
  const results = [];
  for (const rec of records) {
    const row = cleanQaWorkspace({
      root: realRoot,
      issue: rec.issue,
      head: rec.head,
      ...(scope !== undefined ? { scope } : {}),
      launchId: rec.launchId,
      ...(busy !== undefined ? { busy } : {}),
    });
    if (row) results.push(row);
  }
  const removed = results.filter(row => row.action === 'remove').length;
  return { issue, removed, kept: results.length - removed, results };
}

export function sweepQaWorkspaces({ root, issue, excludeLaunchId, busy } = {}) {
  const rows = [];
  const logError = (error, issueKey = issue ?? null) => {
    rows.push(appendCleanupLog(root, {
      at: new Date().toISOString(),
      issue: issueKey,
      attempt: null,
      launchId: null,
      path: null,
      action: 'keep',
      reason: `error: ${oneLine(error)}`,
      files: 0,
      bytes: 0,
    }));
  };
  let realRoot = null;
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root)) return [];
    if (issue !== undefined && !KEY_RE.test(issue)) return [];
    if (!hasEntry(root)) return [];
    realRoot = fs.realpathSync(root);
    const records = listWorkspaceRecords(realRoot, { onError: logError });
    const candidates = [];
    for (const rec of records) {
      if (excludeLaunchId && rec.launchId === excludeLaunchId) continue;
      if (issue !== undefined && rec.issue === issue) {
        candidates.push(rec);
        continue;
      }
      let data;
      try { data = JSON.parse(fs.readFileSync(rec.recordFile, 'utf8')); }
      catch (error) {
        rows.push(appendCleanupLog(realRoot, {
          at: new Date().toISOString(),
          issue: rec.issue,
          attempt: null,
          launchId: rec.launchId,
          path: rec.recordFile,
          action: 'keep',
          reason: `unreadable workspace record: ${oneLine(error)}`,
          files: 0,
          bytes: 0,
        }));
        continue;
      }
      if (typeof data?.checkout === 'string' && path.isAbsolute(data.checkout) && isPathAbsent(data.checkout)) {
        candidates.push(rec);
      }
    }
    for (const item of candidates) {
      const row = cleanQaWorkspace({
        root: realRoot,
        issue: item.issue,
        head: item.head,
        launchId: item.launchId,
        trigger: { issue },
        ...(busy !== undefined ? { busy } : {}),
      });
      if (row) rows.push(row);
    }
  } catch (error) {
    logError(error);
  }
  try {
    rows.push(...sweepSessionTempDirs({
      root: realRoot ?? root,
      ...(busy !== undefined ? { busy } : {}),
    }));
  } catch (error) {
    logError(error);
  }
  return rows;
}

export function cleanQaWorkspace({ root, issue, head, scope, launchId, trigger, busy } = {}) {
  const record = ({ path: targetPath = null, action, reason, files = 0, bytes = 0 }) => appendCleanupLog(root, {
    at: new Date().toISOString(), issue: issue ?? null, attempt: null, launchId: launchId ?? null, path: targetPath, action, reason, files, bytes,
  });
  const keep = (reason, extra = {}) => record({ action: 'keep', reason, ...extra });
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !KEY_RE.test(issue ?? '') || !HEAD_RE.test(head ?? '') ||
        !RUN_ID_RE.test(launchId ?? '') || (scope !== undefined && !SCOPES.includes(scope))) return keep('invalid arguments');
    const realRoot = fs.realpathSync(root), file = path.join(qaPassFolder(realRoot, issue, head), `workspace-${launchId}.json`);
    const checked = verifyWorkspaceState(file, { realRoot, issue, head, scope, launchId, trigger });
    if (checked.status === 'missing') return null;
    if (checked.status === 'invalid' || checked.status === 'foreign' || checked.status === 'skip') {
      return keep(checked.reason, { path: checked.path ?? null });
    }
    const target = checked.path;
    if (checked.status === 'absent') {
      const err = safeUnlink(file);
      return err ? keep(`record unlink failed: ${err}`, { path: target }) : record({ path: target, action: 'remove', reason: 'qa workspace absent; record removed' });
    }
    const stats = measureTree(target);
    const busyCheck = checkBusy(target, busy === undefined ? readBusySnapshot() : busy, 'qa workspace');
    if (!busyCheck.ok) return keep(busyCheck.reason, { path: target });
    const finalCheck = verifyWorkspaceState(file, { realRoot, issue, head, scope, launchId, trigger });
    if (finalCheck.status === 'missing') return null;
    if (finalCheck.status !== 'ok' || finalCheck.path !== target) {
      return keep(finalCheck.reason ?? 'workspace changed before remove', { path: target });
    }
    try { removeWorkspaceDir(target); } catch (e) { return keep(`remove failed: ${oneLine(e)}`, { path: target }); }
    if (hasEntry(target)) return keep('workspace still exists after remove', { path: target });
    const err = safeUnlink(file);
    return err ? keep(`record unlink failed: ${err}`, { path: target, ...stats }) : record({ path: target, action: 'remove', reason: 'qa workspace', ...stats });
  } catch (error) { return keep(`error: ${oneLine(error)}`); }
}
