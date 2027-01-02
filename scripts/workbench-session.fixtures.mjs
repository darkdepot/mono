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
import { awaitSweeps, guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
import { writeWatcherFixture } from './plugin-fixture.mjs';
import { digest } from './runtime.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub, agyWorkerProcessStub, chainStub } from './fixtures/workbench.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
import { checkWatcher, registeredCheckout, registrations, selectProduct } from './workbench-products.mjs';
import { NEW_LINEAR_READ_TOOLS } from './linear-tools.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { customProfileName, NOT_INSTALLED } from './workbench-profiles.mjs';
import { createWorkbenchRunner } from './test-fixtures/workbench-runner.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { CONFIG_FILE, packDefaults } from './settings.mjs';
import { MONO_LAUNCHER, monoLauncherEnv } from './mono-parity.mjs';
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
const allLinearMcp = [...NEW_LINEAR_READ_TOOLS, 'CreateIssue', 'UpdateIssue', 'CreateProject', 'UpdateProject', 'CreateDocument', 'UpdateDocument', 'PostComment', 'EditComment', 'CreateIssueLabel'].sort().map(name => linear + name);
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
  const env = { ...clean, MONO_HOUSEKEEP_BACKGROUND: '0', HOME: home, PATH: binDir + path.delimiter + (clean.PATH ?? ''), CLAUDE_CONFIG_DIR: configDir, CLAUDE_SESSION_ID: session,
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href + ' --require=' + JSON.stringify(watchdog), MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '' };
  const options = input => ({ cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 120_000 });
  const initialEnv = JSON.stringify(env);
  const initialCwdStat = fs.lstatSync(cwd, { bigint: true });
  const qaScript = path.join(pack, 'scripts/orchestrator/qa.mjs');
  let realWbRan = false, realQaRan = false;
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
  return { cwd, root, shared, binding, file, sessionFile, registration, definition, roles, role, started, run, restart: () => runner?.call({ kind: 'close' }, 5_000),
    installed, ready, pointer, env };
}

