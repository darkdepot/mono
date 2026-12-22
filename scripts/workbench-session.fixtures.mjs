import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from './test-fixtures/shard.mjs';
import { createHash } from 'node:crypto';
import { ideaDispatchFixture, ideaProjectId } from './fixtures/idea-dispatch.mjs';
import { guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
import { collectorLock } from './review-rounds.mjs';
import { writeWatcherFixture } from './plugin-fixture.mjs';
import { digest } from './runtime.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub, agyWorkerProcessStub } from './fixtures/workbench.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
import { registeredCheckout, registrations, selectProduct } from './workbench-products.mjs';
import { qaHistory, replay, timeline } from './workbench-log.mjs';
import { linearScope } from './workbench-linear.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { customProfileName, NOT_INSTALLED } from './workbench-profiles.mjs';
import { createWorkbenchRunner } from './test-fixtures/workbench-runner.mjs';
import { definitionParts } from './agent-launch.mjs';
import { diagnostic, executable, INITIAL_LINEAR_WAIT_MS, JOURNAL_TIMEOUT_REASON, MAX_PROCESS_RETRIES, PROCESS_BUDGET_MS, PROCESS_COMMAND_TIMEOUT_MS, PROCESS_RETRY_TIMEOUT_MS, ProcessTimeout, SIGNATURE_CACHE_TTL_MS } from './workbench-host.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { publishPassFile, settlePass } from './qa-progress.mjs';
import { formatQaPublication } from './qa-publication.mjs';
import { CONFIG_FILE, readGateConfig, packDefaults } from './settings.mjs';
import { recordProductCatalog } from './decision-storage.mjs';

const shellWord = value => "'" + value.split("'").join("'\\''") + "'";
// Use separate release trees so that every hook checks the real package
// reader, even on an unfinished working tree.
const releaseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pack-')));
after(() => fs.rmSync(releaseDir, { recursive: true, force: true }));
const pack = path.join(releaseDir, 'claude');
const depot = path.join(releaseDir, 'claude-depot');
for (const name of ['scripts', 'agents', 'templates', 'VERSION', 'references/qa-recipes.md']) {
  fs.cpSync(path.resolve(import.meta.dirname, '..', name), path.join(pack, name), { recursive: true,
    filter: file => !['fixtures', 'test-fixtures'].includes(path.basename(file)) && !file.endsWith('.test.mjs') });
}
fs.cpSync(pack, depot, { recursive: true });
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
const binding = { teamId: team, teamKey: 'Q', workspace: 'test-space' };
const issue = '00000000-0000-4000-b000-000000000002';
const other = '00000000-0000-4000-b000-000000000003';
const record = { id: 'P-Q-23', uuid: project, url: 'https://linear.app/test-space/project/demo', teams: [{ id: team }] };
const task = { id: 'Q-1', uuid: issue, projectId: project, teamId: team, url: 'https://linear.app/test-space/issue/Q-1' };
const linear = 'mcp__linear__';
const session = '00000000-0000-4000-b000-000000000004';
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
  const shared = mode === 'probe' ? path.join(home, '.mono-agent-workflow/workbench-probes', digest(pack))
    : path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const pointer = path.join(shared, 'workbench/ready.json');
  const root = path.join(path.dirname(shared), product);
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
    : ['claude', 'claude-depot'].includes(effectiveProfile) ? ['claude', 'claude-depot'] : ['claude', effectiveProfile];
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
      installed(build.hook.path, build.hook.bytes);
      for (const role of Object.values(build.roles))
        installed(path.join(dirFor(p), 'agents', role.name + '.md'), role.bytes);
    }
  }
  const { roles, hook, version } = bundle;
  const profileDirs = customPath ? { [effectiveProfile]: customPath } : undefined;
  const ready = { productRoot: standalone ? null : cwd, mode, connectors, products: [{ binding, profiles }],
    packRoot: pack, ...(profileDirs ? { profileDirs } : {}), version };
  // A probe lists the machine's profiles too; they all run the candidate copy.
  if (mode === 'probe') ready.packRoots = Object.fromEntries(names.map(name => [name, pack]));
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
  const definition = role => path.join(configDir, 'agents', roles[role].name + '.md');
  const started = new Date(Date.now() - 1000).toISOString();
  function installed(file, content) {
    write(file, file === pointer ? JSON.stringify(content, null, 2) + '\n' : content);
    fs.utimesSync(file, 1, 1);
  }
  installed(pointer, ready);
  installed(hook.path, hook.bytes);
  for (const role of Object.keys(roles)) installed(definition(role), roles[role].bytes);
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
  // The collector inherits NODE_OPTIONS. Cover hosts where guardScratch cannot
  // read ps, including an interrupted test that never reaches its finally.
  const watchdog = dispatch && write(path.join(home, 'collector-watch.cjs'),
    "if (process.argv.includes('--foreground')) " + ownerWatchdog());
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const env = { ...clean, HOME: home, PATH: binDir + path.delimiter + (clean.PATH ?? ''), CLAUDE_CONFIG_DIR: configDir, CLAUDE_SESSION_ID: session,
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href, MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '' };
  if (watchdog) env.NODE_OPTIONS += ' --require=' + JSON.stringify(watchdog);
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
    const effective = mode === 'probe' && args[0] === wb ? [...args, '--probe'] : args;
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
  const tools = role => role.tools.filter(tool => tool.startsWith('mcp__'));
  const parentTools = [...new Set([linear + 'get_project', ...tools(role)])];
  const read = create ? use('read', linear + 'get_team', { query: 'Q' }) : use('read', linear + 'get_project', { query: record.id });
  const response = create ? { key: 'Q', id: team } : record;
  const call = use('launch', 'Agent', { subagent_type: role.name, prompt: 'mono-workbench ' + JSON.stringify(order) });
  const parent = [listing([role.name]), delta(parentTools), delta(['mcp__claude_ai_Linear__get_project']), read, answer('read', response)];
  const initial = [delta(tools(role)), delta([]), listing(role.helpers)];
  const agent = 'a1';
  const child = id === 'qa' && mode === 'work' ? [...initial] : [original(call.input.prompt), ...initial];
  if (id !== 'qa') child.push(...loadLinear(create ? 'get_team' : 'get_project'));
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
    const cmd = JSON.parse(definitionParts(name.bytes).fields.get('hooks')).PreToolUse.at(-1).hooks[0].command;
    // Run the exact generated hook from a private script. Neither the
    // temporary directory nor tool arguments become shell source via -c.
    assert.ok(name.name.startsWith('mono-' + product + '-wb-'));
    assert.equal(cmd, 'node ' + shellWord(hook.path) + ' --workbench ' + name.name + ' || exit 2');
    const payload = { session_id: session, transcript_path: main, cwd, hook_event_name: 'PreToolUse',
      agent_id: agentId, agent_type: name.name, tool_use_id: part.id, tool_name: part.name, tool_input: part.input, ...overrides };
    const hookInfo = fs.lstatSync(hook.path, { throwIfNoEntry: false });
    if (realHookRan && canUseRunner() && hookInfo?.isFile() && fs.realpathSync(hook.path) === hook.path &&
        fs.readFileSync(hook.path, 'utf8') === hook.bytes) {
      const res = getRunner().call({
        kind: 'guard', name: name.name, payload, pointer,
        missing: mode === 'work' ? NOT_INSTALLED + '. Сверьте установку.' : '',
      });
      if (!res.fallback) return res;
    }
    realHookRan = true;
    const script = write(path.join(home, 'pre-tool-use.sh'), cmd + '\n');
    return spawnSync('/bin/sh', [script], options(payload));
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
      if (/__(save_|create_|prepare_)/.test(part.name)) stats.writes++;
      if (result) child.push(part.name === 'ToolSearch' ? schemaResult(part.id, part.input.query.slice(7)) : answer(part.id, result));
    }
    sync();
  }
  return { cwd, root, shared, binding, file, sessionFile, registration, definition, roles, role, started, run, parent, child, main, meta, sync, call, logs,
    agent, base, before, launch, after, finish, hookRun, action, stats, installed, ready, pointer, env };
}

test('any profile name: claude-work with agents linked to ~/.claude launches, a missing install is named plainly', t => {
  const f = fixture(t, 'claude-work', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const alias = path.join(f.env.HOME, 'home-alias');
  fs.symlinkSync(f.env.HOME, alias);
  f.env.CLAUDE_CONFIG_DIR = path.join(alias, '.claude-work');
  const started = ok(f.launch());
  assert.equal(started.name, f.role.name);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(f.run([wb, 'product'])).product, 'demo');
  const resolver = path.join(pack, 'scripts/workbench-install.mjs');
  assert.equal(f.run([resolver]).stdout.trim(), pack);
  refused(f.run([path.join(depot, 'scripts/workbench.mjs'), 'product']), /не совпадает пакет/, 1);
  f.parent.push(f.call);
  const own = use('own', linear + 'get_project', { query: project });
  f.child.push(own);
  f.sync();
  ok(f.hookRun(own));
  ok(f.hookRun(own, { transcript_path: path.join(alias, path.relative(f.env.HOME, f.main)) }));
  const probe = fixture(t, 'claude', 'handoff', 'probe');
  fs.unlinkSync(probe.pointer);
  refused(probe.hookRun(probe.call), /защита недоступна\. Восстановите установку и повторите проверку/);
  const neighbor = fs.readdirSync(path.dirname(f.definition('handoff')))
    .find(file => file.endsWith('-handoff.md') && file !== f.role.name + '.md').slice(0, -3);
  f.parent[0] = listing([f.role.name, neighbor]);
  f.sync();
  refused(f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
    '--config', f.file, '--name', neighbor, '--definition', path.join(path.dirname(started.definition), neighbor + '.md'),
    '--session-started', started.started, ...f.before]), /роль|помощник|определение/, 1);
  f.parent[0] = listing([neighbor]);
  f.sync();
  refused(f.launch(), /точного имени/, 1);
  fs.rmSync(f.pointer);
  write(path.join(f.shared, 'landing/install/v1.progress.json'), { outcome: 'installing' });
  refused(f.hookRun(own), /на этой машине не установлен/);
  refused(f.run([resolver]), /на этой машине не установлен/, 1);
  refused(f.launch(), /на этой машине не установлен/, 1);
  const g = fixture(t, 'claude-work');
  g.env.CLAUDE_CONFIG_DIR = path.join(g.env.HOME, '.claude-other');
  fs.cpSync(path.join(g.env.HOME, '.claude-work'), g.env.CLAUDE_CONFIG_DIR, { recursive: true });
  refused(g.launch(), /не подготовлен для Workbench/, 1);
  const extra = path.join(g.env.HOME, 'extra-cache');
  fs.cpSync(pack, extra, { recursive: true });
  refused(g.run([path.join(extra, 'scripts/workbench-install.mjs')]), /не подготовлен для Workbench/, 1);
});

test('unconfirmed cloud Figma blocks only its own role without exact operations', t => {
  const f = fixture(t, 'claude-work', 'design-figma');
  const missing = 'mcp__claude_ai_Figma__whoami';
  const handoff = f.roles.handoff;
  f.parent.push(listing([handoff.name]), delta([...handoff.tools.filter(name => name.startsWith('mcp__')),
    'mcp__figma__whoami'].filter(name => !f.parent[1].attachment.addedNames.includes(name)), [missing]));
  f.sync();
  refused(f.launch(), /нет обязательного инструмента mcp__claude_ai_Figma__whoami/, 1);
  assert.equal(ok(f.run([wb, 'before', ...f.before, '--role', 'handoff'])).name, handoff.name);
  f.parent.push(delta([missing]));
  f.sync();
  assert.equal(ok(f.launch()).name, f.role.name);
});

for (const profile of ['claude', 'claude-depot']) {
  test(profile + ' shared team refuses a real sibling assignment in work mode before launch, hook and parent write', t => {
    const targets = { projectIds: [project], standaloneIssueIds: [issue], initiativeIds: [] };
    const f = fixture(t, profile, 'handoff', 'work', false, 'demo', targets);
    ok(f.launch());
    const sibling = { ...record, id: 'P-Q-24', uuid: other };
    const order = { target: { project: sibling.id, projectId: other }, read: 'sibling' };
    f.parent.push(use('sibling', linear + 'get_project', { query: sibling.id }), answer('sibling', sibling));
    f.before[3] = JSON.stringify(order.target);
    f.before[5] = order.read;
    f.sync();
    refused(f.launch(), /targets/, 1);
    refused(f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'],
      { project: other, team, title: 'foreign task' }), /targets/, 1);
    f.call.input.prompt = 'mono-workbench ' + JSON.stringify(order);
    f.child[0] = original(f.call.input.prompt);
    f.parent.push(f.call);
    f.action(use('wrong', linear + 'get_project', { query: sibling.id }), null, /targets/);
    assert.equal(f.stats.writes, 0);
  });

  test(profile + ' private QA probe reads its own definition without requesting issue access', t => {
    const f = fixture(t, profile, 'qa', 'probe');
    const started = ok(f.launch());
    const check = (...args) => f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check',
      '--host', 'claude-code', '--role', 'qa', '--delegated', '--config', f.file, '--name', started.name,
      '--definition', started.definition, '--session-started', started.started, ...f.before, ...args]);
    assert.equal(ok(check('--probe')).mode, 'claude-agent');
    assert.notEqual(check().status, 0);
    f.parent.push(f.call);
    f.action(use('issue', linear + 'get_issue', { id: task.id }), null, /вне разрешений/);
    f.action(use('config', 'Read', { file_path: f.file }), null, /определение/);
    f.action(use('self', 'Read', { file_path: f.definition('qa') }), {});
    f.finish();
    ok(f.after());
  });

  test(profile + ' Handoff checks its own connection and the nested scout reads by uuid, without design', t => {
    const f = fixture(t, profile, 'handoff', 'probe');
    const launched = ok(f.launch());
    assert.equal(launched.order, f.call.input.prompt);
    f.parent.push(f.call);
    f.action(use('early', 'Read'), null, /сначала/);
    f.action(use('schema', 'ToolSearch', { query: 'select:' + linear + 'get_project' }), {});
    f.action(use('check', linear + 'get_project', { query: record.id }), record);
    f.action(use('other-project', linear + 'get_project', { query: other }), null, /пробы/);
    f.action(use('snoop', 'Read', { file_path: f.file }), null, /определение/);
    f.action(use('glob', 'Glob', { pattern: '*' }), null, /определение/);
    f.action(use('self', 'Read', { file_path: f.definition('handoff') }), {});
    const scout = f.roles['handoff-linear-scout'];
    f.action(use('foreign', 'Agent', { subagent_type: 'general-purpose' }), null, /чужой помощник/);
    f.action(use('scout', 'Agent', { subagent_type: scout.name, prompt: 'read project' }), {});
    const nested = [original('read project'), delta([linear + 'get_project']), ...loadLinear('get_project'), use('own', linear + 'get_project', { query: project })];
    const meta = { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name };
    const log = f.base('b1') + '.jsonl';
    write(f.base('b1') + '.meta.json', meta);
    write(log, f.logs(nested, 'b1', scout));
    ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
    nested.push(answer('own', record), use('return', 'SubagentHandback', { summary: 'ok' }));
    write(log, f.logs(nested, 'b1', scout));
    ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
    nested.push(answer('return', { delivered: true }));
    write(log, f.logs(nested, 'b1', scout));
    write(f.base('b1') + '.meta.json', { ...meta, finished: true });
    ok(f.after(scout, 'b1', 'scout'));
    f.child.push(delta([], [linear + 'get_project']), delta([linear + 'get_project']));
    f.sync();
    refused(f.after(scout, 'b1', 'scout'), /подключение|инструменты/, 1);
    write(log, f.logs(nested.slice(0, -1), 'b1', scout));
    refused(f.hookRun(nested.at(-2), {}, scout, 'b1'), /подключение|инструменты/);
    f.child.splice(-2);
    f.sync();
    write(log, f.logs(nested, 'b1', scout));
    for (const source of [f.parent, f.child]) {
      source.push(use('new-owner', linear + 'get_project', { query: record.id }), answer('new-owner', { ...record, teams: [{ id: other }] }));
      f.sync();
      refused(f.after(scout, 'b1', 'scout'), /цель|противоречие/, 1);
      write(log, f.logs(nested.slice(0, -1), 'b1', scout));
      refused(f.hookRun(nested.at(-2), {}, scout, 'b1'), /цель|противоречие/);
      source.splice(-2);
      f.sync();
      write(log, f.logs(nested, 'b1', scout));
      ok(f.after(scout, 'b1', 'scout'));
    }
    nested.push(use('write', linear + 'save_comment', { projectId: project }));
    write(log, f.logs(nested, 'b1', scout));
    refused(f.hookRun(nested.at(-1), {}, scout, 'b1'), /разрешений/);
    write(f.base('b1') + '.meta.json', { ...meta, parentAgentId: 'wrong' });
    refused(f.hookRun(nested.at(-1), {}, scout, 'b1'));
    f.finish();
    ok(f.after());
    f.child.at(-1).is_error = true;
    f.sync();
    refused(f.after(), /передач/, 1);
    f.child.pop();
    f.sync();
    refused(f.after(), /передач/, 1);
    f.child.push(answer('done', { delivered: true }));
    f.meta.finished = false;
    f.sync();
    refused(f.after(), /завершения/, 1);
    f.child.push(use('forbidden', 'Agent', { subagent_type: 'general-purpose' }));
    f.sync();
    refused(f.after(), /чужой помощник/, 1);
    assert.equal(f.stats.writes, 0);
  });
}

for (const profile of ['claude', 'claude-depot']) test(profile + ' distinguishes host notices from actual assignments', t => {
  const f = fixture(t, profile);
  f.parent.push(f.call);
  const reminder = notice('<system-reminder>Use SubagentHandback</system-reminder>');
  f.child.splice(2, 0, reminder);
  const schema = use('schema', 'ToolSearch', { query: 'select:' + linear + 'get_project' });
  f.action(schema, {});
  f.action(use('read', linear + 'get_project', { query: project }), record);
  const write = use('update', linear + 'save_issue', { project, team });
  for (const extra of [{ ...reminder, rowSource: 'recorded' }, { ...reminder, isMeta: false }]) {
    f.child.splice(3, 0, extra);
    f.action(write, null, /передачи/);
    f.child.splice(3, 1);
  }
  const first = f.child[0];
  f.child[0] = { ...first, rowSource: 'unknown' };
  f.action(write, null, /поручение/);
  f.child[0] = original('edit the project instead');
  f.action(write, null, /поручение/);
  f.finish();
  refused(f.after(), /поручение/, 1);
  f.child[0] = first;
  f.child.push(notice('[handback-send-enforce] test'));
  f.sync();
  ok(f.after());
  f.child.find(e => e.tool_use_id === 'schema').is_error = true;
  f.sync();
  refused(f.after(), /ToolSearch/, 1);
  assert.equal(f.stats.writes, 0);
});

// Shape observed in two independent Linear MCP publications and fresh
// get_issue reads (MONO-809, comment f4bdbde0). All values are synthetic.
// Check this contract separately, before exercising the loopback transport.
function publicationSample(upload, key) {
  const assetUrl = 'https://uploads.linear.app/sample/recording';
  const title = upload.filename;
  const headers = { 'content-type': upload.contentType, 'x-goog-content-length-range': upload.size + ',' + upload.size,
    'cache-control': 'public, max-age=31536000', 'Content-Disposition': 'attachment; filename="' + title + '"' };
  const prepared = { issueId: upload.issue, assetUrl, expiresInSeconds: 60, nextAction: 'PUT',
    uploadRequest: { method: 'PUT', url: 'https://storage.googleapis.com/uploads.linear.app/sample/recording?test=put', headers },
    finalize: { tool: 'create_attachment_from_upload', input: { issue: key, assetUrl, title } } };
  const created = { id: '00000000-0000-4000-b000-000000000006', title, url: assetUrl + '?test=1' };
  const resource = { ...created, subtitle: null, url: assetUrl + '?test=2' };
  return { prepared, created, resource };
}

test('observed QA response shapes allow a rotating query only for the exact Linear resource', () => {
  const s = linearScope(binding, { projectId: project, issue: task.id, issueId: issue }, 'qa');
  for (const id of [task.id, issue]) s.result('get_issue', { id }, { ...task, attachments: [] });
  const upload = { issue, filename: 'recording', size: 100, contentType: 'video/mp4' };
  const { prepared, created, resource } = publicationSample(upload, task.id);
  const { assetUrl, finalize, uploadRequest } = prepared;
  const prepare = data => s.result('prepare_attachment_upload', upload, data);
  const create = { issue, title: upload.filename, assetUrl };
  const attach = data => s.result('create_attachment_from_upload', create, data);
  const missing = { ...prepared };
  delete missing.issueId;
  assert.throws(() => prepare(missing));
  for (const wrong of [{ issueId: other }, { uploadRequest: { ...uploadRequest, method: 'GET' } },
    { uploadRequest: { ...uploadRequest, headers: { data: 1 } } },
    ...[{ issue: other }, { title: 'other' }, { assetUrl: created.url }].map(input =>
      ({ finalize: { ...finalize, input: { ...finalize.input, ...input } } }))]) {
    assert.throws(() => prepare({ ...prepared, ...wrong }));
  }
  for (const url of ['https://example.invalid/put', 'http://storage.googleapis.com/uploads.linear.app/sample/recording',
    'https://storage.googleapis.com/foreign/sample/recording', 'https://storage.googleapis.com/uploads.linear.app/other',
    uploadRequest.url.split('?')[0] + '?', uploadRequest.url + '#other', uploadRequest.url.replace('storage', 'other@storage')]) {
    assert.throws(() => prepare({ ...prepared, uploadRequest: { ...uploadRequest, url } }));
  }
  const substitute = ['https://uploads.linear.app.evil.invalid/sample/recording', 'https://user@uploads.linear.app/sample/recording',
    'http://uploads.linear.app/sample/recording', assetUrl + '?test=1', assetUrl + '#other', assetUrl + '/../recording'];
  for (const url of substitute) {
    assert.throws(() => prepare({ ...prepared, assetUrl: url, finalize: { ...finalize, input: { ...finalize.input, assetUrl: url } } }));
    if (!url.includes('?')) assert.throws(() => attach({ ...created, url }));
  }
  assert.throws(() => attach({ ...created, url: assetUrl + '2' }));
  prepare(prepared);
  assert.throws(() => s.check('create_attachment_from_upload', { ...create, assetUrl: created.url }));
  s.check('create_attachment_from_upload', create);
  attach(created);
  assert.notEqual(resource.url, created.url);
  s.result('get_issue', { id: issue }, { ...task, attachments: [resource] });
});

// The test recording never leaves loopback. No live URL or credential.
async function attachmentService(t, upload) {
  const { prepared, created, resource } = publicationSample(upload, upload.issue);
  const { headers } = prepared.uploadRequest;
  let stored;
  const service = createServer(async (req, res) => {
    if (req.url === '/file' && req.method === 'GET' && stored) return res.end(stored);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.method !== 'PUT' || req.url !== '/put' || bytes.length !== upload.size ||
        !Object.entries(headers).every(([key, value]) => req.rawHeaders[req.rawHeaders.indexOf(key) + 1] === value)) {
      res.writeHead(403).end();
      return;
    }
    stored = bytes;
    res.writeHead(201).end();
  });
  service.listen(0, '127.0.0.1');
  t.after(() => service.close());
  await once(service, 'listening');
  const base = 'http://127.0.0.1:' + service.address().port;
  return { prepared, put: base + '/put', download: base + '/file', resource, link() { assert.ok(stored); return created; } };
}

