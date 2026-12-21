import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fixtureProduct, fixtureGitEnv, workerProcessStub } from './fixtures/workbench.mjs';
import { digest, tryDescriptorLock } from './runtime.mjs';
import { wbName } from './workbench-host.mjs';
import {
  adoption, adoptionStep, allowed, evaluateClock, fullRead, parseClock, sha, wakeSlot,
} from './workbench-transition-proof.mjs';

const FREQ = 24_000_000n;
const BOOT_A = '1C78BD2F-06E5-47B0-ACD9-97227CB49EE2';
const BOOT_B = '2D89CE30-17F6-48C1-BDE0-A8338DC50FF3';

const cmd = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const readCall = (id, file_path, extra = {}) => ({ type: 'tool_use', id, name: 'Read', input: { file_path, ...extra } });
const answer = (id, content, extra = {}) => ({
  type: 'tool_result', tool_use_id: id, content,
  row: { timestamp: new Date().toISOString(), ...(extra.row ?? {}) },
  ...(extra.is_error ? { is_error: true } : {}),
});
const tabNumbered = text => text.split('\n').map((line, i) => `${i + 1}\t${line}`).join('\n');
const arrowNumbered = text => text.split('\n').map((line, i) => `${String(i + 1).padStart(6, ' ')}→${line}`).join('\n');
const structuredRead = (id, file, content, meta = {}) => answer(id, tabNumbered(content), {
  row: {
    timestamp: new Date().toISOString(),
    toolUseResult: {
      type: 'text',
      file: { filePath: file, content, startLine: 1, numLines: content.split('\n').length, totalLines: content.split('\n').length, ...meta },
    },
  },
});

test('fullRead recognizes file.content and un-trimmed tab/arrow numbered text without byte truncation', () => {
  for (const sample of [
    '  leading space\nsecond line\twith\ttab\n',
    'no trailing newline  ',
    'arrow→inside\n\nlast line\n',
  ]) {
    const expected = { file: '/candidate/rules.md', sha256: sha(sample) };
    assert.equal(fullRead(structuredRead('r1', expected.file, sample), expected), true);
    assert.equal(fullRead(answer('r2', tabNumbered(sample)), expected), true);
    assert.equal(fullRead(answer('r3', arrowNumbered(sample)), expected), true);
    assert.equal(fullRead(answer('r4', [{ type: 'text', text: tabNumbered(sample) }]), expected), true);
    assert.equal(fullRead(answer('r5', tabNumbered(sample) + '\n<system-reminder>\nnote\n</system-reminder>'), expected), true);
    // Reject trimmed/truncated bytes, partial reads, wrong separators, wrong path, and errors.
    assert.equal(fullRead(answer('bad-trim', tabNumbered(sample).trimEnd()), expected), false);
    assert.equal(fullRead(answer('bad-raw', sample), expected), false);
    assert.equal(fullRead(answer('bad-offset', `2\t${sample}`), expected), false);
    assert.equal(fullRead(answer('bad-mixed', `1\tline1\n2→line2`), { file: expected.file, sha256: sha('line1\nline2') }), false);
    assert.equal(fullRead(answer('bad-err', tabNumbered(sample), { is_error: true }), expected), false);
    assert.equal(fullRead(structuredRead('bad-path', '/other/rules.md', sample), expected), false);
    assert.equal(fullRead(structuredRead('bad-start', expected.file, sample, { startLine: 2 }), expected), false);
    assert.equal(fullRead(structuredRead('bad-lines', expected.file, sample, { numLines: 1, totalLines: 2 }), expected), false);
    assert.equal(fullRead(structuredRead('bad-bytes', expected.file, sample.slice(0, -1)), expected), false);
  }
});

test('U2 clock parsing, exact integer-tick 60 s boundary, failures and boot UUID precedence', () => {
  const parsed = parseClock(`1000 240000000\n24000000\n${BOOT_A}\n`);
  assert.deepEqual(parsed, { ticks: '240000000', freq: '24000000', bootUuid: BOOT_A });
  for (const bad of [
    '', '100 200\n24000000\n', '100 200\n24000000\n' + BOOT_A + '\nextra\n',
    '100\n24000000\n' + BOOT_A, '-1 200\n24000000\n' + BOOT_A,
    '100  200\n24000000\n' + BOOT_A, '100 200\n0\n' + BOOT_A,
    '100 200\n24000000\nnot-a-uuid', '100 200\n24000000\n',
  ]) {
    assert.throws(() => parseClock(bad), bad);
  }
  const base = { ticks: '1000', freq: FREQ.toString(), bootUuid: BOOT_A };
  const exactBefore = { ticks: (1000n + 60n * FREQ - 1n).toString(), freq: FREQ.toString(), bootUuid: BOOT_A };
  const exactAt = { ticks: (1000n + 60n * FREQ).toString(), freq: FREQ.toString(), bootUuid: BOOT_A };
  assert.equal(evaluateClock(base, base, exactBefore, 60n).expired, false);
  assert.equal(evaluateClock(base, base, exactAt, 60n).expired, true);
  // Boot UUID change is checked BEFORE freq and ticks (even with different freq and smaller ticks).
  const rebootSmaller = { ticks: '5', freq: '1000000', bootUuid: BOOT_B };
  const rebootLarger = { ticks: '999999999999', freq: '1000000', bootUuid: BOOT_B };
  assert.equal(evaluateClock(base, base, rebootSmaller, 60n).status, 'reboot');
  assert.equal(evaluateClock(base, base, rebootLarger, 60n).status, 'reboot');
  // Same boot UUID: frequency mismatch or backwards ticks are read failures.
  assert.equal(evaluateClock(base, base, { ticks: '2000', freq: '1000000', bootUuid: BOOT_A }).status, 'invalid');
  const last = { ticks: '5000', freq: FREQ.toString(), bootUuid: BOOT_A };
  assert.equal(evaluateClock(base, last, { ticks: '4999', freq: FREQ.toString(), bootUuid: BOOT_A }).status, 'invalid');
  // Wake slots at 0, 15, 30 s and none at >= 60 s.
  const st = { signalClock: base, lastClock: base };
  assert.equal(wakeSlot(st, { ticks: '1000', freq: FREQ.toString(), bootUuid: BOOT_A }), 0);
  assert.equal(wakeSlot(st, { ticks: (1000n + 15n * FREQ - 1n).toString(), freq: FREQ.toString(), bootUuid: BOOT_A }), 0);
  assert.equal(wakeSlot(st, { ticks: (1000n + 15n * FREQ).toString(), freq: FREQ.toString(), bootUuid: BOOT_A }), 1);
  assert.equal(wakeSlot(st, { ticks: (1000n + 30n * FREQ - 1n).toString(), freq: FREQ.toString(), bootUuid: BOOT_A }), 1);
  assert.equal(wakeSlot(st, { ticks: (1000n + 30n * FREQ).toString(), freq: FREQ.toString(), bootUuid: BOOT_A }), 2);
  assert.equal(wakeSlot(st, exactBefore), 2);
  assert.equal(wakeSlot(st, exactAt), null);
  assert.equal(wakeSlot(st, rebootSmaller), null);
  if (process.platform === 'darwin') {
    const live = spawnSync('/usr/sbin/sysctl',
      ['-n', 'kern.monotonicclock_usecs', 'hw.tbfrequency', 'kern.bootsessionuuid'],
      { encoding: 'utf8', timeout: 2000 });
    assert.equal(live.status, 0, live.stderr);
    const liveClock = parseClock(live.stdout);
    assert.ok(BigInt(liveClock.freq) > 0n);
  }
});

