import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { definitionParts } from './agent-launch.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { hostKind, workerDir, executable } from './workbench-host.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { publishPassFile, settlePass } from './qa-progress.mjs';
import { formatQaPublication } from './qa-publication.mjs';
import { CONFIG_FILE, readGateConfig } from './settings.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const wb = path.join(pack, 'scripts/workbench.mjs');
const team = '5042d156-099a-4bcd-8880-447b1dea2ebe';
const project = 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0';
const issue = '00000000-0000-4000-b000-000000000002';
const other = '00000000-0000-4000-b000-000000000003';
const record = { id: 'P-MONO-414', uuid: project, url: 'https://linear.app/darkdepot/project/demo', teams: [{ id: team }] };
const task = { id: 'MONO-1', uuid: issue, projectId: project, teamId: team, url: 'https://linear.app/darkdepot/issue/MONO-1' };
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
  assert.match(run.stderr, /[Сс]верьте|[Вв]осстановите/);
};
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const answer = (id, result) => ({ type: 'tool_result', tool_use_id: id,
  content: [{ type: 'text', text: JSON.stringify(result) }] });
const delta = (addedNames, removedNames = []) => ({ type: 'attachment',
  attachment: { type: 'deferred_tools_delta', addedNames, removedNames } });
const listing = addedTypes => ({ type: 'attachment', attachment: { type: 'agent_listing_delta', addedTypes, removedTypes: [] } });

function fixture(t, profile, id = 'handoff', mode = 'work', create = false) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono809-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, '.linear/local-coding-worker/worktrees/mono');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const configDir = path.join(home, '.' + profile);
  const file = write(path.join(cwd, CONFIG_FILE), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono',
    qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
      data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['external writes'] } });
  const profiles = {};
  let bundle;
  for (const p of ['claude', 'claude-depot']) {
    const build = buildWorkbenchRoles({ productRoot: cwd, profile: p, hookRoot: path.join(root, 'hooks'), mode });
    profiles[p] = build.fingerprint;
    if (p === profile) bundle = build;
  }
  const { roles, hook, version } = bundle;
  const ready = { productRoot: cwd, mode, profiles, packRoot: pack, version };
  const pointer = write(path.join(root, 'workbench/ready.json'), ready);
  const definition = role => path.join(configDir, 'agents', roles[role].name + '.md');
  const started = new Date(Date.now() - 1000).toISOString();
  function installed(file, content) {
    write(file, content);
    fs.utimesSync(file, 1, 1);
  }
  installed(pointer, ready);
  installed(hook.path, hook.bytes);
  for (const role of Object.keys(roles)) installed(definition(role), roles[role].bytes);
  const login = write(path.join(home, 'login'), '#!/bin/sh\necho \'{"loggedIn":true,"authMethod":"claude.ai"}\'\n');
  fs.chmodSync(login, 0o700);
  // Substitute only the process table, outside the shipping code. The CLI,
  // filesystem, exact generated shell command and proof readers are real.
  const registration = { pid: 98765, procStart: 'Sun Dec 13 10:00:00 2026', cwd, sessionId: session };
  const sessionFile = write(path.join(configDir, 'sessions/98765.json'), registration);
  const stub = write(path.join(home, 'process.mjs'), `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
child.execFileSync = (bin, ...args) => {
  if (bin === 'ps' && args[0].includes('lstart=') && args[1].env.TZ === 'UTC') return 'Sun Dec 13 10:00:00 2026';
  if (bin !== '/bin/ps') return original(bin, ...args);
  if (args[0][1] === '98765') return '98766 claude';
  if (args[0][1] === '98766') return '1 ' + process.env.HOME + '/Applications/Linear Coding Worker.app/Contents/MacOS/linear-local-coding-worker';
  return '98765 /bin/sh';
};
syncBuiltinESMExports();
`);
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: configDir, CLAUDE_SESSION_ID: session,
    NODE_OPTIONS: '--import=' + stub, MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '' };
  const run = (args, input, bin = process.execPath) => spawnSync(bin, args,
    { cwd, env, encoding: 'utf8', input: input && JSON.stringify(input), timeout: 12000 });
  const projectDir = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  const main = path.join(projectDir, session + '.jsonl');
  const base = agent => path.join(projectDir, session, 'subagents', 'agent-' + agent);
  const target = create ? { create: true } : { projectId: project, project: record.id,
    ...(id === 'qa' ? { issue: task.id, issueId: issue } : {}) };
  const order = { target, read: 'read' };
  const before = ['--session', session, '--target', JSON.stringify(target), '--read', order.read];
  const role = roles[id];
  const tools = role => role.tools.filter(tool => tool.startsWith('mcp__'));
  const parentTools = [...new Set([linear + 'get_project', ...tools(role)])];
  const read = create ? use('read', linear + 'get_team', { query: 'MONO' }) : use('read', linear + 'get_project', { query: record.id });
  const response = create ? { key: 'MONO', id: team } : record;
  const call = use('launch', 'Agent', { subagent_type: role.name, prompt: 'mono-workbench ' + JSON.stringify(order) });
  const parent = [listing([role.name]), delta(parentTools), delta(['mcp__claude_ai_Linear__get_project']), read, answer('read', response)];
  const initial = [delta(tools(role)), delta([]), listing(role.helpers)];
  const agent = 'a1';
  const child = [...initial];
  const logs = (events, agentId, entry = role) => events.map(part => JSON.stringify({
    sessionId: session, cwd, agentId, timestamp: started,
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
    return run(['-c', cmd], { session_id: session, transcript_path: main, cwd, hook_event_name: 'PreToolUse',
      agent_id: agentId, agent_type: name.name, tool_use_id: part.id, tool_name: part.name, tool_input: part.input, ...overrides }, '/bin/sh');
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
      if (result) child.push(answer(part.id, result));
    }
    sync();
  }
  return { cwd, root, file, sessionFile, registration, definition, roles, role, started, run, parent, child, main, meta, sync, call, logs,
    agent, base, before, launch, after, finish, hookRun, action, stats, installed, ready, pointer, env };
}

