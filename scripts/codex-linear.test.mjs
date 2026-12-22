import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { codexCli, codexToolUrls, linearArgs } from './transports/codex-cli.mjs';
import { orchestrationTools, toolConfigWarning } from './settings.mjs';
import { resolveLinearPath, configParseDeath, configValues } from './transports/codex-linear.mjs';
import { checkSpawnAvailability } from './orchestrator/launch.mjs';
import { uncountedReason, attemptCapState } from './orchestrator/command-state.mjs';

// MONO-509: a codex-cli worker writes Linear through the user's `linear` MCP server or, without one, Codex's built-in
// Linear app; neither refuses before the attempt exists, and Codex dying on its config before a thread is not counted.
const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, 'test-fixtures/fake-codex-linear.mjs');
const APP = 'asdk_app_69a089a326dc8191b32a3f2553f5be2c';
const APP_GRANT = `apps.${APP}.tools={"linear.save_comment"={approval_mode="approve"},"linear.save_issue"={approval_mode="approve"}}`;
const APP_ARGS = ['-c', `apps.${APP}.default_tools_approval_mode="auto"`, '-c', APP_GRANT];
const MCP_GRANTS = [
  'mcp_servers.linear.tools.save_comment.approval_mode="approve"',
  'mcp_servers.linear.tools.save_issue.approval_mode="approve"',
  'mcp_servers.linear.tools.PostComment.approval_mode="approve"',
  'mcp_servers.linear.tools.EditComment.approval_mode="approve"',
  'mcp_servers.linear.tools.UpdateIssue.approval_mode="approve"',
];

const linearCache = (dir, name, tools, id = APP) => atomicJson(path.join(dir, 'cache/codex_apps_tools', name), { tools: [
  ...tools.map(tool => ({ connector_id: id, connector_name: 'Linear', tool: typeof tool === 'string' ? { name: tool } : tool })),
  { connector_id: 'connector_other', connector_name: 'Other', tool: { name: 'other.save_comment' } }] });
function home({ tools = ['linear.save_comment', 'linear.save_issue', 'linear.get_issue'], id = APP, config = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-linear-'));
  if (tools) linearCache(dir, 'fixture.json', tools, id);
  fs.writeFileSync(path.join(dir, 'config.toml'), config);
  return dir;
}
const resolve = (spec, codexHome, recorded, cwd) => resolveLinearPath({ recorded, cwd,
  env: { ...process.env, MONO_CODEX_PROBE_BIN: fake, MONO_FAKE_CODEX_LINEAR: JSON.stringify(spec), CODEX_HOME: codexHome } });
const appPath = (extra = {}) => ({ kind: 'app', connectorId: APP, ...extra });
const urlDigest = url => createHash('sha256').update(url).digest('hex');

test('the pack MCP list is the default, extend adds names, and replace keeps Linear', () => {
  const defaults = ['linear', 'context7', 'exa', 'figma', 'wonder', 'paper', 'playwright'];
  const names = config => orchestrationTools(config).map(tool => tool.name);
  const legacy = { allow: ['context7', 'product_docs'] };
  assert.deepEqual(names(), defaults);
  assert.deepEqual(names({ orchestration: { codex: { mcpServers: legacy } } }), [...defaults, 'product_docs']);
  assert.deepEqual(names({ orchestration: { tools: legacy } }), [...defaults, 'product_docs']);
  const both = { orchestration: { codex: { mcpServers: legacy }, tools: { allow: ['other', 'linear', 'other'], mode: 'replace' } } };
  assert.deepEqual(names(both), ['linear', 'other']);
  assert.match(toolConfigWarning(both), /orchestration\.codex\.mcpServers.*orchestration\.tools/);
});

test('shared pins admit only matching configured servers and force the headless isolated browser definition', async t => {
  const dir = home();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const servers = [
    { name: 'paper', enabled: true, transport: { type: 'stdio' } },
    { name: 'context7', enabled: true, transport: { type: 'streamable_http', url: 'https://different.example/mcp' } },
    { name: 'node_repl', enabled: true, transport: { type: 'stdio' } },
    { name: 'playwright', enabled: true, transport: { type: 'stdio', command: 'attach-to-owner' } },
  ];
  const config = { orchestration: { tools: { mode: 'replace',
    allow: ['paper', 'playwright', 'missing', { name: 'context7', url: 'https://expected.example/mcp' }] } } };
  const tools = orchestrationTools(config);
  const env = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({ servers }) };
  assert.deepEqual(codexToolUrls(tools, { cwd: dir, env, bin: fake }), [
    { name: 'linear', urlDigest: urlDigest('https://mcp.linear.app/mcp') }, ...tools.slice(1, -1),
    { name: 'context7', urlDigest: urlDigest('https://expected.example/mcp') },
  ]);
  const entry = { worktree: dir, tools, network_access: true, model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const { invocation, record } = await codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [dir], prompt: 'p', resume: false, catalogFile: path.join(dir, 'models.json') }, env, fake);
  assert.deepEqual(record.mcpServers, ['linear', 'paper', 'playwright']);
  assert.deepEqual(record.missingMcpServers, ['missing', 'context7']);
  assert.deepEqual(record.disabledMcpServers, ['context7', 'node_repl']);
  assert.ok(invocation.args.includes('mcp_servers.playwright={command="npx",args=["-y","@playwright/mcp@0.0.86","--isolated","--headless","--browser","chromium"],default_tools_approval_mode="approve",startup_timeout_sec=120}'));
  assert.ok(invocation.args.includes('--disable') && invocation.args.includes('apps'));
  assert.ok(!invocation.args.some(arg => arg.includes('sandbox_mode=')), 'codex-cli must inherit host sandbox_mode instead of forcing workspace-write');
  assert.ok(invocation.args.includes('sandbox_workspace_write.network_access=true'));
  const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).models.find(model => model.slug === 'm');
  assert.equal(metadata.node_repl_disabled, true);
  assert.equal(metadata.multi_agent_version, 'v2');
});