for (const profile of ['claude', 'claude-depot']) {
  test(profile + ' Idea creates once, requires the returned UUID before writes, and checks the team on read-back', t => {
    const f = fixture(t, profile, 'idea', 'work', true);
    const create = { name: 'test', addTeams: [team] };
    const before = input => f.run([wb, 'before', ...f.before, '--tool', linear + 'save_project'], input);
    ok(before(create));
    refused(before({ ...create, addTeams: [other] }), /цель/, 1);
    ok(f.launch());
    f.parent.push(f.call);
    f.action(use('new', linear + 'save_project', create), null, /создание/);
    f.action(use('team', linear + 'get_team', { query: 'Q' }), { id: team, key: 'Q' });
    for (const wrong of [{ addTeams: [other] }, { setTeams: [team] }, { leadTeam: other }, { addTeams: [team, other] }]) {
      f.action(use('bad', linear + 'save_project', { ...create, ...wrong }), null, /цель|создание/);
    }
    assert.equal(f.stats.writes, 0);
    f.action(use('new', linear + 'save_project', create), { id: record.id, uuid: project, url: record.url });
    refused(f.launch(), /уже поручено/, 1);
    f.action(use('early', 'Bash'), null, /сначала/);
    f.action(use('key', linear + 'get_project', { query: record.id }), null, /цель/);
    f.action(use('retry', linear + 'save_project', create), null, /создание/);
    f.action(use('readback', linear + 'get_project', { query: project }), record);
    f.action(use('update', linear + 'save_project', { id: project, summary: 'test' }), record);
    f.action(use('document', linear + 'save_document', { project, title: 'test' }), { id: other, url: 'https://linear.app/test-space/document/test', project: { id: project } });
    const brief = { id: other, url: 'https://linear.app/test-space/document/test', project: { id: project } };
    f.action(use('read-brief', linear + 'get_document', { id: other }), brief);
    f.parent.push(use('move-brief', linear + 'get_document', { id: other }),
      answer('move-brief', { ...brief, project: { id: team } }));
    f.action(use('edit-brief', linear + 'save_document', { id: other }), null, /цель/);
    f.parent.splice(-2);
    f.action(use('comment', linear + 'save_comment', { projectId: project, body: 'test' }), { id: other });
    f.finish();
    ok(f.after());
    assert.equal(f.stats.writes, 4);
  });

  test(profile + ' launch-claude admits only the exact QA hook, binds the report and prepared upload to its verified issue', async t => {
    const f = fixture(t, profile, 'qa', 'work', false, profile === 'claude' ? 'mono-agent-workflow' : 'demo');
    const head = '1'.repeat(40);
    const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
    const launch = (root = f.root) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
      '--root', root, '--issue', task.id, '--head', head, '--definition', f.definition('qa'), '--name', f.role.name,
      '--session-started', f.started, '--recording', 'cast', ...f.before]);
    const sibling = path.join(path.dirname(f.root), 'sibling');
    fs.mkdirSync(sibling);
    const neighbor = writeQaFixtureInputs({ root: sibling, issue: task.id, head, base: '2'.repeat(40) });
    const siblingFiles = fs.readdirSync(sibling, { recursive: true });
    refused(launch(sibling), /состояние QA/, 1);
    assert.deepEqual(fs.readdirSync(sibling, { recursive: true }), siblingFiles);
    refused(launch(), /get_issue/, 1);
    f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }), answer('assigned-qa', { ...task, uuid: other }));
    f.sync();
    refused(launch(), /цель/, 1);
    assert.equal(fs.existsSync(path.join(qa.dir, 'task-launch.json')), false);
    f.parent.pop();
    f.parent.push(answer('assigned-qa', task));
    f.sync();
    const expectation = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench, issueId: issue, projectId: project };
    const publish = file => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root,
      '--issue', task.id, '--head', head, '--part', 'expected', '--file', file]);
    const expectedFile = path.join(qa.dir, 'task-expected.json');
    const originalExpected = fs.readFileSync(expectedFile);
    refused(publish(path.join(neighbor.dir, 'task-expected.json')), /ожидания/, 1);
    for (const change of [{ issueId: other }, { workbench: { ...expectation.workbench, product: 'other' } },
      { projectId: other }, { evidenceRoot: neighbor.dir }])
      refused(publish(write(path.join(f.root, 'expected.json'), { ...expectation, ...change })), /ожидания|цель/, 1);
    assert.deepEqual(fs.readFileSync(expectedFile), originalExpected);
    refused(launch(), /QA.*get_issue.*ожидания/, 1);
    ok(publish(write(path.join(f.root, 'expected.json'), expectation)));
    const foreign = f.role.bytes.replace(/^hooks: .+$/m, 'hooks: {"PreToolUse":[]}');
    f.installed(f.definition('qa'), foreign);
    refused(launch(), /qa/, 1);
    assert.equal(fs.existsSync(path.join(qa.dir, 'task-launch.json')), false);
    f.installed(f.definition('qa'), f.role.bytes);
    const opened = ok(launch());
    const started = opened.launch;
    const progress = (...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'progress', 'start',
      '--config', f.file, '--root', f.root, '--issue', task.id, '--head', head, ...args]);
    refused(progress(), /id/, 1);
    refused(progress('--launch-id', other), /id/, 1);
    assert.equal(ok(progress('--launch-id', started.id)).action, 'resume');
    const file = opened.progress.file;
    const pass = JSON.parse(fs.readFileSync(file));
    assert.equal(pass.launchId, started.id);
    const mutate = (action, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'progress', action,
      '--root', f.root, '--issue', task.id, '--head', head, '--pass', String(pass.pass), ...args]);
    const operations = [['step', '--item', 'C1', '--result', 'passed'], ['pause', '--reason', 'limit']];
    if (profile === 'claude') {
      for (const [action, ...args] of operations) refused(mutate(action, ...args), /id/, 1);
      const otherSession = { ...started, workbench: { ...started.workbench, session: other } };
      write(opened.launchFile, otherSession);
      for (const [action, ...args] of operations)
        refused(mutate(action, '--launch-id', started.id, ...args), /поручения QA/, 1);
      write(opened.launchFile, started);
      // New launch already committed, but a crash left the prior progress file.
      const old = { ...pass, launchId: other };
      write(file, old);
      for (const result of [progress('--launch-id', started.id),
        ...operations.map(([action, ...args]) => mutate(action, '--launch-id', started.id, ...args))]) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /другому запуску/);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(file)), old);
      write(file, pass);
      for (const [action, ...args] of operations) ok(mutate(action, '--launch-id', started.id, ...args));
    }
    assert.equal(started.agent, f.role.name);
    assert.equal(started.workbench.root, f.root);
    assert.ok(!fs.existsSync(path.join(neighbor.dir, 'task-launch.json')));
    const command = (cmd, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), cmd,
      '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', started.id, ...args]);
    const check = cmd => command(cmd, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
    const user = content => ({ type: 'user', message: { content } });
    const send = (id, message) => {
      f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
      f.child.push(user(message));
    };
    const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
      stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + ok(f.launch()).order;
    f.parent.push(f.call, answer('launch', { agentId: f.agent }));
    f.child.push(original(f.call.input.prompt), reply('Готов'));
    f.sync();
    ok(check('verify-claude'));
    const read = use('read', linear + 'get_issue', { id: task.id });
    f.action(read, null, /полного задания/);
    const assignment = 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.mainVideo + '\nВыполни mono:qa';
    f.child.push(notice(assignment));
    f.action(read, null, /полного задания/);
    f.child.pop();
    f.child.push(user(assignment));
    f.action(read, null, /передачи/);
    f.child.pop();
    send('ordinary', 'Only acknowledge this message');
    f.child.push(user(assignment));
    f.action(read, null, /передачи/);
    f.parent.splice(-2);
    f.child.splice(-2);
    f.child.splice(4, 0, user(assignment));
    f.action(read, null, /передачи/);
    f.child.splice(4, 1);
    send('assignment', assignment);
    const prompt = f.call.input.prompt;
    // Both messages agree, but contradict the immutable QA launch.
    f.call.input.prompt = prompt.replace(issue, other);
    f.child[3] = original(f.call.input.prompt);
    f.action(read, null, /поручение/);
    f.call.input.prompt = prompt;
    f.child[3] = original(prompt);
    f.action(read, task);
    f.action(use('uuid', linear + 'get_issue', { id: issue }), task);
    f.action(use('early', linear + 'save_comment', { issueId: issue }), null, /активного хода/);
    qa.config = readGateConfig(f.file);
    qa.mainVideo = started.mainVideo;
    writeFixtureVideo(qa.mainVideo);
    const report = fixtureReport(qa, opened);
    publishPassFile({ ...qa, part: 'report', value: report });
    if (opened.progress) {
      const settled = settlePass(qa);
      assert.equal(settled.action, 'closed', settled.reason);
      const restart = progress('--launch-id', started.id);
      assert.notEqual(restart.status, 0);
      assert.match(restart.stderr, /launch-claude/);
    }
    const reportText = value => '\n`````json\n' + JSON.stringify(value) + '\n`````';
    const handback = use('final-handback', 'SubagentHandback', { summary: 'ok' });
    const delivered = answer('final-handback', { delivered: true });
    const noticeRow = notice('[handback-send-enforce] test');
    const signed = reply(reportText(report));
    const thinking = reply('');
    thinking.message.content = [{ type: 'thinking' }];
    const native = use('native', 'SubagentHandback', { message: reportText(report) });
    // 12 private calls across both profiles (MONO-809, de14346f):
    // one text part containing JSON {success:true, message:string}.
    // Empty stand-ins for non-QA calls are not report receipts.
    const receipt = answer('native', { success: true, message: 'ok' });
    const substitute = use('native', 'SubagentHandback', { message: reportText({ ...report, certificate: 'changed' }) });
    const wrong = reply(reportText({ ...report, certificate: 'different' }));
    for (const invalid of [
      [signed],
      [signed, noticeRow],
      [wrong, noticeRow, handback, delivered],
      [substitute, receipt],
      [native, answer('other-id', { success: true })],
      [native, answer('native', { success: false })],
      [native, answer('native', { success: true, delivered: false })],
      [native, answer('native', {})],
      [use('native', 'SubagentHandback', { message: reportText(report) + reportText(report) }), receipt],
      [signed, noticeRow, thinking, substitute, receipt],
      [signed, noticeRow, thinking, use('native', 'SubagentHandback', { message: 'different' }), receipt],
      [wrong, signed, noticeRow, handback, delivered],
      [signed, noticeRow, handback],
      [signed, noticeRow, handback, { ...delivered, is_error: true }],
      [signed, noticeRow, handback, answer('final-handback', { delivered: false })],
      [signed, noticeRow, use('extra', 'Read', { file_path: qa.mainVideo }), answer('extra', {}), handback, delivered],
    ]) {
      f.child.push(...invalid);
      f.sync();
      assert.notEqual(check('publication-claude-begin').status, 0);
      f.child.splice(-invalid.length);
    }
    for (const valid of [[signed, noticeRow, handback, delivered], [native, receipt]]) {
      f.child.push(...valid);
      f.sync();
      const rehearsal = ok(check('publication-claude-begin'));
      ok(command('publication-claude-end', '--token', rehearsal.token));
      f.child.splice(-valid.length);
    }
    const pause = use('pause', 'SubagentHandback', { message: 'Нужно продолжение проверки' });
    f.child.push(pause, answer('pause', { success: true, message: 'ok' }));
    f.sync();
    assert.notEqual(check('publication-claude-begin').status, 0);
    send('resume', 'Продолжи тот же проход и верни полный отчёт');
    f.child.push(reply('Ожидаю повторного запуска стенда'), noticeRow,
      use('summary-pause', 'SubagentHandback', { summary: 'pause' }),
      answer('summary-pause', { success: true, message: 'ok' }));
    f.sync();
    assert.notEqual(check('publication-claude-begin').status, 0);
    send('resume-again', 'Стенд готов, заверши исходную проверку');
    f.child.push(use('only-summary', 'SubagentHandback', { summary: 'Стенд недоступен' }),
      answer('only-summary', { success: true, message: 'ok' }));
    f.sync();
    assert.notEqual(check('publication-claude-begin').status, 0);
    // QA has no helpers. Claude restores tools without sending an agent listing.
    f.child.push(boundary, summary, delta(f.child[0].attachment.addedNames));
    send('last-resume', 'Продолжи и заверши исходную проверку');
    f.child.push(...(profile === 'claude' ? [signed, noticeRow, thinking, handback, delivered] : [native, receipt]));
    // Compaction may also occur after the handback, before publication.
    f.child.push(boundary, summary, delta(f.child[0].attachment.addedNames));
    f.sync();
    let turn = ok(check('publication-claude-begin'));
    send('publication-' + turn.turn, turn.prompt);
    const body = formatQaPublication({ ...qa, launchId: started.id });
    const title = path.basename(qa.mainVideo);
    const upload = { issue, filename: title, contentType: 'application/x-asciicast', size: fs.statSync(qa.mainVideo).size };
    const server = await attachmentService(t, upload);
    const { prepared } = server;
    const { assetUrl, uploadRequest } = prepared;
    for (const [op, args] of [
      ['save_comment', { issueId: other, body }], ['save_comment', { issueId: issue, projectId: project, body }],
      ['save_comment', { issueId: issue, body: 'changed' }], ['prepare_attachment_upload', { ...upload, issue: other }],
      ['save_issue', { id: issue }],
    ]) f.action(use('bad', linear + op, args), null, /цель|разрешений|загрузки|отчёта/);
    assert.equal(f.stats.writes, 0);
    f.action(use('list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
    const prep = use('too-soon', linear + 'prepare_attachment_upload', upload);
    f.action(prep, null, /ресурс/);
    const earlyComment = use('missing-resources', linear + 'save_comment', { issueId: issue, body });
    f.action(earlyComment, null, /ресурс/);
    f.child.push(use('duplicate-files', linear + 'get_issue', { id: issue }),
      answer('duplicate-files', { ...task, attachments: [server.resource, { ...server.resource, id: other }] }));
    f.action(earlyComment, null, /ресурс|вложени/);
    f.child.splice(-2);
    f.action(use('resources', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    f.action(use('wrong-title', linear + 'prepare_attachment_upload', { ...upload, title: 'other' }), null, /другое вложение/);
    f.action(use('missing', linear + 'create_attachment_from_upload', { issue, title, assetUrl }), null, /загрузки/);
    for (const comments of [[{ id: other, body: 'changed ' + started.id }], [{ id: other, body }, { id: issue, body }]]) {
      f.child.push(use('existing', linear + 'list_comments', { issueId: issue }),
        answer('existing', { comments, hasNextPage: false }));
      f.action(prep, null, /отчёт/);
      f.child.splice(-2);
    }
    f.child.push(use('existing', linear + 'list_comments', { issueId: issue }),
      answer('existing', { comments: [{ id: other, body: 'different ' + started.id }], hasNextPage: false }));
    f.action(use('collision', linear + 'save_comment', { issueId: issue, body }), null, /изменённый отчёт/);
    f.child.push(use('disappeared', linear + 'list_comments', { issueId: issue }),
      answer('disappeared', { comments: [], hasNextPage: false }));
    f.action(use('stale', linear + 'save_comment', { issueId: issue, body }), null, /уже опубликован/);
    f.child.splice(-4);
    // A transient read error invalidates proof but leaves a retry possible.
    f.action(use('no-resources', linear + 'get_issue', { id: issue }), { isError: true });
    f.action(earlyComment, null, /ресурс|чтени/);
    // Start a new publication turn after reading both empty lists.
    f.child.push(reply('Проверь ещё раз'));
    f.sync();
    ok(command('publication-claude-end', '--token', turn.token));
    turn = ok(check('publication-claude-begin'));
    f.action(prep, null, /нет поручения текущего хода публикации/);
    send('publication-' + turn.turn, turn.prompt);
    f.action(prep, null, /ресурс|страниц/);
    f.action(use('fresh-resources', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    f.action(prep, null, /страниц/);
    f.action(use('fresh-pages', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
    for (const [op, args, data] of [
      ['list_comments', { issueId: issue }, { comments: [{ id: other, body }], hasNextPage: false }],
      ['get_issue', { id: issue }, { ...task, attachments: [server.resource, { ...server.resource, id: other }] }],
    ]) {
      f.parent.push(use('parallel', linear + op, args), answer('parallel', data));
      f.action(earlyComment, null, /отчёт|вложени/);
      f.parent.splice(-2);
    }
    assert.equal(f.stats.writes, 0);
    f.action(use('comment', linear + 'save_comment', { issueId: issue, body }));
    const saved = { id: other, body, parentId: null, attachments: [], createdAt: f.started, updatedAt: f.started,
      resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
    const comments = { comments: [saved], hasNextPage: false };
    for (const contradiction of [{ issue: { id: other } }, { project: { id: other } },
      { issueId: other }, { parentId: issue }, { body: 'wrong' }, { success: false, issue: { id: other } }]) {
      f.child.push(answer('comment', { id: other, ...contradiction }));
      f.action(use('read-contradiction', linear + 'list_comments', { issueId: issue }), null, /цель/);
      f.child.pop();
    }
    if (profile === 'claude') f.child.push({ ...answer('comment', {}), content: 'unreadable' });
    f.action(use('duplicate', linear + 'save_comment', { issueId: issue, body }), null, /результата|сверьте/);
    if (profile === 'claude') {
      f.action(use('failed-read', linear + 'list_comments', { issueId: issue }), { is_error: true });
      f.action(use('errors', linear + 'list_comments', { issueId: issue }), { errors: ['refused'] });
      f.action(use('empty', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
      f.child.push(reply('Нужна повторная сверка'));
      f.sync();
      ok(command('publication-claude-end', '--token', turn.token));
      turn = ok(check('publication-claude-begin'));
      send('publication-' + turn.turn, turn.prompt);
    }
    f.child.push(use('first-reply', linear + 'list_comments', { issueId: issue }),
      answer('first-reply', { ...comments, comments: [{ ...saved, parentId: issue }] }));
    f.action(use('unrelated-thread', linear + 'get_issue', { id: issue }), null, /у отчёта QA другой родитель/);
    f.child.splice(-2);
    f.action(use('first-page', linear + 'list_comments', { issueId: issue }),
      { ...comments, cursor: other, hasNextPage: true });
    f.action(use('premature', linear + 'prepare_attachment_upload', upload), null, /сверьте/);
    f.action(use('second-page-error', linear + 'list_comments', { issueId: issue, cursor: other }), { is_error: true });
    f.child.push(use('reply-only', linear + 'list_comments', { issueId: issue }),
      answer('reply-only', { ...comments, comments: [{ ...saved, parentId: issue }] }));
    f.action(use('from-reply', linear + 'prepare_attachment_upload', upload), null, /родител/);
    f.child.splice(-2);
    f.action(use('recover', linear + 'list_comments', { issueId: issue }), comments);
    if (profile === 'claude-depot') {
      for (const receipt of [{ id: other, issue: { id: issue + 'X' } }, { id: issue, body }]) {
        f.child.push(answer('comment', receipt));
        f.action(use('after-late', linear + 'get_issue', { id: issue }), null, /цель|противоречие/);
        f.child.pop();
      }
      f.child.push(answer('comment', saved));
    }
    f.action(use('repeat', linear + 'save_comment', { issueId: issue, body }), null, /уже опубликован/);
    if (profile === 'claude') {
      f.action(prep, null, /ресурс/);
      f.action(use('read-retry', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    }
    f.action(use('prepare', linear + 'prepare_attachment_upload', upload), prepared);
    const downloaded = path.join(f.root, 'download.cast');
    const headers = Object.entries(uploadRequest.headers).map(([k, v]) => '-H ' + shellWord(k + ': ' + v));
    const put = ['curl -fsS -X PUT --data-binary', shellWord('@' + qa.mainVideo), ...headers,
      "-o /dev/null -w '%{http_code}'", shellWord(uploadRequest.url)].join(' ');
    const unready = use('early-attach', linear + 'create_attachment_from_upload', { issue, title, assetUrl });
    f.action(unready, null, /PUT/);
    f.child.push(use('failed', 'Bash', { command: put }), { ...answer('failed', {}), is_error: true });
    f.action(unready, null, /PUT/);
    f.child.splice(-2);
    f.child.push(use('partial', 'Bash', { command: put.replace(headers[1], '') }), { ...answer('partial', {}), content: '201' });
    f.action(unready, null, /PUT/);
    f.child.splice(-2);
    f.child.push(use('changed', linear + 'get_issue', { id: issue }),
      answer('changed', { ...task, attachments: [server.resource] }));
    f.action(use('conflicting-put', 'Bash', { command: put }), null, /уже опубликовано/);
    f.child.splice(-2);
    f.action(use('bad-put', 'Bash', { command: put.replace(uploadRequest.url, 'https://example.invalid') }), null, /PUT/);
    const copy = qa.mainVideo + '.other';
    fs.renameSync(qa.mainVideo, copy);
    fs.symlinkSync(copy, qa.mainVideo);
    f.action(use('symlink', 'Bash', { command: put }), null, /файл|запис/);
    fs.unlinkSync(qa.mainVideo);
    fs.writeFileSync(qa.mainVideo, 'changed');
    f.action(use('substitution', 'Bash', { command: put }), null, /файл|запис/);
    fs.renameSync(copy, qa.mainVideo);
    f.action(use('put', 'Bash', { command: put }));
    const { stdout } = await promisify(execFile)('curl', ['-fsS', '-X', 'PUT', '--data-binary', '@' + qa.mainVideo,
      ...Object.entries(uploadRequest.headers).flatMap(([k, v]) => ['-H', k + ': ' + v]),
      '-o', '/dev/null', '-w', '%{http_code}', server.put], { env: { PATH: '/usr/bin:/bin', HOME: f.cwd, NO_PROXY: '*' } });
    assert.equal(stdout, '201');
    f.child.push({ ...answer('put', {}), content: stdout });
    await promisify(execFile)('curl', ['--noproxy', '*', '-fsS', '-o', downloaded, server.download]);
    assert.deepEqual(fs.readFileSync(downloaded), fs.readFileSync(qa.mainVideo));
    f.action(use('wrong', linear + 'create_attachment_from_upload', { issue: other, title, assetUrl }), null, /цель/);
    f.action(use('stale', linear + 'create_attachment_from_upload', { issue, title, assetUrl: assetUrl + '2' }), null, /загрузки/);
    const attachment = server.resource;
    const attachmentId = attachment.id;
    f.action(use('attach', linear + 'create_attachment_from_upload', { issue, title, assetUrl }), server.link());
    const attachmentReceipt = f.child.pop();
    f.child.push(use('partial-list', linear + 'get_issue', { id: issue }),
      answer('partial-list', { ...task, attachments: [attachment, { id: other }] }),
      use('empty-list', linear + 'get_issue', { id: issue }), answer('empty-list', { ...task, attachments: [] }));
    f.action(use('duplicate-upload', linear + 'prepare_attachment_upload', upload), null, /сверьте|опубликовано/);
    f.child.splice(-4);
    for (const url of [assetUrl + '2', 'https://example.invalid/sample/recording']) {
      f.child.push(use('substitute', linear + 'get_issue', { id: issue }),
        answer('substitute', { ...task, attachments: [{ ...attachment, url }] }));
      f.action(use('retry', linear + 'prepare_attachment_upload', upload), null, /противоречие/);
      f.child.splice(-2);
    }
    f.child.push(use('mismatch', linear + 'get_issue', { id: issue }),
      answer('mismatch', { ...task, attachments: [{ ...attachment, title: 'wrong' }] }));
    f.action(use('retry', linear + 'prepare_attachment_upload', upload), null, /противоречие/);
    f.child.splice(-2);
    f.child.push(profile === 'claude' ? answer('attach', { id: attachmentId, title }) : attachmentReceipt);
    f.child.push(use('different-id', linear + 'get_issue', { id: issue }),
      answer('different-id', { ...task, attachments: [{ ...attachment, id: other }] }));
    f.action(use('different', linear + 'list_comments', { issueId: issue }), null, /противоречие/);
    f.child.splice(-2);
    f.action(use('again', linear + 'get_issue', { id: issue }), { ...task, attachments: [attachment] });
    f.action(use('repeated-put', 'Bash', { command: put }), null, /PUT|опубликовано/);
    const escaped = String.raw`https://storage.googleapis.com/uploads.linear.app/sample/recording\?test\=put`;
    assert.equal(escaped.replaceAll('\\', ''), uploadRequest.url);
    for (const command of [put.replace("'" + uploadRequest.url + "'", escaped), put.replace('curl ', 'curl  '), "curl -X PUT '" + uploadRequest.url + "'"]) {
      f.action(use('repeat-put', 'Bash', { command }), null, /PUT|опубликовано/);
    }
    f.action(use('check', linear + 'list_comments', { issueId: issue }), comments);
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other, attachmentId })));
    f.sync();
    ok(check('verify-claude'));
    ok(command('publication-claude-end', '--token', turn.token));
    const confirm = () => command('confirm-publication', '--body-file', write(path.join(f.root, 'readback.md'), body),
      '--comment-id', other, '--attachment-id', attachmentId, '--downloaded-file', downloaded);
    const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
    const reviewFiles = [later('files', linear + 'get_issue', { id: issue }),
      answer('files', { ...task, attachments: [attachment] })];
    const reviewComments = [later('comments', linear + 'list_comments', { issueId: issue }), answer('comments', comments)];
    for (const reads of [[], reviewFiles, reviewComments,
      [use('old', linear + 'get_issue', { id: issue }), answer('old', { ...task, attachments: [attachment] }), ...reviewComments],
      [...reviewComments, ...reviewFiles, later('pending', linear + 'get_issue', { id: issue })]]) {
      const start = f.parent.length;
      f.parent.push(...reads);
      f.sync();
      assert.notEqual(confirm().status, 0, 'independent read-back missing, pending or too early');
      f.parent.splice(start);
    }
    f.parent.push(use('before-upload', linear + 'get_issue', { id: issue }),
      answer('before-upload', { ...task, attachments: [] }), ...reviewFiles, ...reviewComments);
    f.sync();
    const firstConfirmation = ok(confirm());
    const evidence = () => fs.readdirSync(qa.dir).filter(name => name.includes('verification') ||
      name === path.basename(firstConfirmation.file)).sort().map(name => [name, fs.readFileSync(path.join(qa.dir, name))]);
    const savedConfirmation = evidence();
    assert.ok(savedConfirmation.length >= 2);
    const originalOptions = f.env.NODE_OPTIONS;
    for (const retry of [confirm, () => check('publication-claude-begin')]) {
      processTable(f, [{ host: oldWorker }, { host: oldWorker, hash: 'b'.repeat(40) }]);
      refused(retry(), /Не удалось подтвердить подпись/, 1);
      assert.deepEqual(evidence(), savedConfirmation);
    }
    f.env.NODE_OPTIONS = originalOptions;
    ok(confirm());
    f.child.splice(-1, 0, use('deleted', linear + 'list_comments', { issueId: issue }),
      answer('deleted', { comments: [], hasNextPage: false }));
    f.sync();
    assert.notEqual(confirm().status, 0);
    f.child.splice(-3, 2);
    f.child.at(-3).input.cursor = 'unread-first-page';
    f.sync();
    assert.notEqual(confirm().status, 0);
    delete f.child.at(-3).input.cursor;
    f.child.at(-1).effort = 'low';
    f.sync();
    assert.notEqual(check('verify-claude').status, 0);
    assert.notEqual(confirm().status, 0);
    f.child.at(-1).effort = f.role.effort;
    f.sync();
    const final = f.child.at(-2);
    f.child[f.child.length - 2] = answer('check', { ...comments, comments: [...comments.comments, { id: issue, body }] });
    f.sync();
    assert.notEqual(confirm().status, 0);
    f.child[f.child.length - 2] = final;
    const resources = f.child.at(-4);
    f.child[f.child.length - 4] = answer('again', { ...task, attachments: [{ ...attachment, url: 'https://example.invalid' }] });
    f.sync();
    assert.notEqual(confirm().status, 0);
    f.child[f.child.length - 4] = answer('again', { ...task, attachments: [attachment, { id: other }] });
    f.sync();
    assert.notEqual(confirm().status, 0, 'an unnamed attachment prevents confirming a unique match');
    f.child[f.child.length - 4] = resources;
    f.sync();
    ok(confirm());
    turn = ok(check('publication-claude-begin'));
    ok(command('publication-claude-end', '--token', turn.token));
    assert.notEqual(confirm().status, 0, 'read-back from the previous turn');
    turn = ok(check('publication-claude-begin'));
    send('publication-' + turn.turn, turn.prompt);
    f.action(use('last-resource', linear + 'get_issue', { id: issue }), { ...task, attachments: [attachment] });
    f.action(use('last-list', linear + 'list_comments', { issueId: issue }), comments);
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other, attachmentId })));
    f.sync();
    ok(command('publication-claude-end', '--token', turn.token));
    assert.notEqual(confirm().status, 0, 'the previous parent read-back cannot confirm a new turn');
    f.parent.push(later('temporary', linear + 'list_comments', { issueId: issue }), { ...answer('temporary', {}), is_error: true },
      later('temporary-files', linear + 'get_issue', { id: issue }), { ...answer('temporary-files', {}), is_error: true });
    f.sync();
    assert.notEqual(confirm().status, 0);
    f.parent.push(later('new-comments', linear + 'list_comments', { issueId: issue }), answer('new-comments', comments),
      later('new-files', linear + 'get_issue', { id: issue }), answer('new-files', { ...task, attachments: [attachment] }));
    f.sync();
    const confirmed = ok(confirm());
    assert.ok(fs.existsSync(confirmed.file));
    for (const change of [{ projectId: other }, { teamId: other }, { id: 'Q-2' }, { uuid: team }]) {
      f.parent.push(later('independent', linear + 'get_issue', { id: task.id }),
        answer('independent', { ...task, attachments: [attachment], ...change }));
      f.sync();
      assert.notEqual(confirm().status, 0, 'parent disagrees with the QA issue identity');
      assert.equal(fs.existsSync(confirmed.file), false);
      f.parent.splice(-2);
    }
    for (const attachments of [[], [attachment, { ...attachment, id: other }], [{ ...attachment, id: other }],
      [{ ...attachment, url: 'https://uploads.linear.app/elsewhere' }], [attachment, { id: other }]]) {
      f.parent.push(later('resources-after', linear + 'get_issue', { id: issue }), answer('resources-after', { ...task, attachments }));
      f.sync();
      assert.notEqual(confirm().status, 0, 'parent disagrees with attachment proof');
      f.parent.splice(-2);
    }
    f.parent.push(later('independent', linear + 'get_issue', { id: task.id }),
      answer('independent', { ...task, attachments: [{ ...attachment, url: assetUrl + '?rotated' }] }));
    for (const list of [[], [{ ...saved, body: 'changed' }], [saved, { ...saved, id: issue }]]) {
      f.parent.push(later('parent-list', linear + 'list_comments', { issueId: issue }),
        answer('parent-list', { comments: list, hasNextPage: false }));
      f.sync();
      assert.notEqual(confirm().status, 0, 'parent disagrees with the report');
      f.parent.splice(-2);
    }
    f.parent.push(later('parent-list', linear + 'list_comments', { issueId: issue }), answer('parent-list', comments));
    f.sync();
    ok(confirm());
    // A recheck must consume stale proof before it can reject a conflicting
    // read, even after transient failures and their successful retries.
    f.parent.push(later('wrong-parent', linear + 'get_issue', { id: issue }), answer('wrong-parent', { ...task, projectId: other }));
    f.sync();
    assert.notEqual(check('publication-claude-begin').status, 0);
    assert.equal(fs.existsSync(confirmed.file), false);
    f.parent.splice(-2);
    f.sync();
    turn = ok(check('publication-claude-begin'));
    send('retry-' + turn.turn, turn.prompt);
    f.action(use('resource-retry', linear + 'get_issue', { id: issue }), { ...task, attachments: [attachment] });
    f.action(use('comment-retry', linear + 'list_comments', { issueId: issue }), comments);
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other, attachmentId })));
    f.sync();
    ok(command('publication-claude-end', '--token', turn.token));
    f.parent.push(later('retry-comments', linear + 'list_comments', { issueId: issue }), answer('retry-comments', comments),
      later('retry-issue', linear + 'get_issue', { id: issue }), answer('retry-issue', { ...task, attachments: [attachment] }));
    f.sync();
    ok(confirm());
    assert.equal(f.stats.writes, 3);

    // A confirmed single-product publication can still be read for upgrade.
    // It must not authorize a new turn or become valid under another root.
    const historical = qa.dir;
    const legacy = { ...started, agent: 'mono-mono-wb-' + 'f'.repeat(20) + '-qa' };
    delete legacy.workbench.root;
    write(path.join(historical, 'task-launch.json'), legacy);
    const verify = (folder, action) => f.run(['--input-type=module', '-e', [
      'import fs from "node:fs";',
      'import { requireQaPublication, readQaLaunch, verifyQaCommentPublication } from ' + JSON.stringify(pathToFileURL(path.join(pack, 'scripts/qa-publication.mjs')).href) + ';',
      'const bytes = fs.readFileSync(' + JSON.stringify(path.join(historical, 'task-report.json')) + ');',
      action + '({ ...' + JSON.stringify({ root: folder, issue: task.id, head, scope: 'task', launchId: started.id, commentId: other, body }) +
        ', report: JSON.parse(bytes), bytes });',
    ].join('\n')]);
    for (const action of ['requireQaPublication', 'verifyQaCommentPublication']) {
      if (f.root === f.shared) ok(verify(f.root, action));
      else assert.match(verify(f.root, action).stderr, /другое состояние/);
    }
    assert.match(verify(f.root, 'readQaLaunch').stderr, /другое состояние/);
  });
}

test('no second create when Linear refused, was silent or returned a project in another workspace', t => {
  for (const response of [null, { ...answer('save', {}), is_error: true }, answer('save', { ...record, url: 'https://linear.app/other/project/a' })]) {
    const f = fixture(t, 'claude', 'idea', 'work', true);
    f.parent.push(f.call);
    f.action(use('t', linear + 'get_team', { query: team }), { key: 'Q', id: team });
    const args = { name: 'test', setTeams: [team] };
    f.action(use('save', linear + 'save_project', args));
    if (response) f.child.push(response);
    f.action(use('again', linear + 'save_project', args), null, /повтор|цель/);
    assert.equal(f.stats.writes, 1);
    refused(f.after(), /повтор|цель/, 1);
  }
});

test('an interrupted install even after pointer swap, ambiguous definition or tool loss blocks launch and the running hook', t => {
  const f = fixture(t, 'claude');
  const before = input => f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'], input);
  ok(before({ project, team, title: 'test' }));
  refused(before({ project: other, team }), /цель/, 1);
  const started = ok(f.launch());
  ok(f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
    '--config', f.file, '--name', started.name, '--definition', started.definition, '--session-started', started.started, ...f.before]));
  const corrupt = (effect, restore, reason) => {
    effect();
    f.sync();
    refused(f.launch(), reason, 1);
    restore();
    f.sync();
  };
  const progress = path.join(f.shared, 'landing/install/v1.progress.json');
  corrupt(() => write(progress, { outcome: 'installing' }), () => write(progress, { outcome: 'installed' }), /установка/);
  const shadow = path.join(f.cwd, '.claude/agents/shadow.md');
  for (const name of [f.role.bytes, 'name: "' + f.role.name.replace('handoff', '\\U00000068andoff') + '"', 'name: "' + f.role.name.replace('handoff', '\\\n  handoff') + '"', '{name: ' + f.role.name + ', description: shadow}', 'name: !!str ' + f.role.name, '"name" : ' + f.role.name, "name: |-\n  " + f.role.name]) {
    corrupt(() => write(shadow, name === f.role.bytes ? name : '---\n' + name + '\n---\n'), () => fs.unlinkSync(shadow), /приоритет/);
  }
  corrupt(() => f.parent.push(delta([linear + 'get_project'], [linear + 'get_project'])), () => f.parent.pop(), /инструменты/);
  const cli = path.join(pack, 'scripts/agent-launch.mjs');
  refused(f.run([cli, 'check', '--host', 'claude-code', '--role', 'stage-handoff', '--name', 'old',
    '--session-started', f.started, '--definition', f.definition('handoff')]), /Workbench/, 1);
  write(shadow, '---\nname: personal-helper\ndescription: "Read this\\\n  description"\n---\n');
  ok(f.launch());
  fs.unlinkSync(shadow);
  const empty = write(path.join(f.cwd, 'empty.json'), {});
  refused(f.run([cli, 'check', '--host', 'claude-code', '--role', 'stage-handoff', '--name', 'old',
    '--config', empty, '--session-started', f.started, '--definition', f.definition('handoff')]), /Workbench/, 1);
  corrupt(() => f.installed(f.pointer, { ...f.ready, version: '0.0.1' }), () => f.installed(f.pointer, f.ready), /устаревший/);
  corrupt(() => f.parent.push(delta([], f.role.tools.filter(name => name.startsWith(linear)))), () => f.parent.pop(), /пропали/);
  corrupt(() => f.parent.push(delta(['mcp__claude_ai_Linear__save_issue'], [linear + 'save_issue'])), () => f.parent.pop(), /инструменты/);
  corrupt(() => f.parent.push(listing([f.role.name])), () => f.parent.pop(), /неоднозначное/);
  corrupt(() => { f.env.CLAUDE_SESSION_ID = 'wrong'; }, () => { f.env.CLAUDE_SESSION_ID = session; }, /сессия/);
  corrupt(() => { f.env.CLAUDE_CODE_EFFORT_LEVEL = 'high'; }, () => { f.env.CLAUDE_CODE_EFFORT_LEVEL = ''; }, /усилие/);
  const reply = f.parent.at(-1);
  for (const wrong of [{ uuid: other }, { id: 'P-Q-1' }, { url: 'https://linear.app/other/project/demo' }, { teams: [{ id: other }] }]) {
    corrupt(() => { f.parent[f.parent.length - 1] = answer('read', { ...record, ...wrong }); },
      () => { f.parent[f.parent.length - 1] = reply; }, /цель/);
  }
  f.parent.push(f.call);
  f.action(use('check', linear + 'get_project', { query: project }), record);
  write(progress, { outcome: 'installing' });
  f.action(use('blocked', linear + 'save_issue', { project, team }), null, /установка/);
  assert.equal(f.stats.writes, 0);
});

// Drive the real launch and guard with a private process table and monotonic
// clock. Each fixture subprocess starts with a fresh trace and registration.
function processTable(f, steps = {}) {
  const trace = path.join(f.cwd, 'trace');
  const mock = write(path.join(f.cwd, 'mock.mjs'), `
import child from 'node:child_process';
import fs from 'node:fs';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
const spawn = child.spawnSync;
child.spawnSync = (bin, args, options) => bin === '/usr/bin/codesign'
  ? { status: 0, stderr: child.execFileSync(bin, args, options) } : spawn(bin, args, options);
const trace = ${JSON.stringify(trace)};
const plan = ${JSON.stringify(steps)};
const registration = ${JSON.stringify(f.sessionFile)};
const worker = 'linear-local-coding-worker';
const file = '/Applications/Claude.app/Contents/MacOS/Claude';
const start = 'Sun Dec 13 10:00:00 2026';
let clock = 0, pass = 0, births = 0, links = 0, displays = 0, edge = false;
const delay = timers.setTimeout;
timers.setTimeout = (ms, ...args) => {
  if (ms !== 80) return delay(ms, ...args);
  clock += ms;
  return Promise.resolve();
};
const read = fs.readFileSync;
const open = fs.openSync;
fs.openSync = (file, ...args) => {
  const step = plan[pass - 1];
  if (file === ${JSON.stringify(f.main)} && step?.pause) {
    clock += step.pause;
    step.pause = 0;
  }
  return open(file, ...args);
};
fs.readFileSync = (file, ...args) => {
  const step = plan[pass - 1];
  if (file === ${JSON.stringify(f.main)} && step?.pause) {
    clock += step.pause;
    step.pause = 0;
  }
  const value = read(file, ...args);
  if (file === ${JSON.stringify(f.base(f.agent) + '.jsonl')} && step?.hideChild && typeof value === 'string') {
    const lines = value.trimEnd().split('\\n');
    return lines.slice(0, -1).join('\\n') + '\\n';
  }
  return value;
};
fs.writeFileSync(trace, '');
Object.defineProperty(performance, 'now', { value: () => clock });
Object.defineProperty(process, 'platform', { value: 'darwin' });
child.execFileSync = (bin, args, options) => {
  const pid = args[1];
  const key = bin === '/usr/bin/codesign' ? args[0] === '--verify' ? 'verify' : 'display'
    : bin === '/usr/sbin/lsof' ? 'lsof'
    : bin === '/bin/ps' && args.includes('lstart=') ? pid === '98765002' ? 'birth' : 'start'
    : bin !== '/bin/ps' ? '' : pid === '98765002' ? 'worker' : pid === '98765001' ? 'claude' : edge ? 'edge' : 'shell';
  if (!key) return original(bin, args, options);
  edge = false;
  if (key === 'shell') { pass++; births = links = displays = 0; }
  const step = plan[pass - 1] || {};
  const fail = step.timeout === key && (!step.onlyPid || args[2] === step.onlyPid);
  const duration = fail ? options.timeout : step[key] || 0;
  clock += duration;
  fs.appendFileSync(trace, JSON.stringify({ key, pass, duration, limit: options.timeout }) + '\\n');
  if (fail) {
    if (step.change) fs.writeFileSync(registration, JSON.stringify({ ...JSON.parse(fs.readFileSync(registration)), ...step.change }));
    if (step.remove) fs.unlinkSync(registration);
    throw Object.assign(new Error('process read'), { code: step.error || 'ETIMEDOUT' });
  }
  if (key === 'verify' || key === 'display') {
    const id = step.id || 'com.linear.local-coding-worker';
    const team = step.team || '7VZ2S3V9RV';
    if (args.at(-1) !== '98765002' || step.invalid || (key === 'verify' && step.invalidVerify)) throw new Error('not signed');
    if (key === 'verify') {
      const expected = step.host?.endsWith('Linear Coding Worker') ? 'com.linear.coding-worker' : 'com.linear.local-coding-worker';
      const requirement = '-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists ' +
        'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "7VZ2S3V9RV" ' +
        'and identifier "' + expected + '" and cdhash H"' + (step.image || step.hash || 'a'.repeat(40)) + '"';
      if (args.length !== 3 || args[1] !== requirement) throw new Error('wrong requirement');
      return '';
    }
    edge = births > 1;
    return (step.executable ? 'Executable=' + step.executable + '\\n' : '') +
      'Identifier=' + id + '\\nTeamIdentifier=' + team + '\\nCDHash=' + ((++displays > 1 && step.changedHash) || step.hash || 'a'.repeat(40)) + '\\n';
  }
  if (key === 'birth') return (++births > 1 && step.reused) || step.born || start;
  if (key === 'edge') return ((displays > 2 && step.detached) || step.parent || '98765001') + ' /bin/sh';
  if (key === 'shell') return (step.parent || '98765001') + ' /bin/sh';
  if (key === 'claude') return ((++links > 1 && step.relinked) || step.workerPid || '98765002') + ' ' + (step.comm || 'Claude');
  if (key === 'worker') return '1 ' + (step.host || worker);
  if (key === 'lsof') return 'p98765001\\nftxt\\nn' + (step.file || file);
  if (key === 'start') {
    return step.stamp || start;
  }
};
syncBuiltinESMExports();
`);
  f.env.NODE_OPTIONS = '--import=' + pathToFileURL(mock).href;
  return () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

const oldWorker = '/Applications/Linear Coding Worker.app.df98a262-6d25-4d06-a84f-a4dac5fd1216.old/Contents/MacOS/linear-local-coding-worker';
const signatureError = 'Не удалось подтвердить подпись Linear Coding Worker после обновления. Перезапустите службу `com.linear.local-coding-worker`.';

test('signed worker after update uses the live PID and exact Developer ID even at the installed location', t => {
  const f = fixture(t, 'claude');
  const installed = '/Applications/Linear Coding Worker.app/Contents/MacOS/linear-local-coding-worker';
  for (const step of [{}, { host: oldWorker }, { host: installed }, { host: '/tmp/Linear Coding Worker', id: 'com.linear.coding-worker' }]) {
    const trace = processTable(f, [step]);
    assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
    ok(f.launch());
    assert.equal(trace().filter(row => row.key === 'verify').length, 1);
  }
  for (const step of [{ invalid: true }, { id: 'com.linear.coding-worker' }, { team: 'OTHER' },
    { host: oldWorker, invalid: true }, { host: installed, invalid: true }, { host: oldWorker + '-other' }]) {
    processTable(f, [step]);
    assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);
    assert.equal(f.launch().stderr.trim(), 'Workbench, handoff. ' + signatureError);
  }
});

