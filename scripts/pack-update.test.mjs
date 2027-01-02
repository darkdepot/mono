import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveNativeBin } from './mono-parity.mjs';
import { enqueueUpdateEverywhere, formatUpdateSummary, parsePackUpdateArgs, readUpdateStatusEverywhere } from './pack-update.mjs';
import { atomicJson } from './runtime.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PACK_UPDATE_SCRIPT = fileURLToPath(new URL('./pack-update.mjs', import.meta.url));
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

function makeTmp(t, prefix = 'mono-pack-update-shim-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono/orchestrator/mono');
  fs.mkdirSync(root, { recursive: true });
  return { tmp, home, root };
}

function seedInstalledState(home, { version = '0.116.0', commit = COMMIT_A, claudeVersion = version, codexVersion = version, addClaude = true, addCodex = true } = {}) {
  const releases = path.join(home, '.mono/releases');
  const packRoot = path.join(releases, commit);
  fs.mkdirSync(packRoot, { recursive: true });
  fs.writeFileSync(path.join(packRoot, 'VERSION'), `${codexVersion}\n`);
  const pointer = path.join(releases, 'current.json');
  atomicJson(pointer, {
    schema: 1,
    sequence: 1,
    tag: `v${version}`,
    version,
    commit,
    packRoot,
  });
  if (addClaude) {
    const claudeDir = path.join(home, '.claude');
    const cacheDir = path.join(claudeDir, 'plugins/cache/mono-marketplace/mono', claudeVersion);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'VERSION'), `${claudeVersion}\n`);
    atomicJson(path.join(claudeDir, 'plugins/installed_plugins.json'), {
      version: 2,
      plugins: {
        'mono@mono-marketplace': [{ scope: 'user', installPath: cacheDir, version: claudeVersion }],
      },
    });
  }
  if (addCodex) {
    const skillFile = path.join(home, '.codex/skills/mono-entry/SKILL.md');
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(skillFile, `---\nname: mono-entry\n---\n# Mono Entrypoint\n1. MONO_BOUND_PACK_ROOT\n2. ${pointer}\n`);
  }
  return { releases, packRoot, pointer };
}

test('parsePackUpdateArgs accepts all legacy flags from 0.114.0/0.115.0 deploy and remote updates', () => {
  const opts = parsePackUpdateArgs([
    '--tag', 'v0.116.0',
    '--commit', COMMIT_A,
    '--repo', '/tmp/repo',
    '--root', '/tmp/state',
    '--config', '/tmp/config.json',
    '--issue', 'MONO-1545',
    '--watcher-config', '/tmp/p=/tmp/w.json',
    '--profile', '/tmp/.claude-extra',
    '--codex-home', '/tmp/.codex-alt',
    '--antigravity',
    '--detached',
    '--request-id', 'upd-42',
    '--breaking',
    '--wave',
  ]);
  assert.equal(opts.tag, 'v0.116.0');
  assert.equal(opts.commit, COMMIT_A);
  assert.equal(opts.repo, '/tmp/repo');
  assert.equal(opts.root, '/tmp/state');
  assert.equal(opts.config, '/tmp/config.json');
  assert.equal(opts.issue, 'MONO-1545');
  assert.deepEqual(opts.watcherConfigs, ['/tmp/p=/tmp/w.json']);
  assert.deepEqual(opts.profiles, ['/tmp/.claude-extra']);
  assert.equal(opts.codexHome, '/tmp/.codex-alt');
  assert.equal(opts.antigravity, true);
  assert.equal(opts.detached, true);
  assert.equal(opts.requestId, 'upd-42');
  assert.throws(() => parsePackUpdateArgs(['--unknown-flag']), /неизвестный параметр/);
});

