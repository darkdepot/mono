import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DELIVERY_SKILLS, DEPLOY_READ_BUDGET_MAX_BYTES, READ_BUDGET_MAX_BYTES } from './read-budget.mjs';
import { checkPlugin } from './validate-plugin.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const READ_BUDGET_SCRIPT = path.join(REPO_ROOT, 'scripts/read-budget.mjs');
const VALIDATE_PLUGIN_SCRIPT = path.join(REPO_ROOT, 'scripts/validate-plugin.mjs');

function findBlood() {
  const candidates = ['blood', process.env.HOME ? path.join(process.env.HOME, '.blood/bin/blood') : null].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

let tempBuildDir = null;
function resolveNativeBin() {
  if (process.env.MONO_BIN) {
    assert.ok(fs.existsSync(process.env.MONO_BIN), `MONO_BIN does not exist: ${process.env.MONO_BIN}`);
    return { bin: process.env.MONO_BIN, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) return { bin: null, skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native parity comparison skipped' };
  tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-parity-bin-'));
  const out = path.join(tempBuildDir, 'mono');
  const build = spawnSync(blood, ['build', '--release', '--opt', '3', 'mono_cli.main', '-o', out], {
    cwd: path.join(REPO_ROOT, 'native'),
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, `blood build failed:\n${build.stdout}\n${build.stderr}`);
  return { bin: out, skipReason: null };
}

const nativeEnv = resolveNativeBin();
after(() => { if (tempBuildDir) fs.rmSync(tempBuildDir, { recursive: true, force: true }); });

const run = (cmd, args) => spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const write = (root, rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

function assertReadBudgetParity(args, root = REPO_ROOT) {
  const nodeRes = run(process.execPath, [READ_BUDGET_SCRIPT, '--root', root, ...args]);
  const binRes = run(nativeEnv.bin, ['read-budget', '--root', root, ...args]);
  assert.equal(binRes.status, nodeRes.status, `exit mismatch for ${args.join(' ')}\nnode stderr: ${nodeRes.stderr}\nnative stderr: ${binRes.stderr}`);
  assert.equal(binRes.stdout, nodeRes.stdout, `stdout mismatch for ${args.join(' ')}`);
  assert.equal(binRes.stderr, nodeRes.stderr, `stderr mismatch for ${args.join(' ')}`);
  return { nodeRes, binRes };
}

test('native read-budget ceilings stay synchronized with scripts/read-budget.mjs', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'native/mono_cli/read_budget.blood'), 'utf8');
  const parseConst = (name) => {
    const m = src.match(new RegExp(`pub const ${name}: u64 = ([0-9_]+)u64`));
    assert.ok(m, `missing ${name} constant in native/mono_cli/read_budget.blood`);
    return Number(m[1].replaceAll('_', ''));
  };
  assert.equal(parseConst('READ_BUDGET_MAX_BYTES'), READ_BUDGET_MAX_BYTES);
  assert.equal(parseConst('DEPLOY_READ_BUDGET_MAX_BYTES'), DEPLOY_READ_BUDGET_MAX_BYTES);
});

test('read-budget and validate-plugin match Node byte-for-byte on the current repository', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  for (const args of [
    ['--advisory'], ['--json'], ['--mandatory'],
    ['--skill', 'deploy', '--mandatory'], ['--skill', 'deploy', '--mandatory', '--json'],
    ['--skill', 'idea', '--json'], ['--skill', 'orchestrator', '--json'],
  ]) assertReadBudgetParity(args);
  const nodeVp = run(process.execPath, [VALIDATE_PLUGIN_SCRIPT]);
  const binVp = run(nativeEnv.bin, ['validate-plugin', '--root', REPO_ROOT]);
  assert.equal(binVp.status, nodeVp.status);
  assert.equal(binVp.stdout, nodeVp.stdout);
  assert.equal(binVp.stderr, nodeVp.stderr);
});

test('read-budget parity on ceiling boundaries, ledger.md, missing inputs, symlink escape, and bad args', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rb-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'pack');
  write(dir, 'outside.md', 'outside pack\n');
  for (const s of DELIVERY_SKILLS) write(pack, `skills/${s}/SKILL.md`, 'Read now:\n1. `AGENTS.md`\n\nRead when:\n- `missing.md`\n- `ledger.md`\n- `<pack-root>/references/escape.md`\n- `../../../corpus-escape.md`\n');
  write(pack, 'skills/deploy/SKILL.md', 'Read now:\n1. `<pack-root>/references/deploy-pad.md`\n');
  fs.mkdirSync(path.join(pack, 'references'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'outside.md'), path.join(pack, 'references/escape.md'));
  const skillBytes = DELIVERY_SKILLS.reduce((n, s) => n + fs.statSync(path.join(pack, `skills/${s}/SKILL.md`)).size, 0);
  const deploySkillBytes = fs.statSync(path.join(pack, 'skills/deploy/SKILL.md')).size;

  // Exact ceiling (PASS) then ceiling + 1 (WARNING) for both delivery and deploy ceilings
  write(pack, 'AGENTS.md', 'a'.repeat(READ_BUDGET_MAX_BYTES - skillBytes));
  write(pack, 'references/deploy-pad.md', 'd'.repeat(DEPLOY_READ_BUDGET_MAX_BYTES - deploySkillBytes));
  assertReadBudgetParity(['--advisory'], pack);
  const passJson = JSON.parse(assertReadBudgetParity(['--json'], pack).binRes.stdout);
  assert.equal(passJson.within_ceiling, true);
  assert.equal(passJson.ceiling_bytes, READ_BUDGET_MAX_BYTES);
  assert.equal(JSON.parse(assertReadBudgetParity(['--skill', 'deploy', '--json'], pack).binRes.stdout).within_ceiling, true);

  write(pack, 'AGENTS.md', 'a'.repeat(READ_BUDGET_MAX_BYTES - skillBytes + 1));
  write(pack, 'references/deploy-pad.md', 'd'.repeat(DEPLOY_READ_BUDGET_MAX_BYTES - deploySkillBytes + 1));
  const warnRun = assertReadBudgetParity(['--advisory'], pack);
  assert.equal(warnRun.binRes.status, 0);
  assert.match(warnRun.binRes.stdout, /Read budget: .*WARNING/);
  assert.match(warnRun.binRes.stdout, /Deploy: .*WARNING/);
  assert.match(warnRun.binRes.stderr, /reading input escapes root: references\/escape\.md/);
  assert.match(warnRun.binRes.stderr, /reading input escapes corpus: \.\.\/\.\.\/\.\.\/corpus-escape\.md/);
  assert.doesNotMatch(warnRun.binRes.stderr, /ledger\.md/);
  assertReadBudgetParity(['--mandatory'], pack);
  assertReadBudgetParity(['--skill', 'deploy', '--mandatory', '--json'], pack);
  for (const bad of [['--skill', 'INVALID'], ['--root'], ['--unknown']]) assertReadBudgetParity(bad, pack);
});

