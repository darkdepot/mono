import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOUND_PACK_ENV, boundPackRoot, disableGitAutoMaintenance } from './runtime.mjs';
const fixtureGitEnv = disableGitAutoMaintenance({
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
  GIT_TEMPLATE_DIR: '',
});
import {
  CURRENT_POINTER_FILE,
  POINTER_LOCK_DIR,
  RELEASE_MANIFEST_FILE,
  activateRelease,
  allocateReleaseSequence,
  bindingFilePath,
  currentPointerPath,
  inheritPackEnv,
  listStagedReleases,
  publishSideBySideRelease,
  readCurrentRelease,
  readSessionBinding,
  releaseDirFor,
  resolveOrBindPackRoot,
  rollbackRelease,
  stageReleaseVersion,
  verifyReleaseDir,
  withPointerLock,
} from './pack-releases.mjs';

const PACK_RELEASES_CLI = fileURLToPath(new URL('./pack-releases.mjs', import.meta.url));

function makeReleasesFixture(t, prefix = 'mono-1089-releases-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const releasesRoot = path.join(tmp, 'mono-home/releases');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    env: {
      ...fixtureGitEnv,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  git('init', '-q', '-b', 'main');
  for (const dir of ['skills/ship', 'references', 'templates', 'scripts', 'agents']) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# ship\n');
  fs.writeFileSync(path.join(repo, 'references/install.md'), '# install\n');
  fs.writeFileSync(path.join(repo, 'templates/pr-body.md'), '# pr\n');
  fs.writeFileSync(path.join(repo, 'scripts/runtime.mjs'), '// runtime\n');
  fs.writeFileSync(path.join(repo, 'agents/code-scout.md'), '# scout\n');

  const commitRelease = (version, note = '') => {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), `# ship ${version} ${note}\n`);
    git('add', '.');
    git('commit', '-qm', `release v${version}`);
    git('tag', `v${version}`);
    return {
      tag: `v${version}`,
      version,
      commit: git('rev-parse', `v${version}^{commit}`),
      tree: git('rev-parse', `v${version}^{tree}`),
    };
  };

  const v11 = commitRelease('1.1.0', 'first');
  const v12 = commitRelease('1.2.0', 'second');
  const v13 = commitRelease('1.3.0', 'third');

  return { tmp, repo, releasesRoot, v11, v12, v13 };
}

test('MONO-1089 PR1: stage writes immutable relative-path release dir; interruption before rename leaves current.json intact', t => {
  const f = makeReleasesFixture(t, 'mono-1089-stage-');

  // Publish v1.1.0 first.
  const pub1 = publishSideBySideRelease({ repo: f.repo, tag: f.v11.tag, releasesRoot: f.releasesRoot });
  assert.equal(pub1.ok, true);
  assert.equal(pub1.superseded, false);
  assert.equal(pub1.current.version, '1.1.0');
  assert.equal(pub1.current.commit, f.v11.commit);
  assert.equal(pub1.current.tree, f.v11.tree);
  assert.equal(pub1.current.sequence, 1);
  assert.equal(pub1.current.previous, null);

  // Verify immutable directory layout & strictly relative paths in release-manifest.json (no owner profiles copied).
  const dir11 = releaseDirFor(f.releasesRoot, f.v11.commit);
  assert.equal(pub1.releaseDir, dir11);
  assert.equal(fs.existsSync(path.join(dir11, RELEASE_MANIFEST_FILE)), true);
  assert.equal(fs.existsSync(path.join(dir11, '.git')), false);
  const verified11 = verifyReleaseDir(dir11, { expectedCommit: f.v11.commit, fullHash: true });
  assert.equal(verified11.ok, true, verified11.reason);
  for (const rel of Object.values(verified11.manifest.entryPaths)) {
    assert.equal(path.isAbsolute(rel), false, `entryPath must be relative: ${rel}`);
  }
  for (const rel of Object.keys(verified11.manifest.files)) {
    assert.equal(path.isAbsolute(rel), false, `file key must be relative: ${rel}`);
  }

  // Re-staging same tag is idempotent and returns alreadyStaged=true without mutating dir11.
  const restage = stageReleaseVersion({ repo: f.repo, tag: f.v11.tag, releasesRoot: f.releasesRoot });
  assert.equal(restage.alreadyStaged, true);
  assert.equal(restage.manifest.manifestSha256, pub1.manifest.manifestSha256);

  // Simulate crash/interruption right before atomic rename while staging v1.2.0:
  // temp staging dir is cleaned up, v1.2.0 does not exist, and current.json remains whole on v1.1.0!
  assert.throws(() => {
    publishSideBySideRelease({
      repo: f.repo,
      tag: f.v12.tag,
      releasesRoot: f.releasesRoot,
      beforeRename: () => { throw new Error('simulated crash before rename'); },
    });
  }, /simulated crash before rename/);

  assert.equal(fs.existsSync(releaseDirFor(f.releasesRoot, f.v12.commit)), false);
  const leftovers = fs.readdirSync(f.releasesRoot).filter(n => n.startsWith('.staging-') || n.startsWith('.archive-'));
  assert.deepEqual(leftovers, [], 'failed stage must remove temp staging & archive files');
  const curAfterCrash = readCurrentRelease(f.releasesRoot);
  assert.equal(curAfterCrash.version, '1.1.0');
  assert.equal(curAfterCrash.commit, f.v11.commit);
  assert.equal(verifyReleaseDir(curAfterCrash.packRoot, { fullHash: true }).ok, true);
});

