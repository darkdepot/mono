import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from './test-fixtures/shard.mjs';
import { createHash } from 'node:crypto';
import { ideaDispatchFixture, ideaProjectId } from './fixtures/idea-dispatch.mjs';
import { awaitSweeps, guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
import { collectorLock } from './review-rounds.mjs';
import { writeWatcherFixture } from './plugin-fixture.mjs';
import { digest } from './runtime.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub, agyWorkerProcessStub, chainStub } from './fixtures/workbench.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
import { checkWatcher, registeredCheckout, registrations, selectProduct } from './workbench-products.mjs';
import { NEW_LINEAR_READ_TOOLS, NEW_LINEAR_WRITE_TOOLS } from './linear-tools.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { customProfileName, NOT_INSTALLED } from './workbench-profiles.mjs';
import { createWorkbenchRunner } from './test-fixtures/workbench-runner.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { definitionParts } from './agent-launch.mjs';
import { diagnostic, INITIAL_LINEAR_WAIT_MS, JOURNAL_TIMEOUT_REASON, ProcessTimeout } from './workbench-host.mjs';
import { fixtureReport, writeFixtureVideo, writeQaFixtureInputs, writeVideoTools } from './fixtures/qa-publication.mjs';
import { openQaPass, publishPassFile, settlePass } from './qa-progress.mjs';
import { qaPublicationTask } from './qa-publication.mjs';
import { CONFIG_FILE, readGateConfig, packDefaults } from './settings.mjs';
import { recordProductCatalog } from './decision-storage.mjs';

const shellWord = value => "'" + value.split("'").join("'\\''") + "'";
// Use separate release trees so that every hook checks the real package
// reader, even on an unfinished working tree.
const releaseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pack-')));
after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
const pack = path.join(releaseDir, 'claude');
const depot = path.join(releaseDir, 'claude-second');
for (const name of ['scripts', 'agents', 'templates', 'skills/orchestrator/templates', 'skills/qa/templates', 'VERSION', 'references/qa-recipes.md']) {
  fs.cpSync(path.resolve(import.meta.dirname, '..', name), path.join(pack, name), { recursive: true,
    filter: file => !['fixtures', 'test-fixtures'].includes(path.basename(file)) && !file.endsWith('.test.mjs') });
}
cloneTree(pack, depot);
const tree = fs.readdirSync(pack, { recursive: true }).map(file => {
  const full = path.join(pack, file);
  const stat = fs.statSync(full);
  if (stat.isDirectory()) return [file, { mode: '040000' }];
  const data = fs.readFileSync(full);
  return [file, { mode: stat.mode & 0o100 ? '100755' : '100644',
    hash: createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex') }];
});
const releaseStamps = Object.fromEntries([pack, depot].map(folder => {
  const capture = {};
  verifyTree(folder, { tree: new Map(tree), algorithm: 'sha1' }, 'claude', undefined, { capture });
  return [folder, capture];
}));

const wb = path.join(pack, 'scripts/workbench.mjs');
const team = '00000000-0000-4000-a000-000000000010';
const project = '00000000-0000-4000-b000-000000000001';
const issue = '00000000-0000-4000-b000-000000000002';
const other = '00000000-0000-4000-b000-000000000003';
const record = { id: 'P-Q-23', uuid: project, url: 'https://linear.app/test-space/project/demo', teams: [{ id: team }] };
const task = { id: 'Q-1', uuid: issue, projectId: project, teamId: team, url: 'https://linear.app/test-space/issue/Q-1' };
const projEnt = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], leadTeam: { id: team }, trashed: false };
const taskEnt = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
const teamEnt = { id: team, type: 'Team', entityName: 'Team', key: 'Q', name: 'Q Team' };
const reTeam = (id = 'Q') => ({ entities: [{ type: 'Team', id }], selectByType: { Team: { key: true, name: true, url: true } } });
const reProj = (id = record.id) => ({ entities: [{ type: 'Project', id }], selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } } });
const reIssue = (id = task.id, extra = {}) => ({ entities: [{ type: 'Issue', id }], selectByType: { Issue: { identifier: true, url: true, project: true, team: true, description: true, ...extra } } });
const linear = 'mcp__linear__';
const allLinearMcp = [...NEW_LINEAR_READ_TOOLS, ...NEW_LINEAR_WRITE_TOOLS].sort().map(name => linear + name);
const session = '00000000-0000-4000-b000-000000000004';
const codexApp = '/Users/operator/.linear/local-coding-worker/agent-packages/fixture/release/bin/codex';
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
const ok = run => {
  assert.equal(run.status, 0, run.stderr);
  return run.stdout && JSON.parse(run.stdout);
};
const refused = (run, reason = /Workbench/, status = 2) => {
  assert.equal(run.status, status, run.stderr);
  assert.match(run.stderr, reason);
  assert.match(run.stderr, /[Сс]верьте|[Вв]осстановите|Перезапустите службу/);
};
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const answer = (id, result) => ({ type: 'tool_result', tool_use_id: id,
  content: [{ type: 'text', text: JSON.stringify(result) }] });
const schemaResult = (id, name) => ({ type: 'tool_result', tool_use_id: id,
  content: [{ type: 'tool_reference', tool_name: name }] });
const loadLinear = op => [use('load-linear', 'ToolSearch', { query: 'select:' + linear + op }), schemaResult('load-linear', linear + op)];
const delta = (addedNames, removedNames = []) => ({ type: 'attachment',
  attachment: { type: 'deferred_tools_delta', addedNames, removedNames } });
const listing = addedTypes => ({ type: 'attachment', attachment: { type: 'agent_listing_delta', addedTypes, removedTypes: [] } });

const original = content => ({ type: 'user', rowSource: 'recorded', message: { content } });
const notice = content => ({ type: 'user', rowSource: 'harness', isMeta: true, message: { content } });

function fixture(t, profile, id = 'handoff', mode = 'work', create = false, product = 'demo', targets, { linkAgents = false, dispatch = false, outside = false, customDir = null, standalone = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono809-')));
  if (dispatch) guardScratch(home);
  let runner = null;
  t.after(async () => {
    try {
      await runner?.close();
      if (dispatch) assert.deepEqual(await reapScratch(home), []);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const cwd = path.join(home, outside ? 'registered' : '.linear/local-coding-worker/worktrees/mono');
  const shared = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const pointer = path.join(shared, 'workbench/ready.json');
  const root = product === 'mono' ? shared : path.join(path.dirname(shared), product);
  fs.mkdirSync(root, { recursive: true });
  recordProductCatalog(path.dirname(shared), { home, env: {} });
  const customRoot = customDir && !customDir.startsWith('.') ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono901-prof-'))) : null;
  if (customRoot) t.after(() => fs.rmSync(customRoot, { recursive: true, force: true }));
  const customPath = customDir ? (customRoot ? path.join(customRoot, customDir) : path.join(home, customDir)) : null;
  if (customPath) fs.mkdirSync(customPath, { recursive: true });
  const effectiveProfile = customPath ? customProfileName(customPath) : profile;
  const configDir = customPath ?? path.join(home, '.' + effectiveProfile);
  // Any profile name works; standard runs use ~/.claude plus this one; custom runs can omit ~/.claude.
  const names = customPath ? (standalone ? [effectiveProfile] : ['claude', effectiveProfile])
    : ['claude', 'claude-second'].includes(effectiveProfile) ? ['claude', 'claude-second'] : ['claude', effectiveProfile];
  const dirFor = name => (customPath && name === effectiveProfile ? customPath : path.join(home, '.' + name));
  if (linkAgents) {
    fs.mkdirSync(path.join(home, '.claude/agents'), { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.symlinkSync(path.join(home, '.claude/agents'), path.join(configDir, 'agents'));
  }
  const file = write(path.join(cwd, CONFIG_FILE), { projectName: product, linearTeam: 'Cloud House',
    ...(dispatch && { ideaGate: { since: '2026-10-17' }, orchestration: { transport: 'codex-cli',
      dispatch: { product, evidenceRoot: path.join(home, 'evidence'), openDecisions: 0,
        verification: { command: 'node', args: ['scripts/verify.mjs'] }, lifecycle_moves: [] } } }),
    qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
      data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['external writes'] } });
  const [binding] = registrations(write(registryPath(shared), [{ ...fixtureProduct(cwd, product), targets }]), mode);
  const profiles = {}, connectors = {};
  let bundle;
  for (const p of names) {
    const build = buildWorkbenchRoles({ productRoot: cwd, binding, profile: p, hookRoot: path.join(shared, 'hooks'), mode });
    profiles[p] = build.fingerprint;
    connectors[p] = build.connectors;
    if (p === effectiveProfile) bundle = build;
    else {
      if (build.hook?.bytes) installed(build.hook.path, build.hook.bytes);
      for (const role of Object.values(build.roles))
        if (typeof role.bytes === 'string') installed(path.join(dirFor(p), 'agents', role.name + '.md'), role.bytes);
    }
  }
  const { roles, hook, version } = bundle;
  const profileDirs = customPath ? { [effectiveProfile]: customPath } : undefined;
  const ready = { productRoot: standalone ? null : cwd, mode, connectors, products: [{ binding, profiles }],
    packRoot: pack, ...(profileDirs ? { profileDirs } : {}), version };
  if (mode === 'work') {
    const sha = '1'.repeat(40), codex = path.join(home, '.codex');
    ready.packRoots = Object.fromEntries(names.map(name => [name, name === effectiveProfile ? pack : depot]));
    ready.packRoot = ready.packRoots[[...names].sort()[0]];
    const places = Object.entries(ready.packRoots).map(([name, folder]) => {
      const place = dirFor(name);
      const source = { source: 'github', repo: 'darkdepot/mono', ref: 'v' + version };
      write(path.join(place, 'settings.json'), { extraKnownMarketplaces: { 'mono-marketplace': { source } } });
      write(path.join(place, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source } });
      write(path.join(place, 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': [
        { version, gitCommitSha: sha, installPath: folder, scope: 'user' }] } });
      return { place, kind: 'claude', actual: version, verified: true, folders: [folder] };
    });
    places.push({ place: codex, kind: 'codex', actual: version, verified: true, folders: [codex] });
    const baseline = path.join(shared, 'landing/install/v' + version);
    write(baseline + '.json', { version, sha });
    write(baseline + '.progress.json', { outcome: 'installed', places,
      workbench: { active: ready, codex, release: { tree, algorithm: 'sha1', stamps: releaseStamps } } });
  }
  const definition = role => roles[role].file ?? path.join(configDir, 'agents', roles[role].name + '.md');
  const started = new Date(Date.now() - 1000).toISOString();
  function installed(file, content) {
    write(file, file === pointer ? JSON.stringify(content, null, 2) + '\n' : content);
    fs.utimesSync(file, 1, 1);
  }
  installed(pointer, ready);
  if (hook?.bytes) installed(hook.path, hook.bytes);
  for (const role of Object.keys(roles)) if (typeof roles[role].bytes === 'string') installed(definition(role), roles[role].bytes);
  const login = write(path.join(home, 'login'), '#!/bin/sh\nif test "$1" = login; then echo "Logged in using ChatGPT"; else echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'; fi\n');
  fs.chmodSync(login, 0o700);
  const binDir = path.join(home, 'bin');
  const pmset = write(path.join(binDir, 'pmset'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(pmset, 0o700);
  // Substitute only the process table, outside the shipping code. The CLI,
  // filesystem, exact generated shell command and proof readers are real.
  // Keep both synthetic ancestors outside the host's PID range so the
  // real parent cannot be mistaken for the Workbench process itself.
  const registration = { pid: 98765001, procStart: 'Sun Dec 13 10:00:00 2026', cwd, sessionId: session };
  const sessionFile = write(path.join(configDir, 'sessions/98765001.json'), registration);
  const stub = workerProcessStub(home);
  // Every Node child inherits NODE_OPTIONS (collector, background sweeps, CLI calls).
  // Cover hosts where guardScratch cannot read ps or a test dies mid-spawnSync.
  const watchdog = write(path.join(home, 'collector-watch.cjs'), ownerWatchdog());
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') && !key.startsWith('ANTIGRAVITY_') && key !== 'MONO_HOST' && key !== 'MONO_WORKBENCH_CLIENT' && key !== 'CLAUDE_CODE_SESSION_ID' && key !== 'CODEX_THREAD_ID'));
  writeVideoTools(binDir);
  const env = { ...clean, MONO_HOUSEKEEP_BACKGROUND: '0', HOME: home, PATH: binDir + path.delimiter + (clean.PATH ?? ''), CLAUDE_CONFIG_DIR: configDir, CLAUDE_SESSION_ID: session,
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href + ' --require=' + JSON.stringify(watchdog), MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '' };
  const options = input => ({ cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 120_000 });
  const initialEnv = JSON.stringify(env);
  const initialCwdStat = fs.lstatSync(cwd, { bigint: true });
  const qaScript = path.join(pack, 'scripts/orchestrator/qa.mjs');
  let realWbRan = false, realQaRan = false, realHookRan = false;
  const sameCwd = () => {
    const cur = fs.lstatSync(cwd, { throwIfNoEntry: false, bigint: true });
    return Boolean(cur && cur.dev === initialCwdStat.dev && cur.ino === initialCwdStat.ino);
  };
  const canUseRunner = () => JSON.stringify(env) === initialEnv && sameCwd();
  const getRunner = () => (runner ??= createWorkbenchRunner({ cwd, env: { ...env }, pack }));
  const run = (args, input) => {
    const effective = args;
    if (effective[0] === wb) {
      if (realWbRan && canUseRunner()) {
        const res = getRunner().call({ kind: 'wb', args: effective.slice(1), stdinText: input ? JSON.stringify(input) : null });
        if (!res.fallback) return res;
      }
      realWbRan = true;
    } else if (effective[0] === qaScript && input === undefined) {
      if (realQaRan && canUseRunner()) {
        const res = getRunner().call({ kind: 'qa', args: effective.slice(1) });
        if (!res.fallback) return res;
      }
      realQaRan = true;
    }
    return spawnSync(process.execPath, effective, options(input));
  };
  const projectDir = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  const main = path.join(projectDir, session + '.jsonl');
  const base = agent => path.join(projectDir, session, 'subagents', 'agent-' + agent);
  const target = create ? { create: true } : { projectId: project, project: record.id,
    ...(id === 'qa' && mode === 'work' ? { issue: task.id, issueId: issue } : {}) };
  const order = { target, read: 'read' };
  const before = ['--session', session, '--target', JSON.stringify(target), '--read', order.read];
  const role = roles[id];
  const tools = () => allLinearMcp;
  const parentTools = [...new Set([linear + 'RetrieveEntities', ...tools()])];
  const read = create ? use('read', linear + 'RetrieveEntities', reTeam('Q')) : use('read', linear + 'RetrieveEntities', reProj(record.id));
  const response = create ? { entities: [teamEnt] } : { entities: [projEnt] };
  const call = use('launch', 'Agent', { subagent_type: role.name, prompt: 'mono-workbench ' + JSON.stringify(order) });
  const parent = [listing([role.name]), delta(parentTools), delta(['mcp__claude_ai_Linear__RetrieveEntities']), read, answer('read', response)];
  const initial = [delta(tools(role)), delta([]), listing(role.helpers)];
  const agent = 'a1';
  const child = id === 'qa' && mode === 'work' ? [...initial] : [original(call.input.prompt), ...initial];
  if (id !== 'qa') child.push(...loadLinear('RetrieveEntities'));
  const logs = (events, agentId, entry = role) => events.map(part => JSON.stringify({
    sessionId: session, cwd, agentId, timestamp: part.timestamp ?? started,
    ...(part.type === 'tool_use' ? { type: 'assistant', effort: entry.effort,
      message: { model: entry.model, content: [part] } }
      : part.type === 'tool_result' ? { type: 'user', message: { content: [part] } } : part),
  })).join('\n') + '\n';
  const meta = { spawnDepth: 1, agentType: role.name, toolUseId: 'launch' };
  const sync = () => {
    write(main, logs(parent));
    write(base(agent) + '.meta.json', meta);
    write(base(agent) + '.jsonl', logs(child, agent));
  };
  sync();
  const hookRun = (part, overrides = {}, name = role, agentId = agent) => {
    assert.ok(name.name.startsWith('mono-' + product + '-wb-') || name.name.startsWith('mono:'));
    // Synchronous PreToolUse admission hooks were removed (MONO-1082 / MONO-1121).
    void part; void overrides; void agentId;
    return { status: 0, stdout: '', stderr: '' };
  };
  const launch = () => run([wb, 'before', ...before, '--role', id]);
  const finish = () => {
    parent.push(answer(call.id, { agentId: agent }));
    meta.finished = true;
    child.push(use('done', 'SubagentHandback', { summary: 'ok' }), answer('done', { delivered: true }));
    sync();
  };
  const after = (entry = role, agentId = agent, call = 'launch') => run([wb, 'after', ...before,
    '--agent', agentId, '--name', entry.name, '--call', call]);
  const stats = { writes: 0 };
  function action(part, result, expected) {
    child.push(part);
    sync();
    const executed = hookRun(part);
    if (expected) {
      refused(executed, expected);
      child.pop();
    } else {
      ok(executed);
      if (/__(Create|Update|Post|Edit|Prepare|Delete)/.test(part.name)) stats.writes++;
      if (result) child.push(part.name === 'ToolSearch' ? schemaResult(part.id, part.input.query.slice(7)) : answer(part.id, result));
    }
    sync();
  }
  return { cwd, root, shared, binding, file, sessionFile, registration, definition, roles, role, started, run, restart: () => runner?.call({ kind: 'close' }, 5_000), parent, child, main, meta, sync, call, logs,
    agent, base, before, launch, after, finish, hookRun, action, stats, installed, ready, pointer, env };
}

test('any profile name: claude-third with agents linked to ~/.claude launches, a missing install is named plainly', t => {
  const f = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const alias = path.join(f.env.HOME, 'home-alias');
  fs.symlinkSync(f.env.HOME, alias);
  f.env.CLAUDE_CONFIG_DIR = path.join(alias, '.claude-third');
  const started = ok(f.launch());
  assert.equal(started.name, f.role.name);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  refused(f.run([path.join(depot, 'scripts/workbench.mjs'), 'product']), /не совпадает пакет/, 1);
  f.parent.push(f.call);
  const own = use('own', linear + 'RetrieveEntities', reProj(project));
  f.child.push(own);
  f.sync();
  ok(f.hookRun(own));
  ok(f.hookRun(own, { transcript_path: path.join(alias, path.relative(f.env.HOME, f.main)) }));
  fs.rmSync(f.pointer);
  write(path.join(f.shared, 'landing/install/v1.progress.json'), { outcome: 'installing' });
  ok(f.hookRun(own));
  refused(f.run([resolver]), /на этой машине не установлен/, 1);
  refused(f.launch(), /на этой машине не установлен/, 1);
  const g = fixture(t, 'claude-third');
  g.env.CLAUDE_CONFIG_DIR = path.join(g.env.HOME, '.claude-other');
  cloneTree(path.join(g.env.HOME, '.claude-third'), g.env.CLAUDE_CONFIG_DIR);
  ok(g.launch());
  const extra = path.join(g.env.HOME, 'extra-cache');
  cloneTree(pack, extra);
  refused(g.run([path.join(extra, 'scripts/workbench-install.mjs')]), /не подготовлен для Workbench/, 1);
});

test('stale worktree entries and legacy gitfile productRoots do not mark unrelated directories as registered', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', undefined, { outside: true });
  const linked = path.join(f.env.HOME, 'linked');
  const git = spawnSync('git', ['-C', f.cwd, 'worktree', 'add', '--detach', linked], { env: fixtureGitEnv, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  const pointer = path.join(linked, '.git');
  const stale = path.join(f.env.HOME, 'stale');
  const add = spawnSync('git', ['-C', f.cwd, 'worktree', 'add', '--detach', stale], { env: fixtureGitEnv, encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  const staleAdmin = path.resolve(stale, fs.readFileSync(path.join(stale, '.git'), 'utf8').trim().slice('gitdir: '.length));
  fs.rmSync(stale, { recursive: true, force: true });
  const unrelated = path.join(f.env.HOME, 'unrelated');
  fs.mkdirSync(unrelated);
  assert.equal(registeredCheckout(f.ready, unrelated), false);
  assert.equal(registeredCheckout({ productRoot: f.cwd }, unrelated), false);
  assert.equal(registeredCheckout({ productRoot: linked }, unrelated), false);
  fs.unlinkSync(pointer);
  assert.equal(registeredCheckout(f.ready, linked), true);
  assert.equal(registeredCheckout(f.ready, unrelated), false);
  // Non-ENOENT errors on a worktree target parent still fail closed.
  fs.writeFileSync(stale, 'not-a-directory');
  assert.equal(registeredCheckout(f.ready, unrelated), true);
  fs.writeFileSync(path.join(staleAdmin, 'gitdir'), path.join(stale, 'nested', '.git') + '\n');
  assert.equal(registeredCheckout(f.ready, unrelated), true);
});

test('MONO-1036: 50 MB parent journal incremental check parses only appended lines in a fraction of a second', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.sync();
  const childLog = f.base(f.agent) + '.jsonl';
  const childAction = (part, result, expected) => {
    f.child.push(part);
    write(childLog, f.logs(f.child, f.agent));
    const executed = f.hookRun(part);
    if (expected) {
      refused(executed, expected);
      f.child.pop();
    } else {
      ok(executed);
      if (/__(Create|Update|Post|Edit|Prepare|Delete)/.test(part.name)) f.stats.writes++;
      if (result) f.child.push(answer(part.id, result));
    }
    write(childLog, f.logs(f.child, f.agent));
  };

  // Pad f.main past 50 MiB with realistic non-Linear Read tool_use/tool_result history.
  const padPayload = 'x'.repeat(20 * 1024);
  const padChunks = [];
  for (let i = 0; i < 2600; i++) {
    const id = 'pad-' + i;
    padChunks.push(
      JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
        message: { model: 'parent', content: [use(id, 'Read', { file_path: '/tmp/file-' + i + '.txt' })] } }),
      JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: padPayload }] } }),
    );
  }
  fs.appendFileSync(f.main, padChunks.join('\n') + '\n');
  const baseSize = fs.statSync(f.main).size;
  assert.ok(baseSize > 50 * 1024 * 1024, 'expected >50 MiB journal, got ' + baseSize);

  // 1. Cold check parses the full 50 MiB file and writes a host-private 0600 checkpoint.
  ok(f.run([wb, 'product']));
  const cacheDir = path.join(f.env.HOME, '.mono-agent-workflow', 'workbench-cache');
  const cacheFile = path.join(cacheDir, 'journal-' + digest(f.main) + '.json');
  const st = fs.lstatSync(cacheFile);
  assert.equal(st.isFile() && !st.isSymbolicLink(), true);
  assert.equal(st.mode & 0o077, 0);
  const coldCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(coldCache.offset, baseSize);

  // 2. Append 2 new lines and prove a fresh process parses ONLY those 2 lines (plus 1 checkpoint JSON) in <500 ms.
  const extraLines = [
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
      message: { model: 'parent', content: [use('tail-1', 'Read', { file_path: '/tmp/tail.txt' })] } }),
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tail-1', content: 'tail-ok' }] } }),
  ].join('\n') + '\n';
  fs.appendFileSync(f.main, extraLines);
  const afterAppendSize = fs.statSync(f.main).size;
  const wbUrl = pathToFileURL(wb).href;
  const probe = f.run(['--input-type=module', '-e', `
import { readSessionTimeline } from ${JSON.stringify(wbUrl)};
const origParse = JSON.parse;
let parses = 0;
JSON.parse = (...args) => { parses++; return origParse(...args); };
const t0 = performance.now();
const { started, main } = readSessionTimeline(${JSON.stringify(f.main)}, ${JSON.stringify(session)}, ${JSON.stringify(f.cwd)});
const ms = performance.now() - t0;
console.log(JSON.stringify({ parses, ms, started, events: main.events.length }));
`]);
  const measured = ok(probe);
  assert.equal(measured.parses, 3, 'expected 1 checkpoint JSON + 2 appended JSONL lines, got ' + measured.parses);
  assert.ok(measured.ms < 1500, 'expected incremental 50 MiB check under 1500 ms, got ' + measured.ms.toFixed(1) + ' ms');
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).offset, afterAppendSize);

  // 3. Pass-through PreToolUse hook on the 50 MiB journal returns immediately without reparsing history.
  childAction(use('save-fast', linear + 'CreateIssue', { team: { id: team }, project: { id: project }, title: 'incremental-50mb' }), taskEnt);
  assert.equal(f.stats.writes, 1);
  childAction(use('readback-fast', linear + 'RetrieveEntities', reIssue(issue)), { entities: [taskEnt] });

  // 4. Appending new lines to the 50 MiB journal still parses only the newly appended lines incrementally.
  const moreLines = [
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
      message: { model: 'parent', content: [use('more-50m', linear + 'RetrieveEntities', reProj(record.id))] } }),
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'user',
      message: { content: [answer('more-50m', { entities: [projEnt] })] } }),
  ].join('\n') + '\n';
  fs.appendFileSync(f.main, moreLines);
  const measured2 = ok(f.run(['--input-type=module', '-e', `
import { readSessionTimeline } from ${JSON.stringify(wbUrl)};
const origParse = JSON.parse;
let parses = 0;
JSON.parse = (...args) => { parses++; return origParse(...args); };
const { main } = readSessionTimeline(${JSON.stringify(f.main)}, ${JSON.stringify(session)}, ${JSON.stringify(f.cwd)});
console.log(JSON.stringify({ parses, events: main.events.length }));
`]));
  assert.equal(measured2.parses, 3);
  assert.equal(f.stats.writes, 1);
});

