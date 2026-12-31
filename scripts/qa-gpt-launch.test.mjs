import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { writeQaFixtureInputs, writeVideoTools } from './fixtures/qa-publication.mjs';
import { qaDeliveryState } from './qa-gate.mjs';
import { confirmQaPublication, publicationDigest, readQaPublicationBlocks } from './qa-publication.mjs';
import { reportCertificate } from './qa-certificate.mjs';
import { withTerminalRecipeMutex } from './qa-mutex.mjs';
import { groupHasLiveMembers, signalProcessGroup } from './qa-gpt-launch.mjs';

const qa = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const login = path.join(import.meta.dirname, 'test-fixtures/fake-login-probe.mjs');
const catalogFixture = path.join(import.meta.dirname, 'test-fixtures/codex-model-catalog.cjs');
const { model, effort } = packDefaults().models.roles.qa.gpt;
const issueBody = '# Что сделать\n\nТочный текст задачи.\n\n# Исключение\n\nПоследняя оговорка меняет вердикт.\n';

function fixture(t, { mode = 'terminal', drift = false, choices = false, tester = 'passed', kind, qaMode = 'ship',
  kinded, recipeStart, publisher = 'ready', qaModel = 'gpt-latest', catalogSpec } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-gpt-qa-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), bin = path.join(root, 'bin');
  fs.mkdirSync(repo); fs.mkdirSync(bin);
  const write = (name, data) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  const executable = (name, body) => fs.chmodSync(write(`bin/${name}`, `#!${process.execPath}\n${body}`), 0o700);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const recipe = { mode, install: ["printf '%s\\n' 'install exact ; $literal'"],
    ready: { command: "printf 'ready: '; git rev-parse HEAD", identity: 'copy SHA' },
    start: recipeStart?.(root) ?? (['terminal', 'macos'].includes(mode) ? "printf '%s\\n' \"start exact with a ' and a \\\$literal\"" : 'fixture $QA_PORT'),
    data: { source: 'synthetic', description: 'local fixture' }, forbiddenActions: ['external writes'],
    skills: { indexFile: 'evals/index.json', hosts: ['claude', 'codex'], perChange: false } };
  const config = { projectName: 'QA Fixture', qa: { ...recipe, beforeMerge: true },
    models: { roles: { qa: { engine: 'codex', model: qaModel } } } };
  git('init', '-b', 'main');
  const cfg = write(`repo/${CONFIG_FILE}`, choices ? { ...config, qa: { beforeMerge: true } } : config);
  if (choices) write(`repo/${CHOICES_FILE}`, { qa: recipe });
  git('add', '.'); git('commit', '-m', 'trusted recipe');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  write('repo/product.txt', 'exact checked head');
  if (drift) {
    const start = 'echo wrong recipe from copy';
    if (choices) write(`repo/${CHOICES_FILE}`, { qa: { ...recipe, start } });
    else write(`repo/${CONFIG_FILE}`, { ...config, qa: { ...config.qa, start } });
  }
  git('add', '.'); git('commit', '-m', 'checked head');
  const head = git('rev-parse', 'HEAD');
  const f = writeQaFixtureInputs({ root, issue: 'TEST-585', base, head, mode: qaMode, kind, kinded });
  const expectedFile = write('expected.json', f.expected), issueFile = write('issue.md', issueBody);
  const modelCalls = path.join(root, 'codex-call.json');
  const publisherMode = write('publisher-mode', publisher);
  const catalogSpecFile = path.join(root, 'catalog-spec.json');
  if (catalogSpec) write('catalog-spec.json', catalogSpec);
  const publisherCalls = path.join(root, 'publisher-call.json');
  const publisherProbes = path.join(root, 'publisher-probes.jsonl');
  const linearFile = path.join(root, 'linear.json');
  executable('asciinema', `
    const fs = require('node:fs'), { spawn } = require('node:child_process');
    const args = process.argv.slice(2);
    if (args[0] === 'convert') { fs.copyFileSync(args[1], args[2]); process.exit(0); }
    if (args[0] !== 'rec' || !args.includes('--headless') || !args.includes('--return')) process.exit(9);
    // Match the separate group that asciinema creates for its pseudo-terminal.
    const checks = spawn('bash', ['-c', args[args.indexOf('-c') + 1]], { detached: true });
    const recorded = fs.createWriteStream(args.at(-1));
    checks.stdout.pipe(recorded, { end: false });
    checks.stderr.pipe(recorded, { end: false });
    checks.on('close', code => { recorded.end(); process.exitCode = code ?? 1; });
  `);
  executable('script', `
    const fs = require('node:fs'), args = process.argv.slice(2);
    const video = process.platform === 'darwin' ? args.at(-1) : args.at(-2).match(/'([^']+)'$/)[1];
    fs.copyFileSync(video, process.platform === 'darwin' ? args[1] : args.at(-1));
  `);
  writeVideoTools(bin);
  // The recipe holds each step on screen for 3 seconds; tests do not wait.
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\n[ "$1" = 3 ] || exec /bin/sleep "$@"\n', { mode: 0o700 });
  executable('codex-native', `
    const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
    const args = process.argv.slice(2);
    if (args[0] === 'debug') {
      if (fs.existsSync(${JSON.stringify(catalogSpecFile)})) {
        require(${JSON.stringify(catalogFixture)})(args, JSON.parse(fs.readFileSync(${JSON.stringify(catalogSpecFile)}, 'utf8')));
        process.exit(0);
      }
      console.log(JSON.stringify({ models: [{ slug: ${JSON.stringify(model)}, supported_reasoning_levels: [{ effort: ${JSON.stringify(effort)} }] }] }));
      process.exit(0);
    }
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    const publisher = fs.readFileSync(${JSON.stringify(publisherMode)}, 'utf8');
    const publication = path.basename(process.cwd()).startsWith('publish-');
    const invocation = { args, cwd: process.cwd(), temp: process.env.TMPDIR, home: process.env.CODEX_HOME };
    const linear = { name: 'linear', enabled: true, transport: { type: 'streamable_http' }, auth_status: 'o_auth' };
    if (args.includes('mcp')) {
      if (publication) fs.appendFileSync(${JSON.stringify(publisherProbes)}, JSON.stringify(invocation) + '\\n');
      const other = { name: 'other-server', enabled: publisher === 'other survives' ||
        !args.some(arg => arg.startsWith('mcp_servers.other-server=') && arg.includes('enabled=false')), transport: { type: 'stdio' } };
      if (publication && publisher === 'auth lost') linear.auth_status = 'not_logged_in';
      console.log(JSON.stringify([
        ...(['missing', 'app only'].includes(publisher) || (publication && publisher === 'linear vanished') ? [] : [linear]), other,
      ]));
      process.exit(0);
    }
    if (args.includes('features')) {
      if (publication) fs.appendFileSync(${JSON.stringify(publisherProbes)}, JSON.stringify(invocation) + '\\n');
      console.log('apps stable ' + (!publication || publisher === 'apps survive'));
      process.exit(0);
    }
    const state = ${JSON.stringify(f.dir)}, tester = ${JSON.stringify(tester)};
    const launch = read(path.join(state, 'task-launch.json'));
    const short = launch.kind === 'no-behavior';
    if (publication) {
      const body = fs.readFileSync('body.md', 'utf8');
      invocation.prompt = fs.readFileSync(0, 'utf8');
      const callFile = ${JSON.stringify(publisherCalls)};
      fs.writeFileSync(callFile + '.new', JSON.stringify({ ...invocation, body }));
      fs.renameSync(callFile + '.new', callFile);
      assert.match(invocation.prompt, /До записи прочитай все страницы комментариев и вложения задачи через RetrieveEntities/);
      assert.match(invocation.prompt, /После записи прочитай комментарии и вложения задачи через RetrieveEntities заново/);
      if (publisher === 'refusal' || publisher === 'refusal nonzero') {
        assert.match(invocation.prompt, /comment-body-mismatch/);
        fs.writeFileSync('publication.json', JSON.stringify({ launchId: launch.id, reason: 'comment-body-mismatch' }));
        process.exit(publisher === 'refusal' ? 0 : 9);
      }
      const startupError = {
        'startup auth': 'Error: Not logged in',
        'startup config': 'Error loading config.toml',
      }[publisher];
      if (startupError) {
        fs.writeSync(2, startupError + ' https://linear.invalid/upload?secret=do-not-expose\\n');
        process.exit(7);
      }
      if (publisher === 'startup service') {
        fs.writeSync(1, JSON.stringify({ type: 'turn.failed', error: {
          message: 'unexpected status 529 Overloaded https://linear.invalid/upload?secret=do-not-expose',
        } }) + '\\n');
        process.exit(7);
      }
      if (publisher === 'hold') {
        const end = Date.now() + 120_000;
        while (!fs.existsSync(${JSON.stringify(path.join(root, 'release-publisher'))}) && Date.now() < end)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      const file = ${JSON.stringify(linearFile)};
      const records = fs.existsSync(file) ? read(file) : { comments: [], attachments: [] };
      let comment = records.comments.find(row => row.launchId === launch.id);
      if (!comment) {
        comment = { launchId: launch.id, id: 'comment-from-publisher', body };
        records.comments.push(comment);
        fs.writeFileSync(file, JSON.stringify(records));
        if (publisher === 'lost comment response') process.exit(8);
        if (publisher === 'crash host') {
          const owner = Number(fs.readFileSync(${JSON.stringify(path.join(root, 'publication-host.pid'))}, 'utf8'));
          assert.ok(Number.isInteger(owner) && owner > 1);
          process.kill(owner, 'SIGKILL');
          const end = Date.now() + 120_000;
          while (!fs.existsSync(${JSON.stringify(path.join(root, 'release-publisher'))}) && Date.now() < end)
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          process.exit(10);
        }
      }
      assert.equal(comment.body, body);
      const title = short ? null : path.basename(launch.mainVideo);
      let attachment = records.attachments.find(row => row.title === title);
      if (!short && !attachment) {
        assert.ok(invocation.prompt.includes(title));
        attachment = { title, id: 'attachment-from-publisher', bytes: fs.readFileSync(launch.mainVideo, 'base64') };
        records.attachments.push(attachment);
        fs.writeFileSync(file, JSON.stringify(records));
      }
      if (publisher === 'lost final response') process.exit(9);
      fs.writeFileSync('publication.json', JSON.stringify({ launchId: launch.id, commentId: comment.id,
        ...(attachment ? { attachmentId: attachment.id } : {}) }));
      process.exit(0);
    }
    const progress = short ? null : read(path.join(state, 'task-progress.json'));
    assert.ok(short || progress.closedAt === null);
    const expected = read(path.join(state, 'task-expected.json'));
    const host = path.join(state, 'host-' + launch.id);
    const inputs = read(path.join(host, 'inputs.json'));
    const prompt = fs.readFileSync(0, 'utf8');
    const git = (...args) => require('node:child_process').execFileSync('git', ['-C', inputs.copy, ...args], { encoding: 'utf8' }).trim();
    assert.equal(git('rev-parse', 'HEAD'), inputs.checkedHead);
    assert.equal(git('remote', '-v'), '');
    assert.equal(fs.readFileSync(path.join(inputs.copy, 'product.txt'), 'utf8'), 'exact checked head');
    fs.writeFileSync(${JSON.stringify(modelCalls)}, JSON.stringify({ args, cwd: process.cwd(), temp: process.env.TMPDIR,
      launch, inputs, prompt, home: process.env.CODEX_HOME, keyReceived: Boolean(process.env.OPENAI_API_KEY) }));
    if (process.env.MONO_TEST_CODEX_HOLD && fs.existsSync(process.env.MONO_TEST_CODEX_HOLD)) {
      const readyFile = process.env.MONO_TEST_CODEX_HOLD + '.ready';
      fs.writeFileSync(readyFile + '.new', JSON.stringify({ pid: process.pid, workspace: path.dirname(inputs.copy), launchId: launch.id }));
      fs.renameSync(readyFile + '.new', readyFile);
      setInterval(() => {}, 1000);
      return;
    }
    if (tester === 'cut') {
      fs.writeFileSync(path.join(path.join(state, 'gpt-' + launch.id), 'items.jsonl'),
        JSON.stringify({ id: 'C1', outcome: 'passed', evidence: [launch.mainVideo] }) + '\\n{"id":"C');
      process.exit(7);
    }
    const thread = '12345678-9012-3456-7890-123456789012', turn = 'fixture-turn';
    const rollout = [
      { type: 'session_meta', payload: { id: thread } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
      { type: 'turn_context', payload: { turn_id: turn, model: launch.model === 'gpt-latest' ? 'gpt-fixture-latest' : launch.model, effort: tester === 'wrong effort' ? 'low' : launch.effort } },
      ...(tester === 'helper' ? [{ type: 'response_item', payload: { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent' } }] : []),
      ...(tester === 'mcp' ? [{ type: 'response_item', payload: { type: 'function_call', namespace: 'mcp__linear', name: 'RetrieveEntities' } }] : []),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } },
    ];
    const sessions = path.join(process.env.CODEX_HOME, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'rollout-' + thread + '.jsonl'), rollout.map(row => JSON.stringify(row)).join('\\n'));
    const verdict = tester === 'unverified' ? 'unverified' : 'passed';
    const { issue, head, base, scope, kind, mode, recipeSource } = expected;
    const cert = { issue, head, base, scope, kind, mode, recipeSource, verdict, gateEligible: mode === 'ship',
      ...(short ? { reason: launch.videoOmissionReason } : { pass: progress.pass, items: expected.expectedItems.map(item => ({
        ...item, outcome: verdict, evidence: verdict === 'passed' ? [launch.mainVideo] : [],
        ...(verdict === 'unverified' ? { reason: 'Рецепт не наблюдал этот сценарий' } : {}),
      })) }) };
    if (tester === 'legacy visual') cert.bugs = [{ id: 'V1', class: 'successor', why: 'visual', summary: 'Terminal output layout' }];
    if (tester === 'bad expectation') cert.items[0].expectation = 'подменённое ожидание';
    const report = { launchId: launch.id, family: 'gpt', mainVideo: launch.mainVideo, report: 'Видимый отчёт',
      certificate: 'mono-qa certificate\\n' + JSON.stringify(cert) };
    fs.writeFileSync('report.json', JSON.stringify(report));
    console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
  `);
  // Model the npm launcher and preserve only stdio across the native entry.
  if (typeof process.execve === 'function') {
    executable('codex', `
      process.execve(process.execPath, [process.execPath, ${JSON.stringify(path.join(bin, 'codex-native'))},
        ...process.argv.slice(2)], process.env);
    `);
  } else {
    fs.chmodSync(write('bin/codex', '#!/bin/sh\nexec 3<&-\nexec "${0%/*}/codex-native" "$@"\n'), 0o700);
  }
  const auth = write('auth/auth.json', {});
  if (catalogSpec?.offline) write('auth/models_cache.json', { models: catalogSpec.cached.models });
  if (publisher === 'app only') write('auth/cache/codex_apps_tools/linear.json', {
    tools: ['linear.PostComment', 'linear.EditComment', 'linear.UpdateIssue'].map(name => ({ connector_name: 'Linear', connector_id: 'test', tool: { name } })),
  });
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CODEX_HOME: path.dirname(auth),
    MONO_LOGIN_PROBE_BIN: login, OPENAI_API_KEY: 'fixture-key' };
  const common = ['--root', root, '--issue', f.issue, '--head', head];
  const launchArgs = [qa, 'launch-gpt', ...common,
    '--repo', repo, '--config', cfg, '--expected', expectedFile, '--issue-file', issueFile,
    ...(qaMode === 'ship' ? ['--ship-report', f.shipReport] : [])];
  const launch = (overrides = {}, extra = [], nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, ...launchArgs, ...extra],
    { encoding: 'utf8', env: { ...env, MONO_FAKE_LOGIN: JSON.stringify(overrides) } });
  const read = name => JSON.parse(fs.readFileSync(name, 'utf8'));
  const gate = () => qaDeliveryState({ ...f, config });
  const confirm = ({ launch }) => {
    const linear = read(linearFile);
    const comment = linear.comments.find(row => row.launchId === launch.id);
    const bodyFile = write('body.md', comment.body);
    const downloadedFile = path.join(root, 'download.mp4');
    const attachment = linear.attachments.find(row => row.title === path.basename(launch.mainVideo ?? ''));
    if (attachment) fs.writeFileSync(downloadedFile, Buffer.from(attachment.bytes, 'base64'));
    return confirmQaPublication({ ...f, launchId: launch.id, commentId: comment.id, bodyFile,
      ...(attachment ? { attachmentId: attachment.id, downloadedFile } : {}) });
  };
  const retryArgs = id => [qa, 'publish-gpt', ...common, '--launch-id', id];
  const retry = id => spawnSync(process.execPath, retryArgs(id), { encoding: 'utf8', env });
  return { ...f, launch, launchArgs, common, retry, retryArgs, read, gate, confirm, modelCalls, base, repo, cfg, env, write,
    publisherMode, publisherCalls, publisherProbes, linearFile };
}