test('enqueue delegates to bin/mono install, preserves deploy/pack.md fields without operationId/workbench, and never writes under workbench/', async t => {
  const f = makeTmp(t);
  const wbDir = path.join(f.root, 'workbench');
  fs.mkdirSync(wbDir, { recursive: true });
  const productsFile = path.join(wbDir, 'products.json');
  fs.writeFileSync(productsFile, '[{"product":"demo"}]\n');

  const seenCalls = [];
  const res = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    repo: '/tmp/tag-copy',
    config: '/tmp/mono.config.json',
    issue: 'MONO-1545',
    watcherConfigs: ['/tmp/a=/tmp/b'],
    profiles: [path.join(f.home, '.claude')],
    antigravity: true,
    detached: true,
  }, {
    runInstaller: (bin, args, env) => {
      seenCalls.push({ bin, args, legacyRoot: env.MONO_LEGACY_STATE_ROOT });
      seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
      return {
        status: 0,
        stdout: JSON.stringify({
          outcome: 'installed',
          version: '0.116.0',
          commit: COMMIT_A,
          places: [
            { kind: 'claude', place: path.join(f.home, '.claude'), expected: '0.116.0', actual: '0.116.0', verified: true },
            { kind: 'codex', place: path.join(f.home, '.codex'), expected: '0.116.0', actual: '0.116.0', verified: true },
          ],
          reason: '',
          machines: [],
        }) + '\n',
        stderr: 'mono install: готово\n',
      };
    },
  });

  assert.equal(seenCalls.length, 1);
  assert.deepEqual(seenCalls[0].args, ['install', '0.116.0', '--antigravity', '--profile', path.join(f.home, '.claude')]);
  assert.equal(seenCalls[0].legacyRoot, f.root);

  // Fields read by deploy.mjs and skills/deploy/references/pack.md
  assert.equal(res.code, 0);
  assert.equal(res.outcome, 'installed');
  assert.equal(res.state, 'active');
  assert.equal(res.version, '0.116.0');
  assert.equal(res.tag, 'v0.116.0');
  assert.equal(res.commit, COMMIT_A);
  assert.ok(res.requestId.startsWith('mono-0.116.0-'));
  assert.deepEqual(res.selected, { tag: 'v0.116.0', commit: COMMIT_A });
  assert.deepEqual(res.machines, []);
  assert.equal(res.installedEverywhere, true);
  assert.equal(Object.hasOwn(res, 'operationId'), false, 'must not emit removed legacy operationId field');
  assert.equal(Object.hasOwn(res, 'workbench'), false, 'must not emit removed legacy workbench field');
  assert.match(res.summary, /Mono обновлён до 0\.116\.0/);

  // Nothing created or rewritten under workbench/
  assert.deepEqual(fs.readdirSync(wbDir), ['products.json']);
  assert.equal(fs.readFileSync(productsFile, 'utf8'), '[{"product":"demo"}]\n');
});

test('enqueue fails on commit mismatch, non-zero installer exit, or failed remote machine, and cleans own copy on success', async t => {
  const f = makeTmp(t);
  const ownCopy = path.join(f.tmp, 'own-copy');
  fs.mkdirSync(ownCopy, { recursive: true });

  // Commit mismatch stops with code 1 and leaves ownCopy intact
  const mismatch = await enqueueUpdateEverywhere({
    home: f.home,
    tag: 'v0.116.0',
    commit: COMMIT_B,
    repo: ownCopy,
    env: { ...process.env, MONO_UPDATE_OWN_COPY: ownCopy },
  }, {
    runInstaller: () => {
      seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
      return {
        status: 0,
        stdout: JSON.stringify({ outcome: 'installed', version: '0.116.0', commit: COMMIT_A, places: [], reason: '', machines: [] }) + '\n',
        stderr: '',
      };
    },
  });
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.state, 'failed');
  assert.equal(mismatch.installedEverywhere, false);
  assert.match(mismatch.reason, /коммит установленного выпуска/);
  assert.equal(fs.existsSync(ownCopy), true);

  // Remote machine failure (both native outcome:'stopped' and legacy ok:false) sets code=1 and installedEverywhere=false
  const remoteFail = await enqueueUpdateEverywhere({
    home: f.home,
    tag: 'v0.116.0',
    commit: COMMIT_A,
  }, {
    runInstaller: () => ({
      status: 1,
      stdout: JSON.stringify({
        outcome: 'installed', version: '0.116.0', commit: COMMIT_A, places: [], reason: '',
        machines: [{ name: 'second', outcome: 'stopped', version: '', places: [], reason: 'unreachable' }],
      }) + '\n',
      stderr: '',
    }),
  });
  assert.equal(remoteFail.code, 1);
  assert.equal(remoteFail.installedEverywhere, false);
  assert.equal(remoteFail.machines.length, 1);

  // Successful run with MONO_UPDATE_OWN_COPY removes the disposable copy
  const ok = await enqueueUpdateEverywhere({
    home: f.home,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    repo: ownCopy,
    env: { ...process.env, MONO_UPDATE_OWN_COPY: ownCopy },
  }, {
    runInstaller: () => ({
      status: 0,
      stdout: JSON.stringify({ outcome: 'installed', version: '0.116.0', commit: COMMIT_A, places: [], reason: '', machines: [] }) + '\n',
      stderr: '',
    }),
  });
  assert.equal(ok.code, 0);
  assert.equal(ok.installedEverywhere, true);
  assert.equal(fs.existsSync(ownCopy), false);
});