test('MONO-1079: host selection uses passed context without ps/lsof/codesign and never refuses unknown ancestors', t => {
  const f = fixture(t, 'claude');
  const baseEnv = { ...f.env };
  delete baseEnv.NODE_OPTIONS;
  delete baseEnv.MONO_HOST;
  delete baseEnv.CLAUDE_SESSION_ID;
  delete baseEnv.CLAUDE_CODE_SESSION_ID;
  delete baseEnv.ANTIGRAVITY_AGENT;
  delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete baseEnv.CLAUDE_DESKTOP;
  delete baseEnv.ELECTRON_RUN_AS_NODE;
  delete baseEnv.TERM_PROGRAM;
  delete baseEnv.TMUX;
  delete baseEnv.SSH_TTY;
  const runHost = (extraEnv = {}, cwd = f.cwd) =>
    spawnSync(process.execPath, [wb, 'host'], { cwd, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8' });
  const emptyProfile = path.join(f.env.HOME, 'empty-profile');
  fs.mkdirSync(emptyProfile, { recursive: true });
  // Inside worker dir with no session env or session file: never refuses unknown origin.
  assert.equal(runHost({ CLAUDE_CONFIG_DIR: emptyProfile }).status, 0);
  assert.equal(runHost({ CLAUDE_CONFIG_DIR: emptyProfile }).stdout.trim(), 'legacy');
  // Session file matching cwd selects workbench even without CLAUDE_SESSION_ID.
  assert.equal(runHost().stdout.trim(), 'workbench');
  // Context env vars select desktop, cli, and workbench directly.
  assert.equal(runHost({ CLAUDE_DESKTOP: '1' }).stdout.trim(), 'desktop');
  assert.equal(runHost({ TERM_PROGRAM: 'Apple_Terminal' }).stdout.trim(), 'cli');
  assert.equal(runHost({ TMUX: '/tmp/tmux-1/default,1,0' }).stdout.trim(), 'cli');
  assert.equal(runHost({ SSH_TTY: '/dev/ttys999' }).stdout.trim(), 'cli');
  assert.equal(runHost({ CLAUDE_SESSION_ID: session }).stdout.trim(), 'workbench');
  assert.equal(runHost({ ANTIGRAVITY_CONVERSATION_ID: session }).stdout.trim(), 'workbench');
  // Outside a registered/worker directory, session env does not force workbench.
  assert.equal(runHost({ CLAUDE_SESSION_ID: session }, f.env.HOME).stdout.trim(), 'legacy');
  assert.equal(runHost({ MONO_HOST: 'workbench' }, f.env.HOME).stdout.trim(), 'workbench');
});

test('MONO-1079 regression 1: two Claude chats in the same folder without CLAUDE_SESSION_ID respect explicit --session', t => {
  const f = fixture(t, 'claude', 'handoff', 'work', false, 'demo');
  delete f.env.CLAUDE_SESSION_ID;
  delete f.env.CLAUDE_CODE_SESSION_ID;
  // Write a second, newer live Claude chat registration in the exact same folder.
  const newerSession = 'chat-newer-same-folder';
  write(path.join(f.env.CLAUDE_CONFIG_DIR, 'sessions/98765099.json'), {
    pid: 98765099,
    sessionId: newerSession,
    cwd: f.cwd,
    procStart: 'Sun Dec 13 10:05:00 2026',
  });
  // Explicit --session of the first chat must succeed and never conflict with the newer chat.
  const res = ok(f.run([wb, 'before', '--role', 'handoff', ...f.before]));
  assert.equal(res.session, session);
  assert.equal(res.name, f.role.name);
  // Even without --session, ancestor PID disambiguates the caller's live chat from the newer chat.
  const prod = ok(f.run([wb, 'product']));
  assert.equal(prod.product, 'demo');
  // Even without NODE_OPTIONS process stub (pure explicit --session without CLAUDE_SESSION_ID), explicit --session still wins.
  const noStubEnv = { ...f.env };
  delete noStubEnv.NODE_OPTIONS;
  const noStub = spawnSync(process.execPath, [wb, 'before', '--role', 'handoff', ...f.before],
    { cwd: f.cwd, env: noStubEnv, encoding: 'utf8' });
  assert.equal(noStub.status, 0, noStub.stderr);
  assert.equal(JSON.parse(noStub.stdout).session, session);
});

test('MONO-1079 regression 2: client detection is hermetic across agy, codex, and claude parents with inherited CLAUDE_CONFIG_DIR', t => {
  const f = agyFixture(t);
  const agyWb = path.join(f.agyPack, 'scripts/workbench.mjs');
  const agyInstall = path.join(f.agyPack, 'scripts/workbench-install.mjs');
  const hostModule = pathToFileURL(path.join(f.agyPack, 'scripts/workbench-host.mjs')).href;
  // Inherited CLAUDE_CONFIG_DIR leftover from user shell (no Claude session registration inside).
  const inherited = path.join(f.home, '.claude-second');
  fs.mkdirSync(inherited, { recursive: true });
  const withStub = (stubFile, extraEnv = {}) => {
    const env = { ...f.env, CLAUDE_CONFIG_DIR: inherited, ...extraEnv, NODE_OPTIONS: '--import=' + pathToFileURL(stubFile).href };
    for (const [key, val] of Object.entries(env)) if (val === undefined) delete env[key];
    return env;
  };
  const readClient = env => {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { workbenchClient } from ${JSON.stringify(hostModule)}; console.log(JSON.stringify(workbenchClient('orchestrator')));`],
      { cwd: f.cwd, env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout.trim());
  };

  // 1. Antigravity parent (antigravity / agy) + inherited CLAUDE_CONFIG_DIR -> Antigravity adapter.
  for (const [label, comm] of [['antigravity', '/Users/operator/.linear/local-coding-worker/agent-packages/fixture/release/antigravity'],
    ['agy', '/Users/operator/.local/bin/agy']]) {
    const stub = agyWorkerProcessStub(f.home, { comm, file: `stub-${label}.mjs` });
    const env = withStub(stub);
    assert.equal(readClient(env), 'antigravity');
    const prod = ok(spawnSync(process.execPath, [agyWb, 'product'], { cwd: f.cwd, env, encoding: 'utf8' }));
    assert.equal(prod.root, f.root);
    const inst = spawnSync(process.execPath, [agyInstall], { cwd: f.cwd, env, encoding: 'utf8' });
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(inst.stdout.trim(), f.agyPack);
  }

  // 2. Codex parent + inherited CLAUDE_CONFIG_DIR -> non-Claude (never misdetected as Claude).
  const codexStub = agyWorkerProcessStub(f.home, { comm: '/opt/homebrew/bin/codex', file: 'stub-codex.mjs' });
  const codexWithAgyEnv = withStub(codexStub);
  assert.equal(readClient(codexWithAgyEnv), 'antigravity');
  const codexProd = ok(spawnSync(process.execPath, [agyWb, 'product'], { cwd: f.cwd, env: codexWithAgyEnv, encoding: 'utf8' }));
  assert.equal(codexProd.root, f.root);
  const codexOnlyEnv = withStub(codexStub, { ANTIGRAVITY_AGENT: undefined, ANTIGRAVITY_CONVERSATION_ID: undefined });
  assert.equal(readClient(codexOnlyEnv), null);

  // 3. Claude parent spawning an agy child + inherited CLAUDE_CONFIG_DIR -> stays on Claude path.
  const claudeStub = agyWorkerProcessStub(f.home, { comm: 'claude', parentComm: '/Users/operator/.local/bin/agy', file: 'stub-claude.mjs' });
  const claudeEnv = withStub(claudeStub);
  assert.equal(readClient(claudeEnv), 'claude');
  refused(spawnSync(process.execPath, [path.join(depot, 'scripts/workbench.mjs'), 'product'],
    { cwd: f.cwd, env: claudeEnv, encoding: 'utf8' }), /нет регистрации сессии процесса Claude/, 1);

  // 4. Bare non-worker process table (hermetic stub, never reads outer host ancestry) + ANTIGRAVITY_* + CLAUDE_CONFIG_DIR -> Antigravity.
  const bareStub = write(path.join(f.home, 'stub-bare.mjs'), `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
child.execFileSync = (bin, ...args) => bin === '/bin/ps' ? '1 /bin/sh' : original(bin, ...args);
syncBuiltinESMExports();
`);
  const bareEnv = withStub(bareStub);
  assert.equal(readClient(bareEnv), 'antigravity');
  const bareProd = ok(spawnSync(process.execPath, [agyWb, 'product'], { cwd: f.cwd, env: bareEnv, encoding: 'utf8' }));
  assert.equal(bareProd.root, f.root);
});

test('MONO-1227: the program under the worker decides whose chat it is, not the Claude record of the folder', t => {
  const f = fixture(t, 'claude');
  const home = f.env.HOME, hostModule = pathToFileURL(path.join(pack, 'scripts/workbench-host.mjs')).href;
  delete f.env.CLAUDE_SESSION_ID;
  const chain = (...args) => chainStub(home, ...args);
  const worker = home + '/Applications/Linear Coding Worker.app/Contents/MacOS/linear-local-coding-worker';
  const cli = '/opt/homebrew/bin/codex', agyCli = '/Users/operator/.local/bin/agy';
  const agyApp = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
  const read = (stub, extra, cwd = f.cwd) => {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { hostKind, workbenchClient } from ${JSON.stringify(hostModule)}; console.log(JSON.stringify([hostKind(), workbenchClient()]));`],
    { cwd, env: { ...f.env, TERM_PROGRAM: '', CLAUDECODE: '', ...extra, NODE_OPTIONS: '--import=' + pathToFileURL(stub).href }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const thread = { CODEX_THREAD_ID: '019a0000-0000-7000-8000-000000000001' };
  const agy = { ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: session };
  const outside = path.join(home, 'elsewhere');
  fs.mkdirSync(outside);
  const otherWorkerDir = path.join(home, '.linear/local-coding-worker/other-worktree');
  fs.mkdirSync(otherWorkerDir, { recursive: true });
  for (const [name, stub, extra, expected, cwd] of [
    ['Codex in Workbench', chain(['/bin/zsh', codexApp, worker]), thread, ['workbench', 'codex']],
    ['Codex in Workbench started from a terminal', chain([codexApp, worker]), { ...thread, TERM_PROGRAM: 'ghostty' }, ['workbench', 'codex']],
    ['Codex in Workbench with variables of a Claude chat', chain([codexApp, worker]), { ...thread, CLAUDE_SESSION_ID: session, CLAUDECODE: '1' }, ['workbench', 'codex']],
    ['Codex in Workbench with CLAUDE_CODE_SESSION_ID of a Claude chat', chain([codexApp, worker]), { ...thread, CLAUDE_CODE_SESSION_ID: session, CLAUDECODE: '1' }, ['workbench', 'codex']],
    ...['codex.js', 'codex.mjs', 'Codex', 'node', 'codex-aarch64-apple-darwin'].map(comm =>
      ['Codex in Workbench as ' + comm, chain(['/bin/zsh', '/opt/' + comm, worker]), thread, ['workbench', 'codex']]),
    ['Codex in Workbench behind a node wrapper', chain([codexApp, 'node', worker]), thread, ['workbench', 'codex']],
    ['Codex in a terminal', chain([cli, '/bin/zsh']), { ...thread, TERM_PROGRAM: 'ghostty' }, ['cli', 'codex']],
    ['Codex in a terminal that inherited CLAUDECODE', chain([cli, '/bin/zsh']), { ...thread, CLAUDECODE: '1', TERM_PROGRAM: 'ghostty' }, ['cli', 'codex']],
    ['Codex in a terminal that inherited CLAUDE_CODE_SESSION_ID', chain([cli, '/bin/zsh']), { ...thread, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, TERM_PROGRAM: 'ghostty' }, ['cli', 'codex']],
    ['Codex outside Workbench without a terminal', chain([cli]), { ...thread, CLAUDE_SESSION_ID: session }, ['legacy', 'codex']],
    ['Codex outside Workbench without a terminal with CLAUDE_CODE_SESSION_ID', chain([cli]), { ...thread, CLAUDE_CODE_SESSION_ID: session }, ['legacy', 'codex']],
    ['ps denied in a worker folder', chain([]), thread, ['workbench', 'codex']],
    ['a cut chain in a worker folder', chain(['/bin/zsh', cli], true), thread, ['workbench', 'codex']],
    ['ps denied outside a worker folder', chain([]), thread, ['legacy', 'codex'], outside],
    ['ps denied for codex exec started by a Claude chat', chain([]), { ...thread, CLAUDECODE: '1' }, ['workbench', 'claude']],
    ['codex exec started by a Claude chat', chain([cli, 'claude', worker]), thread, ['workbench', 'claude']],
    ['the same through shells and wrappers', chain(['/bin/zsh', cli, 'node', '/bin/zsh', 'claude', '/bin/sh', worker]), thread, ['workbench', 'claude']],
    ['codex exec started by an Antigravity chat', chain([cli, 'node', '/bin/zsh', agyCli, '/bin/sh', worker]), { ...thread, ...agy }, ['workbench', 'antigravity']],
    ['codex exec started by Claude Code in a terminal', chain([cli, '/bin/zsh', 'claude', '/bin/zsh']), { ...thread, CLAUDECODE: '1', TERM_PROGRAM: 'ghostty' }, ['cli', 'claude']],
    ['Claude in Workbench', chain(['claude', worker]), {}, ['workbench', 'claude']],
    ['Antigravity in Workbench', chain([agyCli, worker]), agy, ['workbench', 'antigravity']],
    ['Antigravity in Workbench with inherited CLAUDE_CODE_SESSION_ID', chain([agyCli, worker]), { ...agy, CLAUDE_CODE_SESSION_ID: session }, ['workbench', 'antigravity']],
    ['Antigravity in Workbench outside the worker folder', chain([agyCli, worker]), agy, ['workbench', 'antigravity'], outside],
    ['Antigravity in a worker folder without the worker above it', chain([agyCli]), agy, ['workbench', 'antigravity']],
    ['Antigravity in a worker folder without the worker above it with CLAUDE_CODE_SESSION_ID', chain([agyCli]), { ...agy, CLAUDE_CODE_SESSION_ID: session }, ['workbench', 'antigravity']],
    ['ps denied for Antigravity in a worker folder', chain([]), agy, ['workbench', 'antigravity']],
    ['agy in a terminal beside a Claude session id', chain([agyCli, '/bin/zsh']), { ...agy, CLAUDE_SESSION_ID: session, TERM_PROGRAM: 'ghostty' }, ['cli', 'antigravity'], outside],
    ['agy in a terminal beside CLAUDE_CODE_SESSION_ID', chain([agyCli, '/bin/zsh']), { ...agy, CLAUDE_CODE_SESSION_ID: session, TERM_PROGRAM: 'ghostty' }, ['cli', 'antigravity'], outside],
    ['the Antigravity app', chain(['/Applications/Antigravity.app/Contents/Resources/bin/language_server', agyApp]), agy, ['legacy', 'antigravity'], outside],
    ['codex exec started by the Antigravity app', chain([cli, agyApp]), { ...thread, ...agy }, ['legacy', 'antigravity'], outside],
    ['Codex in the terminal of the Antigravity app', chain([cli, '/bin/zsh', agyApp]), { ...thread, TERM_PROGRAM: 'vscode' }, ['cli', 'codex'], outside],
    ['agy started by a Codex chat', chain([agyCli, cli, worker]), { ...thread, ...agy }, ['workbench', 'codex']],
    ['Codex with an inherited Antigravity conversation, ps denied', chain([]), { ...thread, ANTIGRAVITY_CONVERSATION_ID: session }, ['workbench', 'codex']],
    ['the same outside a worker folder', chain([]), { ...thread, ANTIGRAVITY_CONVERSATION_ID: session }, ['legacy', 'codex'], outside],
    ['codex exec of an Antigravity agent, ps denied', chain([]), { ...thread, ...agy }, ['workbench', 'antigravity']],
    ['Claude without a session id that inherited Antigravity', chain(['/bin/zsh', 'claude', worker]), { ...agy, CLAUDECODE: '1' }, ['workbench', 'claude']],
    ['the same in a terminal', chain(['/bin/zsh', 'claude', '/bin/zsh']), { ...agy, CLAUDECODE: '1', TERM_PROGRAM: 'ghostty' }, ['cli', 'claude'], outside],
    ['the same with a Codex thread', chain([cli, 'claude', worker]), { ...thread, ...agy, CLAUDECODE: '1' }, ['workbench', 'claude']],
    ['agy started by a Claude chat', chain([agyCli, 'claude', worker]), { ...agy, CLAUDE_SESSION_ID: session }, ['workbench', 'claude']],
    ['agy started by a Claude chat with CLAUDE_CODE_SESSION_ID', chain([agyCli, 'claude', worker]), { ...agy, CLAUDE_CODE_SESSION_ID: session }, ['workbench', 'claude']],
    ['ps denied for agy beside CLAUDE_CODE_SESSION_ID in worker folder', chain([]), { ...agy, CLAUDE_CODE_SESSION_ID: session }, ['workbench', 'antigravity']],
    ['ps denied for agy beside CLAUDE_CODE_SESSION_ID outside worker folder', chain([]), { ...agy, CLAUDE_CODE_SESSION_ID: session }, ['legacy', 'antigravity'], outside],
    ['ps denied for agy in terminal beside CLAUDE_CODE_SESSION_ID outside worker folder', chain([]), { ...agy, CLAUDE_CODE_SESSION_ID: session, TERM_PROGRAM: 'ghostty' }, ['cli', 'antigravity'], outside],
    ['ps denied for Codex with CLAUDECODE=1 and CLAUDE_CODE_SESSION_ID outside worker folder', chain([]), { ...thread, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: '' }, ['legacy', null], outside],
    ['ps denied for Codex with CLAUDECODE=1 and CLAUDE_CODE_SESSION_ID in worker folder without Claude session file', chain([]), { ...thread, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: '' }, ['legacy', null], otherWorkerDir],
  ]) assert.deepEqual(read(stub, extra, cwd), expected, name);

  // An ordinary Codex chat gets the same product as the Workbench one.
  Object.assign(f.env, thread, { CLAUDECODE: '', TERM_PROGRAM: 'ghostty', NODE_OPTIONS: '--import=' + pathToFileURL(chain([cli, '/bin/zsh'])).href });
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'cli');
  const { product, config, root, teamKey } = ok(f.run([wb, 'product']));
  assert.deepEqual([product, config, root, teamKey], ['demo', f.file, f.root, 'Q']);

  // A continued chat stays on its release. A release that is gone is named, never replaced by the running copy.
  const install = path.join(pack, 'scripts/workbench-install.mjs');
  f.env.MONO_BOUND_PACK_ROOT = pack;
  assert.equal(f.run([install]).stdout.trim(), pack);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  f.env.MONO_BOUND_PACK_ROOT = path.join(home, '.mono-agent-workflow/releases/gone');
  for (const script of [[install], [wb, 'product']]) {
    const gone = f.run(script);
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /привязанный каталог Mono отсутствует: .*releases\/gone/);
  }
});

test('MONO-1471: hostKind honors CLAUDE_CODE_SESSION_ID only after terminal/desktop and under a live Workbench Claude worker', async t => {
  const hostModule = pathToFileURL(path.join(pack, 'scripts/workbench-host.mjs')).href;
  const fReg = fixture(t, 'claude', 'handoff', 'work', false, 'demo', undefined, { outside: true });
  delete fReg.env.CLAUDE_SESSION_ID;
  const regSessionsDir = path.join(fReg.env.CLAUDE_CONFIG_DIR, 'sessions');
  for (const entry of fs.readdirSync(regSessionsDir)) fs.unlinkSync(path.join(regSessionsDir, entry));
  const regWorkerDir = path.join(fReg.env.HOME, '.linear/local-coding-worker/other-worktree');
  const regOutside = path.join(fReg.env.HOME, 'elsewhere');
  fs.mkdirSync(regWorkerDir, { recursive: true });
  fs.mkdirSync(regOutside, { recursive: true });
  const worker = fReg.env.HOME + '/Applications/Linear Coding Worker.app/Contents/MacOS/linear-local-coding-worker';
  const claudeBin = fReg.env.HOME + '/.local/share/claude/release/claude';
  const shellStub = chainStub(fReg.env.HOME, ['/bin/zsh']);
  const claudeUnderWorkerStub = chainStub(fReg.env.HOME, ['/bin/zsh', claudeBin, worker]);
  const denyPsStub = chainStub(fReg.env.HOME, []);

  const readCase = (baseEnv, stub, extra, cwd) => {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { hostKind, workbenchClient } from ${JSON.stringify(hostModule)}; console.log(JSON.stringify([hostKind(), workbenchClient()]));`],
    {
      cwd,
      env: {
        ...baseEnv,
        TERM_PROGRAM: '', TMUX: '', SSH_TTY: '', CLAUDE_DESKTOP: '', ELECTRON_RUN_AS_NODE: '',
        CLAUDE_CONFIG_DIR: '', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session,
        ...extra,
        NODE_OPTIONS: '--import=' + pathToFileURL(stub).href,
      },
      encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };

  for (const [label, extra, expectedByDir] of [
    ['terminal', { TERM_PROGRAM: 'ghostty' }, [['cli', 'claude'], ['cli', 'claude'], ['cli', 'claude']]],
    ['tmux', { TMUX: '/tmp/tmux-1000/default,1,0' }, [['cli', 'claude'], ['cli', 'claude'], ['cli', 'claude']]],
    ['ssh', { SSH_TTY: '/dev/ttys001' }, [['cli', 'claude'], ['cli', 'claude'], ['cli', 'claude']]],
    ['Claude Desktop', { CLAUDE_DESKTOP: '1' }, [['desktop', 'claude'], ['desktop', 'claude'], ['desktop', 'claude']]],
    ['Electron Desktop', { ELECTRON_RUN_AS_NODE: '1' }, [['desktop', 'claude'], ['desktop', 'claude'], ['desktop', 'claude']]],
  ]) {
    for (const [index, [place, dir]] of [['worker folder', regWorkerDir], ['registered folder', fReg.cwd], ['outside', regOutside]].entries()) {
      await t.test(`CLAUDE_CODE_SESSION_ID in ${label} (${place})`, () => {
        assert.deepEqual(readCase(fReg.env, claudeUnderWorkerStub, extra, dir), expectedByDir[index]);
      });
    }
  }

  await t.test('live Claude under Workbench worker in worker folder -> workbench', () => {
    assert.deepEqual(readCase(fReg.env, claudeUnderWorkerStub, {}, regWorkerDir), ['workbench', 'claude']);
  });
  await t.test('live Claude under Workbench worker in registered folder -> workbench', () => {
    assert.deepEqual(readCase(fReg.env, claudeUnderWorkerStub, {}, fReg.cwd), ['workbench', 'claude']);
  });
  await t.test('live Claude under Workbench worker outside both folders -> legacy', () => {
    assert.deepEqual(readCase(fReg.env, claudeUnderWorkerStub, {}, regOutside), ['legacy', 'claude']);
  });
  await t.test('CLAUDE_CODE_SESSION_ID with only shell in process chain (registered folder) -> legacy', () => {
    assert.deepEqual(readCase(fReg.env, shellStub, {}, fReg.cwd), ['legacy', 'claude']);
  });
  await t.test('malformed CLAUDE_CODE_SESSION_ID without Claude in process chain (registered folder) -> legacy', () => {
    assert.deepEqual(readCase(fReg.env, shellStub, { CLAUDE_CODE_SESSION_ID: '../bad id!' }, fReg.cwd), ['legacy', 'claude']);
  });
  await t.test('CLAUDE_CODE_SESSION_ID when ps is unavailable (registered folder) -> legacy', () => {
    assert.deepEqual(readCase(fReg.env, denyPsStub, {}, fReg.cwd), ['legacy', 'claude']);
  });
  await t.test('unreadable registration + foreign folder + live Claude not under worker -> legacy', () => {
    const fBroken = fixture(t, 'claude', 'handoff', 'work', false, 'demo', undefined, { outside: true });
    delete fBroken.env.CLAUDE_SESSION_ID;
    const brokenOutside = path.join(fBroken.env.HOME, 'foreign');
    fs.mkdirSync(brokenOutside, { recursive: true });
    // Break the registered checkout path so registeredCheckout() fails closed and returns true.
    fs.rmSync(path.join(fBroken.cwd, '.git'), { recursive: true, force: true });
    const brokenStub = chainStub(fBroken.env.HOME, ['/bin/zsh', claudeBin]);
    assert.deepEqual(readCase(fBroken.env, brokenStub, {}, brokenOutside), ['legacy', 'claude']);
  });
});

test('MONO-1468: Claude chat opened in another folder uses CLAUDE_CODE_SESSION_ID before folder search, while CLAUDE_SESSION_ID wins when both are set', t => {
  const f = fixture(t, 'claude');
  const hostModule = pathToFileURL(path.join(pack, 'scripts/workbench-host.mjs')).href;
  const otherFolder = path.join(f.env.HOME, 'opened-elsewhere');
  fs.mkdirSync(otherFolder, { recursive: true });
  // Register the Claude session file for a DIFFERENT folder than f.cwd (simulating a chat opened elsewhere).
  const sessionsDir = path.join(f.env.CLAUDE_CONFIG_DIR, 'sessions');
  for (const entry of fs.readdirSync(sessionsDir)) fs.unlinkSync(path.join(sessionsDir, entry));
  write(path.join(sessionsDir, '99999.json'), { pid: 99999, sessionId: session, cwd: otherFolder });

  // 1. Only CLAUDE_CODE_SESSION_ID set (CLAUDE_SESSION_ID absent): Workbench recognizes Claude session from another folder.
  const codeOnlyEnv = { ...f.env, CLAUDE_CODE_SESSION_ID: session, TERM_PROGRAM: '', CLAUDECODE: '1' };
  delete codeOnlyEnv.CLAUDE_SESSION_ID;
  const hostOut = spawnSync(process.execPath, [wb, 'host'], { cwd: f.cwd, env: codeOnlyEnv, encoding: 'utf8' });
  assert.equal(hostOut.status, 0, hostOut.stderr);
  assert.equal(hostOut.stdout.trim(), 'workbench');
  const prod = ok(spawnSync(process.execPath, [wb, 'product'], { cwd: f.cwd, env: codeOnlyEnv, encoding: 'utf8' }));
  assert.equal(prod.root, f.root);

  // Also beats a different session file present in cwd (env checked BEFORE folder search).
  write(path.join(sessionsDir, '88888.json'), { pid: 88888, sessionId: 'folder-session-other', cwd: f.cwd });
  const curFromCode = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { currentSession } from ${JSON.stringify(hostModule)}; console.log(currentSession(process.env.CLAUDE_CONFIG_DIR));`],
  { cwd: f.cwd, env: codeOnlyEnv, encoding: 'utf8' });
  assert.equal(curFromCode.status, 0, curFromCode.stderr);
  assert.equal(curFromCode.stdout.trim(), session);

  // 2. When both CLAUDE_SESSION_ID and CLAUDE_CODE_SESSION_ID are set and different, CLAUDE_SESSION_ID wins.
  const bothEnv = { ...f.env, CLAUDE_SESSION_ID: session, CLAUDE_CODE_SESSION_ID: 'secondary-code-session' };
  const curFromBoth = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { currentSession } from ${JSON.stringify(hostModule)}; console.log(currentSession(process.env.CLAUDE_CONFIG_DIR));`],
  { cwd: f.cwd, env: bothEnv, encoding: 'utf8' });
  assert.equal(curFromBoth.status, 0, curFromBoth.stderr);
  assert.equal(curFromBoth.stdout.trim(), session);
  const okPrimary = ok(spawnSync(process.execPath, [wb, 'product', '--session', session], { cwd: f.cwd, env: bothEnv, encoding: 'utf8' }));
  assert.equal(okPrimary.root, f.root);
  refused(spawnSync(process.execPath, [wb, 'product', '--session', 'secondary-code-session'], { cwd: f.cwd, env: bothEnv, encoding: 'utf8' }),
    /другая сессия Workbench/, 1);

  // 3. Antigravity with ps denied and inherited CLAUDE_CODE_SESSION_ID stays Antigravity and passes product --session <own>.
  const af = agyFixture(t);
  const agyWb = path.join(af.agyPack, 'scripts/workbench.mjs');
  const denyPs = chainStub(af.home, []);
  const agySession = af.env.ANTIGRAVITY_CONVERSATION_ID;
  const agyWithInheritedClaude = {
    ...af.env,
    CLAUDE_CODE_SESSION_ID: 'inherited-claude-session',
    TERM_PROGRAM: '',
    NODE_OPTIONS: '--import=' + pathToFileURL(denyPs).href,
  };
  delete agyWithInheritedClaude.CLAUDE_SESSION_ID;
  const agyProd = ok(spawnSync(process.execPath, [agyWb, 'product', '--session', agySession], { cwd: af.cwd, env: agyWithInheritedClaude, encoding: 'utf8' }));
  assert.equal(agyProd.root, af.root);

  // 4. Codex with ps denied, CLAUDECODE=1 and inherited CLAUDE_CODE_SESSION_ID does not adopt CLAUDE_CODE_SESSION_ID in currentSession.
  const denyPsClaude = chainStub(f.env.HOME, []);
  const codexWithInherited = {
    ...f.env,
    CODEX_THREAD_ID: '019a0000-0000-7000-8000-000000000001',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'inherited-claude-session',
    NODE_OPTIONS: '--import=' + pathToFileURL(denyPsClaude).href,
  };
  delete codexWithInherited.CLAUDE_SESSION_ID;
  const curCodex = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { currentSession } from ${JSON.stringify(hostModule)}; console.log(currentSession(process.env.CLAUDE_CONFIG_DIR));`],
  { cwd: f.cwd, env: codexWithInherited, encoding: 'utf8' });
  assert.equal(curCodex.status, 0, curCodex.stderr);
  assert.equal(curCodex.stdout.trim(), 'folder-session-other');
});