test('MONO-666: EPERM means a recorded group with no live members has exited', () => {
  const group = 123;
  const kill = (pid, signal) => {
    assert.equal(pid, -group);
    assert.equal(signal, 'SIGTERM');
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  const readProcessTable = () => [
    { pid: 123, group, state: 'Z+' },
    { pid: 456, group: 456, state: 'S' },
  ];
  assert.equal(signalProcessGroup(group, 'SIGTERM', { kill, readProcessTable }), false);
});

test('MONO-666: EPERM reports the recorded group when a live member cannot be signalled', () => {
  const group = 123;
  const kill = (pid, signal) => {
    assert.equal(pid, -group);
    assert.equal(signal, 0);
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  const readProcessTable = () => [{ pid: 124, group, state: 'S' }];
  assert.throws(() => signalProcessGroup(group, 0, { kill, readProcessTable }),
    { code: 'EPERM', message: /\b123\b.*EPERM/ });
});

test('MONO-585: recipe leaves no live group members after success, failure or timeout', async t => {
  const module = new URL('./qa-gpt-launch.mjs', import.meta.url).href;
  for (const [name, end, expected] of [['success', 'exit 0', 0], ['failure', 'exit 7', 7], ['timeout', 'wait', 'timeout']]) {
    await t.test(name, t => {
      const f = fixture(t);
      const sleeperPid = path.join(f.dir, 'sleeper.pid');
      // Print through the recorder's pipe and keep it open after the recipe shell exits.
      const bg = `bash -c 'trap "" TERM HUP; echo started; printf "%s\\n" "$$" > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60' sleeper "${sleeperPid}" & ` +
        `while [ ! -s "${sleeperPid}" ]; do sleep 0.025; done; ${end}`;
      const runner = f.write('collect.mjs', `
        import fs from 'node:fs';
        import { collectRecipe } from ${JSON.stringify(module)};
        const sleeperPid = ${JSON.stringify(sleeperPid)};
        const expireOnStart = ${JSON.stringify(expected === 'timeout')};
        function timeLeft() {
          if (expireOnStart && fs.existsSync(sleeperPid)) throw new Error('recipe timeout');
          return 120_000;
        }
        try {
          const result = await collectRecipe({ recipe: { install: [], ready: { command: 'true' }, start: ${JSON.stringify(bg)} },
            copy: ${JSON.stringify(f.repo)}, temp: ${JSON.stringify(f.dir)}, host: ${JSON.stringify(f.dir)},
            video: ${JSON.stringify(path.join(f.dir, 'recipe.cast'))}, timeLeft });
          console.log(result.record);
        } catch (error) { console.error(error.message); process.exitCode = 1; }
      `);
      const bystander = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
      let pid;
      try {
        const result = spawnSync(process.execPath, [runner], { env: f.env, encoding: 'utf8', timeout: 120_000 });
        pid = Number(fs.readFileSync(sleeperPid, 'utf8'));
        if (expected === 'timeout') {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /recipe timeout/);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.equal(Number(result.stdout), expected);
        }
        const group = Number(fs.readFileSync(path.join(f.dir, 'recipe-group'), 'utf8'));
        if (signalProcessGroup(group, 0)) assert.ok(!groupHasLiveMembers(group));
        assert.ok(process.kill(-bystander.pid, 0));
      } finally {
        bystander.kill();
        if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    });
  }
});

test('MONO-585: interrupting launch-gpt stops the recipe before releasing its lock', async t => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    await t.test(signal, async t => {
      const f = fixture(t, { recipeStart(root) {
        const worker = path.join(root, 'worker.mjs');
        fs.writeFileSync(worker, `
          import fs from 'node:fs';
          import { withTerminalRecipeMutex } from ${JSON.stringify(new URL('./qa-mutex.mjs', import.meta.url).href)};
          process.on('SIGTERM', async () => {
            let lock;
            try { await withTerminalRecipeMutex(${JSON.stringify(root)}, () => {}); } catch (error) { lock = error.code; }
            fs.writeFileSync(${JSON.stringify(path.join(root, 'stopping.json'))}, JSON.stringify({ lock, copy: fs.existsSync(process.cwd()) }));
          });
          process.on('SIGHUP', () => {});
          fs.writeFileSync(${JSON.stringify(path.join(root, 'worker.json'))}, JSON.stringify({ copy: process.cwd() }));
          setInterval(() => {}, 1000);
        `);
        return `node '${worker}'`;
      } });
      const child = spawn(process.execPath, f.launchArgs, { env: f.env, stdio: ['ignore', 'ignore', 'pipe'] });
      const exit = once(child, 'close');
      let stderr = '', group;
      child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
      const waitFor = async file => {
        const deadline = Date.now() + 120_000;
        const written = () => fs.statSync(file, { throwIfNoEntry: false })?.size > 0;
        while (!written() && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(10);
        assert.ok(written(), stderr || `missing ${path.basename(file)}`);
      };
      try {
        const worker = path.join(f.root, 'worker.json');
        await waitFor(worker);
        const { copy } = f.read(worker);
        group = Number(fs.readFileSync(path.resolve(copy, '../host-tmp/recipe-group'), 'utf8'));
        assert.ok(group > 1);
        child.kill(signal);
        const outcome = await Promise.race([exit, delay(120_000, null, { ref: false })]);
        if (signalProcessGroup(group, 0)) assert.ok(!groupHasLiveMembers(group));
        assert.deepEqual(outcome, [code, null], stderr);
        assert.match(stderr, new RegExp(signal));
        assert.deepEqual(f.read(path.join(f.root, 'stopping.json')), { lock: 'QA_MUTEX_BUSY', copy: true });
        assert.equal(fs.existsSync(copy), false);
        assert.equal(fs.existsSync(f.modelCalls), false);
        await withTerminalRecipeMutex(f.root, () => {});
      } finally {
        try {
          if (group > 1) signalProcessGroup(group, 'SIGKILL');
        } finally {
          child.kill('SIGKILL');
          await exit;
        }
      }
    });
  }
});

const success = run => {
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};

test('MONO-1135: a long recipe takes no time from the GPT tester; only a hung recipe is stopped', async t => {
  for (const { recipeMinutes, remaining } of [
    { recipeMinutes: 90, remaining: 120 },
    { recipeMinutes: 120, remaining: 0 },
  ]) {
    await t.test(`full pass after a ${recipeMinutes}-minute recipe`, t => {
      const f = fixture(t, { recipeStart: root => `touch '${path.join(root, 'recipe-complete')}'` });
      const observed = path.join(f.root, 'observed-launch.json');
      const clockStart = Date.UTC(2026, 0, 1);
      const clock = f.write('observe-launch.mjs', `
        import fs from 'node:fs';
        import childProcess from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        const recipeComplete = ${JSON.stringify(path.join(f.root, 'recipe-complete'))};
        Date.now = () => ${clockStart} + (fs.existsSync(recipeComplete) ? ${recipeMinutes} * 60_000 : 0);
        const spawn = childProcess.spawnSync;
        childProcess.spawnSync = (command, args, options) => {
          if (command !== 'codex') return spawn(command, args, options);
          if (args[0] === 'exec') fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
            timeout: options.timeout,
          }));
          return spawn(command, args, options);
        };
        syncBuiltinESMExports();
      `);
      const run = f.launch({}, [], ['--import', clock]);
      if (remaining === 0) {
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /рецепт не завершился за 120 минут/u);
        assert.equal(fs.existsSync(observed), false);
        return;
      }
      success(run);
      const { prompt } = f.read(f.modelCalls);
      const { timeout } = f.read(observed);
      const [, seconds] = prompt.match(/Сроки помощника · .*?, срок ([\d.]+) с\./u);
      assert.equal(Number(seconds), remaining * 60);
      assert.equal(timeout, Number(seconds) * 1000);
    });
  }
});