test('any profile name: claude-third with agents linked to ~/.claude passes host, product and workbench-install', t => {
  const f = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const alias = path.join(f.env.HOME, 'home-alias');
  fs.symlinkSync(f.env.HOME, alias);
  f.env.CLAUDE_CONFIG_DIR = path.join(alias, '.claude-third');
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  fs.rmSync(f.pointer);
  write(path.join(f.shared, 'landing/install/v1.progress.json'), { outcome: 'installing' });
  refused(f.run([resolver]), /на этой машине не установлен/, 1);
  // product still resolves from git checkout + product config even without ready.json.
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  const g = fixture(t, 'claude-third');
  g.env.CLAUDE_CONFIG_DIR = path.join(g.env.HOME, '.claude-other');
  cloneTree(path.join(g.env.HOME, '.claude-third'), g.env.CLAUDE_CONFIG_DIR);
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

test('MONO-1537: workbench product resolves from main checkout, subdirectory, and worktree without installer records', t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1537-prod-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const cleanHome = path.join(scratch, 'fresh-home');
  fs.mkdirSync(cleanHome, { recursive: true });
  const repo = path.join(scratch, 'repo');
  const subdir = path.join(repo, 'nested/dir');
  fs.mkdirSync(subdir, { recursive: true });
  const git = (dir, ...args) => {
    const out = spawnSync('git', ['-C', dir, ...args], { env: fixtureGitEnv, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
  };
  git(repo, 'init', '-q');
  write(path.join(repo, CONFIG_FILE), { projectName: 'My Cool App', linearTeam: 'Product Team' });
  write(path.join(subdir, 'keep.txt'), 'ok\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:ExampleOrg/Cool-App.git');
  const worktree = path.join(scratch, 'wt-feature');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');
  const wtSubdir = path.join(worktree, 'nested/dir');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  env.HOME = cleanHome;

  // Confirm no ~/.mono or ready.json exists on disk.
  assert.equal(fs.existsSync(path.join(cleanHome, '.mono')), false);

  const runProduct = dir => ok(spawnSync(process.execPath, [wb, 'product'], { cwd: dir, env, encoding: 'utf8' }));
  const expectedRoot = path.join(cleanHome, '.mono/orchestrator/my-cool-app');

  for (const [label, dir, expectedConfig] of [
    ['main root', repo, path.join(repo, CONFIG_FILE)],
    ['main subdir', subdir, path.join(repo, CONFIG_FILE)],
    ['worktree root', worktree, path.join(worktree, CONFIG_FILE)],
    ['worktree subdir', wtSubdir, path.join(worktree, CONFIG_FILE)],
  ]) {
    const info = runProduct(dir);
    assert.deepEqual(info, {
      product: 'my-cool-app',
      config: expectedConfig,
      root: expectedRoot,
      linearTeam: 'Product Team',
      workbench: { product: 'my-cool-app', repository: 'exampleorg/cool-app' },
    }, label);
    assert.equal(Object.hasOwn(info, 'teamKey'), false, label);
  }

  // HTTPS and missing/non-GitHub origin remotes.
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/ExampleOrg/Cool-App');
  assert.equal(runProduct(repo).workbench.repository, 'exampleorg/cool-app');
  git(repo, 'remote', 'set-url', 'origin', '/tmp/local-bare.git');
  assert.equal(runProduct(repo).workbench.repository, null);
  git(repo, 'remote', 'remove', 'origin');
  assert.equal(runProduct(repo).workbench.repository, null);

  // Removed subcommands and non-repo / missing config fail cleanly.
  for (const bad of ['before', 'after']) {
    const res = spawnSync(process.execPath, [wb, bad], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /укажите host или product/);
  }
  const notGit = spawnSync(process.execPath, [wb, 'product'], {
    cwd: cleanHome,
    env: { ...env, GIT_CEILING_DIRECTORIES: scratch },
    encoding: 'utf8',
  });
  assert.equal(notGit.status, 1);
  assert.match(notGit.stderr, /git-репозитория/);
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
  const { product, config, root, linearTeam } = ok(f.run([wb, 'product']));
  assert.deepEqual([product, config, root, linearTeam], ['demo', f.file, f.root, 'Cloud House']);

  // A continued chat stays on its release. A release that is gone is named, never replaced by the running copy.
  const install = path.join(pack, 'scripts/workbench-install.mjs');
  f.env.MONO_BOUND_PACK_ROOT = pack;
  assert.equal(f.run([install]).stdout.trim(), pack);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  f.env.MONO_BOUND_PACK_ROOT = path.join(home, '.mono-agent-workflow/releases/gone');
  const gone = f.run([install]);
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /привязанный каталог Mono отсутствует: .*releases\/gone/);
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
  const route = (env, host, role) => ok(call(env, agents, 'route', '--host', host, '--role', role, '--config', f.file));
  const product = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  for (const [engine, model] of [
    ['codex', 'gpt-fixture'],
    ['claude', 'claude-fixture'],
    ['antigravity', 'gemini-4-neon-high'],
  ]) {
    const choice = { engine, model, effort: 'high' };
    write(f.file, { ...product, models: { roles: { scout: choice, 'idea-helper': choice, 'second-voice': choice, 'stage-research': choice } } });
    for (const role of ['scout', 'idea-helper', 'second-voice', 'stage-research']) {
      assert.deepEqual(route(codex, 'codex', role), route(claude, 'claude-code', role), role);
    }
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
    const out = spawnSync(MONO_LAUNCHER, ['models', ...args, '--config', f.file],
      { cwd: f.cwd, env: monoLauncherEnv({ ...env, CLAUDECODE: marker, MONO_MODEL_PROFILES_FILE: profiles }), encoding: 'utf8' });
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
    const route = role => ok(script('agent-launch.mjs', 'route', '--host', 'antigravity', '--role', role, '--config', f.file));
    const stage = () => ok(script('agent-launch.mjs', 'stage', '--role', 'stage-research', '--config', f.file, '--project', record.url,
      '--title', 'Demo', '--lead', 'orchestrator', '--open-target', 'other', '--open-model', 'other'));

    // Entry and state need no Claude session: the fixture has no ~/.claude at all.
    assert.equal(script('workbench.mjs', 'host').stdout.trim(), place);
    const { product, root } = ok(script('workbench.mjs', 'product'));
    assert.deepEqual([product, root], ['demo', f.root]);

    const config = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    const save = roles => write(f.file, { ...config, models: { roles } });
    for (const [engine, model] of [['codex', 'gpt-fixture'], ['claude', 'claude-fixture'],
      ['claude', 'sonnet'], ['antigravity', 'gemini-4-neon-high']]) {
      const choice = { engine, model, effort: 'high' };
      save(Object.fromEntries(['scout', 'idea-helper', 'second-voice', 'stage-research'].map(role => [role, choice])));
      for (const role of ['scout', 'idea-helper', 'second-voice', 'stage-research']) {
        const expected = agentRoute({ role, host: 'claude-code', file: f.file });
        const actual = route(role);
        assert.deepEqual([actual.engine, actual.model, actual.effort], [expected.engine, expected.model, expected.effort], `${role} ${model}`);
      }
      const { engine: opened, model: named, spawnAgent } = stage();
      assert.deepEqual([opened, named, Boolean(spawnAgent)], [engine, model, true]);
      const roles = ['qa', 'code-review', 'code-review-checker', 'worker-default', 'worker-complex'];
      save(Object.fromEntries(roles.map(role => [role, choice])));
      for (const role of roles) {
        const view = host => launchView({ role, host, file: f.file, workbench: !outside });
        const { route: agyRoute, problem } = await view('antigravity');
        assert.deepEqual(agyRoute, (await view('claude-code')).route, `${role} ${model}`);
        if (role === 'qa') assert.equal(problem, null, model);
      }
    }
    // An old config names a model without its program: it still runs where a Claude lead runs it.
    for (const model of ['opus', 'haiku', 'fable', 'sonnet', 'claude-fixture']) for (const role of ['scout', 'idea-helper']) {
      save({ [role]: { model } });
      const expected = agentRoute({ role, host: 'claude-code', file: f.file });
      const actual = route(role);
      assert.deepEqual([actual.engine, actual.model, actual.effort], [expected.engine, expected.model, expected.effort], `${role} ${model}`);
    }
    // Without a choice helpers follow the chat, the second voice takes another family, the rest is the pack's.
    write(f.file, config);
    for (const [role, family] of [['scout', 'antigravity'], ['idea-helper', 'antigravity'], ['second-voice', 'gpt'], ['stage-research', 'claude']])
      assert.equal(route(role).model, defaults[role][family].model, role);
    // Settings recognize the chat by itself, whatever CLAUDECODE it inherited.
    Object.assign(f.env, { CLAUDECODE: '1', MONO_MODEL_PROFILES_FILE: path.join(f.home, 'model-profiles.json') });
    const shown = spawnSync(MONO_LAUNCHER, ['models', 'set', '--role', 'scout', '--effort', 'high', '--config', f.file],
      { cwd: f.cwd, env: monoLauncherEnv(f.env), encoding: 'utf8' });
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
    !key.startsWith('GIT_') && !key.startsWith('CLAUDE_') && !key.startsWith('ANTIGRAVITY_') && key !== 'MONO_HOST' && key !== 'MONO_WORKBENCH_CLIENT' && key !== 'CODEX_THREAD_ID'));
  const env = { ...clean, HOME: home, TMPDIR: fs.mkdtempSync(path.join(home, 'tmp-')),
    ...(inCodex ? { CODEX_THREAD_ID: session } : { ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: session }),
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href + ' --require=' + JSON.stringify(watchdog) };
  const run = (args, input) => spawnSync(process.execPath, args,
    { cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 120_000 });
  return { home, cwd, root, shared, file, binding: bound, agyPack, metaFile, pointer, ready, env, run, version, sha };
}

test('Antigravity and Codex Workbench sessions pass host, workbench-install, product and QA checks without ~/.claude', async t => {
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
    assert.equal(prod.linearTeam, 'Cloud House');
    assert.equal(prod.workbench.repository, 'sample-0/app');
    const head = '1'.repeat(40);
    const command = (name, ...args) => f.run([path.join(f.agyPack, 'scripts/orchestrator', name + '.mjs'), ...args]);
    assert.ok(ok(command('qa', 'live-run', '--root', f.root, '--issue', task.id, '--head', head, '--outcome', 'passed',
      '--report', `https://linear.app/test-space/issue/${task.id}#comment-ok`)).file);
    assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'neither client may touch ~/.claude');
  }
});