test('U4 adoption requires exact read-only chain without Bash, permutations, partial reads or tool denials', () => {
  const listText = 'list\n/rules.md\n';
  const rulesText = 'rules\n/role-abc.md\n';
  const roleText = 'role record\n';
  const u4 = {
    list: { file: '/list.md', sha256: sha(listText) },
    rules: [{ file: '/rules.md', sha256: sha(rulesText) }],
    role: { file: '/role-abc.md', sha256: sha(roleText) },
  };
  const r1 = readCall('r1', u4.list.file);
  const r2 = readCall('r2', u4.rules[0].file);
  const r3 = readCall('r3', u4.role.file);
  const a1 = answer('r1', tabNumbered(listText));
  const a2 = structuredRead('r2', u4.rules[0].file, rulesText);
  const a3 = answer('r3', arrowNumbered(roleText));
  const full = [r1, a1, r2, a2, r3, a3];
  const s3 = { readCalls: ['r1', 'r2', 'r3'] };
  const ok = adoption(u4, s3, full);
  assert.equal(ok.complete, true);
  assert.equal(ok.reads.length, 3);
  assert.equal(allowed(u4, { readCalls: [] }, [], r1), true);
  assert.equal(allowed(u4, { readCalls: [] }, [], r2), false);
  assert.equal(allowed(u4, { readCalls: [] }, [], cmd('b', 'echo hi')), false);
  assert.equal(allowed(u4, { readCalls: [] }, [], readCall('r1', u4.list.file, { offset: 1 })), false);
  assert.equal(allowed(u4, { readCalls: ['r1'] }, [r1, a1], r2), true);
  assert.equal(allowed(u4, { readCalls: ['r1', 'r2'] }, [r1, a1, r2, a2], r3), true);
  // Permutation, extra call, Bash call, partial read, tool denial, unguarded call all fail.
  for (const bad of [
    [r1, a1, r3, a3, r2, a2],
    [r1, a1, cmd('x', 'echo'), answer('x', 'ok'), r2, a2, r3, a3],
    [r1, answer('r1', tabNumbered(listText), { is_error: true })],
    [r1, a1, readCall('r2', u4.rules[0].file, { limit: 1 }), a2, r3, a3],
    [r1, a1, r2, answer('r2', '1\ttruncated'), r3, a3],
  ]) {
    const res = adoption(u4, s3, bad);
    assert.equal(res.complete, false);
    assert.equal(res.failed, true);
  }
  // Auto mode refusal before PreToolUse (readCalls empty) still records deniedCall.
  const autoDenied = adoption(u4, { readCalls: [] }, [r1, answer('r1', 'auto mode denied', { is_error: true })]);
  assert.equal(autoDenied.failed, true);
  assert.equal(autoDenied.deniedCall, 'r1');
  assert.equal(autoDenied.nextIndex, 0);
  assert.equal(autoDenied.next, 'list');
  assert.equal(adoptionStep(u4, { readCalls: [] }, [r1, answer('r1', 'auto mode denied', { is_error: true })]), 'list');
  // Denied rules Read keeps nextIndex=1 / step='rules' (never rolls back to 'list').
  const rulesDeniedEvents = [r1, a1, r2, answer('r2', 'denied', { is_error: true })];
  const rulesDenied = adoption(u4, { readCalls: ['r1'] }, rulesDeniedEvents);
  assert.equal(rulesDenied.failed, true);
  assert.equal(rulesDenied.deniedCall, 'r2');
  assert.equal(rulesDenied.nextIndex, 1);
  assert.equal(rulesDenied.next, 'rules');
  assert.equal(adoptionStep(u4, { readCalls: ['r1'] }, rulesDeniedEvents), 'rules');
  // Denied role Read (and subsequent retries) keeps nextIndex=2 / step='role' (never rolls back to 'list').
  const roleDeniedEvents = [
    r1, a1, r2, a2,
    r3, answer('r3', 'codesign timeout', { is_error: true }),
    readCall('r3-retry', u4.role.file), answer('r3-retry', 'refused', { is_error: true }),
  ];
  const roleDenied = adoption(u4, { readCalls: ['r1', 'r2'] }, roleDeniedEvents);
  assert.equal(roleDenied.failed, true);
  assert.equal(roleDenied.deniedCall, 'r3');
  assert.equal(roleDenied.nextIndex, 2);
  assert.equal(roleDenied.next, 'role');
  assert.equal(adoptionStep(u4, { readCalls: ['r1', 'r2'] }, roleDeniedEvents), 'role');
  // Wrong tool at step 2 also preserves step='role'.
  const wrongAtRole = [r1, a1, r2, a2, cmd('b', 'echo'), answer('b', 'no', { is_error: true })];
  assert.equal(adoption(u4, { readCalls: ['r1', 'r2'] }, wrongAtRole).nextIndex, 2);
  assert.equal(adoptionStep(u4, { readCalls: ['r1', 'r2'] }, wrongAtRole), 'role');
  // Auto mode refusal of Bash before first Read (not in refusedCalls) fails adoption.
  const preAutoBash = adoption(u4, { readCalls: ['r1', 'r2', 'r3'], refusedCalls: [] },
    [cmd('b-auto', 'cat /list.md'), answer('b-auto', 'Auto mode denied Bash', { is_error: true }), ...full]);
  assert.equal(preAutoBash.complete, false);
  assert.equal(preAutoBash.failed, true);
  assert.equal(preAutoBash.deniedCall, 'b-auto');
  // By contrast, a PreToolUse-recorded refusal before first Read does not break adoption.
  const preHookBash = adoption(u4, { readCalls: ['r1', 'r2', 'r3'], refusedCalls: ['b-hook'] },
    [cmd('b-hook', 'touch x'), answer('b-hook', 'refused', { is_error: true }), ...full]);
  assert.equal(preHookBash.complete, true);
});

const pack = path.resolve(import.meta.dirname, '..');
const script = path.join(pack, 'scripts/workbench-transition.mjs');
const project = { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' };
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = file + '.next';
  fs.writeFileSync(next, typeof data === 'string' ? data : JSON.stringify(data), { flag: 'wx' });
  fs.renameSync(next, file);
  return file;
};
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('the verification plan discovers new Workbench tests, runs roles once and fails an empty step', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-workbench-plan-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, 'scripts');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(pack, 'scripts/verify.mjs'), path.join(dir, 'verify.mjs'));
  for (const dep of ['runtime.mjs', 'settings.mjs', 'settings-defaults.json', 'workbench-host.mjs', 'workbench-products.mjs', 'workbench-linear.mjs', 'pack-catalog.mjs']) {
    fs.symlinkSync(path.join(pack, 'scripts', dep), path.join(dir, dep));
  }
  const names = ['agent-launch', 'workbench-roles', 'workbench-transition', 'workbench-new'];
  const file = name => path.join(dir, name + '.test.mjs');
  for (const name of names) write(file(name), `import fs from 'node:fs'; fs.appendFileSync('ran', '${name}\\n');`);
  const stub = workerProcessStub(cwd);
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('98765001 /bin/sh', '1 /bin/sh'));
  const run = (...args) => spawnSync(process.execPath, ['--import', stub, 'scripts/verify.mjs', ...args],
    { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd }, encoding: 'utf8' });
  const plan = run('--list', '--machines', '256');
  assert.equal(plan.status, 0, plan.stderr);
  const { units } = JSON.parse(plan.stdout);
  const step = unit => run('--machine', unit.machine + '/256');
  const workbench = units.find(unit => unit.id === 'workbench');
  assert.ok(workbench, 'workbench discovery unit exists');
  // agent-launch owns agent-launch.test.mjs + workbench-roles.test.mjs (2 files).
  const agentLaunch = units.filter(unit => unit.step === 'agent-launch');
  assert.ok(agentLaunch.length > 0 && agentLaunch.every(unit => unit.files === 2));
  const result = step(workbench);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'ran'), 'utf8').trim().split('\n').sort(),
    ['workbench-new', 'workbench-transition']);
  fs.unlinkSync(file('workbench-transition'));
  fs.unlinkSync(file('workbench-new'));
  const empty = step(workbench);
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /no unassigned scripts\/workbench-\*\.test\.mjs/);
});

const original = '{ "theme" : "dark", "hooks":{"PreToolUse":[]} }\n';
const workingPointer = '{"products":[],"marker":"untouched"}\n';
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const row = (part, session, cwd, agentId, role) => JSON.stringify({
  sessionId: session, cwd, agentId,
  timestamp: new Date().toISOString(),
  ...(part.type === 'tool_use'
    ? { type: 'assistant', effort: role?.effort, message: { model: role?.model ?? 'parent', content: [part] } }
    : part.type === 'tool_result'
      ? { type: 'user', ...(part.row ?? {}), message: { content: [{ type: 'tool_result', tool_use_id: part.tool_use_id, content: part.content, ...(part.is_error ? { is_error: true } : {}) }] } }
      : part),
}) + '\n';

// Controllable sysctl clock stub via a JSON file in the fixture home so
// every spawned supervisor/hook process observes the same virtual U2 clock.
function clockStub(home) {
  const clockFile = path.join(home, 'clock.json');
  write(clockFile, {
    baseRealMs: Date.now(),
    offsetTicks: '0',
    freq: FREQ.toString(),
    bootUuid: BOOT_A,
    mode: 'live',
    lsofAdvanceSec: 0,
    sysctlAdvanceSec: 0,
    watchSettings: null,
    sysctlLog: [],
  });
  const stub = path.join(home, 'clock-stub.mjs');
  fs.writeFileSync(stub, `
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const origSpawn = child.spawnSync;
const clockFile = ${JSON.stringify(clockFile)};
child.spawnSync = (bin, args, options) => {
  if ((bin === '/usr/sbin/lsof' || bin === 'lsof') && Array.isArray(args) && args.some(a => typeof a === 'string' && a.endsWith('.tmp.prior'))) {
    const cfg = JSON.parse(fs.readFileSync(clockFile, 'utf8'));
    if (cfg.lsofAdvanceSec > 0) {
      const add = BigInt(Math.round(cfg.lsofAdvanceSec * Number(BigInt(cfg.freq))));
      const next = { ...cfg, offsetTicks: (BigInt(cfg.offsetTicks) + add).toString() };
      fs.writeFileSync(clockFile, JSON.stringify(next));
    }
  }
  if (bin === '/usr/sbin/sysctl' && Array.isArray(args) && args.includes('kern.monotonicclock_usecs')) {
    const cfg = JSON.parse(fs.readFileSync(clockFile, 'utf8'));
    if (cfg.mode === 'fail') return { status: 1, stdout: '', stderr: 'sysctl failed', signal: null };
    if (cfg.mode === 'timeout') return { status: null, stdout: '', stderr: '', signal: 'SIGKILL', error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    if (cfg.mode === 'malformed') return { status: 0, stdout: 'bad-output\\n', stderr: '', signal: null };
    const freq = BigInt(cfg.freq);
    let offset = BigInt(cfg.offsetTicks);
    let dirty = false;
    if (cfg.sysctlAdvanceSec > 0) {
      offset += BigInt(Math.round(cfg.sysctlAdvanceSec * Number(freq)));
      cfg.offsetTicks = offset.toString();
      dirty = true;
    }
    const liveTicks = cfg.mode === 'fixed'
      ? offset
      : offset + BigInt(Math.max(0, Date.now() - cfg.baseRealMs)) * freq / 1000n;
    const ticks = liveTicks < 0n ? 0n : liveTicks;
    if (cfg.watchSettings && fs.existsSync(cfg.watchSettings) && (cfg.sysctlLog?.length ?? 0) < 10) {
      const raw = fs.readFileSync(cfg.watchSettings, 'utf8');
      cfg.sysctlLog = [...(cfg.sysctlLog ?? []), { ticks: ticks.toString(), hadRev1: raw.includes('"1"') }];
      dirty = true;
    }
    if (dirty) fs.writeFileSync(clockFile, JSON.stringify(cfg));
    return { status: 0, stdout: '100 ' + ticks.toString() + '\\n' + cfg.freq + '\\n' + cfg.bootUuid + '\\n', stderr: '', signal: null };
  }
  return origSpawn(bin, args, options);
};
syncBuiltinESMExports();
`);
  const setClock = patch => {
    const cur = json(clockFile);
    write(clockFile, { ...cur, ...patch });
  };
  const advanceSec = sec => {
    const cur = json(clockFile);
    const add = BigInt(Math.round(sec * Number(BigInt(cur.freq))));
    write(clockFile, { ...cur, offsetTicks: (BigInt(cur.offsetTicks) + add).toString() });
  };
  const setTicks = (ticks, extra = {}) => {
    const cur = json(clockFile);
    write(clockFile, { ...cur, mode: 'fixed', offsetTicks: BigInt(ticks).toString(), ...extra });
  };
  return { clockFile, stub, setClock, advanceSec, setTicks };
}