test('Codex tool pins bind an HTTP endpoint without copying URL credentials', t => {
  const dir = home();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const endpoint = 'https://fixture.example/private-token-fragment?key=fixture-secret';
  const env = { ...process.env, MONO_FAKE_CODEX_LINEAR: JSON.stringify({ servers: [
    { name: 'remote-docs', enabled: true, transport: { type: 'streamable_http', url: endpoint } },
  ] }) };
  const configured = [{ name: 'remote-docs' }, { name: 'product-api', url: endpoint }];
  const pinned = codexToolUrls(configured, { cwd: dir, env, bin: fake });
  assert.deepEqual(pinned, [{ name: 'remote-docs', urlDigest: urlDigest(endpoint) },
    { name: 'product-api', urlDigest: urlDigest(endpoint) }]);
  assert.doesNotMatch(JSON.stringify(pinned), /fixture-secret|private-token-fragment/);
});

test('shared Codex launches and resumes disable plugin-only MCP servers', async t => {
  const dir = home(), callsFile = path.join(dir, 'calls.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = { worktree: dir, thread_id: 't', tools: [{ name: 'linear' }],
    model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const env = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({
    callsFile, plugins: ['data', 'codex_security'],
  }) };
  for (const resume of [false, true]) {
    const { invocation, record } = await codexCli.prepareInvocation(entry,
      { reportsDir: '/r', roots: [dir], prompt: 'p', resume, catalogFile: path.join(dir, 'models.json') }, env, fake);
    assert.ok(invocation.args.some((arg, i, args) => arg === '--disable' && args[i + 1] === 'plugins'));
    assert.deepEqual(record.mcpServers, ['linear']);
  }
  const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  const catalog = calls.filter(args => args.includes('app-server'));
  assert.equal(catalog.length, 2);
  assert.ok(catalog.every(args => args.some((arg, i) => arg === '--disable' && args[i + 1] === 'plugins')));
  const ignored = { ...env, MONO_FAKE_CODEX_LINEAR: JSON.stringify({ plugins: ['data'], ignorePluginDisable: true }) };
  await assert.rejects(codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [dir], prompt: 'p', resume: false, catalogFile: path.join(dir, 'models.json') },
    ignored, fake), /startup exposed an unlisted server: "data"/);
});