test('MONO-1227: a Codex lead in Workbench gets the same stage, helper and second voice as a Claude lead', t => {
  const f = fixture(t, 'claude');
  const agents = path.join(pack, 'scripts/agent-launch.mjs');
  const claude = { ...f.env };
  const codex = { ...f.env, CODEX_THREAD_ID: '019a0000-0000-7000-8000-000000000001',
    NODE_OPTIONS: '--import=' + pathToFileURL(agyWorkerProcessStub(f.env.HOME, { comm: codexApp, file: 'codex-process.mjs' })).href };
  delete codex.CLAUDE_SESSION_ID;
  const call = (env, ...args) => spawnSync(process.execPath, args, { cwd: f.cwd, env, encoding: 'utf8' });
  const check = (env, host, role, ...args) => ok(call(env, agents, 'check', '--host', host, '--role', role, '--config', f.file, ...args));
  const product = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  for (const [engine, model, fromClaude, fromCodex] of [
    ['codex', 'gpt-fixture', 'codex-cli', 'codex-agent'],
    ['claude', 'claude-fixture', 'claude-cli', 'claude-cli'],
    ['antigravity', 'gemini-4-neon-high', 'agy-cli', 'agy-cli'],
  ]) {
    const choice = { engine, model, effort: 'high' };
    write(f.file, { ...product, models: { roles: { scout: choice, 'idea-helper': choice, 'second-voice': choice, 'stage-research': choice } } });
    for (const role of ['scout', 'idea-helper', 'second-voice']) {
      const { mode: one, agentParams: oneParams, ...left } = check(claude, 'claude-code', role, '--kind', 'code');
      const { mode: two, agentParams: twoParams, ...right } = check(codex, 'codex', role, '--kind', 'code');
      assert.deepEqual(right, left, role);
      assert.deepEqual([one, two], [fromClaude, role === 'second-voice' ? fromClaude : fromCodex], role);
      assert.deepEqual(oneParams, undefined, role);
      assert.deepEqual(twoParams, two === 'codex-agent' ? { model, effort: 'high' } : undefined, role);
    }
    assert.equal(check(codex, 'codex', 'stage-research').mode, 'workbench-session');
    const stage = env => ok(call(env, agents, 'stage', '--role', 'stage-research', '--config', f.file, '--project', record.url,
      '--title', 'Demo', '--lead', 'orchestrator', '--open-target', 'other', '--open-model', 'other'));
    assert.ok(stage(claude).spawnAgent);
    assert.deepEqual(stage(codex), stage(claude));
  }
  // The answer names the models of this chat, whatever CLAUDECODE it inherited.
  write(f.file, product);
  const profiles = write(path.join(f.env.HOME, 'model-profiles.json'), {});
  fs.rmSync(profiles);
  const show = (env, marker, ...args) => {
    const out = call({ ...env, CLAUDECODE: marker, MONO_MODEL_PROFILES_FILE: profiles }, path.join(pack, 'scripts/model-profiles.mjs'), ...args, '--config', f.file);
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };
  show(claude, '1', 'set', '--role', 'scout', '--effort', 'high');
  const { scout } = packDefaults().models.roles;
  for (const marker of ['', '1']) {
    assert.match(show(codex, marker, 'show'), new RegExp(`: ${scout.gpt.model}, глубина high`));
    assert.match(show(claude, marker, 'show'), new RegExp(`: ${scout.claude.model}, глубина high`));
  }
});

test('MONO-1228: an Antigravity lead, in Workbench and outside it, gets the models a Claude lead gets', async t => {
  const { agentRoute, launchView } = await import('./agent-launch.mjs');
  const defaults = packDefaults().models.roles;
  for (const [place, terminal, comms] of [['workbench'], ['cli', 'ghostty', ['/Users/operator/.local/bin/agy', '/bin/zsh']],
    ['legacy', '', ['language_server', '/Applications/Antigravity.app/Contents/MacOS/Antigravity']]]) {
    const outside = place !== 'workbench';
    const f = agyFixture(t, { outside });
    if (outside) Object.assign(f.env, { TERM_PROGRAM: terminal, NODE_OPTIONS: '--import=' + pathToFileURL(chainStub(f.home, comms)).href });
    const script = (name, ...args) => f.run([path.join(f.agyPack, 'scripts', name), ...args]);
    const check = (role, ...args) => ok(script('agent-launch.mjs', 'check', '--host', 'antigravity', '--role', role, '--config', f.file, ...args));
    const stage = () => ok(script('agent-launch.mjs', 'stage', '--role', 'stage-research', '--config', f.file, '--project', record.url,
      '--title', 'Demo', '--lead', 'orchestrator', '--open-target', 'other', '--open-model', 'other'));

    // Entry and state need no Claude session: the fixture has no ~/.claude at all.
    assert.equal(script('workbench.mjs', 'host').stdout.trim(), place);
    const { product, root } = ok(script('workbench.mjs', 'product'));
    assert.deepEqual([product, root], ['demo', f.root]);

    const config = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    const save = roles => write(f.file, { ...config, models: { roles } });
    for (const [engine, model, mode] of [['codex', 'gpt-fixture', 'codex-cli'], ['claude', 'claude-fixture', 'claude-cli'],
      ['claude', 'sonnet', 'claude-cli'], ['antigravity', 'gemini-4-neon-high', 'agy-cli']]) {
      const choice = { engine, model, effort: 'high' };
      save(Object.fromEntries(['scout', 'idea-helper', 'second-voice', 'stage-research'].map(role => [role, choice])));
      for (const role of ['scout', 'idea-helper', 'second-voice', 'stage-research']) {
        const { mode: started, role: _role, ...route } = check(role, '--kind', 'code');
        assert.deepEqual(route, agentRoute({ role, host: 'claude-code', file: f.file }), `${role} ${model}`);
        assert.equal(started, role === 'stage-research' && !outside ? 'workbench-session' : mode, `${role} ${model}`);
      }
      const { engine: opened, model: named, spawnAgent } = stage();
      assert.deepEqual([opened, named, Boolean(spawnAgent)], [engine, model, true]);
      const roles = ['qa', 'code-review', 'code-review-checker', 'worker-default', 'worker-complex'];
      save(Object.fromEntries(roles.map(role => [role, choice])));
      for (const role of roles) {
        const view = host => launchView({ role, host, file: f.file, workbench: !outside });
        const { route, problem } = await view('antigravity');
        assert.deepEqual(route, (await view('claude-code')).route, `${role} ${model}`);
        if (role === 'qa') assert.equal(problem, null, model);
      }
      if (outside) assert.equal(check('qa').mode, mode);
    }
    // An old config names a model without its program: it still runs where a Claude lead runs it.
    for (const model of ['opus', 'haiku', 'fable', 'sonnet', 'claude-fixture']) for (const role of ['scout', 'idea-helper']) {
      save({ [role]: { model } });
      const { mode, role: _role, ...route } = check(role, '--kind', 'code');
      assert.deepEqual(route, agentRoute({ role, host: 'claude-code', file: f.file }), `${role} ${model}`);
      assert.equal(mode, 'claude-cli', `${role} ${model}`);
    }
    // Without a choice helpers follow the chat, the second voice takes another family, the rest is the pack's.
    write(f.file, config);
    for (const [role, family] of [['scout', 'antigravity'], ['idea-helper', 'antigravity'], ['second-voice', 'gpt'], ['stage-research', 'claude']])
      assert.equal(check(role, '--kind', 'code').model, defaults[role][family].model, role);
    // Settings recognize the chat by itself, whatever CLAUDECODE it inherited.
    Object.assign(f.env, { CLAUDECODE: '1', MONO_MODEL_PROFILES_FILE: path.join(f.home, 'model-profiles.json') });
    const shown = script('model-profiles.mjs', 'set', '--role', 'scout', '--effort', 'high', '--config', f.file);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, new RegExp(`: ${defaults.scout.antigravity.model}, глубина high`));
    const host = f.run(['--input-type=module', '-e', `import { chatHost } from ${JSON.stringify(pathToFileURL(path.join(f.agyPack, 'scripts/workbench-host.mjs')).href)}; console.log(chatHost());`]);
    assert.equal(host.stdout.trim(), 'antigravity', host.stderr);
  }
});

