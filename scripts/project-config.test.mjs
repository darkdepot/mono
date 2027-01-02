import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as runtime from './runtime.mjs';
import { readSettings } from './settings.mjs';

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
    const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    assert.equal(result.status, reason ? 1 : 0, `${JSON.stringify(mcpServers)}: ${result.stderr}`);
    if (reason) assert.match(result.stderr, reason);
  }
  config.orchestration.codex.mcpServers = { allow: 'ignored' };
  config.orchestration.tools = { allow: [{ name: 'docs', url: 'https://docs.example/mcp' }] };
  fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
  const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
  const check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
  const show = () => spawnSync(process.execPath, ['scripts/settings-show.mjs', '--repo', repo, '--json'], { encoding: 'utf8' });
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    return spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
      assert.equal(result.status, 0, `${JSON.stringify(prerequisites)}: ${result.stderr}`);
      const warned = result.stdout.split('\n').filter(line => line === 'Warning: prerequisites.autoreviewHelper is deprecated');
      assert.equal(warned.length, prerequisites && Object.hasOwn(prerequisites, 'autoreviewHelper') ? 1 : 0, result.stdout);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('ideaGate validates optional cutoff and four custom heading names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [ideaGate, valid] of [
      [undefined, true], [{}, true], [{ since: '2026-10-17' }, true],
      [{ headings: { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' } }, true],
      [null, false], [[], false], [{ unknown: true }, false], [{ since: null }, false],
      [{ since: '2026-02-30' }, false], [{ since: '2026-10-17T00:00:00Z' }, false],
      [{ headings: ['A', 'B', 'C', 'D'] }, false], [{ headings: { what: 'A' } }, false],
      [{ headings: 'ru' }, false],
      ...[' A', 'A ', '', ' ', '\tA', 'A\t'].map(what => [{ headings: { what, why: 'B', outcome: 'C', unknowns: 'D' } }, false]),
      [{ headings: { what: 'A', why: 'A', outcome: 'C', unknowns: 'D' } }, false],
      [{ headings: { what: 'A\nB', why: 'B', outcome: 'C', unknowns: 'D' } }, false],
    ]) {
      config.ideaGate = ideaGate;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(ideaGate)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /ideaGate/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('researchGate validates an optional UTC date without accepting null or unknown fields', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-research-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [researchGate, valid] of [
      [undefined, true], [{}, true], [{ since: '2026-10-17' }, true], [{ since: '2028-02-29' }, true],
      [null, false], [[], false], [{ unknown: true }, false], [{ since: null }, false],
      [{ since: '2026-02-30' }, false], [{ since: '2026-10-17T00:00:00Z' }, false], [{ since: 2026 }, false],
    ]) {
      config.researchGate = researchGate;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(researchGate)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /researchGate/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('discoveryGate validates an optional UTC date without accepting null or unknown fields', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-discovery-config-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    for (const [discoveryGate, valid] of [
      [undefined, true], [{}, true], [{ since: '2026-10-17' }, true], [{ since: '2028-02-29' }, true],
      [null, false], [[], false], [{ unknown: true }, false], [{ headings: { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' } }, false], [{ since: null }, false],
      [{ since: '2026-02-30' }, false], [{ since: '2026-10-17T00:00:00Z' }, false], [{ since: 2026 }, false],
    ]) {
      config.discoveryGate = discoveryGate;
      fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(discoveryGate)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /discoveryGate/);
      if (discoveryGate && Object.hasOwn(discoveryGate, "since") && !valid) assert.match(result.stderr, /bad-since/);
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
      return spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
  effortByRisk: Object.fromEntries(risks.map(risk => [risk, engine === 'kimi' ? 'on' : 'high'])),
  provider: { id: engine === 'pi' ? 'openai' : 'example', endpoint: 'https://models.example.invalid/v1', credentialEnv: 'REVIEW_CREDENTIAL' } });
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
  for (const engine of ['claude', 'kimi', 'pi', 'codex'])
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
    return spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    for (const models of [undefined, { roles: {} }]) {
      if (models === undefined) delete config.models; else config.models = models;
      fs.writeFileSync(file, JSON.stringify(config));
      const result = check(); assert.equal(result.status, 0, result.stderr);
      const role = runtime.resolveRole('code-review', config), legacyRole = runtime.resolveRole('autoreview', config);
      git('add', '.'); git('commit', '-m', 'non-model token settings');
      const pins = runtime.resolveModelRoutes(root, git('rev-parse', 'HEAD'), 'worker-default');
      assert.deepEqual(pins.roles['code-review'], role);
      assert.deepEqual(runtime.resolveModelRoutes(root, git('rev-parse', 'HEAD'), 'worker-default', { legacyReviewer: true }).roles.autoreview, legacyRole);
    }
    config.models = { roles: { autoreview: reviewer() } }; accepted(config);
    config.models.roles.autoreview.provider.apiKey = String(Math.random());
    fs.writeFileSync(file, JSON.stringify(config));
    const result = check(); assert.equal(result.status, 1); assert.match(result.stderr, /credential|fields/i);
    assert.throws(() => runtime.resolveRole('autoreview', config), /credential|fields/i);
    git('add', '.'); git('commit', '-m', 'invalid model credential field');
    assert.throws(() => runtime.resolveModelRoutes(root, git('rev-parse', 'HEAD'), 'worker-default'), /credential|fields/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('preapply mandate CLI accepts absent/empty/comment URL and rejects malformed policy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-preapply-policy-'));
  try {
    const config = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const file = path.join(root, '.agents/mono-workflow.config.json');
    for (const [preapply, valid] of [[undefined, true], [{}, true], [{mandate: ''}, true], [{mandate: 'https://linear.app/example/project/ae12#comment-owner'}, true],
      [[], false], [null, false], [{mandate: 4}, false], [{mandate: 'not a URL'}, false]]) {
      config.orchestration.preapply = preapply;
      fs.writeFileSync(file, JSON.stringify(config));
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], {encoding: 'utf8'});
      assert.equal(result.status, valid ? 0 : 1, result.stderr);
      if (!valid) assert.match(result.stderr, /preapply\.mandate/u);
    }
  } finally { fs.rmSync(root, {recursive:true, force:true}); }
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    return spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
      assert.equal(result.status, valid ? 0 : 1, `${JSON.stringify(value)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /qa:/);
    }
    config.qa = { ...qa, data: { source: 'qaAuth', description: 'Test login' } }; config.qaAuth = 'test-account';
    fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify(config));
    assert.equal(spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check']).status, 0);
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
  const cfgCheck = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
  assert.equal(cfgCheck.status, 1);
  assert.match(cfgCheck.stderr, /stage-idea: unsupported engine\/transport.*engine: "codex"/);

  const settingsCheck = spawnSync(process.execPath, ['scripts/settings-check.mjs', '--repo', root, '--host', 'claude-code'], { encoding: 'utf8' });
  assert.equal(settingsCheck.status, 0, settingsCheck.stderr);
  assert.match(settingsCheck.stdout, /stage-idea: unsupported engine\/transport.*engine: "codex"/);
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
      const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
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
    const both = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    assert.equal(both.status, 0, both.stderr);
    const hits = both.stdout.split('\n').filter(line => line.includes('.agents/mono.config.json') && line.includes('.agents/mono-workflow.config.json'));
    assert.equal(hits.length, 1, both.stdout);
    assert.match(hits[0], /не читается/);

    fs.rmSync(oldFile);
    const onlyNew = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    assert.equal(onlyNew.status, 0, onlyNew.stderr);
    assert.doesNotMatch(onlyNew.stdout, /оба файла настроек/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1441: ideaGate.headings accepts 3-6 headings with optional scope/unknowns and preserves 4-key configs colliding with defaults', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-scope-config-'));
  try {
    const base = JSON.parse(fs.readFileSync('.agents/mono.config.json'));
    fs.mkdirSync(path.join(root, '.agents'));
    const check = (linear, headings) => {
      fs.writeFileSync(path.join(root, '.agents/mono.config.json'), JSON.stringify({
        ...base, languages: { ...base.languages, linear }, ideaGate: { headings },
      }));
      return spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    };
    for (const [linear, headings, valid] of [
      ['Russian', { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' }, true],
      ['Russian', { what: 'A', why: 'B', outcome: 'C' }, true],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', inScope: 'E', outOfScope: 'F' }, true],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', inScope: 'E', outOfScope: 'F', unknowns: 'D' }, true],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', inScope: 'E' }, true],
      ['English', { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' }, true],
      ['English', { what: 'Что входит', why: 'B', outcome: 'C', unknowns: 'D' }, true],
      ['Russian', { what: 'Что входит', why: 'B', outcome: 'C', unknowns: 'D' }, true],
      ['English', { what: 'In scope', why: 'B', outcome: 'C', unknowns: 'D' }, true],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', inScope: '' }, false],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', inScope: ' E' }, false],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', outOfScope: 'A' }, false],
      ['Russian', { what: 'A', why: 'B', outcome: 'C', extra: 'X' }, false],
    ]) {
      const result = check(linear, headings);
      assert.equal(result.status, valid ? 0 : 1, `${linear} ${JSON.stringify(headings)}: ${result.stderr}`);
      if (!valid) assert.match(result.stderr, /ideaGate/);
    }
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
    const checked = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', root, '--check'], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /check passed/);

    const loaded = readSettings({ file: configPath });
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(loaded.effective, baseline.effective);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('legacy markdown/JSON config migration, --clean, vendored skill rejection, and field checks', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-workflow-project-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const runCfg = (...args) => spawnSync(process.execPath, ['scripts/project-config.mjs', ...args], { encoding: 'utf8' });

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Fixture Project\n');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.agents', 'linear-workflow.config.md'),
    `# Linear Workflow Consumer Config

- Consumer: Fixture
- Linear team: Fixture
- Linear-facing Project, PRD, Tech Spec, Issue, and comment language: Russian
- Repo docs and code comments language: English
- Autoreview helper: Required installed \`autoreview\` skill/helper in the agent runtime.
- Artifact roots: docs/discovery, docs/reviews
- Implementation workflow: compound-engineering:ce-work
- Ship workflow: gstack ship
- Documentation workflow: None
- Review feedback workflow: compound-engineering:ce-resolve-pr-feedback
- Deploy workflow: legacy deploy command
`,
  );
  fs.mkdirSync(path.join(repo, '.agents', 'skills', 'linear-review'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'linear-review', 'SKILL.md'), 'legacy\n');
  fs.mkdirSync(path.join(repo, '.claude', 'skills', 'linear-review'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'skills', 'linear-review', 'SKILL.md'), 'legacy\n');
  fs.writeFileSync(path.join(repo, '.agents', 'linear-workflow-check.mjs'), 'legacy\n');
  fs.writeFileSync(path.join(repo, '.agents', 'linear-workflow.lock.json'), '{}\n');
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github', 'workflows', 'update-linear-workflow.yml'), 'legacy\n');
  fs.writeFileSync(path.join(repo, '.github', 'workflows', 'update-linear-agent-workflow.yml'), 'legacy\n');

  assert.equal(runCfg('--repo', repo, '--write', '--clean').status, 0);
  const configPath = path.join(repo, '.agents', 'mono.config.json');
  assert.ok(fs.existsSync(configPath));
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.projectName, 'Fixture');
  assert.equal(config.linearTeam, 'Fixture');
  assert.deepEqual(config.artifactRoots, ['docs/discovery', 'docs/reviews']);
  assert.equal(config.workflows.ship, 'gstack ship');
  assert.equal(config.workflows.deploy, 'legacy deploy command');

  for (const removed of [
    '.agents/linear-workflow.config.md',
    '.agents/linear-workflow-check.mjs',
    '.agents/linear-workflow.lock.json',
    '.agents/skills/linear-review',
    '.claude/skills/linear-review',
    '.github/workflows/update-linear-workflow.yml',
    '.github/workflows/update-linear-agent-workflow.yml',
  ]) {
    assert.equal(fs.existsSync(path.join(repo, removed)), false, `${removed} must be cleaned`);
  }

  for (const lane of [{ enabled: true, ownerPrincipal: 'user_abc123' }, { enabled: true }, { enabled: false }, { enabled: 'false' }, { enabled: true, ownerPrincipal: '  ' }]) {
    config.issueOnlyLane = lane;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const res = runCfg('--repo', repo, '--check');
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /issueOnlyLane/);
  }
  delete config.issueOnlyLane;

  config.workflows.qa = 'gstack qa-only';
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
  assert.equal(runCfg('--repo', repo, '--clean', '--check').status, 0);

  const jsonMigrationRepo = path.join(repo, 'previous-json-project');
  fs.mkdirSync(path.join(jsonMigrationRepo, '.agents'), { recursive: true });
  const previousJsonConfig = {
    schemaVersion: 1,
    projectName: 'Previous JSON Fixture',
    linearTeam: 'Mono',
    languages: { linear: 'Russian', repo: 'English' },
    artifactRoots: ['plans'],
    workflows: { implementation: null, ship: 'gstack ship', documentation: null, reviewFeedback: null, deploy: 'legacy deploy command' },
    prerequisites: { autoreviewHelper: true },
    deployApproval: 'risky-only',
  };
  fs.writeFileSync(
    path.join(jsonMigrationRepo, '.agents', 'linear-workflow.config.json'),
    `${JSON.stringify(previousJsonConfig, null, 2)}\n`,
  );
  const refuseCleanOnly = runCfg('--repo', jsonMigrationRepo, '--clean', '--check');
  assert.equal(refuseCleanOnly.status, 1);
  assert.match(refuseCleanOnly.stderr, /Refusing to clean the only project config/);
  assert.ok(fs.existsSync(path.join(jsonMigrationRepo, '.agents', 'linear-workflow.config.json')));
  assert.equal(runCfg('--repo', jsonMigrationRepo, '--write', '--clean', '--check').status, 0);
  const migrated = JSON.parse(fs.readFileSync(path.join(jsonMigrationRepo, '.agents', 'mono.config.json'), 'utf8'));
  assert.equal(migrated.projectName, previousJsonConfig.projectName);
  assert.equal(fs.existsSync(path.join(jsonMigrationRepo, '.agents', 'linear-workflow.config.json')), false);
});
