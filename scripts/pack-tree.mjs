import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { requireWorkingGit } from './os-tools.mjs';

const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

export function cleanGitEnv(env = process.env) {
  const gitEnv = Object.fromEntries(Object.entries(env ?? process.env).filter(([key]) => !key.startsWith('GIT_')));
  return Object.assign(gitEnv, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
  });
}

export function readReleaseTree(repo, tag, env = process.env) {
  if (!RELEASE_TAG_RE.test(tag ?? '')) throw new Error('release tag v<VERSION> required');
  if (typeof repo !== 'string' || !repo || !fs.existsSync(repo) || !fs.statSync(repo).isDirectory())
    throw new Error(`release repository missing: ${repo}`);
  const gitEnv = cleanGitEnv(env);
  const gitBin = requireWorkingGit(gitEnv);
  const gitRaw = (...args) => execFileSync(
    gitBin,
    ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'advice.graftFileDeprecated=false', ...args],
    { env: gitEnv, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const git = (...args) => gitRaw(...args).trim();
  const isBare = git('rev-parse', '--is-bare-repository');
  const prefix = gitRaw('rev-parse', '--show-prefix').replace(/\r?\n$/, '');
  if (isBare !== 'true' && prefix !== '') throw new Error(`release repository must be the repository root: ${repo}`);
  const sha = git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const treeSha = git('rev-parse', '--verify', `${sha}^{tree}`);
  const version = git('show', `${sha}:VERSION`);
  if (tag !== `v${version}`) throw new Error(`tag and VERSION differ: ${tag}`);
  const tree = new Map();
  for (const row of gitRaw('ls-tree', '-rz', '--full-tree', sha).split('\0').filter(Boolean)) {
    const separator = row.indexOf('\t'), header = row.slice(0, separator), file = row.slice(separator + 1);
    const [mode, type, hash] = header.split(' ');
    if (type !== 'blob') throw new Error(`unsupported release object: ${file}`);
    tree.set(file, { mode, hash });
    for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent))
      tree.set(parent, { mode: '040000' });
  }
  if (!tree.has('VERSION')) throw new Error(`release tree missing VERSION: ${tag}`);
  return { tag, sha, treeSha, version, tree, algorithm: git('rev-parse', '--show-object-format') };
}

export function extractReleaseTree(repo, sha, destDir, archiveFile, env = process.env) {
  const gitEnv = cleanGitEnv(env);
  execFileSync(
    requireWorkingGit(gitEnv),
    ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'advice.graftFileDeprecated=false', 'archive', '--output', archiveFile, sha],
    { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  execFileSync('tar', ['-xf', archiveFile, '-C', destDir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function verifyManifestFiles(dir, files, algorithm = 'sha1') {
  for (const [rel, meta] of Object.entries(files)) {
    const full = path.join(dir, rel);
    const info = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!info) return { ok: false, reason: `отсутствует файл выпуска: ${rel}` };
    const mode = info.isSymbolicLink() ? '120000' : info.isFile() ? (Number(info.mode) & 0o100 ? '100755' : '100644') : 'unsupported';
    if (mode !== meta.mode) return { ok: false, reason: `изменился тип/режим файла ${rel}` };
    const bytes = mode === '120000' ? Buffer.from(fs.readlinkSync(full)) : fs.readFileSync(full);
    const hash = crypto.createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (hash !== meta.hash) return { ok: false, reason: `изменилось содержимое файла ${rel}` };
  }
  return { ok: true };
}

// Only a previous full install can supply a hit. Include the expected
// Git hash and the OS change time, so restoring mtime cannot restore proof.
// Symlinks, multiply linked files and coarse timestamps always use bytes.
function stamp(stat, hash) {
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ctimeNs || stat.ctimeNs % 1000000n === 0n) return null;
  return [hash, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function verifyTree(folder, expected, kind, settingsLock, { capture, verified } = {}) {
  const precise = capture || verified;
  const seen = new Set(), errors = [];
  function walk(dir, prefix = '') {
    for (const name of fs.readdirSync(dir)) {
      const file = prefix + name, absolute = path.join(dir, name), stat = fs.lstatSync(absolute, precise ? { bigint: true } : undefined), wanted = expected.tree.get(file);
      if (kind === 'git' && !wanted && !prefix && name === '.git' && (stat.isFile() || stat.isDirectory())) continue;
      if (kind === 'git' && !wanted && absolute === settingsLock && stat.isFile()) continue;
      if (!wanted && !prefix && ((kind === 'codex' && name === '.git' || kind === 'claude' && name === '.in_use') && stat.isDirectory() ||
          (kind === 'claude' && name === '.orphaned_at' ||
            kind === 'codex' && name === '.codex-marketplace-install.json' ||
            kind === 'agy' && (name === 'plugin.json' || name === '.mono-agy-install.json')) && stat.isFile())) continue;
      seen.add(file);
      const mode = stat.isSymbolicLink() ? '120000' : stat.isDirectory() ? '040000' : stat.isFile() ? Number(stat.mode) & 0o100 ? '100755' : '100644' : 'unsupported';
      if (!wanted || mode !== wanted.mode) errors.push(`${file}: type/mode or extra object`);
      if (mode === '040000') walk(absolute, file + '/');
      else if (wanted && ['100644', '100755', '120000'].includes(mode)) {
        const proof = precise && stamp(stat, wanted.hash);
        if (proof && !capture && verified[file] === proof) continue;
        const bytes = mode === '120000' ? Buffer.from(fs.readlinkSync(absolute)) : fs.readFileSync(absolute);
        const hash = crypto.createHash(expected.algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (hash !== wanted.hash) errors.push(`${file}: content differs`);
        else if (capture && proof) {
          if (stamp(fs.lstatSync(absolute, { bigint: true }), hash) !== proof) errors.push(`${file}: changed during verification`);
          else capture[file] = proof;
        }
      }
    }
  }
  walk(folder);
  for (const file of expected.tree.keys()) if (!seen.has(file)) errors.push(`${file}: missing`);
  if (errors.length) throw new Error(`tree differs at ${folder}: ${errors.join('; ')}`);
}
