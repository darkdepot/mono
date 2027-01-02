import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BOUND_PACK_ENV } from './runtime.mjs';
import { RELEASE_MANIFEST_FILE, computeManifestDigest, currentPointerPath, defaultReleasesRoot, releaseDirFor } from './pack-releases.mjs';
import { findBlood, resolveNativeBin } from './mono-parity.mjs';

const root = path.resolve(import.meta.dirname, '..');
const packVersion = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
const hostPlatform = `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const groups = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/plugin.json'), 'utf8')).hooks.SessionStart;
const nativeEnv = resolveNativeBin({ label: 'compact-hint' });

function locateCompiledBinary() {
  if (!nativeEnv.bin) return null;
  if (process.env.MONO_BIN) return path.resolve(process.env.MONO_BIN);
  if (!findBlood()) return null;
  const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const devRoot = path.join(cacheBase, 'mono/dev');
  if (!fs.existsSync(devRoot)) return null;
  let best = null;
  for (const entry of fs.readdirSync(devRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cand = path.join(devRoot, entry.name, 'mono');
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && st.size > 0 && (!best || st.mtimeMs > best.mtimeMs)) best = { path: cand, mtimeMs: st.mtimeMs };
    } catch { /* ignore */ }
  }
  return best?.path ?? null;
}

const nativeBin = { bin: locateCompiledBinary(), skipReason: nativeEnv.skipReason };

function findTool(name) {
  for (const dir of ['/usr/bin', '/bin', '/sbin', '/usr/sbin', ...(process.env.PATH || '').split(path.delimiter)]) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

// PATH with only POSIX shell tools and a trap curl, strictly without node.
function pathWithoutNode(baseDir, curlLog) {
  const binDir = path.join(baseDir, 'no-node-bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const tool of ['sh', 'uname', 'tr', 'awk', 'dirname', 'readlink', 'cat', 'printf']) {
    const resolved = findTool(tool);
    if (resolved) fs.symlinkSync(resolved, path.join(binDir, tool));
  }
  fs.writeFileSync(path.join(binDir, 'curl'), `#!/bin/sh\necho "curl:$*" >> ${JSON.stringify(curlLog)}\nexit 99\n`, { mode: 0o755 });
  assert.equal(fs.existsSync(path.join(binDir, 'node')), false);
  return binDir;
}

// Runs the command exactly as .claude-plugin/plugin.json declares it.
function hint(home, { env = {}, pluginRoot = root } = {}) {
  const { [BOUND_PACK_ENV]: _pinned, MONO_BIN: _bin, MONO_HOME: _mh, XDG_CACHE_HOME: _xdg, ...base } = process.env;
  const run = spawnSync('sh', ['-c', groups[0].hooks[0].command], {
    encoding: 'utf8',
    env: { ...base, HOME: home, CLAUDE_PLUGIN_ROOT: pluginRoot, ...env },
  });
  assert.equal(run.status, 0);
  assert.equal(run.stderr, '');
  return run.stdout;
}

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono compact-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const pluginRoot = path.join(tmp, 'plugin');
  const curlLog = path.join(tmp, 'curl.log');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(root, 'bin/mono'), path.join(pluginRoot, 'bin/mono'));
  fs.chmodSync(path.join(pluginRoot, 'bin/mono'), 0o755);
  fs.writeFileSync(path.join(pluginRoot, 'VERSION'), `${packVersion}\n`);
  const noNodePath = pathWithoutNode(tmp, curlLog);
  return { tmp, home, pluginRoot, curlLog, noNodePath };
}

