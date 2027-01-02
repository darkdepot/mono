import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, monoLauncherEnv, resolveNativeBin } from './mono-parity.mjs';
import { cleanQaWorkspace, ensureQaWorkspace, sweepQaWorkspaces, workspaceRecordFile } from './qa-workspace.mjs';
import { SESSION_TEMP_MARKER_FILE, readSessionTempMarker, sweepSessionTempDirs } from './session-temp.mjs';
import { checkQaVideo, convertQaVideo, requireVideoTools } from './qa-video.mjs';
import { withLockSync } from './runtime.mjs';
import { withTaskMutex } from './qa-mutex.mjs';

const FIXTURE_FILE = path.join(REPO_ROOT, 'scripts/test-fixtures/qa-stand-parity.json');
const NATIVE = resolveNativeBin({ label: 'qa-stand-parity', direct: true });

function assertInTemp(tempRoot, target) {
  const realRoot = fs.realpathSync(tempRoot);
  assert.ok(path.isAbsolute(target) && target.startsWith(realRoot + path.sep), `refusing path outside temp root: ${target}`);
}

function makeScratch(t, prefix = 'mono-qa-stand-parity-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const tempRoot = path.join(dir, 'session-temp-root');
  const stateRoot = path.join(dir, '.mono');
  const root = path.join(stateRoot, 'orchestrator', 'demo');
  const repo = path.join(dir, 'repo');
  for (const d of [home, tempRoot, root, repo]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'init');
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'feat (PAR-1)');
  const head = git(repo, 'rev-parse', 'HEAD');
  const env = monoLauncherEnv({ ...process.env, HOME: home, MONO_SESSION_TEMP_ROOT: tempRoot, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' });
  const mono = (args, opts = {}) => spawnSync(NATIVE.bin, args, { encoding: 'utf8', env: opts.env ?? env, cwd: opts.cwd ?? repo });
  return { dir, home, tempRoot, stateRoot, root, repo, base, head, env, git, mono };
}

test('cross-version QA workspace parity: old JS creates -> new Blood cleans, and new Blood creates -> old JS cleans', (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t);

  // 1. Old JS creates workspace -> new Blood `mono qa clean` removes it and keeps evidence.
  const jsId = randomUUID();
  const jsWs = ensureQaWorkspace({ root: f.root, issue: 'CROSS-1', head: f.head, scope: 'task', launchId: jsId });
  assertInTemp(f.dir, jsWs);
  fs.writeFileSync(path.join(jsWs, 'tmp', 'artifact.bin'), 'js-made');
  const jsClean = f.mono(['qa', 'clean', '--root', f.root, '--issue', 'CROSS-1', '--head', f.head, '--launch-id', jsId]);
  assert.equal(jsClean.status, 0, jsClean.stderr);
  assert.equal(JSON.parse(jsClean.stdout).removed, 1);
  assert.equal(fs.existsSync(jsWs), false);
  assert.equal(fs.existsSync(workspaceRecordFile(f.root, 'CROSS-1', f.head, jsId)), false);

  // 2. New Blood `mono qa copy` creates stand -> old JS `cleanQaWorkspace` removes it and keeps evidence.
  const bloodCopy = f.mono(['qa', 'copy', '--root', f.root, '--issue', 'CROSS-2', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(bloodCopy.status, 0, bloodCopy.stderr);
  const out = JSON.parse(bloodCopy.stdout);
  assertInTemp(f.dir, out.workspace);
  const jsRow = cleanQaWorkspace({ root: f.root, issue: 'CROSS-2', head: f.head, scope: 'task', launchId: out.launchId });
  assert.equal(jsRow.action, 'remove');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(out.evidence), true);

  // 3. New Blood `mono session-temp` creates folder -> old JS `sweepSessionTempDirs` removes after worktree vanishes;
  //    and old JS marker format is reused by `mono session-temp` and swept by `mono qa copy`.
  const wtRoot = path.join(f.home, '.linear', 'local-coding-worker', 'worktrees');
  const anchor = path.join(wtRoot, 'darkdepot', 'mono-anchor');
  const wtA = path.join(wtRoot, 'darkdepot', 'mono-a');
  const wtB = path.join(wtRoot, 'darkdepot', 'mono-b');
  for (const d of [anchor, wtA, wtB]) fs.mkdirSync(d, { recursive: true });
  const stA = f.mono(['session-temp'], { cwd: wtA });
  assert.equal(stA.status, 0, stA.stderr);
  const dirA = stA.stdout.trim();
  assertInTemp(f.tempRoot, dirA);
  assert.deepEqual(readSessionTempMarker(dirA), { version: 1, worktree: wtA, gitDir: null });
  fs.rmSync(wtA, { recursive: true, force: true });
  const jsSwept = sweepSessionTempDirs({ root: f.root, home: f.home, tempRoot: f.tempRoot, env: f.env });
  assert.ok(jsSwept.some(r => r.path === dirA && r.action === 'remove'));
  assert.equal(fs.existsSync(dirA), false);

  // Old JS-style marker on disk -> reused by Blood `mono session-temp`, then swept by Blood `mono qa copy` once wtB vanishes.
  const dirB = path.join(f.tempRoot, 'mono', 'darkdepot-mono-b');
  fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dirB, SESSION_TEMP_MARKER_FILE), `${JSON.stringify({ version: 1, worktree: wtB, gitDir: null })}\n`, { mode: 0o600 });
  const reuseB = f.mono(['session-temp'], { cwd: wtB });
  assert.equal(reuseB.status, 0, reuseB.stderr);
  assert.equal(reuseB.stdout.trim(), dirB);
  fs.rmSync(wtB, { recursive: true, force: true });
  const bloodSweep = f.mono(['qa', 'copy', '--root', f.root, '--issue', 'CROSS-3', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(bloodSweep.status, 0, bloodSweep.stderr);
  assert.equal(fs.existsSync(dirB), false);

  // 4. Old JS `sweepQaWorkspaces` cleans Blood-created stand for CROSS-3.
  const swept = sweepQaWorkspaces({ root: f.root, issue: 'CROSS-3' });
  assert.ok(swept.some(r => r.issue === 'CROSS-3' && r.action === 'remove'));
});

test('shared qa-stand-parity.json video cases match both JS qa-video.mjs and native mono qa video', (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const f = makeScratch(t, 'mono-qa-vid-parity-');
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const writeTool = (name, script) => {
    const p = path.join(bin, name);
    fs.writeFileSync(p, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };
  writeTool('agg', 'if [ "$1" = "--version" ]; then exit 0; fi\nout=""\nfor a in "$@"; do out="$a"; done\nprintf "GIF89a" > "$out"');
  writeTool('ffmpeg', `if [ "$1" = "-version" ]; then exit 0; fi
if [ "$1" = "-v" ] && [ "$3" = "-nostdin" ] && [ "$4" = "-xerror" ]; then
  if [ "$DECODE_FAIL" = "1" ]; then echo "corrupt stream" >&2; exit 1; fi
  exit 0
fi
if [ "$FAIL_FFMPEG" = "1" ]; then echo "encoder failed" >&2; exit 1; fi
out=""
for a in "$@"; do out="$a"; done
printf "MP4DATA" > "$out"`);
  writeTool('ffprobe', `if [ "$1" = "-version" ]; then exit 0; fi
case "$PROBE_MODE" in
  bad-format) echo '{"streams":[{"nb_frames":"10","nb_read_packets":"10"}],"format":{"format_name":"matroska,webm"}}';;
  truncated) echo '{"streams":[{"nb_frames":"10","nb_read_packets":"7"}],"format":{"format_name":"mov,mp4,m4a"}}';;
  empty) echo '{"streams":[{"nb_frames":"0","nb_read_packets":"0"}],"format":{"format_name":"mov,mp4,m4a"}}';;
  fail) echo "invalid data" >&2; exit 1;;
  *) echo '{"streams":[{"nb_frames":"12","nb_read_packets":"12"}],"format":{"format_name":"mov,mp4,m4a"}}';;
esac`);

  const toolEnv = { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}` };
  const prevPath = process.env.PATH;
  process.env.PATH = toolEnv.PATH;
  t.after(() => {
    process.env.PATH = prevPath;
    delete process.env.PROBE_MODE;
    delete process.env.DECODE_FAIL;
    delete process.env.FAIL_FFMPEG;
  });

  // Shared check cases against both JS checkQaVideo and native `mono qa video`
  const cast = path.join(f.dir, 'term.cast');
  fs.writeFileSync(cast, '{"version":2}\n');
  for (const c of fix.videoCheckCases) {
    const mp4 = path.join(f.dir, `${c.name.replace(/\W+/g, '-')}.mp4`);
    process.env.PROBE_MODE = c.probeMode;
    process.env.DECODE_FAIL = c.decodeFail ? '1' : '0';
    const natRes = f.mono(['qa', 'video', '--from', cast, '--to', mp4], {
      env: { ...toolEnv, PROBE_MODE: c.probeMode, DECODE_FAIL: c.decodeFail ? '1' : '0' },
    });
    if (c.expectOk) {
      assert.equal(natRes.status, 0, `${c.name}: ${natRes.stderr}`);
      assert.equal(JSON.parse(natRes.stdout).mainVideo, mp4);
      assert.doesNotThrow(() => checkQaVideo(mp4));
    } else {
      assert.equal(natRes.status, 1, c.name);
      assert.match(natRes.stderr, new RegExp(c.errorMatch), c.name);
      assert.equal(fs.existsSync(mp4), false, `${c.name}: failed conversion/check must not leave corrupt mp4`);
      fs.writeFileSync(mp4, 'MP4DATA');
      assert.throws(() => checkQaVideo(mp4), new RegExp(c.errorMatch), c.name);
    }
  }

  // On conversion error, prior MP4 steps aside to .old and is never served as new.
  const keepMp4 = path.join(f.dir, 'prior.mp4');
  fs.writeFileSync(keepMp4, 'OLD-VIDEO');
  const failConv = f.mono(['qa', 'video', '--from', cast, '--to', keepMp4], {
    env: { ...toolEnv, FAIL_FFMPEG: '1' },
  });
  assert.equal(failConv.status, 1);
  assert.match(failConv.stderr, /видео не переведено в MP4, ffmpeg: encoder failed/);
  assert.equal(fs.existsSync(keepMp4), false);
  assert.equal(fs.readFileSync(`${keepMp4}.old`, 'utf8'), 'OLD-VIDEO');

  // Missing agg reports exact brew install hint before touching target.
  fs.unlinkSync(path.join(bin, 'agg'));
  const missEnv = { ...f.env, PATH: bin };
  process.env.PATH = bin;
  assert.throws(() => requireVideoTools('cast'), /QA не начата:.*agg.*brew install agg/);
  const missNat = f.mono(['qa', 'video', '--from', cast, '--to', path.join(f.dir, 'no-agg.mp4')], { env: missEnv });
  assert.equal(missNat.status, 1);
  assert.match(missNat.stderr, /QA не начата:.*agg.*brew install agg/);
});

test('shared qa-stand-parity.json release-scope and live-run parity plus cross-runtime lock interop', (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const f = makeScratch(t, 'mono-qa-rs-parity-');

  const fromSha = f.head;
  for (const c of fix.releaseScopeCommits) {
    fs.writeFileSync(path.join(f.repo, c.file), `${c.message}\n`);
    f.git(f.repo, 'add', '.');
    f.git(f.repo, 'commit', '-m', c.message);
  }
  const toSha = f.git(f.repo, 'rev-parse', 'HEAD');

  const rs = f.mono(['qa', 'release-scope', '--root', f.root, '--repo', f.repo, '--from', fromSha, '--to', toSha, '--risks', JSON.stringify(fix.releaseScopeRisks)]);
  assert.equal(rs.status, 0, rs.stderr);
  const scope = JSON.parse(rs.stdout);
  assert.deepEqual(scope.changes.map(c => c.issue), fix.releaseScopeExpectedOrder);
  assert.equal(scope.changes[0].risk, 'risky');
  assert.equal(scope.changes[1].risk, null);
  assert.equal(scope.changes[2].risk, 'standard');
  assert.equal(scope.changes[2].commits.length, 2);

  // Bad live-run URLs rejected
  for (const bad of fix.badLiveRunUrls) {
    const res = f.mono(['qa', 'live-run', '--root', f.root, '--issue', 'EX-1', '--head', toSha, '--outcome', 'passed', '--report', bad.url]);
    assert.equal(res.status, 1, bad.url);
    assert.match(res.stderr, new RegExp(bad.pattern), bad.url);
  }

  // live-run writes under <head>.json.lock and sees Node's withLockSync lock!
  const liveFile = path.join(f.root, 'qa', 'EX-1', 'live-run', `${toSha}.json`);
  fs.mkdirSync(path.dirname(liveFile), { recursive: true });
  const holderScript = path.join(f.dir, 'hold-lock.mjs');
  const readyFile = path.join(f.dir, 'lock-ready');
  fs.writeFileSync(holderScript, `import fs from 'node:fs';
import { withLockSync } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/runtime.mjs'))};
withLockSync(${JSON.stringify(`${liveFile}.lock`)}, () => {
  fs.writeFileSync(${JSON.stringify(readyFile)}, 'held');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
});
`);
  const holder = spawn(process.execPath, [holderScript], { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(readyFile) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(fs.existsSync(readyFile), true, 'Node lock holder did not start');
  const start = Date.now();
  const lrRes = f.mono(['qa', 'live-run', '--root', f.root, '--issue', 'EX-1', '--head', toSha, '--outcome', 'passed', '--report', 'https://linear.app/space-a/issue/EX-1#comment-1', '--session', 'ignored']);
  const elapsed = Date.now() - start;
  assert.equal(lrRes.status, 0, lrRes.stderr);
  assert.ok(elapsed >= 300, `mono qa live-run must wait for Node's <head>.json.lock (elapsed=${elapsed}ms)`);
  assert.equal(JSON.parse(fs.readFileSync(liveFile, 'utf8')).outcome, 'passed');
  try { holder.kill('SIGKILL'); } catch {}

  // copy writes under host-mutex.db and sees Node's withTaskMutex!
  const mxReady = path.join(f.dir, 'mx-ready');
  const mxScript = path.join(f.dir, 'hold-mx.mjs');
  fs.writeFileSync(mxScript, `import fs from 'node:fs';
import { withTaskMutex } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/qa-mutex.mjs'))};
withTaskMutex(${JSON.stringify(f.root)}, 'LOCK-1', () => {
  fs.writeFileSync(${JSON.stringify(mxReady)}, 'held');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
});
`);
  const mxHolder = spawn(process.execPath, [mxScript], { stdio: 'ignore' });
  const mxDeadline = Date.now() + 5000;
  while (!fs.existsSync(mxReady) && Date.now() < mxDeadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(fs.existsSync(mxReady), true, 'Node SQLite mutex holder did not start');
  const mxStart = Date.now();
  const copyRes = f.mono(['qa', 'copy', '--root', f.root, '--issue', 'LOCK-1', '--head', toSha, '--base', fromSha, '--source', f.repo, '--session', 'ignored']);
  const mxElapsed = Date.now() - mxStart;
  assert.equal(copyRes.status, 0, copyRes.stderr);
  assert.ok(mxElapsed >= 300, `mono qa copy must wait for Node's host-mutex.db (elapsed=${mxElapsed}ms)`);
  try { mxHolder.kill('SIGKILL'); } catch {}
  assert.equal(withTaskMutex(f.root, 'LOCK-1', () => 'free'), 'free');
});

test('SIGINT/SIGTERM during mono qa copy leaves no half-baked copy under final name and preserves signal exit code', async (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t, 'mono-qa-sig-');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(f.dir, 'sig-bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [sig, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const marker = path.join(f.dir, `fetch-started-${sig}`);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "fetch" ]; then
    echo 1 > ${JSON.stringify(marker)}
    sleep 30
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
    const launchId = randomUUID();
    const child = spawn(NATIVE.bin, [
      'qa', 'copy', '--root', f.root, '--issue', 'SIG-1', '--head', f.head, '--base', f.base,
      '--launch-id', launchId, '--name', `copy-${sig.toLowerCase()}`, '--source', f.repo,
    ], {
      cwd: f.repo,
      env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}` },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(fs.existsSync(marker), true, `${sig}: copy did not reach git fetch`);
    child.kill(sig);
    const [code, termSig] = await once(child, 'close');
    assert.ok(code === expectedCode || termSig === sig, `${sig}: expected exit ${expectedCode} or signal ${sig}, got code=${code} sig=${termSig}`);
    const recFile = workspaceRecordFile(f.root, 'SIG-1', f.head, launchId);
    if (fs.existsSync(recFile)) {
      const ws = JSON.parse(fs.readFileSync(recFile, 'utf8')).path;
      assert.equal(fs.existsSync(path.join(ws, `copy-${sig.toLowerCase()}`)), false, `${sig}: half-baked copy must not appear under final name`);
    }
  }
});

test('R1 #1: symlink swap during mono qa clean and session-temp sweep deletes zero files in sibling victim', async (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t, 'mono-qa-r1-sym-');

  // Helper to populate a victim dir with matching subdir names so path-based traversal through a swapped symlink would wipe them.
  const makeVictim = (name, prefix, dirs, perDir) => {
    const v = path.join(f.dir, name);
    for (let i = 0; i < dirs; i++) {
      const sub = path.join(v, `${prefix}-${i}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let j = 0; j < perDir; j++) fs.writeFileSync(path.join(sub, `v-${j}.txt`), 'keep');
    }
    return v;
  };
  const countFiles = (d) => {
    let total = 0;
    for (const sub of fs.readdirSync(d)) {
      const full = path.join(d, sub);
      if (fs.lstatSync(full).isDirectory()) total += fs.readdirSync(full).length;
    }
    return total;
  };

  // A) Symlink swap race during `mono qa clean` on a workspace with matching subdir names (`dir-0`..`dir-19`).
  const victimA = makeVictim('victim-ws', 'dir', 20, 10);
  const created = f.mono(['qa', 'copy', '--root', f.root, '--issue', 'RACE-1', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(created.status, 0, created.stderr);
  const ws = JSON.parse(created.stdout).workspace;
  assertInTemp(f.dir, ws);
  for (let i = 0; i < 20; i++) {
    const sub = path.join(ws, `dir-${i}`);
    fs.mkdirSync(sub, { recursive: true });
    for (let j = 0; j < 100; j++) fs.writeFileSync(path.join(sub, `f-${j}.txt`), 'payload');
  }
  const asideA = path.join(f.dir, 'aside-ws');
  const childA = spawn(NATIVE.bin, ['qa', 'clean', '--root', f.root, '--issue', 'RACE-1'], { env: f.env, stdio: 'pipe' });
  let swappedA = false;
  let runningA = true;
  childA.once('close', () => { runningA = false; });
  while (runningA) {
    if (!swappedA && fs.existsSync(ws) && !fs.lstatSync(ws).isSymbolicLink()) {
      let entries;
      try { entries = fs.readdirSync(ws); } catch { entries = []; }
      if (entries.length < 23) {
        try {
          fs.renameSync(ws, asideA);
          fs.symlinkSync(victimA, ws);
          swappedA = true;
        } catch {}
      }
    }
    await new Promise(r => setImmediate(r));
  }
  assert.equal(swappedA, true, 'race harness must actually swap workspace to symlink mid-delete');
  assert.equal(countFiles(victimA), 200, 'victim sibling folder must lose ZERO files when workspace is swapped to symlink');

  // B) Symlink swap race on `.mono-sweep-*` during session-temp sweep (triggered by `mono qa copy`).
  const victimB = makeVictim('victim-st', 'd', 20, 10);
  const wtRoot = path.join(f.home, '.linear/local-coding-worker/worktrees/darkdepot');
  const wtLive = path.join(wtRoot, 'mono-live');
  const wtGone = path.join(wtRoot, 'mono-gone');
  fs.mkdirSync(wtLive, { recursive: true });
  fs.mkdirSync(wtGone, { recursive: true });
  const stRes = f.mono(['session-temp'], { cwd: wtGone });
  assert.equal(stRes.status, 0, stRes.stderr);
  const stDir = stRes.stdout.trim();
  assertInTemp(f.tempRoot, stDir);
  for (let i = 0; i < 20; i++) {
    const sub = path.join(stDir, `d-${i}`);
    fs.mkdirSync(sub, { recursive: true });
    for (let j = 0; j < 100; j++) fs.writeFileSync(path.join(sub, `f-${j}.txt`), 'payload');
  }
  fs.rmSync(wtGone, { recursive: true, force: true });

  const monoTempDir = path.join(f.tempRoot, 'mono');
  const asideB = path.join(f.dir, 'aside-st');
  const childB = spawn(NATIVE.bin, ['qa', 'copy', '--root', f.root, '--issue', 'RACE-2', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: f.repo, env: f.env, stdio: 'pipe' });
  let swappedB = false;
  let runningB = true;
  childB.once('close', () => { runningB = false; });
  while (runningB) {
    if (!swappedB) {
      let names = [];
      try { names = fs.readdirSync(monoTempDir); } catch {}
      const sweepName = names.find(n => n.startsWith('.mono-sweep-'));
      if (sweepName) {
        const sweepPath = path.join(monoTempDir, sweepName);
        try {
          if (!fs.lstatSync(sweepPath).isSymbolicLink()) {
            fs.renameSync(sweepPath, asideB);
            fs.symlinkSync(victimB, sweepPath);
            swappedB = true;
          }
        } catch {}
      }
    }
    await new Promise(r => setTimeout(r, 1));
  }
  assert.equal(countFiles(victimB), 200, 'victim sibling folder must lose ZERO files when .mono-sweep-* is swapped to symlink');
});

test('R1 #2: busy stand with NBSP (U+00A0) delimiter in command line is kept by mono qa clean', (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t, 'mono-qa-r1-nbsp-');
  const created = f.mono(['qa', 'copy', '--root', f.root, '--issue', 'NBSP-1', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(created.status, 0, created.stderr);
  const ws = JSON.parse(created.stdout).workspace;
  assertInTemp(f.dir, ws);

  // Fake ps returning self pid + another process referencing ws delimited by U+00A0 (NBSP).
  const bin = path.join(f.dir, 'nbsp-bin');
  fs.mkdirSync(bin, { recursive: true });
  const psScript = path.join(bin, 'ps');
  fs.writeFileSync(psScript, `#!/usr/bin/env node
console.log(process.ppid + ' S mono-self');
console.log('999999 S node\\u00A0' + ${JSON.stringify(ws)} + '\\u00A0--serve');
`, { mode: 0o755 });
  const clean = f.mono(['qa', 'clean', '--root', f.root, '--issue', 'NBSP-1'], {
    env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}` },
  });
  assert.equal(clean.status, 0, clean.stderr);
  const parsed = JSON.parse(clean.stdout);
  assert.equal(parsed.removed, 0, 'NBSP-delimited busy workspace must not be removed');
  assert.equal(parsed.kept, 1, 'NBSP-delimited busy workspace must be kept');
  assert.equal(fs.existsSync(ws), true, 'workspace directory must remain on disk');
});

test('R1 #3: SIGINT (130) and SIGTERM (143) during first git rev-parse stop immediately and create no copy', async (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t, 'mono-qa-r1-sig1-');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(f.dir, 'sig1-bin');
  fs.mkdirSync(bin, { recursive: true });

  for (const [sig, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const ready = path.join(f.dir, `revparse-started-${sig}`);
    const afterLog = path.join(f.dir, `git-calls-${sig}.log`);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(afterLog)}
for a in "$@"; do
  if [ "$a" = "--show-toplevel" ]; then
    echo 1 > ${JSON.stringify(ready)}
    sleep 30
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
    const launchId = randomUUID();
    const copyName = `first-${sig.toLowerCase()}`;
    const child = spawn(NATIVE.bin, [
      'qa', 'copy', '--root', f.root, '--issue', 'SIG1-1', '--head', f.head, '--base', f.base,
      '--launch-id', launchId, '--name', copyName, '--source', f.repo,
    ], {
      cwd: f.repo,
      env: { ...f.env, PATH: `${bin}${path.delimiter}${f.env.PATH}` },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(fs.existsSync(ready), true, `${sig}: copy did not reach first git rev-parse`);
    child.kill(sig);
    const [code, termSig] = await once(child, 'close');
    assert.ok(code === expectedCode || termSig === sig, `${sig}: expected exit ${expectedCode} or signal ${sig}, got code=${code} sig=${termSig}`);
    const calls = fs.readFileSync(afterLog, 'utf8');
    assert.equal(calls.includes('init'), false, `${sig}: must not proceed to git init after signal in rev-parse`);
    assert.equal(fs.existsSync(workspaceRecordFile(f.root, 'SIG1-1', f.head, launchId)), false, `${sig}: must not create workspace record after signal`);
  }
});

test('R1 #5: release-scope includes commits with empty message and rejects --session', (t) => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const f = makeScratch(t, 'mono-qa-r1-empty-');
  const fromSha = f.head;
  // Middle commit with empty message
  fs.writeFileSync(path.join(f.repo, 'empty1.txt'), '1\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '--allow-empty-message', '-m', '');
  const emptyMid = f.git(f.repo, 'rev-parse', 'HEAD');
  // Regular commit
  fs.writeFileSync(path.join(f.repo, 'mid.txt'), '2\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-m', 'work (EMP-1)');
  // Last commit with empty message (trailing tab stripped by trim)
  fs.writeFileSync(path.join(f.repo, 'empty2.txt'), '3\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '--allow-empty-message', '-m', '');
  const emptyLast = f.git(f.repo, 'rev-parse', 'HEAD');

  const res = f.mono(['qa', 'release-scope', '--root', f.root, '--repo', f.repo, '--from', fromSha, '--to', emptyLast]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const commits = out.changes.flatMap(c => c.commits);
  assert.ok(commits.some(c => c.commit === emptyMid && c.title === ''), 'middle empty-message commit must be included');
  assert.ok(commits.some(c => c.commit === emptyLast && c.title === ''), 'last empty-message commit must be included');
  assert.equal(out.changes.length, 3, 'all 3 commits (2 empty + EMP-1) must appear in changes');

  const badSession = f.mono(['qa', 'release-scope', '--root', f.root, '--repo', f.repo, '--from', fromSha, '--to', emptyLast, '--session', 's1']);
  assert.equal(badSession.status, 1, 'release-scope must reject --session like old qa.mjs');
  assert.match(badSession.stderr, /unknown argument --session/);
});