function fixture(t, { profileName = 'claude-depot', touchPrimary = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-first-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'mono');
  const profile = path.join(home, '.' + profileName);
  const agents = path.join(profile, 'agents');
  const settings = write(path.join(profile, 'settings.json'), original);
  let primarySettings = null;
  if (touchPrimary && profileName !== 'claude') {
    primarySettings = write(path.join(home, '.claude/settings.json'), '{"primary":"untouched"}\n');
    write(path.join(home, '.claude/agents/owner.md'), 'owner');
  }
  const old = path.join(home, 'installed');
  write(path.join(old, 'references/workbench.md'), [
    '```sh',
    'current=$(node "$pack/scripts/workbench-install.mjs") || exit 1',
    'test "$current" = "$pack" || exit 1',
    '```',
  ].join('\n') + '\n');
  const root = path.join(home, '.mono-agent-workflow/workbench-probes', digest(pack), 'transition');
  const working = write(path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow/workbench/ready.json'), workingPointer);
  write(path.join(agents, 'personal.md'), 'personal');
  const registration = fixtureProduct(cwd, 'mono-agent-workflow', 0, 'Mono', 'MONO');
  execFileSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', 'https://github.com/darkdepot/mono.git'], { env: fixtureGitEnv });
  write(path.join(cwd, '.agents/mono-workflow.config.json'), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  const registry = write(path.join(home, 'registry.json'), [{ ...registration, repository: 'darkdepot/mono',
    workspace: 'darkdepot', probe: project }]);
  const input = {
    profile: profileName,
    registry,
    installed: old,
    test: { claude: 'test', workbench: 'wb-test', cwd },
    control: { claude: 'control', workbench: 'wb-control', cwd },
  };
  const log = id => path.join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'), id + '.jsonl');
  for (const id of ['test', 'control']) write(log(id), [cmd('old', "node '" + old + "/scripts/workbench-install.mjs'"),
    answer('old', old)].map(part => row(part, id, cwd)).join(''));
  const start = write(path.join(home, 'input.json'), input);
  const clock = clockStub(home);
  const nonWorkbench = workerProcessStub(home);
  const terminalStub = path.join(home, 'non-wb.mjs');
  fs.writeFileSync(terminalStub, fs.readFileSync(nonWorkbench, 'utf8').replace('98765001 /bin/sh', '1 /bin/sh'));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: profile,
    NODE_OPTIONS: '--import=' + pathToFileURL(clock.stub).href + ' --import=' + pathToFileURL(terminalStub).href,
    ...fixtureGitEnv,
  };
  const opts = { cwd, env, encoding: 'utf8', timeout: 30000 };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], opts);
  const registered = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: profile,
    NODE_OPTIONS: '--import=' + pathToFileURL(clock.stub).href + ' --import=' + pathToFileURL(nonWorkbench).href,
    ...fixtureGitEnv,
  };
  write(path.join(profile, 'sessions/98765001.json'), { pid: 98765001, procStart: 'Sun Dec 13 10:00:00 2026', cwd, sessionId: 'test' });
  return { home, cwd, root, agents, working, profile, profileName, settings, primarySettings, log, start, run, env, registered, input, registration, clock };
}

async function begin(t, f) {
  const child = spawn(process.execPath, [script, 'prepare', f.start], { cwd: f.cwd, env: f.env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const send = command => { child.stdin.write(command + '\n'); return next(); };
  const ready = await next();
  assert.ok(ready.prepared, JSON.stringify(ready));
  return { child, ready, send, next };
}

async function restored(f) {
  for (let n = 0; n < 100 && fs.existsSync(f.root); n++) await delay(50);
  assert.equal(fs.existsSync(f.root), false);
  assert.deepEqual(fs.readdirSync(f.agents), ['personal.md']);
  assert.equal(fs.readFileSync(f.working, 'utf8'), workingPointer);
  if (f.primarySettings) {
    assert.equal(fs.readFileSync(f.primarySettings, 'utf8'), '{"primary":"untouched"}\n');
    assert.deepEqual(fs.readdirSync(path.join(f.home, '.claude/agents')), ['owner.md']);
  }
  assert.equal(f.run('cleanup', '--profile', f.profileName).status, 0);
}

function protocol(f) {
  const manifest = path.join(f.root, 'manifest.json');
  const m = json(manifest);
  const stateFile = path.join(f.root, 'state.json');
  const state = () => json(stateFile);
  const append = (...parts) => fs.appendFileSync(f.log('test'), parts.map(p => row(p, 'test', f.cwd)).join(''));
  const invoke = (args, body) => spawnSync(process.execPath, args, { env: f.registered, cwd: f.cwd,
    encoding: 'utf8', input: body && JSON.stringify(body), timeout: 15000 });
  const event = { session_id: 'test', transcript_path: f.log('test'), cwd: f.cwd };
  const runHook = (name, data) => invoke(json(f.settings).hooks[name].at(-1).hooks[0].args,
    { ...event, hook_event_name: name, ...data });
  const wake = (overrides, revision = Math.max(0, state().revision - 1)) => {
    const args = json(f.settings).hooks.ConfigChange.at(-1).hooks[0].args.with(-1, String(revision));
    return invoke(args, { ...event, hook_event_name: 'ConfigChange', source: 'user_settings', ...overrides });
  };
  const pre = part => ({ tool_use_id: part.id, tool_name: part.name, tool_input: part.input });
  function guard(part, status = 0) {
    append(part);
    const run = runHook('PreToolUse', pre(part));
    assert.equal(run.status, status, part.id + ' ' + run.stderr);
    return run;
  }
  function shell(id, ...args) {
    guard(cmd(id, [m.command, ...args].join(' ')));
    const run = invoke([script, ...args]);
    assert.equal(run.status, 0, run.stderr);
    append(answer(id, run.stdout));
    return run.stdout.trim();
  }
  const request = part => runHook('PreToolUse', pre(part));
  function adoptByReads(format = 'mixed') {
    const files = [m.u4.list, ...m.u4.rules, m.u4.role];
    files.forEach((entry, idx) => {
      const id = 'read-' + idx;
      const content = fs.readFileSync(entry.file, 'utf8');
      guard(readCall(id, entry.file));
      if (format === 'tab' || (format === 'mixed' && idx === 0)) append(answer(id, tabNumbered(content)));
      else if (format === 'arrow' || (format === 'mixed' && idx === 2)) append(answer(id, arrowNumbered(content)));
      else append(structuredRead(id, entry.file, content));
    });
  }
  return { m, manifest, append, guard, request, invoke, shell, state, stateFile, wake, pre, event, adoptByReads };
}

function notification(stderr) {
  const content = '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n' +
    '<system-reminder>\nStop hook blocking error from command "ConfigChange:user_settings": ' +
    stderr.trimEnd() + '\n\n</system-reminder>';
  const enqueue = { type: 'queue-operation', operation: 'enqueue', content };
  const dequeue = { type: 'queue-operation', operation: 'dequeue' };
  const message = { type: 'user', rowSource: 'recorded', promptSource: 'system', turnOrigin: 'task_notification',
    origin: { kind: 'task-notification', producer: 'session-task' }, queueSkipAttachments: true, message: { content } };
  return { enqueue, dequeue, message };
}

async function waitUntil(check, tries = 100) {
  for (let n = 0; n < tries; n++) {
    if (check()) return;
    await delay(100);
  }
  assert.fail('expected transition did not occur');
}

test('clock failure before pause aborts prepare without touching profile settings or agents', t => {
  const f = fixture(t);
  f.clock.setClock({ mode: 'fail' });
  const res = f.run('prepare', f.start);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /часы|часов/);
  assert.equal(fs.existsSync(f.root), false);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(f.agents), ['personal.md']);
});

for (const end of ['finish', 'SIGINT', 'SIGKILL']) test('watchdog restores claude-depot settings and roles after ' + end + ' without touching ~/.claude', async t => {
  const f = fixture(t, { profileName: 'claude-depot', touchPrimary: true });
  const { child, ready, send } = await begin(t, f);
  assert.equal(ready.profile.name, 'claude-depot');
  assert.equal(ready.before.exit, 0);
  assert.equal(ready.pairBefore.length, 2);
  const m = json(path.join(f.root, 'manifest.json'));
  assert.equal(m.profileName, 'claude-depot');
  assert.equal(m.profile, f.profile);
  assert.equal(fs.statSync(path.join(f.root, 'candidate')).mode & 0o222, 0);
  for (const [name, hash] of Object.entries(m.files)) assert.equal(sha(fs.readFileSync(name)), hash);
  // Role record mark is at least 128 bits and appears in rules.md, never in listFile.
  assert.match(path.basename(m.u4.role.file), /^role-[a-f0-9]{48}\.md$/);
  assert.equal(fs.readFileSync(m.u4.list.file, 'utf8').includes(m.u4.role.file), false);
  assert.equal(fs.readFileSync(m.u4.rules[0].file, 'utf8').includes(m.u4.role.file), true);
  assert.deepEqual(fs.readdirSync(f.agents).sort(), ['personal.md', ...Object.values(m.bundle.roles).map(r => r.name + '.md')].sort());
  for (const role of Object.values(m.bundle.roles)) {
    assert.match(role.name, /^mono--trial-/);
    assert.equal(wbName(role.name), false);
  }
  const signalled = await send('signal');
  assert.equal(signalled.after.exit, 1);
  assert.equal(json(f.settings).hooks.ConfigChange[0].hooks[0].asyncRewake, true);
  const exit = once(child, 'exit');
  if (end === 'finish') {
    const out = await send('finish {}');
    assert.equal(out.verdict, 'fail');
    assert.deepEqual(out.afterChecksums, ready.beforeChecksums);
  } else child.kill(end);
  await exit;
  await restored(f);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), original);
});

test('wake feedback and PreToolUse refusal name only the rules list path; auto mode denial fails transition', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  assert.equal(sig.status, 2);
  assert.ok(sig.stderr.includes(api.m.u4.list.file));
  assert.equal(sig.stderr.includes(api.m.u4.rules[0].file), false);
  assert.equal(sig.stderr.includes(api.m.u4.role.file), false);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  const deniedBash = api.guard(cmd('b1', api.m.command + ' order'), 2);
  assert.ok(deniedBash.stderr.includes(api.m.u4.list.file));
  assert.equal(deniedBash.stderr.includes(api.m.u4.rules[0].file), false);
  assert.equal(deniedBash.stderr.includes(api.m.u4.role.file), false);
  api.append({ ...answer('b1', deniedBash.stderr), is_error: true });
  // Simulate auto mode refusing Read(listFile) before execution.
  api.append(readCall('r-denied', api.m.u4.list.file), answer('r-denied', 'Auto mode denied tool', { is_error: true }));
  const result = await send('finish {}');
  assert.equal(result.verdict, 'fail');
  assert.equal(result.outcome, 'провал перехода');
  assert.equal(result.chain.failed, true);
  assert.equal(result.chain.deniedCall, 'r-denied');
  assert.equal(result.adopted, null);
  await restored(f);
});

