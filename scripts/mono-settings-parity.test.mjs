import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { findBlood, REPO_ROOT } from './mono-parity.mjs';
import { CHAT_HOSTS, CHOICES_FILE, CONFIG_FILE, packDefaults, readSettings, roleRoute } from './settings.mjs';

const FIXTURE_FILE = path.join(REPO_ROOT, 'scripts/test-fixtures/settings-read-parity.json');
const SETTINGS_SCRIPT = path.join(REPO_ROOT, 'scripts/settings.mjs');

let tempBinDir = null;
function resolveExactBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    assert.ok(fs.existsSync(bin), `MONO_BIN does not exist: ${bin}`);
    return { bin, launcher: null, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === '1',
    );
    if (requireNative) {
      throw new Error('live native parity cannot be skipped when MONO_REQUIRE_NATIVE_PARITY=1 or in CI: MONO_BIN is unset and blood compiler is unavailable');
    }
    return { bin: null, launcher: null, skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native settings parity skipped' };
  }
  // Build directly from THIS checkout's native/ into a dedicated temp dir so parallel worktrees can never collide.
  tempBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-parity-bin-'));
  const built = path.join(tempBinDir, 'mono');
  const buildRes = spawnSync(blood, ['build', 'mono_cli.main', '-o', built], {
    cwd: path.join(REPO_ROOT, 'native'),
    encoding: 'utf8',
  });
  assert.equal(buildRes.status, 0, `blood build mono_cli.main failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
  return { bin: built, launcher: path.join(REPO_ROOT, 'bin/mono'), skipReason: null };
}

const nativeEnv = resolveExactBin();
after(() => { if (tempBinDir) fs.rmSync(tempBinDir, { recursive: true, force: true }); });
const defaults = packDefaults();
const ALL_ROLES = Object.keys(defaults.models.roles);

function runMono(args, { cwd = REPO_ROOT, env = process.env, useLauncher = false } = {}) {
  const target = useLauncher && nativeEnv.launcher ? nativeEnv.launcher : nativeEnv.bin;
  const runEnv = { ...env };
  if (target !== nativeEnv.launcher) runEnv.MONO_PACK_ROOT = REPO_ROOT;
  return spawnSync(target, args, { cwd, env: runEnv, encoding: 'utf8' });
}

test('shared settings-read-parity.json fixture matches JS readSettings byte-for-byte', () => {
  const { cases } = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  assert.ok(cases.length >= 11);
  for (const c of cases) {
    const actual = readSettings({ config: c.config, choices: c.choices, overlay: c.overlay });
    assert.deepEqual(actual, c.expected, `fixture drift for case ${c.name}`);
  }
});

test('settings.mjs removes role CLI branch while keeping library exports and choose CLI', (t) => {
  const help = spawnSync(process.execPath, [SETTINGS_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.doesNotMatch(help.stdout, /settings\.mjs role/);
  assert.match(help.stdout, /settings\.mjs choose/);
  assert.ok(help.stdout.includes(`${path.join(REPO_ROOT, 'bin/mono')} settings role`), help.stdout);

  const removed = spawnSync(process.execPath, [SETTINGS_SCRIPT, 'role', '--role', 'worker-default'], { encoding: 'utf8' });
  assert.equal(removed.status, 2);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-choose-alive-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({
    schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
  }));
  const chosen = spawnSync(process.execPath, [SETTINGS_SCRIPT, 'choose', '--repo', repo, '--set', 'design.tool=figma'], { encoding: 'utf8' });
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8')).design.tool, 'figma');
});

test('mono settings role matches JS roleRoute across full role x host matrix on defaults, old shape, new shape, choices, and linked worktree', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-parity-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const assertRoleParity = (label, role, host, configFile = null, cwd = REPO_ROOT) => {
    const merged = configFile ? readSettings({ file: path.resolve(cwd, configFile) }).merged : {};
    let jsRoute = null;
    let jsError = null;
    try { jsRoute = roleRoute(role, merged, { host }); } catch (e) { jsError = e.message; }

    const args = ['settings', 'role', '--role', role, '--host', host, ...(configFile ? ['--config', configFile] : [])];
    const nat = runMono(args, { cwd });
    if (jsError !== null) {
      assert.equal(nat.status, 1, `${label} ${host} ${role}: expected exit 1, got ${nat.status} stdout=${nat.stdout}`);
      assert.equal(nat.stdout, '', `${label} ${host} ${role}: expected empty stdout on error`);
      assert.equal(nat.stderr.trim(), jsError, `${label} ${host} ${role}: error mismatch`);
    } else {
      assert.equal(nat.status, 0, `${label} ${host} ${role}: unexpected exit ${nat.status} stderr=${nat.stderr}`);
      assert.equal(nat.stderr, '', `${label} ${host} ${role}: unexpected stderr`);
      assert.equal(nat.stdout.trim(), JSON.stringify(jsRoute), `${label} ${host} ${role}: route JSON/key-order mismatch`);
    }
  };

  // Verify bin/mono launcher itself finds pack defaults from outside the pack repo (MONO_PACK_ROOT)
  if (nativeEnv.launcher) {
    const viaLauncher = runMono(['settings', 'role', '--role', 'worker-default', '--host', 'codex'], { cwd: scratch, useLauncher: true });
    assert.equal(viaLauncher.status, 0, viaLauncher.stderr);
    assert.deepEqual(JSON.parse(viaLauncher.stdout), roleRoute('worker-default', {}, { host: 'codex' }));
  }

  // 1. Pure defaults (no --config) across every role x every host (claude-code, codex, antigravity)
  for (const host of CHAT_HOSTS) {
    for (const role of ALL_ROLES) assertRoleParity('defaults', role, host, null);
  }

  // 2. Shared fixture configs (old shape, new shape, choices overlay, legacy roles, aliases)
  const { cases } = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  for (const c of cases) {
    if (c.name === 'error-isolation-and-hints') continue;
    const dir = path.join(scratch, c.name);
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    const main = path.join(dir, CONFIG_FILE);
    fs.writeFileSync(main, JSON.stringify(c.config, null, 2) + '\n');
    if (c.choices && c.overlay) {
      fs.writeFileSync(path.join(dir, CHOICES_FILE), JSON.stringify(c.choices, null, 2) + '\n');
    }
    const beforeMain = fs.readFileSync(main);
    const beforeEntries = fs.readdirSync(path.join(dir, '.agents')).sort();
    for (const host of CHAT_HOSTS) {
      for (const role of ALL_ROLES) assertRoleParity(c.name, role, host, main, scratch);
    }
    // Read-only invariant: nothing written or modified
    assert.deepEqual(fs.readFileSync(main), beforeMain, `${c.name}: main config modified`);
    assert.deepEqual(fs.readdirSync(path.join(dir, '.agents')).sort(), beforeEntries, `${c.name}: extra files created`);
  }

  // 3. Legacy filename (.agents/mono-workflow.config.json + .agents/mono-workflow.choices.json)
  const legacyRepo = path.join(scratch, 'legacy-name');
  fs.mkdirSync(path.join(legacyRepo, '.agents'), { recursive: true });
  const oldMain = path.join(legacyRepo, '.agents/mono-workflow.config.json');
  const oldChoices = path.join(legacyRepo, '.agents/mono-workflow.choices.json');
  fs.writeFileSync(oldMain, JSON.stringify({ projectName: 'Fixture Legacy File', workflows: { implementation: null } }));
  fs.writeFileSync(oldChoices, JSON.stringify({ models: { roles: { 'worker-default': { model: 'claude-latest' }, scout: { model: 'gemini-latest' } } } }));
  for (const host of CHAT_HOSTS) {
    for (const role of ['worker-default', 'scout', 'second-voice', 'qa']) {
      assertRoleParity('legacy-name', role, host, oldMain, legacyRepo);
      assertRoleParity('legacy-name-via-new-spelling', role, host, path.join(legacyRepo, CONFIG_FILE), legacyRepo);
    }
  }

  // 4. Linked git worktree config path
  const gitRepo = path.join(scratch, 'git-main');
  const linkedWt = path.join(scratch, 'git-linked-wt');
  fs.mkdirSync(path.join(gitRepo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(gitRepo, CONFIG_FILE), JSON.stringify({
    schemaVersion: 1, projectName: 'Fixture Git', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
    models: { roles: { 'worker-default': { model: 'claude-latest', effort: 'medium' } } },
  }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: gitRepo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('worktree', 'add', '-q', '-b', 'wt-branch', linkedWt);
  // Override choices inside the linked worktree only
  fs.writeFileSync(path.join(linkedWt, CHOICES_FILE), JSON.stringify({ models: { roles: { qa: { model: 'gemini-latest' } } } }));
  for (const host of CHAT_HOSTS) {
    for (const role of ['worker-default', 'qa', 'second-voice']) {
      assertRoleParity('linked-worktree', role, host, CONFIG_FILE, linkedWt);
    }
  }
});

test('mono settings role preserves exact error messages and exit codes for bad roles, families, and broken JSON', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-err-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const writeCfg = (name, text) => {
    const file = path.join(scratch, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };

  // Unknown role
  const rUnk = runMono(['settings', 'role', '--role', 'does-not-exist']);
  assert.equal(rUnk.status, 1);
  assert.equal(rUnk.stderr.trim(), 'models: unknown role does-not-exist');

  // Unoverridable role (orchestrator)
  const orchCfg = writeCfg('orch.json', JSON.stringify({ models: { roles: { orchestrator: { model: 'opus' } } } }));
  const rOrch = runMono(['settings', 'role', '--role', 'orchestrator', '--config', orchCfg]);
  assert.equal(rOrch.status, 1);
  assert.equal(rOrch.stderr.trim(), 'models: role orchestrator cannot be overridden');

  // Foreign family: gpt-latest with claude engine
  const foreignCfg = writeCfg('foreign.json', JSON.stringify({ models: { roles: { 'worker-default': { engine: 'claude', model: 'gpt-latest' } } } }));
  const rForeign = runMono(['settings', 'role', '--role', 'worker-default', '--config', foreignCfg]);
  assert.equal(rForeign.status, 1);
  assert.equal(rForeign.stderr.trim(), 'models: worker-default: gpt-latest names the gpt family; engine claude is another family');

  // Foreign family: short Claude model on Antigravity code-review
  const agyShort = writeCfg('agy-short.json', JSON.stringify({ models: { roles: { 'code-review': { engine: 'antigravity', model: 'opus' } } } }));
  const rAgy = runMono(['settings', 'role', '--role', 'code-review', '--host', 'antigravity', '--config', agyShort]);
  assert.equal(rAgy.status, 1);
  assert.equal(rAgy.stderr.trim(), 'code-review (opus): модель другой семьи, выбран Antigravity');

  // engine: "gpt" hint
  const gptHint = writeCfg('gpt-hint.json', JSON.stringify({ models: { roles: { 'stage-idea': { engine: 'gpt' } } } }));
  const rHint = runMono(['settings', 'role', '--role', 'stage-idea', '--config', gptHint]);
  assert.equal(rHint.status, 1);
  assert.equal(rHint.stderr.trim(), 'models: stage-idea: unsupported engine/transport (для моделей GPT вместо "gpt" укажите engine: "codex")');

  // Broken JSON: exact Russian text with full file path and line/column
  const brokenSingle = writeCfg('broken-single.json', '{broken');
  let jsSingleMsg = null;
  try { readSettings({ file: brokenSingle }); } catch (e) { jsSingleMsg = e.message; }
  const rSingle = runMono(['settings', 'role', '--role', 'worker-default', '--config', brokenSingle]);
  assert.equal(rSingle.status, 1);
  assert.equal(rSingle.stderr.trim(), jsSingleMsg);

  const brokenMulti = writeCfg('broken.json', '{\n  "models": broken\n}\n');
  let jsMultiMsg = null;
  try { readSettings({ file: brokenMulti }); } catch (e) { jsMultiMsg = e.message; }
  const rBroken = runMono(['settings', 'role', '--role', 'worker-default', '--config', brokenMulti]);
  assert.equal(rBroken.status, 1);
  assert.ok(rBroken.stderr.trim().startsWith(jsMultiMsg), `expected prefix "${jsMultiMsg}", got "${rBroken.stderr.trim()}"`);
  assert.equal(rBroken.stderr.trim(), `сломан JSON в файле ${brokenMulti} (строка 2, столбец 13)`);

  // Broken choices JSON
  const badChoicesDir = path.join(scratch, 'bad-choices');
  const goodMain = writeCfg('bad-choices/.agents/mono.config.json', '{"projectName":"Fixture"}');
  const badChoices = writeCfg('bad-choices/.agents/mono.choices.json', '{broken');
  let jsChoicesMsg = null;
  try { readSettings({ file: goodMain }); } catch (e) { jsChoicesMsg = e.message; }
  const rBadChoices = runMono(['settings', 'role', '--role', 'worker-default', '--config', goodMain], { cwd: badChoicesDir });
  assert.equal(rBadChoices.status, 1);
  assert.equal(rBadChoices.stderr.trim(), jsChoicesMsg);
  assert.ok(rBadChoices.stderr.includes(badChoices));

  // Unsafe key in choices
  const unsafeMain = writeCfg('unsafe/.agents/mono.config.json', '{"projectName":"Fixture"}');
  writeCfg('unsafe/.agents/mono.choices.json', '{"__proto__":{"design":{"tool":"figma"}}}');
  const rUnsafe = runMono(['settings', 'role', '--role', 'worker-default', '--config', unsafeMain]);
  assert.equal(rUnsafe.status, 1);
  assert.equal(rUnsafe.stderr.trim(), 'choices: invalid field "__proto__"');

  // BOM, empty file, whitespace-only, and truncated JSON fail with exit 1 and name the file
  for (const [fname, content] of [
    ['bom.json', '\uFEFF{"projectName":"Fixture"}'],
    ['empty.json', ''],
    ['ws.json', '   \n\t '],
    ['truncated.json', '{"models":{"roles":'],
  ]) {
    const f = writeCfg(fname, content);
    const res = runMono(['settings', 'role', '--role', 'worker-default', '--config', f]);
    assert.equal(res.status, 1, `${fname}: expected exit 1, got ${res.status}`);
    assert.equal(res.stdout, '', `${fname}: expected empty stdout`);
    assert.ok(res.stderr.trim().startsWith(`сломан JSON в файле ${f}`), `${fname}: unexpected stderr ${res.stderr}`);
  }

  // CLI flag parity with JS settings.mjs: --config "", --if-unset (0-arg), bad --set
  const defRouteJson = JSON.stringify(roleRoute('worker-default', {}, { host: 'codex' }));
  for (const okArgs of [
    ['settings', 'role', '--role', 'worker-default', '--config', ''],
    ['settings', 'role', '--role', 'worker-default', '--if-unset'],
    ['settings', 'role', '--if-unset', '--role', 'worker-default'],
  ]) {
    const res = runMono(okArgs);
    assert.equal(res.status, 0, `${okArgs.join(' ')}: stderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), defRouteJson);
  }
  for (const badSet of [['settings', 'role', '--role', 'worker-default', '--set', 'noequals'], ['settings', 'role', '--role', 'worker-default', '--set', '=val']]) {
    const res = runMono(badSet);
    assert.equal(res.status, 1, `${badSet.join(' ')}: expected exit 1`);
    assert.equal(res.stderr.trim(), '--set requires FIELD=VALUE');
  }

  // Missing --role / invalid --host / invalid arg
  for (const [args, want] of [
    [['settings', 'role'], 'role requires --role ROLE [--host claude-code|codex|antigravity] [--config FILE]'],
    [['settings', 'role', '--role', 'worker-default', '--host', 'bad-host'], 'role requires --role ROLE [--host claude-code|codex|antigravity] [--config FILE]'],
    [['settings', 'role', '--role'], 'invalid argument --role'],
  ]) {
    const res = runMono(args);
    assert.equal(res.status, 1);
    assert.equal(res.stderr.trim(), want);
  }
});