test('Antigravity workbench-install fails closed on missing/tampered evidence without touching ~/.claude', t => {
  const f = agyFixture(t, { targets: { projectIds: [project], standaloneIssueIds: [issue, other], initiativeIds: [] } });
  const agyWb = path.join(f.agyPack, 'scripts/workbench.mjs');
  const agyInstall = path.join(f.agyPack, 'scripts/workbench-install.mjs');

  // Baseline passes.
  assert.equal(f.run([agyInstall]).stdout.trim(), f.agyPack);
  assert.equal(ok(f.run([agyWb, 'product'])).product, 'demo');

  // Missing ANTIGRAVITY_CONVERSATION_ID fails closed in workbench-install.
  const savedCid = f.env.ANTIGRAVITY_CONVERSATION_ID;
  delete f.env.ANTIGRAVITY_CONVERSATION_ID;
  refused(f.run([agyInstall]), /ANTIGRAVITY_CONVERSATION_ID/, 1);
  f.env.ANTIGRAVITY_CONVERSATION_ID = savedCid;

  // Missing .mono-agy-install.json fails closed in workbench-install.
  const savedMeta = fs.readFileSync(f.metaFile, 'utf8');
  fs.unlinkSync(f.metaFile);
  refused(f.run([agyInstall]), /метаданных установки Antigravity/, 1);

  // Tampered metadata revision fails closed.
  write(f.metaFile, { ...JSON.parse(savedMeta), revision: '2'.repeat(40) });
  fs.utimesSync(f.metaFile, 1, 1);
  refused(f.run([agyInstall]), /версия или коммит Antigravity/, 1);
  write(f.metaFile, savedMeta);
  fs.utimesSync(f.metaFile, 1, 1);

  // File edited in installed Antigravity pack after installation fails closed.
  const versionFile = path.join(f.agyPack, 'VERSION');
  const savedVersion = fs.readFileSync(versionFile, 'utf8');
  fs.writeFileSync(versionFile, savedVersion + ' ');
  refused(f.run([agyInstall]), /tree differs|изменены файлы|устаревшая версия/, 1);
  fs.writeFileSync(versionFile, savedVersion);

  // Missing packRoots.antigravity in ready.json fails closed without mentioning ~/.claude.
  const noAgy = agyFixture(t, { includeAgyInReady: false });
  const rInstall = noAgy.run([path.join(noAgy.agyPack, 'scripts/workbench-install.mjs')]);
  refused(rInstall, /Antigravity.*не подготовлен/, 1);
  assert.doesNotMatch(rInstall.stderr, /\.claude/);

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
  fs.symlinkSync(realHome, alias);
  f.env.HOME = alias;
  delete f.env.CLAUDE_CONFIG_DIR;
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  assert.equal(f.run([resolver]).stdout.trim(), pack);

  // 2. Named profile with linked agents, aliased HOME and aliased CLAUDE_CONFIG_DIR.
  const named = fixture(t, 'claude-third', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const namedHome = named.env.HOME;
  const namedAlias = path.join(linkDir, 'home-named');
  fs.symlinkSync(namedHome, namedAlias);
  named.env.HOME = namedAlias;
  named.env.CLAUDE_CONFIG_DIR = path.join(namedAlias, '.claude-third');
  assert.equal(named.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(named.run([wb, 'product'])).product, 'demo');
  assert.equal(named.run([resolver]).stdout.trim(), pack);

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

test('MONO-901 AE6 custom profile outside ~/.claude* without Mono checkout passes host, workbench-install and product', t => {
  const f = fixture(t, 'custom', 'handoff', 'work', false, 'demo', undefined, { customDir: 'team-claude', standalone: true });
  // Neither ~/.claude nor any Mono checkout exists in this temp HOME.
  assert.equal(fs.existsSync(path.join(f.env.HOME, '.claude')), false);
  assert.equal(JSON.parse(fs.readFileSync(f.pointer, 'utf8')).productRoot, null);

  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');

  // A dot-directory directly under HOME outside ~/.claude* (e.g. ~/.my-claude) also works via profileDirs.
  const dot = fixture(t, 'custom', 'handoff', 'work', false, 'demo', undefined, { customDir: '.my-claude', standalone: true });
  assert.equal(dot.run([resolver]).stdout.trim(), pack);
  assert.equal(ok(dot.run([wb, 'product'])).product, 'demo');
});

test('MONO-1403: renamed linearTeam updates product output and passes QA and checkWatcher', t => {
  const f = fixture(t, 'claude');
  const command = (script, ...args) => f.run([path.join(pack, 'scripts/orchestrator', script + '.mjs'), ...args]);
  const currentConfig = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  write(f.file, { ...currentConfig, linearTeam: 'Renamed Team' });
  const productBinding = f.ready.products[0].binding;
  assert.doesNotThrow(() => checkWatcher(productBinding, f.file));
  assert.throws(() => checkWatcher({ ...productBinding, product: 'other' }, f.file), /watcher config does not match/);
  assert.throws(() => checkWatcher({ ...productBinding, repository: 'other/app' }, f.file), /не подтверждена копия/);

  const prod = ok(f.run([wb, 'product']));
  assert.equal(prod.linearTeam, 'Renamed Team');
  const head = '1'.repeat(40);

  for (const key of ['Q-1', 'REN-1']) {
    ok(command('qa', 'live-run', '--root', f.root, '--issue', key, '--head', head, '--outcome', 'passed',
      '--report', `https://linear.app/test-space/issue/${key}#comment-ok`));
  }

  // Direct live-run --replace accepts canonical Linear URLs in the same workspace and refuses
  // another issue key, another Linear workspace with the same issue key, or non-canonical hrefs.
  ok(command('qa', 'live-run', '--root', f.root, '--issue', 'REN-1', '--head', head, '--outcome', 'passed', '--replace', '--reason', 'recheck',
    '--report', 'https://linear.app/test-space/issue/REN-1#comment-new'));
  ok(command('qa', 'live-run', '--root', f.root, '--issue', 'REN-1', '--head', head, '--outcome', 'passed', '--replace', '--reason', 'recheck-slug',
    '--report', 'https://linear.app/test-space/issue/REN-1/slug#comment-new'));
  for (const [badUrl, pattern] of [
    ['https://linear.app/test-space/issue/REN-2#comment-new', /comment for this task/],
    ['https://linear.app/other/issue/REN-1#comment-new', /same Linear workspace/],
    ['https://linear.app/test-space/issue/REN-1/../REN-2', /comment for this task/],
    ['https://linear.app/test-space/issue/REN-1/..#comment-new', /comment for this task/],
  ]) {
    const res = command('qa', 'live-run', '--root', f.root, '--issue', 'REN-1', '--head', head, '--outcome', 'passed', '--replace', '--reason', 'bad', '--report', badUrl);
    assert.equal(res.status, 1, badUrl);
    assert.match(res.stderr, pattern, badUrl);
  }
  const savedLiveRun = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/REN-1/live-run', `${head}.json`), 'utf8'));
  assert.equal(savedLiveRun.report, 'https://linear.app/test-space/issue/REN-1/slug#comment-new');
});