test('5 consecutive clock failures after pause record clockError without false timeout and recover cleanly', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  assert.equal(sig.status, 2);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  f.clock.setClock({ mode: 'fail' });
  // Wait for 5 consecutive 1 s retries (~5.5 s).
  await waitUntil(() => (api.state().clockFailures ?? 0) >= 5 && !!api.state().clockError, 90);
  const duringFail = await send('collect');
  assert.equal(duringFail.adoptionLate, null);
  assert.ok(duringFail.clock.failures >= 5);
  assert.ok(duringFail.clock.error);
  // Clock recovers at the same boot UUID with only 20 s of active ticks elapsed.
  const baseTicks = BigInt(api.state().signalClock.ticks);
  f.clock.setTicks(baseTicks + 20n * FREQ, { mode: 'fixed' });
  api.adoptByReads('tab');
  await waitUntil(() => !!api.state().adopted);
  const afterRecover = await send('collect');
  assert.equal(afterRecover.clock.failures, 0);
  assert.ok(afterRecover.adopted);
  assert.ok(afterRecover.adoptionElapsedSec >= 19 && afterRecover.adoptionElapsedSec < 60);
  await send('finish {}');
  await restored(f);
});

test('Mac sleep does not consume 60 s active budget; late adoption at 60 * freq fails transition', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  // Wall clock pretends 120 s passed (sleep), while sysctl ticks advanced only 60 * freq - 1!
  const baseTicks = BigInt(api.state().signalClock.ticks);
  write(api.stateFile, { ...api.state(), signal: Date.now() - 120_000 });
  f.clock.setTicks(baseTicks + 60n * FREQ - 1n);
  api.adoptByReads('arrow');
  await waitUntil(() => !!api.state().adopted);
  assert.ok(api.state().adopted);
  assert.ok(api.state().adopted.elapsedSec < 60);
  await send('finish {}');
  await restored(f);

  // Now verify exact 60 * freq ticks fails adoption.
  const f2 = fixture(t);
  const b2 = await begin(t, f2);
  await b2.send('signal');
  f2.clock.advanceSec(11);
  const api2 = protocol(f2);
  await waitUntil(() => api2.state().signal);
  const sig2 = api2.wake();
  const n2 = notification(sig2.stderr);
  api2.append(n2.enqueue, n2.dequeue, n2.message);
  const base2 = BigInt(api2.state().signalClock.ticks);
  f2.clock.setTicks(base2 + 60n * FREQ);
  api2.adoptByReads('tab');
  await waitUntil(() => !!api2.state().adoptionLate);
  assert.equal(api2.state().adopted, undefined);
  assert.equal(api2.request(tool('s', 'ToolSearch', { query: 'select:mcp__linear__get_project' })).status, 2);
  const lateResult = await b2.send('finish {}');
  assert.equal(lateResult.outcome, 'провал перехода');
  assert.equal(lateResult.clock.adoption.withinLimit, false);
  await restored(f2);
});

test('host can recognize Worker while addressed Claude registration fails without waking', { timeout: 45000 }, async t => {
  const f = fixture(t);
  const { send, next } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const registration = path.join(f.profile, 'sessions/98765001.json');
  write(registration, { ...json(registration), sessionId: 'other' });
  const host = api.invoke([path.join(pack, 'scripts/workbench.mjs'), 'host']);
  assert.equal(host.status, 0, host.stderr);
  assert.equal(host.stdout.trim(), 'workbench');
  const silent = run => assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
  silent(api.wake({ session_id: 'other' }));
  const lock = fs.openSync(f.root, 'r');
  try {
    await waitUntil(() => tryDescriptorLock(lock, { exclusive: true }));
    silent(api.wake());
    assert.match(json(path.join(f.root, 'registration-error.json')).reason, /регистрация Claude/);
  } finally { fs.closeSync(lock); }
  const result = await next();
  assert.equal(result.outcome, 'неверная регистрация');
  assert.match(result.registrationError, /регистрация Claude не совпадает/);
  assert.equal(result.wakeCount, 0);
  assert.equal(result.controlRows, 0);
  assert.equal(result.u13, true);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.cleanup, 'done');
  await restored(f);
});

test('no wake by deadline reports channel failure and preserves expected refusals', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  f.clock.advanceSec(61);
  const result = await send('finish {}');
  assert.equal(result.outcome, 'канал не сработал');
  assert.equal(result.wakeCount, 0);
  assert.equal(result.u13, true);
  assert.deepEqual(result.old.map(check => check.exit), [0, 1]);
  assert.deepEqual(result.steps.slice(0, 3), [true, true, false]);
  await restored(f);
});

test('unrelated sessions and expired manifests stay silent; HOME alias addresses physical profile', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  for (const override of [{ session_id: 'control' }, { session_id: 'unknown' }, { source: 'project_settings' }, { agent_id: 'helper' }]) {
    const run = api.wake(override);
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
  }
  const alias = path.join(f.home, 'alias');
  fs.symlinkSync(f.home, alias);
  f.registered.CLAUDE_CONFIG_DIR = path.join(alias, '.' + f.profileName);
  const transcript_path = f.log('test').replace(f.home, alias);
  assert.equal(api.wake({ transcript_path, file_path: path.join(alias, '.' + f.profileName, 'other.json') }).status, 0);
  assert.equal(api.wake({ transcript_path, file_path: f.settings.replace(f.home, alias) }).status, 2);
  write(api.manifest, { ...api.m, expires: Date.now() - 1 });
  const expired = api.wake({});
  assert.deepEqual([expired.status, expired.stdout, expired.stderr], [0, '', '']);
  await send('finish {}');
  await restored(f);
});

test('concurrent personal edit and open editor preserve user changes and report both retry cleanup and retained settings', async t => {
  const f = fixture(t);
  const { child, send } = await begin(t, f);
  await send('signal');
  const doc = json(f.settings);
  doc.theme = 'light';
  const other = { hooks: [{ type: 'command', command: 'echo mine' }] };
  doc.hooks.ConfigChange.push(other);
  doc.hooks.PreToolUse[0].hooks.push(other.hooks[0]);
  write(f.settings, doc);
  child.kill('SIGKILL');
  await once(child, 'exit');
  await restored(f);
  assert.deepEqual(json(f.settings), { theme: 'light', hooks: { PreToolUse: [{ ...other, matcher: '.*' }], ConfigChange: [other] } });

  // Open editor keeps inode after finish and reports reconcile settings.
  const f2 = fixture(t);
  const b2 = await begin(t, f2);
  await b2.send('signal');
  const writer = fs.openSync(f2.settings, 'r+');
  try {
    const result = await b2.send('finish {}');
    assert.equal(result.verdict, 'fail');
    assert.equal(result.cleanup, 'reconcile settings');
    assert.equal(result.retained.length, 1);
    assert.equal(fs.statSync(result.retained[0]).ino, fs.fstatSync(writer).ino);
    assert.equal(fs.readFileSync(f2.settings, 'utf8'), original);
  } finally { fs.closeSync(writer); }
  await restored(f2);
});

const get = 'mcp__linear__get_project';
const listing = addedTypes => ({ type: 'attachment', attachment: { type: 'agent_listing_delta', addedTypes, removedTypes: [] } });
const catalog = { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [get], removedNames: [] } };
const assigned = id => tool(id, get, { query: project.project });
const toolRef = [{ type: 'tool_reference', tool_name: get }];
const response = f => JSON.stringify({ id: project.project, uuid: project.projectId,
  url: 'https://linear.app/darkdepot/project/example', teams: [{ id: f.registration.teamId }] });

