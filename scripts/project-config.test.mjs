import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as runtime from './runtime.mjs';
import { readSettings } from './settings.mjs';
import { MONO_LAUNCHER, REPO_ROOT, monoLauncherEnv, resolveNativeBin } from './mono-parity.mjs';

const nativeEnv = resolveNativeBin({ label: 'project-config', direct: true });

function runProjectConfig(args) {
  const isWrite = args.includes('--write');
  const repoIdx = args.indexOf('--repo');
  const origRepo = repoIdx >= 0 && args[repoIdx + 1] ? path.resolve(args[repoIdx + 1]) : null;
  let copyParent = null;
  let copyRepo = null;
  if (nativeEnv.bin && isWrite && origRepo && fs.existsSync(origRepo) && fs.statSync(origRepo).isDirectory()) {
    copyParent = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pc-nat-'));
    copyRepo = path.join(copyParent, path.basename(origRepo));
    fs.cpSync(origRepo, copyRepo, { recursive: true });
  }
  try {
    const nodeRes = spawnSync(process.execPath, ['scripts/project-config.mjs', ...args], { encoding: 'utf8' });
    if (nativeEnv.bin) {
      const natArgs = copyRepo ? args.map((a, i) => (i === repoIdx + 1 ? copyRepo : a)) : args;
      const natRes = spawnSync(nativeEnv.bin, ['project-config', ...natArgs], {
        encoding: 'utf8',
        env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT },
      });
      const norm = (s) => (copyRepo ? s.replaceAll(copyRepo, origRepo) : s);
      assert.equal(natRes.status, nodeRes.status, `native exit mismatch for ${args.join(' ')}\nnode stderr:\n${nodeRes.stderr}\nnative stderr:\n${natRes.stderr}`);
      assert.equal(norm(natRes.stdout), nodeRes.stdout, `native stdout mismatch for ${args.join(' ')}`);
      assert.equal(norm(natRes.stderr), nodeRes.stderr, `native stderr mismatch for ${args.join(' ')}`);
      if (copyRepo) {
        const nodeAgents = path.join(origRepo, '.agents');
        const natAgents = path.join(copyRepo, '.agents');
        const nodeFiles = fs.existsSync(nodeAgents) ? fs.readdirSync(nodeAgents).sort() : [];
        const natFiles = fs.existsSync(natAgents) ? fs.readdirSync(natAgents).sort() : [];
        assert.deepEqual(natFiles, nodeFiles, 'native --write files mismatch');
        for (const name of nodeFiles) {
          const nf = path.join(nodeAgents, name);
          if (fs.statSync(nf).isFile()) {
            assert.deepEqual(fs.readFileSync(path.join(natAgents, name)), fs.readFileSync(nf), `native --write byte mismatch: ${name}`);
          }
        }
      }
    }
    return nodeRes;
  } finally {
    if (copyParent) fs.rmSync(copyParent, { recursive: true, force: true });
  }
}