test('MONO-1135: a GPT tester cut before its report keeps the items it decided', t => {
  const f = fixture(t, { tester: 'cut' });
  const file = () => f.read(path.join(f.dir, 'task-progress.json'));
  assert.notEqual(f.launch().status, 0);
  assert.equal(file().closedAt, null);
  assert.notEqual(f.launch().status, 0);
  assert.deepEqual([file().pass, file().results.C1.result, file().results.C1.inherited], [2, 'passed', true]);
  assert.match(f.read(f.modelCalls).prompt, /Уже проверены, не повторяй: C1/u);
});

test('MONO-585: terminal QA executes main recipe, opens a host-baseline Codex session and publishes through existing gate', t => {
  const f = fixture(t);
  f.write('attempts.json', { [f.issue]: 1 });
  f.write('workers.json', { [f.issue]: { stage: 'mono-deliver', spawned_at: '2026-01-01T00:00:00Z', risk: 'risky' } });
  const outcome = success(f.launch());
  const call = f.read(f.modelCalls);
  assert.match(call.prompt, /Никаких тестовых записей на боевом/u);
  assert.equal(call.launch.model, model);
  assert.equal(call.launch.effort, effort);
  assert.equal(outcome.session.model, model === 'gpt-latest' ? 'gpt-fixture-latest' : model);
  assert.equal(outcome.session.effort, effort);
  assert.equal(f.read(path.join(f.dir, 'task-progress.json')).closedBy, 'certificate');
  assert.ok(call.prompt.endsWith(issueBody));
  assert.match(call.prompt, /С начала попытки · начало 2026-01-01T00:00:00.000Z.*попытка 1 из 3, круг 1 из 2/u);
  assert.ok(call.prompt.includes('skills/qa/SKILL.md'));
  assert.ok(call.prompt.includes('проход 1'));
  assert.equal(outcome.launch.id, call.launch.id);
  assert.ok(!call.args.includes('--ephemeral'));
  for (const forbidden of ['--sandbox', 'workspace-write', 'approval_policy="never"', 'mcp_servers={}', 'web_search="disabled"',
    'features.apps=false', 'agents.enabled=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
    '--ignore-user-config', '--ignore-rules'])
    assert.ok(!call.args.includes(forbidden), `MONO-1081: QA launch must not inject ${forbidden}`);
  assert.equal(call.args.some(arg => arg.startsWith('model_catalog_json=')), false);
  assert.equal(call.home, f.env.CODEX_HOME);
  assert.equal(call.cwd, path.join(f.dir, 'gpt-' + outcome.launch.id));
  assert.equal(fs.readFileSync(call.inputs.recipe.resultsFile, 'utf8'), 'install[0]\t0\nready.command\t0\nstart\t0\n');
  assert.match(fs.readFileSync(call.inputs.recipe.transcript, 'utf8'), /install exact ; \$literal[\s\S]*start exact with a ' and a \$literal/);
  assert.equal(path.extname(outcome.launch.mainVideo), '.mp4');
  assert.equal(call.inputs.recording, outcome.launch.mainVideo.replace(/mp4$/, 'cast'));
  assert.ok(fs.statSync(call.inputs.recording).size > 0);
  const publishing = f.read(f.publisherCalls);
  assert.equal(publishing.home, f.env.CODEX_HOME);
  assert.equal(path.dirname(publishing.cwd), f.dir);
  assert.equal(path.basename(publishing.cwd), 'publish-' + outcome.launch.id + '-1');
  if (model === 'gpt-latest') assert.equal(publishing.args.includes('--model'), false);
  else assert.equal(publishing.args[publishing.args.indexOf('--model') + 1], model);
  assert.ok(publishing.args.includes('model_reasoning_effort="' + effort + '"'));
  for (const forbidden of ['--sandbox', 'features.apps=false', 'agents.enabled=false', 'web_search="disabled"',
    '--ignore-user-config', 'mcp_servers={}', 'resume'])
    assert.ok(!publishing.args.includes(forbidden), `MONO-1081: QA publisher must not inject ${forbidden}`);
  assert.deepEqual(outcome.publication, { launchId: outcome.launch.id, commentId: 'comment-from-publisher', attachmentId: 'attachment-from-publisher' });
  const actual = f.read(f.linearFile);
  assert.deepEqual(Buffer.from(actual.attachments[0].bytes, 'base64'), fs.readFileSync(outcome.launch.mainVideo));
  assert.equal(actual.comments[0].body, publishing.body);
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  assert.equal(f.confirm(outcome).launchId, outcome.launch.id);
  assert.equal(f.gate().state, 'passed');
  assert.equal(f.gate().publicationPending, undefined);
});

test('MONO-1204: a missing video tool stops launch-gpt before the pass, a failed conversion before the tester', t => {
  const f = fixture(t), ffmpeg = path.join(f.root, 'bin/ffmpeg');
  const launchFile = path.join(f.dir, 'task-launch.json');
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nexit 127\n');
  const missing = f.launch();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /QA не начата.*brew install ffmpeg/);
  assert.equal(fs.existsSync(launchFile), false);
  fs.writeFileSync(ffmpeg, '#!/bin/sh\n[ "$1" = -version ] && exit 0\necho "bad stream" >&2\nexit 1\n');
  const failed = f.launch();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /не переведено в MP4, ffmpeg: bad stream/);
  assert.equal(fs.existsSync(f.read(launchFile).mainVideo), false);
  assert.equal(fs.existsSync(f.modelCalls), false);
  assert.notEqual(f.gate().state, 'passed');
});