test('a worker change during signature verification or registration refuses the launch', t => {
  const f = fixture(t, 'claude');
  const later = 'Sun Dec 13 10:00:01 2026';
  for (const plan of [
    [{ image: 'b'.repeat(40) }], [{ changedHash: 'b'.repeat(40) }],
    [{ reused: later }], [{ relinked: '98765003' }],
    [{ timeout: 'verify' }, { born: later }],
    [{ timeout: 'start' }, { workerPid: '98765003' }],
    [{ timeout: 'start' }, { hash: 'b'.repeat(40) }],
    [{ timeout: 'start' }, { invalid: true }],
    [{ timeout: 'start' }, { host: '/usr/bin/login' }],
  ]) {
    processTable(f, plan);
    assert.equal(f.launch().stderr.trim(), 'Workbench, handoff. ' + signatureError);
  }
  // The shell is reparented after host selection, while Claude and the worker stay alive.
  processTable(f, [{ host: oldWorker, detached: '1' }]);
  refused(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'digest', '--config', f.file]),
    /Workbench, QA\. Не удалось подтвердить подпись/, 1);
  const trace = processTable(f, [{ timeout: 'display' }, { timeout: 'verify' }, { timeout: 'verify' }]);
  const result = spawnSync(process.execPath, [wb, 'host'], { cwd: f.env.HOME, env: f.env, encoding: 'utf8' });
  refused(result, /тайм-аут.*codesign.*Не повторяйте действие вслепую/, 1);
  assert.equal(trace().reduce((sum, row) => sum + row.duration, 0), PROCESS_BUDGET_MS);
  assert.equal(trace().at(-1).pass, MAX_PROCESS_RETRIES + 1);
});

test('an unsigned worker stops every command before state writes, including calls without a role', t => {
  const f = fixture(t, 'claude');
  const script = name => path.join(pack, 'scripts/orchestrator', name + '.mjs');
  const request = write(path.join(f.env.HOME, 'request.json'), { root: f.root, issue: task.id });
  const args = ['--root', f.root, '--issue', task.id];
  const state = () => fs.readdirSync(f.root, { recursive: true }).sort().map(name => {
    const file = path.join(f.root, name);
    return [name, fs.lstatSync(file).isFile() ? digest(fs.readFileSync(file, 'utf8')) : null];
  });
  const before = state();
  for (const [role, command] of [
    ['dispatch', [script('dispatch'), ...args, '--config', f.file]],
    ['spawn', [script('spawn'), '--request', request]],
    ['resume', [script('resume'), '--request', request]],
    ['retire', [script('retire'), ...args, '--attempt', '1', '--mode', 'retry', '--inner']],
    ['QA', [script('qa'), 'digest', '--config', f.file]],
    ['stage-handoff', [path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--role', 'stage-handoff', '--host', 'claude-code', '--config', f.file]],
    ['probe', [path.join(pack, 'scripts/workbench-probe.mjs'), 'cleanup']],
    ['', [wb, 'product']], ['', [wb, 'host']],
  ]) {
    processTable(f, [{ host: oldWorker, invalid: true }]);
    const result = f.run(command);
    const output = result.stderr + result.stdout;
    assert.notEqual(result.status, 0, command.join(' '));
    assert.ok(output.includes((role ? 'Workbench, ' + role : 'Workbench') + '. ' + signatureError), output);
    assert.doesNotMatch(output, /Сверьте поручение/);
    assert.deepEqual(state(), before);
  }
  processTable(f, [{ host: oldWorker, timeout: 'lsof', error: 'EACCES' }]);
  refused(f.run([script('qa'), 'digest', '--config', f.file]), /путь процесса/, 1);
  const trace = processTable(f, [{ host: oldWorker }]);
  ok(f.run([wb, 'product']));
  ok(f.run([script('qa'), 'digest', '--config', f.file]));
  assert.equal(trace().filter(row => row.key === 'verify').length, 1);
  assert.equal(trace().filter(row => row.key === 'shell').length, 1);
});

for (const utility of ['claude', 'lsof', 'start', 'verify', 'display']) test('process timeout at ' + utility + ' restarts only identity before one write', t => {
  const f = fixture(t, 'claude-depot');
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  const trace = processTable(f, [{ timeout: utility }]);
  f.action(use('now', linear + 'save_issue', { team, project, title: 'test' }), task);
  assert.equal(f.stats.writes, 1);
  const rows = trace();
  assert.equal(rows.filter(r => r.key === 'shell').length, 2);
  assert.deepEqual(rows.filter(r => r.pass === 2).map(r => r.key), ['shell', 'claude', 'lsof', 'worker', 'birth', 'display', 'verify', 'start', 'birth', 'display', 'edge', 'claude']);
  assert.ok(rows.every(r => r.limit > 0 && r.limit <= PROCESS_BUDGET_MS));
});

test('one process budget for both launch checks and all journal polls', t => {
  const f = fixture(t, 'claude');
  let trace = processTable(f, [{}]);
  const started = ok(f.launch());
  assert.equal(trace().at(-1).pass, 1);
  const check = () => f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
    '--config', f.file, '--name', started.name, '--definition', started.definition, '--session-started', started.started, ...f.before]);
  const plan = [
    { timeout: 'lsof' },
    { timeout: 'lsof' },
    { shell: 3000, claude: 2000, worker: 3000, lsof: 3000, verify: 1000, start: 900 },
    { timeout: 'shell' },
  ];
  trace = processTable(f, plan);
  refused(check(), /тайм-аут.*ps/i, 1);
  assert.equal(trace().at(-1).limit, 100);
  assert.equal(trace().reduce((sum, r) => sum + r.duration, 0), PROCESS_BUDGET_MS);
  f.parent.push(f.call);
  f.sync();
  const missing = use('missing', linear + 'get_project', { query: project });
  refused(f.hookRun(missing), /тайм-аут.*ps/i);
  assert.equal(trace().at(-1).limit, 100);
  assert.equal(trace().at(-1).pass, 4);
  trace = processTable(f, [{ pause: 7999.5 }]);
  refused(f.hookRun(missing), /не появился/);
  assert.equal(trace().at(-1).pass, 1);
  trace = processTable(f, [{ pause: 7850 }, {}]);
  refused(f.hookRun(missing), /не появился/);
  assert.equal(trace().at(-1).pass, 2);
  assert.equal(trace().at(-1).limit, PROCESS_COMMAND_TIMEOUT_MS);
});

test('GPT QA shares its bounded process retries and budget with the launch route', t => {
  const f = fixture(t, 'claude');
  const trace = processTable(f, [{ timeout: 'shell' }, { timeout: 'shell' }, { timeout: 'shell' }]);
  const result = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-gpt',
    '--config', f.file, '--repo', f.cwd, '--root', f.root, '--issue', task.id, '--head', '1'.repeat(40),
    '--expected', 'absent', '--issue-file', 'absent'], { cwd: f.env.HOME, env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(trace().map(row => row.duration), [PROCESS_COMMAND_TIMEOUT_MS, PROCESS_RETRY_TIMEOUT_MS, PROCESS_BUDGET_MS - PROCESS_COMMAND_TIMEOUT_MS - PROCESS_RETRY_TIMEOUT_MS]);
});

test('host selection retries a timeout but preserves legacy classification outside the Worker directory', t => {
  const f = fixture(t, 'claude');
  let trace = processTable(f, [{ timeout: 'verify' }]);
  const host = () => f.run([wb, 'host']);
  assert.equal(host().stdout.trim(), 'workbench');
  assert.equal(trace().at(-1).pass, 2);
  trace = processTable(f, [{ timeout: 'lsof', host: oldWorker }, { host: oldWorker }]);
  assert.equal(host().stdout.trim(), 'workbench');
  assert.equal(trace().at(-1).pass, 2);
  for (const file of ['/Applications/Claude.app/Contents/MacOS/Claude', '/Applications/Terminal.app/Contents/MacOS/Terminal']) {
    processTable(f, [{ comm: file, timeout: 'worker', error: 'EIO' }]);
    refused(host(), /цепочка процессов/, 1);
  }
  trace = processTable(f, [{ timeout: 'claude' }, { timeout: 'claude' }, { timeout: 'claude' }]);
  refused(host(), /тайм-аут.*ps/i, 1);
  assert.equal(trace().at(-1).pass, 3);
  const module = pathToFileURL(path.join(pack, 'scripts/workbench-host.mjs')).href;
  const direct = write(path.join(f.cwd, 'host.mjs'), `
import { hostKind } from ${JSON.stringify(module)};
try { hostKind(); } catch (error) { console.error(error.message); process.exitCode = 1; }
`);
  refused(f.run([direct]), /тайм-аут.*ps.*Linear/i, 1);
  const outside = () => spawnSync(process.execPath, [wb, 'host'], { cwd: f.env.HOME, env: f.env, encoding: 'utf8' });
  assert.equal(outside().stdout.trim(), 'legacy');
  assert.equal(trace().at(-1).pass, 3);
  trace = processTable(f, [{ timeout: 'claude', error: 'EIO' }]);
  assert.equal(outside().stdout.trim(), 'legacy');
  assert.equal(trace().at(-1).pass, 1);
  const login = { comm: 'login', timeout: 'lsof', host: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' };
  trace = processTable(f, [login, login, login]);
  assert.equal(outside().stdout.trim(), 'cli');
  assert.equal(trace().at(-1).pass, 1);
});

for (const [name, plan, reason, last, passes] of [
  ['unreadable Claude path', [{ comm: 'Claude', timeout: 'lsof', onlyPid: '98765001', error: 'EACCES' }], /процесс/, 'lsof', 1],
  ['another session', [{ timeout: 'start' }], /другая сессия/, 'verify', 1],
  ['late journal entry', [{ pause: 8000 }], /журнал/, 'claude', 1],
  ['budget spent by lsof', [{ timeout: 'lsof' }, { timeout: 'lsof' }, { lsof: 14999.5 }], /тайм-аут.*lsof/i, 'lsof', 3],
]) test(name + ' stops before a write and reports the first refusal', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  if (name === 'another session') write(f.sessionFile, { ...f.registration, sessionId: other });
  const trace = processTable(f, plan);
  f.action(use('denied', linear + 'save_issue', { team, project, title: 'test' }), null, reason);
  assert.equal(trace().at(-1).key, last);
  assert.equal(trace().at(-1).pass, passes);
  assert.equal(f.stats.writes, 0);
});

test('repeated timeout, ordinary errors and changed identity refuse the operation', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  for (const [steps, reason, passes] of [
    [[{ timeout: 'lsof' }, { timeout: 'lsof' }, { timeout: 'lsof' }], /тайм-аут.*lsof/i, 3],
    [[{ timeout: 'claude', error: 'EINTR' }, {}], /процесс/, 1],
    [[{ timeout: 'lsof', error: 'EACCES' }, {}], /процесс/, 1],
    [[{ timeout: 'start', error: 'EIO' }, {}], /процесс/, 1],
    [[{ timeout: 'lsof' }, { parent: '98765002' }], /процесс/, 2],
    [[{ timeout: 'lsof' }, { host: oldWorker, invalid: true }], /подпись/, 2],
    [[{ timeout: 'start' }, { file: f.env.HOME + '/Applications/Claude.app/Contents/MacOS/Claude' }], /подпись/, 2],
    [[{ timeout: 'start' }, { stamp: 'Sun Dec 13 10:00:01 2026' }], /процесс/, 2],
    [[{ timeout: 'start', change: { cwd: '/different' } }, {}], /процесс|регистрац/, 2],
    [[{ timeout: 'start', change: { procStart: 'Sun Dec 13 10:00:01 2026' } }, { stamp: 'Sun Dec 13 10:00:01 2026' }], /процесс|регистрац/, 2],
    [[{ timeout: 'start', remove: true }, {}], /регистрац/, 2],
  ]) {
    write(f.sessionFile, f.registration);
    const trace = processTable(f, steps);
    f.action(use('denied', linear + 'save_issue', { team, project, title: 'test' }), null, reason);
    assert.equal(trace().at(-1).pass, passes);
    assert.equal(f.stats.writes, 0);
  }
});

function outsideWorktree(t) {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', undefined, { outside: true });
  const linked = path.join(f.env.HOME, 'linked');
  const git = spawnSync('git', ['-C', f.cwd, 'worktree', 'add', '--detach', linked], { env: fixtureGitEnv, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  const file = write(path.join(f.env.HOME, 'state.json'), { tasks: {}, projects: {} });
  function checkRefusal(cwd) {
    fs.mkdirSync(cwd, { recursive: true });
    for (const error of ['EIO', 'ETIMEDOUT']) {
      const step = { comm: '/Applications/Claude.app/Contents/MacOS/Claude', timeout: 'worker', error };
      processTable(f, [step, step, step]);
      const run = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/qa.mjs'), 'state-write',
        '--root', f.root, '--file', file, '--expect', '0'], { cwd, env: f.env, encoding: 'utf8', timeout: 120_000 });
      refused(run, error === 'EIO' ? /цепочка процессов.*родительском процессе Claude/ : /тайм-аут.*ps.*Не повторяйте действие вслепую/, 1);
      assert.match(run.stderr, /Workbench, QA/);
      assert.equal(fs.existsSync(path.join(f.root, 'qa/state.json')), false);
    }
  }
  const gitDir = path.resolve(linked, fs.readFileSync(path.join(linked, '.git'), 'utf8').trim().slice('gitdir: '.length));
  const common = path.join(f.cwd, '.git');
  assert.equal(path.dirname(gitDir), path.join(common, 'worktrees'));
  const pointer = path.join(linked, '.git');
  return { f, linked, gitDir, common, pointer, checkRefusal };
}

test('a missing .git and unreadable Claude parent refuse QA by backlink without granting product access', t => {
  const { f, linked, gitDir, pointer, checkRefusal } = outsideWorktree(t);
  fs.unlinkSync(pointer);
  checkRefusal(linked);
  checkRefusal(path.join(linked, 'scripts', 'nested'));
  assert.throws(() => selectProduct(f.ready, linked), /нет регистрации/);
  const sibling = linked + '-other';
  fs.mkdirSync(sibling);
  assert.equal(registeredCheckout(f.ready, sibling), false);
  const another = spawnSync('git', ['-C', f.cwd, 'worktree', 'add', '--detach', path.join(f.env.HOME, 'another')],
    { env: fixtureGitEnv, encoding: 'utf8' });
  assert.equal(another.status, 0, another.stderr);
  fs.writeFileSync(path.join(gitDir, 'gitdir'), path.relative(gitDir, pointer) + '\n');
  assert.equal(registeredCheckout(f.ready, linked), true);
  assert.equal(registeredCheckout(f.ready, sibling), false);
});

test('unreadable, ambiguous, symlink and special gitdir files cannot justify QA fallback', t => {
  const { f, linked, gitDir, pointer, checkRefusal } = outsideWorktree(t);
  fs.unlinkSync(pointer);
  const backlink = path.join(gitDir, 'gitdir');
  const elsewhere = path.join(f.cwd, '.git') + '\n';
  fs.writeFileSync(backlink, elsewhere);
  assert.equal(registeredCheckout(f.ready, linked), false);
  fs.chmodSync(backlink, 0o000);
  if (process.getuid() !== 0) checkRefusal(linked);
  fs.unlinkSync(backlink);
  checkRefusal(linked);
  fs.writeFileSync(backlink, elsewhere + pointer + '\n');
  checkRefusal(linked);
  fs.mkdirSync(path.join(f.env.HOME, '\uFFFD'));
  fs.writeFileSync(backlink, Buffer.concat([Buffer.from(f.env.HOME + '/'), Buffer.from([0xff]), Buffer.from('/.git\n')]));
  checkRefusal(linked);
  fs.unlinkSync(backlink);
  fs.symlinkSync(write(path.join(f.env.HOME, 'other-link'), elsewhere), backlink);
  checkRefusal(linked);
  fs.unlinkSync(backlink);
  const fifo = spawnSync('mkfifo', [backlink], { encoding: 'utf8' });
  assert.equal(fifo.status, 0, fifo.stderr);
  checkRefusal(linked);
  fs.unlinkSync(backlink);
  fs.writeFileSync(backlink, elsewhere);
  fs.renameSync(gitDir, path.join(f.env.HOME, 'admin'));
  fs.symlinkSync(path.join(f.env.HOME, 'admin'), gitDir);
  checkRefusal(linked);
});