test('status reads current.json and installed places without writing anything, and detects version drift', async t => {
  const f = makeTmp(t);
  const empty = await readUpdateStatusEverywhere(f.root, 'upd-1', { home: f.home, env: { HOME: f.home } });
  assert.equal(empty.code, 1);
  assert.equal(empty.found, false);
  assert.equal(empty.installedEverywhere, false);

  seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
  const ok = await readUpdateStatusEverywhere(f.root, 'upd-1', { home: f.home, env: { HOME: f.home } });
  assert.equal(ok.code, 0);
  assert.equal(ok.found, true);
  assert.equal(ok.requestId, 'upd-1');
  assert.equal(ok.state, 'active');
  assert.equal(ok.installedEverywhere, true);
  assert.deepEqual(ok.selected, { tag: 'v0.116.0', commit: COMMIT_A });
  assert.equal(ok.places.length, 2);
  assert.ok(ok.places.every(p => p.verified && p.actual === '0.116.0'));

  // Drift in Claude profile is reported as failed
  seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A, claudeVersion: '0.114.0' });
  const drifted = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(drifted.code, 0);
  assert.equal(drifted.state, 'failed');
  assert.equal(drifted.installedEverywhere, false);
  assert.match(drifted.reason, /claude/);
});

test('CLI enqueue and status work end-to-end with stub MONO_BIN and preserve exit codes', t => {
  const f = makeTmp(t);
  const monoStub = path.join(f.tmp, 'mono-stub');
  fs.writeFileSync(monoStub, `#!/bin/sh
echo "mono install: прогресс" >&2
printf '%s\\n' '{"outcome":"installed","version":"0.116.0","commit":"${COMMIT_A}","places":[],"reason":"","machines":[]}'
exit 0
`, { mode: 0o755 });
  seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });

  const enq = spawnSync(process.execPath, [
    PACK_UPDATE_SCRIPT, 'enqueue', '--tag', 'v0.116.0', '--root', f.root, '--detached', '--antigravity',
  ], { env: { ...process.env, HOME: f.home, MONO_BIN: monoStub }, encoding: 'utf8' });
  assert.equal(enq.status, 0, enq.stderr);
  assert.match(enq.stderr, /mono install: прогресс/);
  const enqOut = JSON.parse(enq.stdout.trim());
  assert.equal(enqOut.code, 0);
  assert.equal(enqOut.state, 'active');
  assert.equal(enqOut.installedEverywhere, true);

  const st = spawnSync(process.execPath, [
    PACK_UPDATE_SCRIPT, 'status', '--root', f.root, '--request-id', enqOut.requestId,
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' });
  assert.equal(st.status, 0, st.stderr);
  const stOut = JSON.parse(st.stdout.trim());
  assert.equal(stOut.state, 'active');
  assert.equal(stOut.installedEverywhere, true);
  assert.deepEqual(stOut.selected, { tag: 'v0.116.0', commit: COMMIT_A });

  assert.equal(formatUpdateSummary({ state: 'active', version: '0.116.0' }), 'Mono обновлён до 0.116.0');
  assert.match(formatUpdateSummary({ state: 'rolled-back', version: '0.116.0', reason: 'test' }), /откатилось: test/);
  assert.match(formatUpdateSummary({ state: 'unknown', version: '0.116.0', reason: 'нет записи' }), /неизвестно: нет записи/);
});