test('MONO-585: a changed QA block cannot replace host steps or produce passed', t => {
  const f = fixture(t, { drift: true });
  const outcome = success(f.launch());
  const inputs = f.read(outcome.inputsFile);
  assert.equal(inputs.recipeChanged, true);
  assert.doesNotMatch(fs.readFileSync(inputs.recipe.transcript, 'utf8'), /wrong recipe from copy/);
  assert.match(fs.readFileSync(inputs.recipe.transcript, 'utf8'), /start exact/);
  const cert = reportCertificate(f.read(outcome.reportFile));
  assert.equal(cert.verdict, 'unverified');
  assert.equal(cert.items[0].outcome, 'unverified');
  assert.match(cert.items[0].reason, /отличается от origin\/main/);
  const body = f.read(f.publisherCalls).body;
  const [pub] = readQaPublicationBlocks(body);
  assert.ok(pub);
  assert.equal(pub.verdict, 'unverified');
  assert.equal(pub.report, publicationDigest(fs.readFileSync(outcome.reportFile)));
  assert.equal(pub.certificate, publicationDigest(f.read(outcome.reportFile).certificate));
  assert.match(body, /отличается от origin\/main/);
  f.confirm(outcome);
  assert.match(f.gate().reason, /QA unverified/);
});

test('MONO-585: committed choices supply the host recipe and changes there downgrade the verdict', t => {
  for (const drift of [false, true]) {
    const f = fixture(t, { choices: true, drift });
    const result = success(f.launch());
    const inputs = f.read(result.inputsFile);
    assert.equal(inputs.recipeChanged, drift);
    assert.match(fs.readFileSync(inputs.recipe.transcript, 'utf8'), /start exact/);
    assert.equal(result.verdict, drift ? 'unverified' : 'passed');
    if (!drift) {
      f.confirm(result);
      assert.equal(f.gate().state, 'passed');
    }
  }
});