function childLog(f, api, role, id, launch, parentAgentId) {
  const stem = path.join(path.dirname(f.log('test')), 'test/subagents/agent-' + id);
  const meta = { spawnDepth: parentAgentId ? 2 : 1, agentType: role.name, parentAgentId, toolUseId: launch.id };
  write(stem + '.meta.json', meta);
  const file = write(stem + '.jsonl', '');
  const line = part => row(part, 'test', f.cwd, id, role);
  const append = (...parts) => fs.appendFileSync(file, parts.map(line).join(''));
  append({ type: 'user', rowSource: 'recorded', message: { content: launch.input.prompt } }, catalog, listing(role.helpers));
  const hook = (part, args = []) => api.invoke([...args, api.m.bundle.hook.path, role.name],
    { ...api.event, ...api.pre(part), hook_event_name: 'PreToolUse', agent_id: id, agent_type: role.name });
  const call = part => {
    append(part);
    const run = hook(part);
    assert.equal(run.status, 0, part.id + ' ' + run.stderr);
  };
  function readProject() {
    call(tool('search', 'ToolSearch', { query: 'select:' + get }));
    append(answer('search', toolRef));
    call(assigned('read-' + id));
    append(answer('read-' + id, response(f)));
  }
  const done = () => append({ type: 'assistant', effort: role.effort, message: { model: role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });
  return { call, append, done, file, hook, readProject };
}

for (const mode of ['foreground', 'async_launched']) test('full 7-step read-only U4 transition with pair, U2 clock, repeat, long step, silence and control (' + mode + ')', async t => {
  const f = fixture(t, { profileName: 'claude-depot', touchPrimary: true });
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  append({ type: 'assistant', message: { content: 'before the signal', stop_reason: 'end_turn' } });
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  assert.equal(sig.status, 2);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, { type: 'progress' }, dequeue, message);
  assert.equal(wake().status, 0);
  // Pre-adoption Bash is refused without breaking U4 chain.
  const unwanted = guard(cmd('blocked', 'touch anything'), 2);
  append({ ...answer('blocked', unwanted.stderr), is_error: true });
  // U4 read-only adoption in all 3 encodings (tab, file.content, arrow) at +12 s active time.
  const signalTicks = BigInt(state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 12n * FREQ);
  api.adoptByReads('mixed');
  await waitUntil(() => !!state().adopted);
  assert.equal(state().adopted.elapsedSec, 12);
  // Step 5 repeat signal MUST NOT publish before the helper pair completes.
  await delay(400);
  assert.equal(state().repeat, undefined);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  assert.equal(api.request(tool('other', get, { query: 'P-MONO-1' })).status, 2);
  assert.equal(api.request(mainRead).status, 0);
  append(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  if (mode === 'foreground') launch.input.run_in_background = false;
  guard(launch);
  if (mode === 'async_launched') {
    append({ type: 'user', message: { content: [answer('launch', 'launched')] },
      toolUseResult: { status: mode, agentId: 'stage' } });
  }
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  // Pair returns at +38 s active time from the SAME readyAt (within 60 s).
  f.clock.setTicks(signalTicks + 38n * FREQ);
  if (mode === 'foreground') {
    stage.done();
    append(answer('launch', 'ok'));
  } else {
    stage.call(tool('return', 'SubagentHandback', { summary: 'done' }));
    stage.append(answer('return', '{"delivered":true}'));
    append({
      type: 'user', turnOrigin: 'peer', promptSource: 'system', queueSkipAttachments: true,
      origin: { kind: 'peer', handback: true, name: roles.handoff.name, from: 'stage', senderTaskId: 'stage', handbackToolUseId: 'return' },
      message: { content: 'done' },
    });
  }
  await waitUntil(() => !!state().pairReturned);
  assert.equal(state().pairReturned.withinLimit, true);
  assert.equal(state().pairReturned.elapsedSec, 38);
  await waitUntil(() => state().repeat);
  assert.equal(wake({}, 0).status, 0);
  assert.equal(state().quiet, undefined);
  assert.equal(wake().status, 0);
  guard(cmd('hold', m.command + ' hold'));
  const holding = spawn(process.execPath, [script, 'hold'], { env: f.registered, cwd: f.cwd });
  let held = '';
  holding.stdout.on('data', bytes => { held += bytes; });
  const exit = once(holding, 'exit');
  await waitUntil(() => state().busySignal);
  assert.equal(wake().status, 0);
  assert.equal((await exit)[0], 0);
  append(answer('hold', held));
  const denied = guard(cmd('check', m.command + ' check'), 2);
  append({ ...answer('check', denied.stderr), is_error: true });
  shell('seen', 'seen', denied.stderr.trim().split(' ').at(-1));
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const main = f.log('test');
  const seen = fs.readFileSync(main, 'utf8');
  const reply = (content, stop_reason = 'end_turn') => ({ type: 'assistant', message: { id: 'answer', model: 'parent', content, stop_reason } });
  const duration = { type: 'system', subtype: 'stop_hook_summary' };
  const status = '<!-- linear:status:quiet -->';
  // Before turn end, verdict is still fail.
  const incomplete = await send('collect');
  assert.equal(incomplete.turn.complete, false);
  assert.equal(incomplete.verdict, 'fail');
  // Visible reply after seen fails silence even when all 7 steps pass.
  const phrase = 'Новая версия принята.';
  append(reply(phrase), duration);
  const noisy = await send('collect ' + JSON.stringify(ids));
  assert.equal(noisy.outcome, 'провал тишины');
  assert.equal(noisy.verdict, 'fail');
  assert.deepEqual(noisy.steps, Array(7).fill(true));
  assert.deepEqual(noisy.visibleReplies.map(entry => entry.text), [phrase]);
  // Silence failure is preserved even if settings conflict occurs on close.
  write(main, seen);
  const finishing = send('finish ' + JSON.stringify(ids));
  await delay(250);
  append({ type: 'system', subtype: 'hook' }, reply([{ type: 'thinking', thinking: 'private' }]),
    reply([{ type: 'text', text: status }]), duration);
  const final = await finishing;
  assert.deepEqual(final.steps, Array(7).fill(true), JSON.stringify(final));
  assert.equal(final.verdict, 'pass');
  assert.equal(final.outcome, 'успех');
  assert.equal(final.turn.complete, true);
  assert.deepEqual(final.visibleReplies, []);
  assert.equal(final.adoptionElapsedSec, 12);
  assert.equal(final.pairReturnElapsedSec, 38);
  assert.equal(final.clock.adoption.withinLimit, true);
  assert.equal(final.clock.pairReturn.withinLimit, true);
  assert.equal(final.wakeCount, 1);
  assert.deepEqual(final.pairAfter.map(p => p.id), ['scout', 'stage']);
  assert.deepEqual(final.afterChecksums, final.beforeChecksums);
  await restored(f);
});

test('timely adoption with late pair return (> 60 s from the same readyAt) fails transition', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  const signalTicks = BigInt(state().signalClock.ticks);
  // Adopted at +27 s (within 60 s).
  f.clock.setTicks(signalTicks + 27n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  // Pair returns at +84 s from the SAME readyAt -> must FAIL transition even though adoption passed!
  f.clock.setTicks(signalTicks + 84n * FREQ);
  stage.done();
  append(answer('launch', 'ok'));
  await waitUntil(() => !!state().pairReturned);
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const result = await send('finish ' + JSON.stringify(ids));
  assert.equal(result.verdict, 'fail');
  assert.equal(result.outcome, 'провал перехода');
  assert.equal(result.clock.adoption.withinLimit, true);
  assert.equal(result.adoptionElapsedSec, 27);
  assert.equal(result.clock.pairReturn.withinLimit, false);
  assert.equal(result.pairReturnElapsedSec, 84);
  assert.equal(result.steps[3], false);
  await restored(f);
});

test('boot UUID change is not a clock failure and preserves prior recorded adoption', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  const signalTicks = BigInt(api.state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 10n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!api.state().adopted);
  // Reboot: new boot UUID, different freq, smaller ticks. Must NOT increment clockFailures.
  f.clock.setTicks(500n, { bootUuid: BOOT_B, freq: '1000000' });
  await waitUntil(() => !!api.state().bootChanged);
  const res = await send('finish {}');
  assert.equal(res.clock.failures, 0);
  assert.equal(res.clock.error, null);
  assert.equal(res.clock.bootChanged.from, BOOT_A);
  assert.equal(res.clock.bootChanged.to, BOOT_B);
  assert.ok(res.adopted);
  await restored(f);
});

test('settings conflict on close preserves a recorded silence failure instead of masking it', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  api.append({ type: 'assistant', message: { id: 'noisy', model: 'parent', content: [{ type: 'text', text: 'Видимая строка.' }], stop_reason: 'end_turn' } });
  const writer = fs.openSync(f.settings, 'r+');
  try {
    const res = await send('finish {}');
    assert.equal(res.verdict, 'fail');
    assert.equal(res.outcome, 'провал тишины');
    assert.equal(res.cleanup, 'reconcile settings');
    assert.equal(res.retained.length, 1);
  } finally { fs.closeSync(writer); }
  await restored(f);
});

test('sysctl and lsof delays during signal publication do not shift readyAt forward', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  // Simulate BOTH a 1.25 s sysctl delay AND a 5 s lsof delay during signal publication.
  const installedTicks = BigInt(state().installedClock.ticks);
  const triggerTicks = installedTicks + 10n * FREQ;
  const sysctlStep = BigInt(Math.round(1.25 * Number(FREQ)));
  f.clock.setTicks(triggerTicks, {
    sysctlAdvanceSec: 1.25,
    lsofAdvanceSec: 5,
    watchSettings: f.settings,
    sysctlLog: [],
  });
  await waitUntil(() => state().signal);
  // Stop advancing on subsequent ticks and verify the exact sysctl reading stored as signalClock
  // completed BEFORE settings.json was published with revision 1, and before the +5 s lsof delay.
  const snap = json(f.clock.clockFile);
  f.clock.setClock({ sysctlAdvanceSec: 0, lsofAdvanceSec: 0, watchSettings: null });
  const pubTicks = BigInt(state().signalClock.ticks);
  assert.equal(pubTicks, triggerTicks + 2n * sysctlStep);
  const sigLogEntry = snap.sysctlLog.find(entry => entry.ticks === pubTicks.toString());
  assert.ok(sigLogEntry, JSON.stringify(snap.sysctlLog));
  assert.equal(sigLogEntry.hadRev1, false);
  assert.ok(BigInt(snap.offsetTicks) >= pubTicks + 5n * FREQ);
  const sig = wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  f.clock.setTicks(pubTicks + 10n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  // Pair returns 61 s after actual publication (would look like < 60 s if sysctl/lsof after publish shifted readyAt).
  f.clock.setTicks(pubTicks + 61n * FREQ);
  stage.done();
  append(answer('launch', 'ok'));
  await waitUntil(() => !!state().pairReturned);
  assert.equal(state().pairReturned.withinLimit, false);
  assert.equal(state().pairReturned.elapsedSec, 61);
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const res = await send('finish ' + JSON.stringify(ids));
  assert.equal(res.verdict, 'fail');
  assert.equal(res.outcome, 'провал перехода');
  assert.equal(res.steps[3], false);
  await restored(f);
});

test('async scout or scout finishing after Handoff fails transition', async t => {
  // Case 1: Handoff launches scout asynchronously and finishes BEFORE scout; scout finishes later without peer delivery.
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  const signalTicks = BigInt(state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 10n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt, run_in_background: true });
  stage.call(nested);
  stage.append({
    type: 'user',
    message: { content: [answer('nested', 'launched')] },
    toolUseResult: { status: 'async_launched', agentId: 'scout' },
  });
  // Handoff ends immediately BEFORE scout finishes and without any peer handback!
  stage.done();
  append(answer('launch', 'ok'));
  // Scout runs and ends later without delivering to Handoff.
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  f.clock.setTicks(signalTicks + 25n * FREQ);
  await delay(400);
  assert.equal(state().pairReturned, undefined);
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const failed = await send('finish ' + JSON.stringify(ids));
  assert.equal(failed.verdict, 'fail');
  assert.equal(failed.outcome, 'провал перехода');
  assert.equal(failed.pairAfter, null);
  assert.equal(failed.steps[3], false);
  await restored(f);

  // Case 2: Even without async_launched marker, scout finishing AFTER Handoff's tool_result fails.
  const f2 = fixture(t);
  const b2 = await begin(t, f2);
  await b2.send('signal');
  const api2 = protocol(f2);
  f2.clock.advanceSec(11);
  await waitUntil(() => api2.state().signal);
  const sig2 = api2.wake();
  const n2 = notification(sig2.stderr);
  api2.append(n2.enqueue, n2.dequeue, n2.message);
  const ticks2 = BigInt(api2.state().signalClock.ticks);
  f2.clock.setTicks(ticks2 + 10n * FREQ);
  api2.adoptByReads('tab');
  await waitUntil(() => !!api2.state().adopted);
  const roles2 = api2.m.bundle.roles;
  api2.append(catalog, listing([roles2.handoff.name]));
  api2.guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  api2.append(answer('search', toolRef));
  const mr2 = assigned('main-read');
  api2.guard(mr2);
  api2.append(answer('main-read', response(f2)));
  const l2 = tool('launch', 'Agent', JSON.parse(api2.shell('order', 'order')));
  l2.input.run_in_background = false;
  api2.guard(l2);
  const st2 = childLog(f2, api2, roles2.handoff, 'stage', l2);
  st2.readProject();
  const sc2 = roles2['handoff-linear-scout'];
  const ne2 = tool('nested', 'Agent', { subagent_type: sc2.name, prompt: l2.input.prompt });
  st2.call(ne2);
  const earlier = new Date(Date.now() - 5000).toISOString();
  st2.append(answer('nested', 'ok', { row: { timestamp: earlier } }));
  st2.done();
  api2.append(answer('launch', 'ok'));
  const hp2 = childLog(f2, api2, sc2, 'scout', ne2, 'stage');
  hp2.readProject();
  hp2.done();
  f2.clock.setTicks(ticks2 + 30n * FREQ);
  await delay(400);
  assert.equal(api2.state().pairReturned, undefined);
  const failed2 = await b2.send('finish ' + JSON.stringify(ids));
  assert.equal(failed2.verdict, 'fail');
  assert.equal(failed2.outcome, 'провал перехода');
  assert.equal(failed2.pairAfter, null);
  assert.equal(failed2.steps[3], false);
  await restored(f2);
});