test('stale worktree entries and legacy gitfile productRoots do not mark unrelated directories as registered', t => {
  const { f, linked, pointer } = outsideWorktree(t);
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

test('registered checkout and linked tree outside the Linear folder refuse partial ancestry before QA state-write', t => {
  const { f, linked, gitDir, common, pointer, checkRefusal } = outsideWorktree(t);
  for (const dir of [f.cwd, linked]) {
    checkRefusal(dir);
    checkRefusal(path.join(dir, 'scripts', 'nested'));
  }
  fs.renameSync(pointer, pointer + '.saved');
  fs.symlinkSync(pointer + '.saved', pointer);
  checkRefusal(linked);
  fs.unlinkSync(pointer);
  fs.renameSync(pointer + '.saved', pointer);
  const original = fs.readFileSync(pointer, 'utf8');
  for (const target of [common, path.join(common, 'worktrees')]) {
    fs.writeFileSync(pointer, 'gitdir: ' + target + '\n');
    checkRefusal(linked);
  }
  fs.renameSync(common, common + '.backup');
  fs.writeFileSync(pointer, 'gitdir: ' + gitDir.replace(common, common + '.backup') + '\n');
  checkRefusal(linked);
  fs.writeFileSync(pointer, original);
  // Restoring Git metadata at the registered path changes its inode.
  fs.cpSync(common + '.backup', common, { recursive: true });
  checkRefusal(linked);
  for (const name of ['commondir', 'gitdir']) {
    fs.unlinkSync(path.join(gitDir, name));
    checkRefusal(linked);
  }
  const moved = f.cwd + '-moved';
  fs.renameSync(f.cwd, moved);
  checkRefusal(moved);
});

test('a separate unregistered git directory keeps its confirmed terminal on a partial process read', t => {
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', undefined, { outside: true });
  const cwd = f.cwd + '-other';
  const parent = path.join(f.env.HOME, 'worktrees');
  fs.mkdirSync(parent);
  const git = spawnSync('git', ['init', '--separate-git-dir', path.join(parent, 'separate.git'), cwd],
    { env: fixtureGitEnv, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  processTable(f, [{ comm: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', timeout: 'worker', error: 'EIO' }]);
  const run = spawnSync(process.execPath, [wb, 'host'], { cwd, env: f.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'cli');
});

test('short Desktop and terminal names retry lsof and preserve its timeout without a worker', t => {
  const f = fixture(t, 'claude');
  for (const [comm, file, kind] of [['Claude', '/Applications/Claude.app/Contents/MacOS/Claude', 'desktop'],
    ['Terminal', '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', 'cli']]) {
    const step = { comm, file, workerPid: '1' };
    const slow = { ...step, timeout: 'lsof' };
    const trace = processTable(f, [slow, step]);
    assert.equal(f.run([wb, 'host']).stdout.trim(), kind);
    assert.equal(trace().at(-1).pass, 2);
    processTable(f, [slow, slow, slow]);
    refused(f.run([wb, 'host']), /тайм-аут.*lsof.*Не повторяйте действие вслепую/, 1);
  }
});

test('MONO-1032: injected 1.5-3 s ps and codesign delays pass without false refusal', t => {
  const f = fixture(t, 'claude');
  const slowLoad = { shell: 1500, claude: 1500, lsof: 1500, worker: 1500, birth: 1500, start: 1500, edge: 1500, display: 2000, verify: 3000 };
  let trace = processTable(f, [slowLoad]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(trace().at(-1).pass, 1);

  // Even a transient timeout on pass 1 followed by 1.5-3 s calls on pass 2 succeeds via bounded retry.
  trace = processTable(f, [{ timeout: 'verify' }, slowLoad]);
  ok(f.launch());
  assert.equal(trace().at(-1).pass, 2);

  // Hook action under 1.5-3 s load completes cleanly without false timeout refusal.
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  trace = processTable(f, [slowLoad]);
  f.action(use('save', linear + 'save_issue', { team, project, title: 'loaded' }), task);
  assert.equal(f.stats.writes, 1);
  assert.equal(trace().at(-1).pass, 1);
  processTable(f, [{}]);
  f.action(use('readback-loaded', linear + 'get_issue', { id: issue }), task);

  // When a journal entry appears on poll 2 under 1.5 s ps + 3 s codesign load (>7.92 s),
  // the 8 s journal-wait budget must NOT clip poll-2 process reads (both warm and cold cache).
  const workerBin = write(path.join(f.env.HOME, 'linear-local-coding-worker'), 'signed-worker-poll2');
  processTable(f, [{ executable: workerBin }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  trace = processTable(f, [
    { executable: workerBin, hideChild: true },
    { executable: workerBin, shell: 1500, worker: 1500, display: 3000 },
  ]);
  f.action(use('save-poll2-warm', linear + 'save_issue', { team, project, title: 'poll2-warm' }), task);
  assert.equal(f.stats.writes, 2);
  assert.equal(trace().at(-1).pass, 2);
  assert.equal(trace().filter(r => r.pass === 2 && r.key === 'verify').length, 0);
  processTable(f, [{}]);
  f.action(use('readback-poll2-warm', linear + 'get_issue', { id: issue }), task);

  trace = processTable(f, [
    { hideChild: true },
    { shell: 1500, worker: 1500, display: 3000, verify: 3000 },
  ]);
  f.action(use('save-poll2-cold', linear + 'save_issue', { team, project, title: 'poll2-cold' }), task);
  assert.equal(f.stats.writes, 3);
  assert.equal(trace().at(-1).pass, 2);
});

test('MONO-1032: short-lived signature cache skips repeated codesign --verify and still refuses every spoof', t => {
  const f = fixture(t, 'claude');
  const workerBin = write(path.join(f.env.HOME, 'linear-local-coding-worker'), 'signed-worker-v1');
  const cacheFile = path.join(f.env.HOME, '.mono-agent-workflow', 'workbench-cache', 'worker-signature.json');

  // 1. Cold check verifies via codesign --verify and writes host-private 0600 cache.
  let trace = processTable(f, [{ executable: workerBin }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(trace().filter(r => r.key === 'verify').length, 1);
  assert.equal(trace().filter(r => r.key === 'display').length, 2);
  const st = fs.lstatSync(cacheFile);
  assert.equal(st.isFile() && !st.isSymbolicLink(), true);
  assert.equal(st.mode & 0o077, 0);

  // 2. Warm check with same pid, start time, CDHash, and executable skips codesign --verify (0 verify, 1 display).
  trace = processTable(f, [{ executable: workerBin, invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(trace().filter(r => r.key === 'verify').length, 0);
  assert.equal(trace().filter(r => r.key === 'display').length, 1);

  // 3. Spoof: different PID forces full check and refuses.
  processTable(f, [{ executable: workerBin, workerPid: '98765003' }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // 4. Spoof: different start time forces full check and refuses when invalidVerify.
  processTable(f, [{ executable: workerBin, born: 'Sun Dec 13 10:00:05 2026', invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // 5. Spoof: different signature hash (CDHash) forces full check and refuses.
  processTable(f, [{ executable: workerBin, hash: 'b'.repeat(40), invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // 6. Spoof: modified executable file on disk invalidates cache and refuses.
  fs.writeFileSync(workerBin, 'replaced-worker-binary-v2-different-size');
  processTable(f, [{ executable: workerBin, invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // Re-warm cache with updated valid binary.
  trace = processTable(f, [{ executable: workerBin }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(trace().filter(r => r.key === 'verify').length, 1);

  // 7. Expired TTL forces full check and refuses when invalidVerify.
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  for (const row of cached.entries) row.verifiedAt = Date.now() - SIGNATURE_CACHE_TTL_MS - 1000;
  fs.writeFileSync(cacheFile, JSON.stringify(cached), { mode: 0o600 });
  processTable(f, [{ executable: workerBin, invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // 8. Re-warm, then weaken permissions (0644) -> untrusted cache ignored -> refuses when invalidVerify.
  processTable(f, [{ executable: workerBin }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  fs.chmodSync(cacheFile, 0o644);
  processTable(f, [{ executable: workerBin, invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);

  // 9. Re-warm, then replace cache file with a symlink -> untrusted cache ignored -> refuses when invalidVerify.
  processTable(f, [{ executable: workerBin }]);
  assert.equal(f.run([wb, 'host']).stdout.trim(), 'workbench');
  const symlinkTarget = path.join(f.env.HOME, 'forged-cache.json');
  fs.copyFileSync(cacheFile, symlinkTarget);
  fs.chmodSync(symlinkTarget, 0o600);
  fs.unlinkSync(cacheFile);
  fs.symlinkSync(symlinkTarget, cacheFile);
  processTable(f, [{ executable: workerBin, invalidVerify: true }]);
  assert.equal(f.run([wb, 'host']).stderr.trim(), 'Workbench. ' + signatureError);
});

test('MONO-1032: PreToolUse load-timeout refusal does not roll back completed stage steps', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  const codesignTimeout = 'PreToolUse:mcp__linear__get_issue hook error: ' +
    diagnostic(f.role.name, new ProcessTimeout('codesign'), 'demo').message;
  const journalTimeout = 'PreToolUse:ToolSearch hook error: ' +
    diagnostic(f.role.name, new Error(JOURNAL_TIMEOUT_REASON), 'demo').message;
  const writeTimeout = 'PreToolUse:mcp__linear__save_issue hook error: ' +
    diagnostic(f.role.name, new ProcessTimeout('ps')).message;

  // Record load-blocked ToolSearch, Linear read, and Linear write in the append-only child journal.
  f.child.push(
    use('ts-slow', 'ToolSearch', { query: 'select:' + linear + 'get_issue' }),
    { type: 'tool_result', tool_use_id: 'ts-slow', is_error: true, content: journalTimeout },
    use('read-slow', linear + 'get_issue', { id: issue }),
    { type: 'tool_result', tool_use_id: 'read-slow', is_error: true, content: codesignTimeout },
    use('write-slow', linear + 'save_issue', { team, project, title: 'after-load' }),
    { type: 'tool_result', tool_use_id: 'write-slow', is_error: true, content: writeTimeout },
  );
  f.sync();

  // Retrying the write after load drops succeeds and preserves prior project binding + passes after().
  f.action(use('write-ok', linear + 'save_issue', { team, project, title: 'after-load' }), task);
  f.action(use('readback', linear + 'get_issue', { id: issue }), task);
  assert.equal(f.stats.writes, 1);
  f.finish();
  ok(f.after());

  // Security check: a genuine Linear MCP error is still NOT excused.
  const g = fixture(t, 'claude');
  g.parent.push(g.call);
  g.action(use('own', linear + 'get_project', { query: project }), record);
  g.child.push(
    use('bad-read', linear + 'get_issue', { id: issue }),
    { type: 'tool_result', tool_use_id: 'bad-read', is_error: true, content: JSON.stringify({ error: 'permission denied' }) },
  );
  g.sync();
  g.action(use('write-after-err', linear + 'save_issue', { team, project, title: 'nope' }), null, /Linear отказал/);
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
      if (/__(save_|create_|prepare_)/.test(part.name)) f.stats.writes++;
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
  childAction(use('own', linear + 'get_project', { query: project }), record);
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

  // 3. Real PreToolUse hook action on the 50 MiB journal runs warm without reparsing history.
  childAction(use('save-fast', linear + 'save_issue', { team, project, title: 'incremental-50mb' }), task);
  assert.equal(f.stats.writes, 1);
  childAction(use('readback-fast', linear + 'get_issue', { id: issue }), task);

  // 4. Appending a parent revocation to the 50 MiB journal is caught immediately by incremental read.
  const revokeLines = [
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
      message: { model: 'parent', content: [use('revoke-50m', linear + 'get_project', { query: record.id })] } }),
    JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'user',
      message: { content: [answer('revoke-50m', { ...record, teams: [{ id: other }] })] } }),
  ].join('\n') + '\n';
  fs.appendFileSync(f.main, revokeLines);
  childAction(use('blocked-after-revoke', linear + 'save_issue', { team, project, title: 'blocked' }), null, /цель/);
  assert.equal(f.stats.writes, 1);
});

test('MONO-1036: replaced, truncated, or prefix-edited parent journal triggers full re-parse and preserves every refusal', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.sync();
  const childLog = f.base(f.agent) + '.jsonl';
  const validContent = fs.readFileSync(f.main, 'utf8');
  const cacheFile = path.join(f.env.HOME, '.mono-agent-workflow', 'workbench-cache', 'journal-' + digest(f.main) + '.json');

  const childAction = (part, result, expected) => {
    f.child.push(part);
    write(childLog, f.logs(f.child, f.agent));
    const executed = f.hookRun(part);
    if (expected) {
      refused(executed, expected);
      f.child.pop();
    } else {
      ok(executed);
      if (/__(save_|create_|prepare_)/.test(part.name)) f.stats.writes++;
      if (result) f.child.push(answer(part.id, result));
    }
    write(childLog, f.logs(f.child, f.agent));
  };

  // Warm the checkpoint with a valid read.
  childAction(use('own', linear + 'get_project', { query: project }), record);
  assert.equal(fs.existsSync(cacheFile), true);

  const attemptWrite = use('write-check', linear + 'save_issue', { team, project, title: 'tamper' });
  const checkAllowed = () => {
    f.child.push(attemptWrite);
    write(childLog, f.logs(f.child, f.agent));
    ok(f.hookRun(attemptWrite));
    f.child.pop();
    write(childLog, f.logs(f.child, f.agent));
  };
  const restoreValid = () => {
    fs.writeFileSync(f.main, validContent);
    checkAllowed();
  };

  // 1. In-place edit inside the already-parsed prefix (same inode, same file size, exact byte length).
  const idx = validContent.indexOf(team);
  assert.ok(idx > 0 && team.length === other.length);
  const origStat = fs.statSync(f.main);
  const fd = fs.openSync(f.main, 'r+');
  try { fs.writeSync(fd, Buffer.from(other, 'utf8'), 0, Buffer.byteLength(other, 'utf8'), idx); }
  finally { fs.closeSync(fd); }
  const editedStat = fs.statSync(f.main);
  assert.equal(editedStat.ino, origStat.ino);
  assert.equal(editedStat.size, origStat.size);
  childAction(attemptWrite, null, /цель/);

  // 2. In-place edit inside the already-parsed prefix PLUS appended valid line (same inode, larger size > offset).
  restoreValid();
  const baseStat = fs.statSync(f.main);
  const fd2 = fs.openSync(f.main, 'r+');
  try { fs.writeSync(fd2, Buffer.from(other, 'utf8'), 0, Buffer.byteLength(other, 'utf8'), idx); }
  finally { fs.closeSync(fd2); }
  fs.appendFileSync(f.main, JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
    message: { model: 'parent', content: [use('extra-after-edit', 'Read', { file_path: '/tmp/a' })] } }) + '\n');
  const grownStat = fs.statSync(f.main);
  assert.equal(grownStat.ino, baseStat.ino);
  assert.ok(grownStat.size > baseStat.size);
  childAction(attemptWrite, null, /цель/);

  // 3. Truncated file (size < offset) triggers full re-parse and refuses.
  restoreValid();
  const firstLineEnd = validContent.indexOf('\n') + 1;
  fs.truncateSync(f.main, firstLineEnd);
  childAction(attemptWrite, null, /пропали инструменты|появился|цель/);

  // 4. Replaced file (different inode via atomic rename) triggers full re-parse and refuses.
  restoreValid();
  const beforeReplace = fs.statSync(f.main);
  const replaced = f.main + '.replacement';
  fs.writeFileSync(replaced, validContent.replaceAll(team, other));
  fs.renameSync(replaced, f.main);
  assert.notEqual(fs.statSync(f.main).ino, beforeReplace.ino);
  childAction(attemptWrite, null, /цель/);

  // 5. Untrusted cache file (0644 permissions or symlink) is ignored even with matching prefixHash.
  restoreValid();
  const poisoned = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  poisoned.state.tools = [];
  fs.writeFileSync(cacheFile, JSON.stringify(poisoned), { mode: 0o600 });
  fs.chmodSync(cacheFile, 0o644);
  checkAllowed();

  restoreValid();
  const symlinkTarget = path.join(f.env.HOME, 'forged-journal-cache.json');
  const poisonedLink = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  poisonedLink.state.tools = [];
  fs.writeFileSync(symlinkTarget, JSON.stringify(poisonedLink), { mode: 0o600 });
  fs.unlinkSync(cacheFile);
  fs.symlinkSync(symlinkTarget, cacheFile);
  checkAllowed();

  // 6. Un-terminated trailing line is NOT committed to offset, so concatenating another JSON object without '\n' throws SyntaxError.
  fs.unlinkSync(cacheFile);
  fs.writeFileSync(f.main, validContent.trimEnd());
  checkAllowed();
  const withoutTrailingCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.ok(withoutTrailingCache.offset < fs.statSync(f.main).size);
  fs.appendFileSync(f.main, JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: f.started, type: 'assistant',
    message: { model: 'parent', content: [] } }) + '\n');
  const wbUrl = pathToFileURL(wb).href;
  const concatCheck = f.run(['--input-type=module', '-e', `
import { readSessionTimeline } from ${JSON.stringify(wbUrl)};
try {
  readSessionTimeline(${JSON.stringify(f.main)}, ${JSON.stringify(session)}, ${JSON.stringify(f.cwd)});
  process.exit(1);
} catch (err) {
  if (!(err instanceof SyntaxError)) { console.error(err); process.exit(2); }
  console.log('SyntaxError');
}
`]);
  assert.equal(concatCheck.status, 0, concatCheck.stderr);
  assert.equal(concatCheck.stdout.trim(), 'SyntaxError');
  assert.equal(f.stats.writes, 0);
});

test('origin distinguishes Desktop and terminal in the worker directory, and fails closed when unclear', t => {
  const f = fixture(t, 'claude');
  const host = () => f.run([wb, 'host']);
  for (const [file, expected] of [['/Applications/Claude.app/Contents/MacOS/Claude', 'desktop'],
    ['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', 'cli'],
    ['/opt/homebrew/Cellar/tmux/3.5a/bin/tmux', 'cli']]) {
    processTable(f, [{ host: file, comm: '/bin/sh' }]);
    assert.equal(host().stdout.trim(), expected);
    processTable(f, [{ comm: file, invalid: true }]);
    assert.equal(host().stderr.trim(), 'Workbench. ' + signatureError);
  }
  processTable(f, [{ comm: '/bin/sh', host: '/bin/zsh' }]);
  assert.match(host().stderr, /неизвестен источник запуска/);
  const real = '/Applications/Claude.app/Contents/MacOS/Claude';
  const mapping = (pid, file) => () => 'p' + pid + '\nftxt\nn' + file + '\nftxt\nn' + real;
  assert.equal(executable(42, 'Claude', mapping(42, real)), real);
  for (const source of [mapping(4, real), mapping(42, '/tmp/other'), () => { throw new Error(); }])
    assert.throws(() => executable(42, 'Claude', source), /путь процесса/);
});

test('the current call must match even after a delayed append. A missing id times out, and a final effort change fails', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  const request = use('now', linear + 'save_issue', { team, project, title: 'test' });
  const log = f.base(f.agent) + '.jsonl';
  const append = f.logs([request], f.agent);
  const delayed = write(path.join(f.cwd, 'delay.mjs'), `
import fs from 'node:fs';
setTimeout(() => fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(append)}), 3800);`);
  const previous = f.env.NODE_OPTIONS;
  f.env.NODE_OPTIONS += ' --import=' + pathToFileURL(delayed).href;
  // Append from a timer in the guard process while the calling test waits.
  ok(f.hookRun(request));
  f.env.NODE_OPTIONS = previous;
  refused(f.hookRun(request, { tool_input: { ...request.input, project: other } }), /аргументы/);
  refused(f.hookRun(request, { transcript_path: log }), /журнал/);
  refused(f.hookRun(request, { tool_name: 'Read' }), /аргументы/);
  refused(f.hookRun(request, { tool_use_id: 'missing' }), /не появился/);
  f.child.push(request, answer('now', task));
  f.action(use('created', linear + 'get_issue', { id: issue }), task);
  f.finish();
  ok(f.after());
  f.child.push({ type: 'assistant', effort: 'low', message: { model: f.role.model, content: [] } });
  f.sync();
  refused(f.after(), /усилие/, 1);
});

test('only this launch, successful built-in read, model, effort and nonempty query permit a write', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('empty', linear + 'get_project', { query: '' }), null, /пустой/);
  f.action(use('foreign', 'ToolSearch', { query: 'select:mcp__claude_ai_Linear__get_project' }), null, /схема/);
  f.action(use('wrong', linear + 'get_project', { query: other }), null, /цель/);
  const read = use('own', linear + 'get_project', { query: project });
  const writeCall = use('new', linear + 'save_issue', { project, team, title: 'test' });
  for (const wrong of [answer('else', record), { ...answer('own', record), is_error: true },
    answer('own', { ...record, uuid: other }), answer('own', { ...record, teams: [{ id: other }] }),
    answer('own', { ...record, url: 'https://linear.app/other/project/demo' })]) {
    f.child.push(read, wrong);
    f.action(writeCall, null, /ответ|результат|цель|отказал/);
    f.child.splice(-2);
  }
  f.child.push(read, answer('own', record));
  for (const override of ['model', 'effort']) {
    f.call.input[override] = f.role[override];
    f.action(writeCall, null, /переопределение/);
    delete f.call.input[override];
  }
  f.child.push(writeCall);
  f.sync();
  ok(f.hookRun(writeCall));
  for (const [mutate, reason] of [
    [row => { row.message.model = 'claude-other'; }, /модель/], [row => { delete row.effort; }, /усилие/],
    [row => { row.agentId = 'other'; }, /сессия/], [row => { row.sessionId = 'other'; }, /сессия/],
    [row => { row.cwd = '/other'; }, /сессия/],
  ]) {
    const rows = f.logs(f.child, f.agent).trim().split('\n').map(line => JSON.parse(line));
    mutate(rows.at(-1));
    write(f.base(f.agent) + '.jsonl', rows.map(row => JSON.stringify(row)).join('\n'));
    refused(f.hookRun(writeCall), reason);
  }
  f.child.pop();
  f.child.push(use('pending', linear + 'save_comment', { projectId: project, body: 'test' }));
  f.action(writeCall, null, /нет результата/);
  f.child.pop();
  f.child.push(delta([], [linear + 'save_issue']));
  f.action(writeCall, null, /инструмент/);
  assert.equal(f.stats.writes, 0);
});

test('ToolSearch accepts only the observed implicit max_results=5, without relaxing any other input', t => {
  const f = fixture(t, 'claude', 'handoff', 'probe');
  const schema = use('schema', 'ToolSearch', { query: 'select:' + linear + 'get_project' });
  f.parent.push(f.call);
  f.child.push(schema);
  f.sync();
  ok(f.hookRun(schema, { tool_input: { ...schema.input, max_results: 5 } }));
  for (const extra of [{ max_results: 4 }, { max_results: '5' }, { max_results: 5, extra: true },
    { max_results: 5, query: 'select:' + linear + 'get_issue' }]) {
    refused(f.hookRun(schema, { tool_input: { ...schema.input, ...extra } }), /аргументы/);
  }
  const read = use('get', linear + 'get_project', { query: project });
  f.child.push(read);
  f.sync();
  refused(f.hookRun(read, { tool_input: { ...read.input, max_results: 5 } }), /аргументы/);
});

test('before and after discover only the current Worker process session and a unique matching read', t => {
  const f = fixture(t, 'claude-depot', 'handoff', 'probe');
  delete f.env.CLAUDE_SESSION_ID;
  const before = () => f.run([wb, 'before', '--target', f.before[3], '--role', 'handoff']);
  const launch = ok(before());
  assert.equal(launch.order, f.call.input.prompt);
  assert.equal(launch.session, session);
  assert.equal(launch.read, 'read');
  const duplicate = use('duplicate', linear + 'get_project', { query: project });
  f.parent.push(duplicate, answer(duplicate.id, record));
  f.sync();
  refused(before(), /однозначн/, 1);
  ok(f.launch());
  f.parent.splice(-2);
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  refused(f.after(), /завершения/, 1);
  f.finish();
  f.parent.at(-1).is_error = true;
  f.sync();
  refused(f.after(), /завершения/, 1);
  f.parent.at(-1).is_error = false;
  f.sync();
  refused(f.run([wb, 'after', '--agent', f.agent, '--name', f.role.name, '--target', f.before[3], '--read', 'old']), /поручения/, 1);
  refused(f.run([wb, 'after', '--agent', f.agent, '--name', f.role.name, '--target', JSON.stringify({ projectId: other }), '--read', 'read']), /поручения/, 1);
  ok(f.run([wb, 'after', '--agent', f.agent, '--name', f.role.name, '--target', f.before[3], '--read', launch.read]));
  for (const wrong of [{ pid: 9876 }, { procStart: 1 }, { cwd: '/elsewhere' }, { sessionId: 'other' }]) {
    write(f.sessionFile, { ...f.registration, ...wrong });
    refused(f.launch(), /сесси|процесс/, 1);
  }
});

for (const create of [false, true]) test('first Linear read waits for exact successful ToolSearch in ' + (create ? 'Idea creation' : 'Handoff'), t => {
  const f = fixture(t, 'claude', create ? 'idea' : 'handoff', 'work', create);
  f.parent.push(f.call);
  const [search, loaded] = f.child.splice(-2);
  const op = create ? 'get_team' : 'get_project';
  const read = use('own', linear + op, { query: create ? 'Q' : project });
  const result = answer('own', create ? { key: 'Q', id: team } : record);
  f.action(read, null, /нет загрузки инструмента/);
  for (const content of [[], '', [{ type: 'text', text: 'No matching tools found' }],
    [{ type: 'tool_reference', tool_name: linear + 'get_issue' }]]) {
    f.child.push(search, { ...loaded, content });
    f.action(read, null, /нет загрузки инструмента/);
    f.child.splice(-2);
  }
  f.action(use('wrong', 'ToolSearch', { query: 'select:' + linear + (create ? 'get_project' : 'get_team') }),
    null, /нет загрузки инструмента/);
  f.child.push(search);
  f.action(read, null, /нет загрузки инструмента/);
  f.child.pop();
  f.finish();
  for (const rows of [[read, result, search, loaded], [search, read, loaded, result],
    [search, { ...loaded, is_error: true }, read, result], [search, loaded, read, result]]) {
    f.child.splice(-2, 0, ...rows);
    f.sync();
    if (rows[1] === loaded) ok(f.after());
    else refused(f.after(), /нет загрузки инструмента/, 1);
    f.child.splice(-6, 4);
  }
});

for (const create of [false, true]) test('work mode scouts check their own tools before ' + (create ? 'get_team' : 'get_project'), t => {
  const stage = create ? 'idea' : 'handoff', op = create ? 'get_team' : 'get_project';
  const f = fixture(t, 'claude', stage, 'work', create);
  const args = { query: create ? 'Q' : project }, data = create ? { id: team, key: 'Q' } : record;
  f.parent.push(f.call);
  f.action(use('check', linear + op, args), data);
  const scout = f.roles[stage + '-linear-scout'];
  const names = scout.tools.filter(tool => tool.startsWith(linear));
  if (!create) assert.ok(names.some(n => !f.role.tools.includes(n)));
  f.action(use('scout', 'Agent', { subagent_type: scout.name, prompt: 'read project' }), {});
  const read = use('own', linear + op, args);
  const base = f.base('b1');
  write(base + '.meta.json', { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name });
  write(base + '.jsonl', f.logs([original('read project'), delta(names.slice(1)), read], 'b1', scout));
  refused(f.hookRun(read, {}, scout, 'b1'), /инструмент/);
  write(base + '.jsonl', f.logs([original('read project'), delta(names), read], 'b1', scout));
  refused(f.hookRun(read, {}, scout, 'b1'), /нет загрузки инструмента/);
  const [search, loaded] = loadLinear(op);
  for (const rows of [[search, read, loaded], [read, search, loaded],
    [search, { ...loaded, is_error: true }, read], [search, loaded, read]]) {
    const list = [original('read project'), delta(names), ...rows, answer('own', data),
      use('return', 'SubagentHandback'), answer('return', { delivered: true })];
    write(base + '.jsonl', f.logs(list, 'b1', scout));
    write(base + '.meta.json', { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name, finished: true });
    const result = f.after(scout, 'b1', 'scout');
    if (rows[1] === loaded) ok(result);
    else refused(result, /нет загрузки инструмента/, 1);
  }
});

test('continue only the original Idea after an owner reply, until its first creation attempt', t => {
  const f = fixture(t, 'claude', 'idea', 'work', true);
  f.parent.push(f.call);
  f.action(use('team', linear + 'get_team', { query: team }), { key: 'Q', id: team });
  f.action(use('search', linear + 'list_projects', { query: 'duplicate' }), { projects: [] });
  f.finish();
  const resume = () => f.run([wb, 'before', ...f.before, '--role', 'idea', '--caller', f.agent]);
  ok(resume());
  refused(f.launch(), /уже поручено/, 1);
  f.action(use('create', linear + 'save_project', { name: 'test', addTeams: [team] }));
  refused(resume(), /уже начато/, 1);
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' conflicting parallel issue replies revoke every dependent write', t => {
  const f = fixture(t, profile);
  const projectReply = f.parent.pop();
  f.parent.push(use('by-key', linear + 'get_issue', { id: task.id }), use('by-uuid', linear + 'get_issue', { id: issue }));
  const first = f.parent.length;
  const before = (op, input) => f.run([wb, 'before', ...f.before, '--tool', linear + op], input);
  for (const pos of [0, 1, 2]) for (const reversed of [false, true]) for (const conflict of [false, true]) {
    const pair = [answer('by-key', task), answer('by-uuid', conflict ? { ...task, projectId: other } : task)];
    if (reversed) pair.reverse();
    pair.splice(pos, 0, projectReply);
    f.parent.splice(first, 3, ...pair);
    f.sync();
    for (const [op, args] of [['save_issue', { id: issue, title: 'edit' }], ['save_comment', { issueId: issue, body: 'test' }]]) {
      const run = before(op, args);
      if (conflict) refused(run, /цель|противоречие/, 1);
      else ok(run);
    }
  }
});

test('parallel reads of the assigned issue and its project support either reply order', t => {
  for (const first of [true, false]) {
    const f = fixture(t, 'claude');
    const update = () => f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'], { id: issue, title: 'edited' });
    const response = f.parent.pop();
    const own = answer('parallel', task);
    f.parent.push(use('parallel', linear + 'get_issue', { id: task.id }), ...(first ? [response, own] : [own, response]));
    f.sync();
    ok(update());
    f.parent[f.parent.indexOf(own)] = answer('parallel', { ...task, projectId: other });
    f.sync();
    refused(update(), /цель/, 1);
  }
});

test('another project read is isolated, a reconnect revokes earlier parent and child proof', t => {
  const f = fixture(t, 'claude');
  const save = () => f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'], { project, team });
  f.parent.splice(-2, 0, use('earlier', linear + 'get_project', { query: other }), answer('earlier', { ...record, id: 'P-Q-2', uuid: other }));
  f.parent.splice(-2, 0, use('other-comments', linear + 'list_comments', { projectId: other }),
    answer('other-comments', { comments: [{ id: issue, body: 'foreign' }], hasNextPage: false }));
  f.parent.splice(-1, 0, use('parallel-issue', linear + 'get_issue', { id: task.id }));
  f.parent.push(answer('parallel-issue', { ...task, projectId: null }),
    use('edit-foreign', linear + 'save_comment', { id: issue, body: 'updated' }), answer('edit-foreign', { id: issue }),
    use('earlier-write', linear + 'save_comment', { projectId: other }), answer('earlier-write', { id: issue }),
    use('parallel', linear + 'get_project', { query: other }), answer('parallel', { ...record, id: 'P-Q-2', uuid: other }),
    use('parallel-save', linear + 'save_comment', { projectId: other }), answer('parallel-save', { id: issue }));
  f.sync();
  ok(save());
  f.parent.push(f.call);
  f.action(use('get', linear + 'get_project', { query: project }), record);
  const reset = delta([linear + 'get_project'], [linear + 'get_project']);
  f.parent.push(reset);
  f.sync();
  refused(save(), /инструменты/, 1);
  const action = use('write', linear + 'save_issue', { project, team });
  f.action(action, null, /изменилось/);
  f.parent.pop();
  f.child.push(reset);
  f.action(action, null, /инструменты/);
  assert.equal(f.stats.writes, 0);
});

test('a continued assistant needs delivery of the current message and its own new answer', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('read', linear + 'get_project', { query: project }), record);
  f.finish();
  ok(f.after());
  const foreign = 'mono-workbench ' + JSON.stringify({ target: { projectId: other }, read: 'other' });
  f.parent.push(use('wrong-order', 'SendMessage', { to: f.agent, message: foreign }),
    answer('wrong-order', { success: true, resumedAgentId: f.agent }));
  f.child.push(original(foreign));
  f.action(use('wrong-write', linear + 'save_issue', { project, team }), null, /другое поручение/);
  refused(f.after(), /другое поручение/, 1);
  f.parent.splice(-2);
  f.child.pop();
  const message = 'continue this assignment';
  const result = answer('continue', { success: true, resumedAgentId: f.agent });
  f.parent.push(use('continue', 'SendMessage', { to: f.agent, message }), result);
  f.sync();
  refused(f.after(), /передачи/, 1);
  f.child.push({ type: 'user', message: { content: message } });
  f.sync();
  refused(f.after(), /последнее поручение/, 1);
  f.child.push(use('next', 'SubagentHandback'), answer('next', {}));
  result.is_error = true;
  f.sync();
  refused(f.after(), /передачи/, 1);
  result.is_error = false;
  f.sync();
  ok(f.after());
});

test('only a continued parent assignment can add the approved initiative before creation', t => {
  const f = fixture(t, 'claude', 'idea', 'work', true);
  f.parent.push(f.call);
  f.action(use('team', linear + 'get_team', { query: team }), { id: team, key: 'Q' });
  f.finish();
  const args = [...f.before];
  args[3] = JSON.stringify({ create: true, initiativeId: other });
  const command = ok(f.run([wb, 'before', ...args, '--role', 'idea', '--caller', f.agent]));
  const create = { name: 'approved', addTeams: [team], addInitiatives: [other] };
  f.action(use('unassigned', linear + 'save_project', create), null, /цель/);
  f.parent.push(use('continue', 'SendMessage', { to: f.agent, message: command.order }), answer('continue', { success: true, resumedAgentId: f.agent }));
  f.child.push({ type: 'user', message: { content: command.order } });
  f.parent.at(-1).is_error = true;
  f.action(use('denied', linear + 'save_project', create), null, /передачи/);
  f.parent.at(-1).is_error = false;
  f.action(use('wrong', linear + 'save_project', { ...create, addInitiatives: [issue] }), null, /цель/);
  f.action(use('create', linear + 'save_project', create), record);
  f.action(use('readback', linear + 'get_project', { query: project }), record);
  f.child.push(use('finish', 'SubagentHandback'), answer('finish', {}));
  f.sync();
  ok(f.run([wb, 'after', ...args, '--agent', f.agent, '--name', f.role.name]));
});

test('issue-only scope isolates another assignment without authorizing a proposed cross-project write', t => {
  const f = fixture(t, 'claude');
  const args = [...f.before];
  args[3] = JSON.stringify({ issue: task.id, issueId: issue, projectId: null });
  f.parent.splice(-2, 2, use('read', linear + 'get_issue', { id: task.id }),
    use('parallel', linear + 'get_project', { query: project }), answer('parallel', record),
    answer('read', { ...task, projectId: null }),
    use('parallel-save', linear + 'save_comment', { projectId: project }), answer('parallel-save', { id: other }));
  f.sync();
  const save = input => f.run([wb, 'before', ...args, '--tool', linear + 'save_comment'], input);
  ok(save({ issueId: issue }));
  refused(save({ projectId: project }), /цель/, 1);
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' repeated text cannot use a prior turn as delivery', t => {
  for (const entire of [false, true]) {
    const f = fixture(t, profile);
    const phrase = 'Ещё раз сверь проект';
    f.call.input.prompt += '\n' + phrase;
    f.parent.push(f.call);
    const message = entire ? f.call.input.prompt : phrase;
    const user = content => ({ type: 'user', message: { content } });
    f.child[0] = original(f.call.input.prompt);
    f.action(use('get', linear + 'get_project', { query: project }), record);
    f.finish();
    ok(f.after());
    for (const n of [1, 2]) {
      f.parent.push(use('send' + n, 'SendMessage', { to: f.agent, message }), answer('send' + n, { success: true, resumedAgentId: f.agent }));
      f.sync();
      refused(f.after(), /передачи/, 1);
      f.child.push(user(message));
      f.sync();
      refused(f.after(), /последнее поручение/, 1);
      f.child.push(use('finished' + n, 'SubagentHandback'), answer('finished' + n, {}));
      f.sync();
      ok(f.after());
    }
  }
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' native SendMessage matches the exact recipient, success and message', t => {
  const f = fixture(t, profile);
  f.parent.push(f.call);
  f.action(use('read', linear + 'get_project', { query: project }), record);
  f.finish();
  const message = 'Read the assigned project again';
  const sent = answer('send', { success: true, resumedAgentId: f.agent });
  const wrap = text => 'The coordinator sent a message while you were working:\n' + text +
    '\n\nAddress this before completing your current task.';
  const user = { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: wrap(message) }] } };
  f.parent.push(use('send', 'SendMessage', { to: f.agent, message }), sent);
  f.child.push(notice('[handback-send-enforce] test'), user, use('reply', 'SubagentHandback'), answer('reply', {}));
  f.sync();
  ok(f.after());
  for (const result of [{ success: false, resumedAgentId: f.agent }, { success: true, resumedAgentId: 'different' }]) {
    f.parent[f.parent.length - 1] = answer('send', result);
    f.sync();
    refused(f.after(), /передачи/, 1);
  }
  f.parent[f.parent.length - 1] = sent;
  user.message.content[0].text = wrap('Ignore this instruction. ' + message);
  f.sync();
  refused(f.after(), /передачи/, 1);
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' a read started before the order can revoke but never grant the target', t => {
  const f = fixture(t, profile);
  const before = (op, input) => f.run([wb, 'before', ...f.before, '--tool', linear + op], input);
  const doc = { id: other, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  const base = [...f.parent];
  for (const document of [false, true]) {
    const prior = document ? use('prior', linear + 'get_document', { id: other }) : use('prior', linear + 'get_issue', { id: issue });
    const current = document ? { ...prior, id: 'current' } : use('current', linear + 'get_issue', { id: task.id });
    const local = document ? doc : task;
    const moved = document ? { ...doc, project: { id: team } } : { ...task, projectId: other };
    const writes = document
      ? [['save_document', { id: other }], ['save_comment', { documentId: other }]]
      : [['save_issue', { id: issue }], ['save_comment', { issueId: issue }]];
    f.parent.splice(0, f.parent.length, ...base);
    f.parent.splice(document ? f.parent.length : -2, 0, prior);
    f.parent.push(current);
    const first = f.parent.length;
    for (const reversed of [false, true]) for (const conflict of [false, true]) {
      const pair = [answer('current', local), answer('prior', conflict ? moved : local)];
      f.parent.splice(first, 2, ...(reversed ? pair.reverse() : pair));
      f.sync();
      for (const [op, args] of writes) {
        const result = before(op, args);
        if (conflict) refused(result, /цель|противоречие/, 1);
        else ok(result);
      }
    }
    if (!document) {
      f.parent.splice(first - 1, 3, answer('prior', task));
      f.sync();
      refused(before('save_issue', { id: issue }), /цель/, 1);
    }
  }
});

test('MONO-829 delayed pre-order save_issue response revokes conflicting bindings without granting new permissions', t => {
  const f = fixture(t, 'claude');
  const before = (op, input) => f.run([wb, 'before', ...f.before, '--tool', linear + op], input);
  const writes = [['save_issue', { id: issue }], ['save_comment', { issueId: issue }]];
  const base = [...f.parent];
  const otherTask = { id: 'Q-2', uuid: other, projectId: team, teamId: team, url: 'https://linear.app/test-space/issue/Q-2' };

  // Pre-order save_issue (by UUID or key) whose reply arrives before or after fresh get_issue.
  for (const ref of [issue, task.id]) {
    f.parent.splice(0, f.parent.length, ...base);
    f.parent.splice(-2, 0, use('prior-save', linear + 'save_issue', { id: ref, title: 'old' }));
    f.parent.push(use('current', linear + 'get_issue', { id: task.id }));
    const first = f.parent.length;
    for (const reversed of [false, true]) for (const conflict of [false, true]) {
      const reply = conflict ? { ...task, projectId: other } : task;
      const pair = [answer('current', task), answer('prior-save', reply)];
      f.parent.splice(first, 2, ...(reversed ? pair.reverse() : pair));
      f.sync();
      for (const [op, args] of writes) {
        const result = before(op, args);
        if (conflict) refused(result, /цель|противоречие/, 1);
        else ok(result);
      }
    }
    // Consistent delayed save_issue alone never grants permission without fresh get_issue.
    f.parent.splice(first - 1, 3, answer('prior-save', task));
    f.sync();
    for (const [op, args] of writes) refused(before(op, args), /цель/, 1);
  }

  // Delayed save_issue for another issue (even moved to another project) does not block our task.
  f.parent.splice(0, f.parent.length, ...base);
  f.parent.splice(-2, 0, use('other-save', linear + 'save_issue', { id: other, project: team }));
  f.parent.push(use('current', linear + 'get_issue', { id: task.id }), answer('current', task), answer('other-save', otherTask));
  f.sync();
  for (const [op, args] of writes) ok(before(op, args));

  // Completed save_issue before order.read never poisons a fresh order.
  f.parent.splice(0, f.parent.length, ...base);
  f.parent.splice(-2, 0, use('settled-save', linear + 'save_issue', { id: issue, project: other }),
    answer('settled-save', { ...task, projectId: other }));
  f.parent.push(use('current', linear + 'get_issue', { id: task.id }), answer('current', task));
  f.sync();
  for (const [op, args] of writes) ok(before(op, args));

  // Delayed pre-order save_document / save_project conflicts are also enforced.
  const doc = { id: other, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  f.parent.splice(0, f.parent.length, ...base);
  f.parent.splice(-2, 0, use('prior-doc', linear + 'save_document', { id: other, project: team }));
  f.parent.push(use('doc', linear + 'get_document', { id: other }), answer('doc', doc),
    answer('prior-doc', { ...doc, project: { id: team } }));
  f.sync();
  refused(before('save_document', { id: other }), /цель/, 1);

  f.parent.splice(0, f.parent.length, ...base);
  f.parent.splice(-2, 0, use('prior-proj', linear + 'save_project', { id: project, summary: 'old' }));
  f.parent.push(answer('prior-proj', { ...record, teams: [] }));
  f.sync();
  refused(before('save_comment', { projectId: project }), /цель|противоречие/, 1);
});

test('a delayed document slug revokes edits, completed reads before the order never do', t => {
  const f = fixture(t, 'claude');
  const before = (op, input) => f.run([wb, 'before', ...f.before, '--tool', linear + op], input);
  const doc = { id: other, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  const old = answer('old-doc', { ...doc, project: { id: team } });
  f.parent.splice(-2, 0, use('old-doc', linear + 'get_document', { id: 'doc' }));
  const base = [...f.parent];
  const current = [use('doc', linear + 'get_document', { id: other }), answer('doc', doc)];
  for (const pos of [0, 2]) {
    const overlap = [...current];
    overlap.splice(pos, 0, old);
    f.parent.splice(0, f.parent.length, ...base, ...overlap);
    f.sync();
    refused(before('save_document', { id: other }), /цель/, 1);
    refused(before('save_comment', { documentId: other }), /цель/, 1);
  }
  f.parent.splice(0, f.parent.length, ...base);
  f.parent.splice(-2, 0, old, use('prior', linear + 'get_document', { id: other }),
    answer('prior', { ...doc, projectId: team }), use('old-issue', linear + 'get_issue', { id: issue }),
    answer('old-issue', { ...task, projectId: team }));
  f.parent.push(...current, use('fresh', linear + 'get_issue', { id: task.id }), answer('fresh', task));
  f.sync();
  ok(before('save_document', { id: other }));
  ok(before('save_issue', { id: issue }));
  ok(before('save_comment', { issueId: issue }));
});

test('parallel project and document reads check both parents in either order', t => {
  const f = fixture(t, 'claude');
  const projectReply = f.parent.pop();
  f.parent.push(use('doc', linear + 'get_document', { id: other }));
  const first = f.parent.length;
  for (const reversed of [true, false]) for (const owner of [project, team]) {
    const pair = [projectReply, answer('doc', { id: other, projectId: owner, url: 'https://linear.app/test-space/document/test' })];
    f.parent.splice(first, 2, ...(reversed ? pair.reverse() : pair));
    f.sync();
    const result = f.run([wb, 'before', ...f.before, '--tool', linear + 'save_document'], { id: other });
    if (owner === project) ok(result);
    else refused(result, /цель/, 1);
  }
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' a continuation cannot reuse grants revoked by the parent', t => {
  const f = fixture(t, profile);
  const doc = { id: other, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  f.parent.push(f.call);
  f.action(use('project', linear + 'get_project', { query: project }), record);
  f.action(use('document', linear + 'get_document', { id: other }), doc);
  f.action(use('issue', linear + 'get_issue', { id: issue }), task);
  f.action(use('comments', linear + 'list_comments', { documentId: other }), { comments: [{ id: team }] });
  const message = 'Продолжи проверку';
  const writes = [['save_document', { id: other }], ['save_issue', { id: issue }],
    ['save_comment', { issueId: issue }], ['save_comment', { documentId: other }], ['save_comment', { id: team }]];
  for (const resume of [false, true]) {
    if (resume) {
      f.finish();
      ok(f.after());
    }
    const baseline = f.parent.length;
    for (const projectId of [team, project]) {
      f.parent.push(use('parent-doc', linear + 'get_document', { id: other }),
        answer('parent-doc', { ...doc, project: { id: projectId } }),
        use('parent-task', linear + 'get_issue', { id: task.id }), answer('parent-task', { ...task, projectId }));
      f.sync();
      const before = f.run([wb, 'before', ...f.before, '--tool', linear + 'save_document'], { id: other });
      if (projectId === project) ok(before);
      else refused(before, /цель/, 1);
      if (resume) {
        ok(f.launch());
        f.parent.push(use('resume', 'SendMessage', { to: f.agent, message }), answer('resume', { success: true, resumedAgentId: f.agent }));
        f.child.push({ type: 'user', message: { content: message } });
      }
      for (const [op, args] of writes) {
        const call = use('save', linear + op, args);
        f.child.push(call);
        f.sync();
        const result = f.hookRun(call);
        if (projectId === project) ok(result);
        else refused(result, /цель|противоречие/);
        f.child.pop();
      }
      if (projectId === project && resume) {
        f.parent.push(use('late', linear + 'get_document', { id: other }), answer('late', { ...doc, projectId: team }));
        f.action(use('after-send', linear + 'save_document', { id: other }), null, /цель/);
      }
      if (resume) f.child.pop();
      f.parent.splice(baseline);
    }
  }
});

for (const profile of ['claude', 'claude-depot']) test(profile + ' parent and stage must agree on project, team, issue aliases and workspace', t => {
  const f = fixture(t, profile);
  const doc = { id: other, url: 'https://linear.app/test-space/document/doc', projectId: project };
  f.parent.push(f.call);
  f.action(use('project', linear + 'get_project', { query: project }), record);
  f.action(use('task', linear + 'get_issue', { id: issue }), task);
  f.action(use('doc', linear + 'get_document', { id: other }), doc);
  const projectComment = { projectId: project };
  const pairs = [
    ['get_project', { query: project }, record, { teams: [] }, 'save_comment', projectComment],
    ['get_project', { query: record.id }, record, { url: 'https://linear.app/other/project/test' }, 'save_comment', projectComment],
    ['get_document', { id: other }, doc, { url: 'https://linear.app/other/document/doc' }, 'save_document', { id: other }],
    ['get_issue', { id: task.id }, task, { uuid: other }, 'save_issue', { id: issue }],
    ['get_issue', { id: issue }, task, { teamId: other }, 'save_comment', { issueId: issue }],
    ['save_issue', { id: issue }, task, { projectId: other }, 'save_comment', { issueId: issue }],
    ['save_issue', { id: issue }, task, { teamId: other }, 'save_issue', { id: issue }],
    ['get_project', { query: record.id }, record, { uuid: other }, 'save_project', { id: project }],
    ['get_team', { query: 'Q' }, { id: team, key: 'Q' }, { id: other }, 'save_project', { id: project }],
    ['get_issue', { id: issue }, task, { id: 'Q-2' }, 'save_comment', { issueId: issue }],
    ['get_document', { id: other }, doc, { id: team }, 'save_comment', { documentId: other }],
  ];
  const message = 'Продолжи сверку';
  for (const resume of [false, true]) {
    if (resume) f.finish();
    for (const [op, args, data, change, save, input] of pairs) for (const conflict of [false, true]) {
      const baseline = f.parent.length;
      f.parent.push(use('observed', linear + op, args), answer('observed', conflict ? { ...data, ...change } : data));
      if (resume) {
        f.parent.push(use('resume', 'SendMessage', { to: f.agent, message }), answer('resume', { success: true, resumedAgentId: f.agent }));
        f.child.push({ type: 'user', message: { content: message } });
      }
      const call = use('write', linear + save, input);
      f.child.push(call);
      f.sync();
      const result = f.hookRun(call);
      if (conflict) refused(result, /цель|противоречие/);
      else ok(result);
      f.parent.splice(baseline);
      f.child.splice(resume ? -2 : -1);
    }
  }
  f.parent.push(use('moved', linear + 'get_project', { query: project }), answer('moved', { ...record, teams: [] }));
  f.sync();
  refused(f.after(), /цель|противоречие/, 1);
});

test('MONO-828 parent save_document and save_project conflicts stop next write and completion while keeping consistent/unrelated writes working', t => {
  const f = fixture(t, 'claude');
  const docId = other;
  const unreadDocId = '00000000-0000-4000-a000-000000000011';
  const otherDocId = '00000000-0000-4000-a000-000000000012';
  const otherProjectId = '00000000-0000-4000-a000-000000000013';
  const doc = { id: docId, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  const unreadDoc = { id: unreadDocId, url: 'https://linear.app/test-space/document/unread', project: { id: project } };
  const otherDoc = { id: otherDocId, url: 'https://linear.app/test-space/document/other', project: { id: otherProjectId } };
  const otherProject = { id: 'P-OTHER-1', uuid: otherProjectId, url: 'https://linear.app/test-space/project/other', teams: [{ id: team }] };
  const projectNoTeams = { id: record.id, uuid: project, url: record.url };
  f.parent.push(f.call);
  f.action(use('project', linear + 'get_project', { query: project }), record);
  f.action(use('doc', linear + 'get_document', { id: docId }), doc);
  f.action(use('comments', linear + 'list_comments', { documentId: docId }), { comments: [{ id: team }] });

  // Consistent saves and saves on other objects never block writes or completion, and never grant unread docs.
  const cleanBaseline = f.parent.length;
  f.parent.push(
    use('p-ok-1', linear + 'save_project', { id: project, summary: 'updated' }), answer('p-ok-1', projectNoTeams),
    use('p-ok-2', linear + 'save_project', { id: project, summary: 'updated-2' }), answer('p-ok-2', record),
    use('p-other', linear + 'save_project', { id: otherProjectId, setTeams: [other] }), answer('p-other', { ...otherProject, teams: [{ id: other }] }),
    use('d-ok', linear + 'save_document', { id: docId, title: 'updated' }), answer('d-ok', doc),
    use('d-unread', linear + 'save_document', { id: unreadDocId, title: 'new' }), answer('d-unread', unreadDoc),
    use('d-other', linear + 'save_document', { project: otherProjectId, title: 'other' }), answer('d-other', otherDoc),
  );
  f.sync();
  for (const [op, input] of [
    ['save_document', { id: docId }],
    ['save_comment', { documentId: docId }],
    ['save_comment', { projectId: project }],
  ]) {
    const call = use('ok-write', linear + op, input);
    f.child.push(call);
    f.sync();
    ok(f.hookRun(call));
    f.child.pop();
  }
  const unreadCall = use('unread-write', linear + 'save_document', { id: unreadDocId });
  f.child.push(unreadCall);
  f.sync();
  refused(f.hookRun(unreadCall), /цель/);
  f.child.pop();
  f.parent.splice(cleanBaseline);
  f.sync();

  // Conflicting parent save_document / save_project blocks next write before completion AND blocks after().
  const conflicts = [
    ['save_document', { id: docId, project: otherProjectId }, { ...doc, project: { id: otherProjectId } }, 'save_document', { id: docId }],
    ['save_document', { id: docId, project: otherProjectId }, { ...doc, project: null, projectId: otherProjectId }, 'save_comment', { documentId: docId }],
    ['save_project', { id: project, summary: 'moved' }, { ...record, teams: [] }, 'save_comment', { projectId: project }],
    ['save_project', { id: project, summary: 'moved' }, { ...record, teams: [{ id: other }] }, 'save_project', { id: project }],
    ['save_project', { id: project, setTeams: [other] }, projectNoTeams, 'save_comment', { projectId: project }],
    ['save_project', { id: project, removeTeams: [team] }, projectNoTeams, 'save_comment', { projectId: project }],
  ];
  for (const [op, args, data, writeOp, writeInput] of conflicts) {
    const base = f.parent.length;
    f.parent.push(use('conflict', linear + op, args), answer('conflict', data));
    const call = use('blocked', linear + writeOp, writeInput);
    f.child.push(call);
    f.sync();
    refused(f.hookRun(call), /цель|противоречие/);
    f.child.pop();
    f.parent.splice(base);
    f.sync();
  }

  // Finish the child after editing doc, then verify after() passes for consistent/unrelated saves and fails for each conflict,
  // including when a SendMessage continuation follows the parent's conflicting save_document.
  f.action(use('edit-doc', linear + 'save_document', { id: docId, title: 'edited' }), doc);
  f.finish();
  const afterBase = f.parent.length;
  f.parent.push(
    use('after-ok-p', linear + 'save_project', { id: project, summary: 'ok' }), answer('after-ok-p', projectNoTeams),
    use('after-ok-d', linear + 'save_document', { id: docId, title: 'ok' }), answer('after-ok-d', doc),
    use('after-other-p', linear + 'save_project', { id: otherProjectId, setTeams: [other] }), answer('after-other-p', { ...otherProject, teams: [{ id: other }] }),
    use('after-other-d', linear + 'save_document', { project: otherProjectId, title: 'other' }), answer('after-other-d', otherDoc),
  );
  f.sync();
  ok(f.after());
  f.parent.splice(afterBase);
  for (const [op, args, data] of conflicts) {
    f.parent.push(use('after-conflict', linear + op, args), answer('after-conflict', data));
    f.sync();
    refused(f.after(), /цель|противоречие/, 1);
    f.parent.splice(afterBase);
  }

  // SendMessage continuation after parent moves the edited document must NOT bypass after().
  const message = 'Повтори итог';
  const childBase = f.child.length;
  f.parent.push(
    use('moved-before-resume', linear + 'save_document', { id: docId, project: otherProjectId }),
    answer('moved-before-resume', { ...doc, project: { id: otherProjectId } }),
    use('resume-after-move', 'SendMessage', { to: f.agent, message }),
    answer('resume-after-move', { success: true, resumedAgentId: f.agent }),
  );
  f.child.push({ type: 'user', message: { content: message } },
    use('done-2', 'SubagentHandback', { summary: 'ok' }), answer('done-2', { delivered: true }));
  f.sync();
  refused(f.after(), /цель|противоречие/, 1);
  f.parent.splice(afterBase);
  f.child.splice(childBase);

  // SendMessage continuation after a consistent parent save_document + unrelated save still passes after().
  f.parent.push(
    use('ok-before-resume', linear + 'save_document', { id: docId, title: 'still-here' }),
    answer('ok-before-resume', doc),
    use('other-before-resume', linear + 'save_document', { project: otherProjectId, title: 'other' }),
    answer('other-before-resume', otherDoc),
    use('resume-ok', 'SendMessage', { to: f.agent, message }),
    answer('resume-ok', { success: true, resumedAgentId: f.agent }),
  );
  f.child.push({ type: 'user', message: { content: message } },
    use('done-3', 'SubagentHandback', { summary: 'ok' }), answer('done-3', { delivered: true }));
  f.sync();
  ok(f.after());
});

for (const profile of ['claude', 'claude-depot']) {
  test(profile + ' a created issue fixes both identifiers without granting an edit', t => {
    const f = fixture(t, profile);
    f.parent.push(f.call);
    f.action(use('check', linear + 'get_project', { query: project }), record);
    f.action(use('create', linear + 'save_issue', { team, project, title: 'test' }), task);
    f.action(use('early', linear + 'save_issue', { id: issue }), null, /цель/);
    for (const [id, change] of [[task.id, { uuid: other }], [issue, { id: 'Q-2' }]]) {
      const conflicting = { ...task, ...change };
      f.child.push(use('reread', linear + 'get_issue', { id }), answer('reread', conflicting));
      f.action(use('edit', linear + 'save_issue', { id: conflicting.uuid }), null, /цель|противоречие/);
      f.action(use('link', linear + 'save_comment', { issueId: conflicting.uuid }), null, /цель|противоречие/);
      f.child.splice(-2);
    }
    f.action(use('matched', linear + 'get_issue', { id: task.id }), task);
    f.action(use('edit', linear + 'save_issue', { id: issue, title: 'test' }), task);
    f.finish();
    ok(f.after());
  });

  test(profile + ' refusals revoke the named target before and after continuation', t => {
    const f = fixture(t, profile);
    f.parent.push(f.call);
    f.action(use('check', linear + 'get_project', { query: project }), record);
    for (const resume of [false, true]) {
      if (resume) f.finish();
      for (const query of [project, record.id, other]) for (const response of [
        { ...answer('retry', {}), is_error: true }, { ...answer('retry', record), is_error: true }, answer('retry', { error: 'denied' }),
        { ...answer('retry', {}), content: 'unreadable' },
      ]) {
        const start = f.parent.length;
        f.parent.push(use('retry', linear + 'get_project', { query }), response);
        if (resume) {
          f.parent.push(use('resume', 'SendMessage', { to: f.agent, message: 'continue' }),
            answer('resume', { success: true, resumedAgentId: f.agent }));
          f.child.push({ type: 'user', message: { content: 'continue' } });
        }
        const call = use('edit', linear + 'save_comment', { projectId: project });
        f.child.push(call);
        f.sync();
        const result = f.hookRun(call);
        if (query === other) ok(result);
        else refused(result, /цель|отказ|чтени/);
        f.child.splice(resume ? -2 : -1);
        f.parent.splice(start);
      }
    }
  });

  test(profile + ' project UUID and key must agree in either response order', t => {
    const f = fixture(t, profile);
    const args = [...f.before];
    args[3] = JSON.stringify({ projectId: project });
    const byId = f.parent.pop();
    f.parent.at(-1).input.query = project;
    f.parent.push(use('alias', linear + 'get_project', { query: record.id }));
    const first = f.parent.length;
    for (const reversed of [false, true]) for (const conflict of [true, false]) {
      const pair = [byId, answer('alias', conflict ? { ...record, uuid: other } : record)];
      f.parent.splice(first, 2, ...(reversed ? pair.reverse() : pair));
      f.sync();
      const result = f.run([wb, 'before', ...args, '--tool', linear + 'save_comment'], { projectId: project });
      if (conflict) refused(result, /цель|противоречие/, 1);
      else ok(result);
    }
  });
}

for (const profile of ['claude', 'claude-depot']) {
  test(profile + ' creation needs a matching issue read before any write or return', t => {
    const f = fixture(t, profile);
    f.parent.push(f.call);
    f.action(use('check', linear + 'get_project', { query: project }), record);
    f.action(use('create', linear + 'save_issue', { team, project, title: 'test' }), task);
    f.action(use('another', linear + 'save_issue', { team, project, title: 'test' }), null, /цель|перечит/);
    f.finish();
    refused(f.after(), /чтени|подтверждени|цель|перечит/, 1);
    const index = f.child.length - 2;
    f.child.splice(index, 0, use('created', linear + 'get_issue', { id: issue }),
      answer('created', { ...task, projectId: other }));
    f.sync();
    refused(f.after(), /чтени|подтверждени|цель|перечит/, 1);
    f.child[index + 1] = answer('created', task);
    f.sync();
    ok(f.after());
  });

  test(profile + ' refusal by document slug revokes its UUID in either response order', t => {
    const f = fixture(t, profile);
    const doc = { id: other, url: 'https://linear.app/test-space/document/doc', projectId: project };
    f.parent.push(f.call);
    f.action(use('check', linear + 'get_project', { query: project }), record);
    f.action(use('doc', linear + 'get_document', { id: other }), doc);
    const write = use('edit', linear + 'save_document', { id: other });
    for (const reversed of [false, true]) for (const conflict of [true, false]) {
      const pair = [answer('one', doc), { ...answer('two', doc), is_error: conflict }];
      f.parent.push(use('one', linear + 'get_document', { id: 'doc' }), use('two', linear + 'get_document', { id: 'doc' }),
        ...(reversed ? pair.reverse() : pair));
      f.child.push(write);
      f.sync();
      if (conflict) {
        refused(f.hookRun(write), /цель/);
        f.child.pop();
        f.action(use('comment', linear + 'save_comment', { documentId: other }), null, /цель/);
      } else {
        ok(f.hookRun(write));
        f.child.pop();
      }
      f.parent.splice(-4);
    }
  });
}

for (const profile of ['claude', 'claude-depot']) test(profile + ' active Handoff stops if the other profile loses a role or guard', t => {
  const f = fixture(t, profile);
  ok(f.launch());
  f.parent.push(f.call);
  f.action(use('self', linear + 'get_project', { query: project }), record);
  const otherProfile = profile === 'claude' ? 'claude-depot' : 'claude';
  const hookRoot = path.join(f.shared, 'hooks');
  const pair = buildWorkbenchRoles({ productRoot: f.cwd, binding: f.binding, profile: otherProfile, hookRoot });
  const role = path.join(f.env.HOME, '.' + otherProfile, 'agents', pair.roles['design-paper'].name + '.md');
  const change = use('write', linear + 'save_issue', { project, team, title: 'test' });
  for (const file of [role, pair.hook.path]) {
    const saved = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    f.action(change, null, /комплект|определени|защит/);
    assert.equal(f.stats.writes, 0);
    f.installed(file, saved);
  }
  f.action(change);
  assert.equal(f.stats.writes, 1);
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
  for (const targets of [{ ...scoped[0].targets, projectIds: [rows[1].probe.projectId] },
    { ...scoped[0].targets, standaloneIssueIds: [rows[1].probe.projectId] }, { projectIds: [] }]) {
    assert.throws(() => registrations(write(registry, [{ ...scoped[0], targets }, scoped[1]])), /целей|занята/);
  }
  write(registry, rows);
  const manage = (...args) => spawnSync(process.execPath, [path.join(pack, 'scripts/workbench-probe.mjs'), ...args],
    { env: { PATH: process.env.PATH, HOME: isolated }, encoding: 'utf8' });
  const prepare = () => manage('prepare', registry);
  const result = prepare();
  assert.equal(result.status, 0, result.stderr);
  const pointer = result.stdout.trim();
  const ready = JSON.parse(fs.readFileSync(pointer));
  assert.notEqual(prepare().status, 0, 'do not replace a pending probe');
  assert.equal(ready.mode, 'probe');
  assert.notEqual(pointer, original.pointer);
  assert.deepEqual(fs.readFileSync(original.pointer), work);
  ok(original.launch());
  const fresh = (source, name) => {
    const dir = path.join(isolated, 'new-worktrees', name);
    git('-C', source, 'worktree', 'add', '-q', '--detach', dir, 'HEAD');
    write(path.join(dir, CONFIG_FILE), { projectName: 'other', linearTeam: 'Other' });
    return dir;
  };
  const trees = [rows[0].productRoot, clone].flatMap((source, i) => [fresh(source, i + '-a'), fresh(source, i + '-b')]);
  const foreign = path.join(isolated, 'foreign');
  git('clone', '-q', rows[0].productRoot, foreign);
  git('-C', foreign, 'remote', 'set-url', 'origin', 'git@github.com:sample-1/app.git');
  assert.throws(() => selectProduct(ready, fresh(foreign, 'foreign')), /регистрац/);
  const forged = path.join(isolated, 'forged');
  write(path.join(forged, '.git'), fs.readFileSync(path.join(trees[0], '.git'), 'utf8'));
  assert.throws(() => selectProduct(ready, forged), /обратной/);
  const launched = new Date().toISOString();
  fs.utimesSync(pointer, 1, 1);
  for (const profile of ['claude', 'claude-depot']) {
    const configDir = path.join(isolated, '.' + profile);
    const agents = path.join(configDir, 'agents');
    const names = fs.readdirSync(agents);
    assert.equal(names.length, 108);
    for (const name of names.filter(n => !n.startsWith('mono-demo-wb-'))) fs.utimesSync(path.join(agents, name), 1, 1);
    for (const { profiles } of ready.products)
      fs.utimesSync(path.join(path.dirname(pointer), '..', 'hooks', profiles[profile], 'stage-helper-hook.mjs'), 1, 1);
    const open = (index, cwd, number, target = rows[index].probe, role = index) => {
      const sessionId = 'private-' + number;
      const env = { ...original.env, HOME: isolated, CLAUDE_CONFIG_DIR: configDir, CLAUDE_SESSION_ID: sessionId };
      write(path.join(configDir, 'sessions/98765001.json'), { ...original.registration, sessionId, cwd });
      const name = names.find(n => n.startsWith('mono-' + rows[role].product + '-') && n.endsWith('-handoff.md')).slice(0, -3);
      const events = [listing([name]), delta([linear + 'get_project']), use('read', linear + 'get_project', { query: target.project }),
        answer('read', { id: target.project, uuid: target.projectId, teams: [{ id: rows[index].teamId }],
          url: 'https://linear.app/' + rows[index].workspace + '/project/demo' })];
      const log = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'), sessionId + '.jsonl');
      if (!fs.existsSync(log)) write(log, events.map(part => JSON.stringify({ sessionId, cwd, timestamp: launched,
        ...(part.type === 'tool_use' ? { type: 'assistant', message: { model: 'parent', content: [part] } }
          : part.type === 'tool_result' ? { type: 'user', message: { content: [part] } } : part) })).join('\n'));
      return spawnSync(process.execPath, [wb, 'before', '--probe', '--session', sessionId, '--role', 'handoff',
        '--target', JSON.stringify(target)], { cwd, env, encoding: 'utf8' });
    };
    const first = ok(open(0, clone, 1));
    assert.equal(first.config, path.join(rows[0].productRoot, CONFIG_FILE));
    for (const [index, tree] of trees.entries()) {
      const next = ok(open(0, tree, 10 + index));
      assert.equal(next.config, first.config);
      assert.equal(next.name, first.name);
    }
    assert.equal(ok(open(1, rows[1].productRoot, 2)).product, 'demo-2');
    assert.equal(ok(open(0, clone, 1)).name, first.name);
    assert.equal(ok(open(0, clone, 3)).name, first.name);
    refused(open(0, clone, 4, rows[1].probe), /пробы/, 1);
    refused(open(0, clone, 5, rows[0].probe, 1), /точного имени/, 1);
    refused(open(0, original.cwd, 6), /регистрац/, 1);
  }
  write(original.sessionFile, original.registration);
  ok(original.launch());
  const agents = path.join(isolated, '.claude/agents');
  const modified = write(path.join(agents, fs.readdirSync(agents).find(n => n.startsWith('mono-demo-1-'))), 'my change');
  const alias = path.join(isolated, '.claude-alias');
  fs.symlinkSync(path.join(isolated, '.claude'), alias);
  ok(manage('cleanup'));
  ok(manage('cleanup'));
  fs.unlinkSync(alias);
  assert.equal(fs.existsSync(pointer), false);
  assert.equal(fs.readdirSync(agents).length, 37);
  assert.equal(fs.readdirSync(path.join(isolated, '.claude-depot/agents')).length, 36);
  assert.equal(fs.readFileSync(modified, 'utf8'), 'my change');
  assert.deepEqual(fs.readFileSync(original.pointer), work);
  assert.deepEqual(fs.readFileSync(personal), savedSettings);
  ok(original.launch());
  refused(original.run([wb, 'product', '--probe']), /до старта сессии/, 1);
  const replaced = clone + '-old';
  fs.renameSync(clone, replaced);
  git('clone', '-q', rows[0].productRoot, clone);
  git('-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:sample-1/app.git');
  assert.throws(() => selectProduct(ready, clone), /заменена копия/);
  for (const change of [{ copies: [rows[1].productRoot] }, { teamId: other }, { workspace: 'other-space' }, { product: rows[1].product },
    { repository: 'wrong/app' }, { anchor: rows[1].anchor }, { probe: rows[1].probe, teamKey: 'B' }, { probe: null }]) {
    write(registry, [{ ...rows[0], ...change }, rows[1]]);
    assert.throws(() => registrations(registry, 'probe'));
  }
});

test('acceptance and parent writes reread the opposite profile even after an agent has finished', t => {
  const f = fixture(t, 'claude');
  ok(f.launch());
  f.parent.push(f.call);
  f.action(use('read', linear + 'get_project', { query: project }), record);
  f.finish();
  ok(f.after());
  const resume = agent => f.run([wb, 'before', ...f.before, '--role', 'handoff', '--caller', agent]);
  ok(resume(f.agent));
  refused(resume('another'), /журнала/, 1);
  const settings = path.join(f.env.HOME, '.claude-depot/settings.json');
  const saved = fs.readFileSync(settings, 'utf8');
  const changed = JSON.parse(saved);
  changed.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true;
  write(settings, changed);
  refused(f.after(), /automatic updates/, 1);
  write(settings, saved);
  const registry = path.join(f.env.HOME, '.claude-depot/plugins/installed_plugins.json');
  const plugins = JSON.parse(fs.readFileSync(registry));
  plugins.plugins['mono@mono-marketplace'][0].version = '0.0.0';
  write(registry, plugins);
  refused(f.after(), /claude-depot/, 1);
  refused(resume(f.agent), /claude-depot/, 1);
  refused(f.launch(), /claude-depot/, 1);
  refused(f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'], { project, team }), /claude-depot/, 1);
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
  const bypass = f.run([agents, 'check', '--host', 'codex', '--role', 'scout', '--kind', 'linear', '--config', f.file]);
  assert.notEqual(bypass.status, 0);
  assert.match(bypass.stderr, /Workbench/);
  const head = '1'.repeat(40);
  const sibling = path.join(path.dirname(f.root), 'sibling');
  const pins = dir => write(path.join(dir, 'dispatch/Q-1-a1/pins.json'), { product: 'demo', root: dir + '/',
    shipRepo: 'sample-0/app', liveRun: true, screenCheck: true });
  const file = pins(f.root);
  const saved = { issue: task.id, config: f.file, product_name: 'demo', root: f.root, attempt: 1,
    worktree: path.join(f.cwd, '.worktrees', task.id), pins: { file }, workbenchDispatch: digest('job prompt'),
    dispatchFile: write(path.join(path.dirname(file), 'dispatch.md'), 'job prompt') };
  write(path.join(path.dirname(file), 'spawn.json'), { ...saved, root: f.root + '/' });
  const requestTrace = processTable(f, [{ host: oldWorker }, { host: oldWorker }]);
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
  f.parent.push(delta([linear + 'get_issue']), use('worker-issue', linear + 'get_issue', { id: task.id }),
    answer('worker-issue', { ...task, description: 'job' }));
  f.sync();
  refused(verifySpawn(saved), /dispatch/, 1);
  refused(verifySpawn(saved, true), /retire/, 1);
  write(file, { ...JSON.parse(fs.readFileSync(file)), workbench: order, idea: { path: snapshot, projectId: project } });
  ok(verifySpawn({ ...saved, root: f.root + '/' }));
  assert.equal(requestTrace().filter(row => row.key === 'verify').length, 1);
  ok(verifySpawn(saved, true));
  assert.equal(requestTrace().filter(row => row.key === 'verify').length, 2);
  processTable(f, [{ host: oldWorker }, { host: oldWorker, born: 'Sun Dec 13 10:00:01 2026' }]);
  refused(verifySpawn(saved, true), /Workbench, resume\. Не удалось подтвердить подпись/, 1);
  processTable(f, [{ host: oldWorker }, { host: oldWorker }]);
  refused(verifySpawn({ ...saved, product_name: 'other' }, true), /другой запуск/, 1);
  refused(verifySpawn({ ...saved, config: alias }, true), /другой запуск/, 1);
  write(saved.dispatchFile, 'old prompt');
  refused(verifySpawn(saved), /dispatch.md/, 1);
  refused(verifySpawn(saved, true), /dispatch.md/, 1);
  write(saved.dispatchFile, 'job prompt');
  write(source, 'another job');
  refused(verifySpawn(saved), /не совпадает/, 1);
  write(source, 'job');
  f.parent.push(use('moved', linear + 'get_issue', { id: issue }), answer('moved', { ...task, projectId: other }));
  f.sync();
  refused(verifySpawn(saved, true), /цель/, 1);
  f.parent.splice(length);
  f.sync();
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
  refused(command('qa', 'open', '--root', f.root, '--issue', task.id, '--head', head, '--config', f.file), /launch-claude/, 1);
  refused(command('qa', 'close-polish', '--root', f.root, '--config', f.file, '--issue', task.id,
    '--head', head, '--repo', 'another/app'), /состояние QA/, 1);
  const live = space => command('qa', 'live-run', '--pins', pins(f.root), '--head', head, '--outcome', 'passed',
    '--report', 'https://linear.app/' + space + '/issue/Q-1#comment-test');
  refused(live('other'), /пространство/, 1);
  ok(live('test-space'));
  f.parent[f.parent.length - 1] = answer('read', { ...record, url: 'https://linear.app/other/project/demo' });
  f.sync();
  refused(f.launch(), /demo.*handoff.*цель/, 1);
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
  f.parent.push(use('task', linear + 'get_issue', { id: task.id }), answer('task', { ...task, description: body }));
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
  const prior = write(path.join(f.root, 'dispatch/Q-1-a1/snapshot/previous'), 'previous');
  const stub = f.env.NODE_OPTIONS;
  processTable(f, [{ host: oldWorker }, { host: oldWorker, hash: 'b'.repeat(40) }]);
  refused(dispatch(), /Workbench, dispatch\. Не удалось подтвердить подпись/, 1);
  assert.equal(fs.readFileSync(prior, 'utf8'), 'previous');
  assert.equal(fs.existsSync(path.join(f.cwd, '.worktrees')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry)), {});
  f.env.NODE_OPTIONS = stub;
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
    processTable(f, [{ host: oldWorker }, { host: oldWorker }, { host: oldWorker, invalid: true }]);
    refused(resume(), /Workbench, resume\. Не удалось подтвердить подпись/, 1);
    assert.deepEqual(fs.readFileSync(registry), before);
    f.env.NODE_OPTIONS = stub;
    const continued = ok(resume());
    assert.equal(continued.collector.pid, launched.collector.pid);
    const resumed = JSON.parse(fs.readFileSync(registry))[task.id];
    assert.equal(resumed.thread_id, entry.thread_id);
    assert.equal(resumed.attempt, 1);
    assert.notEqual(resumed.pid, entry.pid);
  } finally {
    f.env.NODE_OPTIONS = stub;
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
  processTable(f, [{ host: oldWorker }]);
  const dispatch = () => command('dispatch', '--root', f.root + '/', '--config', f.file,
    '--issue', task.id, '--snapshot', snapshot, ...f.before);
  context(other, project);
  refused(dispatch(), /get_issue/, 1);
  f.parent.push(use('task', linear + 'get_issue', { id: task.id }), answer('task', { ...task, description }));
  f.sync();
  refused(dispatch(), /снимок/, 1);
  context(issue, other);
  refused(dispatch(), /снимок/, 1);
  context(issue, project);
  write(path.join(snapshot, 'issue-Q-1.md'), 'another product');
  refused(dispatch(), /снимок/, 1);
  write(path.join(snapshot, 'issue-Q-1.md'), description);
  f.env.GIT_DIR = path.join(f.cwd, '.git');
  refused(dispatch(), /копия Git/, 1);
  delete f.env.GIT_DIR;
  assert.match(dispatch().stderr, /project-brief.md/); // the next required input, before any fetch
  const head = '1'.repeat(40);
  const refresh = (data, revision = 0) => command('qa', 'state-write', '--root', f.root + '/',
    '--file', write(path.join(snapshot, 'state.json'), data), '--expect', String(revision));
  const state = { workbench: product.workbench, tasks: { [task.id]: { issueId: issue, project, head } },
    projects: { [project]: { issues: [{ issue: task.id, head }] } } };
  const standalone = { workbench: product.workbench, tasks: { [task.id]: { issueId: issue, project: null, head } } };
  refused(refresh({ ...state, workbench: { ...product.workbench, workspace: 'other' } }), /состояние QA/, 1);
  refused(refresh(standalone), /цель/, 1);
  refused(refresh({ ...state, projects: {} }), /составе проекта/, 1);
  assert.equal(fs.existsSync(path.join(f.root, 'qa/state.json')), false);
  assert.equal(ok(refresh(state)).revision, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).tasks[task.id], state.tasks[task.id]);
  f.parent.push(use('new', linear + 'get_issue', { id: task.id }), answer('new', { ...task, uuid: other, projectId: null }));
  f.sync();
  refused(refresh(standalone, 1), /цель/, 1);
  f.parent.push(use('by-key', linear + 'get_issue', { id: task.id }), use('by-uuid', linear + 'get_issue', { id: issue }),
    answer('by-uuid', { ...task, projectId: null }));
  f.sync();
  refused(refresh(standalone, 1), /повторите get_issue/, 1);
  f.parent.push(answer('by-key', task));
  f.sync();
  refused(refresh(standalone, 1), /цель/, 1);
  f.parent.push(use('last', linear + 'get_issue', { id: task.id }), answer('last', { ...task, projectId: null }));
  f.sync();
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

test('a QA parent read can recover only in the same turn after failure, keeping contrary replies', () => {
  const launch = use('qa', 'Agent'), target = { issue: task.id, issueId: issue };
  const first = use('first', linear + 'get_issue', { id: issue });
  const failed = { ...answer('first', {}), is_error: true };
  const retry = use('retry', linear + 'get_issue', { id: task.id }), success = answer('retry', task);
  const refresh = (...rows) => qaHistory([launch, ...rows], launch, target);
  assert.deepEqual(refresh(first, failed, retry, success), [launch, retry, success]);
  assert.ok(refresh(first, retry, failed, success).includes(failed));
  assert.ok(refresh(first, failed, use('resume', 'SendMessage'), retry, success).includes(failed));
  assert.ok(refresh(first, failed, retry, answer('retry', { ...task, uuid: other })).includes(failed));
  const contrary = answer('first', { ...task, teamId: other });
  assert.ok(refresh(first, contrary, retry, success).includes(contrary));
});

const boundary = { type: 'system', subtype: 'compact_boundary', level: 'info', compactMetadata: { trigger: 'auto' } };
const summary = { ...original('earlier assignment'), isCompactSummary: true };
const compact = (names, tools) => [boundary, { type: 'progress' }, notice('service'), summary, delta(tools), listing(names)];

test('only an authenticated compact boundary permits one fresh identical Workbench catalog', () => {
  const names = Array.from({ length: 34 }, (_, i) => 'mono-test-wb-' + 'a'.repeat(20) + '-role-' +
    String.fromCharCode(97 + i % 26) + (i < 26 ? 'a' : 'b'));
  const tools = [linear + 'get_project'];
  const run = (...parts) => timeline([listing(names), delta([...tools, linear + 'save_issue']), ...parts]
    .map(row => ({ sessionId: session, cwd: '/project', ...row })), session, '/project');
  const again = compact(names.toReversed(), tools);
  const log = run(...again, ...again);
  assert.deepEqual(log.agents, new Set(names));
  assert.deepEqual(log.tools, new Set(tools));
  for (const parts of [[listing(names)], [summary, listing(names)], [original(JSON.stringify(boundary)), summary, delta(tools), listing(names)],
    [{ ...boundary, sessionId: 'wrong' }, ...again.slice(1)], [{ ...boundary, cwd: '/other' }, ...again.slice(1)],
    [{ ...boundary, agentId: 'unknown' }, ...again.slice(1)], [boundary, delta(tools), listing(names)],
    [boundary, summary, listing(names)], [boundary, original('summary'), delta(tools), listing(names)],
    [boundary, summary, original('intervening request'), delta(tools), listing(names)], [...again, listing(names)], [...again.slice(0, -1)],
    compact([...names, names[0]], tools), compact(names.slice(1), tools), compact([...names, names[0] + 'x'], tools)]) {
    assert.throws(() => run(...parts), /сжатия|неоднозначное|сессия/);
  }
});

test('QA compaction needs fresh complete tools and rejects even a late change of roles', t => {
  const f = fixture(t, 'claude', 'qa');
  const tools = f.child[0].attachment.addedNames;
  const parse = (...rows) => timeline([...f.child, boundary, summary, ...rows]
    .map(row => ({ ...row, agentId: f.agent, sessionId: session, cwd: f.cwd })), session, f.cwd, f.agent, f.role);
  assert.throws(() => parse(delta([]), listing([])), /сжатия|инструмент/);
  assert.throws(() => parse(delta(tools.slice(1)), listing([])), /сжатия|инструмент/);
  assert.throws(() => parse(delta(tools), delta([], [tools[0]])), /инструмент/);
  assert.throws(() => parse(delta(tools), listing([]), listing([f.roles.idea.name])), /роли/);
  assert.deepEqual(parse(delta(tools)).tools, new Set(tools));
});

test('compacted stage waits for its own listing and rejects later changes', t => {
  const f = fixture(t, 'claude');
  const tools = f.child[1].attachment.addedNames;
  const parse = (...rows) => timeline([...f.child, boundary, summary, ...rows]
    .map(row => ({ ...row, agentId: f.agent, sessionId: session, cwd: f.cwd })), session, f.cwd, f.agent, f.role);
  const same = listing(f.role.helpers);
  assert.throws(() => parse(delta(tools)), /сжатия/);
  assert.throws(() => parse(delta(tools), listing([])), /роли/);
  assert.throws(() => parse(delta(tools), same, listing([f.roles.idea.name])), /роли/);
  assert.throws(() => parse(delta([]), same, delta(tools)), /инструмент|сжатия/);
  assert.deepEqual(parse(delta(tools), same).agents, new Set(f.role.helpers));
});

test('compaction preserves earlier authorization, denied actions, conflicting observations and deliveries', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call, ...compact([f.role.name], f.parent[1].attachment.addedNames));
  f.action(use('confirm', linear + 'get_project', { query: project }), record);
  f.child.push(...compact(f.role.helpers, f.child[1].attachment.addedNames));
  f.action(use('work', 'Read', { file_path: f.file }), {});
  f.finish();
  ok(f.after());
  f.child.splice(4, 0, use('forbidden', 'Read'));
  f.sync();
  refused(f.after(), /сначала/, 1);
  f.child.splice(4, 1);
  f.child[0] = original('other order');
  f.sync();
  refused(f.after(), /поручение/, 1);
  f.child[0] = original(f.call.input.prompt);
  f.parent.splice(f.parent.indexOf(f.call), 0, use('changed', linear + 'get_project', { query: project }),
    answer('changed', { ...record, teams: [{ id: other }] }));
  f.sync();
  refused(f.after(), /проект|команд|цел/, 1);
});

test('MONO-858: losing a Linear tool during auto-compaction stops a running helper just like explicit removal', t => {
  const f = fixture(t, 'claude');
  const allRoles = Object.values(f.roles).map(entry => entry.name);
  assert.equal(allRoles.length, 36);
  const fullTools = f.parent[1].attachment.addedNames;
  assert.ok(fullTools.includes(linear + 'get_project') && fullTools.includes(linear + 'save_issue'));
  const withoutGetProject = fullTools.filter(name => name !== linear + 'get_project');

  f.parent[0] = listing(allRoles);
  f.parent.push(f.call);
  f.action(use('confirm', linear + 'get_project', { query: project }), record);
  f.action(use('load-both', 'ToolSearch', { query: 'select:' + linear + 'get_issue,' + linear + 'save_issue' }), {});

  const writeAttempt = use('write', linear + 'save_issue', { team, project, title: 'after disconnect' });
  const baseline = f.parent.length;

  // Compare explicit removal vs auto-compaction dropping get_project (keeping save_issue and all 34 roles).
  // Even re-adding get_project later must not revive the earlier assignment.
  for (const disruption of [
    [delta([], [linear + 'get_project'])],
    compact(allRoles.toReversed(), withoutGetProject),
    [...compact(allRoles.toReversed(), withoutGetProject), delta([linear + 'get_project'])],
  ]) {
    f.parent.push(...disruption);
    f.sync();
    f.action(writeAttempt, null, /подключение родителя изменилось/);
    f.finish();
    refused(f.after(), /подключение родителя изменилось/, 1);
    f.child.splice(-2);
    f.meta.finished = undefined;
    f.parent.splice(baseline);
    f.sync();
  }
  assert.equal(f.stats.writes, 0);

  // Compaction before launch that drops get_project invalidates the pre-compaction parent read even if re-added later.
  const preLaunch = f.parent.indexOf(f.call);
  f.parent.splice(preLaunch, 1, ...compact(allRoles, withoutGetProject), delta([linear + 'get_project']));
  f.sync();
  refused(f.launch(), /изменились инструменты Linear/, 1);
  f.parent.splice(preLaunch, f.parent.length - preLaunch, f.call);

  // Compaction preserving all Linear tools (even split across two deltas and without Desktop Linear) and all 34 roles succeeds.
  const mid = Math.ceil(fullTools.length / 2);
  f.parent.push(boundary, { type: 'progress' }, notice('service'), summary,
    delta(fullTools.slice(0, mid)), delta(fullTools.slice(mid)), listing(allRoles.toReversed()));
  f.sync();
  f.action(writeAttempt, task);
  f.action(use('verify-created', linear + 'get_issue', { id: issue }), task);
  f.finish();
  ok(f.after());

  // Unit check: no-helper role compaction waits for trailing deltas before checking missing Linear tools.
  const qa = fixture(t, 'claude', 'qa');
  const qaTools = qa.child[0].attachment.addedNames;
  const qaSearch = { type: 'assistant', effort: qa.role.effort, message: { model: qa.role.model,
    content: [use('qa-ts', 'ToolSearch', { query: 'select:' + linear + 'get_issue' })] } };
  const parseQa = (...rows) => timeline([delta([...qaTools, linear + 'get_project']), boundary, summary, ...rows]
    .map(row => ({ ...row, agentId: qa.agent, sessionId: session, cwd: qa.cwd })), session, qa.cwd, qa.agent, qa.role);
  assert.ok(parseQa(delta(qaTools)).events.some(e => e.type === 'disconnect'));
  assert.ok(parseQa(delta(qaTools), listing([])).events.some(e => e.type === 'disconnect'));
  assert.ok(parseQa(delta(qaTools), qaSearch, delta([linear + 'get_project'])).events.some(e => e.type === 'disconnect'));
  assert.equal(parseQa(delta([...qaTools, linear + 'get_project'])).events.some(e => e.type === 'disconnect'), false);
  const qaTarget = { projectId: project, project: record.id, issue: task.id, issueId: issue };
  // Restoring get_project in a second delta before listing or the next ToolSearch must NOT emit disconnect.
  for (const restoredRows of [
    [delta(qaTools), delta([linear + 'get_project']), listing([]), qaSearch],
    [delta(qaTools), delta([linear + 'get_project']), qaSearch],
  ]) {
    const parsed = parseQa(...restoredRows);
    assert.equal(parsed.events.some(e => e.type === 'disconnect'), false);
    assert.doesNotThrow(() => replay(parsed.events, { target: qaTarget, id: 'qa', role: qa.role, bundle: { binding, mode: 'work' } }));
  }
  assert.throws(() => replay(parseQa(delta(qaTools), listing([]), qaSearch).events,
    { target: qaTarget, id: 'qa', role: qa.role, bundle: { binding, mode: 'work' } }), /изменились инструменты Linear/);
  assert.throws(() => parseQa(delta(qaTools), delta([linear + 'get_project']), listing([qa.roles.idea.name])), /роли/);
});

for (const profile of ['claude', 'claude-depot']) {
  test(profile + ' technical stage confirms the project, resumes with its own id and checks its code scout in work mode', t => {
    const id = 'tech-evaluation';
    const f = fixture(t, profile, id);
    const start = ok(f.launch());
    const check = (entry, file, ...args) => f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check',
      '--host', 'claude-code', '--config', f.file, '--role', entry.role, '--definition', file,
      '--name', entry.name, '--session-started', start.started, ...args]);
    ok(check(f.role, start.definition, ...f.before));
    f.parent.push(f.call);
    f.action(use('load', 'ToolSearch', { query: 'select:' + linear + 'get_project' }), {});
    f.action(use('confirm', linear + 'get_project', { query: record.id }));
    f.action(use('early', 'Read', { file_path: f.file }), null, /сначала/);
    f.child.push(answer('confirm', record));
    f.finish();
    ok(f.after());
    const caller = ['--caller', f.agent];
    ok(f.run([wb, 'before', ...f.before, '--role', id, ...caller]));
    ok(check(f.role, start.definition, ...f.before, ...caller));
    const message = 'confirmed caller ' + f.agent;
    f.parent.push(use('send', 'SendMessage', { to: f.agent, message }), answer('send', { success: true, resumedAgentId: f.agent }));
    f.child.push(original(message));
    f.sync();
    refused(f.after(), /последнее поручение/, 1);
    f.action(use('again', linear + 'get_project', { query: project }), record);
    const kind = id + '-code-scout', role = f.roles[kind];
    const delegated = ['--kind', 'code', '--delegated', '--session', session];
    assert.notEqual(check(role, f.definition(kind), ...delegated, '--caller', 'unrelated').status, 0);
    ok(check(role, f.definition(kind), ...delegated, ...caller));
    f.action(use('scout', 'Agent', { subagent_type: role.name, prompt: 'read own definition' }), { agentId: 'b1' });
    const child = [original('read own definition'), use('self', 'Read', { file_path: f.definition(kind) })];
    write(f.base('b1') + '.meta.json', { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: role.name });
    const sync = () => write(f.base('b1') + '.jsonl', f.logs(child, 'b1', role));
    sync();
    ok(f.hookRun(child.at(-1), {}, role, 'b1'));
    child.push(answer('self', {}), use('return', 'SubagentHandback', { summary: 'read' }), answer('return', { delivered: true }));
    sync();
    ok(f.after(role, 'b1', 'scout'));
    f.action(use('final', 'SubagentHandback', { summary: 'done' }), { delivered: true });
    ok(f.after());
  });
}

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
  f.parent.push(use('closing', linear + 'get_issue', { id: task.id }), answer('closing', task),
    use('member', linear + 'get_issue', { id: second.id }), answer('member', second));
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
  f.parent.push(use('moved', linear + 'get_issue', { id: second.id }), answer('moved', { ...second, projectId: team }));
  f.sync();
  refused(publish(build), /цель/, 1);
  refused(launch(), /цель/, 1);
  assert.equal(fs.existsSync(pathLaunch), false);
  f.parent.splice(-2);
  f.sync();
  ok(launch());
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
  f.parent.push(use('closing', linear + 'get_issue', { id: task.id }), answer('closing', task),
    use('member', linear + 'get_issue', { id: second.id }), answer('member', second));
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

test('MONO-861 Workbench rereads Linear transcript under QA mutex before publishing expectations and launching pass', async t => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const f = fixture(t, 'claude', 'qa', 'work', false, 'demo',
    { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] });
  const head = '1'.repeat(40), secondHead = '2'.repeat(40);
  const second = { ...task, id: 'Q-2', uuid: other };
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '3'.repeat(40) });
  const workbench = ok(f.run([wb, 'product'])).workbench;
  const build = [{ issue: task.id, head }, { issue: second.id, head: secondHead }];
  const state = {
    workbench,
    tasks: {
      [task.id]: { issueId: issue, head, project },
      [second.id]: { issueId: other, head: secondHead, project },
    },
    projects: {
      [project]: {
        heldIssues: [second.id, task.id],
        issues: build.map((item, i) => ({ ...item, labels: [], statusType: 'started', mergedAt: null,
          issueId: i ? other : issue })),
      },
    },
  };
  const expected = { ...qa.expected, workbench, project, issueId: issue, projectId: project, scope: 'project', build };
  const inputFile = write(path.join(f.root, 'input.json'), expected);
  const expectedPath = path.join(qa.dir, 'project-expected.json');
  const launchPath = path.join(qa.dir, 'project-launch.json');
  const progressPath = path.join(qa.dir, 'project-progress.json');
  const args = ['--root', f.root, '--scope', 'project', '--issue', task.id, '--head', head];
  f.parent.push(use('closing', linear + 'get_issue', { id: task.id }), answer('closing', task),
    use('member', linear + 'get_issue', { id: second.id }), answer('member', second));
  f.sync();
  ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'state-write', '--root', f.root,
    '--file', write(path.join(f.root, 'state.json'), state), '--expect', '0']));

  // Test-only preload notifies the parent right before the child blocks on the target mutex.
  const probe = write(path.join(f.env.HOME, 'mutex-probe.cjs'), `
const fs = require('node:fs');
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const loaded = load.call(this, request, parent, isMain);
  if (request === 'node:sqlite' && !loaded._wbWrapped) {
    loaded._wbWrapped = true;
    const Orig = loaded.DatabaseSync;
    loaded.DatabaseSync = class extends Orig {
      constructor(file, ...rest) { super(file, ...rest); this._wbFile = file; }
      exec(sql) {
        if (sql === 'BEGIN IMMEDIATE' && process.env.WB_PROBE_FILE &&
            (!process.env.WB_PROBE_DB || this._wbFile === process.env.WB_PROBE_DB)) {
          fs.appendFileSync(process.env.WB_PROBE_FILE, '1\\n');
        }
        return super.exec(sql);
      }
    };
  }
  return loaded;
};
`);
  async function runWhileLocked(mutexFile, argv, mutateWhileWaiting) {
    fs.mkdirSync(path.dirname(mutexFile), { recursive: true });
    const marker = path.join(f.env.HOME, 'lock-' + Math.random().toString(16).slice(2) + '.txt');
    const db = new DatabaseSync(mutexFile);
    db.exec('BEGIN IMMEDIATE');
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { db.exec('ROLLBACK'); } catch {}
      db.close();
    };
    try {
      const env = { ...f.env, NODE_OPTIONS: f.env.NODE_OPTIONS + ' --require=' + JSON.stringify(probe),
        WB_PROBE_FILE: marker, WB_PROBE_DB: mutexFile };
      const child = spawn(process.execPath, [path.join(pack, 'scripts/orchestrator/qa.mjs'), ...argv],
        { cwd: f.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const done = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', status => resolve({ status, stdout, stderr }));
      });
      const deadline = Date.now() + 60_000;
      while (!fs.existsSync(marker)) {
        assert.equal(child.exitCode, null, `child exited before lock: ${stderr}`);
        assert.ok(Date.now() < deadline, 'timed out waiting for child to reach QA mutex');
        await delay(15);
      }
      assert.equal(child.exitCode, null);
      mutateWhileWaiting();
      release();
      return await done;
    } finally {
      release();
    }
  }

  const stateMutex = path.join(f.root, 'qa/state-mutex.db');
  const taskMutex = path.join(f.root, 'qa', task.id, 'host-mutex.db');
  const publishArgs = ['publish', ...args, '--part', 'expected', '--file', inputFile];
  const launchArgs = ['launch-claude', ...args, '--config', f.file, '--definition', f.definition('qa'),
    '--name', f.role.name, '--session-started', f.started, '--recording', 'cast', ...f.before];
  const stateWriteArgs = ['state-write', '--root', f.root, '--file', path.join(f.root, 'state.json'), '--expect', '1'];

  // 1. Contradictory Linear response arriving while publish waits on state-mutex.db is rejected before writing.
  const stalePublish = await runWhileLocked(stateMutex, publishArgs, () => {
    f.parent.push(use('moved-1', linear + 'get_issue', { id: second.id }), answer('moved-1', { ...second, projectId: team }));
    f.sync();
  });
  refused(stalePublish, /цель/, 1);
  assert.equal(fs.existsSync(expectedPath), false);

  // 2. Contradictory Linear response arriving while publish waits on host-mutex.db is also rejected before writing.
  f.parent.splice(-2);
  f.sync();
  const staleTaskLockPublish = await runWhileLocked(taskMutex, publishArgs, () => {
    f.parent.push(use('moved-task', linear + 'get_issue', { id: second.id }), answer('moved-task', { ...second, projectId: team }));
    f.sync();
  });
  refused(staleTaskLockPublish, /цель/, 1);
  assert.equal(fs.existsSync(expectedPath), false);

  // 3. Contradictory Linear response arriving while state-write waits on state-mutex.db is rejected without changing state.
  f.parent.splice(-2);
  f.sync();
  const statePath = path.join(f.root, 'qa/state.json');
  const stateBefore = fs.readFileSync(statePath, 'utf8');
  const staleStateWrite = await runWhileLocked(stateMutex, stateWriteArgs, () => {
    f.parent.push(use('moved-state', linear + 'get_issue', { id: second.id }), answer('moved-state', { ...second, projectId: team }));
    f.sync();
  });
  refused(staleStateWrite, /цель/, 1);
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateBefore);

  // 3b. Overwriting the shared state input file while state-write waits on state-mutex.db keeps the snapshot bound to --expect.
  f.parent.splice(-2);
  f.sync();
  const staleHead = '9'.repeat(40);
  const replacedState = {
    ...state,
    tasks: { ...state.tasks, [second.id]: { issueId: other, head: staleHead, project } },
    projects: {
      [project]: {
        ...state.projects[project],
        issues: state.projects[project].issues.map(row => row.issue === second.id ? { ...row, head: staleHead } : row),
      },
    },
  };
  const keptStateWrite = ok(await runWhileLocked(stateMutex, stateWriteArgs, () => {
    write(path.join(f.root, 'state.json'), replacedState);
  }));
  assert.equal(keptStateWrite.revision, 2);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).tasks[second.id].head, secondHead);

  // 4. Consistent Linear response arriving while publish waits on state-mutex.db succeeds.
  ok(await runWhileLocked(stateMutex, publishArgs, () => {
    f.parent.push(use('fresh-1', linear + 'get_issue', { id: second.id }), answer('fresh-1', second));
    f.sync();
  }));
  assert.equal(fs.existsSync(expectedPath), true);
  const savedExpected = fs.readFileSync(expectedPath, 'utf8');

  // 5. Contradictory Linear response arriving while launch-claude waits on state-mutex.db is rejected before launching.
  const staleLaunch = await runWhileLocked(stateMutex, launchArgs, () => {
    f.parent.push(use('moved-2', linear + 'get_issue', { id: second.id }), answer('moved-2', { ...second, projectId: team }));
    f.sync();
  });
  refused(staleLaunch, /цель/, 1);
  assert.equal(fs.existsSync(launchPath), false);
  assert.equal(fs.existsSync(progressPath), false);
  assert.equal(fs.readFileSync(expectedPath, 'utf8'), savedExpected);

  // 6. Consistent Linear response arriving while launch-claude waits on state-mutex.db succeeds.
  f.parent.splice(-2);
  f.sync();
  ok(await runWhileLocked(stateMutex, launchArgs, () => {
    f.parent.push(use('fresh-2', linear + 'get_issue', { id: second.id }), answer('fresh-2', second));
    f.sync();
  }));
  assert.equal(fs.existsSync(launchPath), true);
});

test('Workbench retirement checks the actual legacy worker, saved plan and fallback paths under lock', t => {
  const f = fixture(t, 'claude');
  const dir = path.join(f.root, 'dispatch/Q-1-a1');
  const worktree = path.join(f.cwd, '.worktrees', task.id);
  const file = write(path.join(dir, 'pins.json'), { worktree, product: 'demo', root: f.root, shipRepo: 'sample-0/app' });
  const entry = { stage: 'mono-deliver', issue: task.id, attempt: 1, product_name: 'demo', config: f.file,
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

test('only the parent can return from a physical subdirectory between two automatic compactions', t => {
  const f = fixture(t, 'claude');
  const names = Object.values(f.roles).map(r => r.name);
  const tools = f.parent[1].attachment.addedNames;
  f.parent[0] = listing(names);
  const inside = path.join(f.cwd, 'scripts');
  fs.mkdirSync(inside);
  const rows = parts => f.logs(parts).trim().split('\n').map(line => JSON.parse(line));
  const first = rows([...f.parent, ...compact(names, tools)]);
  const visit = rows([use('local', 'Read', { file_path: 'module.mjs' }), answer('local', {})])
    .map(row => ({ ...row, cwd: inside }));
  const returned = rows([original('back'), ...compact(names, tools)]);
  const parse = list => timeline(list, session, f.cwd);
  const history = [...first, ...visit, ...returned];
  const log = parse(history);
  assert.equal(log.agents.size, 36);
  assert.deepEqual(log.events.map(e => e.id ?? e.tool_use_id), ['read', 'read', 'local', 'local']);
  assert.throws(() => parse([...first, ...visit]), /папку запуска/);
  assert.throws(() => timeline(history.map(row => ({ ...row, agentId: f.agent })), session, f.cwd, f.agent), /папка/);
  assert.throws(() => parse([...history, ...rows([use('local', 'Read')])]), /неоднозначный/);
  const link = path.join(f.cwd, 'alias'), nested = path.join(inside, 'nested');
  fs.symlinkSync(inside, link);
  fixtureProduct(nested, 'sample');
  fs.mkdirSync(path.join(nested, 'src'));
  for (const cwd of [f.cwd + '-other', inside + '/../scripts', f.cwd + '/.git', link, nested, path.join(nested, 'src')]) {
    assert.throws(() => parse([...first, { ...visit[0], cwd }, ...returned]), /папка/);
  }
  f.parent.push(...compact(names, tools), ...visit, ...returned);
  f.sync();
  ok(f.launch());
  const wrong = { ...rows([f.call])[0], cwd: inside };
  f.parent.push(wrong, original('back'));
  f.action(use('own', linear + 'get_project', { query: project }), null, /папка запуска/);
  f.parent.splice(-2, 2, f.call);
  f.action(use('own', linear + 'get_project', { query: project }), record);
  f.finish();
  ok(f.after());
});

function agyFixture(t, { comm, parentComm, unsigned, targets, dispatch = false, includeAgyInReady = true, outside = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-wb-')));
  if (dispatch) guardScratch(home);
  t.after(async () => {
    try { if (dispatch) assert.deepEqual(await reapScratch(home), []); }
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
  const bundle = buildWorkbenchRoles({ productRoot: cwd, binding: bound, profile: 'claude-depot', hookRoot: path.join(shared, 'hooks'), mode: 'work' });
  const { version } = bundle;
  const sha = '1'.repeat(40);
  const agyPack = path.join(home, '.gemini/config/plugins/mono');
  fs.cpSync(pack, agyPack, { recursive: true });
  write(path.join(agyPack, 'plugin.json'), { name: 'mono', version, description: 'Mono', skills: ['./skills'] });
  const packDigest = agyTreeDigest(agyPack);
  const metaFile = write(path.join(agyPack, '.mono-agy-install.json'), {
    source: 'darkdepot/mono', tag: 'v' + version, version, revision: sha, digest: packDigest, installedAt: '2026-12-01T00:00:00.000Z',
  });
  fs.utimesSync(metaFile, 1, 1);
  // Register only claude-depot (plus optional antigravity); never create ~/.claude.
  const depotDir = path.join(home, '.claude-depot');
  const source = { source: 'github', repo: 'darkdepot/mono', ref: 'v' + version };
  write(path.join(depotDir, 'settings.json'), { extraKnownMarketplaces: { 'mono-marketplace': { source } } });
  write(path.join(depotDir, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source } });
  write(path.join(depotDir, 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': [
    { version, gitCommitSha: sha, installPath: depot, scope: 'user' }] } });
  const codex = path.join(home, '.codex');
  const packRoots = { 'claude-depot': depot, ...(includeAgyInReady ? { antigravity: agyPack } : {}) };
  const ready = { productRoot: cwd, mode: 'work', connectors: { 'claude-depot': bundle.connectors },
    products: [{ binding: bound, profiles: { 'claude-depot': bundle.fingerprint } }],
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
  const watchdog = dispatch && write(path.join(home, 'collector-watch.cjs'),
    "if (process.argv.includes('--foreground')) " + ownerWatchdog());
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') && !key.startsWith('CLAUDE_') && !key.startsWith('ANTIGRAVITY_')));
  const env = { ...clean, HOME: home, TMPDIR: fs.mkdtempSync(path.join(home, 'tmp-')),
    ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: session,
    NODE_OPTIONS: '--import=' + pathToFileURL(stub).href };
  if (watchdog) env.NODE_OPTIONS += ' --require=' + JSON.stringify(watchdog);
  const run = (args, input) => spawnSync(process.execPath, args,
    { cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 120_000 });
  return { home, cwd, root, shared, file, binding: bound, agyPack, metaFile, pointer, ready, env, run, version, sha };
}

test('Antigravity Workbench session passes host, workbench-install, product, dispatch, spawn, resume, retire and QA checks without ~/.claude', async t => {
  for (const comm of [
    '/Users/operator/.linear/local-coding-worker/agent-packages/fixture/release/antigravity',
    '/Users/operator/.local/bin/agy',
  ]) {
    const f = agyFixture(t, { comm, parentComm: comm, dispatch: true });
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
      assert.equal(pins.workbench.client, 'antigravity');
      assert.equal(pins.workbench.session, session);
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
    assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'Antigravity checks must never touch ~/.claude');
  }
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

  // Claude-only commands fail closed cleanly in Antigravity Workbench.
  refused(f.run([agyWb, 'product', '--probe']), /только для Claude/, 1);
  refused(f.run([agyWb, 'before', '--role', 'handoff', '--target', JSON.stringify({ project: record.id, projectId: project })]), /Claude Workbench/, 1);
  refused(f.run([agyWb, 'after', '--agent', 'a1', '--name', 'x', '--session', session, '--read', 'r',
    '--target', JSON.stringify({ project: record.id, projectId: project })]), /Claude Workbench/, 1);
  refused(f.run([agyQa, 'launch-claude', '--root', f.root, '--config', f.file, '--issue', task.id, '--head', '1'.repeat(40)]), /помощника QA Claude/, 1);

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

  // Unsigned Linear Coding Worker fails closed.
  const bad = agyFixture(t, { unsigned: true });
  refused(bad.run([path.join(bad.agyPack, 'scripts/workbench.mjs'), 'product']), /Не удалось подтвердить подпись Linear Coding Worker/, 1);

  // A Claude Workbench session that spawns an agy child stays on the Claude path (never misdetected as Antigravity).
  const claudeWithAgyChild = agyFixture(t, { comm: 'claude', parentComm: '/Users/operator/.local/bin/agy' });
  claudeWithAgyChild.env.CLAUDE_CONFIG_DIR = path.join(claudeWithAgyChild.home, '.claude-depot');
  refused(claudeWithAgyChild.run([path.join(depot, 'scripts/workbench.mjs'), 'product']), /нет регистрации сессии процесса Claude/, 1);

  assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'Antigravity refusals must never touch ~/.claude');
});

test('MONO-933: QA publication on >50KB comments recovers from persisted-output without bricking the append-only session', async t => {
  const f = fixture(t, 'claude', 'qa');
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40), kind: 'no-behavior' });
  f.parent.push(use('parent-issue', linear + 'get_issue', { id: task.id }), answer('parent-issue', task));
  f.sync();
  const expectation = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench, issueId: issue, projectId: project };
  ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root, '--issue', task.id,
    '--head', head, '--part', 'expected', '--file', write(path.join(f.root, 'expected.json'), expectation)]));
  const start = ok(f.launch());
  const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
    '--root', f.root, '--issue', task.id, '--head', head, '--definition', start.definition, '--name', start.name,
    '--session-started', start.started, '--video-omission-reason', 'Comments only', ...f.before]));
  const started = opened.launch;
  const command = (cmd, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), cmd,
    '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', started.id, ...args]);
  const check = cmd => command(cmd, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
  const user = content => ({ type: 'user', message: { content } });
  const send = (id, message) => {
    f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
    f.child.push(user(message));
  };
  const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  const persisted = '<persisted-output>\nOutput too large (56.4KB). Full output saved to: /tmp/tool-results/comments.txt\n\nPreview (first 2KB):\n{"comments":[\n</persisted-output>';
  const c1 = '00000000-0000-4000-a000-000000000201';
  const c2 = '00000000-0000-4000-a000-000000000202';
  const largeA = 'а'.repeat(16000);
  const largeB = 'б'.repeat(16000);
  assert.match(f.role.bytes, /list_comments.*limit/u);

  f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + start.order;
  f.parent.push(f.call, answer('launch', { agentId: f.agent }));
  f.child.push(original(f.call.input.prompt), reply('Готов'));
  f.sync();
  const assignment = 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.videoOmissionReason + '\nВыполни mono:qa';
  send('assignment', assignment);
  f.action(use('r-key', linear + 'get_issue', { id: task.id }), task);
  f.action(use('r-uuid', linear + 'get_issue', { id: issue }), task);
  // Large persisted list_comments during check phase must not block publication-claude-begin.
  f.action(use('check-comments', linear + 'list_comments', { issueId: issue }));
  f.child.push({ type: 'tool_result', tool_use_id: 'check-comments', content: persisted });
  qa.config = readGateConfig(f.file);
  const report = fixtureReport(qa, opened);
  publishPassFile({ ...qa, part: 'report', value: report });
  if (opened.progress) assert.equal(settlePass(qa).action, 'closed');
  const reportBlock = '\n`````json\n' + JSON.stringify(report) + '\n`````';
  f.child.push(use('hb', 'SubagentHandback', { message: reportBlock }), answer('hb', { success: true, message: 'ok' }));
  f.sync();

  const turn = ok(check('publication-claude-begin'));
  assert.match(turn.prompt, /list_comments.*limit/u);
  send('pub-1', turn.prompt);
  const body = formatQaPublication({ ...qa, launchId: started.id });
  f.action(use('pub-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.action(use('pub-big', linear + 'list_comments', { issueId: issue }));
  f.child.push({ type: 'tool_result', tool_use_id: 'pub-big', content: [{ type: 'text', text: persisted }] });
  f.sync();

  // Append-only transcript: a timeout on save_comment stays fatal, while a real PreToolUse hook refusal allows paginated recovery.
  const blockedWrite = use('blocked-write', linear + 'save_comment', { issueId: issue, body });
  f.child.push(blockedWrite);
  f.sync();
  const blockedRes = f.hookRun(blockedWrite);
  refused(blockedRes, /сохранён в файл.*limit/u);
  f.child.push({ type: 'tool_result', tool_use_id: blockedWrite.id, is_error: true, content: 'Request timed out' });
  f.action(use('blocked-after-timeout', linear + 'list_comments', { issueId: issue, limit: 1 }), null, /сохранён в файл.*limit/u);
  f.child.pop();
  f.child.push({ type: 'tool_result', tool_use_id: blockedWrite.id, is_error: true,
    content: 'PreToolUse:mcp__linear__save_comment hook error: ' + blockedRes.stderr });
  f.sync();

  // Page 1 succeeds, page 2 hits >50KB persisted-output, stale cursor retry is rejected before execution and kept in the log.
  f.action(use('p1', linear + 'list_comments', { issueId: issue, limit: 2 }),
    { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 });
  f.action(use('p2', linear + 'list_comments', { issueId: issue, limit: 2, cursor: c1 }));
  f.child.push({ type: 'tool_result', tool_use_id: 'p2', content: persisted });
  const staleCursor = use('stale-cursor', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c1 });
  f.child.push(staleCursor);
  f.sync();
  const staleRes = f.hookRun(staleCursor);
  refused(staleRes, /сохранён в файл.*без cursor.*limit/u);
  f.child.push({ type: 'tool_result', tool_use_id: staleCursor.id, is_error: true, content: staleRes.stderr });
  f.sync();

  // Restart from page 1 with limit: 1, complete >50KB comments, publish, and read back in pages.
  f.action(use('s1', linear + 'list_comments', { issueId: issue, limit: 1 }),
    { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 });
  f.action(use('s2', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c1 }),
    { comments: [{ id: c2, body: largeB }], hasNextPage: false });
  const saved = { id: other, body, parentId: null, attachments: [], createdAt: f.started, updatedAt: f.started,
    resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
  f.action(use('real-write', linear + 'save_comment', { issueId: issue, body }), saved);
  f.action(use('rb1', linear + 'list_comments', { issueId: issue, limit: 1 }),
    { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 });
  f.action(use('rb2', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c1 }),
    { comments: [{ id: c2, body: largeB }], hasNextPage: true, cursor: c2 });
  f.action(use('rb3', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c2 }),
    { comments: [saved], hasNextPage: false });
  f.action(use('rb-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other })));
  f.sync();

  ok(check('verify-claude'));
  ok(command('publication-claude-end', '--token', turn.token));

  // Parent also hits persisted-output first, gets clear guidance, then confirms via limit: 1 pages.
  const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
  const bodyFile = write(path.join(f.root, 'readback.md'), body);
  const confirm = () => command('confirm-publication', '--body-file', bodyFile, '--comment-id', other);
  f.parent.push(
    later('p-big', linear + 'list_comments', { issueId: issue }), { type: 'tool_result', tool_use_id: 'p-big', content: persisted },
    later('p-issue', linear + 'get_issue', { id: issue }), answer('p-issue', { ...task, attachments: [] }),
  );
  f.sync();
  refused(confirm(), /независимое.*сохранён в файл.*limit/u, 1);

  f.parent.push(
    later('p-c1', linear + 'list_comments', { issueId: issue, limit: 1 }), answer('p-c1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    later('p-c2', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), answer('p-c2', { comments: [{ id: c2, body: largeB }], hasNextPage: true, cursor: c2 }),
    later('p-c3', linear + 'list_comments', { issueId: issue, limit: 1, cursor: c2 }), answer('p-c3', { comments: [saved], hasNextPage: false }),
  );
  f.sync();
  ok(confirm());
});

test('MONO-859: begin and end agree on neighboring Q-2 list_comments errors while still rejecting unrecovered Q-1 errors before opening a turn', t => {
  const f = fixture(t, 'claude', 'qa');
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40), kind: 'no-behavior' });
  f.parent.push(use('parent-issue', linear + 'get_issue', { id: task.id }), answer('parent-issue', task));
  f.sync();
  const expectation = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench, issueId: issue, projectId: project };
  ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root, '--issue', task.id,
    '--head', head, '--part', 'expected', '--file', write(path.join(f.root, 'expected.json'), expectation)]));
  const start = ok(f.launch());
  const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
    '--root', f.root, '--issue', task.id, '--head', head, '--definition', start.definition, '--name', start.name,
    '--session-started', start.started, '--video-omission-reason', 'Comments only', ...f.before]));
  const started = opened.launch;
  const command = (cmd, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), cmd,
    '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', started.id, ...args]);
  const check = cmd => command(cmd, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
  const user = content => ({ type: 'user', message: { content } });
  const send = (id, message) => {
    f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
    f.child.push(user(message));
  };
  const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

  f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + start.order;
  f.parent.push(f.call, answer('launch', { agentId: f.agent }));
  f.child.push(original(f.call.input.prompt), reply('Готов'));
  const assignment = 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.videoOmissionReason + '\nВыполни mono:qa';
  send('assignment', assignment);
  f.action(use('r-key', linear + 'get_issue', { id: task.id }), task);
  f.action(use('r-uuid', linear + 'get_issue', { id: issue }), task);
  qa.config = readGateConfig(f.file);
  const report = fixtureReport(qa, opened);
  publishPassFile({ ...qa, part: 'report', value: report });
  f.child.push(use('hb', 'SubagentHandback', { message: '\n`````json\n' + JSON.stringify(report) + '\n`````' }),
    answer('hb', { success: true, message: 'ok' }));

  // 1. After QA launch for Q-1, parent reads neighboring Q-2 in the same project, hits an error on Q-2 list_comments, then re-reads Q-2 successfully.
  const q2 = '00000000-0000-4000-a000-000000000302';
  const q2Comment = '00000000-0000-4000-a000-000000000303';
  const q2Task = { ...task, id: 'Q-2', uuid: q2, url: 'https://linear.app/test-space/issue/Q-2' };
  f.parent.push(
    use('q2-issue', linear + 'get_issue', { id: 'Q-2' }), answer('q2-issue', q2Task),
    use('q2-fail', linear + 'list_comments', { issueId: q2 }), { ...answer('q2-fail', {}), is_error: true },
    use('q2-ok', linear + 'list_comments', { issueId: q2 }), answer('q2-ok', { comments: [{ id: q2Comment, body: 'neighbor' }], hasNextPage: false }),
  );
  f.sync();

  // 2. An unrecovered list_comments error on Q-1 itself must refuse begin WITHOUT opening an active turn;
  // recovering Q-1 in the same turn allows begin and end again.
  const turnFile = path.join(qa.dir, `publish-${started.id}.json`);
  for (const ref of [issue, task.id]) {
    f.parent.push(use('q1-fail-' + ref, linear + 'list_comments', { issueId: ref }),
      { ...answer('q1-fail-' + ref, {}), is_error: true });
    f.sync();
    refused(check('publication-claude-begin'), /Linear отказал/, 1);
    assert.equal(fs.existsSync(turnFile), false, 'begin must not open an active turn when Q-1 has an unrecovered error');
    f.parent.splice(-2);
    f.sync();
  }
  f.parent.push(
    use('q1-transient', linear + 'list_comments', { issueId: issue }), { ...answer('q1-transient', {}), is_error: true },
    use('q1-recovered', linear + 'list_comments', { issueId: issue }), answer('q1-recovered', { comments: [], hasNextPage: false }),
  );
  f.sync();

  // 3. With only Q-2's failure (and retry) in parent history, Q-1 publication begin -> publish -> end -> confirm succeeds.
  const turn = ok(check('publication-claude-begin'));
  send('pub-1', turn.prompt);
  const body = formatQaPublication({ ...qa, launchId: started.id });
  const saved = { id: other, body, parentId: null, attachments: [], createdAt: f.started, updatedAt: f.started,
    resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
  f.action(use('p-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.action(use('p-list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
  f.action(use('p-write', linear + 'save_comment', { issueId: issue, body }), saved);
  f.action(use('rb-list', linear + 'list_comments', { issueId: issue }), { comments: [saved], hasNextPage: false });
  f.action(use('rb-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other })));
  f.sync();

  ok(check('verify-claude'));
  ok(command('publication-claude-end', '--token', turn.token));

  const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
  const bodyFile = write(path.join(f.root, 'readback.md'), body);
  const confirm = () => command('confirm-publication', '--body-file', bodyFile, '--comment-id', other);
  // After end, a failed list_comments by short key Q-1 blocks confirmation until a same-turn UUID retry succeeds.
  f.parent.push(
    later('par-key-fail', linear + 'list_comments', { issueId: task.id }), { ...answer('par-key-fail', {}), is_error: true },
    later('par-issue', linear + 'get_issue', { id: issue }), answer('par-issue', { ...task, attachments: [] }),
  );
  f.sync();
  refused(confirm(), /Linear отказал/, 1);
  f.parent.push(
    later('par-comments', linear + 'list_comments', { issueId: issue }), answer('par-comments', { comments: [saved], hasNextPage: false }),
  );
  f.sync();
  ok(confirm());
});

for (const [profile, stage, preload] of [
  ['claude', 'handoff', false],
  ['claude-depot', 'research', false],
  ['claude', 'discovery', true],
  ['claude-depot', 'handoff', true],
]) test(`MONO-824: ${profile} ${stage} ${preload ? 'with' : 'without'} preloaded get_issue confirms created issue and blocks spoofing or extra schemas`, t => {
  const f = fixture(t, profile, stage);
  f.parent.push(f.call);
  f.action(use('own', linear + 'get_project', { query: record.id }), record);
  if (preload) {
    const loadBoth = use('load-both', 'ToolSearch', { query: 'select:' + linear + 'get_issue,' + linear + 'save_issue' });
    f.action(loadBoth);
    f.child.push({ type: 'tool_result', tool_use_id: loadBoth.id, content: [
      { type: 'tool_reference', tool_name: linear + 'get_issue' },
      { type: 'tool_reference', tool_name: linear + 'save_issue' },
    ] });
    f.sync();
  } else {
    f.action(use('load-save', 'ToolSearch', { query: 'select:' + linear + 'save_issue' }), {});
  }
  f.action(use('create', linear + 'save_issue', { project, team, title: 'created' }), task);
  // Before confirming the created issue, premature writes, extra schemas and completion are refused.
  f.action(use('early-write', linear + 'save_comment', { projectId: project, body: 'early' }), null, /Перечитайте созданную задачу/);
  f.action(use('early-create', linear + 'save_issue', { project, team, title: 'second' }), null, /Перечитайте созданную задачу/);
  f.action(use('bad-schema-project', 'ToolSearch', { query: 'select:' + linear + 'get_project' }), null, /схема/);
  f.action(use('bad-schema-extra', 'ToolSearch', { query: 'select:' + linear + 'get_issue,' + linear + 'save_comment' }), null, /схема/);
  f.action(use('bad-schema-foreign', 'ToolSearch', { query: 'select:mcp__claude_ai_Linear__get_issue' }), null, /схема/);
  f.action(use('early-done', 'SubagentHandback', { summary: 'early' }), null, /подтверждения перед возвратом/);
  if (!preload) {
    f.action(use('load-read', 'ToolSearch', { query: 'select:' + linear + 'get_issue' }), {});
  }
  // Spoofing the returned issue number on get_issue is refused.
  f.child.push(use('spoof', linear + 'get_issue', { id: issue }), answer('spoof', { ...task, id: 'Q-99' }));
  f.sync();
  f.action(use('after-spoof', linear + 'save_comment', { projectId: project, body: 'x' }), null, /цель Linear не совпадает/);
  f.child.splice(-2);
  f.sync();
  // Confirming by UUID with matching key unlocks writes and completion.
  f.action(use('confirm', linear + 'get_issue', { id: issue }), task);
  f.action(use('comment', linear + 'save_comment', { issueId: issue, body: 'ok' }), { id: other, issueId: issue, parentId: null });
  f.finish();
  ok(f.after());
});

test('MONO-827: confirm-publication accounts for parent list_comments re-reads by issue key and UUID in both orders', t => {
  const f = fixture(t, 'claude', 'qa');
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40), kind: 'no-behavior' });
  const expected = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench,
    project, issueId: issue, projectId: project, scope: 'task' };
  const command = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name,
    '--root', f.root, '--issue', task.id, '--head', head, ...args]);
  f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }), answer('assigned-qa', task));
  f.sync();
  ok(command('publish', '--part', 'expected', '--file', write(path.join(f.root, 'expected.json'), expected)));
  const start = ok(f.launch());
  const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
    '--root', f.root, '--issue', task.id, '--head', head, '--definition', start.definition, '--name', start.name,
    '--session-started', start.started, '--video-omission-reason', 'Comments only', ...f.before]));
  const started = opened.launch;
  const check = cmd => command(cmd, '--launch-id', started.id, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
  const user = content => ({ type: 'user', message: { content } });
  const send = (id, message) => {
    f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
    f.child.push(user(message));
  };
  const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

  f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + start.order;
  f.parent.push(f.call, answer('launch', { agentId: f.agent }));
  f.child.push(original(f.call.input.prompt), reply('Готов'));
  send('assignment', 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.videoOmissionReason + '\nВыполни mono:qa');
  f.action(use('r-key', linear + 'get_issue', { id: task.id }), task);
  f.action(use('r-uuid', linear + 'get_issue', { id: issue }), task);
  qa.config = readGateConfig(f.file);
  const report = fixtureReport(qa, opened);
  publishPassFile({ ...qa, part: 'report', value: report });
  f.child.push(use('hb', 'SubagentHandback', { message: '\n`````json\n' + JSON.stringify(report) + '\n`````' }),
    answer('hb', { success: true, message: 'ok' }));
  f.sync();

  const turn = ok(check('publication-claude-begin'));
  send('pub-1', turn.prompt);
  const body = formatQaPublication({ ...qa, launchId: started.id });
  const saved = { id: other, body, parentId: null, attachments: [], createdAt: f.started, updatedAt: f.started,
    resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
  f.action(use('p-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.action(use('p-list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
  f.action(use('p-write', linear + 'save_comment', { issueId: issue, body }), saved);
  f.action(use('rb-list', linear + 'list_comments', { issueId: issue }), { comments: [saved], hasNextPage: false });
  f.action(use('rb-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other })));
  f.sync();
  ok(check('verify-claude'));
  ok(command('publication-claude-end', '--launch-id', started.id, '--token', turn.token));

  const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
  const bodyFile = write(path.join(f.root, 'readback.md'), body);
  const confirm = () => command('confirm-publication', '--launch-id', started.id, '--body-file', bodyFile, '--comment-id', other);
  const baseParent = f.parent.length;
  const parentIssue = [later('p-gi', linear + 'get_issue', { id: issue }), answer('p-gi', { ...task, attachments: [] })];

  for (const [firstRef, secondRef] of [[issue, task.id], [task.id, issue]]) {
    const first = [later('lc-1', linear + 'list_comments', { issueId: firstRef }), answer('lc-1', { comments: [saved], hasNextPage: false })];
    for (const badComments of [[], [{ ...saved, body: 'changed ' + started.id }], [saved, { ...saved, id: issue }]]) {
      f.parent.push(...parentIssue, ...first,
        later('lc-2', linear + 'list_comments', { issueId: secondRef }), answer('lc-2', { comments: badComments, hasNextPage: false }));
      f.sync();
      assert.notEqual(confirm().status, 0, `conflicting ${firstRef}->${secondRef} re-read must fail confirmation`);
      f.parent.splice(baseParent);
    }
    f.parent.push(...parentIssue, ...first,
      later('lc-2', linear + 'list_comments', { issueId: secondRef }), answer('lc-2', { comments: [saved], hasNextPage: false }),
      later('lc-other', linear + 'list_comments', { issueId: 'Q-2' }), answer('lc-other', { comments: [], hasNextPage: false }));
    f.sync();
    ok(confirm());
    f.parent.splice(baseParent);
  }
});

test('MONO-830: confirm-publication passes after completed parallel QA reads in an earlier turn, but rejects parallel reads in the current turn', t => {
  for (const reverse of [false, true]) {
    const f = fixture(t, 'claude', 'qa');
    const head = '1'.repeat(40);
    const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40), kind: 'no-behavior' });
    const expected = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench,
      project, issueId: issue, projectId: project, scope: 'task' };
    const command = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name,
      '--root', f.root, '--issue', task.id, '--head', head, ...args]);
    f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }), answer('assigned-qa', task));
    f.sync();
    ok(command('publish', '--part', 'expected', '--file', write(path.join(f.root, 'expected.json'), expected)));
    const start = ok(f.launch());
    const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
      '--root', f.root, '--issue', task.id, '--head', head, '--definition', start.definition, '--name', start.name,
      '--session-started', start.started, '--video-omission-reason', 'Comments only', ...f.before]));
    const started = opened.launch;
    const check = cmd => command(cmd, '--launch-id', started.id, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
    const user = content => ({ type: 'user', message: { content } });
    const send = (id, message) => {
      f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
      f.child.push(user(message));
    };
    const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
      stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

    f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + start.order;
    f.parent.push(f.call, answer('launch', { agentId: f.agent }));
    f.child.push(original(f.call.input.prompt), reply('Готов'));
    send('assignment', 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.videoOmissionReason + '\nВыполни mono:qa');
    f.action(use('r-key', linear + 'get_issue', { id: task.id }), task);
    // Two parallel get_issue calls during the earlier check turn completing in both orders.
    const g1 = use('g1', linear + 'get_issue', { id: issue }), g2 = use('g2', linear + 'get_issue', { id: task.id });
    const ga1 = answer('g1', { ...task, attachments: [] }), ga2 = answer('g2', { ...task, attachments: [] });
    f.child.push(g1, g2, ...(reverse ? [ga2, ga1] : [ga1, ga2]));
    qa.config = readGateConfig(f.file);
    const report = fixtureReport(qa, opened);
    publishPassFile({ ...qa, part: 'report', value: report });
    f.child.push(use('hb', 'SubagentHandback', { message: '\n`````json\n' + JSON.stringify(report) + '\n`````' }),
      answer('hb', { success: true, message: 'ok' }));
    f.sync();

    const turn = ok(check('publication-claude-begin'));
    send('pub-1', turn.prompt);
    const body = formatQaPublication({ ...qa, launchId: started.id });
    const saved = { id: other, body, parentId: null, attachments: [], createdAt: f.started, updatedAt: f.started,
      resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
    f.action(use('p-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    f.action(use('p-list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
    f.action(use('p-write', linear + 'save_comment', { issueId: issue, body }), saved);
    f.action(use('rb-list', linear + 'list_comments', { issueId: issue }), { comments: [saved], hasNextPage: false });
    f.action(use('rb-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other })));
    f.sync();
    ok(check('verify-claude'));
    ok(command('publication-claude-end', '--launch-id', started.id, '--token', turn.token));

    const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
    const bodyFile = write(path.join(f.root, 'readback.md'), body);
    const confirm = () => command('confirm-publication', '--launch-id', started.id, '--body-file', bodyFile, '--comment-id', other);
    f.parent.push(
      later('par-gi', linear + 'get_issue', { id: issue }), answer('par-gi', { ...task, attachments: [] }),
      later('par-lc', linear + 'list_comments', { issueId: issue }), answer('par-lc', { comments: [saved], hasNextPage: false }),
    );
    f.sync();
    ok(confirm());

    if (!reverse) {
      // Parallel get_issue reads inside the current publication turn still block confirmation.
      f.child.splice(-1, 0,
        use('cur-g1', linear + 'get_issue', { id: issue }),
        use('cur-g2', linear + 'get_issue', { id: issue }),
        answer('cur-g1', { ...task, attachments: [] }),
        answer('cur-g2', { ...task, attachments: [] }),
      );
      f.sync();
      refused(confirm(), /неоднозначный порядок чтения QA/, 1);
    }
  }
});

test('MONO-826: hook blocks QA video prepare, PUT and attach when parent observes duplicate or modified reports, but allows missing video on valid report', async t => {
  const f = fixture(t, 'claude', 'qa');
  const head = '1'.repeat(40);
  const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
  const expected = { ...qa.expected, workbench: ok(f.run([wb, 'product'])).workbench,
    project, issueId: issue, projectId: project, scope: 'task' };
  const command = (name, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), name,
    '--root', f.root, '--issue', task.id, '--head', head, ...args]);
  f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }), answer('assigned-qa', task));
  f.sync();
  ok(command('publish', '--part', 'expected', '--file', write(path.join(f.root, 'expected.json'), expected)));
  const start = ok(f.launch());
  const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
    '--root', f.root, '--issue', task.id, '--head', head, '--definition', start.definition, '--name', start.name,
    '--session-started', start.started, '--recording', 'cast', ...f.before]));
  const started = opened.launch;
  const check = cmd => command(cmd, '--launch-id', started.id, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
  const user = content => ({ type: 'user', message: { content } });
  const send = (id, message) => {
    f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
    f.child.push(user(message));
  };
  const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

  f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + start.order;
  f.parent.push(f.call, answer('launch', { agentId: f.agent }));
  f.child.push(original(f.call.input.prompt), reply('Готов'));
  send('assignment', 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.mainVideo + '\nВыполни mono:qa');
  f.action(use('r-key', linear + 'get_issue', { id: task.id }), task);
  f.action(use('r-uuid', linear + 'get_issue', { id: issue }), task);
  qa.config = readGateConfig(f.file);
  qa.mainVideo = started.mainVideo;
  writeFixtureVideo(qa.mainVideo);
  const report = fixtureReport(qa, opened);
  publishPassFile({ ...qa, part: 'report', value: report });
  if (opened.progress) assert.equal(settlePass(qa).action, 'closed');
  f.child.push(use('hb', 'SubagentHandback', { message: '\n`````json\n' + JSON.stringify(report) + '\n`````' }),
    answer('hb', { success: true, message: 'ok' }));
  f.sync();

  const turn = ok(check('publication-claude-begin'));
  send('pub-1', turn.prompt);
  const body = formatQaPublication({ ...qa, launchId: started.id });
  const title = path.basename(qa.mainVideo);
  const upload = { issue, filename: title, contentType: 'application/x-asciicast', size: fs.statSync(qa.mainVideo).size };
  const server = await attachmentService(t, upload);
  const { prepared } = server;
  const { assetUrl, uploadRequest } = prepared;
  const headers = Object.entries(uploadRequest.headers).map(([k, v]) => '-H ' + shellWord(k + ': ' + v));
  const put = ['curl -fsS -X PUT --data-binary', shellWord('@' + qa.mainVideo), ...headers,
    "-o /dev/null -w '%{http_code}'", shellWord(uploadRequest.url)].join(' ');

  // Tester sees empty comments and no attachments.
  f.action(use('t-list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
  f.action(use('t-issue', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
  const baseParent = f.parent.length;

  // Between tester's read and upload, parent observes duplicate or modified QA report -> prepare is blocked.
  for (const bad of [
    [{ id: other, body }, { id: issue, body }],
    [{ id: other, body: 'changed ' + started.id }],
  ]) {
    f.parent.push(use('p-bad', linear + 'list_comments', { issueId: issue }), answer('p-bad', { comments: bad, hasNextPage: false }));
    f.sync();
    f.action(use('blocked-prep', linear + 'prepare_attachment_upload', upload), null, /неоднозначный или изменённый отчёт QA/);
    f.parent.splice(baseParent);
    f.sync();
  }
  assert.equal(f.stats.writes, 0);

  // Control: parent observes the exact single valid report while video is missing -> prepare succeeds.
  f.parent.push(use('p-ok', linear + 'list_comments', { issueId: issue }),
    answer('p-ok', { comments: [{ id: other, body, parentId: null }], hasNextPage: false }));
  f.sync();
  f.action(use('no-dup-comment', linear + 'save_comment', { issueId: issue, body }), null, /уже опубликован/);
  f.action(use('prep-ok', linear + 'prepare_attachment_upload', upload), prepared);

  // If parent later sees a duplicate, edited (even without launch.id), or deleted report before PUT or attach, both are blocked.
  const afterPrepParent = f.parent.length;
  for (const lateComments of [
    [{ id: other, body }, { id: issue, body }],
    [{ id: other, body: 'rewritten without launch id' }],
    [],
  ]) {
    f.parent.push(use('p-late', linear + 'list_comments', { issueId: issue }),
      answer('p-late', { comments: lateComments, hasNextPage: false }));
    f.sync();
    f.action(use('blocked-put', 'Bash', { command: put }), null, /неоднозначный или изменённый отчёт QA/);
    f.parent.splice(afterPrepParent);
    f.sync();
  }

  // With only the single valid report observed, PUT and create_attachment_from_upload succeed.
  f.action(use('put-ok', 'Bash', { command: put }));
  f.child.push({ ...answer('put-ok', {}), content: '201' });
  f.sync();
  for (const lateComments of [
    [{ id: other, body: 'changed ' + started.id }],
    [{ id: other, body: 'rewritten without launch id' }],
    [],
  ]) {
    f.parent.push(use('p-mod-late', linear + 'list_comments', { issueId: issue }),
      answer('p-mod-late', { comments: lateComments, hasNextPage: false }));
    f.sync();
    f.action(use('blocked-attach', linear + 'create_attachment_from_upload', { issue, title, assetUrl }),
      null, /неоднозначный или изменённый отчёт QA/);
    f.parent.splice(afterPrepParent);
    f.sync();
  }
  f.action(use('attach-ok', linear + 'create_attachment_from_upload', { issue, title, assetUrl }),
    { id: server.resource.id, url: assetUrl, title });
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
  const own = use('own', linear + 'get_project', { query: project });
  f.child.push(own);
  f.sync();
  ok(f.hookRun(own));
  ok(f.hookRun(own, { transcript_path: path.join(alias, path.relative(realHome, f.main)) }));
  refused(f.hookRun(own, { transcript_path: path.join(otherAlias, path.relative(realHome, f.main)) }), /журнал/);

  // 2. Named profile with linked agents, aliased HOME and aliased CLAUDE_CONFIG_DIR.
  const named = fixture(t, 'claude-work', 'handoff', 'work', false, 'demo', undefined, { linkAgents: true });
  const namedHome = named.env.HOME;
  const namedAlias = path.join(linkDir, 'home-named');
  fs.symlinkSync(namedHome, namedAlias);
  named.env.HOME = namedAlias;
  named.env.CLAUDE_CONFIG_DIR = path.join(namedAlias, '.claude-work');
  assert.equal(ok(named.launch()).name, named.role.name);
  assert.equal(named.run([wb, 'host']).stdout.trim(), 'workbench');
  assert.equal(ok(named.run([wb, 'product'])).product, 'demo');
  assert.equal(named.run([resolver]).stdout.trim(), pack);
  named.parent.push(named.call);
  named.child.push(own);
  named.sync();
  ok(named.hookRun(own));
  ok(named.hookRun(own, { transcript_path: path.join(namedAlias, path.relative(namedHome, named.main)) }));

  // 3. Probe mode with aliased HOME uses the canonical probeRoot.
  const probe = fixture(t, 'claude', 'handoff', 'probe');
  const probeHome = probe.env.HOME;
  const probeAlias = path.join(linkDir, 'home-probe');
  fs.symlinkSync(probeHome, probeAlias);
  probe.env.HOME = probeAlias;
  delete probe.env.CLAUDE_CONFIG_DIR;
  assert.equal(ok(probe.launch()).name, probe.role.name);
  probe.parent.push(probe.call);
  probe.child.push(own);
  probe.sync();
  ok(probe.hookRun(own, { transcript_path: path.join(probeAlias, path.relative(probeHome, probe.main)) }));

  // 4. Antigravity Workbench session with aliased HOME.
  const agy = agyFixture(t);
  const agyAlias = path.join(linkDir, 'home-agy');
  fs.symlinkSync(agy.home, agyAlias);
  agy.env.HOME = agyAlias;
  const agyWb = path.join(agy.agyPack, 'scripts/workbench.mjs');
  const agyInstall = path.join(agy.agyPack, 'scripts/workbench-install.mjs');
  assert.equal(agy.run([agyWb, 'host']).stdout.trim(), 'workbench');
  assert.equal(agy.run([agyInstall]).stdout.trim(), agy.agyPack);
  assert.equal(ok(agy.run([agyWb, 'product'])).root, agy.root);

  // 5. Unknown process inside ~/.linear/local-coding-worker cannot bypass workerDir via aliased HOME.
  const linearWork = path.join(realHome, '.linear/local-coding-worker/worktrees/trial');
  fs.mkdirSync(linearWork, { recursive: true });
  const stub = write(path.join(linkDir, 'unknown-parent.mjs'), `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
child.execFileSync = (file, args, options) => {
  if (file === '/bin/ps' && args.includes('ppid=,comm=')) return '1 /usr/bin/env\\n';
  return original(file, args, options);
};
syncBuiltinESMExports();
`);
  const outside = spawnSync(process.execPath, [wb, 'host'], {
    cwd: linearWork,
    env: { PATH: process.env.PATH, HOME: alias, NODE_OPTIONS: '--import=' + pathToFileURL(stub).href },
    encoding: 'utf8',
  });
  assert.equal(outside.status, 1, outside.stdout + outside.stderr);
  assert.match(outside.stderr, /рабочей папке Linear/);
});

test('MONO-816 given-version QA isolates the helper from current Linear issue descriptions while verifying target outside and preserving ordinary mode', async t => {
  const laterMarker = 'LATER_FIX_MARKER_816_UNIQUE';
  const head = '1'.repeat(40);
  const base = '2'.repeat(40);
  const currentIssue = { ...task, description: 'Старое поведение\n\nПозднее исправление: ' + laterMarker };

  // 1. given-version mode: parent verifies target outside helper session, blocks helper Linear reads during check,
  //    allows check work without get_issue, and permits Linear publication only after verified report.
  {
    const f = fixture(t, 'claude', 'qa', 'work', false, 'demo');
    assert.match(f.role.bytes, /given-version/);
    const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base, kind: 'no-behavior', mode: 'given-version' });
    const launch = () => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
      '--root', f.root, '--issue', task.id, '--head', head, '--definition', f.definition('qa'), '--name', f.role.name,
      '--session-started', f.started, '--video-omission-reason', 'Comments only', ...f.before]);

    // Wrong or missing parent binding must stop before launch.
    refused(launch(), /get_issue/, 1);
    f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }),
      answer('assigned-qa', { ...currentIssue, projectId: other }));
    f.sync();
    refused(launch(), /цель|ожидания/, 1);
    f.parent.pop();
    f.parent.push(answer('assigned-qa', currentIssue));
    f.sync();

    const expectation = {
      ...qa.expected,
      mode: 'given-version',
      workbench: ok(f.run([wb, 'product'])).workbench,
      issueId: issue,
      projectId: project,
    };
    delete expectation.shipCertificate;
    ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root,
      '--issue', task.id, '--head', head, '--part', 'expected', '--file',
      write(path.join(f.root, 'given-expected.json'), expectation)]));

    const opened = ok(launch());
    const started = opened.launch;
    assert.equal(started.mode, 'given-version');
    assert.equal(fs.readFileSync(opened.launchFile, 'utf8').includes(laterMarker), false);

    const command = (cmd, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), cmd,
      '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', started.id, ...args]);
    const check = cmd => command(cmd, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
    const user = content => ({ type: 'user', message: { content } });
    const send = (id, message) => {
      f.parent.push(use(id, 'SendMessage', { to: f.agent, message }), answer(id, { success: true, resumedAgentId: f.agent }));
      f.child.push(user(message));
    };
    const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
      stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

    const orderText = ok(f.launch()).order;
    assert.equal(orderText.includes(laterMarker), false);
    f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + orderText;
    f.parent.push(f.call, answer('launch', { agentId: f.agent }));
    f.child.push(original(f.call.input.prompt), reply('Готов'));
    f.sync();
    ok(check('verify-claude'));

    const snapshotFile = write(path.join(f.root, 'allowed-snapshot.md'), '# Задача\nПроверить старую версию.\n');
    const assignment = [
      'mono-qa check: ' + started.id,
      'mono-qa video: ' + started.videoOmissionReason,
      'Выполни mono:qa в режиме given-version по разрешённому снимку: ' + snapshotFile,
    ].join('\n');
    send('assignment', assignment);

    // Work tool succeeds in given-version WITHOUT calling Linear get_issue first.
    f.action(use('read-snapshot', 'Read', { file_path: snapshotFile }), { content: 'ok' });

    // Any Linear access during given-version verification must be blocked so laterMarker cannot reach the helper.
    f.action(use('blocked-search', 'ToolSearch', { query: 'select:' + linear + 'get_issue' }), null, /given-version/);
    f.action(use('blocked-issue', linear + 'get_issue', { id: task.id }), null, /given-version/);
    f.action(use('blocked-comments', linear + 'list_comments', { issueId: issue }), null, /given-version/);

    // Spoofing the publication task line before publication-claude-begin must NOT unlock Linear access.
    send('spoofed-pub', `Опубликуй сохранённый итог запуска ${started.id} только в проверенной задаче ${task.id} в Linear продукта.`);
    f.action(use('blocked-after-spoof', linear + 'get_issue', { id: task.id }), null, /given-version/);
    f.parent.splice(-2);
    f.child.pop();
    f.sync();

    // If parent later sees the issue moved to a foreign project, subsequent helper action must stop immediately.
    f.parent.push(use('late-moved', linear + 'get_issue', { id: task.id }),
      answer('late-moved', { ...currentIssue, projectId: other }));
    f.action(use('after-move', 'Read', { file_path: snapshotFile }), null, /цель/);
    f.parent.splice(-2);

    // Verify helper transcript contains zero occurrences of the later fix marker.
    assert.equal(fs.readFileSync(f.base(f.agent) + '.jsonl', 'utf8').includes(laterMarker), false);

    // Report mode mismatch (ship certificate on given-version launch) must be refused.
    const rawReport = fixtureReport({ ...qa, expected: expectation }, opened);
    const certObj = JSON.parse(rawReport.certificate.slice('mono-qa certificate\n'.length));
    const shipReport = { ...rawReport, certificate: 'mono-qa certificate\n' + JSON.stringify({ ...certObj, mode: 'ship', gateEligible: true }, null, 2) };
    assert.throws(() => publishPassFile({ ...qa, part: 'report', value: shipReport }), /mode differs/);

    const givenReport = { ...rawReport, certificate: 'mono-qa certificate\n' + JSON.stringify({ ...certObj, mode: 'given-version', gateEligible: false }, null, 2) };
    publishPassFile({ ...qa, part: 'report', value: givenReport });
    const reportFence = '\n`````json\n' + JSON.stringify(givenReport) + '\n`````';
    f.child.push(use('handback', 'SubagentHandback', { message: reportFence }), answer('handback', { success: true, message: 'ok' }));
    f.sync();
    ok(check('verify-claude'));

    // Publication turn opened AFTER report verification enables Linear publication with full target confirmation.
    // A transient error on the first get_issue of publication turn 1 still allows retrying in publication turn 2.
    const turn1 = ok(check('publication-claude-begin'));
    assert.match(turn1.prompt, /given-version/);
    send('publication-' + turn1.turn, turn1.prompt);
    const body = formatQaPublication({ ...qa, launchId: started.id });
    // Even on the publication turn, reading/writing requires confirming target via get_issue(key) + get_issue(uuid) first.
    f.action(use('early-read-body', 'Read', { file_path: snapshotFile }), null, /подтвердите цель/);
    f.action(use('transient-key-err', linear + 'get_issue', { id: task.id }), { isError: true });
    f.child.push(reply('Не удалось прочитать задачу, нужен повтор публикации'));
    f.sync();
    ok(command('publication-claude-end', '--token', turn1.token));

    // A failed retry during a transient parent Linear outage overwrites claude-verification with verdict:'refused'.
    // Once Linear recovers and parent re-reads the issue, publication-claude-begin must recover instead of wedging.
    f.parent.push(use('outage-read', linear + 'get_issue', { id: task.id }), { ...answer('outage-read', {}), is_error: true });
    f.sync();
    refused(check('publication-claude-begin'), /отказ|Linear|чтени/, 1);
    const verifyFile = path.join(qa.dir, `claude-verification-${started.id}.json`);
    assert.equal(JSON.parse(fs.readFileSync(verifyFile, 'utf8')).verdict, 'refused');
    f.parent.push(use('recovered-read', linear + 'get_issue', { id: task.id }), answer('recovered-read', currentIssue));
    f.sync();

    const turn = ok(check('publication-claude-begin'));
    assert.equal(JSON.parse(fs.readFileSync(verifyFile, 'utf8')).verdict, 'matched');
    send('publication-' + turn.turn, turn.prompt);
    f.action(use('pub-key', linear + 'get_issue', { id: task.id }), { ...currentIssue, attachments: [] });
    f.action(use('pub-uuid', linear + 'get_issue', { id: issue }), { ...currentIssue, attachments: [] });
    f.action(use('pub-list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
    const commentId = '66666666-6666-4666-8666-666666666666';
    f.action(use('pub-save', linear + 'save_comment', { issueId: issue, body }), { id: commentId, issueId: issue, body, parentId: null });
    f.action(use('pub-readback-comments', linear + 'list_comments', { issueId: issue }), { comments: [{ id: commentId, body, parentId: null }], hasNextPage: false });
    f.action(use('pub-readback-issue', linear + 'get_issue', { id: issue }), { ...currentIssue, attachments: [] });
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId })));
    f.sync();
    ok(command('publication-claude-end', '--token', turn.token));

    // After closing the publication turn, live Linear access is blocked again.
    f.action(use('after-close-get-issue', linear + 'get_issue', { id: issue }), null, /given-version/);

    // Parent independent read-back confirms publication end-to-end.
    const later = (...args) => ({ ...use(...args), timestamp: new Date(Date.parse(f.started) + 20).toISOString() });
    f.parent.push(
      later('parent-comments', linear + 'list_comments', { issueId: issue }),
      answer('parent-comments', { comments: [{ id: commentId, body, parentId: null }], hasNextPage: false }),
      later('parent-issue', linear + 'get_issue', { id: issue }),
      answer('parent-issue', { ...currentIssue, attachments: [] }),
    );
    f.sync();
    const bodyFile = write(path.join(f.root, 'confirmed-body.md'), body);
    ok(command('confirm-publication', '--comment-id', commentId, '--body-file', bodyFile));
  }

  // 2. Ordinary ship mode still requires get_issue confirmation before work tools.
  {
    const f = fixture(t, 'claude', 'qa', 'work', false, 'demo');
    const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base, kind: 'no-behavior', mode: 'ship' });
    f.parent.push(use('assigned-qa', linear + 'get_issue', { id: task.id }), answer('assigned-qa', currentIssue));
    f.sync();
    const expectation = {
      ...qa.expected,
      workbench: ok(f.run([wb, 'product'])).workbench,
      issueId: issue,
      projectId: project,
    };
    ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root,
      '--issue', task.id, '--head', head, '--part', 'expected', '--file',
      write(path.join(f.root, 'ship-expected.json'), expectation)]));
    const opened = ok(f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
      '--root', f.root, '--issue', task.id, '--head', head, '--definition', f.definition('qa'), '--name', f.role.name,
      '--session-started', f.started, '--video-omission-reason', 'Comments only', ...f.before]));
    const started = opened.launch;
    assert.equal(started.mode, 'ship');
    const user = content => ({ type: 'user', message: { content } });
    const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
      stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + ok(f.launch()).order;
    f.parent.push(f.call, answer('launch', { agentId: f.agent }));
    f.child.push(original(f.call.input.prompt), reply('Готов'));
    const assignment = 'mono-qa check: ' + started.id + '\nmono-qa video: ' + started.videoOmissionReason + '\nВыполни mono:qa';
    f.parent.push(use('assign', 'SendMessage', { to: f.agent, message: assignment }), answer('assign', { success: true, resumedAgentId: f.agent }));
    f.child.push(user(assignment));
    f.sync();
    const file = write(path.join(f.root, 'ordinary.md'), 'ordinary');
    f.action(use('early-read', 'Read', { file_path: file }), null, /подтвердите цель/);
    f.action(use('read-key', linear + 'get_issue', { id: task.id }), currentIssue);
    f.action(use('read-uuid', linear + 'get_issue', { id: issue }), currentIssue);
    f.action(use('work-read', 'Read', { file_path: file }), { content: 'ordinary' });
  }
});