test('MONO-1243: the next publish removes what a killed one left, and nothing else', t => {
  const f = makeReleasesFixture(t, 'mono-1243-killed-');
  const temporary = () => fs.readdirSync(f.releasesRoot).filter(name => /^\.(?:staging|archive)-/.test(name)).sort();
  // Killed with both temporaries on disk: the archive is already unpacked, the folder is not yet renamed.
  const script = `const { stageReleaseVersion } = await import(${JSON.stringify(new URL('./pack-releases.mjs', import.meta.url).href)});
const fs = await import('node:fs');
stageReleaseVersion({ repo: ${JSON.stringify(f.repo)}, tag: 'v1.2.0', releasesRoot: ${JSON.stringify(f.releasesRoot)}, beforeRename: ({ stagingDir }) => {
  fs.writeFileSync(stagingDir.replace('.staging-', '.archive-') + '.tar', 'tar'); process.kill(process.pid, 'SIGKILL'); } });`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).signal, 'SIGKILL');
  assert.equal(temporary().length, 2, 'the killed publish leaves its folder and archive');
  const kept = [`.archive-aaaaaaaaaaaa-${process.pid}-00000000.tar`, `.staging-aaaaaaaaaaaa-${process.pid}-00000000`, '.staging-notes'];
  for (const name of kept) fs.writeFileSync(path.join(f.releasesRoot, name), 'keep');
  publishSideBySideRelease({ repo: f.repo, tag: f.v11.tag, releasesRoot: f.releasesRoot });
  assert.deepEqual(temporary(), kept, 'a live process and an unknown name keep theirs');
});