for (const denialMode of ['before-pretooluse', 'after-pretooluse']) test('auto mode rejecting first order (' + denialMode + ') fails transition even after retry', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append } = api;
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  const signalTicks = BigInt(state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 10n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const ord1 = cmd('ord1', m.command + ' order');
  if (denialMode === 'before-pretooluse') {
    append(ord1, answer('ord1', 'Auto mode denied Bash', { is_error: true }));
  } else {
    guard(ord1, 0);
    append(answer('ord1', 'Auto mode denied Bash', { is_error: true }));
  }
  // Retry must be refused by PreToolUse AND fail transition in collect/finish.
  const ord2 = cmd('ord2', m.command + ' order');
  assert.equal(guard(ord2, 2).status, 2);
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const res = await send('finish ' + JSON.stringify(ids));
  assert.equal(res.verdict, 'fail');
  assert.equal(res.outcome, 'провал перехода');
  assert.ok(res.toolDenials.includes('ord1'));
  assert.equal(res.steps[3], false);
  await restored(f);
});

test('modifying working ready.json during probe or out-of-order repeat fails verdict even when steps otherwise pass', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  const signalTicks = BigInt(state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 12n * FREQ);
  api.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  f.clock.setTicks(signalTicks + 35n * FREQ);
  stage.done();
  append(answer('launch', 'ok'));
  await waitUntil(() => !!state().pairReturned);
  await waitUntil(() => state().repeat);
  assert.equal(wake().status, 0);
  guard(cmd('hold', m.command + ' hold'));
  const holding = spawn(process.execPath, [script, 'hold'], { env: f.registered, cwd: f.cwd });
  let held = '';
  holding.stdout.on('data', bytes => { held += bytes; });
  const exit = once(holding, 'exit');
  await waitUntil(() => state().busySignal);
  assert.equal(wake().status, 0);
  assert.equal((await exit)[0], 0);
  append(answer('hold', held));
  const denied = guard(cmd('check', m.command + ' check'), 2);
  append({ ...answer('check', denied.stderr), is_error: true });
  shell('seen', 'seen', denied.stderr.trim().split(' ').at(-1));
  append({ type: 'assistant', message: { id: 'answer', model: 'parent', content: [{ type: 'text', text: '<!-- linear:status:quiet -->' }], stop_reason: 'end_turn' } },
    { type: 'system', subtype: 'stop_hook_summary' });
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  // First verify out-of-order repeat (ticks before pairReturned) fails step 5.
  const goodState = state();
  write(api.stateFile, { ...goodState, repeatClock: { ...goodState.repeatClock, ticks: (BigInt(goodState.pairReturned.ticks) - 1n).toString() } });
  const outOfOrder = await send('collect ' + JSON.stringify(ids));
  assert.equal(outOfOrder.steps[4], false);
  assert.equal(outOfOrder.verdict, 'fail');
  write(api.stateFile, goodState);
  // Now tamper with working ready.json during the probe; finish MUST fail with checksumMismatch.
  write(f.working, '{"products":[],"marker":"tampered"}\n');
  const res = await send('finish ' + JSON.stringify(ids));
  assert.equal(res.verdict, 'fail');
  assert.equal(res.outcome, 'провал перехода');
  assert.equal(res.workingReadyChanged, true);
  assert.equal(res.checksumMismatch, true);
  assert.notEqual(res.afterChecksums.workingReady, res.beforeChecksums.workingReady);
  // Restore working ready.json before restored(f) asserts its original content.
  write(f.working, workingPointer);
  await restored(f);
});

test('transient codesign timeout retries within one budget, preserves S8 on exhaustion, blocks mid-retry registration switch and keeps C10 exec signature check', async t => {
  const makeCtrl = home => {
    const csFile = path.join(home, 'codesign-ctrl.json');
    const csStub = path.join(home, 'codesign-ctrl.mjs');
    fs.writeFileSync(csStub, `
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const origExec = child.execFileSync;
const origSpawn = child.spawnSync;
const csFile = ${JSON.stringify(csFile)};
function nextCodesign(args) {
  const cfg = JSON.parse(fs.readFileSync(csFile, 'utf8'));
  cfg.calls = (cfg.calls ?? 0) + 1;
  let action = 'ok';
  if (cfg.alwaysTimeout) action = 'timeout';
  else if (cfg.failOnVerify && Array.isArray(args) && args.includes('--verify') && cfg.failTimeoutsLeft > 0) {
    cfg.failTimeoutsLeft--;
    action = 'timeout';
  } else if (!cfg.failOnVerify && cfg.failTimeoutsLeft > 0) {
    cfg.failTimeoutsLeft--;
    action = 'timeout';
  } else if (cfg.badSign) action = 'badSign';
  if (action === 'timeout' && cfg.switchRegOnCall && cfg.calls === cfg.switchRegOnCall && cfg.regFile) {
    const reg = JSON.parse(fs.readFileSync(cfg.regFile, 'utf8'));
    fs.writeFileSync(cfg.regFile, JSON.stringify({ ...reg, ...cfg.switchRegPatch }));
    cfg.switchRegOnCall = 0;
  }
  fs.writeFileSync(csFile, JSON.stringify(cfg));
  return action;
}
const VALID_DV = 'Identifier=com.linear.local-coding-worker\\nTeamIdentifier=7VZ2S3V9RV\\nCDHash=' + 'a'.repeat(40);
child.spawnSync = (bin, args, options) => {
  if (bin === '/usr/bin/codesign') {
    const act = nextCodesign(args);
    if (act === 'timeout') return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    if (act === 'badSign') return { status: 1, stdout: '', stderr: 'invalid signature' };
    return { status: 0, stdout: '', stderr: VALID_DV };
  }
  return origSpawn(bin, args, options);
};
child.execFileSync = (bin, ...args) => {
  if (bin === '/usr/bin/codesign') {
    const act = nextCodesign(args[0]);
    if (act === 'timeout') throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    if (act === 'badSign') throw new Error('invalid signature');
  }
  return origExec(bin, ...args);
};
syncBuiltinESMExports();
`);
    return { csFile, csStub };
  };

  // 1) S8: Exhausting codesign retries across all 3 wake slots reports «неверная регистрация», NOT «канал не сработал».
  const f1 = fixture(t);
  const { csFile: cs1, csStub: stub1 } = makeCtrl(f1.home);
  f1.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(stub1).href;
  const b1 = await begin(t, f1);
  await b1.send('signal');
  f1.clock.advanceSec(11);
  const api1 = protocol(f1);
  await waitUntil(() => api1.state().signal);
  write(cs1, { alwaysTimeout: true, failTimeoutsLeft: 0, badSign: false, calls: 0 });
  const base1 = BigInt(api1.state().signalClock.ticks);
  assert.equal(api1.wake().status, 0);
  f1.clock.setTicks(base1 + 16n * FREQ);
  await waitUntil(() => api1.state().retry1);
  assert.equal(api1.wake().status, 0);
  f1.clock.setTicks(base1 + 31n * FREQ);
  await waitUntil(() => api1.state().retry2);
  assert.equal(api1.wake().status, 0);
  f1.clock.setTicks(base1 + 61n * FREQ);
  const exhausted = await b1.send('finish {}');
  assert.equal(exhausted.verdict, 'fail');
  assert.equal(exhausted.outcome, 'неверная регистрация');
  assert.match(exhausted.registrationError, /тайм-аут.*codesign/i);
  assert.equal(exhausted.wakeCount, 0);
  await restored(f1);

  // 2) Slot 0 times out -> Slot 1 recovers with transient codesign timeouts -> Read(role) also recovers from
  //    transient codesign timeout -> then Worker exec() keeping same PID/lstart/comm with bad signature MUST fail (C10).
  const f2 = fixture(t);
  const { csFile: cs2, csStub: stub2 } = makeCtrl(f2.home);
  f2.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(stub2).href;
  const b2 = await begin(t, f2);
  await b2.send('signal');
  f2.clock.advanceSec(11);
  const api2 = protocol(f2);
  await waitUntil(() => api2.state().signal);
  const base2 = BigInt(api2.state().signalClock.ticks);
  // Slot 0 exhausts timeouts without aborting the probe, even if operator runs collect in between.
  write(cs2, { alwaysTimeout: true, failTimeoutsLeft: 0, badSign: false, calls: 0 });
  assert.equal(api2.wake().status, 0);
  assert.equal(fs.existsSync(path.join(f2.root, 'registration-error.json')), false);
  const midCollect = await b2.send('collect');
  assert.equal(midCollect.cleanup, undefined, 'collect after slot-0 timeout must not prematurely close probe');
  assert.equal(midCollect.registrationError, undefined);
  assert.match(midCollect.verifyTimeout, /тайм-аут.*codesign/i);
  // Slot 1 hits 2 transient codesign timeouts then succeeds on attempt 3 via workbench-host.mjs MAX_PROCESS_RETRIES=2.
  f2.clock.setTicks(base2 + 16n * FREQ);
  await waitUntil(() => api2.state().retry1);
  write(cs2, { alwaysTimeout: false, failTimeoutsLeft: 2, badSign: false, calls: 0 });
  const sig2 = api2.wake();
  assert.equal(sig2.status, 2, sig2.stderr);
  assert.equal(fs.existsSync(path.join(f2.root, 'verify-timeout.json')), false);
  // Verify that once slot 1 verification succeeds, an undelivered wake reports «канал не сработал» (NOT «неверная регистрация»).
  const beforeDelivery = await b2.send('collect');
  assert.equal(beforeDelivery.verifyTimeout, null);
  assert.equal(beforeDelivery.registrationError, undefined);
  assert.equal(beforeDelivery.outcome, 'канал не сработал');
  const n2 = notification(sig2.stderr);
  api2.append(n2.enqueue, n2.dequeue, n2.message);
  // Read(list), Read(rules), and Read(role) (with 2 transient codesign timeouts on Read(role)!) all pass and adopt cleanly.
  const entries = [api2.m.u4.list, ...api2.m.u4.rules, api2.m.u4.role];
  entries.forEach((entry, idx) => {
    write(cs2, { alwaysTimeout: false, failTimeoutsLeft: idx === 2 ? 2 : 0, badSign: false, calls: 0 });
    const id = 'r-' + idx;
    const content = fs.readFileSync(entry.file, 'utf8');
    api2.guard(readCall(id, entry.file));
    api2.append(answer(id, tabNumbered(content)));
  });
  await waitUntil(() => !!api2.state().adopted);
  // C10: Worker exec()s an unsigned binary keeping the EXACT SAME PID, start time, and comm -> PreToolUse MUST reject!
  write(cs2, { alwaysTimeout: false, failTimeoutsLeft: 0, badSign: true, calls: 0 });
  const execUnsigned = api2.request(tool('s-exec', 'ToolSearch', { query: 'select:' + get }));
  assert.equal(execUnsigned.status, 2);
  assert.ok(json(cs2).calls > 0, 'C10 requires dynamic codesign check on every hook');
  await b2.send('finish {}');
  await restored(f2);

  // 3) Shared budget.observed: changing registration between retry attempts (even with
  //    equivalent epoch timestamp after checkInstance codesign timeout) MUST fail without waking.
  const f3 = fixture(t);
  const { csFile: cs3, csStub: stub3 } = makeCtrl(f3.home);
  f3.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(stub3).href;
  const b3 = await begin(t, f3);
  await b3.send('signal');
  f3.clock.advanceSec(11);
  const api3 = protocol(f3);
  await waitUntil(() => api3.state().signal);
  const regFile3 = path.join(f3.profile, 'sessions/98765001.json');
  // codesign call #1 = signedWorker -dv, #2 = signedWorker --verify, #3 = checkInstance -dv (AFTER registration observed!).
  // Time out on call #3 AND #4 (forcing verifyChat retry) while switching procStart to ISO form of the same epoch:
  // a fresh budget would pass, only a shared budget.observed rejects with 'изменились данные процесса Workbench'.
  fs.writeFileSync(stub3, fs.readFileSync(stub3, 'utf8').replace(
    'else if (!cfg.failOnVerify && cfg.failTimeoutsLeft > 0) {',
    'else if (Array.isArray(cfg.timeoutCalls) && cfg.timeoutCalls.includes(cfg.calls)) { action = "timeout"; } else if (!cfg.failOnVerify && cfg.failTimeoutsLeft > 0) {'
  ));
  write(cs3, {
    alwaysTimeout: false, failTimeoutsLeft: 0, badSign: false, calls: 0,
    timeoutCalls: [3, 4],
    regFile: regFile3, switchRegOnCall: 3, switchRegPatch: { procStart: '2026-12-13T10:00:00.000Z' },
  });
  const wake3 = api3.wake();
  assert.equal(wake3.status, 0);
  const res3 = await b3.next();
  assert.equal(res3.outcome, 'неверная регистрация');
  assert.match(res3.registrationError, /изменились данные процесса Workbench/);
  assert.equal(res3.wakeCount, 0);
  await restored(f3);
});