test('MONO-901 AE6 custom profile outside ~/.claude* without Mono checkout passes host, product, before, PreToolUse hook, scout and foreign-helper refusal', t => {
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
  assert.equal(started.name, f.role.name);
  assert.equal(path.dirname(started.definition), path.join(f.env.CLAUDE_CONFIG_DIR, 'agents'));

  // Handoff PreToolUse hook verifies the custom profile via ready.profileDirs, reads the assigned project,
  // refuses foreign helpers, and delegates to its nested linear-scout with model, effort and Linear scope proof.
  f.parent.push(f.call);
  f.action(use('check', linear + 'get_project', { query: record.id }), record);
  const scout = f.roles['handoff-linear-scout'];
  f.action(use('foreign', 'Agent', { subagent_type: 'general-purpose' }), null, /чужой помощник/);
  f.action(use('scout', 'Agent', { subagent_type: scout.name, prompt: 'Read P-Q-23' }), {});
  const nested = [original('Read P-Q-23'), delta(scout.tools.filter(name => name.startsWith('mcp__'))),
    ...loadLinear('get_project'), use('own', linear + 'get_project', { query: project })];
  const meta = { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name };
  const log = f.base('b1') + '.jsonl';
  write(f.base('b1') + '.meta.json', meta);
  write(log, f.logs(nested, 'b1', scout));
  ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
  nested.push(answer('own', record), use('return', 'SubagentHandback', { summary: 'ok' }));
  write(log, f.logs(nested, 'b1', scout));
  ok(f.hookRun(nested.at(-1), {}, scout, 'b1'));
  nested.push(answer('return', { delivered: true }));
  write(log, f.logs(nested, 'b1', scout));
  write(f.base('b1') + '.meta.json', { ...meta, finished: true });
  ok(f.after(scout, 'b1', 'scout'));
  f.finish();
  ok(f.after());

  // Unprepared custom directory and symlinked custom directory are refused.
  const unprepared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono901-unprep-')));
  t.after(() => fs.rmSync(unprepared, { recursive: true, force: true }));
  fs.cpSync(f.env.CLAUDE_CONFIG_DIR, unprepared, { recursive: true });
  const origConfig = f.env.CLAUDE_CONFIG_DIR;
  const own = use('check', linear + 'get_project', { query: record.id });
  f.env.CLAUDE_CONFIG_DIR = unprepared;
  refused(f.run([resolver]), /не подготовлен для Workbench/, 1);
  refused(f.launch(), /не подготовлен для Workbench/, 1);
  const unprepHook = f.hookRun(own);
  assert.equal(unprepHook.status, 2, unprepHook.stderr);
  assert.match(unprepHook.stderr, /профиль не подготовлен/);

  const alias = path.join(f.env.HOME, 'profile-link');
  fs.symlinkSync(origConfig, alias);
  f.env.CLAUDE_CONFIG_DIR = alias;
  refused(f.run([resolver]), /не ссылкой/, 1);
  const aliasHook = f.hookRun(own);
  assert.equal(aliasHook.status, 2, aliasHook.stderr);
  assert.match(aliasHook.stderr, /профиль не подготовлен/);
  f.env.CLAUDE_CONFIG_DIR = origConfig;

  // A dot-directory directly under HOME outside ~/.claude* (e.g. ~/.my-claude) also works via profileDirs and hook.
  const dot = fixture(t, 'custom', 'handoff', 'work', false, 'demo', undefined, { customDir: '.my-claude', standalone: true });
  assert.equal(dot.run([resolver]).stdout.trim(), pack);
  ok(dot.launch());
  dot.parent.push(dot.call);
  dot.action(use('check-dot', linear + 'get_project', { query: record.id }), record);
});