test('validate-plugin parity on manifests, decoupled semver, root plugin.json, local vs <корень>/ paths', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-vp-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'pack');
  const checkBoth = () => {
    const nodeFailures = checkPlugin(pack);
    const bin = run(nativeEnv.bin, ['validate-plugin', '--root', pack]);
    assert.equal(bin.status, nodeFailures.length ? 1 : 0, `stderr=${bin.stderr}`);
    if (nodeFailures.length === 0) {
      assert.equal(bin.stdout, 'Plugin manifests and skill paths verified.\n');
      assert.equal(bin.stderr, '');
    } else {
      assert.equal(bin.stdout, '');
      assert.deepEqual(bin.stderr.trim().split('\n'), nodeFailures);
    }
  };
  write(pack, 'VERSION', '0.32.0\n');
  for (const tool of ['claude', 'codex']) write(pack, `.${tool}-plugin/plugin.json`, JSON.stringify({ name: 'mono', version: '1.0.0', skills: './skills/' }));
  write(pack, 'skills/idea/SKILL.md', 'Прочитай сразу: `references/examples.md`.\n`<корень>/references/contracts/project.md`\n`<pack-root>/scripts/gate.mjs`\n');
  write(pack, 'skills/idea/references/examples.md', '# Examples\n');
  write(pack, 'references/contracts/project.md', '# Contract\n');
  write(pack, 'scripts/gate.mjs', '');
  checkBoth();

  fs.unlinkSync(path.join(pack, 'skills/idea/references/examples.md'));
  write(pack, 'references/examples.md', '# Wrong root location\n');
  checkBoth();

  write(pack, 'skills/idea/references/examples.md', '# Examples\n');
  write(pack, 'VERSION', 'bad-semver\n');
  write(pack, '.claude-plugin/plugin.json', JSON.stringify({ name: 'other', version: 'nope', skills: './absent/' }));
  write(pack, 'plugin.json', '{}');
  write(pack, 'skills/fixture/SKILL.md', 'Read references/../../outside.md and scripts/absent.mjs');
  write(dir, 'outside.md', 'outside');
  checkBoth();
});