test('MONO-585: GPT settles legacy expectations and retains visual successors as separate issues', t => {
  const f = fixture(t, { kinded: false, tester: 'legacy visual' });
  const result = success(f.launch());
  f.confirm(result);
  const gate = f.gate();
  assert.equal(gate.state, 'passed');
  assert.equal(gate.lists.separate[0].bug, 'V1');
  assert.deepEqual(gate.lists.polish, []);
  assert.equal(fs.existsSync(path.join(path.dirname(f.dir), 'remarks.json')), false);
});

test('MONO-585: unsupported expectations remain unverified and stop the gate after publication', t => {
  const f = fixture(t, { tester: 'unverified' });
  const outcome = success(f.launch());
  assert.equal(outcome.verdict, 'unverified');
  f.confirm(outcome);
  assert.match(f.gate().reason, /QA unverified/);
});

test('MONO-585: mismatched effort and invalid certificates leave no accepted report', t => {
  for (const [tester, reason] of [
    ['wrong effort', /не подтвердил модель и усилие/],
    ['bad expectation', /expectation text or source changed/],
  ]) {
    const f = fixture(t, { tester });
    const result = f.launch();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(fs.existsSync(path.join(f.dir, 'task-report.json')), false);
    assert.equal(f.read(path.join(f.dir, 'task-progress.json')).closedAt, null);
  }
});