test('round-1 review: unverified place (Antigravity failure) makes enqueue fail consistently with status', async t => {
  const f = makeTmp(t);
  const agyDir = path.join(f.home, '.gemini/config/plugins/mono');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'VERSION'), '0.115.0\n');

  const res = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    antigravity: true,
  }, {
    runInstaller: () => {
      seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
      return {
        status: 0,
        stdout: JSON.stringify({
          outcome: 'installed',
          version: '0.116.0',
          commit: COMMIT_A,
          places: [
            { kind: 'claude', place: path.join(f.home, '.claude'), expected: '0.116.0', actual: '0.116.0', verified: true },
            { kind: 'codex', place: path.join(f.home, '.codex'), expected: '0.116.0', actual: '0.116.0', verified: true },
            { kind: 'antigravity', place: agyDir, expected: '0.116.0', actual: '0.115.0', verified: false, reason: 'agy error' },
          ],
          reason: 'agy error',
          machines: [],
        }) + '\n',
        stderr: '',
      };
    },
  });

  assert.equal(res.code, 1);
  assert.equal(res.state, 'failed');
  assert.equal(res.installedEverywhere, false);
  assert.match(res.reason, /antigravity|agy error/);

  const st = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(st.state, 'failed');
  assert.equal(st.installedEverywhere, false);
  assert.ok(st.places.some(p => p.kind === 'antigravity' && p.verified === false));
});

test('round-1 review: multiple --profile flags pass all profiles and report unverified/missing profiles, plus warn on --remove-place/--source', async t => {
  const f = makeTmp(t);
  const p1 = path.join(f.tmp, 'prof-1');
  const p2 = path.join(f.tmp, 'prof-2');
  const pMissing = path.join(f.tmp, 'prof-missing');
  fs.mkdirSync(path.join(p1, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(p2, 'plugins'), { recursive: true });

  const warnings = [];
  let capturedArgs = null;
  const okBoth = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    profiles: [p1, p2],
    source: 'legacy-src',
    removePlaces: ['/tmp/old'],
  }, {
    onWarn: msg => warnings.push(msg),
    runInstaller: (_bin, args) => {
      capturedArgs = args;
      seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
      return {
        status: 0,
        stdout: JSON.stringify({
          outcome: 'installed',
          version: '0.116.0',
          commit: COMMIT_A,
          places: [
            { kind: 'claude', place: p1, expected: '0.116.0', actual: '0.116.0', verified: true },
            { kind: 'claude', place: p2, expected: '0.116.0', actual: '0.116.0', verified: true },
          ],
          reason: '',
          machines: [],
        }) + '\n',
        stderr: '',
      };
    },
  });
  assert.deepEqual(capturedArgs, ['install', '0.116.0', '--profile', p1, '--profile', p2]);
  assert.equal(okBoth.code, 0);
  assert.equal(okBoth.installedEverywhere, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /--source.*--remove-place/);

  // Missing/uninstalled second profile must appear as verified:false and prevent active/installedEverywhere
  const partial = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    profiles: [p1, pMissing],
  }, {
    runInstaller: () => ({
      status: 0,
      stdout: JSON.stringify({
        outcome: 'installed',
        version: '0.116.0',
        commit: COMMIT_A,
        places: [{ kind: 'claude', place: p1, expected: '0.116.0', actual: '0.116.0', verified: true }],
        reason: '',
        machines: [],
      }) + '\n',
      stderr: '',
    }),
  });
  assert.equal(partial.code, 1);
  assert.equal(partial.state, 'failed');
  assert.equal(partial.installedEverywhere, false);
  assert.ok(partial.places.some(p => p.place === pMissing && p.verified === false));
});

