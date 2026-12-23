import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  JQ_DEFAULT_BIN,
  MAX_U4_RULE_BYTES,
  MIN_CLAUDE_VERSION,
  U3_REFUSAL_GUIDANCE,
  atomicJson,
  checkLiveClaudeVersions,
  checkRegistryBeforeSelection,
  classifyFreshness,
  classifySession,
  collectTestIds,
  discoverKnownSessionIds,
  explainMissingAdoption,
  hasValidAdoption,
  installBoundaryScript,
  inspectJournalIdentity,
  isLegacyMonoPreCompactEntry,
  isTaggedU3Entry,
  isU12DeliveryBanEntry,
  listRetiredReceipts,
  markPublicationReady,
  monoStateRoot,
  neutralizeLegacyCompactionHook,
  preparePublication,
  prepareU4Bundle,
  probeRootFor,
  publicationPath,
  readProbeManifest,
  readPublication,
  readTestRegistry,
  readU4Bundle,
  receiptFile,
  recordAdoption,
  RELEASED_COMPACTION_HOOK_SHA256,
  removeLegacyU3Hooks,
  removeSettingsHook,
  removeU12DeliveryBanHook,
  reserveTestSession,
  resolveSessionPublication,
  retargetTestSession,
  retireTestSession,
  verifyJq,
  verifyU4Chain,
  writeProbeManifest,
} from './workbench-publication.mjs';
import { evaluateBoundary } from './workbench-boundary.mjs';
import { cleanupLabeledProbe, prepareLabeledProbe } from './workbench-probe.mjs';
import { diagnostic } from './workbench-host.mjs';
import { checkWorkbenchRole } from './workbench-roles.mjs';
import { NOT_INSTALLED, antigravityPackDir } from './workbench-profiles.mjs';
import { timeline } from './workbench-log.mjs';
import { pathToFileURL } from 'node:url';
import { RELEASED_COMPACTION_HOOK_SOURCE } from './test-fixtures/released-compaction-hook.mjs';
import { installPack } from './pack-install.mjs';
import { registerAntigravityPackRoot } from './workbench-install.mjs';
import { AGY_INSTALL_METADATA } from './pack-catalog.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function makeTempHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pub-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const monoRoot = monoStateRoot(dir);
  fs.mkdirSync(path.join(monoRoot, 'workbench'), { recursive: true });
  fs.mkdirSync(path.join(monoRoot, 'landing/install'), { recursive: true });
  fs.mkdirSync(path.join(monoRoot, 'hooks'), { recursive: true });
  const claude = path.join(dir, '.claude');
  const depot = path.join(dir, '.claude-depot');
  for (const prof of [claude, depot]) {
    fs.mkdirSync(path.join(prof, 'plugins/marketplaces/mono-marketplace'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(prof, 'agents'), { recursive: true });
    atomicJson(path.join(prof, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
    atomicJson(path.join(prof, 'plugins/known_marketplaces.json'), {});
    atomicJson(path.join(prof, 'settings.json'), { custom: 'preserve-me', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo foreign' }] }] } });
  }
  return { home: dir, monoRoot, claude, depot };
}

function writeFakePack(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'VERSION'), version + '\n');
  return fs.realpathSync(dir);
}

function writeSessionFile(configDir, pid, { sessionId, cwd, procStart, version = '2.1.300' }) {
  const file = path.join(configDir, 'sessions', `${pid}.json`);
  atomicJson(file, { pid, cwd, sessionId, procStart, ...(version !== undefined ? { version } : {}) });
  return file;
}

function writeJournal(configDir, cwd, sessionId, rows) {
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9-]/gu, '-');
  const dir = path.join(configDir, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return fs.realpathSync(file);
}

function appendJournal(file, rows) {
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function numberedRead(content, sep = '→') {
  return content.split('\n').map((line, idx) => `${String(idx + 1).padStart(6, ' ')}${sep}${line}`).join('\n');
}

function writePub0Install(monoRoot, claudeDir, depotDir, version = '0.75.1') {
  const packC = writeFakePack(path.join(claudeDir, 'plugins/cache/mono-marketplace/mono', version), version);
  const packD = writeFakePack(path.join(depotDir, 'plugins/cache/mono-marketplace/mono', version), version);
  const ready = {
    productRoot: null,
    packRoot: packC,
    packRoots: { claude: packC, 'claude-depot': packD },
    mode: 'work',
    version,
    products: [],
    owners: [],
  };
  const readyFile = path.join(monoRoot, 'workbench/ready.json');
  atomicJson(readyFile, ready);
  atomicJson(path.join(monoRoot, 'landing/install', `v${version}.json`), {
    tag: `v${version}`,
    version,
    sha: 'a'.repeat(40),
    createdAt: '2026-12-20T00:00:00.000Z',
    places: [],
  });
  atomicJson(path.join(monoRoot, 'landing/install', `v${version}.progress.json`), {
    phase: 'install',
    outcome: 'installed',
    pauseActive: false,
    workbench: { active: ready },
  });
  return { ready, readyFile, packC, packD };
}

test('Publication 0 recognition over 0.75.1, unified publication across profiles, readiness gate and foreign settings byte preservation', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  const { ready, readyFile, packC, packD } = writePub0Install(monoRoot, claude, depot, '0.75.1');

  // 1. Legacy 0.75.1 without publication.json is recognized as publication 0 with integrity check.
  const pub0 = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  assert.equal(pub0.number, 0);
  assert.equal(pub0.legacyPub0, true);
  assert.equal(pub0.version, '0.75.1');
  assert.equal(pub0.ready, true);
  assert.equal(pub0.readySha256, sha256(fs.readFileSync(readyFile, 'utf8')));

  // Corrupting progress.workbench.active fails pub 0 integrity check closed.
  const progFile = path.join(monoRoot, 'landing/install/v0.75.1.progress.json');
  const origProg = fs.readFileSync(progFile, 'utf8');
  atomicJson(progFile, { ...JSON.parse(origProg), pauseActive: true });
  assert.throws(() => readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true }), /публикация 0/);
  fs.writeFileSync(progFile, origProg);

  // Reserve a test session before upgrade so publication 1 captures it from the registry.
  reserveTestSession(monoRoot, { workbenchId: 'wb-test-1', claudeId: 'cl-test-1', profile: 'claude', purpose: 'probe', root: null });

  // 2. Prepare publication 1 over pub 0: shared number across both profiles, not ready yet.
  const packC2 = writeFakePack(path.join(claude, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const packD2 = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const ready2 = { ...ready, version: '0.76.0', packRoot: packC2, packRoots: { claude: packC2, 'claude-depot': packD2 } };
  atomicJson(readyFile, ready2);
  const ready2Bytes = fs.readFileSync(readyFile, 'utf8');
  const pub1 = preparePublication({
    root: monoRoot,
    home,
    mode: 'work',
    ready: ready2,
    readyBytes: ready2Bytes,
    packSha256: 'b'.repeat(40),
    monoRoot,
    previousPublication: pub0,
    knownOrchestrators: ['cl-work-1'],
  });
  assert.equal(pub1.number, 1);
  assert.equal(pub1.previousNumber, 0);
  assert.equal(pub1.ready, false);
  assert.equal(pub1.readyAt, null);
  assert.deepEqual(pub1.profiles, ['claude', 'claude-depot']);
  assert.deepEqual(pub1.testIds, ['cl-test-1']);
  assert.equal(pub1.previous.legacyPub0, true);

  // Before readiness: U4 bundle creation is refused and boundary refuses all calls (no list exists).
  assert.throws(() => prepareU4Bundle({ root: monoRoot, publication: pub1, profile: 'claude', claudeId: 'cl-work-1', ruleContents: ['rule'] }), /до готовности/);
  installBoundaryScript(monoRoot, import.meta.dirname);
  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });
  writeSessionFile(claude, process.pid, { sessionId: 'cl-work-1', cwd, procStart: Date.now() - 60000, version: '2.1.300' });
  const journal = writeJournal(claude, cwd, 'cl-work-1', [
    { type: 'user', sessionId: 'cl-work-1', cwd, timestamp: new Date(Date.now() - 60000).toISOString(), message: { content: 'веди проекты Mono' } },
  ]);
  const beforeReady = evaluateBoundary({
    root: monoRoot, monoRoot, profile: 'claude', configDir: claude, mode: 'work', expectedSid: 'cl-work-1', home,
  }, JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'cl-work-1', cwd, transcript_path: journal, tool_name: 'Read', tool_use_id: 'tu-1', tool_input: { file_path: '/tmp/anything' } }));
  assert.equal(beforeReady.allow, true);

  // Mark ready refuses while pauseActive is true in install progress.
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: true });
  assert.throws(() => markPublicationReady({ root: monoRoot, home, mode: 'work' }), /активной паузе/);

  // Lift pause -> mark ready succeeds.
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: false });
  const readyPub = markPublicationReady({ root: monoRoot, home, mode: 'work' });
  assert.equal(readyPub.ready, true);
  assert.ok(Number.isFinite(Date.parse(readyPub.readyAt)));

  // Legacy U3 hook removal preserves foreign settings/hooks, writes backup first, and is repeat-safe.
  const sf = path.join(claude, 'settings.json');
  const origSettings = JSON.parse(fs.readFileSync(sf, 'utf8'));
  const makeMonoU3Cmd = ({ tag, ids = [], mode = 'work' }) => {
    const q = v => `'${String(v).replaceAll("'", "'\\''")}'`;
    const lines = [
      `# mono-workbench-u3:${tag}`,
      'input=$(cat) || exit 2',
      '[ -n "$input" ] || exit 2',
      `sid=$(printf '%s' "$input" | ${q('/usr/bin/jq')} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
      ...(ids.length ? ['case "$sid" in', `  ${ids.map(q).join('|')}) ;;`, '  *) exit 0 ;;', 'esac'] : ['exit 0']),
      `printf '%s' "$input" | ${q(process.execPath)} ${q(path.join(monoRoot, 'hooks/workbench-boundary.mjs'))} --root ${q(monoRoot)} --mono-root ${q(monoRoot)} --profile ${q('claude')} --config-dir ${q(claude)} --mode ${q(mode)} --expected-sid "$sid" || exit 2`,
    ];
    return `/bin/sh -c ${q(lines.join('\n'))}`;
  };
  const workU3Cmd = makeMonoU3Cmd({ tag: 'work', ids: ['cl-work-1', 'cl-work-2'], mode: 'work' });
  const probeU3Cmd = makeMonoU3Cmd({ tag: 'probe:old', ids: [], mode: 'probe' });
  const seeded = {
    ...origSettings,
    hooks: {
      ...origSettings.hooks,
      Stop: [{ hooks: [{ type: 'command', command: 'echo foreign-stop' }] }],
      PreToolUse: [
        ...origSettings.hooks.PreToolUse,
        {
          matcher: '.*',
          hooks: [
            { type: 'command', command: workU3Cmd, timeout: 15, onFailure: 'block' },
          ],
        },
        {
          matcher: '.*',
          hooks: [
            { type: 'command', command: 'echo foreign-wildcard' },
            { type: 'command', command: probeU3Cmd, timeout: 15, onFailure: 'block' },
          ],
        },
      ],
    },
  };
  atomicJson(sf, seeded);
  const seededRaw = fs.readFileSync(sf, 'utf8');
  assert.equal(isTaggedU3Entry(seeded.hooks.PreToolUse[1], 'work'), true);
  assert.equal(isTaggedU3Entry(seeded.hooks.PreToolUse[2], 'probe:old'), true);

  const removed = removeLegacyU3Hooks(sf, { backup: true });
  assert.equal(removed.changed, true);
  assert.equal(removed.removed, 2);
  assert.ok(removed.backup && fs.existsSync(removed.backup));
  assert.equal(fs.readFileSync(removed.backup, 'utf8'), seededRaw);
  const afterCleanup = JSON.parse(fs.readFileSync(sf, 'utf8'));
  assert.equal(afterCleanup.custom, 'preserve-me');
  assert.deepEqual(afterCleanup.hooks.Stop, seeded.hooks.Stop);
  assert.deepEqual(afterCleanup.hooks.PreToolUse, [
    origSettings.hooks.PreToolUse[0],
    { matcher: '.*', hooks: [{ type: 'command', command: 'echo foreign-wildcard' }] },
  ]);

  // Repeat run changes nothing and creates no second backup; missing file is not an error.
  const repeat = removeLegacyU3Hooks(sf, { backup: true });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.removed, 0);
  assert.equal(repeat.backup, null);
  const missing = removeLegacyU3Hooks(path.join(home, 'nonexistent-profile/settings.json'), { backup: true });
  assert.equal(missing.changed, false);
  assert.equal(missing.error, undefined);
  assert.equal(removeSettingsHook(sf, 'work'), false);
});

test('MONO-1122 Astra #1/#2/#3/#5: concurrent write retry/defer, exact U3/PreCompact matching, fchmod mode under strict umask, and compaction hook neutralization', t => {
  const { home, monoRoot, claude } = makeTempHome(t);
  const q = v => `'${String(v).replaceAll("'", "'\\''")}'`;
  const makeMonoU3Cmd = ({ tag, ids = [], mode = 'work' }) => {
    const lines = [
      `# mono-workbench-u3:${tag}`,
      'input=$(cat) || exit 2',
      '[ -n "$input" ] || exit 2',
      `sid=$(printf '%s' "$input" | ${q('/usr/bin/jq')} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
      ...(ids.length ? ['case "$sid" in', `  ${ids.map(q).join('|')}) ;;`, '  *) exit 0 ;;', 'esac'] : ['exit 0']),
      `printf '%s' "$input" | ${q(process.execPath)} ${q(path.join(monoRoot, 'hooks/workbench-boundary.mjs'))} --root ${q(monoRoot)} --mono-root ${q(monoRoot)} --profile ${q('claude')} --config-dir ${q(claude)} --mode ${q(mode)} --expected-sid "$sid" || exit 2`,
    ];
    return `/bin/sh -c ${q(lines.join('\n'))}`;
  };

  // --- #2: Strict matching removes ONLY genuine Mono U3 commands; foreign hooks with the marker substring stay untouched ---
  const strictSf = path.join(claude, 'settings.json');
  const realWorkCmd = makeMonoU3Cmd({ tag: 'work', ids: ['01b7f6d3-91f7-4445-a269-0e95cb52a46c'], mode: 'work' });
  const realEmptyCmd = makeMonoU3Cmd({ tag: 'probe:empty', ids: [], mode: 'probe' });
  const foreignMarkerEcho = { matcher: '.*', hooks: [{ type: 'command', command: "echo '# mono-workbench-u3:work'" }] };
  const foreignShortShell = { matcher: '.*', hooks: [{ type: 'command', command: "/bin/sh -c '# mono-workbench-u3:work\nexit 0'" }] };
  const foreignChained = { matcher: '.*', hooks: [{ type: 'command', command: `${realWorkCmd} && echo foreign` }] };
  const foreignWrongMatcher = { matcher: 'Bash', hooks: [{ type: 'command', command: realWorkCmd }] };
  const foreignOtherScript = {
    matcher: '.*',
    hooks: [{ type: 'command', command: realWorkCmd.replace('workbench-boundary.mjs', 'custom-guard.mjs') }],
  };
  assert.equal(isTaggedU3Entry({ matcher: '.*', hooks: [{ type: 'command', command: realWorkCmd }] }, 'work'), true);
  assert.equal(isTaggedU3Entry({ matcher: '.*', hooks: [{ type: 'command', command: realEmptyCmd }] }, 'probe:empty'), true);
  for (const foreign of [foreignMarkerEcho, foreignShortShell, foreignChained, foreignWrongMatcher, foreignOtherScript]) {
    assert.equal(isTaggedU3Entry(foreign), false, 'foreign entry must never match Mono U3: ' + JSON.stringify(foreign));
  }
  atomicJson(strictSf, {
    custom: 'keep',
    hooks: {
      PreToolUse: [
        foreignMarkerEcho,
        { matcher: '.*', hooks: [{ type: 'command', command: realWorkCmd, timeout: 15, onFailure: 'block' }] },
        foreignShortShell,
        foreignChained,
        foreignWrongMatcher,
        foreignOtherScript,
        { matcher: '.*', hooks: [{ type: 'command', command: realEmptyCmd, timeout: 15, onFailure: 'block' }] },
      ],
    },
  });
  const strictRes = removeLegacyU3Hooks(strictSf, { backup: false });
  assert.equal(strictRes.changed, true);
  assert.equal(strictRes.removed, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(strictSf, 'utf8')).hooks.PreToolUse, [
    foreignMarkerEcho,
    foreignShortShell,
    foreignChained,
    foreignWrongMatcher,
    foreignOtherScript,
  ]);

  // --- #1: Compare-and-swap retry preserves concurrent Claude write, and defers with warning after 5 racing attempts ---
  const raceSf = path.join(home, 'race-settings.json');
  const initialRaceDoc = {
    theme: 'dark',
    hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: realWorkCmd, timeout: 15, onFailure: 'block' }] }] },
  };
  atomicJson(raceSf, initialRaceDoc);
  const raceRes = removeLegacyU3Hooks(raceSf, {
    backup: true,
    beforeRename: ({ attempt }) => {
      if (attempt === 1) {
        // Simulate Claude adding a new setting between our read and rename.
        atomicJson(raceSf, { ...initialRaceDoc, concurrentClaudeKey: 'preserved-on-retry' });
      }
    },
  });
  assert.equal(raceRes.changed, true);
  assert.equal(raceRes.removed, 1);
  const afterRace = JSON.parse(fs.readFileSync(raceSf, 'utf8'));
  assert.equal(afterRace.concurrentClaudeKey, 'preserved-on-retry', 'concurrent Claude write must survive retry');
  assert.equal(afterRace.hooks, undefined);
  assert.equal(JSON.parse(fs.readFileSync(raceRes.backup, 'utf8')).concurrentClaudeKey, 'preserved-on-retry');

  // Exhaust all 5 attempts -> file untouched with latest write, zero orphan tmp/bak files, warning returned.
  const busyDir = path.join(home, 'busy-profile');
  fs.mkdirSync(busyDir, { recursive: true });
  const busySf = path.join(busyDir, 'settings.json');
  atomicJson(busySf, initialRaceDoc);
  let seenAttempts = 0;
  const busyRes = removeLegacyU3Hooks(busySf, {
    backup: true,
    beforeRename: ({ attempt }) => {
      seenAttempts = attempt;
      atomicJson(busySf, { ...initialRaceDoc, claudeSeq: attempt });
    },
  });
  assert.equal(seenAttempts, 5);
  assert.equal(busyRes.changed, false);
  assert.equal(busyRes.deferred, true);
  assert.match(busyRes.warning ?? '', /параллельно.*5/u);
  assert.equal(JSON.parse(fs.readFileSync(busySf, 'utf8')).claudeSeq, 5, 'latest concurrent write must stay intact');
  assert.deepEqual(fs.readdirSync(busyDir), ['settings.json'], 'no orphan tmp or bak files after deferred retries');

  // --- #3: Exact permission bits preserved via fchmod regardless of strict umask (0o077) ---
  const modeDir = path.join(home, 'mode-profile');
  fs.mkdirSync(modeDir, { recursive: true });
  const modeSf = path.join(modeDir, 'settings.json');
  const atomicModeFile = path.join(modeDir, 'atomic-644.json');
  const prevUmask = process.umask(0o077);
  try {
    fs.writeFileSync(modeSf, JSON.stringify(initialRaceDoc, null, 2) + '\n');
    fs.chmodSync(modeSf, 0o644);
    assert.equal(fs.statSync(modeSf).mode & 0o777, 0o644);

    const modeRes = removeLegacyU3Hooks(modeSf, { backup: true });
    assert.equal(modeRes.changed, true);
    assert.equal(fs.statSync(modeSf).mode & 0o777, 0o644, 'settings.json must keep 0o644 under umask 0o077');
    assert.equal(fs.statSync(modeRes.backup).mode & 0o777, 0o644, 'backup file must keep 0o644 under umask 0o077');

    atomicJson(atomicModeFile, { ok: true }, 0o644);
    assert.equal(fs.statSync(atomicModeFile).mode & 0o777, 0o644, 'atomicJson must preserve explicit mode via fchmod');

    // --- #5: Exact PreCompact removal + neutralization of exact released defer-auto-compaction.sh ---
    const prodRoot = path.join(home, '.mono-agent-workflow/orchestrator/demo-prod');
    const monoPreCompactCmd = `bash ${prodRoot}/hooks/defer-auto-compaction.sh ${prodRoot}`;
    const foreignManualCompact = { matcher: 'manual', hooks: [{ type: 'command', command: monoPreCompactCmd }] };
    const foreignCustomCompact = { matcher: 'auto', hooks: [{ type: 'command', command: 'bash /usr/local/bin/my-compact.sh' }] };
    const foreignChainedCompact = { matcher: 'auto', hooks: [{ type: 'command', command: `${monoPreCompactCmd} && echo keep` }] };
    const monoCompactEntry = {
      matcher: 'auto',
      hooks: [{ type: 'command', command: monoPreCompactCmd, timeout: 10, statusMessage: 'Проверяю безопасную границу для компакшна' }],
    };
    assert.equal(isLegacyMonoPreCompactEntry(monoCompactEntry), true);
    assert.equal(isLegacyMonoPreCompactEntry(foreignManualCompact), false);
    assert.equal(isLegacyMonoPreCompactEntry(foreignCustomCompact), false);
    assert.equal(isLegacyMonoPreCompactEntry(foreignChainedCompact), false);

    const compactSf = path.join(modeDir, 'project-settings.json');
    fs.writeFileSync(compactSf, JSON.stringify({
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75' },
      hooks: { PreCompact: [monoCompactEntry, foreignManualCompact, foreignCustomCompact, foreignChainedCompact] },
    }, null, 2) + '\n');
    fs.chmodSync(compactSf, 0o644);
    const compactRes = removeLegacyU3Hooks(compactSf, { includePreCompact: true, backup: true });
    assert.equal(compactRes.changed, true);
    assert.equal(compactRes.removed, 1);
    const compactAfter = JSON.parse(fs.readFileSync(compactSf, 'utf8'));
    assert.deepEqual(compactAfter.env, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75' });
    assert.deepEqual(compactAfter.hooks.PreCompact, [foreignManualCompact, foreignCustomCompact, foreignChainedCompact]);
    assert.equal(fs.statSync(compactSf).mode & 0o777, 0o644);

    // Exact released defer-auto-compaction.sh (SHA-256 61f04aad...) becomes a harmless allow-all no-op keeping 0o755;
    // user-modified copy stays untouched.
    const hooksDir = path.join(prodRoot, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'defer-auto-compaction.sh');
    const releasedScript = RELEASED_COMPACTION_HOOK_SOURCE;
    assert.equal(RELEASED_COMPACTION_HOOK_SHA256.has(crypto.createHash('sha256').update(releasedScript).digest('hex')), true);
    fs.writeFileSync(hookFile, releasedScript);
    fs.chmodSync(hookFile, 0o755);

    const neut1 = neutralizeLegacyCompactionHook(hookFile);
    assert.equal(neut1.changed, true);
    assert.equal(fs.statSync(hookFile).mode & 0o777, 0o755, 'neutralized hook must preserve 0o755 under umask 0o077');
    const hookRun = spawnSync('bash', [hookFile, prodRoot], { input: '{"trigger":"auto"}\n', encoding: 'utf8', timeout: 5000 });
    assert.equal(hookRun.status, 0, hookRun.stderr);
    assert.deepEqual(JSON.parse(hookRun.stdout.trim()), {}, 'neutralized hook must allow auto-compaction immediately');
    assert.equal(neutralizeLegacyCompactionHook(hookFile).changed, false, 'repeat neutralization must be a no-op');

    const customHookFile = path.join(hooksDir, 'custom-defer.sh');
    const customBody = releasedScript + '\n# user customization\n';
    fs.writeFileSync(customHookFile, customBody);
    fs.chmodSync(customHookFile, 0o755);
    assert.equal(neutralizeLegacyCompactionHook(customHookFile).changed, false, 'modified hook must never be replaced');
    assert.equal(fs.readFileSync(customHookFile, 'utf8'), customBody);
  } finally {
    process.umask(prevUmask);
  }
});

test('jq self-test and Claude process version >= 2.1.295', t => {
  const { home, monoRoot, claude } = makeTempHome(t);
  installBoundaryScript(monoRoot, import.meta.dirname);

  // 1. jq self-test passes on system jq and rejects missing/broken jq before pause.
  verifyJq(JQ_DEFAULT_BIN);
  assert.throws(() => verifyJq('/nonexistent/jq'), /отсутствует/);
  const badJq = path.join(home, 'bad-jq.sh');
  fs.writeFileSync(badJq, '#!/bin/sh\necho bad\nexit 0\n');
  fs.chmodSync(badJq, 0o755);
  assert.throws(() => verifyJq(badJq), /не прошёл пробу/);

  // 2. Claude process version check (< 2.1.295 or unreadable fails before pause; absent process does not block; re-checked on return).
  const cwd = path.join(home, 'Mono');
  fs.mkdirSync(cwd, { recursive: true });
  writeSessionFile(claude, 99991, { sessionId: 'orch-old-ver', cwd, procStart: Date.now() - 5000, version: '2.1.294' });
  const bad = checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false });
  assert.equal(bad.length, 1);
  assert.equal(bad[0].claudeId, 'orch-old-ver');
  assert.match(bad[0].reason, new RegExp(MIN_CLAUDE_VERSION));

  // Unreadable sessions/<pid>.json also blocks.
  fs.writeFileSync(path.join(claude, 'sessions/99992.json'), '{corrupt');
  const bad2 = checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false });
  assert.equal(bad2.length, 2);
  fs.unlinkSync(path.join(claude, 'sessions/99992.json'));

  // Upgrading process version to 2.1.295 passes.
  writeSessionFile(claude, 99991, { sessionId: 'orch-old-ver', cwd, procStart: Date.now() - 5000, version: '2.1.295' });
  assert.deepEqual(checkLiveClaudeVersions([{ name: 'claude', dir: claude }], { knownSessionIds: new Set(['orch-old-ver']), checkAlive: false }), []);
});

test('U27 three-axis classification, probe root isolation, crash-safe retargeting, completion receipts, registry corruption and U25 direct work transition', t => {
  const { home, monoRoot, claude, depot } = makeTempHome(t);
  const { readyFile, packC, packD } = writePub0Install(monoRoot, claude, depot, '0.75.1');
  const workReadyBefore = fs.readFileSync(readyFile, 'utf8');
  const workSettingsBefore = fs.readFileSync(path.join(claude, 'settings.json'), 'utf8');

  // Create two isolated probe roots (cand1 and cand2) in the same temporary HOME.
  const prodRoot = path.join(home, 'Mono');
  fs.mkdirSync(path.join(prodRoot, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(prodRoot, '.git'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: prodRoot });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: prodRoot });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git'], { cwd: prodRoot });
  atomicJson(path.join(prodRoot, '.agents/mono-workflow.config.json'), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  execFileSync('git', ['add', '.'], { cwd: prodRoot });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: prodRoot });
  const anchor = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: prodRoot, encoding: 'utf8' }).trim();
  const regFile = path.join(home, 'probe-products.json');
  atomicJson(regFile, [{
    product: 'mono-agent-workflow',
    productRoot: prodRoot,
    repository: 'darkdepot/mono',
    anchor,
    copies: [],
    teamName: 'Mono',
    teamKey: 'MONO',
    teamId: '5042d156-099a-4bcd-8880-447b1dea2ebe',
    workspace: 'darkdepot',
    probe: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
  }]);

  const root1 = probeRootFor(home, 'cand1');
  const root2 = probeRootFor(home, 'cand2');
  reserveTestSession(monoRoot, { workbenchId: 'wb-acc-1', claudeId: 'cl-acc-1', profile: 'claude', purpose: 'acceptance', root: root1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-acc-2', claudeId: 'cl-acc-2', profile: 'claude', purpose: 'acceptance', root: root1 });
  reserveTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'probe', root: root2 });

  // Purpose cannot upgrade from probe -> acceptance; can downgrade acceptance -> probe.
  assert.throws(() => reserveTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'acceptance', root: root2 }), /нельзя перевести/);

  const probe1 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand1',
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [
        { claudeId: 'cl-acc-1', workbenchId: 'wb-acc-1', profile: 'claude', purpose: 'acceptance' },
        { claudeId: 'cl-acc-2', workbenchId: 'wb-acc-2', profile: 'claude', purpose: 'acceptance' },
      ],
    },
    packRoot: REPO_ROOT,
  });
  const probe2 = prepareLabeledProbe({
    home, workRoot: monoRoot, registry: regFile, label: 'cand2',
    manifest: {
      product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' },
      sessions: [
        { claudeId: 'cl-prb-1', workbenchId: 'wb-prb-1', profile: 'claude', purpose: 'probe' },
      ],
    },
    packRoot: REPO_ROOT,
  });

  // Independent numbering per probe root; working ready.json untouched; foreign settings untouched;
  // MONO-1122: no global mono-workbench-u3 PreToolUse hook is injected.
  assert.equal(probe1.publication.number, 1);
  assert.equal(probe2.publication.number, 1);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), workReadyBefore);
  const settingsNow = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
  assert.equal(settingsNow.custom, 'preserve-me');
  assert.equal(settingsNow.hooks.PreToolUse.some(e => isTaggedU3Entry(e)), false);

  // Crash-safe retargeting: move cl-acc-1 from cand1 -> cand2, verify repeat-safety.
  retargetTestSession(monoRoot, { claudeId: 'cl-acc-1', fromRoot: root1, toRoot: root2 });
  retargetTestSession(monoRoot, { claudeId: 'cl-acc-1', fromRoot: root1, toRoot: root2 });
  assert.equal(readProbeManifest(root2).manifest.sessions.some(s => s.claudeId === 'cl-acc-1'), true);
  assert.equal(readProbeManifest(root1).manifest.sessions.some(s => s.claudeId === 'cl-acc-1'), false);

  // Session in registry whose manifest row is missing -> isolated ONLY for that ID; genuine work session unaffected!
  reserveTestSession(monoRoot, { workbenchId: 'wb-orphan', claudeId: 'cl-orphan', profile: 'claude', purpose: 'probe', root: root2 });
  const clsOrphan = classifySession({ home, claudeId: 'cl-orphan', profile: 'claude' });
  assert.equal(clsOrphan.membership, 'isolated');
  const clsWork = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsWork.membership, 'work');
  assert.equal(clsWork.freshness, 'transitioning'); // unknown time -> transitioning

  // Mismatched registration closes session and recalculates when restored.
  const clsBadAuth = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', authentic: false, knownOrchestrator: true });
  assert.equal(clsBadAuth.authentic, false);

  // Publish work publication 1 (carries testIds from registry).
  const pub0 = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  const packC2 = writeFakePack(path.join(claude, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const packD2 = writeFakePack(path.join(depot, 'plugins/cache/mono-marketplace/mono', '0.76.0'), '0.76.0');
  const workReady1 = { productRoot: null, packRoot: packC2, packRoots: { claude: packC2, 'claude-depot': packD2 }, mode: 'work', version: '0.76.0', products: [], owners: [] };
  atomicJson(readyFile, workReady1);
  atomicJson(path.join(monoRoot, 'landing/install/v0.76.0.progress.json'), { outcome: 'installed', pauseActive: false });
  preparePublication({ root: monoRoot, home, mode: 'work', ready: workReady1, readyBytes: fs.readFileSync(readyFile, 'utf8'), packSha256: 'e'.repeat(40), monoRoot, previousPublication: pub0 });
  const workPub1 = markPublicationReady({ root: monoRoot, home, mode: 'work' });
  assert.ok(workPub1.testIds.includes('cl-acc-1'));
  assert.ok(workPub1.testIds.includes('cl-prb-1'));

  // U25: acceptance session cl-acc-1 (in cand2) can target ready work publication 1 directly,
  // whereas probe session cl-prb-1 is refused work adoption. Candidate-2 adoption does NOT unlock work pub 1.
  const clsAcc1 = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsAcc1.membership, 'probe');
  assert.equal(clsAcc1.purpose, 'acceptance');
  const u25Work = resolveSessionPublication({ home, classification: clsAcc1, workPublication: workPub1, requestedMode: 'work' });
  assert.equal(u25Work.ok, true);
  assert.equal(u25Work.u25DirectWork, true);
  assert.equal(u25Work.publication.number, 1);

  const clsPrb1 = classifySession({ home, claudeId: 'cl-prb-1', profile: 'claude', knownOrchestrator: true });
  const prbOnWork = resolveSessionPublication({ home, classification: clsPrb1, workPublication: workPub1, requestedMode: 'work' });
  assert.equal(prbOnWork.ok, false);
  assert.equal(prbOnWork.isolated, true);

  // Corrupt registry before selection stops work install when live probe roots exist.
  const regPath = path.join(monoRoot, 'workbench/test-registry.json');
  const savedReg = fs.readFileSync(regPath, 'utf8');
  fs.writeFileSync(regPath, '{broken');
  assert.throws(() => checkRegistryBeforeSelection(monoRoot, home), /повреждён/);

  // After switch: losing registry & manifest still isolates test ID via publication.testIds while genuine work session keeps working!
  const clsAccAfterLoss = classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsAccAfterLoss.membership, 'isolated');
  const clsWorkAfterLoss = classifySession({ home, claudeId: 'cl-genuine-work', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsWorkAfterLoss.membership, 'work');
  fs.writeFileSync(regPath, savedReg);

  // 1/6 missing from intact registry + manifest: still isolated by publication.testIds!
  const intact = JSON.parse(savedReg);
  const droppedAcc2 = intact.entries.filter(e => e.claudeId !== 'cl-acc-2');
  atomicJson(regPath, { schema: 1, entries: droppedAcc2, digest: crypto.createHash('sha256').update(JSON.stringify(droppedAcc2.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))))).digest('hex') });
  const m1 = readProbeManifest(root1).manifest;
  writeProbeManifest(root1, { ...m1, sessions: m1.sessions.filter(s => s.claudeId !== 'cl-acc-2') });
  assert.equal(readTestRegistry(monoRoot).status, 'ok');
  const clsDropped = classifySession({ home, claudeId: 'cl-acc-2', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsDropped.membership, 'isolated');
  fs.writeFileSync(regPath, savedReg);

  // Completion receipt beats handedOver, works even without registry/manifest/set (e.g. fresh 0.75.1 chat retired before next pub),
  // ignores corrupted receipt contents, and sets allowTestRoleOnly=true!
  const ret = retireTestSession(monoRoot, { workbenchId: 'wb-0751', claudeId: 'cl-0751', profile: 'claude', purpose: 'probe' });
  assert.equal(fs.existsSync(ret.receipt), true);
  // Corrupt receipt bytes -> must NOT block install or other sessions!
  fs.writeFileSync(ret.receipt, '<<<corrupt non-json bytes>>>');
  assert.equal(listRetiredReceipts(monoRoot).some(r => r.claudeId === 'cl-0751'), true);
  // Remove registry & manifests -> receipt STILL isolates cl-0751 with allowTestRoleOnly=true!
  fs.unlinkSync(regPath);
  const clsReceiptOnly = classifySession({ home, claudeId: 'cl-0751', profile: 'claude', knownOrchestrator: true });
  assert.equal(clsReceiptOnly.membership, 'isolated');
  assert.equal(clsReceiptOnly.allowTestRoleOnly, true);
  assert.equal(clsReceiptOnly.retired, true);
  fs.writeFileSync(regPath, savedReg);

  // Receipt unconditionally beats handedOver=true in registry!
  const regWithHandover = JSON.parse(savedReg);
  const acc1Row = regWithHandover.entries.find(e => e.claudeId === 'cl-acc-1');
  acc1Row.handedOver = true;
  const canonicalSorted = JSON.stringify(regWithHandover.entries.map(e => Object.fromEntries(Object.keys(e).sort().map(k => [k, e[k]]))));
  atomicJson(regPath, { schema: 1, entries: regWithHandover.entries, digest: sha256(canonicalSorted) });
  assert.equal(classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude' }).membership, 'work');
  // Create ONLY the receipt (simulating crash before updating registry): receipt overrides handedOver!
  fs.writeFileSync(receiptFile(monoRoot, 'wb-acc-1', 'cl-acc-1'), '');
  assert.equal(classifySession({ home, claudeId: 'cl-acc-1', profile: 'claude' }).membership, 'isolated');

  // Out-of-process probe cleanup removes ONLY its labeled entry (repeat-safe), preserving work & foreign settings;
  // U12 delivery ban stays until all listed test IDs have completion receipts!
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand1' });
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand1' }); // repeat-safe
  cleanupLabeledProbe({ home, workRoot: monoRoot, label: 'cand2' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')).hooks.PreToolUse.some(isU12DeliveryBanEntry), true,
    'U12 delivery ban must stay until every listed ID has a completion receipt');
  retireTestSession(monoRoot, { workbenchId: 'wb-acc-2', claudeId: 'cl-acc-2', profile: 'claude', purpose: 'acceptance' });
  retireTestSession(monoRoot, { workbenchId: 'wb-prb-1', claudeId: 'cl-prb-1', profile: 'claude', purpose: 'probe' });
  assert.equal(removeU12DeliveryBanHook(path.join(claude, 'settings.json'), monoRoot).removed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')), JSON.parse(workSettingsBefore));

  // Without live probe roots, corrupt registry does NOT block install and testIds carries forward from prior publication!
  fs.rmSync(path.join(home, '.mono-agent-workflow/workbench-probes'), { recursive: true, force: true });
  fs.writeFileSync(regPath, '{corrupt');
  assert.doesNotThrow(() => checkRegistryBeforeSelection(monoRoot, home));
  const carried = collectTestIds({ monoRoot, priorPublication: workPub1 });
  assert.ok(carried.testIds.includes('cl-acc-1'));
  assert.ok(carried.testIds.includes('cl-0751')); // picked up from receipt even with corrupt registry!
});

test('Transitioning chat refusals never advise opening a new chat (T2 item 10), keeping advice only where adoption cannot help', () => {
  const hostMsg = diagnostic('handoff', new Error('нет подтверждения'), 'mono').message;
  assert.doesNotMatch(hostMsg, /откройте новый чат|начните новую сессию/u);

  assert.throws(() => checkWorkbenchRole({ roles: {} }, 'mono-test', 'bad'), error => {
    assert.doesNotMatch(error.message, /откройте новый чат/u);
    return true;
  });

  const hookSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/workbench-hook.mjs'), 'utf8');
  assert.doesNotMatch(hookSource, /откройте новый чат|process\.exit\(2\)/u);
  const installSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/workbench-install.mjs'), 'utf8');
  assert.doesNotMatch(installSource, /откройте новый чат/u);

  // U3 guidance forbids telling the owner or opening a new chat.
  assert.doesNotMatch(U3_REFUSAL_GUIDANCE, /новый чат/u);
  assert.match(U3_REFUSAL_GUIDANCE, /владельцу ничего не пересказывай/u);

  // NOT_INSTALLED retains "откройте новый чат" because Mono is not installed yet (adoption cannot help).
  assert.match(NOT_INSTALLED, /откройте новый чат/u);
});

test('MONO-1133: inspectJournalIdentity recognizes both new mono:orchestrator and 0.81.0 mono:orchestrate sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wb-081-'));
  try {
    for (const [label, skill] of [['0.81.0 mono:orchestrate', 'mono:orchestrate'], ['0.81.0 bare orchestrate', 'orchestrate'], ['new mono:orchestrator', 'mono:orchestrator'], ['new bare orchestrator', 'orchestrator']]) {
      const file = path.join(dir, `${label.replace(/[^a-z0-9]+/gi, '-')}.jsonl`);
      const row = {
        sessionId: 'sess-1',
        timestamp: '2026-12-23T12:00:00.000Z',
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] },
      };
      fs.writeFileSync(file, `${JSON.stringify(row)}\n`);
      const parsed = inspectJournalIdentity(file, 'sess-1');
      assert.equal(parsed.readable, true, label);
      assert.deepEqual(parsed.role, { inScope: true, kind: 'orchestrator', source: 'skill' }, label);
    }
    for (const [idx, promptText] of [
      '/mono:orchestrate',
      '/mono:orchestrator',
      'mono:orchestrate',
      'mono:orchestrator',
      'mono:orchestrator веди проекты',
      '<command-message>mono:orchestrator</command-message>\n<command-name>/mono:orchestrator</command-name>',
      '<command-message>mono:orchestrate</command-message>',
    ].entries()) {
      const promptFile = path.join(dir, `prompt-${idx}.jsonl`);
      fs.writeFileSync(promptFile, `${JSON.stringify({ sessionId: `sess-p-${idx}`, timestamp: '2026-12-23T12:00:00.000Z', type: 'user', message: { content: promptText } })}\n`);
      assert.deepEqual(
        inspectJournalIdentity(promptFile, `sess-p-${idx}`).role,
        { inScope: true, kind: 'orchestrator', source: 'first-prompt' },
        `invocation must assign orchestrator role: ${promptText}`
      );
    }

    // Questions or ordinary mentions of mono:orchestrator/orchestrator must NEVER assign orchestrator role.
    for (const [idx, question] of [
      'Как устроен mono:orchestrator?',
      'Как устроен /mono:orchestrator?',
      'Что делает orchestrator в Mono?',
      'Объясни mono:orchestrate',
      '/mono:orchestrator?',
      'mono:orchestrator?',
      'mono:orchestrator — как он работает?',
    ].entries()) {
      const qFile = path.join(dir, `question-${idx}.jsonl`);
      fs.writeFileSync(qFile, `${JSON.stringify({ sessionId: `sess-q-${idx}`, timestamp: '2026-12-23T12:00:00.000Z', type: 'user', message: { content: question } })}\n`);
      assert.deepEqual(
        inspectJournalIdentity(qFile, `sess-q-${idx}`).role,
        { inScope: false, kind: 'ordinary', source: null },
        `question must stay ordinary: ${question}`
      );
    }

    // MONO-1121: large (>1 MiB) transcripts read only head + tail windows without parsing the whole middle.
    const bigFile = path.join(dir, 'large-transcript.jsonl');
    const firstRow = JSON.stringify({ sessionId: 'sess-big', timestamp: '2026-12-23T10:00:00.000Z', type: 'user', message: { content: 'обычный старт' } });
    const filler = JSON.stringify({ sessionId: 'sess-big', timestamp: '2026-12-23T10:05:00.000Z', type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(8000) }] } });
    const tailSkill = JSON.stringify({ sessionId: 'sess-big', timestamp: '2026-12-23T11:00:00.000Z', type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'mono:orchestrator' } }] } });
    fs.writeFileSync(bigFile, `${firstRow}\n${`${filler}\n`.repeat(150)}${tailSkill}\n`);
    assert.ok(fs.statSync(bigFile).size > 1024 * 1024);
    const bigParsed = inspectJournalIdentity(bigFile, 'sess-big');
    assert.equal(bigParsed.readable, true);
    assert.equal(bigParsed.firstRowMs, Date.parse('2026-12-23T10:00:00.000Z'));
    assert.deepEqual(bigParsed.role, { inScope: true, kind: 'orchestrator', source: 'skill' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