test('MONO-1081: web, mobile and macos QA configs in origin/main are accepted by launch-gpt without a terminal-only gate', t => {
  for (const mode of ['web', 'mobile', 'macos']) {
    const f = fixture(t, { mode, kind: 'no-behavior' });
    const result = success(f.launch({}, ['--video-omission-reason', 'No visual change']));
    assert.equal(result.verdict, 'passed');
    assert.equal(result.publication.commentId, 'comment-from-publisher');
  }
});

test('MONO-1291: full macos QA runs without assigning QA_PORT and finishes passed', t => {
  const f = fixture(t, {
    mode: 'macos',
    kind: 'behavior',
    recipeStart: () => 'node -e \'if (process.env.QA_PORT !== undefined) process.exit(2); console.log("macos-no-port=ok");\'',
  });
  const outcome = success(f.launch());
  assert.equal(outcome.verdict, 'passed');
  const call = f.read(f.modelCalls);
  assert.equal(call.inputs.recipe.qaPort, undefined);
  assert.equal(call.inputs.recipe.record, 0);
  assert.match(fs.readFileSync(call.inputs.recipe.transcript, 'utf8'), /macos-no-port=ok/);
  assert.equal(f.confirm(outcome).launchId, outcome.launch.id);
  assert.equal(f.gate().state, 'passed');
});

test('MONO-1081 regression (Astra #758 round 2 item 3): full web and mobile QA assign a loopback QA_PORT and finish passed', t => {
  for (const mode of ['web', 'mobile']) {
    const f = fixture(t, {
      mode,
      kind: 'behavior',
      recipeStart: () => 'node -e \'const p = Number(process.env.QA_PORT); if (!Number.isInteger(p) || p < 1 || p > 65535) process.exit(2); console.log("assigned-qa-port=" + p);\' # $QA_PORT',
    });
    const outcome = success(f.launch());
    assert.equal(outcome.verdict, 'passed', `${mode} full QA pass must finish passed, not unverified`);
    const call = f.read(f.modelCalls);
    const assignedPort = call.inputs.recipe.qaPort;
    assert.ok(Number.isInteger(assignedPort) && assignedPort >= 1 && assignedPort <= 65535, `${mode}: expected valid qaPort in inputs.json`);
    assert.equal(call.inputs.recipe.record, 0);
    assert.equal(fs.readFileSync(call.inputs.recipe.resultsFile, 'utf8'), 'install[0]\t0\nready.command\t0\nstart\t0\n');
    assert.match(fs.readFileSync(call.inputs.recipe.transcript, 'utf8'), new RegExp(`assigned-qa-port=${assignedPort}`));
    assert.equal(f.confirm(outcome).launchId, outcome.launch.id);
    assert.equal(f.gate().state, 'passed');
  }
});

test('MONO-585: a short no-behavior run closes with the agreed reason and no attachment', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  const result = success(f.launch({}, ['--video-omission-reason', 'Comments only']));
  assert.equal(result.progress, null);
  assert.equal(result.launch.mainVideo, null);
  assert.deepEqual(result.publication, { launchId: result.launch.id, commentId: 'comment-from-publisher' });
  assert.deepEqual(f.read(f.linearFile).attachments, []);
  assert.equal(f.confirm(result).attachment, null);
  assert.equal(f.gate().state, 'passed');
});