test('round-1 review: status with machines.json handles failed machine, direct-install success, missing/corrupt/other-version record, and failed --request-id', async t => {
  const f = makeTmp(t);
  seedInstalledState(f.home, { version: '0.115.0', commit: COMMIT_B });
  const mh = path.join(f.home, '.mono');
  atomicJson(path.join(mh, 'machines.json'), [{ ssh: 'second-mac', args: [], path: '' }]);

  // 1. status without .machines-status.json -> unknown, installedEverywhere: false, advises `mono install 0.115.0`
  const noRec = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(noRec.state, 'unknown');
  assert.equal(noRec.installedEverywhere, false);
  assert.match(noRec.reason, /mono install 0\.115\.0/);
  assert.equal(noRec.machines.length, 1);
  assert.equal(noRec.machines[0].name, 'second-mac');

  // 2. status with corrupt .machines-status.json -> unknown
  const msFile = path.join(mh, 'releases/.machines-status.json');
  fs.writeFileSync(msFile, '{corrupt json');
  const badRec = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(badRec.state, 'unknown');
  assert.equal(badRec.installedEverywhere, false);
  assert.match(badRec.reason, /mono install 0\.115\.0/);

  // 3. status with .machines-status.json for another version -> unknown
  atomicJson(msFile, {
    schema: 1, version: '0.114.0', commit: 'c'.repeat(40), action: 'install', allOk: true,
    machines: [{ name: 'second-mac', outcome: 'installed', version: '0.114.0', places: [], reason: '' }],
  });
  const otherVer = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(otherVer.state, 'unknown');
  assert.equal(otherVer.installedEverywhere, false);
  assert.match(otherVer.reason, /0\.114\.0/);
  assert.match(otherVer.reason, /mono install 0\.115\.0/);

  // 4. Failed enqueue before switching current.json (old 0.115.0 remains) -> status --request-id returns that failed request, not active 0.115.0
  const failedEnq = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    requestId: 'req-fail-116',
  }, {
    runInstaller: () => ({
      status: 1,
      stdout: JSON.stringify({ outcome: 'stopped', version: '0.116.0', commit: '', places: [], reason: 'нет сети', machines: [] }) + '\n',
      stderr: '',
    }),
  });
  assert.equal(failedEnq.code, 1);
  assert.equal(failedEnq.state, 'failed');
  const reqStatus = await readUpdateStatusEverywhere(f.root, 'req-fail-116', { home: f.home, env: { HOME: f.home } });
  assert.equal(reqStatus.state, 'failed');
  assert.equal(reqStatus.version, '0.116.0');
  assert.equal(reqStatus.installedEverywhere, false);
  assert.match(reqStatus.reason, /нет сети/);

  // 5. Enqueue installs locally to 0.116.0 but remote second-mac fails -> status reflects failed machine & installedEverywhere: false
  const remoteFail = await enqueueUpdateEverywhere({
    home: f.home,
    root: f.root,
    tag: 'v0.116.0',
    commit: COMMIT_A,
    requestId: 'req-remote-fail',
  }, {
    runInstaller: () => {
      seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
      return {
        status: 1,
        stdout: JSON.stringify({
          outcome: 'installed',
          version: '0.116.0',
          commit: COMMIT_A,
          places: [
            { kind: 'claude', place: path.join(f.home, '.claude'), expected: '0.116.0', actual: '0.116.0', verified: true },
            { kind: 'codex', place: path.join(f.home, '.codex'), expected: '0.116.0', actual: '0.116.0', verified: true },
          ],
          reason: '',
          machines: [{ name: 'second-mac', outcome: 'stopped', version: '', places: [], reason: 'ssh unreachable' }],
        }) + '\n',
        stderr: '',
      };
    },
  });
  assert.equal(remoteFail.code, 1);
  assert.equal(remoteFail.installedEverywhere, false);
  const stAfterFail = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(stAfterFail.state, 'failed');
  assert.equal(stAfterFail.installedEverywhere, false);
  assert.equal(stAfterFail.machines.length, 1);
  assert.equal(stAfterFail.machines[0].name, 'second-mac');
  assert.match(stAfterFail.reason, /second-mac/);

  // 6. Direct `bin/mono install` succeeds on second-mac and updates .machines-status.json -> status becomes active & installedEverywhere: true
  atomicJson(msFile, {
    schema: 1, version: '0.116.0', commit: COMMIT_A, action: 'install', allOk: true,
    machines: [{ name: 'second-mac', outcome: 'installed', version: '0.116.0', places: [], reason: '' }],
  });
  const stAfterOk = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(stAfterOk.state, 'active');
  assert.equal(stAfterOk.installedEverywhere, true);
  assert.equal(stAfterOk.machines.length, 1);
  assert.equal(stAfterOk.machines[0].outcome, 'installed');
});