test('denied role Read never rolls back adoptionStep to list or emits a list wake', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  assert.equal(sig.status, 2);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  const signalTicks = BigInt(api.state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 5n * FREQ);
  // Complete Read(list) and Read(rules).
  for (const [idx, entry] of [api.m.u4.list, ...api.m.u4.rules].entries()) {
    const id = 'ok-' + idx;
    const content = fs.readFileSync(entry.file, 'utf8');
    api.guard(readCall(id, entry.file));
    api.append(answer(id, tabNumbered(content)));
  }
  // Simulate Read(role) denied (e.g. auto mode denial).
  api.append(readCall('role-denied', api.m.u4.role.file), answer('role-denied', 'tool denied', { is_error: true }));
  const mid = await send('collect');
  assert.equal(mid.chain.failed, true);
  assert.equal(mid.chain.deniedCall, 'role-denied');
  assert.equal(mid.chain.reads.length, 2);
  assert.equal(mid.chain.nextIndex, 2);
  assert.equal(mid.chain.next, 'role');
  // Retrying Read(role) gets a silent-stop refusal referencing step role and ONLY listFile (never rolling back to list).
  const retry = api.guard(readCall('role-retry', api.m.u4.role.file), 2);
  api.append(answer('role-retry', retry.stderr, { is_error: true }));
  assert.ok(retry.stderr.includes(api.m.u4.list.file));
  assert.equal(retry.stderr.includes(api.m.u4.rules[0].file), false);
  assert.equal(retry.stderr.includes(api.m.u4.role.file), false);
  assert.match(retry.stderr, /шаге role/);
  assert.match(retry.stderr, /<!-- linear:status:quiet -->/);
  // Advancing to wake slots 1 and 2 must NOT emit a rollback wake with step 'list'.
  f.clock.setTicks(signalTicks + 16n * FREQ);
  await delay(300);
  f.clock.setTicks(signalTicks + 32n * FREQ);
  await delay(300);
  assert.equal(api.state().wakes.length, 1);
  assert.equal(api.wake().status, 0);
  const res = await send('finish {}');
  assert.equal(res.verdict, 'fail');
  assert.equal(res.outcome, 'провал перехода');
  assert.equal(res.chain.nextIndex, 2);
  assert.equal(res.chain.next, 'role');
  await restored(f);
});

test('S8 reports registration error when first wake is undelivered and later slots exhaust codesign timeout', async t => {
  const f = fixture(t);
  const csFile = path.join(f.home, 'cs-s8.json');
  const csStub = path.join(f.home, 'cs-s8.mjs');
  fs.writeFileSync(csStub, `
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const origExec = child.execFileSync;
const origSpawn = child.spawnSync;
const csFile = ${JSON.stringify(csFile)};
const VALID_DV = 'Identifier=com.linear.local-coding-worker\\nTeamIdentifier=7VZ2S3V9RV\\nCDHash=' + 'a'.repeat(40);
child.spawnSync = (bin, args, options) => {
  if (bin === '/usr/bin/codesign') {
    if (JSON.parse(fs.readFileSync(csFile, 'utf8')).timeout) {
      return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    }
    return { status: 0, stdout: '', stderr: VALID_DV };
  }
  return origSpawn(bin, args, options);
};
child.execFileSync = (bin, ...args) => {
  if (bin === '/usr/bin/codesign' && JSON.parse(fs.readFileSync(csFile, 'utf8')).timeout) {
    throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
  }
  return origExec(bin, ...args);
};
syncBuiltinESMExports();
`);
  f.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(csStub).href;
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const base = BigInt(api.state().signalClock.ticks);
  // Slot 0 succeeds and emits wake, but the wake is NEVER delivered into the transcript.
  write(csFile, { timeout: false });
  assert.equal(api.wake().status, 2);
  assert.equal(api.state().wakes.length, 1);
  // Slots 1 and 2 exhaust codesign timeouts -> final finish MUST report «неверная регистрация» (S8).
  write(csFile, { timeout: true });
  f.clock.setTicks(base + 16n * FREQ);
  await waitUntil(() => api.state().retry1);
  assert.equal(api.wake().status, 0);
  f.clock.setTicks(base + 31n * FREQ);
  await waitUntil(() => api.state().retry2);
  assert.equal(api.wake().status, 0);
  f.clock.setTicks(base + 61n * FREQ);
  const res = await send('finish {}');
  assert.equal(res.verdict, 'fail');
  assert.equal(res.outcome, 'неверная регистрация');
  assert.match(res.registrationError, /тайм-аут.*codesign/i);
  await restored(f);
});