test('MONO-822: QA of a started attempt launches on its recorded model while the live profile names another family', t => {
  const f = fixture(t, { kind: 'no-behavior', qaModel: 'gpt-fixture-product' });
  const live = f.write('model-profiles.json', { active: 'b', previous: null, profiles: { b: { roles: { qa: { model: 'claude-latest' } } } } });
  f.env.MONO_MODEL_PROFILES_FILE = live;
  const launch = () => f.launch({}, ['--video-omission-reason', 'Comments only']);
  const refused = launch();
  assert.equal(refused.status, 1, 'without an attempt the live profile decides');
  assert.match(refused.stderr, /opus|claude/i);
  f.write('workers.json', { 'TEST-585': { risk: 'standard', modelRoutes: { roles: {}, personalRoles: { qa: { model: 'gpt-latest' } } } } });
  assert.equal(success(launch()).launch.model, model);
});

test('MONO-585: given-version checks only the assigned history and cannot supply a ship certificate', t => {
  const f = fixture(t, { qaMode: 'given-version' });
  const outcome = success(f.launch());
  assert.equal(f.read(outcome.inputsFile).checkedHead, f.head);
  assert.equal(outcome.progress.pass, 1);
  assert.equal(reportCertificate(f.read(outcome.reportFile)).gateEligible, false);
});

test('MONO-669: retry uses saved bytes and fills missing resources after lost responses', t => {
  for (const [publisher, attachmentsBefore] of [['lost comment response', 0], ['lost final response', 1]]) {
    const f = fixture(t, { publisher });
    const opened = success(f.launch());
    assert.match(opened.publication.reason, /не опубликовано/);
    const report = fs.readFileSync(opened.reportFile), checking = fs.readFileSync(f.modelCalls);
    const before = f.read(f.linearFile);
    assert.equal(before.comments.length, 1);
    assert.equal(before.attachments.length, attachmentsBefore);
    fs.writeFileSync(f.publisherMode, 'ready');
    assert.deepEqual(success(f.retry(opened.launch.id)), {
      launchId: opened.launch.id, commentId: before.comments[0].id, attachmentId: 'attachment-from-publisher',
    });
    const after = f.read(f.linearFile);
    assert.deepEqual(after.comments, before.comments);
    assert.equal(after.attachments.length, 1);
    if (attachmentsBefore) assert.deepEqual(after.attachments, before.attachments);
    assert.deepEqual(fs.readFileSync(opened.reportFile), report);
    assert.deepEqual(fs.readFileSync(f.modelCalls), checking);
    assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  }
});

test('MONO-669: an existing publication directory refuses without reusing its contents', t => {
  const f = fixture(t, { publisher: 'lost comment response' });
  const { launch } = success(f.launch());
  const second = path.join(f.dir, 'publish-' + launch.id + '-2');
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second, 'body.md'), 'existing');
  const refused = f.retry(launch.id);
  assert.equal(refused.status, 1);
  assert.match(JSON.parse(refused.stdout).reason, /не опубликовано.*EEXIST/);
  assert.equal(fs.readFileSync(path.join(second, 'body.md'), 'utf8'), 'existing');
  assert.equal(f.read(f.linearFile).attachments.length, 0);
  fs.writeFileSync(f.publisherMode, 'ready');
  assert.equal(success(f.retry(launch.id)).attachmentId, 'attachment-from-publisher');
  assert.equal(path.basename(f.read(f.publisherCalls).cwd), 'publish-' + launch.id + '-3');
});

test('MONO-669: retry refuses while an earlier publisher is still alive', async t => {
  const f = fixture(t, { publisher: 'lost comment response' });
  const { launch } = success(f.launch());
  const ready = f.read(f.publisherCalls).cwd;
  fs.writeFileSync(f.publisherMode, 'hold');
  const worker = spawn(process.execPath, f.retryArgs(launch.id), { env: f.env, stdio: 'ignore' });
  const exit = once(worker, 'close');
  try {
    const deadline = Date.now() + 120_000;
    while (f.read(f.publisherCalls).cwd === ready && worker.exitCode === null && worker.signalCode === null && Date.now() < deadline) await delay(15);
    assert.notEqual(f.read(f.publisherCalls).cwd, ready);
    const overlap = f.retry(launch.id);
    assert.equal(overlap.status, 1);
    assert.match(JSON.parse(overlap.stdout).reason, /уже публикует/);
  } finally {
    f.write('release-publisher', '');
    assert.deepEqual(await exit, [0, null]);
  }
  assert.equal(f.read(f.linearFile).comments.length, 1);
  assert.equal(f.read(f.linearFile).attachments.length, 1);
});

test('MONO-669: crash recovery waits for native Codex after its entry point closes extra descriptors', async t => {
  const f = fixture(t, { publisher: 'crash host' });
  const worker = spawn(process.execPath, f.launchArgs, { env: f.env, stdio: 'ignore' });
  const ended = once(worker, 'close');
  f.write('publication-host.pid', String(worker.pid));
  let id;
  try {
    assert.deepEqual(await ended, [null, 'SIGKILL']);
    ({ id } = f.read(path.join(f.dir, 'task-launch.json')));
    assert.equal(f.read(f.linearFile).comments.length, 1);
    assert.equal(f.read(f.linearFile).attachments.length, 0);
    const refused = f.retry(id);
    assert.equal(refused.status, 1);
    assert.match(JSON.parse(refused.stdout).reason, /уже публикует/);
  } finally {
    f.write('release-publisher', '');
  }
  fs.writeFileSync(f.publisherMode, 'ready');
  const deadline = Date.now() + 120_000;
  let retry;
  do {
    await delay(30);
    retry = f.retry(id);
  } while (retry.status === 1 && retry.stdout.includes('уже публикует') && Date.now() < deadline);
  assert.deepEqual(success(retry), {
    launchId: id, commentId: 'comment-from-publisher', attachmentId: 'attachment-from-publisher',
  });
  assert.equal(f.read(f.linearFile).comments.length, 1);
  assert.equal(f.read(f.linearFile).attachments.length, 1);
});