const risks = ['tiny', 'standard', 'deep', 'risky', 'riskyCritical'];
test('shared MCP settings validate both keys and warn when the newer key wins', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-mcp-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  for (const [mcpServers, reason] of [
    [undefined, null],
    [{ allow: ['Docs_2-search'] }, null],
    [{ allow: [], mode: 'replace' }, null],
    [{ allow: 'docs' }, /mcpServers\.allow.*list/],
    [{ allow: [1] }, /mcpServers\.allow.*strings/],
    ...['with.dot', 'with"quote', 'with space', 'with\nnewline', ''].map(name => [{ allow: [name] }, /mcpServers\.allow.*invalid name/]),
    [{ allow: [], mode: 'unknown' }, /mcpServers\.mode.*extend.*replace/],
  ]) {
    config.orchestration.codex = { mcpServers };
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
    const result = runProjectConfig(['--repo', root, '--check']);
    assert.equal(result.status, reason ? 1 : 0, `${JSON.stringify(mcpServers)}: ${result.stderr}`);
    if (reason) assert.match(result.stderr, reason);
  }
  config.orchestration.codex.mcpServers = { allow: 'ignored' };
  config.orchestration.tools = { allow: [{ name: 'docs', url: 'https://docs.example/mcp' }] };
  fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
  const result = runProjectConfig(['--repo', root, '--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Warning: orchestration\.codex\.mcpServers is ignored because orchestration\.tools is set/);
});

test('deploy config is opt-in, strict per target, and legacy approval is ignored', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-deploy-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  delete config.orchestration?.delivery?.ciVerification;
  delete config.workflows?.deploy;
  config.deployApproval = 'obsolete and ignored';
  const vercel = { kind: 'vercel', paths: ['src/**', '*.json'], domain: 'example.vercel.app', team: 'team_x', check: 'node smoke.mjs' };
  const valid = [undefined, { targets: [{ kind: 'pack' }] }, { targets: [vercel, { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' }, { kind: 'command', paths: ['src/**'], command: 'node release.mjs', check: 'node health.mjs' }, { kind: 'none', paths: ['mobile/**'], reason: 'мобильное Deploy пока не смотрит' }] }];
  const invalid = [null, {}, { targets: [] }, { targets: [{ kind: 'pack', approval: true }] }, { targets: [{ ...vercel, sixth: true }] }, { targets: [{ ...vercel, check: '' }] }, { targets: [{ kind: 'local', command: 'install' }] }, { targets: [{ kind: 'command', command: 'release' }] }, { targets: [{ kind: 'command', command: 'release', check: 'ok', where: 'cloud' }] }, { targets: [{ kind: 'none' }] }, { targets: [{ ...vercel, paths: ['../private/**'] }] }, { targets: [{ ...vercel, paths: ['src/[a]'] }] }, { targets: [{ kind: 'unknown' }] }, { targets: [{ kind: 'pack' }], approve: true }];
  invalid.push({ targets: [{ ...vercel, team: 'darkdepot' }] });
  for (const [values, expected] of [[invalid, 1], [valid, 0]]) for (const deploy of values) {
    if (deploy === undefined) delete config.deploy; else config.deploy = deploy;
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
    const result = runProjectConfig(['--repo', root, '--check']);
    assert.equal(result.status, expected, `${JSON.stringify(deploy)}: ${result.stderr}`);
    if (expected) assert.match(result.stderr, /deploy:/);
  }
});
test('MONO-528 qa.seats: mobile with 3 seats passes the project check; 0, a fraction, a string or a web/terminal recipe fail clearly', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-seats-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  const mobile = { mode: 'mobile', install: [], start: 'stand up --port $QA_PORT', ready: { command: 'stand ready', identity: 'run id and udid' },
    data: { source: 'synthetic', description: 'Synthetic stand data' }, forbiddenActions: ['No real data writes'] };
  const cases = [[{ ...mobile, seats: 3 }, 0, null], [mobile, 0, null], [{ ...mobile, seats: 0 }, 1, /qa: seats must be a whole number/],
    [{ ...mobile, seats: 2.5 }, 1, /qa: seats must be a whole number/], [{ ...mobile, seats: '3' }, 1, /qa: seats must be a whole number/],
    [{ ...config.qa, seats: 2 }, 1, /qa: seats applies only to mode mobile/], [{ ...mobile, mode: 'web', seats: 2 }, 1, /qa: seats applies only to mode mobile/],
    [{ ...mobile, mode: 'macos', start: 'xcodebuild test', seats: 2 }, 1, /qa: seats applies only to mode mobile/]];
  for (const [qa, status, message] of cases) {
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify({ ...config, qa }));
    const result = runProjectConfig(['--repo', root, '--check']);
    assert.equal(result.status, status, `${JSON.stringify(qa.seats)} ${qa.mode}: ${result.stderr}`);
    if (message) assert.match(result.stderr, message);
  }
});
test('design config accepts paper/wonder/figma or omitted tool and rejects unsupported values clearly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [design, valid] of [
      [undefined, true], [{}, true], [{ tool: 'paper' }, true], [{ tool: 'wonder' }, true],
      [{ tool: 'figma' }, true], [{ tool: 'sketch' }, false], [{ tool: null }, false], [{ tool: 1 }, false],
      [null, false], [[], false], ['wonder', false],
    ]) {
      config.design = design;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(design)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /design/);
      if (design && Object.hasOwn(design, 'tool') && !valid) assert.match(result.stderr, /design.tool.*paper.*wonder.*figma/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('design parts are checked in both the merged config and the settings view', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-parts-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  const config = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  const main = path.join(repo, '.agents/mono-workflow.config.json');
  const choices = path.join(repo, '.agents/mono-workflow.choices.json');
  const check = () => runProjectConfig(['--repo', repo, '--check']);
  const show = () => spawnSync(MONO_LAUNCHER, ['settings', 'show', '--repo', repo, '--json'], { env: monoLauncherEnv(), encoding: 'utf8' });
  for (const [parts, field] of [
    [{ web: { path: './web', tool: 'wonder', main: 'https://example.test/file?id=1' }, mobile: { sandbox: 'https://example.test/sandbox' } }, null],
    [[], 'design.parts'],
    [{ web: null }, 'design.parts.web'],
    [{ web: { tool: 'sketch' } }, 'design.parts.web.tool'],
    [{ web: { path: '   ' } }, 'design.parts.web.path'],
    [{ web: { main: 'http://example.test/file' } }, 'design.parts.web.main'],
    [{ web: { sandbox: 'https://' } }, 'design.parts.web.sandbox'],
  ]) {
    // Validate both the main file and the overlay where Design records its selections.
    for (const target of [main, choices]) {
      fs.rmSync(choices, { force: true });
      fs.writeFileSync(main, JSON.stringify(config));
      fs.writeFileSync(target, JSON.stringify({ ...(target === main ? config : {}), design: { parts } }));
      const checked = check();
      const shown = show();
      assert.equal(checked.status, field ? 1 : 0, checked.stderr);
      assert.equal(shown.status, field ? 1 : 0, shown.stdout);
      if (field) {
        assert.ok(checked.stderr.includes(field), checked.stderr);
        assert.ok(JSON.parse(shown.stdout).errors.some(error => error.startsWith(`design: ${field}`)), shown.stdout);
      }
    }
  }
});

// MONO-545 (U2): Ship is built in; workflows.ship and workflows.reviewFeedback are deprecated fields that warn and
// never fail the check, whatever they hold.
test('ship and review feedback are deprecated: any value warns once and passes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-workflow-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [field, value] of [['ship', null], ['ship', 'gstack ship'], ['ship', 'custom ship'], ['reviewFeedback', 'my-resolver']]) {
      const workflows = { ...config.workflows, [field]: value };
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify({ ...config, workflows }));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, 0, `${field}=${value}: ${result.stderr}`);
      assert.equal(result.stdout.split('\n').filter(line => line === `Warning: workflows.${field} is deprecated`).length, 1, result.stdout);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
// MONO-566: an unknown top-level section of either file warns with a close known name and never fails the check;
// known sections (deprecated ones included) give no such line.
test('unknown top-level sections warn with a suggestion, per file, and pass', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-unknown-sections-'));
  const base = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  const check = (config, choices) => {
    fs.rmSync(path.join(root, '.agents'), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, '.agents'));
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
    if (choices) fs.writeFileSync(path.join(root, '.agents/mono-workflow.choices.json'), JSON.stringify(choices));
    return runProjectConfig(['--repo', root, '--check']);
  };
  const unknownLines = result => result.stdout.split('\n').filter(line => line.startsWith('Warning: unknown field'));
  try {
    let result = check({ ...base, QA: { steps: ['npm test'] }, dsign: {}, foo: 1 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(unknownLines(result), ['Warning: unknown field QA (did you mean qa?)', 'Warning: unknown field dsign (did you mean design?)', 'Warning: unknown field foo']);
    assert.match(result.stdout, /check passed/);
    // A tie goes to the first known name; under 4 characters only a case match suggests; a line break stays on one line.
    result = check({ ...base, deplgn: {}, qaa: 1, qaaa: 1, Qa: 1, 'a\nb': 1 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(unknownLines(result), ['Warning: unknown field deplgn (did you mean deploy?)', 'Warning: unknown field qaa',
      'Warning: unknown field qaaa (did you mean qa?)', 'Warning: unknown field Qa (did you mean qa?)', 'Warning: unknown field "a\\nb"']);
    result = check({ ...base, qaAuth: 'test-account', discoveryGate: {} });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(unknownLines(result), []);
    // landWorkflow keeps its own error and gets no second "unknown" line.
    result = check({ ...base, landWorkflow: 'x' });
    assert.equal(result.status, 1);
    assert.deepEqual(unknownLines(result), []);
    // A deprecated section only gets its deprecation line.
    result = check({ ...base, deployApproval: { required: true } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('Warning:')), ['Warning: deployApproval is deprecated']);
    // The choices file is named; a section unknown in both files gives one line per file.
    result = check({ ...base, foo: 1 }, { foo: 2, desing: { tool: 'paper' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(unknownLines(result), ['Warning: unknown field foo', 'Warning: unknown field foo in .agents/mono-workflow.choices.json',
      'Warning: unknown field desing in .agents/mono-workflow.choices.json (did you mean design?)']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
// MONO-545 (U2): the old review helper flag is a deprecated field: accepted with one warning line, never a failure.
test('old review helper prerequisite is optional and an existing value is accepted with a warning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-helper-flag-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const prerequisites of [undefined, { autoreviewHelper: true }, { autoreviewHelper: false }, {}]) {
      if (prerequisites === undefined) delete config.prerequisites; else config.prerequisites = prerequisites;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, 0, `${JSON.stringify(prerequisites)}: ${result.stderr}`);
      const warned = result.stdout.split('\n').filter(line => line === 'Warning: prerequisites.autoreviewHelper is deprecated');
      assert.equal(warned.length, prerequisites && Object.hasOwn(prerequisites, 'autoreviewHelper') ? 1 : 0, result.stdout);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('MONO-1506: legacy ideaGate, researchGate and discoveryGate keys are accepted without error or unknown-field warnings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-legacy-gate-config-'));
  try {
    const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const extra of [
      { ideaGate: { since: '2026-10-17', headings: { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' } } },
      { ideaGate: { since: null }, researchGate: { since: null }, discoveryGate: { since: null } },
      { ideaGate: {}, researchGate: { since: '2026-10-19' }, discoveryGate: { since: '2026-10-20' } },
    ]) {
      fs.writeFileSync(path.join(root, '.agents/mono.config.json'), JSON.stringify({ ...base, ...extra }));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, 0, `${JSON.stringify(extra)}: ${result.stderr}`);
      assert.doesNotMatch(result.stdout, /unknown field (?:ideaGate|researchGate|discoveryGate)/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('managed worker config accepts Claude CLI and rejects unknown transports', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-claude-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const transport of ['claude-cli', 'unknown-cli']) {
      config.orchestration.transport = transport;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, transport === 'claude-cli' ? 0 : 1, result.stderr);
    }
    assert.doesNotThrow(() => runtime.requiredPairings({ models: { roles: { 'worker-claude': { transport: 'claude-cli' } } } }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('landing U1 config: optional blocks, unknown keys, paths and install enumeration', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-landing-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const check = landing => {
      config.landing = landing;
      fs.writeFileSync(file, JSON.stringify(config));
      return runProjectConfig(['--repo', root, '--check']);
    };
    for (const landing of [undefined, {}, { serialPaths: [] }, { serialPaths: ['CHANGELOG.md', 'shared/'] },
      { changelog: { fragmentDir: 'changelog.d', target: 'CHANGELOG.md', heading: '## [Unreleased]' } },
      { validation: { check: 'validate', timeoutSec: 1800 } }, { install: 'per-merge' }, { install: 'wave-drain' }]) {
      const result = check(landing); assert.equal(result.status, 0, result.stderr);
    }
    for (const landing of [null, [], { unknown: true }, { serialPaths: 'CHANGELOG.md' },
      ...['', '/absolute', '../file', 'dir/../file', 'C:\\absolute', 'a//b'].map(p => ({ serialPaths: [p] })),
      { serialPaths: ['VERSION', 'VERSION'] }, { changelog: {} },
      { changelog: { fragmentDir: '../fragments', target: 'CHANGELOG.md', heading: '## [Unreleased]' } },
      { changelog: { fragmentDir: 'changelog.d', target: 'CHANGELOG.md', heading: '## [Unreleased]', unknown: true } },
      { validation: { check: 'validate', timeoutSec: 0 } }, { validation: { check: '', timeoutSec: 20 } },
      { validation: { check: 'validate', timeoutSec: 20, unknown: true } }, { install: 'unknown' }]) {
      const result = check(landing); assert.equal(result.status, 1, JSON.stringify(landing)); assert.match(result.stderr, /landing/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
const reviewer = (engine = 'claude') => ({ engine, model: 'example-reviewer',
  effortByRisk: Object.fromEntries(risks.map(risk => [risk, 'high'])),
  provider: { id: 'example', endpoint: 'https://models.example.invalid/v1', credentialEnv: 'REVIEW_CREDENTIAL' } });
function accepted(config) {
  config.models.pairingAccepted = runtime.requiredPairings(config).map(pair => ({ ...pair,
    linearDecision: 'https://linear.app/example/issue/TEST-1#comment-decision', by: 'owner', date: '2026-09-16' }));
  return config;
}
test('models schema rejects unknown roles, engines, efforts, transports and secret fields', () => {
  assert.equal(typeof runtime.resolveRole, 'function');
  assert.doesNotThrow(() => runtime.validateModels({}));
  for (const field of ['apiKey', 'token', 'secret', 'credentialEnv']) assert.throws(() => runtime.validateModels({ models: { roles: {}, [field]: 'forbidden-field' } }), /credential|fields/);

  for (const roles of [[], { unknown: reviewer() }, { orchestrator: reviewer() }, { 'second-voice-alt': { engine: 'codex', model: 'example' } },
    { autoreview: { ...reviewer(), engine: null } }, { autoreview: { ...reviewer(), model: null } }, { autoreview: { ...reviewer(), engine: '', transport: 'claude' } }, { autoreview: { ...reviewer(), engine: 'amp' } }, { autoreview: { ...reviewer(), effort: 'high' } },
    { autoreview: { ...reviewer(), effortByRisk: { ...reviewer().effortByRisk, tiny: 'unknown' } } },
    { 'worker-claude': { engine: 'codex', model: 'example', effort: 'high' } },
    { 'second-voice': { engine: 'claude', model: 'example', effort: 'high', provider: reviewer().provider } },
    { autoreview: { ...reviewer(), apiKey: 'forbidden-field' } },
    { autoreview: { ...reviewer(), provider: { ...reviewer().provider, key: 'forbidden-field' } } },
    { autoreview: { ...reviewer(), provider: { ...reviewer().provider, credentialEnv: 'not a variable' } } },
    { autoreview: { ...reviewer(), provider: { ...reviewer().provider, endpoint: 'https://user:password@example.invalid' } } },
  ]) assert.throws(() => runtime.validateModels({ models: { roles } }), /models|role|engine|effort|provider|transport/i);
});
// MONO-548 (U4): pairingAccepted records are accepted quietly and decide nothing; a file with them and without them
// gives the same routes, and a stale or incomplete record refuses nothing.
test('pairing records are accepted quietly and decide nothing', () => {
  const bare = route => { const { fingerprint, ...rest } = route; return rest; };
  const config = { models: { roles: { autoreview: reviewer() } } };
  assert.doesNotThrow(() => runtime.validateModels(config));
  const withRecords = accepted(structuredClone(config));
  for (const role of Object.keys(runtime.roleDefaults()))
    assert.deepEqual(bare(runtime.resolveRole(role, withRecords)), bare(runtime.resolveRole(role, config)), role);
  for (const mutate of [
    c => c.models.roles.autoreview.model += '-changed',
    c => c.models.pairingAccepted[0].riskClasses.pop(),
    c => c.models.pairingAccepted[0].linearDecision = '',
    c => c.models.roles['worker-default'] = { engine: 'codex', model: 'example-worker', effort: 'high' },
  ]) { const changed = structuredClone(withRecords); mutate(changed); assert.doesNotThrow(() => runtime.validateModels(changed)); }
  const reordered = { models: { pairingAccepted: withRecords.models.pairingAccepted, roles: withRecords.models.roles } };
  assert.notEqual(JSON.stringify(withRecords), JSON.stringify(reordered));
  assert.equal(runtime.resolveRole('autoreview', withRecords).fingerprint, runtime.resolveRole('autoreview', reordered).fingerprint);
  for (const engine of ['claude', 'codex'])
    assert.equal(runtime.resolveRole('autoreview', { models: { roles: { autoreview: reviewer(engine) } } }).engine, engine);
});
// The two review roles default to opposite families, so each model below also meets the default of the other family:
// the state a product is in after the pack swaps its defaults.
test('MONO-1207: a review model without an engine runs on its own family; an explicit mismatch names the role and the fix', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-review-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  const check = roles => {
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify({ ...base, models: { roles } }));
    return runProjectConfig(['--repo', root, '--check']);
  };
  const claude = runtime.roleDefaults()['code-review'].model;
  const pinned = { 'code-review-checker': { model: claude, effort: 'high' } };
  const accepted = check(pinned); assert.equal(accepted.status, 0, accepted.stderr);
  for (const host of ['codex', 'claude-code']) for (const role of ['code-review', 'code-review-checker'])
    for (const [model, engine] of [[claude, 'claude'], ['sonnet', 'claude'], ['claude-latest', 'claude'], ['gpt-fixture', 'codex'], ['gpt-latest', 'codex']])
      assert.equal(runtime.resolveRole(role, { models: { roles: { [role]: { model, effort: 'high' } } } }, { host }).engine, engine, `${host} ${role} ${model}`);
  // Workers keep the role's default engine: their launch pins and transport depend on it.
  assert.equal(runtime.resolveRole('worker-default', { models: { roles: { 'worker-default': { model: claude } } } }).engine, 'codex');
  const refused = check({ 'code-review-checker': { ...pinned['code-review-checker'], engine: 'codex' } });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`code-review-checker: model ${claude} does not run on engine codex; set engine to claude`));
  const refuses = (route, message) => assert.throws(() => runtime.resolveRole('code-review', { models: { roles: { 'code-review': route } } }), message);
  refuses({ engine: 'claude', model: 'gpt-fixture' }, /code-review: model gpt-fixture does not run on engine claude; set engine to codex/);
  refuses({ model: 'mystery' }, /code-review: model mystery on engine claude is of no known review family/);
  refuses({ model: claude, provider: { id: 'anthropic', endpoint: null, credentialEnv: 'REVIEW_KEY' } }, /code-review: .*requires the native subscription; remove provider/);
});
test('provider endpoints reject credential-shaped path segments before route persistence', () => {
  const config = accepted({ models: { roles: { autoreview: reviewer() } } });
  for (const pathname of ['/v1/sk-placeholder', '/v1/%73%6b%2dplaceholder', '/v1/route%2Fsk-placeholder']) {
    const changed = structuredClone(config);
    changed.models.roles.autoreview.provider.endpoint = 'https://models.example.invalid' + pathname;
    assert.throws(() => runtime.requiredPairings(changed), /endpoint.*credential/i);
  }
  assert.doesNotThrow(() => runtime.validateModels(config));
});
test('CLI check: pair records change nothing and an all-Claude review pair is valid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-role-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    config.models = { roles: { autoreview: reviewer() } };
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const check = () => runProjectConfig(['--repo', root, '--check']);
    fs.writeFileSync(file, JSON.stringify(config));
    let result = check(); assert.equal(result.status, 0, result.stderr);
    fs.writeFileSync(file, JSON.stringify(accepted(config)));
    result = check(); assert.equal(result.status, 0, result.stderr);
    config.models.roles['code-review'] = { engine: 'claude', model: 'claude-fixture-review', effort: 'high' };
    fs.writeFileSync(file, JSON.stringify(accepted(config)));
    result = check(); assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Mono config carries no collection windows and CLI still accepts an older config with them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-delivery-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    for (const key of ['confirmationTimeoutSec', 'collectionTimeoutSec']) assert.equal(Object.hasOwn(config.orchestration.delivery, key), false);
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const check = () => runProjectConfig(['--repo', root, '--check']);
    fs.writeFileSync(file, JSON.stringify(config));
    let result = check(); assert.equal(result.status, 0, result.stderr);
    Object.assign(config.orchestration.delivery, { confirmationTimeoutSec: 5400, collectionTimeoutSec: 5400, evidenceLimitSec: 5400 });
    fs.writeFileSync(file, JSON.stringify(config));
    result = check(); assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('CLI check rejects a non-object orchestration delivery config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-delivery-shape-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const check = () => runProjectConfig(['--repo', root, '--check']);
    for (const malformed of ['invalid', []]) {
      config.orchestration.delivery = malformed;
      fs.writeFileSync(file, JSON.stringify(config));
      const result = check();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /orchestration\.delivery.*object/i);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('non-model token settings remain valid through CLI and BASE role resolution', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-model-scan-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  try {
    git('init', '-b', 'main');
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    config.orchestration.maxTokens = 512000;
    config.deliverySecrets = { tokenEnv: 'DEPLOY_TOKEN' };
    const check = () => runProjectConfig(['--repo', root, '--check']);
    for (const models of [undefined, { roles: {} }]) {
      if (models === undefined) delete config.models; else config.models = models;
      fs.writeFileSync(file, JSON.stringify(config));
      const result = check(); assert.equal(result.status, 0, result.stderr);
      const role = runtime.resolveRole('code-review', config), legacyRole = runtime.resolveRole('autoreview', config);
      git('add', '.'); git('commit', '-m', 'non-model token settings');
      const baseCfg = runtime.baseModelConfig(root, git('rev-parse', 'HEAD'));
      assert.deepEqual(runtime.resolveRole('code-review', baseCfg), role);
      assert.deepEqual(runtime.resolveRole('autoreview', baseCfg), legacyRole);
    }
    config.models = { roles: { autoreview: reviewer() } }; accepted(config);
    config.models.roles.autoreview.provider.apiKey = String(Math.random());
    fs.writeFileSync(file, JSON.stringify(config));
    const result = check(); assert.equal(result.status, 1); assert.match(result.stderr, /credential|fields/i);
    assert.throws(() => runtime.resolveRole('autoreview', config), /credential|fields/i);
    git('add', '.'); git('commit', '-m', 'invalid model credential field');
    assert.throws(() => runtime.resolveRole('worker-default', runtime.baseModelConfig(root, git('rev-parse', 'HEAD'))), /credential|fields/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-690: project-config validates orchestration.releases permission and includeSmallFixes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-releases-policy-'));
  try {
    const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    const url = 'https://linear.app/example/initiative/I-30#comment-fef16e23-af8f-4e53-9f29-9c9a7a8bee4f';
    for (const [releases, valid, pattern] of [
      [undefined, true],
      [{}, true],
      [{ permission: url }, true],
      [{ permission: url, includeSmallFixes: false }, true],
      [{ permission: url, includeSmallFixes: true }, true],
      [null, false, /orchestration\.releases must be an object/u],
      [[], false, /orchestration\.releases must be an object/u],
      [{ permission: 'not-a-url' }, false, /orchestration\.releases\.permission/u],
      [{ permission: url, includeSmallFixes: 'yes' }, false, /orchestration\.releases\.includeSmallFixes/u],
    ]) {
      const config = structuredClone(base);
      if (releases === undefined) delete config.orchestration.releases;
      else config.orchestration.releases = releases;
      fs.writeFileSync(file, JSON.stringify(config));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(releases)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, pattern);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-564 placeholder check: free text with <own id> passes; a whole generator placeholder still fails', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-placeholder-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  const qa = { mode: 'mobile', install: [], start: 'stand up --port $QA_PORT', ready: { command: 'stand ready', identity: 'run id and udid' },
    data: { source: 'synthetic', description: 'Synthetic stand data' },
    forbiddenActions: ['No real data writes', 'Stop only your own stand: pnpm mobile:stand down --run-id <own id>'] };
  const check = value => {
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(value));
    return runProjectConfig(['--repo', root, '--check']);
  };
  const free = check({ ...config, qa, workflows: { ...config.workflows, documentation: 'Write docs for <feature> in docs/' } });
  assert.equal(free.status, 0, free.stderr);
  assert.doesNotMatch(free.stderr, /placeholder/);
  for (const value of [{ ...config, qa, linearTeam: '<set team name>' }, { ...config, qa, languages: { ...config.languages, linear: ' <set language> ' } }]) {
    const result = check(value);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^- Project config contains unresolved <\.\.\.> placeholder$/m);
  }
  for (const linearTeam of ['Team, not <set team name> anymore', '<own id>']) {
    const result = check({ ...config, qa, linearTeam });
    assert.equal(result.status, 0, `${linearTeam}: ${result.stderr}`);
  }
});
test('qa recipe CLI validates modes, assigned port, copy identity, data and action restrictions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const qa = { mode: 'terminal', install: [], start: 'node scripts/verify.mjs',
      ready: { command: 'pwd && git rev-parse HEAD', identity: 'Detached copy and expected full SHA' },
      data: { source: 'local-fixtures', description: 'Local fixtures only' }, forbiddenActions: ['No external writes'] };
    const cases = [[undefined, true], [qa, true],
      [{...qa,skills:{indexFile:'evals/scenarios/index.json',hosts:['claude','codex'],perChange:false}},true],
      [{...qa,skills:{indexFile:'evals/scenarios/index.json',hosts:['codex'],perChange:'false'}},false], [{ ...qa, mode: 'web', start: 'serve --port=$QA_PORT' }, true],
      [{ ...qa, mode: 'mobile', start: 'build API_PORT=$QA_PORT' }, true],
      [{ ...qa, mode: 'macos', start: 'xcodebuild test -scheme App' }, true],
      [{ ...qa, mode: 'web', start: 'serve --port=${QA_PORT}' }, true],
      [{ ...qa, mode: 'mobile', start: 'build API_PORT=${QA_PORT}' }, true],
      [{ ...qa, mode: 'web', start: 'serve --port=$QA_PORT_OTHER' }, false],
      [{ ...qa, mode: 'web', start: 'serve --port=$QA_PORT2' }, false],
      [{ ...qa, mode: 'mobile', start: 'build API_PORT=${QA_PORT_X}' }, false],
      [{ ...qa, mode: 'mobile', start: 'xcodebuild test' }, false],
      // MONO-532: a block with switches only (or none) is valid and holds no recipe; a bad switch is not.
      [null, false], [[], false], [{}, true], [{ beforeMerge: false }, true], [{ beforeMerge: 'no' }, false], [{ mode: 'web' }, false], [{ ...qa, extra: true }, false],
      [{ ...qa, mode: 'other' }, false], [{ ...qa, mode: 'web' }, false], [{ ...qa, install: '' }, false],
      [{ ...qa, ready: { command: 'true' } }, false], [{ ...qa, forbiddenActions: [] }, false],
      [{ ...qa, data: { source: 'production', description: 'Any writes' } }, false],
      [{ ...qa, data: { source: 'qaAuth', description: 'Test login' } }, false]];
    for (const [value, valid] of cases) {
      config.qa = value;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(value)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /qa:/);
    }
    config.qa = { ...qa, data: { source: 'qaAuth', description: 'Test login' } }; config.qaAuth = 'test-account';
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
    assert.equal(runProjectConfig(['--repo', root, '--check']).status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('qa role inherits pack policy and permits compatible product override', () => {
  const route = runtime.resolveRole('qa', {});
  assert.equal(route.engine, 'claude'); assert.equal(route.model, runtime.roleDefaults(process.cwd()).qa.model); assert.equal(route.effort, 'high');
  const override = runtime.resolveRole('qa', { models: { roles: { qa: { model: 'claude-example', effort: 'medium' } } } });
  assert.equal(override.model, 'claude-example'); assert.equal(override.effort, 'medium');
  assert.throws(() => runtime.resolveRole('qa', { models: { roles: { qa: { engine: 'pi' } } } }), /unsupported engine/);
});

test('MONO-1338: engine "gpt" preserves unsupported engine/transport and hints codex across runtime and CLI checks', t => {
  assert.throws(
    () => runtime.resolveRole('stage-idea', { models: { roles: { 'stage-idea': { engine: 'gpt' } } } }),
    /stage-idea: unsupported engine\/transport.*engine: "codex"/,
  );
  // A Claude-only legacy role keeps the generic error without a misleading codex hint.
  assert.throws(
    () => runtime.resolveRole('worker-claude', { models: { roles: { 'worker-claude': { engine: 'gpt' } } } }),
    /worker-claude: unsupported engine\/transport$/,
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-engine-gpt-hint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  const base = JSON.parse(fs.readFileSync('.agents/mono.config.json', 'utf8'));
  fs.writeFileSync(path.join(root, '.agents/mono.config.json'), JSON.stringify({
    ...base,
    models: { roles: { 'stage-idea': { engine: 'gpt' } } },
  }));
  const cfgCheck = runProjectConfig(['--repo', root, '--check']);
  assert.equal(cfgCheck.status, 1);
  assert.match(cfgCheck.stderr, /stage-idea: unsupported engine\/transport.*engine: "codex"/);

  if (nativeEnv.bin) {
    const settingsCheck = spawnSync(nativeEnv.bin, ['settings', 'check', '--repo', root, '--host', 'claude-code'], {
      encoding: 'utf8',
      env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT },
    });
    assert.equal(settingsCheck.status, 0, settingsCheck.stderr);
    assert.match(settingsCheck.stdout, /stage-idea: unsupported engine\/transport.*engine: "codex"/);
  }
});

test('project config validates the Greptile choice and its mode-specific fields', async () => {
  const { validateConfig } = await import('./project-config.mjs');
  const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
  const check = greptile => {
    const failures = [];
    validateConfig({ ...base, orchestration: { ...base.orchestration, ship: { greptile } } }, failures);
    return failures.filter(message => message.includes('greptile'));
  };
  for (const value of [
    { mode: 'none' },
    { mode: 'own', audience: 'external', securityReview: 'declined' },
    { mode: 'on-demand', audience: 'internal', securityReview: 'on' },
  ]) assert.deepEqual(check(value), []);
  for (const value of [
    null, {}, { mode: 'automatic' }, { mode: 'none', audience: 'external' },
    { mode: 'none', securityReview: 'on' }, { mode: 'own' },
    { mode: 'own', audience: 'public', securityReview: 'on' },
    { mode: 'on-demand', audience: 'internal', securityReview: true },
  ]) assert.ok(check(value).length, JSON.stringify(value));
});

test('MONO-978: project config validates linearEstimates.scale without warning as unknown section', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-estimates-config-'));
  try {
    const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [linearEstimates, valid] of [
      [undefined, true], [{}, true],
      [{ scale: 'tshirt' }, true], [{ scale: 'fibonacci' }, true],
      [{ scale: 'exponential' }, true], [{ scale: 'linear' }, true],
      [null, false], [[], false], ['tshirt', false],
      [{ scale: null }, false], [{ scale: '' }, false], [{ scale: 'points' }, false],
      [{ scale: 'tshirt', extra: true }, false],
    ]) {
      const cfg = { ...base };
      if (linearEstimates === undefined) delete cfg.linearEstimates; else cfg.linearEstimates = linearEstimates;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(cfg));
      const result = runProjectConfig(['--repo', root, '--check']);
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(linearEstimates)}: ${result.stderr}`);
      if (valid) assert.doesNotMatch(result.stdout, /unknown field linearEstimates/);
      else assert.match(result.stderr, /linearEstimates:/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1266: project-config --check warns once when both config files exist and does not fail', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-dual-config-'));
  try {
    const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const nextFile = path.join(root, '.agents/mono.config.json');
    const oldFile = path.join(root, '.agents/mono-workflow.config.json');
    fs.writeFileSync(nextFile, JSON.stringify(base));
    fs.writeFileSync(oldFile, JSON.stringify({ ...base, projectName: 'Ignored Old' }));
    const both = runProjectConfig(['--repo', root, '--check']);
    assert.equal(both.status, 0, both.stderr);
    const hits = both.stdout.split('\n').filter(line => line.includes('.agents/mono.config.json') && line.includes('.agents/mono-workflow.config.json'));
    assert.equal(hits.length, 1, both.stdout);
    assert.match(hits[0], /не читается/);

    fs.rmSync(oldFile);
    const onlyNew = runProjectConfig(['--repo', root, '--check']);
    assert.equal(onlyNew.status, 0, onlyNew.stderr);
    assert.doesNotMatch(onlyNew.stdout, /оба файла настроек/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1483: legacy Capy config keys are accepted and have no effect on effective settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-legacy-capy-config-'));
  try {
    const base = {
      schemaVersion: 1,
      projectName: 'Fixture',
      linearTeam: 'Fixture',
      languages: { linear: 'Russian', repo: 'English' },
      orchestration: { delivery: { autoMerge: true } },
    };
    const withLegacy = {
      ...base,
      capy: { captain: 'jam_01example', enabled: true },
      place: 'capy',
      orchestration: { ...base.orchestration, capy: { chat: 'jam_01example' }, place: 'capy' },
    };
    fs.mkdirSync(path.join(root, '.agents'));
    const configPath = path.join(root, '.agents/mono.config.json');

    fs.writeFileSync(configPath, JSON.stringify(base));
    const baseline = readSettings({ file: configPath });
    assert.deepEqual(baseline.errors, []);

    fs.writeFileSync(configPath, JSON.stringify(withLegacy));
    const checked = runProjectConfig(['--repo', root, '--check']);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /check passed/);

    const loaded = readSettings({ file: configPath });
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(loaded.effective, baseline.effective);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('project-config --write, vendored skill rejection, and field checks', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-workflow-project-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const runCfg = (...args) => runProjectConfig(args);

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Fixture Project\n');
  assert.equal(runCfg('--repo', repo, '--project-name', 'Fixture', '--write', '--check').status, 0);
  const configPath = path.join(repo, '.agents', 'mono.config.json');
  assert.ok(fs.existsSync(configPath));
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.projectName, 'Fixture');
  assert.equal(config.linearTeam, 'Fixture');

  for (const lane of [{ enabled: true, ownerPrincipal: 'user_abc123' }, { enabled: true }, { enabled: false }, { enabled: 'false' }, { enabled: true, ownerPrincipal: '  ' }]) {
    config.issueOnlyLane = lane;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const res = runCfg('--repo', repo, '--check');
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /issueOnlyLane/);
  }
  delete config.issueOnlyLane;

  config.workflows = { qa: 'gstack qa-only' };
  config.qaAuth = 'cookie-import';
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  assert.equal(runCfg('--repo', repo, '--check').status, 0);

  config.qaAuth = 'shared-password';
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const badQaAuth = runCfg('--repo', repo, '--check');
  assert.equal(badQaAuth.status, 1);
  assert.match(badQaAuth.stderr, /qaAuth/);

  config.qaAuth = 'owner-session';
  config.orchestration = { ...(config.orchestration || {}), workerAudience: 'gpt-5' };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const badAudience = runCfg('--repo', repo, '--check');
  assert.equal(badAudience.status, 1);
  assert.match(badAudience.stderr, /workerAudience/);

  config.orchestration.workerAudience = 'claude-5';
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  assert.equal(runCfg('--repo', repo, '--check').status, 0);
  delete config.orchestration.workerAudience;

  config.workflows.qa = 42;
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const badQaWorkflow = runCfg('--repo', repo, '--check');
  assert.equal(badQaWorkflow.status, 1);
  assert.match(badQaWorkflow.stderr, /workflows\.qa/);

  delete config.workflows.qa;
  delete config.qaAuth;
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  assert.equal(runCfg('--repo', repo, '--check').status, 0);

  fs.mkdirSync(path.join(repo, '.agents', 'skills', 'mono-idea'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'mono-idea', 'SKILL.md'), 'legacy\n');
  const vendored = runCfg('--repo', repo, '--check');
  assert.equal(vendored.status, 1);
  assert.match(vendored.stderr, /Legacy Mono workflow project install file must be removed/);
});

test('MONO-1547: native mono project-config parity for --write, --print, --show redirect, legacy filename, and errors', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pc-parity-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const runNat = (args) => spawnSync(nativeEnv.bin, ['project-config', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT },
  });

  // 0. Verify bin/mono launcher itself invokes project-config cleanly when running locally
  if (nativeEnv.launcher) {
    const viaLauncher = spawnSync(nativeEnv.launcher, ['project-config', '--repo', REPO_ROOT, '--check'], { encoding: 'utf8' });
    assert.equal(viaLauncher.status, 0, viaLauncher.stderr);
    assert.equal(viaLauncher.stdout, `Mono workflow project config check passed for ${REPO_ROOT}\n`);
  }

  // 1. New product with titleized basename and explicit --consumer-name: byte-for-byte parity
  const fresh = path.join(scratch, 'my-cool_product');
  fs.mkdirSync(fresh);
  const wroteFresh = runProjectConfig(['--repo', fresh, '--write', '--check']);
  assert.equal(wroteFresh.status, 0, wroteFresh.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fresh, '.agents/mono.config.json'), 'utf8')).projectName, 'My Cool Product');

  const named = path.join(scratch, 'named');
  fs.mkdirSync(named);
  assert.equal(runProjectConfig(['--repo', named, '--consumer-name', 'Custom App', '--write']).status, 0);

  // 2. Existing config with legacy filename, numbers to normalize, and duplicate keys: byte-for-byte parity
  const legacy = path.join(scratch, 'legacy');
  fs.mkdirSync(path.join(legacy, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(legacy, '.agents/mono-workflow.config.json'),
    '{"schemaVersion":1.0,"projectName":"Old","projectName":"Keep","linearTeam":"T","languages":{"linear":"Russian","repo":"English"},"extra":{"n":1e+2,"z":-0.0,"emptyArr":[],"emptyObj":{}}}\n',
  );
  assert.equal(runProjectConfig(['--repo', legacy, '--write']).status, 0);

  // 3. --print stdout matches Node byte-for-byte; native stderr redirects to `mono settings show`
  const nodePrint = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', fresh, '--print'], { encoding: 'utf8' });
  const natPrint = runNat(['--repo', fresh, '--print']);
  assert.equal(natPrint.status, 0, natPrint.stderr);
  assert.equal(natPrint.stdout, nodePrint.stdout);
  assert.equal(natPrint.stderr, `Effective settings with sources: mono settings show --repo ${fresh}\n`);

  // 4. --help exits 0 and points to `mono settings show`; --show exits 2 and points to `mono settings show`
  const help = runNat(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: mono project-config/);
  assert.match(help.stdout, /mono settings show/);

  const show = runNat(['--repo', fresh, '--show']);
  assert.equal(show.status, 2);
  assert.match(show.stderr, /Unknown argument: --show/);
  assert.match(show.stderr, /mono settings show/);

  // 5. Missing repo, missing config, broken JSON, non-object choices, unsafe choices key
  assert.equal(runProjectConfig(['--repo', path.join(scratch, 'absent'), '--check']).status, 1);
  const emptyRepo = path.join(scratch, 'empty-repo');
  fs.mkdirSync(emptyRepo);
  assert.equal(runProjectConfig(['--repo', emptyRepo, '--check']).status, 1);

  const brokenRepo = path.join(scratch, 'broken-json');
  fs.mkdirSync(path.join(brokenRepo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(brokenRepo, '.agents/mono.config.json'), '{broken');
  const natBroken = runNat(['--repo', brokenRepo, '--check']);
  assert.equal(natBroken.status, 1);
  assert.match(natBroken.stderr, /Project config is not valid JSON: \.agents\/mono\.config\.json/);

  const badChoicesRepo = path.join(scratch, 'bad-choices');
  fs.mkdirSync(path.join(badChoicesRepo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(badChoicesRepo, '.agents/mono.config.json'), fs.readFileSync(path.join(fresh, '.agents/mono.config.json')));
  fs.writeFileSync(path.join(badChoicesRepo, '.agents/mono.choices.json'), '[]');
  assert.equal(runProjectConfig(['--repo', badChoicesRepo, '--check']).status, 1);
  fs.writeFileSync(path.join(badChoicesRepo, '.agents/mono.choices.json'), '{"__proto__":{"x":1}}');
  assert.equal(runProjectConfig(['--repo', badChoicesRepo, '--check']).status, 1);

  // 6. --write preserves symlinks, file mode (0600, 0664), and refuses read-only (0444) files like Node
  const baseCfgText = '{"schemaVersion":1,"projectName":"P","linearTeam":"T","languages":{"linear":"Russian","repo":"English"}}\n';
  for (const mode of [0o600, 0o664]) {
    const nRepo = path.join(scratch, `mode-n-${mode.toString(8)}`);
    const bRepo = path.join(scratch, `mode-b-${mode.toString(8)}`);
    for (const r of [nRepo, bRepo]) {
      fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
      const f = path.join(r, '.agents/mono.config.json');
      fs.writeFileSync(f, baseCfgText);
      fs.chmodSync(f, mode);
    }
    const nRes = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', nRepo, '--write'], { encoding: 'utf8' });
    const bRes = runNat(['--repo', bRepo, '--write']);
    assert.equal(bRes.status, nRes.status, bRes.stderr);
    assert.equal(bRes.stdout.replaceAll(bRepo, nRepo), nRes.stdout);
    assert.equal(fs.statSync(path.join(bRepo, '.agents/mono.config.json')).mode & 0o777, mode);
    assert.deepEqual(
      fs.readFileSync(path.join(bRepo, '.agents/mono.config.json')),
      fs.readFileSync(path.join(nRepo, '.agents/mono.config.json')),
    );
  }

  // Symlink target with 0600 mode stays a symlink and target keeps mode + content
  const symN = path.join(scratch, 'sym-n');
  const symB = path.join(scratch, 'sym-b');
  for (const r of [symN, symB]) {
    fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
    const target = path.join(r, 'real-config.json');
    fs.writeFileSync(target, baseCfgText);
    fs.chmodSync(target, 0o600);
    fs.symlinkSync('../real-config.json', path.join(r, '.agents/mono.config.json'));
  }
  const symNRes = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', symN, '--write'], { encoding: 'utf8' });
  const symBRes = runNat(['--repo', symB, '--write']);
  assert.equal(symBRes.status, symNRes.status, symBRes.stderr);
  assert.equal(symBRes.stdout.replaceAll(symB, symN), symNRes.stdout);
  assert.equal(fs.lstatSync(path.join(symB, '.agents/mono.config.json')).isSymbolicLink(), true);
  assert.equal(fs.statSync(path.join(symB, 'real-config.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(path.join(symB, 'real-config.json')), fs.readFileSync(path.join(symN, 'real-config.json')));

  // Symlinked .agents dir (product/.agents -> shared/.agents) + relative file symlink (../settings.json):
  // writes shared/settings.json and never touches product/settings.json (both existing and dangling target).
  for (const existingTarget of [true, false]) {
    const dsN = path.join(scratch, `dirsym-n-${existingTarget ? 'exist' : 'dangling'}`);
    const dsB = path.join(scratch, `dirsym-b-${existingTarget ? 'exist' : 'dangling'}`);
    for (const root of [dsN, dsB]) {
      const prod = path.join(root, 'product');
      const sharedAgents = path.join(root, 'shared/.agents');
      fs.mkdirSync(prod, { recursive: true });
      fs.mkdirSync(sharedAgents, { recursive: true });
      fs.writeFileSync(path.join(prod, 'settings.json'), 'DO_NOT_TOUCH\n');
      if (existingTarget) fs.writeFileSync(path.join(root, 'shared/settings.json'), baseCfgText);
      fs.symlinkSync('../settings.json', path.join(sharedAgents, 'mono.config.json'));
      fs.symlinkSync('../shared/.agents', path.join(prod, '.agents'));
    }
    const nRes = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', path.join(dsN, 'product'), '--project-name', 'Shared', '--write'], { encoding: 'utf8' });
    const bRes = runNat(['--repo', path.join(dsB, 'product'), '--project-name', 'Shared', '--write']);
    assert.equal(bRes.status, nRes.status, bRes.stderr);
    assert.equal(bRes.stdout.replaceAll(dsB, dsN), nRes.stdout);
    assert.equal(fs.readFileSync(path.join(dsB, 'product/settings.json'), 'utf8'), 'DO_NOT_TOUCH\n');
    assert.equal(fs.readFileSync(path.join(dsN, 'product/settings.json'), 'utf8'), 'DO_NOT_TOUCH\n');
    assert.deepEqual(fs.readFileSync(path.join(dsB, 'shared/settings.json')), fs.readFileSync(path.join(dsN, 'shared/settings.json')));
    assert.equal(fs.lstatSync(path.join(dsB, 'product/.agents')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(dsB, 'shared/.agents/mono.config.json')).isSymbolicLink(), true);
  }

  // Hard link: --write updates the shared inode in place (both links keep same inode and new content)
  const hlN = path.join(scratch, 'hardlink-n');
  const hlB = path.join(scratch, 'hardlink-b');
  for (const r of [hlN, hlB]) {
    fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
    const cfg = path.join(r, '.agents/mono.config.json');
    fs.writeFileSync(cfg, baseCfgText);
    fs.chmodSync(cfg, 0o600);
    fs.linkSync(cfg, path.join(r, 'hard-peer.json'));
  }
  const hlInoBefore = fs.statSync(path.join(hlB, '.agents/mono.config.json')).ino;
  const nHl = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', hlN, '--write'], { encoding: 'utf8' });
  const bHl = runNat(['--repo', hlB, '--write']);
  assert.equal(bHl.status, nHl.status, bHl.stderr);
  assert.equal(bHl.stdout.replaceAll(hlB, hlN), nHl.stdout);
  assert.equal(fs.statSync(path.join(hlB, '.agents/mono.config.json')).ino, hlInoBefore);
  assert.equal(fs.statSync(path.join(hlB, 'hard-peer.json')).ino, hlInoBefore);
  assert.equal(fs.statSync(path.join(hlB, 'hard-peer.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(path.join(hlB, 'hard-peer.json')), fs.readFileSync(path.join(hlN, 'hard-peer.json')));

  // Read-only (0444) file and symlink to 0444 target fail with exit 1 (skip when running as root)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    for (const kind of ['regular', 'symlink']) {
      const roN = path.join(scratch, `ro-n-${kind}`);
      const roB = path.join(scratch, `ro-b-${kind}`);
      for (const r of [roN, roB]) {
        fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
        const real = kind === 'symlink' ? path.join(r, 'ro-target.json') : path.join(r, '.agents/mono.config.json');
        fs.writeFileSync(real, baseCfgText);
        fs.chmodSync(real, 0o444);
        if (kind === 'symlink') fs.symlinkSync('../ro-target.json', path.join(r, '.agents/mono.config.json'));
      }
      t.after(() => {
        for (const r of [roN, roB]) {
          const p = kind === 'symlink' ? path.join(r, 'ro-target.json') : path.join(r, '.agents/mono.config.json');
          if (fs.existsSync(p)) fs.chmodSync(p, 0o644);
        }
      });
      const nRo = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', roN, '--write'], { encoding: 'utf8' });
      const bRo = runNat(['--repo', roB, '--write']);
      assert.equal(nRo.status, 1);
      assert.equal(bRo.status, 1, `${kind} 0444 must exit 1`);
      assert.equal(bRo.stdout, '');
      assert.ok(bRo.stderr.trim().length > 0);
      if (kind === 'symlink') assert.equal(fs.lstatSync(path.join(roB, '.agents/mono.config.json')).isSymbolicLink(), true);
      const checkFile = kind === 'symlink' ? path.join(roB, 'ro-target.json') : path.join(roB, '.agents/mono.config.json');
      assert.equal(fs.readFileSync(checkFile, 'utf8'), baseCfgText);
    }
  }

  // 7. JS whitespace (NBSP, ideographic space, BOM) rejected in blank fields and trimmed for placeholders
  const wsRepo = path.join(scratch, 'js-whitespace');
  fs.mkdirSync(path.join(wsRepo, '.agents'), { recursive: true });
  for (const cfg of [
    { schemaVersion: 1, projectName: '\u00A0', linearTeam: '\u3000', languages: { linear: 'Russian', repo: '\uFEFF' }, artifactRoots: ['\u00A0'], workflows: { qa: '\u00A0' } },
    { schemaVersion: 1, projectName: 'P', linearTeam: '\u00A0<set team name>\u00A0', languages: { linear: 'Russian', repo: 'English' } },
    { schemaVersion: 1, projectName: 'P', linearTeam: 'T', languages: { linear: 'Russian', repo: 'English' }, landing: { serialPaths: ['\u00A0'] } },
  ]) {
    fs.writeFileSync(path.join(wsRepo, '.agents/mono.config.json'), JSON.stringify(cfg));
    assert.equal(runProjectConfig(['--repo', wsRepo, '--check']).status, 1);
  }

  // 8. Lossy UTF-8 bytes in mono.config.json and mono.choices.json match Node for --check, --print, --write
  const utf8Repo = path.join(scratch, 'lossy-utf8');
  fs.mkdirSync(path.join(utf8Repo, '.agents'), { recursive: true });
  const rawMain = Buffer.concat([
    Buffer.from('{"schemaVersion":1,"projectName":"a'),
    Buffer.from([0xff]),
    Buffer.from('b","linearTeam":"T","languages":{"linear":"Russian","repo":"English"}}\n'),
  ]);
  const rawChoices = Buffer.concat([
    Buffer.from('{"design":{"parts":{"web":{"path":"dir/'),
    Buffer.from([0xfe]),
    Buffer.from('"}}}}\n'),
  ]);
  fs.writeFileSync(path.join(utf8Repo, '.agents/mono.config.json'), rawMain);
  fs.writeFileSync(path.join(utf8Repo, '.agents/mono.choices.json'), rawChoices);
  assert.equal(runProjectConfig(['--repo', utf8Repo, '--check']).status, 0);
  const nPrintU = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', utf8Repo, '--print'], { encoding: 'utf8' });
  const bPrintU = runNat(['--repo', utf8Repo, '--print']);
  assert.equal(bPrintU.status, nPrintU.status, bPrintU.stderr);
  assert.equal(bPrintU.stdout, nPrintU.stdout);
  assert.equal(runProjectConfig(['--repo', utf8Repo, '--write']).status, 0);

  // 9. serialPaths checks all paths before reporting duplicates
  const spRepo = path.join(scratch, 'serial-paths-order');
  fs.mkdirSync(path.join(spRepo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(spRepo, '.agents/mono.config.json'), JSON.stringify({
    schemaVersion: 1, projectName: 'P', linearTeam: 'T', languages: { linear: 'Russian', repo: 'English' },
    landing: { serialPaths: ['CHANGELOG.md', 'CHANGELOG.md', '../escape'] },
  }));
  const spRes = runProjectConfig(['--repo', spRepo, '--check']);
  assert.equal(spRes.status, 1);
  assert.match(spRes.stderr, /serialPaths entry must be a repository-relative path|has invalid path segments/);

  // 10. Integer key ordering (0, 1, 2, 10, web, 01) matches JS JSON.stringify on --write and --print
  const keyRepo = path.join(scratch, 'int-keys');
  fs.mkdirSync(path.join(keyRepo, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(keyRepo, '.agents/mono.config.json'),
    '{"schemaVersion":1,"projectName":"P","linearTeam":"T","languages":{"linear":"Russian","repo":"English"},"extra":{"web":1,"2":2,"10":3,"1":4,"01":5,"0":6}}\n',
  );
  const nPrintK = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', keyRepo, '--print'], { encoding: 'utf8' });
  const bPrintK = runNat(['--repo', keyRepo, '--print']);
  assert.equal(bPrintK.status, 0, bPrintK.stderr);
  assert.equal(bPrintK.stdout, nPrintK.stdout);
  assert.equal(runProjectConfig(['--repo', keyRepo, '--write']).status, 0);

  // 11. CLI parity for the 5 in-process test families (models schema, pairingAccepted, credential endpoints, qa role, greptile)
  const extraRepo = path.join(scratch, 'five-extra');
  fs.mkdirSync(path.join(extraRepo, '.agents'), { recursive: true });
  const baseObj = JSON.parse(fs.readFileSync('.agents/mono.config.json', 'utf8'));
  for (const [override, expectStatus] of [
    [{ models: { roles: { unknown: reviewer() } } }, 1],
    [{ models: { roles: { orchestrator: reviewer() } } }, 1],
    [{ models: { roles: {}, apiKey: 'forbidden-field' } }, 1],
    [{ models: { roles: { autoreview: { ...reviewer(), provider: { ...reviewer().provider, endpoint: 'https://models.example.invalid/v1/sk-placeholder' } } } } }, 1],
    [{ models: { roles: { qa: { model: 'claude-example', effort: 'medium' } } } }, 0],
    [{ models: { roles: { qa: { engine: 'pi' } } } }, 1],
    [{ orchestration: { ...baseObj.orchestration, ship: { greptile: { mode: 'none' } } } }, 0],
    [{ orchestration: { ...baseObj.orchestration, ship: { greptile: { mode: 'own', audience: 'external', securityReview: 'declined' } } } }, 0],
    [{ orchestration: { ...baseObj.orchestration, ship: { greptile: { mode: 'none', audience: 'external' } } } }, 1],
    [{ orchestration: { ...baseObj.orchestration, ship: { greptile: { mode: 'own' } } } }, 1],
  ]) {
    fs.writeFileSync(path.join(extraRepo, '.agents/mono.config.json'), JSON.stringify({ ...baseObj, ...override }));
    assert.equal(runProjectConfig(['--repo', extraRepo, '--check']).status, expectStatus);
  }
});