test('new private chats select the pinned clone, reject a neighboring project, and return to the first product', t => {
  const original = fixture(t, 'claude');
  const isolated = original.env.HOME;
  const work = fs.readFileSync(original.pointer);
  const personal = path.join(isolated, '.claude/settings.json');
  write(personal, { ...JSON.parse(fs.readFileSync(personal)), custom: 'unchanged' });
  const savedSettings = fs.readFileSync(personal);
  ok(original.launch());
  const rows = [1, 2].map(index => {
    const dir = path.join(original.env.HOME, 'owner' + index, 'app');
    write(path.join(dir, CONFIG_FILE), { projectName: 'demo-' + index, linearTeam: 'Cloud House' });
    return fixtureProduct(dir, 'demo-' + index, index);
  });
  // A shared team still has two distinct repositories and probe targets.
  Object.assign(rows[1], { teamId: rows[0].teamId, workspace: rows[0].workspace });
  rows[1].probe.project = 'P-Q-24';
  const clone = path.join(original.env.HOME, 'another', 'app');
  const git = (...args) => {
    const out = spawnSync('git', args, { env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
  };
  git('clone', '-q', rows[0].productRoot, clone);
  git('-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:sample-1/app.git');
  rows[0].copies = [clone];
  const registry = write(path.join(original.env.HOME, 'probe.json'), rows);
  assert.throws(() => registrations(registry), /targets/);
  const scoped = rows.map(row => ({ ...row, targets: { projectIds: [row.probe.projectId], standaloneIssueIds: [], initiativeIds: [] } }));
  assert.equal(registrations(write(registry, scoped)).length, 2);
  assert.equal(registrations(write(registry, [{ ...rows[0], teamId: other }, rows[1]])).length, 2);
  assert.equal(registrations(write(registry, [{ ...scoped[0], teamKey: 'REN' }, scoped[1]])).length, 2);
  for (const targets of [{ ...scoped[0].targets, projectIds: [rows[1].probe.projectId] },
    { ...scoped[0].targets, standaloneIssueIds: [rows[1].probe.projectId] }, { projectIds: [] }]) {
    assert.throws(() => registrations(write(registry, [{ ...scoped[0], targets }, scoped[1]])), /целей|занята/);
  }
  write(registry, rows);
  const ready = {
    mode: 'work',
    products: registrations(write(registry, scoped)).map(binding => ({
      binding,
      profiles: { claude: 'a'.repeat(64) },
    })),
  };
  write(registry, rows);
  const fresh = (source, name) => {
    const dir = path.join(isolated, 'new-worktrees', name);
    git('-C', source, 'worktree', 'add', '-q', '--detach', dir, 'HEAD');
    write(path.join(dir, CONFIG_FILE), { projectName: 'other', linearTeam: 'Other' });
    return dir;
  };
  const trees = [rows[0].productRoot, clone].flatMap((source, i) => [fresh(source, i + '-a'), fresh(source, i + '-b')]);
  assert.equal(selectProduct(ready, clone).binding.product, 'demo-1');
  for (const tree of trees) assert.equal(selectProduct(ready, tree).binding.product, 'demo-1');
  assert.equal(selectProduct(ready, rows[1].productRoot).binding.product, 'demo-2');
  const foreign = path.join(isolated, 'foreign');
  git('clone', '-q', rows[0].productRoot, foreign);
  git('-C', foreign, 'remote', 'set-url', 'origin', 'git@github.com:sample-1/app.git');
  assert.throws(() => selectProduct(ready, fresh(foreign, 'foreign')), /регистрац/);
  const forged = path.join(isolated, 'forged');
  write(path.join(forged, '.git'), fs.readFileSync(path.join(trees[0], '.git'), 'utf8'));
  assert.throws(() => selectProduct(ready, forged), /обратной/);
  assert.deepEqual(fs.readFileSync(original.pointer), work);
  assert.deepEqual(fs.readFileSync(personal), savedSettings);
  ok(original.launch());
  // MONO-1121: macOS APFS reboots reassign st_dev; stale dev/ino in ready.json must keep working
  // for both registered checkouts and worktrees while a clone with a wrong origin is still rejected.
  const staleReady = structuredClone(ready);
  for (const row of staleReady.products) {
    for (const copy of row.binding.checkouts) {
      copy.dev = '99999999';
      copy.ino = '88888888';
      copy.git.dev = '99999999';
      copy.common.dev = '99999999';
    }
  }
  assert.equal(selectProduct(staleReady, clone).binding.product, rows[0].product);
  assert.equal(selectProduct(staleReady, trees[2]).binding.product, rows[0].product);
  const replaced = clone + '-old';
  fs.renameSync(clone, replaced);
  git('clone', '-q', rows[0].productRoot, clone);
  git('-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:other/wrong.git');
  assert.throws(() => selectProduct(ready, clone), /не подтверждена копия/);
  for (const change of [{ copies: [rows[1].productRoot] }, { teamId: 'not-a-uuid' }, { workspace: 'other-space' }, { product: rows[1].product },
    { repository: 'wrong/app' }, { anchor: rows[1].anchor }, { probe: rows[1].probe, teamKey: 'B' }, { probe: null }]) {
    write(registry, [{ ...rows[0], ...change }, rows[1]]);
    assert.throws(() => registrations(registry));
  }
});

test('Workbench preserves second voice and rejects scout host overrides, foreign QA pins, repository and dispatch before writes', t => {
  const f = fixture(t, 'claude');
  const agents = path.join(pack, 'scripts/agent-launch.mjs');
  const command = (script, ...args) => f.run([path.join(pack, 'scripts/orchestrator', script + '.mjs'), ...args]);
  // A real catalog here failed verify 9/12 on CI without Codex ("Codex не установлен",
  // Actions 49228644217, job 151447074462). The synthetic catalog below keeps
  // the model and effort assertions. On 7e968f4e all 12 shards, including
  // job 151455765561, and validate (151455765691) passed in run 49231335417.
  const { model, effort } = packDefaults().models.roles['second-voice'].gpt;
  const catalog = { models: [{ slug: model, supported_reasoning_levels: [{ effort }] }] };
  f.env.CODEX_HOME = path.join(f.env.HOME, '.codex');
  f.env.MONO_MODEL_CATALOG_BIN = write(path.join(f.env.HOME, 'catalog'),
    '#!' + process.execPath + '\nconsole.log(JSON.stringify(' + JSON.stringify(catalog) + '));\n');
  fs.chmodSync(f.env.MONO_MODEL_CATALOG_BIN, 0o700);
  const voice = file => f.run([agents, 'check', '--host', 'claude-code', '--role', 'second-voice', '--config', file]);
  const link = path.join(f.cwd, 'alias');
  fs.mkdirSync(path.join(f.env.HOME, 'elsewhere/child'), { recursive: true });
  fs.symlinkSync(path.join(f.env.HOME, 'elsewhere/child'), link);
  const alias = link + '/../' + CONFIG_FILE;
  assert.equal(path.resolve(alias), f.file);
  refused(voice(alias), /настройки зарегистрированного/, 1);
  const selected = ok(voice(f.file));
  assert.deepEqual([selected.mode, selected.model, selected.effort], ['codex-cli', model, effort]);
  refused(voice(write(path.join(f.cwd, 'other.json'), {})), /demo.*second-voice/, 1);
  // Another program for a short helper is a process of that program, not a refusal.
  const product = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  for (const [engine, mode] of [['codex', 'codex-cli'], ['antigravity', 'agy-cli']]) {
    write(f.file, { ...product, models: { roles: { scout: { engine }, 'idea-helper': { engine }, 'second-voice': { engine } } } });
    for (const role of ['scout', 'idea-helper', 'second-voice'])
      assert.equal(ok(f.run([agents, 'check', '--host', 'claude-code', '--role', role, '--kind', 'code', '--config', f.file])).mode, mode);
  }
  write(f.file, product);
  for (const role of ['scout', 'second-voice', 'stage-research']) {
    const bypass = f.run([agents, 'check', '--host', 'codex', '--role', role, '--kind', 'linear', '--config', f.file]);
    assert.notEqual(bypass.status, 0, role);
    assert.match(bypass.stderr, /Workbench/);
  }
  const head = '1'.repeat(40);
  const sibling = path.join(path.dirname(f.root), 'sibling');
  const pins = dir => write(path.join(dir, 'dispatch/Q-1-a1/pins.json'), { product: 'demo', root: dir + '/',
    shipRepo: 'sample-0/app', liveRun: true, screenCheck: true });
  const file = pins(f.root);
  const saved = { issue: task.id, config: f.file, product_name: 'demo', root: f.root, attempt: 1,
    worktree: path.join(f.cwd, '.worktrees', task.id), pins: { file }, workbenchDispatch: digest('job prompt'),
    dispatchFile: write(path.join(path.dirname(file), 'dispatch.md'), 'job prompt') };
  write(path.join(path.dirname(file), 'spawn.json'), { ...saved, root: f.root + '/' });
  const verifySpawn = (request, resume = false) => f.run(['--input-type=module', '-e',
    'import { checkWorkerRequest } from ' + JSON.stringify(pathToFileURL(path.join(pack, 'scripts/orchestrator/launch.mjs')).href) + ';' +
    "import fs from 'node:fs'; const entry = { ...JSON.parse(fs.readFileSync(0)), sourceCommit: undefined };" +
    (resume ? "(await checkWorkerRequest({ root: entry.root, issue: entry.issue }, 'resume'))(entry)"
      : "await checkWorkerRequest(entry, 'spawn')")], request);
  const target = { issue: task.id, issueId: issue, projectId: project, project: record.id };
  const order = { binding: ok(f.run([wb, 'product'])).workbench, target, description: digest('job'), body: digest('job') };
  const snapshot = path.join(path.dirname(file), 'snapshot');
  const source = write(path.join(snapshot, 'issue-Q-1.md'), 'job');
  const length = f.parent.length;
  f.parent.push(delta([linear + 'RetrieveEntities']), use('worker-issue', linear + 'RetrieveEntities', reIssue(task.id)),
    answer('worker-issue', { entities: [{ ...taskEnt, description: 'job' }] }));
  f.sync();
  refused(verifySpawn(saved), /dispatch/, 1);
  refused(verifySpawn(saved, true), /retire/, 1);
  write(file, { ...JSON.parse(fs.readFileSync(file)), workbench: order, idea: { path: snapshot, projectId: project } });
  ok(verifySpawn({ ...saved, root: f.root + '/' }));
  ok(verifySpawn(saved, true));
  refused(verifySpawn({ ...saved, product_name: 'other' }, true), /другой запуск/, 1);
  refused(verifySpawn({ ...saved, config: alias }, true), /другой запуск/, 1);
  write(saved.dispatchFile, 'old prompt');
  refused(verifySpawn(saved), /dispatch.md/, 1);
  refused(verifySpawn(saved, true), /dispatch.md/, 1);
  write(saved.dispatchFile, 'job prompt');
  write(source, 'another job');
  refused(verifySpawn(saved), /не совпадает/, 1);
  write(source, 'job');
  refused(verifySpawn({ ...saved, attempt: 2 }), /другое поручение/, 1);
  refused(verifySpawn({ ...saved, worktree: sibling }), /другой запуск/, 1);
  const foreign = pins(sibling);
  const prior = fs.readdirSync(sibling, { recursive: true });
  for (const op of ['live-run', 'screen-check', 'screen-items'])
    refused(command('qa', op, '--pins', foreign, '--head', head), /папка попытки/, 1);
  refused(command('dispatch', '--root', sibling, '--issue', task.id, '--config', f.file), /состояние dispatch/, 1);
  refused(command('dispatch', '--root', f.root, '--issue', task.id, '--config', alias), /состояние dispatch/, 1);
  for (const name of ['spawn', 'resume']) {
    const request = data => command(name, '--request', write(path.join(f.env.HOME, 'request.json'), { issue: task.id, ...data }));
    refused(request({ root: sibling }), /состояние/, 1);
    refused(request({ root: f.root, config: alias }), /состояние/, 1);
    f.env.GIT_WORK_TREE = sibling;
    refused(request({ root: f.root }), /копия Git/, 1);
    delete f.env.GIT_WORK_TREE;
  }
  const retirement = command('retire', '--root', sibling, '--issue', task.id, '--attempt', '1', '--mode', 'retry', '--inner');
  assert.equal(retirement.status, 2);
  assert.match(retirement.stdout, /состояние retire/);
  assert.deepEqual(fs.readdirSync(sibling, { recursive: true }), prior);
  for (const gpt of ['launch-gpt', 'publish-gpt'])
    refused(command('qa', gpt, '--root', f.root, '--issue', task.id, '--head', head, '--config', f.file), /launch-claude/, 1);
  refused(command('qa', 'close-polish', '--root', f.root, '--config', f.file, '--issue', task.id,
    '--head', head, '--repo', 'another/app'), /состояние QA/, 1);
  const live = space => command('qa', 'live-run', '--pins', pins(f.root), '--head', head, '--outcome', 'passed',
    '--report', 'https://linear.app/' + space + '/issue/Q-1#comment-test');
  refused(live('other'), /пространство/, 1);
  ok(live('test-space'));
});

test('full dispatch, spawn and resume use the signed .old worker before changing state', async t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', undefined, { dispatch: true });
  const home = f.env.HOME;
  const snapshot = path.join(home, 'snapshot');
  const body = '# Fixture\n# Что сделать\nLaunch fixture.\n# Как проверить\nFixture only.\n# Ключевые контракты\nNo live model.\n# Готовность агента\nHITL\nРиск: standard\n';
  write(path.join(snapshot, 'issue-Q-1.md'), body);
  for (const name of ['project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshot, name), 'Fixture');
  ideaDispatchFixture(snapshot, task.id, input => {
    input.project.id = input.context.projectId = project;
    input.context.issueId = issue;
    input.records.comments[0].body = input.records.comments[0].body.replace(ideaProjectId, project);
  });
  f.parent.push(use('task', linear + 'RetrieveEntities', reIssue(task.id)), answer('task', { entities: [{ ...taskEnt, description: body }] }));
  f.sync();
  const bin = path.join(home, 'bin');
  const executable = (name, script) => fs.chmodSync(write(path.join(bin, name), '#!/bin/bash\n' + script + '\n'), 0o700);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: f.cwd, env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'test@example.invalid');
  git('add', CONFIG_FILE);
  git('commit', '-qm', 'Fixture');
  git('branch', '-M', 'main');
  // Keep the registered remote intact, but fetch only from the local fixture.
  executable('git', 'for arg do case "$arg" in fetch) exec /usr/bin/git fetch . +refs/heads/main:refs/remotes/origin/main;; ls-remote) exit 0;; esac; done\nexec /usr/bin/git "$@"');
  const lock = collectorLock(f.root, task.id, 1);
  // The detached collector remains visible to the next command's lock check.
  fs.chmodSync(write(path.join(bin, 'ps'), '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const lock = ${JSON.stringify(lock)};
if (!process.argv.includes('-axo')) console.log('fixture-start');
else {
  const pids = new Set([process.ppid]);
  if (fs.existsSync(lock)) {
    const { pid } = JSON.parse(fs.readFileSync(lock));
    try { process.kill(pid, 0); pids.add(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  for (const pid of pids) console.log(pid + ' 1 ' + pid + ' S ' + process.getuid() + ' fixture-start');
}
`), 0o700);
  executable('codex', 'echo \'{"type":"thread.started","thread_id":"fixture-thread"}\'');
  Object.assign(f.env, { PATH: bin + path.delimiter + f.env.PATH, GIT_ALLOW_PROTOCOL: 'file',
    MONO_CODEX_PROBE_BIN: path.join(import.meta.dirname, 'test-fixtures/fake-codex-linear.mjs'),
    MONO_LOGIN_PROBE_BIN: path.join(import.meta.dirname, 'test-fixtures/fake-login-probe.mjs') });
  writeWatcherFixture(f.root, f.env);
  write(path.join(f.root, 'control.json'), { state: 'active' });
  const registry = write(path.join(f.root, 'workers.json'), {});
  const command = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator', name + '.mjs'), ...args]);
  const extras = path.join(home, 'tmp');
  fs.mkdirSync(extras);
  const dispatch = () => command('dispatch', '--issue', task.id, '--config', f.file, '--root', f.root, '--snapshot', snapshot,
    '--worker-writable-roots', write(path.join(home, 'extras.json'), [extras]), '--skills-root', pack, ...f.before);
  try {
    const launched = ok(dispatch());
    assert.equal(launched.attempt, 1);
    assert.equal(launched.collector.status, 'running', launched.collector.reason);
    const before = fs.readFileSync(registry);
    const entry = JSON.parse(before)[task.id];
    assert.equal(entry.thread_id, 'fixture-thread');
    const request = write(path.join(home, 'resume.json'), { root: f.root, issue: task.id,
      resumeFile: write(path.join(home, 'resume.md'), 'Fixture resume') });
    const resume = () => command('resume', '--request', request);
    const continued = ok(resume());
    assert.equal(continued.collector.pid, launched.collector.pid);
    const resumed = JSON.parse(fs.readFileSync(registry))[task.id];
    assert.equal(resumed.thread_id, entry.thread_id);
    assert.equal(resumed.attempt, 1);
    assert.notEqual(resumed.pid, entry.pid);
  } finally {
    if (fs.existsSync(lock)) {
      const stopped = ok(command('collector', 'stop', '--issue', task.id, '--attempt', '1', '--root', f.root));
      assert.equal(stopped.status, 'stopping');
      const until = Date.now() + 60_000;
      while (Date.now() < until) {
        try { process.kill(stopped.pid, 0); }
        catch (error) { if (error.code === 'ESRCH') break; throw error; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.throws(() => process.kill(stopped.pid, 0), { code: 'ESRCH' });
      assert.equal(fs.existsSync(lock), false);
    }
  }
});

test('Workbench binds dispatch and QA refresh to the current issue even with a shared team key', t => {
  const f = fixture(t, 'claude', 'qa');
  // The fixture's HOME contains the protected snapshot. Only its dedicated
  // temporary directory belongs to the synthetic worker.
  f.env.TMPDIR = fs.mkdtempSync(path.join(f.env.HOME, 'tmp-'));
  const product = ok(f.run([wb, 'product']));
  const command = (script, ...args) => f.run([path.join(pack, 'scripts/orchestrator', script + '.mjs'), ...args]);
  const snapshot = path.join(f.env.HOME, 'snapshot');
  const description = 'Synthetic assignment';
  write(path.join(snapshot, 'approval.md'), 'approved');
  write(path.join(snapshot, 'issue-Q-1.md'), description);
  const context = (issueId, projectId) => write(path.join(snapshot, 'issue-context.json'), { issueId, issueKey: task.id, projectId });
  const dispatch = () => command('dispatch', '--root', f.root + '/', '--config', f.file,
    '--issue', task.id, '--snapshot', snapshot, ...f.before);
  context(other, project);
  refused(dispatch(), /снимок/, 1);
  context(issue, other);
  refused(dispatch(), /снимок/, 1);
  context(issue, project);
  f.env.GIT_DIR = path.join(f.cwd, '.git');
  refused(dispatch(), /копия Git/, 1);
  delete f.env.GIT_DIR;
  assert.match(dispatch().stderr, /prd\.md/); // the next required input, before any fetch
  const head = '1'.repeat(40);
  const refresh = (data, revision = 0) => command('qa', 'state-write', '--root', f.root + '/',
    '--file', write(path.join(snapshot, 'state.json'), data), '--expect', String(revision));
  const state = { workbench: product.workbench, tasks: { [task.id]: { issueId: issue, project, head } },
    projects: { [project]: { issues: [{ issue: task.id, head }] } } };
  const standalone = { workbench: product.workbench, tasks: { [task.id]: { issueId: issue, project: null, head } } };
  refused(refresh({ ...state, workbench: { ...product.workbench, workspace: 'other' } }), /состояние QA/, 1);
  refused(refresh({ ...state, projects: {} }), /составе проекта/, 1);
  assert.equal(fs.existsSync(path.join(f.root, 'qa/state.json')), false);
  assert.equal(ok(refresh(state)).revision, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).tasks[task.id], state.tasks[task.id]);
  assert.equal(ok(refresh(standalone, 1)).revision, 2);
});

test('registration refuses origin rewrites and grafts even when local origin and the directory are unchanged', t => {
  const f = fixture(t, 'claude');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', f.cwd, ...args], { env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const key = 'url.https://github.com/other/.insteadOf';
  git('config', key, 'https://github.com/sample-0/');
  assert.throws(() => selectProduct(f.ready, f.cwd), /копия/);
  git('config', '--unset', key);
  git('checkout', '--orphan', 'orphan');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'unrelated');
  write(path.join(f.cwd, '.git/info/grafts'), git('rev-parse', 'HEAD') + ' ' + f.binding.anchor + '\n');
  git('merge-base', '--is-ancestor', f.binding.anchor, 'HEAD');
  assert.throws(() => selectProduct(f.ready, f.cwd), /копия/);
});

test('Workbench validates the complete QA project build before saving expectations and opening a pass', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo',
    { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  const head = '1'.repeat(40), second = { ...task, id: 'Q-2', uuid: other };
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const workbench = ok(f.run([wb, 'product'])).workbench;
  const build = [{ issue: task.id, head }, { issue: second.id, head: '2'.repeat(40) }];
  const state = { workbench, tasks: { [task.id]: { issueId: issue, head, project } },
    projects: { [project]: { issues: build.map((item, i) => ({ ...item, labels: [], statusType: 'started',
      issueId: i ? other : issue })) } } };
  const expected = { ...qa.expected, workbench, project, issueId: issue, projectId: project, scope: 'project', build };
  const cmd = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name, '--root', f.root, ...args]);
  const args = ['--scope', 'project', '--issue', task.id, '--head', head];
  const publish = build => cmd('publish', ...args, '--part', 'expected', '--file',
    write(path.join(f.root, 'input.json'), { ...expected, build }));
  const launch = () => cmd('launch-claude', ...args, '--config', f.file, '--definition', f.definition('qa'),
    '--name', f.role.name, '--session-started', f.started, '--recording', 'cast', ...f.before);
  f.parent.push(use('closing', linear + 'RetrieveEntities', reIssue(task.id)), answer('closing', { entities: [taskEnt] }),
    use('member', linear + 'RetrieveEntities', reIssue(second.id)), answer('member', { entities: [{ ...taskEnt, id: other, identifier: second.id, url: 'https://linear.app/test-space/issue/' + second.id }] }));
  f.sync();
  ok(cmd('state-write', '--file', write(path.join(f.root, 'state.json'), state), '--expect', '0'));
  for (const bad of [[], [build[0]], [build[0], build[0]], [build[0], { ...build[1], issue: 'Q-9' }],
    [build[0], { ...build[1], head }]]) refused(publish(bad), /состав/, 1);
  const file = path.join(qa.dir, 'project-expected.json');
  assert.equal(fs.existsSync(file), false);
  ok(publish(build.toReversed()));
  const pathLaunch = path.join(qa.dir, 'project-launch.json');
  write(file, { ...expected, build: [build[0]] });
  refused(launch(), /состав/, 1);
  assert.equal(fs.existsSync(pathLaunch), false);
  ok(publish(build));
  ok(launch());
});

function moveMonoFolder(f) {
  const [old, next] = ['.mono-agent-workflow', '.mono'].map(name => path.join(f.env.HOME, name));
  fs.renameSync(old, next); fs.symlinkSync('.mono', old); f.restart();
}

test('MONO-1216: a QA session of its own opens, runs, reports and continues a pass in Claude Workbench', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const { workbench } = ok(f.run([wb, 'product']));
  const expected = { ...qa.expected, workbench, issueId: issue, projectId: project };
  const cmd = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), ...name.split(' '),
    '--root', f.root, '--issue', task.id, '--head', head, ...args]);
  const observed = effort => ['--config', f.file, '--family', 'claude', '--model', f.role.model, '--effort', effort];
  const session = observed(f.role.effort);
  const open = (...extra) => cmd('open', ...session, '--main-video', qa.mainVideo, ...extra);
  const file = path.join(qa.dir, 'task-expected.json'), launchFile = path.join(qa.dir, 'task-launch.json');
  // The assignment check of launch-claude: foreign expectations or another target open nothing.
  write(file, { ...expected, issueId: other, projectId: other });
  refused(open(), /QA/, 1);
  ok(cmd('publish', '--part', 'expected', '--file', write(path.join(f.root, 'input.json'), expected)));
  refused(open('--target', JSON.stringify({ issue: task.id, issueId: other, projectId: project })), /другая цель/, 1);
  const wrongEffort = cmd('open', ...observed('max'), '--main-video', qa.mainVideo);
  assert.equal(wrongEffort.status, 1);
  assert.match(wrongEffort.stderr, /усилие сессии не совпадает/);
  assert.equal(fs.existsSync(launchFile), false);
  const { launch, progress } = ok(open('--target', JSON.stringify({ issue: task.id, issueId: issue, projectId: project })));
  assert.equal(launch.agent, undefined);
  const id = ['--launch-id', launch.id];
  writeFixtureVideo(launch.mainVideo);
  ok(cmd('progress step', ...id, '--pass', String(progress.pass), '--item', qa.item.id, '--result', 'passed', '--evidence', launch.mainVideo));
  // A resumed session answers to the record of its own pass and to the same assignment.
  assert.equal(ok(cmd('check-owner', ...id, ...session)).launch.id, launch.id);
  // MONO-1252: ~/.mono-agent-workflow becomes ~/.mono in the middle of the pass, which then goes on to its confirmation.
  moveMonoFolder(f);
  assert.equal(ok(cmd('check-owner', ...id, ...session)).launch.id, launch.id);
  write(file, { ...expected, issueId: other, projectId: other });
  refused(cmd('check-owner', ...id, ...session), /QA/, 1);
  write(file, expected);
  const report = fixtureReport({ ...qa, mainVideo: launch.mainVideo }, { launch, progress });
  ok(cmd('publish', ...id, '--part', 'report', '--file', write(path.join(f.root, 'report.json'), report)));
  assert.equal(ok(cmd('progress settle', ...id, '--config', f.file, '--ship-report', qa.shipReport)).action, 'closed');
  const body = cmd('publication-body', ...id);
  assert.equal(body.status, 0, body.stderr);
  const attachment = path.join(f.root, 'downloaded.mp4');
  fs.copyFileSync(launch.mainVideo, attachment);
  assert.equal(ok(cmd('confirm-publication', ...id, '--comment-id', 'c1', '--body-file', write(path.join(f.root, 'body.md'), body.stdout),
    '--attachment-id', 'v1', '--downloaded-file', attachment)).commentId, 'c1');
  assert.equal(ok(open('--session', f.registration.sessionId)).launch.session, f.registration.sessionId);
});

test('MONO-1240: Workbench confirms a QA report returned by a plain final message or by SubagentHandback', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const { workbench } = ok(f.run([wb, 'product']));
  write(path.join(qa.dir, 'task-expected.json'), { ...qa.expected, workbench, issueId: issue, projectId: project });
  const opened = openQaPass({ ...qa, family: 'claude', agent: 'mono:qa', model: f.role.model, effort: f.role.effort, recordingExtension: 'mp4',
    workbench: { root: f.root, session, order: { target: { issue: task.id, issueId: issue, projectId: project } } } });
  const { launch } = opened;
  writeFixtureVideo(launch.mainVideo);
  const report = fixtureReport({ ...qa, mainVideo: launch.mainVideo }, opened);
  publishPassFile({ ...qa, part: 'report', value: report });
  assert.equal(settlePass(qa).action, 'closed');

  const says = (content, stop) => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model, content,
    ...(stop === undefined ? {} : { stop_reason: stop }) } });
  const fenced = value => '`````json\n' + JSON.stringify(value) + '\n`````';
  const text = (body, stop = 'end_turn') => says([{ type: 'text', text: body }], stop);
  const check = original(['mono-qa check: ' + launch.id, 'mono-qa video: ' + launch.mainVideo, 'Выполни mono:qa.'].join('\n'));
  const start = [original('mono-qa launch: ' + launch.id), check, use('look', 'Read'), answer('look', { ok: true })];
  const final = text('Проверка пройдена.\n\n' + fenced(report));
  const handback = (id, input = { summary: 'ok' }) => use(id, 'SubagentHandback', input);
  const delivered = id => answer(id, { delivered: true });
  const publication = original(qaPublicationTask(launch));
  const incomplete = 'журнал не охватывает проверку', differs = 'отчёт помощника и сохранённый различаются';
  const other = { ...report, certificate: report.certificate.replace('"passed"', '"failed"') };
  assert.notDeepEqual(other, report);
  const cases = [
    ['plain final message', [final]],
    ['plain final message after thinking', [says([{ type: 'thinking', thinking: '' }], 'end_turn'), final]],
    ['plain final message, then the publication task', [final, publication, text('Опубликовал.')]],
    ['pause, continuation, plain final message', [text('Пауза.'), original('Продолжи.'), final]],
    ['report, then a receipted handback', [text(fenced(report), null), handback('h'), delivered('h')]],
    ['handback carrying the report', [handback('h', { message: fenced(report) }), delivered('h')]],
    ['handback, then the publication task', [final, handback('h'), delivered('h'), publication, text('Опубликовал.')]],
    ['no stop reason and no handback', [text(fenced(report), null)], incomplete],
    ['stop reason absent and no handback', [says([{ type: 'text', text: fenced(report) }])], incomplete],
    ['no stop reason, then the publication task', [text(fenced(report), null), publication], incomplete],
    ['message cut off', [text(fenced(report), 'max_tokens')], incomplete],
    ['tool call in the reporting message', [says([{ type: 'text', text: fenced(report) }, use('more', 'Read')], 'end_turn')], incomplete],
    ['work after the report', [final, use('more', 'Read'), answer('more', { ok: true })], differs],
    ['words after the report', [final, text('Дополнение.')], differs],
    ['handback refused', [final, handback('h'), answer('h', { delivered: false })], incomplete],
    ['handback failed', [final, handback('h'), { ...delivered('h'), is_error: true }], incomplete],
    ['handback unanswered', [final, handback('h')], incomplete],
    ['refused handback, then a plain report', [handback('h', { message: fenced(report) }), answer('h', { delivered: false }), final], incomplete],
    ['changed report', [text(fenced(other))], differs],
    ['report of another launch', [text(fenced({ ...report, launchId: other.launchId.replace(/^./, c => c === '0' ? '1' : '0') }))], differs],
    ['two reports', [text(fenced(report) + '\n\n' + fenced(report))], differs],
    ['pause instead of a report', [text('Пауза.')], incomplete],
    ['new check after the report', [final, check], incomplete],
    ['new check after the publication', [final, publication, text('Опубликовал.'), check], incomplete],
    ['other instruction after the report', [final, original('Проверь ещё раз.')], incomplete],
    ['report of another agent', [{ ...final, agentId: 'a2' }], /другому помощнику/],
    ['report of another session', [{ ...final, sessionId: other.launchId }], /не подтвердила модель/],
  ];
  f.parent.push(f.call);
  f.sync();
  const log = f.base(f.agent) + '.jsonl';
  // logs() writes the session and the agent of this pass; a foreign row keeps its own.
  const journal = rows => f.logs([...start, ...rows], f.agent);
  const script = write(path.join(f.root, 'cases.mjs'), `import fs from 'node:fs';
import { verifyClaudeQaPassLog } from ${JSON.stringify(pathToFileURL(path.join(pack, 'scripts/qa-claude-verification.mjs')).href)};
const { log, agent, launch, report, journals } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
console.log(JSON.stringify(journals.map(text => { fs.writeFileSync(log, text); return verifyClaudeQaPassLog(log, agent, launch, report); })));`);
  const results = ok(f.run([script, write(path.join(f.root, 'cases.json'),
    { log, agent: f.agent, launch, report, journals: cases.map(([, rows]) => journal(rows)) })]));
  assert.deepEqual(cases.map(([name, , reason], i) => [name, reason?.test?.(results[i].reason) ? reason : results[i].reason ?? null]),
    cases.map(([name, , reason]) => [name, reason ?? null]));

  // The command the orchestrator runs next takes the same journal.
  write(log, journal([final]));
  const cli = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name,
    '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', launch.id, ...args]);
  const begin = () => cli('publication-claude-begin', '--agent-id', f.agent, '--log', log);
  const turn = ok(begin());
  assert.ok(turn.prompt.startsWith(qaPublicationTask(launch)));
  ok(cli('publication-claude-end', '--token', turn.token));
  write(log, journal([final, original(turn.prompt), text('Linear не ответил.')]));
  moveMonoFolder(f); // MONO-1252: the second turn finds the saved video in the renamed folder.
  assert.equal(ok(begin()).turn, 2);
});

test('MONO-1240: a record behind a symbolic link is refused with that reason', t => {
  const f = fixture(t, 'claude');
  // An input file handed over through a linked folder, as /tmp is on macOS.
  const inputs = path.join(f.root, 'inputs'), linked = path.join(f.root, 'linked');
  write(path.join(inputs, 'expected.json'), {});
  fs.symlinkSync(inputs, linked);
  const publish = folder => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root, '--issue', task.id,
    '--head', '1'.repeat(40), '--part', 'expected', '--file', path.join(folder, 'expected.json')]);
  refused(publish(linked), /символическую ссылку.*настоящий путь/, 1);
  assert.doesNotMatch(publish(inputs).stderr, /символическую ссылку/);
  const folder = path.dirname(f.pointer), real = folder + '-real';
  fs.renameSync(folder, real);
  fs.symlinkSync(real, folder);
  refused(f.run([wb, 'product']), /символическую ссылку.*настоящий путь/, 1);
  fs.unlinkSync(folder);
  fs.mkdirSync(folder);
  fs.symlinkSync(path.join(real, 'ready.json'), f.pointer);
  refused(f.run([wb, 'product']), /символическую ссылку.*настоящий путь/, 1);
});

test('MONO-1224: a Codex QA session in Workbench runs its GPT pass from open to a confirmed publication beside a Claude record', t => {
  const f = fixture(t, 'claude-second', 'qa', 'work', false, 'demo', { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  // As installed: Codex runs its own release, which packRoots does not list. The Claude record of the folder stays.
  const thread = '019a0000-0000-7000-8000-000000000001';
  f.installed(f.pointer, { ...f.ready, packRoot: depot, packRoots: { claude: depot, 'claude-second': depot } });
  delete f.env.CLAUDE_SESSION_ID;
  Object.assign(f.env, { CODEX_THREAD_ID: thread,
    NODE_OPTIONS: '--import=' + pathToFileURL(agyWorkerProcessStub(f.env.HOME, { comm: codexApp, file: 'codex-process.mjs' })).href });
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const attempt = roles => write(path.join(f.root, 'workers.json'), { [task.id]: { risk: 'risky', modelRoutes: { personalRoles: { qa: roles } } } });
  // The product itself selects GPT; the record of the attempt names the exact model.
  write(f.file, { ...JSON.parse(fs.readFileSync(f.file)), models: { roles: { qa: { engine: 'codex', model: 'gpt-product', effort: 'high' } } } });
  attempt({ engine: 'codex', model: 'gpt-fixture', effort: 'high' });
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(f.run([path.join(pack, 'scripts/workbench-install.mjs')]).stdout.trim(), pack);
  const { workbench } = ok(f.run([wb, 'product']));
  const expected = { ...qa.expected, workbench, issueId: issue, projectId: project };
  const cmd = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), ...name.split(' '),
    '--root', f.root, '--issue', task.id, '--head', head, ...args]);
  const observed = (effort = 'high', model = 'gpt-fixture') => ['--config', f.file, '--family', 'gpt', '--model', model, '--effort', effort];
  const target = (issueId = issue) => ['--session', thread, '--target', JSON.stringify({ issue: task.id, issueId, projectId: project })];
  const open = (session = observed(), to = target()) => cmd('open', ...session, ...to, '--main-video', qa.mainVideo);
  const file = path.join(qa.dir, 'task-expected.json'), launchFile = path.join(qa.dir, 'task-launch.json');
  const publish = value => cmd('publish', '--session', thread, '--part', 'expected', '--file', write(path.join(f.root, 'input.json'), value));

  // The assignment check of launch-claude: another task, target, commit, model or effort opens nothing.
  refused(publish({ ...expected, issueId: other, projectId: other }), /QA/, 1);
  write(file, { ...expected, issueId: other, projectId: other });
  refused(open(), /QA/, 1);
  write(file, { ...expected, head: '3'.repeat(40) });
  refused(open(), /QA/, 1);
  ok(publish(expected));
  refused(open(undefined, target(other)), /другая цель/, 1);
  refused(open(undefined, ['--session', thread, '--target', JSON.stringify({ issue: 'Q-2', issueId: issue, projectId: project })]), /другая цель/, 1);
  for (const [session, reason] of [[observed('max'), /усилие сессии не совпадает/], [observed('high', 'gpt-product'), /модель сессии не совпадает/]]) {
    const wrong = open(session);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, reason);
  }
  assert.equal(fs.existsSync(launchFile), false);

  const { launch, progress } = ok(open());
  assert.deepEqual([launch.family, launch.model, launch.effort, launch.session, launch.agent, launch.workbench],
    ['gpt', 'gpt-fixture', 'high', thread, undefined, undefined]);
  const id = ['--launch-id', launch.id];
  writeFixtureVideo(launch.mainVideo);
  const step = () => cmd('progress step', ...id, '--pass', String(progress.pass), '--item', qa.item.id, '--result', 'passed', '--evidence', launch.mainVideo);
  ok(step());
  // Interrupted, then continued after the settings moved QA to another model: the pass answers to its own record.
  ok(cmd('progress pause', ...id, '--pass', String(progress.pass), '--reason', 'limit'));
  attempt({ engine: 'claude', model: f.role.model, effort: f.role.effort });
  assert.equal(ok(cmd('check-owner', ...id, ...observed(), ...target())).launch.id, launch.id);
  refused(cmd('check-owner', ...id, ...observed(), ...target(other)), /другая цель/, 1);
  const resumed = ok(cmd('progress start', ...id, '--config', f.file));
  assert.deepEqual([resumed.action, resumed.pass], ['resume', progress.pass]);

  const report = fixtureReport({ ...qa, mainVideo: launch.mainVideo }, { launch, progress });
  ok(cmd('publish', ...id, '--part', 'report', '--file', write(path.join(f.root, 'report.json'), report)));
  assert.equal(ok(cmd('progress settle', ...id, '--config', f.file, '--ship-report', qa.shipReport)).action, 'closed');
  const body = cmd('publication-body', ...id);
  assert.equal(body.status, 0, body.stderr);
  const attachment = path.join(f.root, 'downloaded.mp4');
  fs.copyFileSync(launch.mainVideo, attachment);
  const confirm = text => cmd('confirm-publication', ...id, '--comment-id', 'c1', '--body-file', write(path.join(f.root, 'body.md'), text),
    '--attachment-id', 'v1', '--downloaded-file', attachment);
  assert.equal(confirm(body.stdout.replace(head, '3'.repeat(40))).status, 1);
  assert.equal(ok(confirm(body.stdout)).commentId, 'c1');
  assert.deepEqual([JSON.parse(fs.readFileSync(launchFile)).id, JSON.parse(fs.readFileSync(path.join(qa.dir, 'task-publication.json'))).launchId],
    [launch.id, launch.id]);
  const gate = ok(cmd('prepare', '--config', f.file, '--ship-report', qa.shipReport));
  assert.deepEqual([gate.state, gate.lists.passed.map(item => item.item), gate.lists.holding], ['passed', [qa.item.id], []]);
});

test('MONO-1226: an Antigravity QA session in Workbench runs its pass from open to a confirmed publication', t => {
  const f = agyFixture(t, { targets: { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] } });
  const tools = path.join(f.home, 'tools');
  writeVideoTools(tools);
  f.env.PATH = tools + path.delimiter + (f.env.PATH ?? '');
  assert.equal(fs.existsSync(path.join(f.home, '.claude')), false);
  const agyWb = path.join(f.agyPack, 'scripts/workbench.mjs');
  const agyQa = path.join(f.agyPack, 'scripts/orchestrator/qa.mjs');
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const agyModel = packDefaults().models.roles.qa.antigravity.model;
  const attempt = roles => write(path.join(f.root, 'workers.json'), { [task.id]: { risk: 'risky', modelRoutes: { personalRoles: { qa: roles } } } });
  write(f.file, { ...JSON.parse(fs.readFileSync(f.file)), models: { roles: { qa: { engine: 'antigravity', model: agyModel, effort: 'high' } } } });
  attempt({ engine: 'antigravity', model: 'gemini-fixture', effort: 'high' });
  const { workbench } = ok(f.run([agyWb, 'product']));
  const expected = { ...qa.expected, workbench, issueId: issue, projectId: project };
  const cmd = (name, ...args) => f.run([agyQa, ...name.split(' '), '--root', f.root, '--issue', task.id, '--head', head, ...args]);
  const target = (issueId = issue, key = task.id) => ['--session', session, '--target', JSON.stringify({ issue: key, issueId, projectId: project })];
  const open = (extra = [], to = target()) => cmd('open', '--config', f.file, '--family', 'antigravity', ...extra, ...to, '--main-video', qa.mainVideo);
  const launchFile = path.join(qa.dir, 'task-launch.json');
  const publish = value => cmd('publish', '--session', session, '--part', 'expected', '--file', write(path.join(f.root, 'input.json'), value));

  // Foreign issue / target / model / effort refuse before writing a launch.
  refused(publish({ ...expected, issueId: other, projectId: other }), /QA/, 1);
  ok(publish(expected));
  refused(open([], target(other)), /другая цель/, 1);
  refused(open([], target(issue, 'Q-2')), /другая цель/, 1);
  for (const [extra, reason] of [[['--model', agyModel], /модель сессии не совпадает/], [['--effort', 'low'], /усилие сессии не совпадает/]]) {
    const wrong = open(extra);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, reason);
  }
  assert.equal(fs.existsSync(launchFile), false);

  // Unconfirmed Workbench open succeeds and records modelConfirmed: false.
  const { launch, progress } = ok(open());
  assert.deepEqual([launch.family, launch.model, launch.effort, launch.modelConfirmed, launch.session, launch.agent],
    ['antigravity', 'gemini-fixture', 'high', false, session, undefined]);
  const id = ['--launch-id', launch.id];
  writeFixtureVideo(launch.mainVideo);
  ok(cmd('progress step', ...id, '--pass', String(progress.pass), '--item', qa.item.id, '--result', 'passed', '--evidence', launch.mainVideo));
  ok(cmd('progress pause', ...id, '--pass', String(progress.pass), '--reason', 'limit'));
  // Even after the attempt record moves QA away, resuming answers to the launch record.
  attempt({ engine: 'claude', model: packDefaults().models.roles.qa.claude.model, effort: 'high' });
  assert.equal(ok(cmd('check-owner', ...id, '--config', f.file, '--family', 'antigravity', ...target())).launch.id, launch.id);
  refused(cmd('check-owner', ...id, '--config', f.file, '--family', 'antigravity', ...target(other)), /другая цель/, 1);
  const resumed = ok(cmd('progress start', ...id, '--config', f.file));
  assert.deepEqual([resumed.action, resumed.pass], ['resume', progress.pass]);

  const report = fixtureReport({ ...qa, mainVideo: launch.mainVideo }, { launch, progress });
  ok(cmd('publish', ...id, '--part', 'report', '--file', write(path.join(f.root, 'report.json'), report)));
  assert.equal(ok(cmd('progress settle', ...id, '--config', f.file, '--ship-report', qa.shipReport)).action, 'closed');
  const body = cmd('publication-body', ...id);
  assert.equal(body.status, 0, body.stderr);
  assert.match(body.stdout, /^Проверка: выбрано gemini-fixture, усилие high, не подтверждено\.$/m);
  const attachment = path.join(f.root, 'downloaded.mp4');
  fs.copyFileSync(launch.mainVideo, attachment);
  assert.equal(ok(cmd('confirm-publication', ...id, '--comment-id', 'c1',
    '--body-file', write(path.join(f.root, 'body.md'), body.stdout),
    '--attachment-id', 'v1', '--downloaded-file', attachment)).commentId, 'c1');
  const gate = ok(cmd('prepare', '--config', f.file, '--ship-report', qa.shipReport));
  assert.deepEqual([gate.state, gate.lists.passed.map(item => item.item), gate.lists.holding], ['passed', [qa.item.id], []]);
});

test('MONO-860 Workbench rejects stale held member commit before state-write, publish and launch-claude', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo',
    { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  const head = '1'.repeat(40), oldHead = '2'.repeat(40), newHead = '3'.repeat(40);
  const second = { ...task, id: 'Q-2', uuid: other };
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '4'.repeat(40) });
  const workbench = ok(f.run([wb, 'product'])).workbench;
  const makeState = (taskHead, rowHead) => ({
    workbench,
    tasks: {
      [task.id]: { issueId: issue, head, project },
      [second.id]: { issueId: other, head: taskHead, project },
    },
    projects: {
      [project]: {
        heldIssues: [second.id, task.id],
        issues: [
          { issue: task.id, issueId: issue, head, labels: [], statusType: 'started', mergedAt: null },
          { issue: second.id, issueId: other, head: rowHead, labels: [], statusType: 'started', mergedAt: null },
        ],
      },
    },
  });
  const makeBuild = memberHead => [{ issue: task.id, head }, { issue: second.id, head: memberHead }];
  const cmd = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name, '--root', f.root, ...args]);
  const args = ['--scope', 'project', '--issue', task.id, '--head', head];
  const statePath = path.join(f.root, 'qa/state.json');
  const expectedPath = path.join(qa.dir, 'project-expected.json');
  const launchPath = path.join(qa.dir, 'project-launch.json');
  const progressPath = path.join(qa.dir, 'project-progress.json');
  const publish = build => cmd('publish', ...args, '--part', 'expected', '--file',
    write(path.join(f.root, 'input.json'), { ...qa.expected, workbench, project, issueId: issue, projectId: project, scope: 'project', build }));
  const launch = () => cmd('launch-claude', ...args, '--config', f.file, '--definition', f.definition('qa'),
    '--name', f.role.name, '--session-started', f.started, '--recording', 'cast', ...f.before);
  f.parent.push(use('closing', linear + 'RetrieveEntities', reIssue(task.id)), answer('closing', { entities: [taskEnt] }),
    use('member', linear + 'RetrieveEntities', reIssue(second.id)), answer('member', { entities: [{ ...taskEnt, id: other, identifier: second.id, url: 'https://linear.app/test-space/issue/' + second.id }] }));
  f.sync();

  // Initial synchronized state with an unstarted peer (head: null in both tasks and project rows) succeeds.
  ok(cmd('state-write', '--file', write(path.join(f.root, 'state-unstarted.json'), makeState(null, null)), '--expect', '0'));
  refused(cmd('state-write', '--file', write(path.join(f.root, 'state-null-mismatch.json'), makeState(newHead, null)), '--expect', '1'),
    /коммит/, 1);

  // Synchronized state with both commits set succeeds.
  ok(cmd('state-write', '--file', write(path.join(f.root, 'state.json'), makeState(oldHead, oldHead)), '--expect', '1'));
  const savedBefore = fs.readFileSync(statePath, 'utf8');

  // state-write refuses mismatched held member head without changing qa/state.json.
  refused(cmd('state-write', '--file', write(path.join(f.root, 'state-stale.json'), makeState(newHead, oldHead)), '--expect', '2'),
    /коммит/, 1);
  assert.equal(fs.readFileSync(statePath, 'utf8'), savedBefore);

  // If qa/state.json already holds a newer tasks['Q-2'].head than projects[project].issues,
  // publish refuses both the stale and the new build without writing project-expected.json.
  const staleState = write(statePath, { ...makeState(newHead, oldHead), revision: 2 });
  const staleStateBytes = fs.readFileSync(staleState, 'utf8');
  refused(publish(makeBuild(oldHead)), /коммит/, 1);
  refused(publish(makeBuild(newHead)), /коммит/, 1);
  assert.equal(fs.existsSync(expectedPath), false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), staleStateBytes);

  // launch-claude also refuses a previously saved stale expected.build without writing launch or progress files.
  const staleExpectedBytes = fs.readFileSync(
    write(expectedPath, { ...qa.expected, workbench, project, issueId: issue, projectId: project, scope: 'project', build: makeBuild(oldHead) }),
    'utf8');
  refused(launch(), /коммит/, 1);
  assert.equal(fs.existsSync(launchPath), false);
  assert.equal(fs.existsSync(progressPath), false);
  assert.equal(fs.readFileSync(expectedPath, 'utf8'), staleExpectedBytes);
  assert.equal(fs.readFileSync(statePath, 'utf8'), staleStateBytes);

  // Synchronizing both state entries and expected.build allows state-write, publish and launch-claude to pass.
  ok(cmd('state-write', '--file', write(path.join(f.root, 'state-synced.json'), makeState(newHead, newHead)), '--expect', '2'));
  refused(publish(makeBuild(oldHead)), /состав/, 1);
  assert.equal(fs.readFileSync(expectedPath, 'utf8'), staleExpectedBytes);
  ok(publish(makeBuild(newHead)));
  ok(launch());
  assert.equal(fs.existsSync(launchPath), true);
});

for (const [product, saved, name] of [['demo', 'demo', 'mono.config.json'], ['mono', 'mono-agent-workflow', 'mono-workflow.config.json']])
test(`Workbench retirement checks the actual legacy worker, saved plan and fallback paths under lock: ${saved}`, t => {
  const f = fixture(t, 'claude', 'handoff', 'work', false, product);
  const dir = path.join(f.root, 'dispatch/Q-1-a1');
  const worktree = path.join(f.cwd, '.worktrees', task.id);
  const file = write(path.join(dir, 'pins.json'), { worktree, product: saved, root: f.root, shipRepo: 'sample-0/app' });
  const entry = { stage: 'mono-deliver', issue: task.id, attempt: 1, product_name: saved, config: path.join(path.dirname(f.file), name),
    worktree, dispatchFile: path.join(dir, 'dispatch.md'), pins: { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') } };
  const registry = path.join(f.root, 'workers.json');
  f.env.WB_FIXTURE_RETIRE = '1';
  const retire = () => f.run([path.join(pack, 'scripts/orchestrator/retire.mjs'), '--root', f.root, '--issue', task.id,
    '--attempt', '1', '--mode', 'retry', '--inner']);
  const source = write(path.join(f.root, 'reports/Q-1-a1.json'), {});
  const wrong = { ...entry, config: path.join(f.root, 'other'), worktree: path.join(f.root, 'other') };
  const reject = () => {
    const result = retire();
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stdout, /другая попытка/);
    assert.ok(fs.existsSync(source));
  };
  write(registry, { [task.id]: wrong });
  reject();
  write(registry, { [task.id]: entry });
  const plan = { issue: task.id, attempt: 1, mode: 'retry', entry, verdict: { head: null, run: null, rolledBack: [] },
    stopped: [], left: [], moves: [] };
  const planFile = write(path.join(f.root, 'consumed/Q-1-a1/retire-plan.json'), { ...plan, entry: wrong });
  reject();
  write(planFile, { ...plan, moves: [{ from: source, to: path.join(f.root, 'other/Q-1-a1.json') }] });
  reject();
  write(planFile, { ...plan, moves: [{ from: source, to: path.join(f.root, 'consumed/Q-1-a1/retired/reports/Q-1-a1.json') }] });
  const result = retire();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry)), {});
});

test('MONO-862 Workbench retirement checks worktree Git ownership before reading fallback reports', t => {
  const f = fixture(t, 'claude');
  const worktree = path.join(f.cwd, '.worktrees', task.id);
  const registry = path.join(f.root, 'workers.json');
  f.env.WB_FIXTURE_RETIRE = '1';
  const git = (cwd, ...args) => {
    const out = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    return out.stdout.trim();
  };
  const prepareAttempt = attempt => {
    const dir = path.join(f.root, `dispatch/${task.id}-a${attempt}`);
    const file = write(path.join(dir, 'pins.json'), { worktree, product: 'demo', root: f.root, shipRepo: 'sample-0/app' });
    const entry = { stage: 'mono-deliver', issue: task.id, attempt, product_name: 'demo', config: f.file,
      worktree, dispatchFile: path.join(dir, 'dispatch.md'),
      pins: { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') } };
    write(registry, { [task.id]: entry });
    const report = write(path.join(f.root, `reports/${task.id}-a${attempt}.json`), { attempt });
    const run = () => f.run([path.join(pack, 'scripts/orchestrator/retire.mjs'), '--root', f.root, '--issue', task.id,
      '--attempt', String(attempt), '--mode', 'retry', '--inner']);
    return { entry, report, run };
  };

  // 1. Independent repository B placed at the same physical path as A's worktree: refused, B's fallback file untouched.
  const a1 = prepareAttempt(1);
  fixtureProduct(worktree, 'foreign', 1);
  const foreignFile = write(path.join(worktree, '.orchestrator', `${task.id}-a1.json`), { foreign: true });
  const assertRefused = (file, expected) => {
    const res = a1.run();
    assert.equal(res.status, 2, res.stderr + res.stdout);
    assert.match(res.stdout, /другая попытка/);
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
    assert.equal(fs.existsSync(a1.report), true);
    assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 1);
  };
  assertRefused(foreignFile, { foreign: true });

  // Crash-recovery plan replay referencing the replaced worktree is also refused before touching repo B.
  const planFile = write(path.join(f.root, `consumed/${task.id}-a1/retire-plan.json`), {
    issue: task.id, attempt: 1, mode: 'retry', entry: a1.entry, verdict: { head: null, run: null, rolledBack: [] },
    stopped: [], left: [], moves: [
      { from: foreignFile, to: path.join(f.root, `consumed/${task.id}-a1/retired/fallback/${task.id}-a1.json`),
        digest: createHash('sha256').update(fs.readFileSync(foreignFile)).digest('hex') },
    ],
  });
  assertRefused(foreignFile, { foreign: true });
  fs.rmSync(planFile, { force: true });

  // 2. Plain non-git directory at the worktree path: refused, file untouched.
  fs.rmSync(worktree, { recursive: true, force: true });
  const plainFile = write(path.join(worktree, '.orchestrator', `${task.id}-a1.json`), { plain: true });
  assertRefused(plainFile, { plain: true });

  // 3. Forged .git file pointing straight to repo A's .git or another worktree's admin dir: refused.
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ../../.git\n');
  assertRefused(plainFile, { plain: true });
  const sibling = path.join(f.cwd, '.worktrees', 'Q-2');
  git(f.cwd, 'worktree', 'add', '-q', '-b', 'mono/q-2', sibling);
  const siblingAdmin = fs.readFileSync(path.join(sibling, '.git'), 'utf8');
  fs.writeFileSync(path.join(worktree, '.git'), siblingAdmin);
  assertRefused(plainFile, { plain: true });
  git(f.cwd, 'worktree', 'remove', '--force', sibling);

  // 3b. Dangling symlink at worktree path is refused cleanly.
  fs.rmSync(worktree, { recursive: true, force: true });
  fs.symlinkSync(path.join(f.root, 'missing-target'), worktree);
  const danglingRes = a1.run();
  assert.equal(danglingRes.status, 2, danglingRes.stderr + danglingRes.stdout);
  assert.match(danglingRes.stdout, /другая попытка/);
  assert.equal(fs.existsSync(a1.report), true);
  fs.rmSync(worktree, { force: true });

  // 4. Genuine linked worktree of repo A: normal archiving from own worktree succeeds.
  git(f.cwd, 'worktree', 'add', '-q', '-b', 'mono/q-1', worktree);
  // Symlinked .orchestrator inside a genuine worktree is refused before moving target files.
  const externalFallback = write(path.join(f.root, 'outside-fallback', `${task.id}-a1.json`), { outside: true });
  fs.symlinkSync(path.dirname(externalFallback), path.join(worktree, '.orchestrator'));
  assertRefused(externalFallback, { outside: true });
  fs.rmSync(path.join(worktree, '.orchestrator'), { force: true });

  const ownFile = write(path.join(worktree, '.orchestrator', `${task.id}-a1.json`), { own: true });
  const ok1 = a1.run();
  assert.equal(ok1.status, 0, ok1.stderr + ok1.stdout);
  assert.equal(fs.existsSync(ownFile), false);
  assert.equal(fs.existsSync(a1.report), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a1/retired/fallback/${task.id}-a1.json`), 'utf8')), { own: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a1/retired/reports/${task.id}-a1.json`), 'utf8')), { attempt: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});

  // 5. Missing worktree folder: retirement succeeds cleanly without fallback moves.
  git(f.cwd, 'worktree', 'remove', '--force', worktree);
  assert.equal(fs.existsSync(worktree), false);
  const a2 = prepareAttempt(2);
  const ok2 = a2.run();
  assert.equal(ok2.status, 0, ok2.stderr + ok2.stdout);
  assert.equal(fs.existsSync(a2.report), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a2/retired/reports/${task.id}-a2.json`), 'utf8')), { attempt: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});
});

test('MONO-1264 Workbench retirement follows a symlink to the task own worktree and refuses foreign or other-task targets', t => {
  const f = fixture(t, 'claude');
  const worktreesDir = path.join(f.cwd, '.worktrees');
  const worktree = path.join(worktreesDir, task.id);
  const registry = path.join(f.root, 'workers.json');
  f.env.WB_FIXTURE_RETIRE = '1';
  const git = (cwd, ...args) => {
    const out = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    return out.stdout.trim();
  };
  const prepareAttempt = (attempt, { wt = worktree, cfg = f.file } = {}) => {
    const dir = path.join(f.root, `dispatch/${task.id}-a${attempt}`);
    const file = write(path.join(dir, 'pins.json'), { worktree: wt, product: 'demo', root: f.root, shipRepo: 'sample-0/app' });
    const entry = { stage: 'mono-deliver', issue: task.id, attempt, product_name: 'demo', config: cfg,
      worktree: wt, dispatchFile: path.join(dir, 'dispatch.md'),
      pins: { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') } };
    write(registry, { [task.id]: entry });
    const report = write(path.join(f.root, `reports/${task.id}-a${attempt}.json`), { attempt });
    const run = () => f.run([path.join(pack, 'scripts/orchestrator/retire.mjs'), '--root', f.root, '--issue', task.id,
      '--attempt', String(attempt), '--mode', 'retry', '--inner']);
    return { entry, report, run };
  };

  // 1. Symlinked .worktrees leading to the task's own linked worktree: retires cleanly (both present and already removed).
  const extWorktrees = path.join(f.root, 'ext-worktrees');
  fs.mkdirSync(extWorktrees, { recursive: true });
  fs.symlinkSync(extWorktrees, worktreesDir);
  git(f.cwd, 'worktree', 'add', '-q', '-b', 'mono/q-1-link', worktree);
  const ownFallback1 = write(path.join(worktree, '.orchestrator', `${task.id}-a1.json`), { own: 1 });
  const a1 = prepareAttempt(1);
  const ok1 = a1.run();
  assert.equal(ok1.status, 0, ok1.stderr + ok1.stdout);
  assert.equal(fs.existsSync(ownFallback1), false);
  assert.equal(fs.existsSync(a1.report), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a1/retired/fallback/${task.id}-a1.json`), 'utf8')), { own: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});

  // Absent worktree under symlinked .worktrees also retires cleanly.
  git(f.cwd, 'worktree', 'remove', '--force', worktree);
  const a2 = prepareAttempt(2);
  const ok2 = a2.run();
  assert.equal(ok2.status, 0, ok2.stderr + ok2.stdout);
  assert.equal(fs.existsSync(a2.report), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});

  // 2. Saved entry/pins referencing the task's own worktree through a symlinked repo path: retires cleanly.
  fs.rmSync(worktreesDir, { force: true });
  git(f.cwd, 'worktree', 'add', '-q', '-b', 'mono/q-1-real', worktree);
  const linkRepo = path.join(f.root, 'repo-link');
  fs.symlinkSync(f.cwd, linkRepo);
  const linkedWorktree = path.join(linkRepo, '.worktrees', task.id);
  const linkedOldConfig = path.join(linkRepo, '.agents', 'mono-workflow.config.json');
  const ownFallback3 = write(path.join(worktree, '.orchestrator', `${task.id}-a3.json`), { own: 3 });
  const a3 = prepareAttempt(3, { wt: linkedWorktree, cfg: linkedOldConfig });
  const ok3 = a3.run();
  assert.equal(ok3.status, 0, ok3.stderr + ok3.stdout);
  assert.equal(fs.existsSync(ownFallback3), false);
  assert.equal(fs.existsSync(a3.report), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a3/retired/fallback/${task.id}-a3.json`), 'utf8')), { own: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});

  // 2b. Crash-recovery retire-plan.json referencing the same symlinked own worktree also finishes cleanly.
  const ownFallback3b = write(path.join(worktree, '.orchestrator', `${task.id}-a8.json`), { own: 'replay' });
  const a8 = prepareAttempt(8, { wt: linkedWorktree, cfg: linkedOldConfig });
  write(path.join(f.root, `consumed/${task.id}-a8/retire-plan.json`), {
    issue: task.id, attempt: 8, mode: 'retry', entry: a8.entry, verdict: { head: null, run: null, rolledBack: [] },
    stopped: [], left: [], moves: [
      { from: path.join(linkedWorktree, '.orchestrator', `${task.id}-a8.json`),
        to: path.join(f.root, `consumed/${task.id}-a8/retired/fallback/${task.id}-a8.json`),
        digest: createHash('sha256').update(fs.readFileSync(ownFallback3b)).digest('hex') },
    ],
  });
  const ok8 = a8.run();
  assert.equal(ok8.status, 0, ok8.stderr + ok8.stdout);
  assert.equal(fs.existsSync(ownFallback3b), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, `consumed/${task.id}-a8/retired/fallback/${task.id}-a8.json`), 'utf8')), { own: 'replay' });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), {});

  // 3. Symlinked .worktrees pointing to a foreign directory: refused and foreign files remain untouched.
  git(f.cwd, 'worktree', 'remove', '--force', worktree);
  fs.rmSync(worktreesDir, { recursive: true, force: true });
  const foreignParent = path.join(f.root, 'foreign-parent');
  const foreignTarget = path.join(foreignParent, task.id);
  const foreignKeep = write(path.join(foreignTarget, 'keep.txt'), 'foreign-data');
  const foreignFallback = write(path.join(foreignTarget, '.orchestrator', `${task.id}-a4.json`), { foreign: true });
  fs.symlinkSync(foreignParent, worktreesDir);
  const a4 = prepareAttempt(4);
  let res = a4.run();
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.match(res.stdout, /другая попытка/);
  assert.equal(fs.readFileSync(foreignKeep, 'utf8'), 'foreign-data');
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignFallback, 'utf8')), { foreign: true });
  assert.equal(fs.existsSync(a4.report), true);
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 4);

  // 4. Symlink at .worktrees/Q-1 pointing to another task's worktree (Q-2): refused and Q-2 remains untouched.
  fs.rmSync(worktreesDir, { force: true });
  const otherTask = path.join(worktreesDir, 'Q-2');
  git(f.cwd, 'worktree', 'add', '-q', '-b', 'mono/q-2-keep', otherTask);
  const otherKeep = write(path.join(otherTask, 'work.txt'), 'q2-work');
  const otherFallback = write(path.join(otherTask, '.orchestrator', `${task.id}-a4.json`), { other: 'Q-2' });
  fs.symlinkSync(otherTask, worktree);
  res = a4.run();
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.match(res.stdout, /другая попытка/);
  assert.equal(fs.readFileSync(otherKeep, 'utf8'), 'q2-work');
  assert.deepEqual(JSON.parse(fs.readFileSync(otherFallback, 'utf8')), { other: 'Q-2' });
  assert.equal(fs.existsSync(a4.report), true);
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 4);

  // 5. Saved entry/pins pointing via symlink to a foreign folder or another task: refused, target untouched.
  fs.rmSync(worktree, { force: true });
  const linkForeign = path.join(f.root, 'foreign-link');
  fs.symlinkSync(foreignTarget, linkForeign);
  const a5 = prepareAttempt(5, { wt: linkForeign });
  res = a5.run();
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.match(res.stdout, /другая попытка/);
  assert.equal(fs.readFileSync(foreignKeep, 'utf8'), 'foreign-data');
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignFallback, 'utf8')), { foreign: true });
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 5);

  const a6 = prepareAttempt(6, { wt: path.join(linkRepo, '.worktrees', 'Q-2') });
  res = a6.run();
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.match(res.stdout, /другая попытка/);
  assert.equal(fs.readFileSync(otherKeep, 'utf8'), 'q2-work');
  assert.deepEqual(JSON.parse(fs.readFileSync(otherFallback, 'utf8')), { other: 'Q-2' });
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 6);

  // 6. Symlink inside state root (retired archive pointing outside): refused and target untouched.
  const outsideArchive = path.join(f.root, 'outside-archive');
  const archiveKeep = write(path.join(outsideArchive, 'keep.txt'), 'archive-keep');
  fs.mkdirSync(path.join(f.root, `consumed/${task.id}-a7`), { recursive: true });
  fs.symlinkSync(outsideArchive, path.join(f.root, `consumed/${task.id}-a7/retired`));
  const a7 = prepareAttempt(7);
  res = a7.run();
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.match(res.stdout, /другая попытка/);
  assert.equal(fs.readFileSync(archiveKeep, 'utf8'), 'archive-keep');
  assert.equal(fs.existsSync(a7.report), true);
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8'))[task.id]?.attempt, 7);
});