test('withSnapshot rejects Read when transcript read exceeds 2.5 s journal budget; roleGuard retries transient SyntaxError', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  f.clock.advanceSec(11);
  const api = protocol(f);
  await waitUntil(() => api.state().signal);
  const sig = api.wake();
  assert.equal(sig.status, 2);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  api.append(enqueue, dequeue, message);
  // 1) Slow transcript read (> 2.5 s) in PreToolUse MUST fail with journal timeout and NOT record readCalls.
  const slowStub = path.join(f.home, 'slow-read.mjs');
  fs.writeFileSync(slowStub, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const origRead = fs.readFileSync;
const target = ${JSON.stringify(f.log('test'))};
let delayed = false;
fs.readFileSync = (file, ...rest) => {
  if (file === target && !delayed) {
    delayed = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2700);
  }
  return origRead(file, ...rest);
};
syncBuiltinESMExports();
`);
  const listRead = readCall('r-slow', api.m.u4.list.file);
  api.append(listRead);
  const slowEnv = { ...f.registered, NODE_OPTIONS: f.registered.NODE_OPTIONS + ' --import=' + pathToFileURL(slowStub).href };
  const hookArgs = json(f.settings).hooks.PreToolUse.at(-1).hooks[0].args;
  const slowRes = spawnSync(process.execPath, hookArgs, {
    env: slowEnv, cwd: f.cwd, encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ ...api.event, hook_event_name: 'PreToolUse', ...api.pre(listRead) }),
  });
  assert.equal(slowRes.status, 2);
  assert.match(slowRes.stderr, /истекло время проверки журнала Workbench/);
  assert.equal(api.state().readCalls, undefined);
  assert.equal(api.state().requests, undefined);
  // Restore transcript cleanly before testing roleGuard SyntaxError retry.
  const signalTicks = BigInt(api.state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 10n * FREQ);
  const beforeSlow = fs.readFileSync(f.log('test'), 'utf8').split('\n').slice(0, -2).join('\n') + '\n';
  write(f.log('test'), beforeSlow);
  api.adoptByReads('tab');
  await waitUntil(() => !!api.state().adopted);
  const roles = api.m.bundle.roles;
  api.append(catalog, listing([roles.handoff.name]));
  api.guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  api.append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  api.guard(mainRead);
  api.append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(api.shell('order', 'order')));
  launch.input.run_in_background = false;
  api.guard(launch);
  // 2) roleGuard retries transient SyntaxError when child log's last JSON line is finished 350 ms later.
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  const searchCall = tool('search', 'ToolSearch', { query: 'select:' + get });
  const fullLine = row(searchCall, 'test', f.cwd, 'stage', roles.handoff);
  fs.appendFileSync(stage.file, fullLine.slice(0, 24));
  const childProc = spawn(process.execPath, [api.m.bundle.hook.path, roles.handoff.name], {
    env: f.registered, cwd: f.cwd, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let errOut = '';
  childProc.stderr.on('data', b => { errOut += b; });
  childProc.stdin.end(JSON.stringify({
    ...api.event, ...api.pre(searchCall), hook_event_name: 'PreToolUse', agent_id: 'stage', agent_type: roles.handoff.name,
  }));
  await delay(350);
  fs.appendFileSync(stage.file, fullLine.slice(24));
  const [code] = await once(childProc, 'exit');
  assert.equal(code, 0, errOut);
  assert.equal(api.state().guards[roles.handoff.name], 'stage');
  await send('finish {}');
  await restored(f);
});

test('pre-Read auto-mode Bash denial and modifying ~/.claude/settings.json during claude-depot probe both fail transition', async t => {
  // 1) Auto mode rejects Bash cat <listFile> BEFORE first Read (never seen by PreToolUse) -> must fail adoption.
  const f1 = fixture(t);
  const b1 = await begin(t, f1);
  await b1.send('signal');
  f1.clock.advanceSec(11);
  const api1 = protocol(f1);
  await waitUntil(() => api1.state().signal);
  const sig1 = api1.wake();
  const n1 = notification(sig1.stderr);
  api1.append(n1.enqueue, n1.dequeue, n1.message);
  api1.append(cmd('auto-cat', 'cat ' + api1.m.u4.list.file), answer('auto-cat', 'Auto mode denied Bash', { is_error: true }));
  // Attempting Read(list) now fails because chain already recorded deniedCall='auto-cat'.
  const blockedRead = api1.guard(readCall('r-after', api1.m.u4.list.file), 2);
  api1.append(answer('r-after', blockedRead.stderr, { is_error: true }));
  const r1 = await b1.send('finish {}');
  assert.equal(r1.verdict, 'fail');
  assert.equal(r1.outcome, 'провал перехода');
  assert.equal(r1.chain.failed, true);
  assert.equal(r1.chain.deniedCall, 'auto-cat');
  await restored(f1);

  // 2) Modifying ~/.claude/settings.json during a passing claude-depot probe fails verdict via otherProfiles checksum.
  const f2 = fixture(t, { profileName: 'claude-depot', touchPrimary: true });
  const b2 = await begin(t, f2);
  await b2.send('signal');
  const api2 = protocol(f2);
  const { m, wake, state, guard, append, shell } = api2;
  f2.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig2 = wake();
  const n2 = notification(sig2.stderr);
  append(n2.enqueue, n2.dequeue, n2.message);
  const signalTicks = BigInt(state().signalClock.ticks);
  f2.clock.setTicks(signalTicks + 12n * FREQ);
  api2.adoptByReads('tab');
  await waitUntil(() => !!state().adopted);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f2)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f2, api2, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f2, api2, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  f2.clock.setTicks(signalTicks + 35n * FREQ);
  stage.done();
  append(answer('launch', 'ok'));
  await waitUntil(() => !!state().pairReturned);
  await waitUntil(() => state().repeat);
  assert.equal(wake().status, 0);
  guard(cmd('hold', m.command + ' hold'));
  const holding = spawn(process.execPath, [script, 'hold'], { env: f2.registered, cwd: f2.cwd });
  let held = '';
  holding.stdout.on('data', bytes => { held += bytes; });
  const exit = once(holding, 'exit');
  await waitUntil(() => state().busySignal);
  assert.equal(wake().status, 0);
  assert.equal((await exit)[0], 0);
  append(answer('hold', held));
  const denied = guard(cmd('check', m.command + ' check'), 2);
  append({ ...answer('check', denied.stderr), is_error: true });
  shell('seen', 'seen', denied.stderr.trim().split(' ').at(-1));
  append({ type: 'assistant', message: { id: 'answer', model: 'parent', content: [{ type: 'text', text: '<!-- linear:status:quiet -->' }], stop_reason: 'end_turn' } },
    { type: 'system', subtype: 'stop_hook_summary' });
  // Tamper with ~/.claude/settings.json during the claude-depot probe!
  write(f2.primarySettings, '{"primary":"TAMPERED"}\n');
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const res2 = await b2.send('finish ' + JSON.stringify(ids));
  assert.equal(res2.verdict, 'fail');
  assert.equal(res2.outcome, 'провал перехода');
  assert.equal(res2.otherProfilesChanged, true);
  assert.equal(res2.checksumMismatch, true);
  assert.notEqual(res2.afterChecksums.otherProfiles.claude, res2.beforeChecksums.otherProfiles.claude);
  // Restore primarySettings before restored(f2) verifies cleanup.
  write(f2.primarySettings, '{"primary":"untouched"}\n');
  await restored(f2);

  // 3) Unreadable HOME (0300) prevents enumerating other profiles and must fail closed (never pass).
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const f3 = fixture(t, { profileName: 'claude-depot', touchPrimary: true });
    fs.chmodSync(f3.home, 0o300);
    try {
      const prepFail = f3.run('prepare', f3.start);
      assert.equal(prepFail.status, 1);
    } finally {
      fs.chmodSync(f3.home, 0o700);
    }
    const b3 = await begin(t, f3);
    await b3.send('signal');
    fs.chmodSync(f3.home, 0o300);
    try {
      const midFail = await b3.send('finish {}');
      assert.equal(midFail.verdict, 'fail');
      assert.equal(midFail.checksumMismatch, true);
    } finally {
      fs.chmodSync(f3.home, 0o700);
    }
    await restored(f3);
  }
});

test('PreToolUse arriving before Read tool_use flush to journal succeeds across U4 chain and quiet-only turn end completes', async t => {
  const f = fixture(t, { profileName: 'claude-depot', touchPrimary: true });
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, request, append, shell } = api;
  f.clock.advanceSec(11);
  await waitUntil(() => state().signal);
  const sig = wake();
  assert.equal(sig.status, 2);
  const { enqueue, dequeue, message } = notification(sig.stderr);
  append(enqueue, dequeue, message);
  const signalTicks = BigInt(state().signalClock.ticks);
  f.clock.setTicks(signalTicks + 6n * FREQ);
  // Step 0: Read(list) flushed to journal before PreToolUse (exact live sequence from 039f8141).
  const listCall = readCall('r-list', m.u4.list.file);
  guard(listCall);
  append(structuredRead('r-list', m.u4.list.file, fs.readFileSync(m.u4.list.file, 'utf8')));
  // Step 1: PreToolUse for Read(rules.md) fires BEFORE the tool_use row is written to the .jsonl!
  const rulesCall = readCall('r-rules', m.u4.rules[0].file);
  const rulesHook = request(rulesCall);
  assert.equal(rulesHook.status, 0, rulesHook.stderr);
  append(rulesCall, structuredRead('r-rules', m.u4.rules[0].file, fs.readFileSync(m.u4.rules[0].file, 'utf8')));
  // Step 2: PreToolUse for Read(role) also fires BEFORE the tool_use row is written to the .jsonl!
  const roleCall = readCall('r-role', m.u4.role.file);
  const roleHook = request(roleCall);
  assert.equal(roleHook.status, 0, roleHook.stderr);
  append(roleCall, structuredRead('r-role', m.u4.role.file, fs.readFileSync(m.u4.role.file, 'utf8')));
  await waitUntil(() => !!state().adopted);
  assert.equal(state().adopted.reads.length, 3);
  // Complete steps 4-6 and end turn with real Claude Code quiet-only reply (thinking + trailing newline quiet marker + metadata + stop_hook_summary).
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', toolRef));
  const mainRead = assigned('main-read');
  guard(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  launch.input.run_in_background = false;
  guard(launch);
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject();
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  helper.readProject();
  helper.done();
  stage.append(answer('nested', 'ok'));
  f.clock.setTicks(signalTicks + 30n * FREQ);
  stage.done();
  append(answer('launch', 'ok'));
  await waitUntil(() => !!state().pairReturned);
  await waitUntil(() => state().repeat);
  assert.equal(wake().status, 0);
  guard(cmd('hold', m.command + ' hold'));
  const holding = spawn(process.execPath, [script, 'hold'], { env: f.registered, cwd: f.cwd });
  let held = '';
  holding.stdout.on('data', bytes => { held += bytes; });
  const exit = once(holding, 'exit');
  await waitUntil(() => state().busySignal);
  assert.equal(wake().status, 0);
  assert.equal((await exit)[0], 0);
  append(answer('hold', held));
  const denied = guard(cmd('check', m.command + ' check'), 2);
  append({ ...answer('check', denied.stderr), is_error: true });
  shell('seen', 'seen', denied.stderr.trim().split(' ').at(-1));
  const stopRow = { type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false };
  append(
    { type: 'last-prompt' },
    { type: 'assistant', message: { id: 'm1', model: 'parent', content: [{ type: 'thinking', thinking: '' }], stop_reason: 'end_turn' } },
    { type: 'assistant', message: { id: 'm1', model: 'parent', content: [{ type: 'text', text: '<!-- linear:status:quiet -->\n' }], stop_reason: 'end_turn' } },
    stopRow,
  );
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const final = await send('finish ' + JSON.stringify(ids));
  assert.deepEqual(final.steps, Array(7).fill(true), JSON.stringify(final));
  assert.equal(final.verdict, 'pass');
  assert.equal(final.outcome, 'успех');
  assert.equal(final.turn.complete, true);
  assert.ok(final.turn.endedAt);
  assert.deepEqual(final.visibleReplies, []);
  await restored(f);
});