test('MONO-1089 PR1: concurrent operations — late completion of older sequence never overwrites newer current.json', async t => {
  const f = makeReleasesFixture(t, 'mono-1089-race-');

  // Pre-allocate seq 1 (older op for v1.1.0) and seq 2 (newer op for v1.2.0).
  const seqOld = allocateReleaseSequence(f.releasesRoot);
  const seqNew = allocateReleaseSequence(f.releasesRoot);
  assert.equal(seqOld, 1);
  assert.equal(seqNew, 2);

  // Both stage their immutable directories side by side without interfering with each other.
  const stagedOld = stageReleaseVersion({ repo: f.repo, tag: f.v11.tag, releasesRoot: f.releasesRoot });
  const stagedNew = stageReleaseVersion({ repo: f.repo, tag: f.v12.tag, releasesRoot: f.releasesRoot });
  assert.equal(fs.existsSync(stagedOld.releaseDir), true);
  assert.equal(fs.existsSync(stagedNew.releaseDir), true);

  // Newer operation finishes and activates FIRST (seq 2).
  const actNew = activateRelease({ releasesRoot: f.releasesRoot, commit: f.v12.commit, operationSequence: seqNew });
  assert.equal(actNew.superseded, false);
  assert.equal(actNew.current.version, '1.2.0');
  assert.equal(actNew.current.sequence, 2);

  // Older operation finishes LATE (seq 1) -> MUST be marked superseded and NEVER overwrite v1.2.0!
  const actOld = activateRelease({ releasesRoot: f.releasesRoot, commit: f.v11.commit, operationSequence: seqOld });
  assert.equal(actOld.ok, true);
  assert.equal(actOld.superseded, true);
  assert.equal(actOld.current.version, '1.2.0');
  assert.equal(actOld.current.commit, f.v12.commit);
  assert.equal(readCurrentRelease(f.releasesRoot).version, '1.2.0');
  assert.equal(readCurrentRelease(f.releasesRoot).sequence, 2);

  // Round-2 Case 1: 1.3.0 (#8-style) published after rollback started checking 1.1.0, AND exclusive lock prevents
  // any interleaving between pointer read and rename -> rollback does nothing (superseded) and never overwrites 1.3.0!
  const lateRb = rollbackRelease({
    releasesRoot: f.releasesRoot,
    targetCommit: f.v11.commit,
    beforeSwitch: () => {
      const pub13 = publishSideBySideRelease({ repo: f.repo, tag: f.v13.tag, releasesRoot: f.releasesRoot });
      assert.equal(pub13.superseded, false);
      assert.equal(pub13.current.version, '1.3.0');
    },
  });
  assert.equal(lateRb.ok, true);
  assert.equal(lateRb.superseded, true, 'Case 1: late rollback must not overwrite newer 1.3.0 publish');
  assert.equal(lateRb.current.version, '1.3.0');
  assert.equal(readCurrentRelease(f.releasesRoot).version, '1.3.0');
  assert.equal(readCurrentRelease(f.releasesRoot).commit, f.v13.commit);

  // Also prove exclusive lock prevents a second process from racing between pointer read and rename!
  let lockSeenByChild = false;
  const lockCheck = activateRelease({
    releasesRoot: f.releasesRoot,
    commit: f.v12.commit,
    onLockAcquired: () => {
      assert.equal(fs.existsSync(path.join(f.releasesRoot, POINTER_LOCK_DIR)), true);
      // Stale-holder test separately verifies dead-PID takeover; live holder keeps lock dir present until rename finishes.
      lockSeenByChild = true;
    },
  });
  assert.equal(lockCheck.superseded, false);
  assert.equal(lockSeenByChild, true);
  assert.equal(fs.existsSync(path.join(f.releasesRoot, POINTER_LOCK_DIR)), false, 'pointer.lock cleaned up after rename');

  // Round-2 Case 2: two concurrent requests MUST receive strictly distinct sequence numbers (never duplicate #9),
  // AND a stale lock left by a crashed dead PID is immediately taken over without refusal!
  const staleLockDir = path.join(f.releasesRoot, POINTER_LOCK_DIR);
  fs.mkdirSync(staleLockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(staleLockDir, 'holder.json'), JSON.stringify({ pid: 99999999, bootUuid: 'DEAD-BOOT', token: 'dead-1' }));
  const seqAfterCrash = allocateReleaseSequence(f.releasesRoot, { lockOptions: { pidAlive: () => false } });
  assert.ok(Number.isInteger(seqAfterCrash) && seqAfterCrash > lockCheck.current.sequence);

  const runAllocChild = () => new Promise((resolve, reject) => {
    const code = `import { allocateReleaseSequence } from ${JSON.stringify(PACK_RELEASES_CLI)}; console.log(allocateReleaseSequence(${JSON.stringify(f.releasesRoot)}));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, seq: Number(out.trim()), err }));
  });
  const concurrentResults = await Promise.all([runAllocChild(), runAllocChild(), runAllocChild(), runAllocChild()]);
  for (const r of concurrentResults) assert.equal(r.status, 0, r.err);
  const allocatedSet = new Set(concurrentResults.map(r => r.seq));
  assert.equal(allocatedSet.size, 4, `Case 2: concurrent allocations must all be unique, got ${concurrentResults.map(r => r.seq)}`);

  // Round-2 Case 3: while newer activate (#N+1) is verifying its release, an older op (#N) finishes and activates;
  // the newer activate (#N+1) MUST succeed (NOT be wrongly refused as superseded)!
  const seqOlder = allocateReleaseSequence(f.releasesRoot);
  const seqNewer = allocateReleaseSequence(f.releasesRoot);
  assert.equal(seqNewer, seqOlder + 1);
  let olderResult = null;
  const newerResult = activateRelease({
    releasesRoot: f.releasesRoot,
    commit: f.v13.commit,
    operationSequence: seqNewer,
    beforeSwitch: () => {
      // Deterministic interleaving: older op #N finishes while newer op #N+1 was checking v1.3.0!
      olderResult = activateRelease({ releasesRoot: f.releasesRoot, commit: f.v11.commit, operationSequence: seqOlder });
    },
  });
  assert.equal(olderResult.superseded, false, 'older op #N succeeded before #N+1 switched');
  assert.equal(olderResult.current.sequence, seqOlder);
  assert.equal(newerResult.superseded, false, 'Case 3: newer activate #N+1 must NOT be refused when older op #N finished during check');
  assert.equal(newerResult.current.version, '1.3.0');
  assert.equal(newerResult.current.sequence, seqNewer);
  assert.equal(newerResult.current.previous.sequence, seqOlder);
  assert.equal(readCurrentRelease(f.releasesRoot).sequence, seqNewer);

  // Also test Case 3 with implicit (non-preallocated) sequence on activateRelease when an older op finishes mid-check!
  const seqEarlier = allocateReleaseSequence(f.releasesRoot);
  const implicitNewer = activateRelease({
    releasesRoot: f.releasesRoot,
    commit: f.v12.commit,
    beforeSwitch: () => {
      const earlier = activateRelease({ releasesRoot: f.releasesRoot, commit: f.v11.commit, operationSequence: seqEarlier });
      assert.equal(earlier.superseded, false);
    },
  });
  assert.equal(implicitNewer.superseded, false, 'Case 3 (implicit seq): newer activate must NOT be refused when older op finished during check');
  assert.equal(implicitNewer.current.version, '1.2.0');
  assert.equal(readCurrentRelease(f.releasesRoot).version, '1.2.0');

  // Verify withPointerLock exports & releases cleanly.
  assert.equal(withPointerLock(f.releasesRoot, () => 42), 42);
});

test('MONO-1089 PR1: running tasks keep bound version across publish and reversible rollback; new tasks take active pointer', t => {
  const f = makeReleasesFixture(t, 'mono-1089-bind-');

  // Pre-migration coexistence: before current.json exists, resolve reports uninitialized so callers keep legacy format.
  const preInit = resolveOrBindPackRoot({
    releasesRoot: f.releasesRoot,
    host: 'claude-code',
    profile: 'claude',
    product: 'mono-agent-workflow',
    sessionId: 'sess-before-init',
  });
  assert.equal(preInit.ok, false);
  assert.equal(preInit.uninitialized, true);

  // Publish v1.1.0 -> Task A binds to v1.1.0 on first call.
  publishSideBySideRelease({ repo: f.repo, tag: f.v11.tag, releasesRoot: f.releasesRoot });
  const taskAKey = { host: 'claude-code', profile: 'claude', product: 'mono-agent-workflow', sessionId: 'task-A' };
  const bindA1 = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskAKey });
  assert.equal(bindA1.ok, true);
  assert.equal(bindA1.source, 'current');
  assert.equal(bindA1.version, '1.1.0');
  assert.equal(bindA1.commit, f.v11.commit);
  assert.ok(readSessionBinding(f.releasesRoot, taskAKey));

  // Publish v1.2.0 alongside v1.1.0 -> current.json moves atomically to v1.2.0, v1.1.0 dir stays intact!
  const pub12 = publishSideBySideRelease({ repo: f.repo, tag: f.v12.tag, releasesRoot: f.releasesRoot });
  assert.equal(pub12.current.version, '1.2.0');
  assert.equal(pub12.current.previous.commit, f.v11.commit);
  assert.equal(fs.existsSync(bindA1.packRoot), true, 'old release dir must stay intact for running task A');

  // Task A resume / repeat resolution stays pinned on v1.1.0!
  const bindA2 = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskAKey });
  assert.equal(bindA2.ok, true);
  assert.equal(bindA2.source, 'binding');
  assert.equal(bindA2.version, '1.1.0');
  assert.equal(bindA2.packRoot, bindA1.packRoot);

  // Child process / subagent / reviewer / watcher spawned from Task A inherits v1.1.0 via MONO_BOUND_PACK_ROOT
  // AND persists its binding so resuming later WITHOUT parent env still gets v1.1.0 (Astra Blocker #3)!
  const childEnvA = inheritPackEnv(bindA1.packRoot, {});
  assert.equal(childEnvA[BOUND_PACK_ENV], bindA1.packRoot);
  assert.equal(boundPackRoot(childEnvA), bindA1.packRoot);
  const childAKey = { host: 'codex', profile: 'default', product: 'mono-agent-workflow', sessionId: 'subagent-of-A' };
  const childA = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...childAKey, env: childEnvA });
  assert.equal(childA.ok, true);
  assert.equal(childA.source, 'inherited');
  assert.equal(childA.version, '1.1.0');
  assert.equal(childA.packRoot, bindA1.packRoot);
  // Resume childA WITHOUT MONO_BOUND_PACK_ROOT after current.json is already on v1.2.0 -> MUST stay on v1.1.0!
  const childAResumed = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...childAKey, env: {} });
  assert.equal(childAResumed.ok, true);
  assert.equal(childAResumed.source, 'binding');
  assert.equal(childAResumed.version, '1.1.0');
  assert.equal(childAResumed.packRoot, bindA1.packRoot);

  // Astra Blocker #2: concurrent binding read while temp hardlink still gives nlink=2 MUST return existing 1.1.0 binding, never 1.2.0!
  const bindFileA = bindingFilePath(f.releasesRoot, taskAKey);
  const tempHardlink = `${bindFileA}.concurrent-nlink2.tmp`;
  fs.linkSync(bindFileA, tempHardlink);
  try {
    assert.equal(fs.lstatSync(bindFileA).nlink, 2);
    const duringLink = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskAKey });
    assert.equal(duringLink.ok, true);
    assert.equal(duringLink.source, 'binding');
    assert.equal(duringLink.version, '1.1.0');
    assert.equal(duringLink.packRoot, bindA1.packRoot);
  } finally {
    fs.unlinkSync(tempHardlink);
  }

  // New independent Task B picks up v1.2.0 from current.json!
  const taskBKey = { host: 'codex', profile: 'default', product: 'mono-agent-workflow', sessionId: 'task-B' };
  const bindB1 = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskBKey });
  assert.equal(bindB1.ok, true);
  assert.equal(bindB1.source, 'current');
  assert.equal(bindB1.version, '1.2.0');
  assert.equal(bindB1.commit, f.v12.commit);

  // Reversible rollback switches current.json back to v1.1.0!
  const rb = rollbackRelease({ releasesRoot: f.releasesRoot });
  assert.equal(rb.ok, true);
  assert.equal(rb.superseded, false);
  assert.equal(rb.current.version, '1.1.0');
  assert.equal(rb.current.commit, f.v11.commit);
  assert.equal(rb.current.previous.commit, f.v12.commit);

  // Running Task B STILL stays pinned on v1.2.0 after rollback, while brand-new Task C takes v1.1.0!
  const bindB2 = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskBKey });
  assert.equal(bindB2.version, '1.2.0');
  assert.equal(bindB2.source, 'binding');
  const taskCKey = { host: 'antigravity', profile: 'antigravity', product: 'mono-agent-workflow', sessionId: 'task-C' };
  const bindC = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...taskCKey });
  assert.equal(bindC.version, '1.1.0');
  assert.equal(bindC.source, 'current');

  // Pre-existing legacy unbound task with confirmed prior install path binds to that prior path, not current.json.
  const legacyDir = path.join(f.tmp, 'legacy-pack-0.75.9');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'VERSION'), '0.75.9\n');
  const legacyKey = { host: 'claude-code', profile: 'claude-second', product: 'mono-agent-workflow', sessionId: 'legacy-chat' };
  const bindLegacy = resolveOrBindPackRoot({
    releasesRoot: f.releasesRoot,
    ...legacyKey,
    legacyFallbackPackRoot: legacyDir,
  });
  assert.equal(bindLegacy.ok, true);
  assert.equal(bindLegacy.source, 'legacy');
  assert.equal(bindLegacy.version, '0.75.9');
  assert.equal(bindLegacy.packRoot, legacyDir);
  assert.equal(fs.existsSync(bindingFilePath(f.releasesRoot, legacyKey)), true);

  // Subsequent lookup for legacy-chat uses its saved binding without requiring legacyFallbackPackRoot again.
  const bindLegacy2 = resolveOrBindPackRoot({ releasesRoot: f.releasesRoot, ...legacyKey });
  assert.equal(bindLegacy2.source, 'binding');
  assert.equal(bindLegacy2.version, '0.75.9');

  // Tampering with a file inside a staged release is caught by fullHash verification.
  fs.writeFileSync(path.join(bindB1.packRoot, 'skills/ship/SKILL.md'), '# tampered\n');
  const tamperedCheck = verifyReleaseDir(bindB1.packRoot, { fullHash: true });
  assert.equal(tamperedCheck.ok, false);
  assert.match(tamperedCheck.reason, /изменилось содержимое/);
});

test('MONO-1089 PR1: CLI publish, current, resolve, list and rollback work end-to-end', t => {
  const f = makeReleasesFixture(t, 'mono-1089-cli-');
  const runCli = (...args) => {
    const res = spawnSync(process.execPath, [PACK_RELEASES_CLI, ...args], { encoding: 'utf8', timeout: 15_000 });
    return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr };
  };

  const p1 = runCli('publish', '--releases-root', f.releasesRoot, '--repo', f.repo, '--tag', f.v11.tag);
  assert.equal(p1.status, 0, JSON.stringify(p1));
  assert.equal(p1.json.current.version, '1.1.0');

  const p2 = runCli('publish', '--releases-root', f.releasesRoot, '--repo', f.repo, '--tag', f.v12.tag);
  assert.equal(p2.status, 0, JSON.stringify(p2));
  assert.equal(p2.json.current.version, '1.2.0');

  const cur = runCli('current', '--releases-root', f.releasesRoot);
  assert.equal(cur.status, 0);
  assert.equal(cur.json.current.version, '1.2.0');
  assert.equal(fs.existsSync(currentPointerPath(f.releasesRoot)), true);
  assert.equal(path.basename(currentPointerPath(f.releasesRoot)), CURRENT_POINTER_FILE);

  const list = runCli('list', '--releases-root', f.releasesRoot);
  assert.equal(list.status, 0);
  assert.equal(list.json.releases.length, 2);
  assert.equal(listStagedReleases(f.releasesRoot).length, 2);

  const resNew = runCli('resolve', '--releases-root', f.releasesRoot, '--host', 'codex', '--profile', 'default', '--product', 'mono', '--session', 'cli-s1');
  assert.equal(resNew.status, 0);
  assert.equal(resNew.json.version, '1.2.0');

  const rb = runCli('rollback', '--releases-root', f.releasesRoot);
  assert.equal(rb.status, 0);
  assert.equal(rb.json.current.version, '1.1.0');

  // Already bound cli-s1 keeps 1.2.0 while cli-s2 takes rolled-back 1.1.0.
  const resOld = runCli('resolve', '--releases-root', f.releasesRoot, '--host', 'codex', '--profile', 'default', '--product', 'mono', '--session', 'cli-s1');
  assert.equal(resOld.json.version, '1.2.0');
  const resAfterRb = runCli('resolve', '--releases-root', f.releasesRoot, '--host', 'codex', '--profile', 'default', '--product', 'mono', '--session', 'cli-s2');
  assert.equal(resAfterRb.json.version, '1.1.0');
});