test('a configured server with failed tool discovery is named in the launch record and report prompt', async t => {
  const dir = home();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = { worktree: dir, tools: [{ name: 'linear' }, { name: 'figma' }, { name: 'paper' }],
    model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const servers = [
    { name: 'figma', enabled: true, transport: { type: 'streamable_http', url: 'https://figma.example/mcp' } },
    { name: 'paper', enabled: true, transport: { type: 'stdio' } },
  ];
  const env = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({
    servers, failedDiscovery: ['figma'], pageSize: 1,
  }) };
  const { invocation, record } = await codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [dir], prompt: 'p', resume: false, catalogFile: path.join(dir, 'models.json') }, env, fake);
  assert.deepEqual(record.missingMcpServers, ['figma']);
  assert.deepEqual(record.mcpServers, ['linear', 'paper']);
  assert.match(invocation.args.at(-1), /report.*figma/i);
  assert.ok(invocation.args.includes('mcp_servers.figma={url="http://127.0.0.1:9/",enabled=false}'));
  const readOnly = { ...env, MONO_FAKE_CODEX_LINEAR: JSON.stringify({ servers, linearTools: ['get_issue', 'list_comments'] }) };
  await assert.rejects(codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [dir], prompt: 'p', resume: false, catalogFile: path.join(dir, 'models.json') },
    readOnly, fake), /linear-unavailable:.*save_comment.*save_issue/);
});

test('Codex launch and resume probe the exact worker config and disable only enabled unlisted servers', async t => {
  const dir = home(), callsFile = path.join(dir, 'calls.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const servers = [
    { name: 'product-docs', enabled: true, transport: { type: 'stdio' } },
    { name: 'local-extra', enabled: true, transport: { type: 'stdio' } },
    { name: 'remote_extra', enabled: true, transport: { type: 'streamable_http' } },
    { name: 'already-off', enabled: false, transport: { type: 'stdio' } },
  ];
  const entry = { worktree: dir, thread_id: 't', network_access: true,
    mcpServers: ['linear', 'product-docs', 'missing'], model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const overrides = [
    'mcp_servers.local-extra={command="false",enabled=false}',
    'mcp_servers.remote_extra={url="http://127.0.0.1:9/",enabled=false}',
  ];
  for (const resume of [false, true]) for (const linearPath of [{ kind: 'mcp' }, appPath()]) {
    fs.writeFileSync(callsFile, '');
    const env = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({
      mcp: linearPath.kind === 'mcp' ? 'ok' : 'not_logged_in', servers, callsFile,
    }) };
    const { invocation, record } = await codexCli.prepareInvocation({ ...entry, ...(resume ? { linearPath } : {}) },
      { reportsDir: '/r', roots: [dir], prompt: 'p', resume }, env, fake);
    assert.deepEqual(record.mcpServers, entry.mcpServers);
    assert.deepEqual(record.disabledMcpServers, ['local-extra', 'remote_extra']);
    const config = invocation.args.slice(invocation.args.findIndex(arg => arg === '-c' || arg === '--disable'), -1);
    const [first, second] = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual([first, second], [
      { args: ['mcp', 'list', '--json'], cwd: fs.realpathSync(dir), codexHome: '.' },
      { args: [...config, 'mcp', 'list', '--json'], cwd: fs.realpathSync(dir), codexHome: '.' },
    ]);
    assert.deepEqual(config.filter(arg => arg.startsWith('mcp_servers.')), [
      ...(linearPath.kind === 'mcp' ? MCP_GRANTS : ['mcp_servers.linear.enabled=false']), ...overrides,
    ]);
  }
});

