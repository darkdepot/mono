// Persistent isolated child runner for scripts/workbench-session.fixtures.mjs.
// Keeps one child Node process per fixture (with the fixture's exact cwd, HOME,
// CLAUDE_CONFIG_DIR, CLAUDE_SESSION_ID, PATH and workerProcessStub) so repeated
// hook/workbench/qa invocations reuse the loaded ESM module graph without
// spawning hundreds of sequential Node processes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, Worker, receiveMessageOnPort, workerData } from 'node:worker_threads';

const MAX_SHARED_BYTES = 2 * 1024 * 1024;
const HEADER_BYTES = 8;

async function runChild(pack) {
  process.on('disconnect', () => process.exit(0));
  let wbMod, qaMod;
  const loadWb = async () => (wbMod ??= await import(pathToFileURL(path.join(pack, 'scripts/workbench.mjs'))));
  const loadQa = async () => (qaMod ??= await import(pathToFileURL(path.join(pack, 'scripts/orchestrator/qa.mjs'))));

  const capture = async fn => {
    let stdout = '', stderr = '';
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const record = (append) => (chunk, encoding, cb) => {
      append(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8'));
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };
    process.stdout.write = record(text => { stdout += text; });
    process.stderr.write = record(text => { stderr += text; });
    process.exitCode = 0;
    try {
      const explicit = await fn();
      const status = explicit ?? process.exitCode ?? 0;
      return { status, stdout, stderr, signal: null };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      process.exitCode = 0;
    }
  };

  process.on('message', async req => {
    try {
      if (req.kind === 'guard') {
        const res = await capture(async () => {
          const { name, payload, pointer, missing } = req;
          try {
            if (missing && !fs.lstatSync(pointer, { throwIfNoEntry: false }))
              throw new Error('Workbench, ' + name + ': ' + missing);
            const home = fs.realpathSync(os.homedir());
            const dir = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.resolve(home, '.claude'));
            if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
              throw new Error('Workbench, ' + name + ': профиль не подготовлен. Повторите установку Mono и откройте новый чат.');
            const config = fs.realpathSync(dir);
            const { packRoots, profileDirs } = JSON.parse(fs.readFileSync(pointer, 'utf8'));
            const customMatches = profileDirs && typeof profileDirs === 'object' && !Array.isArray(profileDirs)
              ? Object.entries(profileDirs).filter(([, saved]) => saved === config).map(([key]) => key) : [];
            const base = path.basename(config);
            const isStandard = /^\.claude(?:-[^/\0\r\n]+)?$/u.test(base) && config === path.resolve(home, base);
            const custom = customMatches.length === 1 && !isStandard ? customMatches[0] : null;
            const standard = customMatches.length === 0 && isStandard ? base.slice(1) : null;
            const profile = custom || standard;
            const packRoot = profile && profile !== 'antigravity' && Object.hasOwn(packRoots ?? {}, profile) ? packRoots[profile] : null;
            if (!packRoot)
              throw new Error('Workbench, ' + name + ': профиль не подготовлен. Повторите установку Mono и откройте новый чат.');
            if (packRoot !== pack) return -1;
            const { guard } = await loadWb();
            await guard(name, payload, pointer);
            return 0;
          } catch (error) {
            console.error(error.message?.startsWith('Workbench, ') ? error.message
              : `Workbench, ${name}: защита недоступна. Восстановите установку и откройте новый чат.`);
            return 2;
          }
        });
        process.send(res.status === -1 ? { fallback: true } : res);
        return;
      }
      if (req.kind === 'wb') {
        const res = await capture(async () => {
          const { runWorkbenchCli } = await loadWb();
          await runWorkbenchCli(req.args, req.stdinText);
        });
        process.send(res);
        return;
      }
      if (req.kind === 'qa') {
        const res = await capture(async () => {
          const { runQaCli } = await loadQa();
          await runQaCli(req.args);
        });
        process.send(res);
        return;
      }
      process.send({ fallback: true });
    } catch (error) {
      process.send({ fallback: true, error: error?.stack || String(error) });
    }
  });
}

if (process.argv[2] === '--child') {
  await import('./orphan-guard.mjs');
  runChild(process.argv[3]);
} else if (workerData?.workbenchRunner) {
  const { cwd, env, pack, shared, port } = workerData;
  const ctrl = new Int32Array(shared, 0, 2);
  const payloadBuf = new Uint8Array(shared, HEADER_BYTES);
  let child = null;
  let pending = false;

  const respond = value => {
    const encoded = Buffer.from(JSON.stringify(value), 'utf8');
    if (encoded.length > payloadBuf.length) {
      const fb = Buffer.from(JSON.stringify({ fallback: true }), 'utf8');
      payloadBuf.set(fb);
      ctrl[1] = fb.length;
    } else {
      payloadBuf.set(encoded);
      ctrl[1] = encoded.length;
    }
    pending = false;
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0);
  };

  const ensureChild = () => {
    if (child && child.connected && child.exitCode === null) return child;
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', pack], {
      cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('message', msg => { if (pending) respond(msg); });
    child.on('exit', () => {
      child = null;
      if (pending) respond({ fallback: true });
    });
    child.on('error', () => {
      child = null;
      if (pending) respond({ fallback: true });
    });
    return child;
  };

  port.on('message', msg => {
    if (msg.kind === 'close') {
      const active = child;
      child = null;
      if (!active || active.exitCode !== null) {
        respond({ closed: true });
        return;
      }
      active.once('exit', () => respond({ closed: true }));
      try { active.kill('SIGKILL'); } catch { respond({ closed: true }); }
      return;
    }
    pending = true;
    try {
      ensureChild().send(msg);
    } catch {
      respond({ fallback: true });
    }
  });
}

export function createWorkbenchRunner({ cwd, env, pack }) {
  const shared = new SharedArrayBuffer(HEADER_BYTES + MAX_SHARED_BYTES);
  const ctrl = new Int32Array(shared, 0, 2);
  const payloadBuf = new Uint8Array(shared, HEADER_BYTES);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { workbenchRunner: true, cwd, env, pack, shared, port: port2 },
    transferList: [port2],
  });
  let closed = false;

  const call = (req, timeout = 120_000) => {
    if (closed) return { fallback: true };
    Atomics.store(ctrl, 0, 0);
    port1.postMessage(req);
    const waited = Atomics.wait(ctrl, 0, 0, timeout);
    if (waited === 'timed-out') return { fallback: true };
    const len = ctrl[1];
    const text = Buffer.from(payloadBuf.subarray(0, len)).toString('utf8');
    return JSON.parse(text);
  };

  const close = async () => {
    if (closed) return;
    call({ kind: 'close' }, 5_000);
    closed = true;
    port1.close();
    await worker.terminate();
  };

  return { call, close };
}