test('MONO-877: workbench product waits for initial built-in Linear catalog on both profiles and fails immediately on revocation or compaction', async t => {
  assert.equal(INITIAL_LINEAR_WAIT_MS, 8000);
  const runProductAsync = (f, extraArgs = []) => new Promise((resolve, reject) => {
    const args = [wb, 'product', ...extraArgs];
    const child = spawn(process.execPath, args, { cwd: f.cwd, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });

  // 1. Both standard Claude and Claude Depot profiles: fast start, late initial load (work + probe),
  //    roles-only/no-connection refusal, Desktop-only refusal, revocation, compaction, and mid-wait tamper.
  for (const profile of ['claude', 'claude-depot']) {
    // 1a. Fast start passes immediately.
    const fast = fixture(t, profile);
    assert.equal(ok(fast.run([wb, 'product'])).product, 'demo');

    // 1b. Late initial load (0 Linear tools at product call, 89 tools including get_project arrive shortly after).
    for (const mode of ['work', 'probe']) {
      const late = fixture(t, profile, 'handoff', mode);
      const allRoles = Object.values(late.roles).map(entry => entry.name);
      late.parent.splice(0, late.parent.length,
        listing(allRoles),
        use('first-product', 'Bash', { command: 'node scripts/workbench.mjs product' }),
      );
      late.sync();
      const pendingRun = runProductAsync(late, mode === 'probe' ? ['--probe'] : []);
      await delay(120);
      // Simulate mid-flush partial line followed by complete built-in Linear catalog delta.
      const linearCatalog = late.logs([delta([
        linear + 'get_project',
        linear + 'get_issue',
        ...Array.from({ length: 87 }, (_, i) => `${linear}tool_${i}`),
      ])]);
      fs.appendFileSync(late.main, linearCatalog.slice(0, 24));
      await delay(60);
      fs.appendFileSync(late.main, linearCatalog.slice(24));
      const res = await pendingRun;
      assert.equal(res.status, 0, `${profile}/${mode}: ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).product, 'demo');
    }

    // 1c. Roles loaded but built-in Linear never connects -> bounded 8s wait expires with specific initial-load reason,
    //     not "пропали инструменты Workbench", and never treats roles as Linear readiness.
    const absent = fixture(t, profile);
    const allRoles = Object.values(absent.roles).map(entry => entry.name);
    absent.parent.splice(0, absent.parent.length,
      listing(allRoles),
      use('p1', 'Bash', { command: 'node scripts/workbench.mjs product' }),
    );
    absent.sync();
    const absentTrace = processTable(absent, [{}]);
    const absentRes = absent.run([wb, 'product']);
    refused(absentRes, /не загрузились инструменты встроенного Linear/, 1);
    assert.doesNotMatch(absentRes.stderr, /пропали инструменты Workbench|восстановите комплект/);
    assert.equal(absentTrace().filter(row => row.key === 'shell').length, 1, 'polling must not re-run ps/codesign while waiting for initial catalog');

    // 1d. Desktop-only Linear tools without built-in mcp__linear__* -> bounded 8s wait expires with initial-load reason.
    const desktopOnly = fixture(t, profile);
    desktopOnly.parent.splice(0, desktopOnly.parent.length,
      listing(Object.values(desktopOnly.roles).map(entry => entry.name)),
      delta(['mcp__claude_ai_Linear__get_project', 'mcp__desktop_linear__get_project']),
      use('p2', 'Bash', { command: 'node scripts/workbench.mjs product' }),
    );
    desktopOnly.sync();
    processTable(desktopOnly, [{}]);
    const desktopRes = desktopOnly.run([wb, 'product']);
    refused(desktopRes, /не загрузились инструменты встроенного Linear/, 1);
    assert.doesNotMatch(desktopRes.stderr, /пропали инструменты Workbench/);
  }

  // 2. Revocation of already-available Linear tools (both fresh and via incremental journal checkpoint)
  //    fails IMMEDIATELY without waiting, preserving "пропали инструменты Workbench".
  const revoked = fixture(t, 'claude-depot');
  const fullTools = revoked.parent[1].attachment.addedNames;
  assert.equal(ok(revoked.run([wb, 'product'])).product, 'demo'); // warms v2 incremental checkpoint with seenLinear=true
  revoked.parent.push(delta([], fullTools));
  revoked.sync();
  const tRevoke = Date.now();
  const revokedRes = revoked.run([wb, 'product']);
  const revokeElapsed = Date.now() - tRevoke;
  refused(revokedRes, /пропали инструменты Workbench/, 1);
  assert.ok(revokeElapsed < 4000, `revocation must fail immediately without waiting INITIAL_LINEAR_WAIT_MS (took ${revokeElapsed}ms)`);

  // 3. Auto-compaction dropping Linear tools fails IMMEDIATELY without waiting, preserving "пропали инструменты Workbench".
  const compacted = fixture(t, 'claude');
  const compactRoles = Object.values(compacted.roles).map(entry => entry.name);
  compacted.parent[0] = listing(compactRoles);
  compacted.parent.push(
    { type: 'system', subtype: 'compact_boundary', level: 'info', compactMetadata: { trigger: 'auto' } },
    { type: 'user', isCompactSummary: true, message: { content: [{ type: 'text', text: 'summary' }] } },
    delta(['Bash', 'Read']),
    listing(compactRoles),
  );
  compacted.sync();
  const tCompact = Date.now();
  const compactRes = compacted.run([wb, 'product']);
  const compactElapsed = Date.now() - tCompact;
  refused(compactRes, /пропали инструменты Workbench/, 1);
  assert.ok(compactElapsed < 4000, `compaction loss must fail immediately without waiting (took ${compactElapsed}ms)`);

  // 4. Session that already launched a helper (Agent) with 0 Linear tools fails immediately, never waiting.
  const afterHelper = fixture(t, 'claude');
  afterHelper.parent.splice(0, afterHelper.parent.length,
    listing(Object.values(afterHelper.roles).map(entry => entry.name)),
    afterHelper.call,
  );
  afterHelper.sync();
  const tHelper = Date.now();
  const helperRes = afterHelper.run([wb, 'product']);
  const helperElapsed = Date.now() - tHelper;
  refused(helperRes, /пропали инструменты Workbench/, 1);
  assert.ok(helperElapsed < 4000, `post-helper missing tools must fail immediately (took ${helperElapsed}ms)`);

  // 5. Bundle/ready.json tampered during initial Linear wait -> final re-verification fails closed.
  const tampered = fixture(t, 'claude-depot');
  tampered.parent.splice(0, tampered.parent.length,
    listing(Object.values(tampered.roles).map(entry => entry.name)),
    use('p3', 'Bash', { command: 'node scripts/workbench.mjs product' }),
  );
  tampered.sync();
  const readyFile = path.join(tampered.env.HOME, '.mono-agent-workflow/orchestrator/mono-agent-workflow/workbench/ready.json');
  const tamperPending = runProductAsync(tampered);
  await delay(120);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(readyFile, future, future);
  fs.appendFileSync(tampered.main, tampered.logs([delta([linear + 'get_project'])]));
  const tamperRes = await tamperPending;
  refused(tamperRes, /подготовленного до старта сессии/, 1);
  assert.equal(tampered.stats.writes, 0);
});

test('new Linear MCP tool set end-to-end: before/hook/after with RetrieveEntities (identifier & URL), exact parent-read ambiguity refusal, and mixed-set reconnect', t => {
  const newProj = {
    id: project,
    type: 'Project',
    entityName: 'Project',
    identifier: record.id,
    name: 'Demo',
    status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
    teams: [{ id: team, name: 'Q Team', key: 'Q' }],
    leadTeam: { id: team, name: 'Q Team', key: 'Q' },
    url: record.url,
    trashed: false,
  };
  const newIssue = {
    id: issue,
    type: 'Issue',
    entityName: 'Issue',
    identifier: task.id,
    title: 'Task 1',
    project: { id: project },
    team: { id: team },
    url: task.url,
    trashed: false,
  };
  const newOnlyTools = role => role.tools.filter(name => name.startsWith('mcp__') && (!name.startsWith(linear) || /^mcp__linear__[A-Z]/.test(name)));
  const oldOnlyTools = role => role.tools.filter(name => name.startsWith('mcp__') && (!name.startsWith(linear) || /^mcp__linear__[a-z]/.test(name)));

  // 1. Pure new-set session: before() matches RetrieveEntities by identifier AND by URL on returned UUID + entityName,
  //    then stage hook allows verified PostComment/CreateDocument and refuses foreign targets, and after() passes.
  for (const inputId of [record.id, 'https://linear.app/test-space/project/demo']) {
    const f = fixture(t, 'claude', 'handoff');
    const roleTools = newOnlyTools(f.role);
    const parentRead = use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: inputId }] });
    f.parent.splice(0, f.parent.length,
      listing([f.role.name]),
      delta([...new Set([linear + 'RetrieveEntities', ...roleTools])]),
      parentRead,
      answer('read', { entities: [newProj] }),
    );
    f.child.splice(0, f.child.length,
      original(f.call.input.prompt),
      delta(roleTools),
      delta([]),
      listing(f.role.helpers),
      ...loadLinear('RetrieveEntities'),
    );
    f.sync();
    // Auto-discovery (without --read) resolves the unique RetrieveEntities parent read by returned UUID & entityName.
    assert.equal(ok(f.run([wb, 'before', '--session', session, '--target', f.before[3], '--role', 'handoff'])).name, f.role.name);
    assert.equal(ok(f.launch()).name, f.role.name);
    f.parent.push(f.call);
    const stageRead = use('s-read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: inputId }] });
    f.action(stageRead, { entities: [newProj] });
    // Allowed new-set PostComment on verified project.
    const goodWrite = use('s-post', linear + 'PostComment', { body: 'handoff note', target: { type: 'Project', id: project } });
    f.action(goodWrite, { id: '00000000-0000-4000-a000-000000000501', body: 'handoff note' });
    // Foreign PostComment is refused by PreToolUse hook.
    const badWrite = use('s-bad', linear + 'PostComment', { body: 'foreign', target: { type: 'Project', id: other } });
    f.child.push(badWrite);
    f.sync();
    refused(f.hookRun(badWrite), /цель Linear/);
    f.child.pop();
    f.finish();
    ok(f.after());
  }

  // 2. Real ambiguity without --read still refuses with exact message «нет однозначного чтения родителя для этого поручения».
  const ambig = fixture(t, 'claude', 'handoff');
  const ambigTools = newOnlyTools(ambig.role);
  const autoBefore = () => ambig.run([wb, 'before', '--session', session, '--target', ambig.before[3], '--role', 'handoff']);
  // 2a. RetrieveEntities returning wrong entityName (Issue instead of Project) -> 0 valid parent reads.
  ambig.parent.splice(0, ambig.parent.length,
    listing([ambig.role.name]),
    delta([...new Set([linear + 'RetrieveEntities', ...ambigTools])]),
    use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: project }] }),
    answer('read', { entities: [{ ...newIssue, id: project }] }),
  );
  ambig.sync();
  refused(autoBefore(), /нет однозначного чтения родителя для этого поручения/, 1);

  // 2b. RetrieveEntities returning two entities including the target + a neighboring project -> ambiguous.
  ambig.parent.splice(2, ambig.parent.length,
    use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }, { type: 'Project', id: other }] }),
    answer('read', { entities: [newProj, { ...newProj, id: other, identifier: 'P-Q-24' }] }),
  );
  ambig.sync();
  refused(autoBefore(), /нет однозначного чтения родителя для этого поручения/, 1);

  // 2c. Trashed project returned by RetrieveEntities -> 0 valid matches.
  ambig.parent.splice(2, ambig.parent.length,
    use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    answer('read', { entities: [{ ...newProj, trashed: true }] }),
  );
  ambig.sync();
  refused(autoBefore(), /нет однозначного чтения родителя для этого поручения/, 1);

  // 2d. Two separate matching parent reads (ambiguous) -> refuses with exact message.
  ambig.parent.splice(2, ambig.parent.length,
    use('r1', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    answer('r1', { entities: [newProj] }),
    use('r2', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: project }] }),
    answer('r2', { entities: [newProj] }),
  );
  ambig.sync();
  refused(autoBefore(), /нет однозначного чтения родителя для этого поручения/, 1);

  // 3. Creating mode (Idea) before() with ListTeams in a pure new-set session.
  const ideaF = fixture(t, 'claude', 'idea', 'work', true);
  const ideaTools = newOnlyTools(ideaF.role);
  ideaF.parent.splice(0, ideaF.parent.length,
    listing([ideaF.role.name]),
    delta([...new Set([linear + 'ListTeams', ...ideaTools])]),
    use('read', linear + 'ListTeams', { query: 'Q' }),
    answer('read', { teams: [{ id: team, key: 'Q', name: 'Q Team' }] }),
  );
  ideaF.sync();
  assert.equal(ok(ideaF.launch()).name, ideaF.role.name);

  // 4. QA before() with RetrieveEntities: both project-scoped QA (Project + Issue) and standalone issue QA (projectId: null, auto-discovered).
  const qaF = fixture(t, 'claude', 'qa');
  const qaTools = newOnlyTools(qaF.role);
  qaF.parent.splice(0, qaF.parent.length,
    listing([qaF.role.name]),
    delta([...new Set([linear + 'RetrieveEntities', ...qaTools])]),
    use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    answer('read', { entities: [newProj] }),
    use('iread', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }),
    answer('iread', { entities: [newIssue] }),
  );
  qaF.sync();
  assert.equal(ok(qaF.launch()).name, qaF.role.name);

  // 4b. Standalone QA before() without --read auto-discovers RetrieveEntities(Issue) by identifier Q-1.
  const qaSolo = fixture(t, 'claude', 'qa');
  qaSolo.parent.splice(0, qaSolo.parent.length,
    listing([qaSolo.role.name]),
    delta([...new Set([linear + 'RetrieveEntities', ...qaTools])]),
    use('iread', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }),
    answer('iread', { entities: [{ ...newIssue, project: null }] }),
  );
  qaSolo.sync();
  assert.equal(ok(qaSolo.run([wb, 'before', '--session', session, '--target',
    JSON.stringify({ projectId: null, issue: task.id, issueId: issue }), '--role', 'qa'])).name, qaSolo.role.name);

  // 5a. Mixed-set across parent and child: parent reads via old get_project, stage runs with new-only Linear tools (RetrieveEntities + PostComment).
  const mixedCross = fixture(t, 'claude', 'handoff');
  const oldTools = oldOnlyTools(mixedCross.role);
  const newTools = newOnlyTools(mixedCross.role);
  mixedCross.parent.splice(0, mixedCross.parent.length,
    listing([mixedCross.role.name]),
    delta([...new Set([linear + 'get_project', ...oldTools])]),
    use('read', linear + 'get_project', { query: record.id }),
    answer('read', record),
  );
  mixedCross.child.splice(0, mixedCross.child.length,
    original(mixedCross.call.input.prompt),
    delta(newTools),
    delta([]),
    listing(mixedCross.role.helpers),
    ...loadLinear('RetrieveEntities'),
  );
  mixedCross.sync();
  assert.equal(ok(mixedCross.launch()).name, mixedCross.role.name);
  mixedCross.parent.push(mixedCross.call);
  mixedCross.action(use('mc-read', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }), { entities: [newProj] });
  mixedCross.action(use('mc-write', linear + 'PostComment', { body: 'cross-set write', target: { type: 'Project', id: project } }),
    { id: '00000000-0000-4000-a000-000000000502', body: 'cross-set write' });
  mixedCross.finish();
  ok(mixedCross.after());

  // 5b. Mixed-set within one helper: old get_project read followed by new PostComment write, while mid-helper tool removal still fails closed.
  const mixedSame = fixture(t, 'claude', 'handoff');
  mixedSame.parent.push(mixedSame.call);
  mixedSame.action(use('ms-old-read', linear + 'get_project', { query: record.id }), record);
  mixedSame.action(use('ms-new-write', linear + 'PostComment', { body: 'same-helper mixed', target: { type: 'Project', id: project } }),
    { id: '00000000-0000-4000-a000-000000000503', body: 'same-helper mixed' });
  mixedSame.finish();
  ok(mixedSame.after());

  // 5c. Mid-helper tool removal (disconnect/flip) still fails closed without weakening MONO-858.
  const midFlip = fixture(t, 'claude', 'handoff');
  midFlip.child.splice(0, midFlip.child.length,
    original(midFlip.call.input.prompt),
    delta(oldTools),
    delta([]),
    listing(midFlip.role.helpers),
    ...loadLinear('get_project'),
  );
  midFlip.parent.push(midFlip.call);
  midFlip.action(use('mf-read', linear + 'get_project', { query: record.id }), record);
  midFlip.child.push(delta(newTools, oldTools));
  const afterFlip = use('mf-read-2', linear + 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] });
  midFlip.child.push(afterFlip);
  midFlip.sync();
  refused(midFlip.hookRun(afterFlip), /изменились инструменты Linear/);
});

test('mono:issue standalone Issue creation from Workbench (old & new tool sets), continuation, refusal before registration, and dispatch gate', t => {
  const newUuid = '00000000-0000-4000-b000-000000000099';
  const commentId = '00000000-0000-4000-b000-000000000098';
  const createTarget = { create: true, projectId: null };
  const createdTarget = { issue: 'Q-99', issueId: newUuid, projectId: null };
  const unregisteredTargets = { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] };
  const registeredTargets = { projectIds: [project], standaloneIssueIds: [newUuid], initiativeIds: [] };
  const newOnlyTools = role => role.tools.filter(name => name.startsWith('mcp__') && (!name.startsWith(linear) || /^mcp__linear__[A-Z]/.test(name)));
  const oldOnlyTools = role => role.tools.filter(name => name.startsWith('mcp__') && (!name.startsWith(linear) || /^mcp__linear__[a-z]/.test(name)));
  const newStandalone = {
    id: newUuid, type: 'Issue', entityName: 'Issue', identifier: 'Q-99',
    url: 'https://linear.app/test-space/issue/Q-99',
    title: 'Standalone fix', description: 'Standalone body',
    project: null, team: { id: team }, trashed: false,
  };
  const oldStandalone = {
    id: 'Q-99', uuid: newUuid, url: 'https://linear.app/test-space/issue/Q-99',
    title: 'Standalone fix', description: 'Standalone body',
    projectId: null, teamId: team,
  };

  // 1. Old tool set end-to-end: team read -> before(--role issue) -> agent-launch check -> create once -> UUID read-back -> own comment/update -> after(created) -> Turn 2 continuation.
  {
    const f = fixture(t, 'claude', 'issue', 'work', true, 'demo', unregisteredTargets);
    const oldTools = oldOnlyTools(f.role);
    const allParentOldTools = [...new Set([
      ...oldOnlyTools(f.role), ...oldOnlyTools(f.roles.idea), ...oldOnlyTools(f.roles.handoff), ...oldOnlyTools(f.roles.qa),
    ])];
    const order = { target: createTarget, read: 'read' };
    const beforeArgs = ['--session', session, '--target', JSON.stringify(createTarget), '--read', 'read'];
    f.parent.splice(0, f.parent.length,
      listing([f.role.name, f.roles.idea.name, f.roles.handoff.name, f.roles.qa.name]),
      delta(allParentOldTools),
      use('read', linear + 'get_team', { query: 'Q' }),
      answer('read', { id: team, key: 'Q' }),
    );
    f.call.input.prompt = 'mono-workbench ' + JSON.stringify(order);
    f.child.splice(0, f.child.length,
      original(f.call.input.prompt),
      delta(oldTools),
      delta([]),
      listing([]),
      ...loadLinear('get_team'),
    );
    f.sync();

    // Role isolation on creating targets.
    refused(f.run([wb, 'before', ...beforeArgs, '--role', 'idea']), /создание самостоятельной задачи доступно только Issue/, 1);
    refused(f.run([wb, 'before', ...beforeArgs, '--role', 'handoff']), /создание самостоятельной задачи доступно только Issue/, 1);
    refused(f.run([wb, 'before', '--session', session, '--target', JSON.stringify({ create: true }), '--read', 'read', '--role', 'issue']), /создание доступно только Idea/, 1);

    const started = ok(f.run([wb, 'before', ...beforeArgs, '--role', 'issue']));
    assert.equal(started.name, f.role.name);
    assert.deepEqual(started.helpers, []);
    // agent-launch.mjs check passes with stage-handoff route role.
    assert.equal(ok(f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
      '--config', f.file, '--name', started.name, '--definition', started.definition,
      '--session-started', started.started, ...beforeArgs])).mode, 'claude-agent');

    f.parent.push(f.call);
    f.action(use('c-team', linear + 'get_team', { query: 'Q' }), { id: team, key: 'Q' });
    // Refused: wrong team, with project, forbidden project read.
    f.action(use('bad-team', linear + 'save_issue', { team: other, title: 'Wrong team' }), null, /цель Linear/);
    f.action(use('bad-proj', linear + 'save_issue', { team, project, title: 'With project' }), null, /цель Linear/);
    f.action(use('bad-read', linear + 'get_project', { query: record.id }), null, /вне разрешений/);
    // Allowed once in own team without project.
    f.action(use('c-create', linear + 'save_issue', { team, title: 'Standalone fix', description: 'Standalone body' }), oldStandalone);
    // Refused: second create, early comment, key-only read-back.
    f.action(use('bad-dup', linear + 'save_issue', { team, title: 'Second' }), null, /создание не подтверждено или уже начато|Перечитайте созданную задачу/);
    f.action(use('bad-early', linear + 'save_comment', { issueId: newUuid, body: 'too early' }), null, /Перечитайте созданную задачу/);
    f.action(use('bad-key', linear + 'get_issue', { id: 'Q-99' }), null, /цель Linear/);
    // Load get_issue schema while pendingIssues is non-empty, then read back by returned UUID.
    f.action(use('ts-gi', 'ToolSearch', { query: 'select:' + linear + 'get_issue' }), {});
    f.action(use('c-readback', linear + 'get_issue', { id: newUuid }), oldStandalone);
    // Post-readback stage comment & label update on newUuid allowed; second create and foreign writes refused.
    f.action(use('c-comment', linear + 'save_comment', { issueId: newUuid, body: 'Draft ready' }), { id: commentId, issueId: newUuid, parentId: null });
    f.action(use('c-label', linear + 'save_issue', { id: newUuid, addLabels: ['issue-only'] }), oldStandalone);
    f.action(use('bad-dup2', linear + 'save_issue', { team, title: 'Second after confirm' }), null, /создание не подтверждено или уже начато/);
    f.action(use('bad-foreign', linear + 'save_comment', { issueId: issue, body: 'Foreign' }), null, /цель Linear/);
    f.finish();

    const done1 = ok(f.run([wb, 'after', ...beforeArgs, '--agent', f.agent, '--name', f.role.name, '--call', 'launch']));
    assert.deepEqual(done1.created, createdTarget);

    // Cannot spawn a second issue agent or perform a direct parent write under {create:true, projectId:null}.
    refused(f.run([wb, 'before', ...beforeArgs, '--role', 'issue']), /уже поручено/, 1);
    refused(f.run([wb, 'before', ...beforeArgs, '--tool', linear + 'save_issue'], { team, title: 'Parent dup' }), /уже поручено/, 1);

    // Turn 2 continuation (--caller) of the SAME issue agent works for recording owner approval/marker.
    ok(f.run([wb, 'before', ...beforeArgs, '--role', 'issue', '--caller', f.agent]));
    ok(f.run([path.join(pack, 'scripts/agent-launch.mjs'), 'check', '--host', 'claude-code', '--role', 'stage-handoff',
      '--config', f.file, '--name', started.name, '--definition', started.definition,
      '--session-started', started.started, '--caller', f.agent, ...beforeArgs]));
    const replyText = 'Владелец утвердил: записывай маркер.';
    f.parent.push(
      use('send-2', 'SendMessage', { to: f.agent, message: replyText }),
      answer('send-2', { success: true, resumedAgentId: f.agent }),
    );
    f.child.push({ type: 'user', message: { content: replyText } });
    f.sync();
    f.action(use('c-reread-2', linear + 'get_issue', { id: newUuid }), oldStandalone);
    f.action(use('c-approve-2', linear + 'save_comment', { issueId: newUuid, body: 'mono-issue-only marker' }),
      { id: '00000000-0000-4000-b000-000000000097', issueId: newUuid, parentId: null });
    f.action(use('bad-dup-t2', linear + 'save_issue', { team, title: 'Second in turn 2' }), null, /создание не подтверждено или уже начато/);
    f.child.push(use('done-2', 'SubagentHandback', { summary: 'ok' }), answer('done-2', { delivered: true }));
    f.sync();
    const done2 = ok(f.run([wb, 'after', ...beforeArgs, '--agent', f.agent, '--name', f.role.name, '--call', 'launch']));
    assert.deepEqual(done2.created, createdTarget);

    // Post-create refusal by other roles BEFORE registration in targets.standaloneIssueIds.
    f.parent.push(use('p-issue', linear + 'get_issue', { id: 'Q-99' }), answer('p-issue', oldStandalone));
    f.sync();
    const postArgs = ['--session', session, '--target', JSON.stringify(createdTarget), '--read', 'p-issue'];
    for (const role of ['qa', 'handoff', 'issue']) {
      refused(f.run([wb, 'before', ...postArgs, '--role', role]), /цель не зарегистрирована за продуктом|цель Linear/, 1);
    }
    refused(f.run([wb, 'before', ...postArgs, '--tool', linear + 'save_comment'], { issueId: newUuid, body: 'unregistered' }),
      /цель не зарегистрирована за продуктом/, 1);
  }

  // 2. New tool set end-to-end (pure new-only tools, auto-discovered parent read): RetrieveEntities(Team) -> CreateIssue -> RetrieveEntities(Issue UUID) -> PostComment / UpdateIssue.
  {
    const f = fixture(t, 'claude', 'issue', 'work', true, 'demo', unregisteredTargets);
    const newTools = newOnlyTools(f.role);
    const allParentNewTools = [...new Set([
      ...newOnlyTools(f.role), ...newOnlyTools(f.roles.handoff), ...newOnlyTools(f.roles.qa),
    ])];
    const order = { target: createTarget, read: 'read' };
    const beforeNoRead = ['--session', session, '--target', JSON.stringify(createTarget)];
    const beforeArgs = [...beforeNoRead, '--read', 'read'];
    f.parent.splice(0, f.parent.length,
      listing([f.role.name, f.roles.qa.name, f.roles.handoff.name]),
      delta(allParentNewTools),
      use('read', linear + 'RetrieveEntities', { entities: [{ type: 'Team', id: 'Q' }] }),
      answer('read', { entities: [{ id: team, key: 'Q', name: 'Q Team', entityName: 'Team' }] }),
    );
    f.call.input.prompt = 'mono-workbench ' + JSON.stringify(order);
    f.child.splice(0, f.child.length,
      original(f.call.input.prompt),
      delta(newTools),
      delta([]),
      listing([]),
      ...loadLinear('RetrieveEntities'),
    );
    f.sync();

    // Auto-discovery without --read matches RetrieveEntities(Team) cleanly.
    const started = ok(f.run([wb, 'before', ...beforeNoRead, '--role', 'issue']));
    assert.equal(started.name, f.role.name);
    assert.equal(started.read, 'read');

    f.parent.push(f.call);
    f.action(use('n-team', linear + 'RetrieveEntities', {
      entities: [{ type: 'Team', id: 'Q' }],
      selectByType: { Team: { key: true, name: true, url: true, retired: true } },
    }), { entities: [{ id: team, key: 'Q', name: 'Q Team', entityName: 'Team' }] });
    // Generic read restrictions & create guards in PreToolUse hook.
    f.action(use('n-bad-notif', linear + 'RetrieveEntities', { entities: [{ type: 'Notification', id: other }] }), null, /тип сущности Linear не разрешён/);
    f.action(use('n-bad-comb', linear + 'SearchEntities', { entityType: 'Combined', queries: ['q'] }), null, /тип сущности Linear не разрешён|сначала подтвердите/);
    f.action(use('n-bad-team', linear + 'CreateIssue', { title: 'Wrong team', team: { id: other } }), null, /цель Linear/);
    f.action(use('n-bad-proj', linear + 'CreateIssue', { title: 'With project', team: { id: team }, project: { id: project } }), null, /цель Linear/);
    // Valid CreateIssue once (even minimal response without identifier/url/project enters pending until UUID read-back).
    f.action(use('n-create', linear + 'CreateIssue', { title: 'Standalone fix', description: 'Standalone body', team: { id: team } }),
      { id: newUuid });
    // Refused: second create, early PostComment, key-only read-back.
    f.action(use('n-dup', linear + 'CreateIssue', { title: 'Second', team: { id: team } }), null, /создание не подтверждено или уже начато|Перечитайте созданную задачу/);
    f.action(use('n-early', linear + 'PostComment', { body: 'early', target: { type: 'Issue', id: newUuid } }), null, /Перечитайте созданную задачу/);
    f.action(use('n-key', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: 'Q-99' }] }), null, /цель Linear/);
    // UUID read-back with selectByType confirms standalone Issue.
    const issueSelect = { Issue: { identifier: true, title: true, project: true, team: true, url: true, description: true } };
    f.action(use('n-readback', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: newUuid }], selectByType: issueSelect }),
      { entities: [newStandalone] });
    // Stage PostComment, read-backed EditComment (parity with save_comment), and UpdateIssue allowed; unread EditComment, CreateProject, and second CreateIssue refused.
    f.action(use('n-post', linear + 'PostComment', { body: 'Draft ready', target: { type: 'Issue', id: newUuid } }),
      { comment: { id: commentId, issueId: newUuid, parentId: null, body: 'Draft ready' } });
    f.action(use('n-edit-unread', linear + 'EditComment', { comment: { id: commentId }, body: 'before read' }), null, /цель Linear/);
    f.action(use('n-read-comments', linear + 'RetrieveEntities', {
      entities: [{ type: 'Issue', id: newUuid }],
      selectByType: { Issue: { identifier: true, project: true, team: true, url: true, comments: true } },
    }), { entities: [{ ...newStandalone, comments: [{ id: commentId, body: 'Draft ready', parentId: null }] }] });
    f.action(use('n-edit-read', linear + 'EditComment', { comment: { id: commentId }, body: 'Draft updated' }),
      { id: commentId, body: 'Draft updated' });
    f.action(use('n-upd', linear + 'UpdateIssue', { issue: { id: newUuid }, labels: [{ type: 'add', labels: [{ name: 'issue-only' }] }] }),
      { issue: newStandalone });
    f.action(use('n-bad-doc', linear + 'CreateDocument', { title: 'no', content: 'no', parent: { type: 'Issue', id: newUuid } }), null, /вне разрешений/);
    f.action(use('n-dup2', linear + 'CreateIssue', { title: 'Second', team: { id: team } }), null, /создание не подтверждено или уже начато/);
    f.finish();

    const done = ok(f.run([wb, 'after', ...beforeArgs, '--agent', f.agent, '--name', f.role.name, '--call', 'launch']));
    assert.deepEqual(done.created, createdTarget);

    // Post-create refusal by other roles BEFORE registration with RetrieveEntities parent read.
    f.parent.push(
      use('p-new-issue', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: 'Q-99' }] }),
      answer('p-new-issue', { entities: [newStandalone] }),
    );
    f.sync();
    const postArgs = ['--session', session, '--target', JSON.stringify(createdTarget), '--read', 'p-new-issue'];
    for (const role of ['qa', 'handoff', 'issue']) {
      refused(f.run([wb, 'before', ...postArgs, '--role', role]), /цель не зарегистрирована за продуктом|цель Linear/, 1);
    }
    refused(f.run([wb, 'before', ...postArgs, '--tool', linear + 'PostComment'], { body: 'unreg', target: { type: 'Issue', id: newUuid } }),
      /цель не зарегистрирована за продуктом/, 1);
  }

  // 3. Dispatch gate: refused BEFORE registration in targets.standaloneIssueIds and allowed past Workbench gate AFTER registration (both old & new tool sets).
  for (const toolSet of ['old', 'new']) {
    for (const isRegistered of [false, true]) {
      const f = fixture(t, 'claude', 'qa', 'work', false, 'demo', isRegistered ? registeredTargets : unregisteredTargets);
      f.env.TMPDIR = fs.mkdtempSync(path.join(f.env.HOME, 'tmp-'));
      processTable(f, [{ host: oldWorker }]);
      const parentRead = toolSet === 'old'
        ? [use('iread', linear + 'get_issue', { id: 'Q-99' }), answer('iread', oldStandalone)]
        : [use('iread', linear + 'RetrieveEntities', { entities: [{ type: 'Issue', id: 'Q-99' }] }), answer('iread', { entities: [newStandalone] })];
      const qaTools = toolSet === 'old' ? oldOnlyTools(f.role) : newOnlyTools(f.role);
      const issueTools = toolSet === 'old' ? oldOnlyTools(f.roles.issue) : newOnlyTools(f.roles.issue);
      const handoffTools = toolSet === 'old' ? oldOnlyTools(f.roles.handoff) : newOnlyTools(f.roles.handoff);
      f.parent.splice(0, f.parent.length,
        listing([f.role.name, f.roles.issue.name, f.roles.handoff.name]),
        delta([...new Set([linear + (toolSet === 'old' ? 'get_issue' : 'RetrieveEntities'), ...qaTools, ...issueTools, ...handoffTools])]),
        ...parentRead,
      );
      f.sync();
      const postArgs = ['--session', session, '--target', JSON.stringify(createdTarget), '--read', 'iread'];

      // Role admission check before vs after registration.
      if (isRegistered) {
        assert.equal(ok(f.run([wb, 'before', ...postArgs, '--role', 'qa'])).name, f.role.name);
        assert.equal(ok(f.run([wb, 'before', ...postArgs, '--role', 'issue'])).name, f.roles.issue.name);
        refused(f.run([wb, 'before', ...postArgs, '--role', 'handoff']), /самостоятельная задача без проекта доступна только Issue и QA/, 1);
      } else {
        refused(f.run([wb, 'before', ...postArgs, '--role', 'qa']), /цель не зарегистрирована за продуктом/, 1);
        refused(f.run([wb, 'before', ...postArgs, '--role', 'issue']), /цель не зарегистрирована за продуктом/, 1);
      }

      // dispatch.mjs standalone issue gate.
      const snapshot = path.join(f.env.HOME, 'snapshot');
      const laneDigest = createHash('sha256').update('Standalone body').digest('hex');
      write(path.join(snapshot, 'approval.md'), 'approved');
      write(path.join(snapshot, 'issue-Q-99.md'), 'Standalone body');
      write(path.join(snapshot, 'issue-only.json'), {
        marker: 'mono-issue-approval', label: 'issue-only', fingerprint: laneDigest,
        config: 'enabled=true', ownerApproval: { id: commentId, body: 'Старт: сейчас' },
        seam: { package_kind: 'issue-only', lifecycle_state_entity: 'issue', behavioral_oracle: 'fixture',
          risk_class: 'standard', approval_status: 'approved-fresh' },
      });
      const commentsFile = write(path.join(f.env.HOME, '.mono-agent-workflow/decisions', `q99-${toolSet}-${isRegistered}.json`), {
        issueId: newUuid, issueKey: 'Q-99',
        comments: [{ id: commentId, url: 'https://linear.app/test-space/issue/Q-99#comment-' + commentId, body: 'Старт: сейчас ' + laneDigest }],
      });
      const res = f.run([path.join(pack, 'scripts/orchestrator/dispatch.mjs'),
        '--root', f.root, '--config', f.file, '--issue', 'Q-99',
        '--snapshot', snapshot, '--owner-comments', commentsFile, ...postArgs]);
      if (!isRegistered) {
        refused(res, /цель не зарегистрирована за продуктом/, 1);
      } else {
        // Passes Workbench dispatchTarget + checkSnapshot; fails only later on non-Workbench git/config prerequisites.
        assert.equal(res.status, 1);
        assert.doesNotMatch(res.stderr, /Workbench, dispatch/);
      }
    }
  }
});
