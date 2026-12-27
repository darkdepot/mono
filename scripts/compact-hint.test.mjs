import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BOUND_PACK_ENV } from './runtime.mjs';
import { RELEASE_MANIFEST_FILE, computeManifestDigest, currentPointerPath, defaultReleasesRoot, releaseDirFor } from './pack-releases.mjs';

const root = path.resolve(import.meta.dirname, '..');
const groups = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/plugin.json'), 'utf8')).hooks.SessionStart;

// Runs the command exactly as the manifest declares it.
function hint(home, { env = {}, pluginRoot = root } = {}) {
  const { [BOUND_PACK_ENV]: _pinned, ...base } = process.env;
  const run = spawnSync('sh', ['-c', groups[0].hooks[0].command], { encoding: 'utf8', env: { ...base, HOME: home, CLAUDE_PLUGIN_ROOT: pluginRoot, ...env } });
  assert.equal(run.status, 0);
  assert.equal(run.stderr, '');
  return run.stdout;
}

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono compact-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function install(home) {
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
  return { packRoot, skill, pointer };
}

test('after a compaction the chat gets the installed version and the orchestrator file', t => {
  assert.deepEqual(groups.map(group => group.matcher), ['compact']);
  const home = fixture(t), { skill } = install(home), text = hint(home);
  assert.match(text, /9\.8\.7/);
  assert.ok(text.includes(skill));
  assert.ok(text.trim().split('\n').length <= 4);
});

test('the hint is silent without Mono, with a broken pointer, a lost file or a lost plugin folder', t => {
  const home = fixture(t);
  assert.equal(hint(home), '');
  assert.deepEqual(fs.readdirSync(home), []);
  const { skill, pointer } = install(home);
  assert.equal(hint(home, { pluginRoot: path.join(home, 'gone') }), '');
  fs.unlinkSync(skill);
  assert.equal(hint(home), '');
  for (const broken of ['{', '{"schema":1}']) {
    fs.writeFileSync(pointer, broken);
    assert.equal(hint(home), '');
  }
});

test('a session pinned to a version gets no hint, even when its folder is gone', t => {
  const home = fixture(t), { packRoot } = install(home);
  for (const pinned of [packRoot, path.join(home, 'gone')]) assert.equal(hint(home, { env: { [BOUND_PACK_ENV]: pinned } }), '');
});