for (const profile of ['claude', 'claude-depot']) {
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
    f.action(use('scout', 'Agent', { subagent_type: scout.name }), {});
    const nested = [delta([linear + 'get_project']), use('own', linear + 'get_project', { query: project })];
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
    f.action(use('team', linear + 'get_team', { query: 'MONO' }), { id: team, key: 'MONO' });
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
    f.action(use('document', linear + 'save_document', { project, title: 'test' }), { id: other, url: 'https://linear.app/darkdepot/document/test', project: { id: project } });
    f.action(use('comment', linear + 'save_comment', { projectId: project, body: 'test' }), { id: other });
    f.finish();
    ok(f.after());
    assert.equal(f.stats.writes, 4);
  });

  test(profile + ' launch-claude admits only the exact QA hook, binds the report and prepared upload to its verified issue', t => {
    const f = fixture(t, profile, 'qa');
    const head = '1'.repeat(40);
    const qa = writeQaFixtureInputs({ root: f.root, issue: task.id, head, base: '2'.repeat(40) });
    const launch = () => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), 'launch-claude', '--config', f.file,
      '--root', f.root, '--issue', task.id, '--head', head, '--definition', f.definition('qa'), '--name', f.role.name,
      '--session-started', f.started, '--recording', 'cast', ...f.before]);
    const foreign = f.role.bytes.replace(/^hooks: .+$/m, 'hooks: {"PreToolUse":[]}');
    f.installed(f.definition('qa'), foreign);
    refused(launch(), /qa/, 1);
    assert.equal(fs.existsSync(path.join(qa.dir, 'task-launch.json')), false);
    f.installed(f.definition('qa'), f.role.bytes);
    const opened = ok(launch());
    const started = opened.launch;
    assert.equal(started.agent, f.role.name);
    const command = (cmd, ...args) => f.run([path.join(pack, 'scripts/orchestrator/qa.mjs'), cmd,
      '--root', f.root, '--issue', task.id, '--head', head, '--launch-id', started.id, ...args]);
    const check = cmd => command(cmd, '--agent-id', f.agent, '--log', f.base(f.agent) + '.jsonl');
    const user = content => ({ type: 'user', message: { content } });
    const reply = text => ({ type: 'assistant', effort: f.role.effort, message: { model: f.role.model,
      stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    f.call.input.prompt = 'mono-qa launch: ' + started.id + '\nmono-qa scope: task ' + head + '\n' + ok(f.launch()).order;
    f.parent.push(f.call, answer('launch', { agentId: f.agent }));
    f.child.push(user(f.call.input.prompt), reply('Готов'));
    f.sync();
    ok(check('verify-claude'));
    const read = use('read', linear + 'get_issue', { id: task.id });
    f.action(read, null, /полного задания/);
    f.child.push(user('mono-qa check: ' + started.id + '\nmono-qa video: ' + started.mainVideo + '\nВыполни mono:qa'));
    const prompt = f.call.input.prompt;
    f.call.input.prompt = prompt.replace(issue, other);
    f.action(read, null, /поручение/);
    f.call.input.prompt = prompt;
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
    }
    f.child.push(reply('\n`````json\n' + JSON.stringify(report) + '\n`````'));
    f.sync();
    const turn = ok(check('publication-claude-begin'));
    f.child.push(user(turn.prompt));
    const body = formatQaPublication({ ...qa, launchId: started.id });
    const title = path.basename(qa.mainVideo);
    const upload = { issue, filename: title, contentType: 'application/x-asciicast', size: fs.statSync(qa.mainVideo).size };
    const assetUrl = 'https://uploads.linear.app/test/file';
    const attachmentId = '00000000-0000-4000-b000-000000000006';
    for (const [op, args] of [
      ['save_comment', { issueId: other, body }], ['save_comment', { issueId: issue, projectId: project, body }],
      ['save_comment', { issueId: issue, body: 'changed' }], ['prepare_attachment_upload', { ...upload, issue: other }],
      ['create_attachment_from_upload', { issue, title, assetUrl }], ['save_issue', { id: issue }],
    ]) f.action(use('bad', linear + op, args), null, /цель|разрешений|загрузки|отчёта/);
    assert.equal(f.stats.writes, 0);
    f.action(use('list', linear + 'list_comments', { issueId: issue }), { comments: [], hasNextPage: false });
    f.action(use('resources', linear + 'get_issue', { id: issue }), { ...task, attachments: [] });
    f.action(use('comment', linear + 'save_comment', { issueId: issue, body }));
    const comments = { comments: [{ id: other, body }], hasNextPage: false };
    if (profile === 'claude') f.child.push({ ...answer('comment', {}), is_error: true });
    f.action(use('duplicate', linear + 'save_comment', { issueId: issue, body }), null, /результата|сверьте/);
    f.action(use('recover', linear + 'list_comments', { issueId: issue }), comments);
    f.action(use('repeat', linear + 'save_comment', { issueId: issue, body }), null, /уже опубликован/);
    const prepared = { assetUrl, uploadRequest: { url: 'https://example.invalid/upload', method: 'PUT',
      headers: { 'Content-Type': upload.contentType } } };
    f.action(use('prepare', linear + 'prepare_attachment_upload', upload), prepared);
    const downloaded = path.join(f.root, 'download.cast');
    const headers = Object.entries(prepared.uploadRequest.headers).map(([k, v]) => '-H "' + k + ': ' + v + '"');
    f.action(use('put', 'Bash', { command: ['curl -X PUT --data-binary @' + qa.mainVideo,
      ...headers, prepared.uploadRequest.url].join(' ') }), { status: 200 });
    fs.copyFileSync(qa.mainVideo, downloaded);
    f.action(use('wrong', linear + 'create_attachment_from_upload', { issue: other, title, assetUrl }), null, /цель/);
    f.action(use('stale', linear + 'create_attachment_from_upload', { issue, title, assetUrl: assetUrl + '2' }), null, /загрузки/);
    const attachment = { id: attachmentId, title, url: assetUrl };
    f.action(use('attach', linear + 'create_attachment_from_upload', { issue, title, assetUrl }), attachment);
    f.action(use('again', linear + 'get_issue', { id: issue }), { ...task, attachments: [attachment] });
    f.action(use('check', linear + 'list_comments', { issueId: issue }), comments);
    f.child.push(reply(JSON.stringify({ launchId: started.id, commentId: other, attachmentId })));
    f.sync();
    ok(check('verify-claude'));
    ok(command('publication-claude-end', '--token', turn.token));
    const confirm = () => command('confirm-publication', '--body-file', write(path.join(f.root, 'readback.md'), body),
      '--comment-id', other, '--attachment-id', attachmentId, '--downloaded-file', downloaded);
    f.child.at(-1).effort = 'low';
    f.sync();
    assert.notEqual(check('verify-claude').status, 0);
    assert.notEqual(confirm().status, 0);
    f.child.at(-1).effort = f.role.effort;
    f.sync();
    ok(confirm());
    assert.equal(f.stats.writes, 3);
  });
}