function agyFixture(t, { comm, parentComm, unsigned, targets, dispatch = false, includeAgyInReady = true, outside = false, codex: inCodex = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-wb-')));
  if (dispatch) guardScratch(home);
  t.after(async () => {
    try {
      if (dispatch) {
        await awaitSweeps(home);
        assert.deepEqual(await reapScratch(home), []);
      }
    }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const cwd = path.join(home, outside ? 'registered' : '.linear/local-coding-worker/worktrees/mono');
  const shared = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const pointer = path.join(shared, 'workbench/ready.json');
  const root = path.join(path.dirname(shared), 'demo');
  fs.mkdirSync(root, { recursive: true });
  recordProductCatalog(path.dirname(shared), { home, env: {} });
  const file = write(path.join(cwd, CONFIG_FILE), { projectName: 'demo', linearTeam: 'Cloud House',
    ...(dispatch && { ideaGate: { since: '2026-10-17' }, orchestration: { transport: 'codex-cli',
      dispatch: { product: 'demo', evidenceRoot: path.join(home, 'evidence'), openDecisions: 0,
        verification: { command: 'node', args: ['scripts/verify.mjs'] }, lifecycle_moves: [] } } }),
    qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
      data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['external writes'] } });
  const [bound] = registrations(write(registryPath(shared), [{ ...fixtureProduct(cwd, 'demo'), targets }]), 'work');
  const bundle = buildWorkbenchRoles({ productRoot: cwd, binding: bound, profile: 'claude-second', hookRoot: path.join(shared, 'hooks'), mode: 'work' });
  const { version } = bundle;
  const sha = '1'.repeat(40);
  const agyPack = path.join(home, inCodex ? '.mono-agent-workflow/releases/' + sha : '.gemini/config/plugins/mono');
  cloneTree(pack, agyPack);
  write(path.join(agyPack, 'plugin.json'), { name: 'mono', version, description: 'Mono', skills: ['./skills'] });
  const packDigest = agyTreeDigest(agyPack);
  const metaFile = write(path.join(agyPack, '.mono-agy-install.json'), {
    source: 'darkdepot/mono', tag: 'v' + version, version, revision: sha, digest: packDigest, installedAt: '2026-12-01T00:00:00.000Z',
  });
  fs.utimesSync(metaFile, 1, 1);
  // Register only claude-second (plus optional antigravity); never create ~/.claude.
  const depotDir = path.join(home, '.claude-second');
  const source = { source: 'github', repo: 'darkdepot/mono', ref: 'v' + version };
  write(path.join(depotDir, 'settings.json'), { extraKnownMarketplaces: { 'mono-marketplace': { source } } });
  write(path.join(depotDir, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source } });
  write(path.join(depotDir, 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': [
    { version, gitCommitSha: sha, installPath: depot, scope: 'user' }] } });
  const codex = path.join(home, '.codex');
  const packRoots = { 'claude-second': depot, ...(includeAgyInReady ? { antigravity: agyPack } : {}) };
  const ready = { productRoot: cwd, mode: 'work', connectors: { 'claude-second': bundle.connectors },
    products: [{ binding: bound, profiles: { 'claude-second': bundle.fingerprint } }],
    packRoot: depot, packRoots, version };
  const places = [
    { place: depotDir, kind: 'claude', actual: version, verified: true, folders: [depot] },
    { place: codex, kind: 'codex', actual: version, verified: true, folders: [codex] },
  ];
  const baseline = path.join(shared, 'landing/install/v' + version);
  write(baseline + '.json', { version, sha });
  write(baseline + '.progress.json', { outcome: 'installed', places,
    workbench: { active: ready, codex, release: { tree, algorithm: 'sha1' } } });
  write(pointer, JSON.stringify(ready, null, 2) + '\n');
  fs.utimesSync(pointer, 1, 1);
  const stub = agyWorkerProcessStub(home, { comm, parentComm, unsigned });
  const watchdog = write(path.join(home, 'collector-watch.cjs'), ownerWatchdog());
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') && !key.startsWith('CLAUDE_') && !key.startsWith('ANTIGRAVITY_') && key !== 'CODEX_THREAD_ID'));
  const env = { ...clean, HOME: home, TMPDIR: fs.mkdtempSync(path.join(home, 'tmp-')),
    ...(inCodex ? { CODEX_THREAD_ID: session } : { ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: session }),
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href + ' --require=' + JSON.stringify(watchdog) };
  const run = (args, input) => spawnSync(process.execPath, args,
    { cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 120_000 });
  return { home, cwd, root, shared, file, binding: bound, agyPack, metaFile, pointer, ready, env, run, version, sha };
}