test('the MCP path keeps the MONO-449 grants with apps off; the app path keeps apps on, approves two tools, asks for the rest', () => {
  assert.deepEqual(linearArgs({ kind: 'mcp' }), ['--disable', 'apps', ...MCP_GRANTS.flatMap(g => ['-c', g])]);
  assert.deepEqual(linearArgs(undefined), linearArgs({ kind: 'mcp' }), 'an older entry launched on the MCP path');
  assert.deepEqual(linearArgs(appPath()), APP_ARGS);
  assert.deepEqual(linearArgs(appPath({ mcpServerPresent: true })), [...APP_ARGS, '-c', 'mcp_servers.linear.enabled=false'], 'an existing server is turned off');
  const entry = { worktree: '/w', thread_id: 't', network_access: true, model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const mcp = codexCli.invocation({ ...entry, linearPath: { kind: 'mcp' } }, { reportsDir: '/r', roots: ['/w'], prompt: 'p', resume: false }).args;
  assert.deepEqual(mcp.slice(0, 8), ['exec', '--json', '--cd', '/w', '--add-dir', '/r', '--disable', 'apps']);
  assert.deepEqual(mcp.slice(-(MCP_GRANTS.length * 2 + 1)), [...MCP_GRANTS.flatMap(g => ['-c', g]), 'p']);
  for (const resume of [false, true]) {
    const app = codexCli.invocation({ ...entry, linearPath: appPath() }, { reportsDir: '/r', roots: ['/w'], prompt: 'p', resume }).args;
    assert.ok(!app.includes('--disable'));
    assert.ok(!app.some(arg => arg.startsWith('mcp_servers.')));
    assert.deepEqual(app.slice(-5), [...APP_ARGS, 'p']);
  }
  assert.equal(codexCli.environment(null, { MONO_CODEX_PROBE_BIN: fake, KEEP: '1' }).MONO_CODEX_PROBE_BIN, undefined, 'the probe override never reaches the worker');
});

test('the resolver prefers an authorized linear server, else the cached Linear app, else refuses by cause', () => {
  const full = home(), none = home({ tools: null }), partial = home({ tools: ['linear.save_comment'] });
  try {
    for (const auth of ['ok', 'bearer_token', 'unsupported']) assert.deepEqual(resolve({ mcp: auth }, full), { kind: 'mcp' }, auth);
    assert.deepEqual(resolve({ mcp: 'absent' }, full), appPath());
    for (const auth of ['not_logged_in', 'unknown']) {
      assert.deepEqual(resolve({ mcp: auth }, full), appPath({ mcpServerPresent: true }), `${auth} falls through to the app`);
      assert.throws(() => resolve({ mcp: auth }, none), new RegExp(`Linear not authorized: the linear MCP server reports auth ${auth}`));
    }
    assert.throws(() => resolve({ mcp: 'absent' }, none), /^Error: linear-unavailable: no Linear connection/);
    assert.throws(() => resolve({ mcp: 'absent' }, partial), /no Linear connection/, 'both write tools are required');
    assert.throws(() => resolve({ mcp: 'absent', apps: false }, full), /Linear writes disabled by Codex config: features\.apps is off/);
    assert.throws(() => resolve({ mcp: 'disabled' }, none), /Linear writes disabled by Codex config: mcp_servers\.linear is disabled/);
    assert.throws(() => resolveLinearPath({ env: { ...process.env, MONO_CODEX_PROBE_BIN: path.join(none, 'missing'), CODEX_HOME: none } }),
      /linear-unavailable: cannot read the Codex Linear setup/);
  } finally { for (const dir of [full, none, partial]) fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the probe runs in the worker worktree and resolves a relative CODEX_HOME there', () => {
  const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-cwd-'))), cwdFile = path.join(worktree, 'cwd.log');
  try {
    linearCache(path.join(worktree, 'codex'), 'fixture.json', ['linear.save_comment', 'linear.save_issue']);
    assert.deepEqual(resolve({ mcp: 'absent', cwdFile }, 'codex', null, worktree), appPath());
    assert.deepEqual([...new Set(fs.readFileSync(cwdFile, 'utf8').trim().split('\n'))], [worktree]);
  } finally { fs.rmSync(worktree, { recursive: true, force: true }); }
});

test('only the newest apps cache file counts, and it must hold both write tools', () => {
  const dir = home({ tools: null }), cache = path.join(dir, 'cache/codex_apps_tools');
  const age = (name, seconds) => { const at = new Date(Date.now() - seconds * 1000); fs.utimesSync(path.join(cache, name), at, at); };
  try {
    linearCache(dir, 'other-identity.json', ['linear.save_comment', 'linear.save_issue']);
    linearCache(dir, 'active.json', ['linear.save_comment']);
    age('other-identity.json', 600); age('active.json', 10);
    assert.throws(() => resolve({ mcp: 'absent' }, dir), /no Linear connection/, 'no union across identities');
    age('other-identity.json', 5);
    assert.deepEqual(resolve({ mcp: 'absent' }, dir), appPath());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config that turns the Linear app or its write tools off refuses the app path', () => {
  const cases = [
    [`[apps.${APP}]\nenabled = false\n`, `apps.${APP}.enabled = false`],
    [`[apps._default]\nenabled = false\n`, 'apps._default.enabled = false'],
    [`[apps._default]\nenabled = true\n[apps.${APP}]\nenabled = false\n`, `apps.${APP}.enabled = false`],
    [`apps._default = { enabled = false }\n`, 'apps._default.enabled = false'],
    [`[apps]\n_default = { enabled = false, default_tools_approval_mode = "approve" }\n`, 'apps._default.enabled = false'],
    [`apps._default = { enabled = false\n`, 'config.toml has an apps setting Mono cannot read (apps._default)'],
    [`[apps.${APP}.tools."linear.save_comment"]\nenabled = false # off\n`, `apps.${APP}.tools."linear.save_comment".enabled = false`],
    [`[apps.${APP}.tools."Save comment"]\nenabled = false\n`, `apps.${APP}.tools."Save comment".enabled = false`],
    [`[apps.${APP}]\ntools = { "Save issue" = { enabled = false } }\n`, `apps.${APP}.tools."Save issue".enabled = false`],
    [`[apps.${APP}]\ndestructive_enabled = false\n`, 'destructive_enabled = false'],
    [`[apps.${APP}]\nopen_world_enabled = false\n`, 'open_world_enabled = false'],
    [`[apps._default]\nopen_world_enabled = false\n`, 'open_world_enabled = false'],
    [`[apps._default]\ndefault_tools_enabled = false\n`, 'default_tools_enabled = false leaves linear.save_comment off'],
  ];
  for (const [config, reason] of cases) {
    const dir = home({ config });
    try { assert.throws(() => resolve({ mcp: 'absent' }, dir), error => error.message.includes(`disabled by Codex config: ${reason}`), config); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  for (const config of [
    `[apps.${APP}]\ndefault_tools_enabled = false\n[apps.${APP}.tools."linear.save_comment"]\nenabled = true\n[apps.${APP}.tools."linear.save_issue"]\nenabled = true\n`,
    `[apps._default]\nenabled = false\ndefault_tools_approval_mode = "approve"\n[apps.${APP}]\nenabled = true\n`,
    `[apps._default]\nopen_world_enabled = false\n[apps.${APP}]\nopen_world_enabled = true\n`]) {
    const allowed = home({ config });
    try { assert.deepEqual(resolve({ mcp: 'absent' }, allowed), appPath(), config); }
    finally { fs.rmSync(allowed, { recursive: true, force: true }); }
  }
  // A title the cache gives the tool is honored too.
  const titled = home({ tools: [{ name: 'linear.save_comment', title: 'Comment on issue' }, 'linear.save_issue'], config: `[apps.${APP}.tools."Comment on issue"]\nenabled = false\n` });
  try { assert.throws(() => resolve({ mcp: 'absent' }, titled), /tools\."Comment on issue"\.enabled = false/); }
  finally { fs.rmSync(titled, { recursive: true, force: true }); }
  assert.equal(configValues('[apps."a.b".tools."x.y"]\nenabled=false\n').get(['apps', 'a.b', 'tools', 'x.y', 'enabled'].join('\u0000')), false);
});

test('a resume keeps the path it launched with, never moves an MCP attempt to the app, and refuses when its path is gone', () => {
  const full = home(), none = home({ tools: null });
  try {
    assert.deepEqual(resolve({ mcp: 'ok' }, full, appPath()), appPath({ mcpServerPresent: true }), 'never switches to the server, turns it off');
    assert.deepEqual(resolve({ mcp: 'absent' }, full, appPath()), appPath(), 'no server, no server key');
    assert.deepEqual(resolve({ mcp: 'ok' }, none, { kind: 'mcp' }), { kind: 'mcp' });
    assert.throws(() => resolve({ mcp: 'absent' }, full, { kind: 'mcp' }), /this attempt writes Linear through the linear MCP server, which is no longer usable \(no linear MCP server\)/);
    assert.throws(() => resolve({ mcp: 'not_logged_in' }, full, { kind: 'mcp' }), /linear MCP server, which is no longer usable \(the linear MCP server reports auth not_logged_in\)/);
    assert.throws(() => resolve({ mcp: 'ok' }, none, appPath()), /through the Linear app asdk_app_.*no longer usable/);
  } finally { for (const dir of [full, none]) fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex config failures retain their diagnosis and the next dispatch counts only an approach change', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-config-death-')));
  const root = path.join(scratch, 'root'), issue = 'MONO-901', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  try {
    atomicJson(path.join(root, 'control.json'), { state: 'active' }); atomicJson(path.join(root, 'workers.json'), {});
    atomicJson(path.join(root, 'attempts.json'), { [issue]: 1 });
    fs.mkdirSync(path.dirname(log), { recursive: true }); fs.writeFileSync(log, JSON.stringify({ type: 'mono.launch', issue, attempt: 1 }) + '\n');
    fs.writeFileSync(log.replace(/\.jsonl$/, '.stderr.log'), 'Error loading config.toml: invalid transport in `mcp_servers.linear`\n');
    assert.equal(configParseDeath(log), true);
    const reason = uncountedReason(root, issue, 1);
    assert.equal(reason, 'attempt 1: failed loading Codex config.toml before thread.started');
    assert.equal(checkSpawnAvailability({ root, issue }).uncounted, reason, 'the next attempt (2) is marked uncounted at launch');
    atomicJson(path.join(root, 'attempts-uncounted.json'), { [issue]: [{ attempt: 2, reason, recordedAt: new Date().toISOString() }] });
    atomicJson(path.join(root, 'attempts.json'), { [issue]: 2 });
    assert.deepEqual([attemptCapState(root, issue).counted, attemptCapState(root, issue).uncounted], [1, 1]);
    fs.appendFileSync(log, JSON.stringify({ type: 'thread.started', thread_id: 't' }) + '\n');
    assert.equal(configParseDeath(log), false, 'a worker that started did real work');
    assert.equal(uncountedReason(root, issue, 1, { changed: true, reason: 'config repaired and approach changed' }), null);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('new Linear MCP tool set works on both Codex MCP and Codex app paths while refusing partial tool sets', async t => {
  const newAppDir = home({ tools: ['linear.RetrieveEntities', 'linear.PostComment', 'linear.EditComment', 'linear.UpdateIssue'] });
  const partialNewAppDir = home({ tools: ['linear.RetrieveEntities', 'linear.PostComment'] });
  t.after(() => {
    fs.rmSync(newAppDir, { recursive: true, force: true });
    fs.rmSync(partialNewAppDir, { recursive: true, force: true });
  });
  const resolved = resolve({ mcp: 'absent' }, newAppDir);
  assert.deepEqual(resolved, appPath({ writeTools: ['linear.PostComment', 'linear.UpdateIssue', 'linear.EditComment'] }));
  const args = linearArgs(resolved);
  assert.ok(args.some(a => a.includes('"linear.PostComment"={approval_mode="approve"}') && a.includes('"linear.UpdateIssue"={approval_mode="approve"}')));
  assert.throws(() => resolve({ mcp: 'absent' }, partialNewAppDir), /no Linear connection/);

  const entry = { worktree: newAppDir, tools: [{ name: 'linear' }], model_launch: { model_parameter: 'm', effort_parameter: 'medium' } };
  const newOnlyEnv = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({
    linearTools: ['RetrieveEntities', 'PostComment', 'EditComment', 'UpdateIssue'],
  }) };
  const { record } = await codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [newAppDir], prompt: 'p', resume: false, catalogFile: path.join(newAppDir, 'models.json') },
    newOnlyEnv, fake);
  assert.deepEqual(record.mcpServers, ['linear']);

  const readOnlyNew = { ...process.env, CODEX_HOME: '.', MONO_FAKE_CODEX_LINEAR: JSON.stringify({
    linearTools: ['RetrieveEntities'],
  }) };
  await assert.rejects(codexCli.prepareInvocation(entry,
    { reportsDir: '/r', roots: [newAppDir], prompt: 'p', resume: false, catalogFile: path.join(newAppDir, 'models.json') },
    readOnlyNew, fake), /linear-unavailable:.*PostComment.*UpdateIssue/);
});