test('no second create when Linear refused, was silent or returned a project in another workspace', t => {
  for (const response of [null, { ...answer('save', {}), is_error: true }, answer('save', { ...record, url: 'https://linear.app/other/project/a' })]) {
    const f = fixture(t, 'claude', 'idea', 'work', true);
    f.parent.push(f.call);
    f.action(use('t', linear + 'get_team', { query: team }), { key: 'MONO', id: team });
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
  const progress = path.join(f.root, 'landing/install/v1.progress.json');
  corrupt(() => write(progress, { outcome: 'installing' }), () => write(progress, { outcome: 'installed' }), /установка/);
  const shadow = path.join(f.cwd, '.claude/agents/shadow.md');
  for (const name of [f.role.bytes, '"name" : ' + f.role.name, "name: |-\n  " + f.role.name]) {
    corrupt(() => write(shadow, name === f.role.bytes ? name : '---\n' + name + '\n---\n'), () => fs.unlinkSync(shadow), /приоритет/);
  }
  corrupt(() => f.parent.push(delta([linear + 'get_project'], [linear + 'get_project'])), () => f.parent.pop(), /инструменты/);
  const cli = path.join(pack, 'scripts/agent-launch.mjs');
  refused(f.run([cli, 'check', '--host', 'claude-code', '--role', 'stage-handoff', '--name', 'old',
    '--session-started', f.started, '--definition', f.definition('handoff')]), /Workbench/, 1);
  corrupt(() => f.installed(f.pointer, { ...f.ready, version: '0.0.1' }), () => f.installed(f.pointer, f.ready), /устаревший/);
  corrupt(() => f.parent.push(delta([], f.role.tools.filter(name => name.startsWith(linear)))), () => f.parent.pop(), /пропали/);
  corrupt(() => f.parent.push(delta(['mcp__claude_ai_Linear__save_issue'], [linear + 'save_issue'])), () => f.parent.pop(), /инструменты/);
  corrupt(() => f.parent.push(listing([f.role.name])), () => f.parent.pop(), /неоднозначное/);
  corrupt(() => { f.env.CLAUDE_SESSION_ID = 'wrong'; }, () => { f.env.CLAUDE_SESSION_ID = session; }, /сессия/);
  corrupt(() => { f.env.CLAUDE_CODE_EFFORT_LEVEL = 'high'; }, () => { f.env.CLAUDE_CODE_EFFORT_LEVEL = ''; }, /усилие/);
  const reply = f.parent.at(-1);
  for (const wrong of [{ uuid: other }, { id: 'P-MONO-1' }, { url: 'https://linear.app/other/project/demo' }, { teams: [{ id: other }] }]) {
    corrupt(() => { f.parent[f.parent.length - 1] = answer('read', { ...record, ...wrong }); },
      () => { f.parent[f.parent.length - 1] = reply; }, /цель/);
  }
  f.parent.push(f.call);
  f.action(use('check', linear + 'get_project', { query: project }), record);
  write(progress, { outcome: 'installing' });
  f.action(use('blocked', linear + 'save_issue', { project, team }), null, /установка/);
  assert.equal(f.stats.writes, 0);
});

test('origin distinguishes Desktop and terminal in the worker directory, and fails closed when unclear', () => {
  const dir = path.join(workerDir, 'worktrees/mono');
  assert.equal(hostKind(dir, ['/Applications/Claude.app/Contents/MacOS/Claude']), 'desktop');
  assert.equal(hostKind(dir, ['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal']), 'cli');
  assert.equal(hostKind(dir, ['/bin/zsh', '/opt/homebrew/Cellar/tmux/3.5a/bin/tmux']), 'cli');
  assert.throws(() => hostKind(dir, ['/tmp/Linear Coding Worker', '/bin/zsh']), /источник/);
  const bin = 'linear-local-coding-worker';
  const real = path.join(os.homedir(), 'Applications/Linear Coding Worker.app/Contents/MacOS', bin);
  const mapping = (pid, file) => () => 'p' + pid + '\nftxt\nn' + file + '\nftxt\nn' + real;
  assert.equal(hostKind(dir, [executable(42, bin, mapping(42, real))]), 'workbench');
  for (const source of [mapping(4, real), mapping(42, '/tmp/' + bin), () => { throw new Error(); }]) {
    assert.throws(() => hostKind(dir, [executable(42, bin, source)]), /источник/);
  }
  assert.equal(hostKind('/other', []), 'legacy');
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
setTimeout(() => fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(append)}), 280);`);
  const previous = f.env.NODE_OPTIONS;
  f.env.NODE_OPTIONS += ' --import=' + delayed;
  // Append from a timer in the guard process while the calling test waits.
  ok(f.hookRun(request));
  f.env.NODE_OPTIONS = previous;
  refused(f.hookRun(request, { tool_input: { ...request.input, project: other } }), /аргументы/);
  refused(f.hookRun(request, { transcript_path: log }), /журнал/);
  refused(f.hookRun(request, { tool_name: 'Read' }), /аргументы/);
  refused(f.hookRun(request, { tool_use_id: 'missing' }), /не появился/);
  f.child.push(request, answer('now', task));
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

test('work mode scouts check their own tools without lending them to Handoff', t => {
  const f = fixture(t, 'claude');
  f.parent.push(f.call);
  f.action(use('check', linear + 'get_project', { query: project }), record);
  const scout = f.roles['handoff-linear-scout'];
  const names = scout.tools.filter(tool => tool.startsWith(linear));
  assert.ok(names.some(n => !f.role.tools.includes(n)));
  f.action(use('scout', 'Agent', { subagent_type: scout.name }), {});
  const read = use('own', linear + 'get_project', { query: project });
  const base = f.base('b1');
  write(base + '.meta.json', { parentAgentId: f.agent, spawnDepth: 2, toolUseId: 'scout', agentType: scout.name });
  write(base + '.jsonl', f.logs([delta(names.slice(1)), read], 'b1', scout));
  refused(f.hookRun(read, {}, scout, 'b1'), /инструмент/);
  write(base + '.jsonl', f.logs([delta(names), read], 'b1', scout));
  ok(f.hookRun(read, {}, scout, 'b1'));
});

test('continue only the original Idea after an owner reply, until its first creation attempt', t => {
  const f = fixture(t, 'claude', 'idea', 'work', true);
  f.parent.push(f.call);
  f.action(use('team', linear + 'get_team', { query: team }), { key: 'MONO', id: team });
  f.action(use('search', linear + 'list_projects', { query: 'duplicate' }), { projects: [] });
  f.finish();
  const resume = () => f.run([wb, 'before', ...f.before, '--role', 'idea', '--caller', f.agent]);
  ok(resume());
  refused(f.launch(), /уже поручено/, 1);
  f.action(use('create', linear + 'save_project', { name: 'test', addTeams: [team] }));
  refused(resume(), /уже начато/, 1);
});

test('another project read is isolated, a reconnect revokes earlier parent and child proof', t => {
  const f = fixture(t, 'claude');
  const save = () => f.run([wb, 'before', ...f.before, '--tool', linear + 'save_issue'], { project, team });
  f.parent.push(use('parallel', linear + 'get_project', { query: other }), answer('parallel', { ...record, uuid: other }));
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