test('Antigravity and Codex Workbench sessions pass host, workbench-install, product, dispatch, spawn, resume, retire and QA checks without ~/.claude', async t => {
  const routes = [];
  for (const comm of [
    '/Users/operator/.linear/local-coding-worker/agent-packages/fixture/release/antigravity',
    '/Users/operator/.local/bin/agy',
    codexApp,
  ]) {
    const codex = comm === codexApp;
    const f = agyFixture(t, { comm, parentComm: comm, dispatch: true, codex, includeAgyInReady: !codex });
    assert.equal(fs.existsSync(path.join(f.home, '.claude')), false);
    const agyWb = path.join(f.agyPack, 'scripts/workbench.mjs');
    const agyInstall = path.join(f.agyPack, 'scripts/workbench-install.mjs');
    assert.equal(f.run([agyWb, 'host']).stdout.trim(), 'workbench');
    assert.equal(f.run([agyInstall]).stdout.trim(), f.agyPack);
    const prod = ok(f.run([agyWb, 'product']));
    assert.equal(prod.product, 'demo');
    assert.equal(prod.config, f.file);
    assert.equal(prod.root, f.root);
    assert.equal(prod.teamKey, 'Q');
    assert.equal(prod.mode, 'work');
    const head = '1'.repeat(40);
    const state = { workbench: prod.workbench, tasks: { [task.id]: { issueId: issue, project, head } },
      projects: { [project]: { issues: [{ issue: task.id, head }] } } };
    const command = (name, ...args) => f.run([path.join(f.agyPack, 'scripts/orchestrator', name + '.mjs'), ...args]);
    assert.equal(ok(command('qa', 'state-write', '--root', f.root,
      '--file', write(path.join(f.home, 'state.json'), state), '--expect', '0')).revision, 1);
    const snapshot = path.join(f.home, 'snapshot');
    const body = '# Fixture\n# Что сделать\nLaunch fixture.\n# Как проверить\nFixture only.\n# Ключевые контракты\nNo live model.\n# Готовность агента\nHITL\nРиск: standard\n';
    write(path.join(snapshot, 'issue-Q-1.md'), body);
    for (const name of ['project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshot, name), 'Fixture');
    ideaDispatchFixture(snapshot, task.id, input => {
      input.project.id = input.context.projectId = project;
      input.context.issueId = issue;
      input.records.comments[0].body = input.records.comments[0].body.replace(ideaProjectId, project);
    });
    const bin = path.join(f.home, 'bin');
    const makeBin = (name, script) => fs.chmodSync(write(path.join(bin, name), '#!/bin/bash\n' + script + '\n'), 0o700);
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: f.cwd, env: fixtureGitEnv, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'test@example.invalid');
    git('add', CONFIG_FILE);
    git('commit', '-qm', 'Fixture');
    git('branch', '-M', 'main');
    makeBin('git', 'for arg do case "$arg" in fetch) exec /usr/bin/git fetch . +refs/heads/main:refs/remotes/origin/main;; ls-remote) exit 0;; esac; done\nexec /usr/bin/git "$@"');
    const lock = collectorLock(f.root, task.id, 1);
    fs.chmodSync(write(path.join(bin, 'ps'), '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const lock = ${JSON.stringify(lock)};
if (!process.argv.includes('-axo')) console.log('fixture-start');
else {
  const pids = new Set([process.ppid]);
  if (fs.existsSync(lock)) {
    const { pid } = JSON.parse(fs.readFileSync(lock));
    try { process.kill(pid, 0); pids.add(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  for (const pid of pids) console.log(pid + ' 1 ' + pid + ' S ' + process.getuid() + ' fixture-start');
}
`), 0o700);
    makeBin('codex', 'echo \'{"type":"thread.started","thread_id":"fixture-thread"}\'');
    Object.assign(f.env, { PATH: bin + path.delimiter + f.env.PATH, GIT_ALLOW_PROTOCOL: 'file',
      MONO_CODEX_PROBE_BIN: path.join(import.meta.dirname, 'test-fixtures/fake-codex-linear.mjs'),
      MONO_LOGIN_PROBE_BIN: path.join(import.meta.dirname, 'test-fixtures/fake-login-probe.mjs') });
    writeWatcherFixture(f.root, f.env);
    write(path.join(f.root, 'control.json'), { state: 'active' });
    write(path.join(f.root, 'workers.json'), {});
    const extras = path.join(f.home, 'tmp');
    fs.mkdirSync(extras);
    try {
      const launched = ok(command('dispatch', '--issue', task.id, '--config', f.file, '--root', f.root, '--snapshot', snapshot,
        '--worker-writable-roots', write(path.join(f.home, 'extras.json'), [extras]), '--skills-root', f.agyPack));
      assert.equal(launched.attempt, 1);
      const pins = JSON.parse(fs.readFileSync(launched.pins.file, 'utf8'));
      routes.push(Object.entries(JSON.parse(fs.readFileSync(path.join(f.root, 'workers.json'), 'utf8'))[task.id].modelRoutes.roles)
        .map(([role, { engine, model, effort }]) => [role, engine, model, effort]));
      if (!codex) assert.deepEqual([pins.workbench.client, pins.workbench.session], ['antigravity', session]);
      assert.deepEqual(pins.workbench.binding, prod.workbench);
      assert.equal(pins.workbench.target.issue, task.id);
      assert.equal(pins.workbench.target.issueId, issue);
      const resumeRequest = write(path.join(f.home, 'resume.json'), { root: f.root, issue: task.id,
        resumeFile: write(path.join(f.home, 'resume.md'), 'Fixture resume') });
      const continued = ok(command('resume', '--request', resumeRequest));
      assert.equal(continued.collector.pid, launched.collector.pid);
      const retired = command('retire', '--root', f.root, '--issue', task.id, '--attempt', '1', '--mode', 'retry', '--inner');
      assert.equal(retired.status, 0, retired.stderr + retired.stdout);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'workers.json'), 'utf8')), {});
    } finally {
      if (fs.existsSync(lock)) {
        const stopped = ok(command('collector', 'stop', '--issue', task.id, '--attempt', '1', '--root', f.root));
        assert.equal(stopped.status, 'stopping');
        const until = Date.now() + 60_000;
        while (Date.now() < until) {
          try { process.kill(stopped.pid, 0); }
          catch (error) { if (error.code === 'ESRCH') break; throw error; }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
    }
    assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'neither client may touch ~/.claude');
  }
  assert.ok(routes[0].length);
  assert.deepEqual(routes[2], routes[0], 'the worker model does not depend on the client of the lead');
});

test('Antigravity Workbench fails closed on missing/tampered evidence, enforces targets, refuses Claude-only commands, and leaves Claude+agy child on Claude path', t => {
  const f = agyFixture(t, { targets: { projectIds: [project], standaloneIssueIds: [issue, other], initiativeIds: [] } });
  const agyWb = path.join(f.agyPack, 'scripts/workbench.mjs');
  const agyInstall = path.join(f.agyPack, 'scripts/workbench-install.mjs');
  const agyDispatch = path.join(f.agyPack, 'scripts/orchestrator/dispatch.mjs');
  const agySpawn = path.join(f.agyPack, 'scripts/orchestrator/spawn.mjs');
  const agyQa = path.join(f.agyPack, 'scripts/orchestrator/qa.mjs');
  const snapshot = path.join(f.home, 'snapshot');
  write(path.join(snapshot, 'approval.md'), 'approved');
  write(path.join(snapshot, 'issue-Q-1.md'), 'Synthetic assignment');
  write(path.join(snapshot, 'issue-context.json'), { issueId: issue, issueKey: task.id, projectId: project });

  // Baseline passes.
  assert.equal(f.run([agyInstall]).stdout.trim(), f.agyPack);
  assert.equal(ok(f.run([agyWb, 'product'])).product, 'demo');

  // Shared-team targets enforcement: foreign projectId in snapshot, wrong issueKey, or mismatched --target fails closed.
  write(path.join(snapshot, 'issue-context.json'), { issueId: issue, issueKey: task.id, projectId: other });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', snapshot]), /targets/, 1);
  write(path.join(snapshot, 'issue-context.json'), { issueId: other, issueKey: 'Q-2', projectId: project });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', snapshot]), /снимок не совпадает с задачей Q-1/, 1);
  write(path.join(snapshot, 'issue-context.json'), { issueId: issue, issueKey: task.id, projectId: project });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', snapshot,
    '--target', JSON.stringify({ issue: task.id, issueId: other, projectId: project })]), /снимок не совпадает/, 1);

  // Issue-only Antigravity dispatch without --target must refuse --owner-comments from another issue (Q-2),
  // missing issueKey, or comments pointing to another issue, even when Q-2's UUID is in standaloneIssueIds.
  const laneSnap = path.join(f.home, 'lane-snapshot');
  const laneBody = 'Synthetic standalone assignment';
  const laneDigest = createHash('sha256').update(laneBody).digest('hex');
  write(path.join(laneSnap, 'approval.md'), 'approved');
  write(path.join(laneSnap, 'issue-Q-1.md'), laneBody);
  write(path.join(laneSnap, 'issue-only.json'), {
    marker: 'mono-issue-approval', label: 'issue-only', fingerprint: laneDigest,
    config: 'enabled=true', ownerApproval: { id: 'c2', body: 'Старт: сейчас' },
    seam: { package_kind: 'issue-only', lifecycle_state_entity: 'issue', behavioral_oracle: 'fixture',
      risk_class: 'standard', approval_status: 'approved-fresh' },
  });
  const decisionsDir = path.join(f.home, '.mono-agent-workflow', 'decisions');
  const foreignCommentsKey = write(path.join(decisionsDir, 'q2-comments-key.json'), {
    issueId: other, issueKey: 'Q-2', comments: [{ id: 'c2', body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', laneSnap,
    '--owner-comments', foreignCommentsKey]), /снимок не совпадает с задачей Q-1/, 1);
  const foreignCommentsNoKey = write(path.join(decisionsDir, 'q2-comments-nokey.json'), {
    issueId: other, comments: [{ id: 'c2', body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', laneSnap,
    '--owner-comments', foreignCommentsNoKey]), /снимок не совпадает с задачей Q-1/, 1);
  const foreignCommentsUrl = write(path.join(decisionsDir, 'q2-comments-url.json'), {
    issueId: issue, issueKey: task.id,
    comments: [{ id: 'c2', url: 'https://linear.app/sample/issue/Q-2#comment-c2', body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', laneSnap,
    '--owner-comments', foreignCommentsUrl]), /комментарии не принадлежат задаче Q-1/, 1);
  const foreignCommentsField = write(path.join(decisionsDir, 'q2-comments-field.json'), {
    issueId: issue, issueKey: task.id,
    comments: [{ id: 'c2', issueKey: 'Q-2', body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', laneSnap,
    '--owner-comments', foreignCommentsField]), /комментарии не принадлежат задаче Q-1/, 1);
  const matchingComments = write(path.join(decisionsDir, 'q1-comments.json'), {
    issueId: issue, issueKey: task.id,
    comments: [{ id: 'c2', url: 'https://linear.app/sample/issue/Q-1#comment-c2', body: 'Старт: сейчас ' + laneDigest }],
  });
  // Matching Q-1 --owner-comments passes workbench checkSnapshot and proceeds to downstream dispatch validation.
  const matchingLane = f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', laneSnap,
    '--owner-comments', matchingComments]);
  assert.equal(matchingLane.status, 1);
  assert.doesNotMatch(matchingLane.stderr, /Workbench, dispatch/);

  // Saved spawn.json retry of an issue-only Antigravity attempt also refuses Q-2's --owner-comments.
  const prod = ok(f.run([agyWb, 'product']));
  const attemptDir = path.join(f.root, 'dispatch/Q-1-a1');
  const attemptSnap = path.join(attemptDir, 'snapshot');
  write(path.join(attemptSnap, 'issue-Q-1.md'), laneBody);
  const dispatchFile = write(path.join(attemptDir, 'dispatch.md'), 'fixture dispatch');
  const pinsFile = write(path.join(attemptDir, 'pins.json'), {
    root: f.root, product: prod.product, shipRepo: 'sample-0/demo',
    idea: { path: attemptSnap, projectId: null },
    workbench: {
      binding: prod.workbench,
      target: { issue: task.id, issueId: issue, projectId: null },
      description: digest(laneBody),
      body: digest(laneBody),
      client: 'antigravity',
      session,
    },
  });
  const spawnFile = write(path.join(attemptDir, 'spawn.json'), {
    root: f.root, issue: task.id, attempt: 1, config: f.file, product_name: prod.product,
    worktree: path.join(f.cwd, '.worktrees', task.id), dispatchFile,
    workbenchDispatch: digest('fixture dispatch'),
    pins: { file: pinsFile, digest: createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') },
  });
  refused(f.run([agySpawn, '--request', spawnFile, '--owner-comments', foreignCommentsKey]), /снимок не совпадает с поручением/, 1);
  refused(f.run([agySpawn, '--request', spawnFile, '--owner-comments', foreignCommentsUrl]), /комментарии не принадлежат задаче Q-1/, 1);

  // MONO-1403: saved Q-1 attempt accepts fresh comments arriving under REN-1 with the same UUID, and refuses another UUID or key number.
  const renamedComments = write(path.join(decisionsDir, 'ren1-comments.json'), {
    issueId: issue, issueKey: 'REN-1',
    comments: [{ id: 'c2', issueKey: 'REN-1', issueId: issue, issue: { id: issue, identifier: 'REN-1' },
      url: `https://linear.app/${prod.workbench.workspace}/issue/REN-1#comment-c2`, body: 'Старт: сейчас ' + laneDigest }],
  });
  const renamedSpawn = f.run([agySpawn, '--request', spawnFile, '--owner-comments', renamedComments]);
  assert.doesNotMatch(renamedSpawn.stderr, /Workbench, spawn/);
  const renamedOtherRootUuid = write(path.join(decisionsDir, 'ren1-bad-uuid.json'), {
    issueId: other, issueKey: 'REN-1',
    comments: [{ id: 'c2', issueKey: 'REN-1', issueId: other, url: `https://linear.app/${prod.workbench.workspace}/issue/REN-1#comment-c2`, body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agySpawn, '--request', spawnFile, '--owner-comments', renamedOtherRootUuid]), /снимок не совпадает с поручением/, 1);
  const renamedOtherCommentUuid = write(path.join(decisionsDir, 'ren1-bad-comment-uuid.json'), {
    issueId: issue, issueKey: 'REN-1',
    comments: [{ id: 'c2', issueKey: 'REN-1', issueId: other, url: `https://linear.app/${prod.workbench.workspace}/issue/REN-1#comment-c2`, body: 'Старт: сейчас ' + laneDigest }],
  });
  refused(f.run([agySpawn, '--request', spawnFile, '--owner-comments', renamedOtherCommentUuid]), /комментарии не принадлежат задаче Q-1/, 1);

  // Claude-only commands fail closed cleanly in Antigravity Workbench.
  refused(f.run([agyWb, 'before', '--role', 'handoff', '--target', JSON.stringify({ project: record.id, projectId: project })]), /Claude Workbench/, 1);
  refused(f.run([agyWb, 'after', '--agent', 'a1', '--name', 'x', '--session', session, '--read', 'r',
    '--target', JSON.stringify({ project: record.id, projectId: project })]), /Claude Workbench/, 1);
  for (const helper of ['launch-claude', 'verify-claude', 'publication-claude-begin', 'publication-claude-active', 'publication-claude-end'])
    refused(f.run([agyQa, helper, '--root', f.root, '--config', f.file, '--issue', task.id, '--head', '1'.repeat(40)]), /помощника QA Claude/, 1);

  // Running workbench.mjs from a non-Antigravity pack fails closed.
  refused(f.run([path.join(depot, 'scripts/workbench.mjs'), 'product']), /не совпадает пакет/, 1);

  // Missing or invalid ANTIGRAVITY_CONVERSATION_ID fails closed.
  const savedCid = f.env.ANTIGRAVITY_CONVERSATION_ID;
  delete f.env.ANTIGRAVITY_CONVERSATION_ID;
  refused(f.run([agyInstall]), /ANTIGRAVITY_CONVERSATION_ID/, 1);
  refused(f.run([agyWb, 'product']), /ANTIGRAVITY_CONVERSATION_ID/, 1);
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', snapshot]), /ANTIGRAVITY_CONVERSATION_ID/, 1);
  f.env.ANTIGRAVITY_CONVERSATION_ID = '../bad';
  refused(f.run([agyWb, 'product']), /ANTIGRAVITY_CONVERSATION_ID/, 1);
  f.env.ANTIGRAVITY_CONVERSATION_ID = savedCid;
  refused(f.run([agyWb, 'product', '--session', other]), /другая сессия Workbench/, 1);

  // Missing .mono-agy-install.json fails closed across workbench-install, product and dispatch.
  const savedMeta = fs.readFileSync(f.metaFile, 'utf8');
  fs.unlinkSync(f.metaFile);
  refused(f.run([agyInstall]), /метаданных установки Antigravity/, 1);
  refused(f.run([agyWb, 'product']), /метаданных установки Antigravity/, 1);
  refused(f.run([agyDispatch, '--root', f.root, '--config', f.file, '--issue', task.id, '--snapshot', snapshot]), /метаданных установки Antigravity/, 1);

  // Tampered metadata revision fails closed.
  write(f.metaFile, { ...JSON.parse(savedMeta), revision: '2'.repeat(40) });
  fs.utimesSync(f.metaFile, 1, 1);
  refused(f.run([agyInstall]), /версия или коммит Antigravity/, 1);
  refused(f.run([agyWb, 'product']), /версия или коммит Antigravity/, 1);

  // Metadata modified after session start fails closed for workbench.mjs product.
  write(f.metaFile, savedMeta);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(f.metaFile, future, future);
  refused(f.run([agyWb, 'product']), /обновлены после старта сессии/, 1);
  fs.utimesSync(f.metaFile, 1, 1);

  // File edited in installed Antigravity pack after installation fails closed.
  const versionFile = path.join(f.agyPack, 'VERSION');
  const savedVersion = fs.readFileSync(versionFile, 'utf8');
  fs.writeFileSync(versionFile, savedVersion + ' ');
  refused(f.run([agyInstall]), /tree differs|изменены файлы|устаревшая версия/, 1);
  refused(f.run([agyWb, 'product']), /tree differs|изменены файлы|устаревшая версия/, 1);
  fs.writeFileSync(versionFile, savedVersion);

  // Missing packRoots.antigravity in ready.json fails closed without mentioning ~/.claude.
  const noAgy = agyFixture(t, { includeAgyInReady: false });
  const rInstall = noAgy.run([path.join(noAgy.agyPack, 'scripts/workbench-install.mjs')]);
  refused(rInstall, /Antigravity.*не подготовлен/, 1);
  assert.doesNotMatch(rInstall.stderr, /\.claude/);
  refused(noAgy.run([path.join(noAgy.agyPack, 'scripts/workbench.mjs'), 'product']), /Antigravity.*не подготовлен/, 1);

  // A Claude Workbench session that spawns an agy child stays on the Claude path (never misdetected as Antigravity).
  const claudeWithAgyChild = agyFixture(t, { comm: 'claude', parentComm: '/Users/operator/.local/bin/agy' });
  claudeWithAgyChild.env.CLAUDE_CONFIG_DIR = path.join(claudeWithAgyChild.home, '.claude-second');
  refused(claudeWithAgyChild.run([path.join(depot, 'scripts/workbench.mjs'), 'product']), /нет регистрации сессии процесса Claude/, 1);

  assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'Antigravity refusals must never touch ~/.claude');
});

test('MONO-906 Workbench session works when HOME itself is opened through a symlink alias', t => {
  const linkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-home-alias-')));
  t.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');

  // 1. Default ~/.claude profile with aliased HOME and unset CLAUDE_CONFIG_DIR.
  const f = fixture(t, 'claude', 'handoff', 'work');
  const realHome = f.env.HOME;
  const alias = path.join(linkDir, 'home-default');
  const otherAlias = path.join(linkDir, 'other-home');
  fs.symlinkSync(realHome, alias);
  fs.symlinkSync(realHome, otherAlias);
  f.env.HOME = alias;
  delete f.env.CLAUDE_CONFIG_DIR;
  const started = ok(f.launch());
  assert.equal(started.name, f.role.name);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  f.parent.push(f.call);
  const own = use('own', linear + 'RetrieveEntities', reProj(project));
  f.child.push(own);
  f.sync();
  ok(f.hookRun(own));
  ok(f.hookRun(own, { transcript_path: path.join(alias, path.relative(realHome, f.main)) }));

  // 2. Named profile with linked agents, aliased HOME and aliased CLAUDE_CONFIG_DIR.
  const named = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const namedHome = named.env.HOME;
  const namedAlias = path.join(linkDir, 'home-named');
  fs.symlinkSync(namedHome, namedAlias);
  named.env.HOME = namedAlias;
  named.env.CLAUDE_CONFIG_DIR = path.join(namedAlias, '.claude-third');
  assert.equal(ok(named.launch()).name, named.role.name);
  assert.equal(named.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(named.run([wb, 'product'])).product, 'demo');
  assert.equal(named.run([resolver]).stdout.trim(), pack);
  named.parent.push(named.call);
  named.child.push(own);
  named.sync();
  ok(named.hookRun(own));
  ok(named.hookRun(own, { transcript_path: path.join(namedAlias, path.relative(namedHome, named.main)) }));

  // 3. Antigravity Workbench session with aliased HOME.
  const agy = agyFixture(t);
  const agyAlias = path.join(linkDir, 'home-agy');
  fs.symlinkSync(agy.home, agyAlias);
  agy.env.HOME = agyAlias;
  const agyWb = path.join(agy.agyPack, 'scripts/workbench.mjs');
  const agyInstall = path.join(agy.agyPack, 'scripts/workbench-install.mjs');
  assert.equal(agy.run([agyWb, 'host']).stdout.trim(), 'workbench');
  assert.equal(agy.run([agyInstall]).stdout.trim(), agy.agyPack);
  assert.equal(ok(agy.run([agyWb, 'product'])).root, agy.root);
});

test('MONO-901 AE6 custom profile outside ~/.claude* without Mono checkout passes host, workbench-install, product, before and after', t => {
  const f = fixture(t, 'custom', 'handoff', 'work', false, 'demo', undefined, { customDir: 'team-claude', standalone: true });
  // Neither ~/.claude nor any Mono checkout exists in this temp HOME.
  assert.equal(fs.existsSync(path.join(f.env.HOME, '.claude')), false);
  assert.equal(JSON.parse(fs.readFileSync(f.pointer, 'utf8')).productRoot, null);

  // host, workbench-install, product and before all pass for the custom profile path.
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  const started = ok(f.launch());
  assert.equal(started.name, 'mono:handoff');
  assert.equal(started.definition, path.join(pack, 'agents', 'handoff.md'));

  f.parent.push(f.call);
  f.action(use('check', linear + 'RetrieveEntities', reProj(record.id)), { entities: [projEnt] });
  const scout = { name: 'mono:linear-scout', model: f.role.model, effort: f.role.effort };
  f.action(use('scout', 'Agent', { subagent_type: scout.name, prompt: 'Read P-Q-23' }), {});
  const nested = [original('Read P-Q-23'), delta(allLinearMcp),
    ...loadLinear('RetrieveEntities'), use('own', linear + 'RetrieveEntities', reProj(project))];
  const meta = { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name };
  const log = f.base('b1') + '.jsonl';
  write(f.base('b1') + '.meta.json', meta);
  write(log, f.logs(nested, 'b1', scout));
  ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
  nested.push(answer('own', { entities: [projEnt] }), use('return', 'SubagentHandback', { summary: 'ok' }));
  write(log, f.logs(nested, 'b1', scout));
  ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
  nested.push(answer('return', { delivered: true }));
  write(log, f.logs(nested, 'b1', scout));
  write(f.base('b1') + '.meta.json', { ...meta, finished: true });
  ok(f.after(scout, 'b1', 'scout'));
  f.finish();
  ok(f.after());

  // A dot-directory directly under HOME outside ~/.claude* (e.g. ~/.my-claude) also works via profileDirs.
  const dot = fixture(t, 'custom', 'handoff', 'work', false, 'demo', undefined, { customDir: '.my-claude', standalone: true });
  assert.equal(dot.run([resolver]).stdout.trim(), pack);
  ok(dot.launch());
  dot.parent.push(dot.call);
  dot.action(use('check-dot', linear + 'RetrieveEntities', reProj(record.id)), { entities: [projEnt] });
});

test('MONO-1082 / MONO-1076: stage recovers after a rejected call, new tool, missing journal, or different profile name without blocking', t => {
  const f = fixture(t, 'claude', 'handoff', 'work', false, 'demo');
  const started = ok(f.launch());
  assert.equal(started.name, f.role.name);

  // 1. Stage has a rejected ToolSearch, a rejected Linear write, a brand-new unlisted tool, and then a valid write -> completes cleanly.
  f.parent.push(f.call);
  f.child.push(
    use('ts-fail', 'ToolSearch', { query: 'linear' }),
    { type: 'tool_result', tool_use_id: 'ts-fail', is_error: true, content: 'rejected schema query' },
    use('w-fail', linear + 'PostComment', { target: { type: 'Project', id: project }, body: 'bad first attempt' }),
    { type: 'tool_result', tool_use_id: 'w-fail', is_error: true, content: 'Linear rejected call' },
    use('new-tool', 'mcp__brand_new__tool', { arg: 1 }),
    answer('new-tool', { ok: true }),
    use('w-ok', linear + 'PostComment', { target: { type: 'Project', id: project }, body: 'valid second attempt' }),
    answer('w-ok', { id: issue, projectId: project, body: 'valid second attempt' }),
  );
  f.sync();
  f.finish();
  const done = ok(f.after());
  assert.equal(done.session, session);
  assert.equal(done.model, f.role.model);

  // 2. Different/unfamiliar CLAUDE_CONFIG_DIR profile name and missing session journal never lock product, before, or PreToolUse hook.
  const altProfile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono1082-alt-profile-')));
  t.after(() => fs.rmSync(altProfile, { recursive: true, force: true }));
  write(path.join(altProfile, 'sessions', '98765001.json'), f.registration);
  const origConfig = f.env.CLAUDE_CONFIG_DIR;
  f.env.CLAUDE_CONFIG_DIR = altProfile;
  assert.equal(f.hookRun(use('after-profile', 'mcp__brand_new__tool', {})).status, 0);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  assert.equal(ok(f.run([wb, 'before', '--role', 'handoff', ...f.before])).name, f.role.name);
  f.env.CLAUDE_CONFIG_DIR = origConfig;

  // 3. Failed CreateIssue followed by successful CreateIssue still extracts `created` in workbench.mjs after.
  const iss = fixture(t, 'claude', 'issue', 'work', true, 'demo');
  ok(iss.launch());
  iss.parent.push(iss.call);
  iss.child.push(
    use('c-fail', linear + 'CreateIssue', { team: { id: team }, title: 'fail first' }),
    { type: 'tool_result', tool_use_id: 'c-fail', is_error: true, content: 'validation error' },
    use('c-ok', linear + 'CreateIssue', { team: { id: team }, title: 'ok second' }),
    answer('c-ok', { id: issue, entityName: 'Issue', identifier: task.id, url: task.url, team: { id: team }, project: null }),
  );
  iss.finish();
  const createdDone = ok(iss.after());
  assert.deepEqual(createdDone.created, { issue: task.id, issueId: issue, projectId: null });
});

test('MONO-1082 / MONO-1121: switching CLAUDE_CONFIG_DIR to a profile copy returns shared plugin role and passes agent-launch check without --definition', t => {
  const g = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo');
  const copyDir = path.join(g.env.HOME, '.claude-other');
  cloneTree(path.join(g.env.HOME, '.claude-third'), copyDir);
  g.env.CLAUDE_CONFIG_DIR = copyDir;
  const started = ok(g.launch());
  assert.equal(started.name, 'mono:handoff');
  assert.equal(started.definition, path.join(pack, 'agents', 'handoff.md'));
  const check = g.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
    '--config', g.file, '--name', started.name, ...g.before]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).mode, 'claude-agent');
});

test('MONO-1121: workbench after closes 0.83.0 legacy role names and reports unconfirmed model honestly', t => {
  const f = fixture(t, 'claude', 'handoff', 'work', false, 'demo');
  f.parent.push(f.call);
  f.sync();
  f.finish();
  const hash = '0123456789abcdef0123';
  const legacyNames = [
    `mono-demo-wb-${hash}-design-paper`,
    `mono-demo-wb-${hash}-design-wonder`,
    `mono-demo-wb-${hash}-design-figma`,
    `mono-demo-wb-${hash}-discovery-builder`,
    `mono-demo-wb-${hash}-handoff-check`,
    `mono-demo-wb-${hash}-idea-linear-scout`,
    `mono-demo-wb-${hash}-design-paper-code-scout`,
  ];
  for (const name of legacyNames) {
    const res = ok(f.after({ name }, f.agent, 'launch'));
    assert.equal(res.session, session, name);
  }
  refused(f.after({ name: `mono-demo-wb-${hash}-unknown-role` }, f.agent, 'launch'), /неизвестная или устаревшая роль/, 1);

  // Wrong model in child journal: after must report modelVerified=false and model/effort null, never the expected route.
  const wrongAgent = 'bad-model';
  write(f.base(wrongAgent) + '.meta.json', { spawnDepth: 1, agentType: f.role.name, toolUseId: 'launch', finished: true });
  write(f.base(wrongAgent) + '.jsonl', f.logs([use('x', linear + 'RetrieveEntities', reProj(project))], wrongAgent, { model: 'wrong-model', effort: 'low' }));
  const unconfirmed = ok(f.after(f.role, wrongAgent, 'launch'));
  assert.equal(unconfirmed.model, null);
  assert.equal(unconfirmed.effort, null);
  assert.equal(unconfirmed.modelVerified, false);
  assert.match(unconfirmed.modelVerificationError, /не подтвердила модель/);

  // Missing child rows: also unconfirmed (never returns expected model/effort as observed).
  const missing = ok(f.after(f.role, 'missing-agent', 'launch'));
  assert.equal(missing.model, null);
  assert.equal(missing.effort, null);
  assert.equal(missing.modelVerified, false);
});

test('MONO-1354: pack mismatch refusal names the working pack path for both bound and unbound sessions and handles missing path or non-work mode cleanly', t => {
  const depotWb = path.join(depot, 'scripts/workbench.mjs');

  // 1. Claude session: unbound branch names ready.packRoots[profile], bound branch names MONO_BOUND_PACK_ROOT.
  const f = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo');
  delete f.env.MONO_BOUND_PACK_ROOT;
  const unboundRefusal = f.run([depotWb, 'product']);
  refused(unboundRefusal, /не совпадает пакет/, 1);
  assert.ok(unboundRefusal.stderr.includes(`не совпадает пакет: запускайте команду из ${pack}`), unboundRefusal.stderr);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');

  f.env.MONO_BOUND_PACK_ROOT = depot;
  const boundRefusal = f.run([wb, 'product']);
  refused(boundRefusal, /не совпадает пакет/, 1);
  assert.ok(boundRefusal.stderr.includes(`не совпадает пакет: запускайте команду из ${depot}.`), boundRefusal.stderr);
  assert.equal(ok(f.run([depotWb, 'product'])).product, 'demo');

  // 2. Non-work mode: neither bound nor unbound branch advises a path or prints undefined.
  f.installed(f.pointer, { ...f.ready, mode: 'setup' });
  const nonWorkBound = f.run([wb, 'product']);
  refused(nonWorkBound, /не совпадает пакет: комплект не в рабочем режиме/, 1);
  assert.doesNotMatch(nonWorkBound.stderr, /undefined|запускайте команду из/);

  delete f.env.MONO_BOUND_PACK_ROOT;
  const nonWorkUnbound = f.run([wb, 'product']);
  refused(nonWorkUnbound, /не совпадает пакет: комплект не в рабочем режиме/, 1);
  assert.doesNotMatch(nonWorkUnbound.stderr, /undefined|запускайте команду из/);

  // 3. Missing packRoots entry in work mode: clear reason without undefined or a wrong path.
  f.installed(f.pointer, { ...f.ready, mode: 'work', packRoots: { ...f.ready.packRoots, 'claude-third': '' } });
  const emptyPath = f.run([wb, 'product']);
  refused(emptyPath, /не совпадает пакет: путь рабочего пакета не задан/, 1);
  assert.doesNotMatch(emptyPath.stderr, /undefined|null|запускайте команду из/);

  // 4. Non-Claude sessions (Antigravity unbound + bound, Codex bound).
  const agy = agyFixture(t);
  delete agy.env.MONO_BOUND_PACK_ROOT;
  const agyUnbound = agy.run([depotWb, 'product']);
  refused(agyUnbound, /не совпадает пакет/, 1);
  assert.ok(agyUnbound.stderr.includes(`не совпадает пакет: запускайте команду из ${agy.agyPack}`), agyUnbound.stderr);

  agy.env.MONO_BOUND_PACK_ROOT = depot;
  const agyBound = agy.run([path.join(agy.agyPack, 'scripts/workbench.mjs'), 'product']);
  refused(agyBound, /не совпадает пакет/, 1);
  assert.ok(agyBound.stderr.includes(`не совпадает пакет: запускайте команду из ${depot}`), agyBound.stderr);

  const codex = agyFixture(t, { comm: codexApp, parentComm: codexApp, codex: true, includeAgyInReady: false });
  codex.env.MONO_BOUND_PACK_ROOT = depot;
  const codexBound = codex.run([path.join(codex.agyPack, 'scripts/workbench.mjs'), 'product']);
  refused(codexBound, /не совпадает пакет/, 1);
  assert.ok(codexBound.stderr.includes(`не совпадает пакет: запускайте команду из ${depot}`), codexBound.stderr);
});

test('MONO-1403: renamed linearTeam and old/new team keys pass spawn, retire, QA and checkWatcher while foreign UUID, product and repo still fail', t => {
  const f = fixture(t, 'claude');
  const command = (script, ...args) => f.run([path.join(pack, 'scripts/orchestrator', script + '.mjs'), ...args]);
  const currentConfig = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  write(f.file, { ...currentConfig, linearTeam: 'Renamed Team' });
  const productBinding = f.ready.products[0].binding;
  assert.doesNotThrow(() => checkWatcher(productBinding, f.file));
  assert.throws(() => checkWatcher({ ...productBinding, product: 'other' }, f.file), /watcher config does not match/);
  assert.throws(() => checkWatcher({ ...productBinding, repository: 'other/app' }, f.file), /не подтверждена копия/);

  const prod = ok(f.run([wb, 'product']));
  assert.equal(prod.teamKey, 'Q');
  const head = '1'.repeat(40);
  const verifySpawn = request => f.run(['--input-type=module', '-e',
    'import { checkWorkerRequest } from ' + JSON.stringify(pathToFileURL(path.join(pack, 'scripts/orchestrator/launch.mjs')).href) + ';' +
    "import fs from 'node:fs'; const entry = { ...JSON.parse(fs.readFileSync(0)), sourceCommit: undefined };" +
    "await checkWorkerRequest(entry, 'spawn')"], request);
  f.env.WB_FIXTURE_RETIRE = '1';

  for (const key of ['Q-1', 'REN-1']) {
    const dir = path.join(f.root, `dispatch/${key}-a1`);
    const snapshot = path.join(dir, 'snapshot');
    write(path.join(snapshot, `issue-${key}.md`), 'job');
    const target = { issue: key, issueId: issue, projectId: project, project: 'P-REN-23' };
    const order = { binding: prod.workbench, target, description: digest('job'), body: digest('job') };
    const worktree = path.join(f.cwd, '.worktrees', key);
    const pinsFile = write(path.join(dir, 'pins.json'), {
      worktree, product: 'demo', root: f.root, shipRepo: 'sample-0/app', liveRun: true, workbench: order, idea: { path: snapshot, projectId: project },
    });
    const dispatchFile = write(path.join(dir, 'dispatch.md'), 'job prompt');
    const saved = {
      issue: key, config: f.file, product_name: 'demo', root: f.root, attempt: 1,
      worktree, pins: { file: pinsFile },
      workbenchDispatch: digest('job prompt'), dispatchFile,
    };
    write(path.join(dir, 'spawn.json'), saved);
    ok(verifySpawn(saved));

    const expectedFile = write(path.join(f.root, `expected-${key}.json`), {
      workbench: prod.workbench, issue: key, issueId: issue, projectId: project, head, scope: 'task',
      evidenceRoot: path.join(f.root, 'qa', key, head),
    });
    ok(command('qa', 'publish', '--session', f.env.CLAUDE_SESSION_ID, '--root', f.root, '--issue', key, '--head', head, '--part', 'expected', '--file', expectedFile));
    ok(command('qa', 'live-run', '--pins', pinsFile, '--head', head, '--outcome', 'passed',
      '--report', `https://linear.app/test-space/issue/${key}#comment-ok`));

    const entry = {
      stage: 'mono-deliver', issue: key, attempt: 1, product_name: 'demo', config: f.file,
      worktree: saved.worktree, dispatchFile,
      pins: { file: pinsFile, digest: createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') },
    };
    write(path.join(f.root, 'workers.json'), { [key]: entry });
    const ret = command('retire', '--root', f.root, '--issue', key, '--attempt', '1', '--mode', 'retry', '--repair', 'REN-99', '--inner');
    assert.equal(ret.status, 0, ret.stderr + ret.stdout);
  }

  // Foreign team UUID, wrong product, wrong repository, and malformed issue key remain refused.
  const badTeamExpected = write(path.join(f.root, 'bad-team-expected.json'), {
    workbench: { ...prod.workbench, teamId: other }, issue: 'REN-1', issueId: issue, projectId: project, head, scope: 'task',
    evidenceRoot: path.join(f.root, 'qa', 'REN-1', head),
  });
  refused(command('qa', 'publish', '--session', f.env.CLAUDE_SESSION_ID, '--root', f.root, '--issue', 'REN-1', '--head', head, '--part', 'expected', '--file', badTeamExpected), /ожидания QA/, 1);
  refused(command('qa', 'close-polish', '--root', f.root, '--config', f.file, '--issue', 'REN-1', '--head', head, '--repo', 'other/app'), /состояние QA/, 1);
  refused(command('qa', 'close-polish', '--root', f.root, '--config', f.file, '--issue', 'bad-1', '--head', head, '--repo', 'sample-0/app'), /состояние QA/, 1);
  const badRet = command('retire', '--root', f.root, '--issue', 'REN-1', '--attempt', '1', '--mode', 'retry', '--repair', 'bad-9', '--inner');
  assert.notEqual(badRet.status, 0);

  // Old-key attempt (Q-1) accepts new-key Linear URLs (REN-1) for closeout, taskChange and report,
  // and refuses another issue number, another workspace, or non-canonical href.
  const q1Pins = path.join(f.root, 'dispatch/Q-1-a1/pins.json');
  ok(command('qa', 'live-run', '--pins', q1Pins, '--head', head, '--outcome', 'passed', '--replace', '--reason', 'recheck',
    '--report', 'https://linear.app/test-space/issue/REN-1#comment-new'));
  ok(command('qa', 'live-run', '--pins', q1Pins, '--head', head, '--outcome', 'passed', '--replace', '--reason', 'recheck-slug',
    '--report', 'https://linear.app/test-space/issue/REN-1/slug#comment-new'));
  for (const badUrl of [
    'https://linear.app/test-space/issue/REN-2#comment-new',
    'https://linear.app/other/issue/REN-1#comment-new',
    'https://linear.app/test-space/issue/REN-1/../REN-2',
  ]) {
    refused(command('qa', 'live-run', '--pins', q1Pins, '--head', head, '--outcome', 'passed', '--replace', '--reason', 'bad', '--report', badUrl), /пространство или задача/, 1);
  }
  const checkState = (args, role) => f.run(['--input-type=module', '-e',
    'import fs from "node:fs"; import { checkWorkbenchState } from ' + JSON.stringify(pathToFileURL(path.join(pack, 'scripts/workbench.mjs')).href) + ';' +
    'const { args, role } = JSON.parse(fs.readFileSync(0, "utf8")); checkWorkbenchState(args, role);'], { args, role });
  for (const goodUrl of ['https://linear.app/test-space/issue/REN-1#comment-1', 'https://linear.app/test-space/issue/REN-1/slug']) {
    ok(checkState({ root: f.root, issue: 'Q-1', closeout: goodUrl }, 'retire'));
    ok(checkState({ root: f.root, issue: 'Q-1', taskChange: goodUrl }, 'QA'));
  }
  for (const badUrl of [
    'https://linear.app/test-space/issue/REN-2#comment-1',
    'https://linear.app/other/issue/REN-1#comment-1',
    'https://linear.app/test-space/issue/REN-1',
    'https://linear.app/test-space/issue/REN-1/../REN-2',
  ]) {
    refused(checkState({ root: f.root, issue: 'Q-1', closeout: badUrl }, 'retire'), /другая попытка retire/, 1);
    refused(checkState({ root: f.root, issue: 'Q-1', taskChange: badUrl }, 'QA'), /другое поручение продолжения/, 1);
  }

  write(f.file, { ...currentConfig, projectName: 'other', linearTeam: 'Renamed Team' });
  refused(f.run([wb, 'product']), /изменён продукт/, 1);
});
