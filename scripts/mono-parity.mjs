import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MONO_LAUNCHER = path.join(REPO_ROOT, 'bin', 'mono');

export function envWithoutPackRoot(env = process.env) {
  const out = { ...env };
  delete out.MONO_PACK_ROOT;
  return out;
}

function realHome() {
  try { return os.userInfo().homedir || os.homedir(); }
  catch { return os.homedir(); }
}

export function findBlood() {
  const homes = [...new Set([process.env.HOME, realHome()].filter(Boolean))];
  const candidates = ['blood', ...homes.map(h => path.join(h, '.blood', 'bin', 'blood'))];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (!res.error && res.status === 0) return cmd;
  }
  return null;
}

let warmedLauncher = false;
export function monoLauncherEnv(env = process.env) {
  if (env.MONO_BIN || process.env.MONO_BIN) {
    return { ...env, MONO_BIN: env.MONO_BIN || process.env.MONO_BIN };
  }
  const blood = findBlood();
  const extraPath = blood ? `${path.dirname(blood)}${path.delimiter}` : '';
  const out = {
    ...env,
    XDG_CACHE_HOME: env.XDG_CACHE_HOME || process.env.XDG_CACHE_HOME || path.join(realHome(), '.cache'),
    PATH: `${extraPath}${env.PATH ?? process.env.PATH ?? ''}`,
  };
  if (blood && !warmedLauncher) {
    warmedLauncher = true;
    spawnSync(MONO_LAUNCHER, ['--version'], { cwd: REPO_ROOT, env: out, encoding: 'utf8' });
  }
  return out;
}

let cachedNativeEnv = null;
let cachedDirectEnv = null;
export function resolveNativeBin({ label = 'mono-parity', direct = false } = {}) {
  const cached = direct ? cachedDirectEnv : cachedNativeEnv;
  if (cached) return cached;
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    assert.ok(fs.existsSync(bin), `MONO_BIN does not exist: ${bin}`);
    const env = { bin, launcher: null, skipReason: null };
    if (direct) cachedDirectEnv = env; else cachedNativeEnv = env;
    return env;
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === '1',
    );
    if (requireNative) {
      throw new Error('live native parity cannot be skipped when MONO_REQUIRE_NATIVE_PARITY=1 or in CI: MONO_BIN is unset and blood compiler is unavailable');
    }
    const env = {
      bin: null,
      launcher: null,
      skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native parity comparison skipped',
    };
    if (direct) cachedDirectEnv = env; else cachedNativeEnv = env;
    console.warn(`[${label}] ${env.skipReason}`);
    return env;
  }
  const launcher = path.join(REPO_ROOT, 'bin', 'mono');
  if (direct) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-parity-bin-'));
    process.on('exit', () => fs.rmSync(tempDir, { recursive: true, force: true }));
    const built = path.join(tempDir, 'mono');
    const build = spawnSync(blood, ['build', 'mono_cli.main', '-o', built], {
      cwd: path.join(REPO_ROOT, 'native'),
      encoding: 'utf8',
    });
    assert.equal(build.status, 0, `blood build mono_cli.main failed:\n${build.stdout}\n${build.stderr}`);
    cachedDirectEnv = { bin: built, launcher, skipReason: null };
    return cachedDirectEnv;
  }
  const warm = spawnSync(launcher, ['--version'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(warm.status, 0, `bin/mono warm-up failed:\n${warm.stdout}\n${warm.stderr}`);
  cachedNativeEnv = { bin: launcher, launcher, skipReason: null };
  return cachedNativeEnv;
}

export function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

export function assertBufEq(actual, expected, label) {
  const a = Buffer.isBuffer(actual) ? actual : Buffer.from(String(actual ?? ''), 'utf8');
  const b = Buffer.isBuffer(expected) ? expected : Buffer.from(String(expected ?? ''), 'utf8');
  if (!a.equals(b)) {
    assert.fail(`${label}\n--- native ---\n${a.toString('utf8')}\n--- node ---\n${b.toString('utf8')}`);
  }
}

export function createParitySuite({ script, subcommand, label = `mono-${subcommand}-parity`, encoding = null }) {
  const scriptPath = path.isAbsolute(script) ? script : path.join(REPO_ROOT, script);
  const env = resolveNativeBin({ label });
  const optsFor = (cwd, extraEnv) => ({
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    ...(encoding ? { encoding } : {}),
    ...(extraEnv ? { env: extraEnv } : {}),
  });
  const runNode = (args, cwd = REPO_ROOT, extraEnv = null) =>
    spawnSync(process.execPath, [scriptPath, ...args], optsFor(cwd, extraEnv));
  const runNative = (args, cwd = REPO_ROOT, extraEnv = null) =>
    spawnSync(env.bin, [subcommand, ...args], optsFor(cwd, extraEnv));

  const assertParity = (args, caseLabel = args.join(' '), cwd = REPO_ROOT, extraEnv = null) => {
    const nodeRes = runNode(args, cwd, extraEnv);
    const binRes = runNative(args, cwd, extraEnv);
    const nErr = Buffer.isBuffer(nodeRes.stderr) ? nodeRes.stderr.toString('utf8') : nodeRes.stderr;
    const bErr = Buffer.isBuffer(binRes.stderr) ? binRes.stderr.toString('utf8') : binRes.stderr;
    assert.equal(
      binRes.status,
      nodeRes.status,
      `${caseLabel}: exit mismatch (native=${binRes.status}, node=${nodeRes.status})\nnode stderr:\n${nErr}\nnative stderr:\n${bErr}`,
    );
    assertBufEq(binRes.stdout, nodeRes.stdout, `${caseLabel}: stdout mismatch`);
    assertBufEq(binRes.stderr, nodeRes.stderr, `${caseLabel}: stderr mismatch`);
    return { nodeRes, binRes, ref: nodeRes, nat: binRes };
  };

  const parityTest = (name, fn) => {
    test(name, (t) => {
      if (!env.bin) {
        t.skip(env.skipReason);
        return;
      }
      return fn(t);
    });
  };

  return { bin: env.bin, skipReason: env.skipReason, runNode, runNative, assertParity, parityTest };
}