test('MONO-669: the saved pass survives a publisher refusal and preserves its reason', t => {
  for (const publisher of ['refusal', 'refusal nonzero']) {
    const f = fixture(t, { publisher, kind: 'no-behavior' });
    const outcome = success(f.launch({}, ['--video-omission-reason', 'Comments only']));
    assert.equal(outcome.publication.reason, 'не опубликовано: комментарий этого запуска отличается от сохранённого тела');
    assert.equal(reportCertificate(f.read(outcome.reportFile)).verdict, 'passed');
    assert.match(f.gate().reason, /не опубликовано/);
  }
});

test('MONO-669: publication returns a safe Codex startup reason without publishing raw output', t => {
  for (const [publisher, reason] of [
    ['startup auth', 'Codex не авторизован'],
    ['startup config', 'Codex не принял конфигурацию публикации'],
    ['startup service', 'модель Codex временно перегружена'],
  ]) {
    const f = fixture(t, { publisher, kind: 'no-behavior' });
    const result = f.launch({}, ['--video-omission-reason', 'Comments only']);
    const outcome = success(result);
    assert.equal(outcome.publication.reason, 'не опубликовано: ' + reason);
    assert.doesNotMatch(result.stdout + result.stderr, /do-not-expose|linear\.invalid/);
    assert.equal(reportCertificate(f.read(outcome.reportFile)).verdict, 'passed');
  }
});

test('MONO-1179: SIGKILL of launch-gpt during Codex leaves workspace that the next launch removes even when it fails', async t => {
  const f = fixture(t, { tester: 'bad expectation' }), hold = f.write('hold-codex', ''), ready = hold + '.ready', pids = [], dirs = [];
  t.after(() => { for (const p of pids) try { process.kill(p, 'SIGKILL'); } catch {} for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {} });
  const env = { ...f.env, MONO_HOUSEKEEP_BACKGROUND: '1', MONO_TEST_CODEX_HOLD: hold, MONO_FAKE_LOGIN: '{}' };
  const run1 = spawn(process.execPath, f.launchArgs, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err1 = ''; run1.stderr.on('data', chunk => { err1 += chunk; }); pids.push(run1.pid);
  const exit1 = once(run1, 'close');
  const wait = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await delay(25); } return Boolean(fn()); };
  assert.equal(await wait(() => fs.existsSync(ready) || run1.exitCode !== null, 30_000), true, err1);
  assert.equal(fs.existsSync(ready), true, `run1 exited early: ${err1}`);
  const first = JSON.parse(fs.readFileSync(ready, 'utf8')); pids.push(first.pid); dirs.push(first.workspace);
  process.kill(run1.pid, 'SIGKILL'); assert.deepEqual(await exit1, [null, 'SIGKILL']);
  try { process.kill(first.pid, 'SIGKILL'); } catch {}
  assert.equal(await wait(() => { try { process.kill(first.pid, 0); return false; } catch { return true; } }), true);
  assert.equal(fs.existsSync(first.workspace), true);
  fs.unlinkSync(hold);
  const run2 = spawnSync(process.execPath, f.launchArgs, { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run2.status, 1, run2.stderr);
  const rec1 = path.join(f.dir, `workspace-${first.launchId}.json`);
  const rows = path.join(f.root, 'cleanup.jsonl');
  // The journal row is written last, so waiting for the folder alone would race it.
  assert.equal(await wait(() => fs.existsSync(rows) && fs.readFileSync(rows, 'utf8').split('\n').filter(Boolean)
    .some(line => { const row = JSON.parse(line); return row.path === first.workspace && row.action === 'remove'; })), true);
  assert.equal(fs.existsSync(first.workspace) || fs.existsSync(rec1), false);
});

test('MONO-1179: a workspace that cannot be removed does not fail a finished check', t => {
  const f = fixture(t, { recipeStart: () => 'mkdir -p cached && touch cached/item && chmod 555 cached' });
  const run = f.launch();
  const record = fs.readdirSync(f.dir).find(name => name.startsWith('workspace-'));
  if (record) {
    const { path: left } = f.read(path.join(f.dir, record));
    fs.chmodSync(path.join(left, 'copy/cached'), 0o755);
    fs.rmSync(left, { recursive: true, force: true });
  }
  assert.equal(run.status, 0, run.stderr);
  assert.equal(Boolean(JSON.parse(run.stdout).launch.id && record), true);
});

test('MONO-1430: launch-gpt keeps an unpublished passed pass intact without --replace and replaces with --replace', t => {
  const f = fixture(t, { publisher: 'refusal' });
  const tempHome = path.join(f.root, 'home'); fs.mkdirSync(tempHome, { recursive: true });
  const runGpt = (...extra) => spawnSync(process.execPath, [...f.launchArgs, ...extra],
    { encoding: 'utf8', env: { ...f.env, HOME: tempHome, MONO_FAKE_LOGIN: '{}' } });
  const first = runGpt();
  assert.equal(first.status, 0, first.stderr);
  const firstId = JSON.parse(first.stdout).launch.id;
  const snapshotDir = () => Object.fromEntries(fs.readdirSync(f.dir).sort().filter(n => fs.statSync(path.join(f.dir, n)).isFile())
    .map(name => [name, fs.readFileSync(path.join(f.dir, name))]));
  const before = snapshotDir();

  const blocked = runGpt();
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /готовая проверка/);
  assert.doesNotMatch(blocked.stderr, /Слиянию публикация не нужна/i);
  assert.ok(blocked.stderr.includes(`publication-body`) && blocked.stderr.includes(`--launch-id ${firstId}`) && blocked.stderr.includes('--replace'), blocked.stderr);
  assert.deepEqual(snapshotDir(), before);
  const cmdLine = blocked.stderr.split('\n').find(line => line.startsWith('node '));
  assert.ok(cmdLine && cmdLine.includes(qa) && !cmdLine.endsWith('.'), blocked.stderr);
  const body = spawnSync('/bin/sh', ['-c', cmdLine], { encoding: 'utf8', env: { ...f.env, HOME: tempHome } });
  assert.equal(body.status, 0, body.stderr);
  assert.ok(body.stdout.includes(`launchId: ${firstId}`));

  const replaced = runGpt('--replace');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.notEqual(JSON.parse(replaced.stdout).launch.id, firstId);
});
