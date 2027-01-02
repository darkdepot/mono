import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createParitySuite, REPO_ROOT, writeFile } from './mono-parity.mjs';
import { DELIVERY_SKILLS } from './read-budget.mjs';
import { checkPlugin } from './validate-plugin.mjs';

// System OS/JSON parser error texts (e.g. ENOENT, JSON.parse) are host-specific; parity compares exit code, stream, our prefix, and target path.
const rb = createParitySuite({ script: 'scripts/read-budget.mjs', subcommand: 'read-budget', encoding: 'utf8' });
const vp = createParitySuite({ script: 'scripts/validate-plugin.mjs', subcommand: 'validate-plugin', encoding: 'utf8' });

const assertReadBudgetParity = (args, root = REPO_ROOT) =>
  rb.assertParity(['--root', root, ...args], args.join(' '));

rb.parityTest('read-budget and validate-plugin match Node byte-for-byte on the current repository', () => {
  for (const args of [
    ['--advisory'], ['--json'], ['--mandatory'],
    ['--skill', 'deploy', '--mandatory'], ['--skill', 'deploy', '--mandatory', '--json'],
    ['--skill', 'idea', '--json'], ['--skill', 'orchestrator', '--json'],
  ]) assertReadBudgetParity(args);
  const nodeVp = vp.runNode([]);
  const binVp = vp.runNative(['--root', REPO_ROOT]);
  assert.equal(binVp.status, nodeVp.status);
  assert.equal(binVp.stdout, nodeVp.stdout);
  assert.equal(binVp.stderr, nodeVp.stderr);

  // Without --root, both commands find the repo root from the root itself and from a subdirectory
  for (const cwd of [REPO_ROOT, path.join(REPO_ROOT, 'native')]) {
    for (const args of [['--advisory'], ['--json']]) rb.assertParity(args, `no-root ${cwd} ${args.join(' ')}`, cwd);
    vp.assertParity([], `no-root validate-plugin ${cwd}`, cwd);
  }
});

rb.parityTest('read-budget parity on diagnostic output, ledger.md, missing inputs, symlink escape, and errors', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rb-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'pack');
  writeFile(dir, 'outside.md', 'outside pack\n');
  for (const s of DELIVERY_SKILLS) writeFile(pack, `skills/${s}/SKILL.md`, 'Read now:\n1. `AGENTS.md`\n\nRead when:\n- `missing.md`\n- `ledger.md`\n- `<pack-root>/references/escape.md`\n- `../../../corpus-escape.md`\n');
  writeFile(pack, 'skills/deploy/SKILL.md', 'Read now:\n1. `<pack-root>/references/deploy-pad.md`\n');
  fs.mkdirSync(path.join(pack, 'references'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'outside.md'), path.join(pack, 'references/escape.md'));

  writeFile(pack, 'AGENTS.md', 'a'.repeat(4096));
  writeFile(pack, 'references/deploy-pad.md', 'd'.repeat(2048));
  const diagRun = assertReadBudgetParity(['--advisory'], pack);
  assert.equal(diagRun.binRes.status, 0);
  assert.match(diagRun.binRes.stdout, /^Read budget: \d+ bytes \/ ~[\d.]+ tokens; 2 files$/m);
  assert.match(diagRun.binRes.stdout, /^Deploy: \d+ bytes \/ ~[\d.]+ tokens; 2 files$/m);
  assert.doesNotMatch(diagRun.binRes.stdout, /WARNING|ceiling/);
  assert.match(diagRun.binRes.stderr, /reading input escapes root: references\/escape\.md/);
  assert.match(diagRun.binRes.stderr, /reading input escapes corpus: \.\.\/\.\.\/\.\.\/corpus-escape\.md/);
  assert.doesNotMatch(diagRun.binRes.stderr, /ledger\.md/);
  const diagJson = JSON.parse(assertReadBudgetParity(['--json'], pack).binRes.stdout);
  assert.equal(Object.hasOwn(diagJson, 'ceiling_bytes'), false);
  assert.equal(Object.hasOwn(diagJson, 'within_ceiling'), false);
  assert.ok(diagJson.bytes > 4096);
  assertReadBudgetParity(['--skill', 'deploy', '--json'], pack);
  assertReadBudgetParity(['--mandatory'], pack);
  assertReadBudgetParity(['--skill', 'deploy', '--mandatory', '--json'], pack);
  for (const bad of [['--skill', 'INVALID'], ['--root'], ['--unknown']]) assertReadBudgetParity(bad, pack);

  // Missing deploy skill must preserve primary stdout report before reporting deploy error with exit 1
  fs.unlinkSync(path.join(pack, 'skills/deploy/SKILL.md'));
  for (const args of [['--advisory'], ['--json']]) {
    const nodeRes = rb.runNode(['--root', pack, ...args]);
    const binRes = rb.runNative(['--root', pack, ...args]);
    assert.equal(binRes.status, 1);
    assert.equal(nodeRes.status, 1);
    assert.equal(binRes.stdout, nodeRes.stdout, `primary report stdout mismatch for ${args.join(' ')}`);
    assert.ok(binRes.stdout.length > 0, `primary report lost for ${args.join(' ')}`);
    assert.match(binRes.stderr, /^Read budget: .*skills\/deploy\/SKILL\.md/m);
    assert.match(nodeRes.stderr, /^Read budget: .*skills\/deploy\/SKILL\.md/m);
  }

  // Missing skill and missing --root (host error text differs; check exit, stream, prefix, target path)
  for (const [args, root, target] of [
    [['--skill', 'absent'], pack, 'skills/absent/SKILL.md'],
    [['--advisory'], path.join(dir, 'no-such-root'), 'no-such-root'],
  ]) {
    const nodeRes = rb.runNode(['--root', root, ...args]);
    const binRes = rb.runNative(['--root', root, ...args]);
    assert.equal(binRes.status, 1);
    assert.equal(nodeRes.status, 1);
    assert.equal(binRes.stdout, '');
    assert.equal(nodeRes.stdout, '');
    assert.ok(binRes.stderr.startsWith('Read budget: ') && binRes.stderr.includes(target), binRes.stderr);
    assert.ok(nodeRes.stderr.startsWith('Read budget: ') && nodeRes.stderr.includes(target), nodeRes.stderr);
  }
});