test('round-2 safety net: kill -9 mid-remote-dispatch clears stale .machines-status.json so status does not report installedEverywhere=true', async t => {
  const nativeEnv = resolveNativeBin({ label: 'pack-update', direct: true });
  const nativeBin = nativeEnv.bin;
  if (!nativeBin) {
    t.skip(nativeEnv.skipReason || 'native mono binary unavailable');
    return;
  }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pack-k9-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const home = path.join(tmp, 'home');
  const fakeBin = path.join(tmp, 'fake-bin');
  const mirror = path.join(tmp, 'mirror');
  const root = path.join(tmp, 'product');
  const releases = path.join(home, '.mono', 'releases');
  const relDir = path.join(releases, COMMIT_A);
  fs.mkdirSync(path.join(home, '.codex', 'skills'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'v0.116.0'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });

  // Build valid 0.116.0 release manifest + tarball in mirror and pre-install it locally
  const verBuf = Buffer.from('0.116.0\n');
  const skillBuf = Buffer.from('# v116\n');
  const blobSha = buf => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
  const core = {
    schema: 1, tag: 'v0.116.0', version: '0.116.0', commit: COMMIT_A,
    tree: 'a'.repeat(40), algorithm: 'sha1', surfaceRevision: 6,
    entryPaths: { skills: 'skills', versionFile: 'VERSION' },
    files: {
      VERSION: { mode: '100644', hash: blobSha(verBuf) },
      'skills/idea/SKILL.md': { mode: '100644', hash: blobSha(skillBuf) },
    },
  };
  const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v);
  const manifest = { ...core, manifestSha256: crypto.createHash('sha256').update(canonical(core)).digest('hex') };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(path.join(mirror, 'v0.116.0', 'mono-0.116.0-manifest.json'), manifestText);

  const stage = path.join(tmp, 'stage');
  fs.mkdirSync(path.join(stage, 'skills', 'idea'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'VERSION'), verBuf);
  fs.writeFileSync(path.join(stage, 'skills', 'idea', 'SKILL.md'), skillBuf);
  const archivePath = path.join(mirror, 'v0.116.0', 'mono-0.116.0-pack.tar.gz');
  execFileSync('tar', ['-czf', archivePath, '-C', stage, 'VERSION', 'skills/idea/SKILL.md']);
  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(
    path.join(mirror, 'v0.116.0', 'SHA256SUMS.txt'),
    `${sha(Buffer.from(manifestText))}  mono-0.116.0-manifest.json\n${sha(fs.readFileSync(archivePath))}  mono-0.116.0-pack.tar.gz\n`,
  );

  // Pre-seed installed release + current.json + stale allOk:true .machines-status.json
  fs.mkdirSync(path.join(relDir, 'skills', 'idea'), { recursive: true });
  fs.writeFileSync(path.join(relDir, 'VERSION'), verBuf);
  fs.writeFileSync(path.join(relDir, 'skills', 'idea', 'SKILL.md'), skillBuf);
  atomicJson(path.join(relDir, 'release-manifest.json'), { ...manifest, installer: 'mono' });
  atomicJson(path.join(releases, 'current.json'), {
    schema: 1, sequence: 1, version: '0.116.0', commit: COMMIT_A, packRoot: relDir,
  });
  fs.symlinkSync(path.join(relDir, 'skills'), path.join(home, '.codex', 'skills', 'mono'));
  const msFile = path.join(releases, '.machines-status.json');
  atomicJson(msFile, {
    schema: 1, version: '0.116.0', commit: COMMIT_A, action: 'install', allOk: true,
    machines: [{ name: 'second-mac', outcome: 'installed', version: '0.116.0', places: [], reason: '' }],
  });
  atomicJson(path.join(home, '.mono', 'machines.json'), [{ ssh: 'second-mac', args: [], path: '' }]);

  const codexStub = path.join(fakeBin, 'codex');
  fs.writeFileSync(codexStub, '#!/bin/sh\necho codex\n', { mode: 0o755 });
  const sshPidFile = path.join(tmp, 'ssh.pid');
  const sshReadyFile = path.join(tmp, 'ssh.ready');
  const sshStub = path.join(fakeBin, 'ssh');
  fs.writeFileSync(sshStub, `#!/bin/sh\nprintf '%s\\n' "$$" > '${sshPidFile}'\nprintf 'ready\\n' > '${sshReadyFile}'\nsleep 30\n`, { mode: 0o755 });

  // Before dispatch starts, status reads the stale allOk:true record
  const before = await readUpdateStatusEverywhere(root, null, { home, env: { HOME: home } });
  assert.equal(before.installedEverywhere, true);

  const child = spawn(nativeBin, ['install', '0.116.0', '--base-url', `file://${mirror}`], {
    env: {
      HOME: home,
      PATH: `${fakeBin}:/usr/bin:/bin`,
      TMPDIR: tmp,
      MONO_VERSION: '0.116.0',
      MONO_PACK_ROOT: REPO_ROOT,
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 25_000;
  while (!fs.existsSync(sshReadyFile) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 40));
  }
  assert.equal(fs.existsSync(sshReadyFile), true, 'fake ssh should have started during remote dispatch');
  child.kill('SIGKILL');
  await new Promise(r => child.once('exit', r));
  if (fs.existsSync(sshPidFile)) {
    const spid = Number(fs.readFileSync(sshPidFile, 'utf8').trim());
    if (Number.isInteger(spid) && spid > 0) {
      try { process.kill(spid, 'SIGKILL'); } catch {}
    }
  }

  const afterKill = await readUpdateStatusEverywhere(root, null, { home, env: { HOME: home } });
  assert.equal(afterKill.installedEverywhere, false);
  assert.equal(afterKill.state, 'unknown');
  assert.match(afterKill.reason, /mono install 0\.116\.0/);
});