function install(home, { cacheBinary = true } = {}) {
  const releases = defaultReleasesRoot(home), commit = 'a'.repeat(40), packRoot = releaseDirFor(releases, commit);
  const skill = path.join(packRoot, 'skills/orchestrator/SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '# mono:orchestrator');
  fs.writeFileSync(path.join(packRoot, 'VERSION'), '9.8.7\n');
  const manifest = { schema: 1, tag: 'v9.8.7', version: '9.8.7', commit, tree: 'b'.repeat(40), algorithm: 'sha1', surfaceRevision: 1, entryPaths: {}, files: {} };
  manifest.manifestSha256 = computeManifestDigest(manifest);
  fs.writeFileSync(path.join(packRoot, RELEASE_MANIFEST_FILE), JSON.stringify(manifest));
  const pointer = currentPointerPath(releases);
  fs.writeFileSync(pointer, JSON.stringify({ schema: 1, version: '9.8.7', commit, packRoot, manifestSha256: manifest.manifestSha256 }));
  if (cacheBinary && nativeBin.bin) {
    const binDir = path.join(home, '.mono/bin', packVersion);
    fs.mkdirSync(binDir, { recursive: true });
    const cached = path.join(binDir, `mono-${hostPlatform}`);
    fs.copyFileSync(nativeBin.bin, cached);
    fs.chmodSync(cached, 0o755);
  }
  return { packRoot, skill, pointer };
}

test('hook manifest invokes bin/mono compact-hint with MONO_NO_DOWNLOAD=1 and 10s timeout, without node', () => {
  assert.deepEqual(groups.map(group => group.matcher), ['compact']);
  assert.equal(groups[0].hooks[0].timeout, 10);
  assert.match(groups[0].hooks[0].command, /MONO_NO_DOWNLOAD=1/);
  assert.match(groups[0].hooks[0].command, /bin\/mono compact-hint/);
  assert.doesNotMatch(groups[0].hooks[0].command, /\bnode\b|compact-hint\.mjs/);
  assert.equal(fs.existsSync(path.join(root, 'scripts/compact-hint.mjs')), false);
});

test('after a compaction the chat gets the installed version and the orchestrator file without Node', t => {
  if (!nativeBin.bin) { t.skip(nativeBin.skipReason); return; }
  const fx = fixture(t), { skill } = install(fx.home);
  const text = hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath } });
  assert.match(text, /9\.8\.7/);
  assert.ok(text.includes(skill), `expected skill path ${skill} in: ${text}`);
  assert.ok(text.trim().split('\n').length <= 4);
  assert.equal(fs.existsSync(fx.curlLog), false, 'hook must never invoke curl');
});

test('the hint is silent without Mono, without cached binary (no download), with a broken pointer, lost file or lost plugin folder', t => {
  const fx = fixture(t);
  assert.equal(hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath } }), '');
  assert.deepEqual(fs.readdirSync(fx.home), []);
  assert.equal(fs.existsSync(fx.curlLog), false, 'missing binary must never trigger download');

  // Even with current.json present, if <mono_home>/bin/<version>/ binary is absent, stay silent and never download.
  install(fx.home, { cacheBinary: false });
  assert.equal(hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath } }), '');
  assert.equal(fs.existsSync(fx.curlLog), false, 'hook must never download binary');

  if (!nativeBin.bin) return;
  const { skill, pointer } = install(fx.home, { cacheBinary: true });
  assert.equal(hint(fx.home, { pluginRoot: path.join(fx.home, 'gone'), env: { PATH: fx.noNodePath } }), '');
  fs.unlinkSync(skill);
  assert.equal(hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath } }), '');
  for (const broken of ['{', '{"schema":1}']) {
    fs.writeFileSync(pointer, broken);
    assert.equal(hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath } }), '');
  }
});

test('a session pinned to a version gets no hint, even when its folder is gone', t => {
  if (!nativeBin.bin) { t.skip(nativeBin.skipReason); return; }
  const fx = fixture(t), { packRoot } = install(fx.home);
  for (const pinned of [packRoot, path.join(fx.home, 'gone')]) {
    assert.equal(hint(fx.home, { pluginRoot: fx.pluginRoot, env: { PATH: fx.noNodePath, [BOUND_PACK_ENV]: pinned } }), '');
  }
});