vp.parityTest('validate-plugin parity on manifests, decoupled semver, root plugin.json, local vs <корень>/ paths, and errors', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-vp-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'pack');
  const checkBoth = () => {
    const nodeFailures = checkPlugin(pack);
    const bin = vp.runNative(['--root', pack]);
    assert.equal(bin.status, nodeFailures.length ? 1 : 0, `stderr=${bin.stderr}`);
    if (nodeFailures.length === 0) {
      assert.equal(bin.stdout, 'Plugin manifests and skill paths verified.\n');
      assert.equal(bin.stderr, '');
    } else {
      assert.equal(bin.stdout, '');
      assert.deepEqual(bin.stderr.trim().split('\n'), nodeFailures);
    }
  };
  writeFile(pack, 'VERSION', '0.32.0\n');
  for (const tool of ['claude', 'codex']) writeFile(pack, `.${tool}-plugin/plugin.json`, JSON.stringify({ name: 'mono', version: '1.0.0', skills: './skills/' }));
  writeFile(pack, 'skills/idea/SKILL.md', 'Прочитай сразу: `references/examples.md`.\n`<корень>/references/artifact-rules.md`\n`<pack-root>/scripts/gate.mjs`\n');
  writeFile(pack, 'skills/idea/references/examples.md', '# Examples\n');
  writeFile(pack, 'references/artifact-rules.md', '# Rules\n');
  writeFile(pack, 'scripts/gate.mjs', '');
  checkBoth();

  fs.unlinkSync(path.join(pack, 'skills/idea/references/examples.md'));
  writeFile(pack, 'references/examples.md', '# Wrong root location\n');
  checkBoth();

  writeFile(pack, 'skills/idea/references/examples.md', '# Examples\n');
  writeFile(pack, 'VERSION', 'bad-semver\n');
  writeFile(pack, '.claude-plugin/plugin.json', JSON.stringify({ name: 'other', version: 'nope', skills: './absent/' }));
  writeFile(pack, 'plugin.json', '{}');
  writeFile(pack, 'skills/fixture/SKILL.md', 'Read references/../../outside.md, Яreferences/cyrillic-adjacent.md and scripts/absent.mjs');
  writeFile(dir, 'outside.md', 'outside');
  checkBoth();

  // Broken plugin.json and missing --root (host parser/OS wording differs; check exit, stream, prefix, file)
  writeFile(pack, 'VERSION', '0.32.0\n');
  fs.unlinkSync(path.join(pack, 'plugin.json'));
  fs.rmSync(path.join(pack, 'skills/fixture'), { recursive: true, force: true });
  writeFile(pack, '.claude-plugin/plugin.json', '{broken');
  const brokenNode = checkPlugin(pack);
  const brokenBin = vp.runNative(['--root', pack]);
  assert.equal(brokenNode.length, 1);
  assert.equal(brokenBin.status, 1);
  assert.equal(brokenBin.stdout, '');
  assert.ok(brokenNode[0].startsWith('.claude-plugin/plugin.json: '));
  assert.ok(brokenBin.stderr.startsWith('.claude-plugin/plugin.json: '), brokenBin.stderr);

  const missingRoot = path.join(dir, 'no-such-root');
  assert.throws(() => checkPlugin(missingRoot), /VERSION/);
  const missingBin = vp.runNative(['--root', missingRoot]);
  assert.equal(missingBin.status, 1);
  assert.equal(missingBin.stdout, '');
  assert.ok(missingBin.stderr.startsWith('validate-plugin: ') && missingBin.stderr.includes('VERSION'), missingBin.stderr);
});