test('MONO-1539: removed failed machine no longer keeps status failed, and .pack-update-requests is pruned', async t => {
  const f = makeTmp(t, 'mono-pack-1539-');
  seedInstalledState(f.home, { version: '0.116.0', commit: COMMIT_A });
  const machinesFile = path.join(f.home, '.mono', 'machines.json');
  const msFile = path.join(f.home, '.mono', 'releases', '.machines-status.json');
  atomicJson(machinesFile, [
    { ssh: 'good-mac', args: [], path: '' },
    { ssh: 'removed-mac', args: [], path: '' },
  ]);
  atomicJson(msFile, {
    schema: 1,
    version: '0.116.0',
    commit: COMMIT_A,
    action: 'install',
    allOk: false,
    machines: [
      { name: 'good-mac', outcome: 'installed', version: '0.116.0', places: [], reason: '' },
      { name: 'removed-mac', outcome: 'stopped', version: '', places: [], reason: 'unreachable' },
    ],
  });

  // While removed-mac is listed, status is failed.
  const before = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(before.state, 'failed');
  assert.equal(before.installedEverywhere, false);

  // After removing removed-mac from machines.json, status reports active / installedEverywhere: true.
  atomicJson(machinesFile, [{ ssh: 'good-mac', args: [], path: '' }]);
  const afterRemove = await readUpdateStatusEverywhere(f.root, null, { home: f.home, env: { HOME: f.home } });
  assert.equal(afterRemove.state, 'active');
  assert.equal(afterRemove.installedEverywhere, true);
  assert.equal(afterRemove.machines.length, 1);
  assert.equal(afterRemove.machines[0].name, 'good-mac');

  // Enqueuing 25 requests keeps at most 20 files in .pack-update-requests/.
  const stubRun = () => ({
    status: 0,
    stdout: JSON.stringify({
      outcome: 'installed',
      version: '0.116.0',
      commit: COMMIT_A,
      places: [
        { kind: 'claude', place: path.join(f.home, '.claude'), expected: '0.116.0', actual: '0.116.0', verified: true },
        { kind: 'codex', place: path.join(f.home, '.codex'), expected: '0.116.0', actual: '0.116.0', verified: true },
      ],
      reason: '',
      machines: [{ name: 'good-mac', outcome: 'installed', version: '0.116.0', places: [], reason: '' }],
    }) + '\n',
    stderr: '',
  });
  for (let i = 0; i < 25; i++) {
    await enqueueUpdateEverywhere(
      { root: f.root, tag: 'v0.116.0', commit: COMMIT_A, requestId: `req-${String(i).padStart(2, '0')}`, home: f.home, env: { HOME: f.home } },
      { runInstaller: stubRun },
    );
  }
  const reqDir = path.join(f.home, '.mono', 'releases', '.pack-update-requests');
  const kept = fs.readdirSync(reqDir).filter(name => name.endsWith('.json'));
  assert.ok(kept.length <= 20, `expected <= 20 request records, got ${kept.length}`);

  // If .pack-update-requests is a symlink, never prune or write through it.
  const externalDir = path.join(f.tmp, 'external-requests');
  fs.mkdirSync(externalDir, { recursive: true });
  for (let i = 0; i < 25; i++) {
    fs.writeFileSync(path.join(externalDir, `keep-${String(i).padStart(2, '0')}.json`), '{}\n');
  }
  fs.rmSync(reqDir, { recursive: true, force: true });
  fs.symlinkSync(externalDir, reqDir);
  await enqueueUpdateEverywhere(
    { root: f.root, tag: 'v0.116.0', commit: COMMIT_A, requestId: 'req-symlink', home: f.home, env: { HOME: f.home } },
    { runInstaller: stubRun },
  );
  assert.equal(fs.readdirSync(externalDir).filter(name => name.endsWith('.json')).length, 25);
});
