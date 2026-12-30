import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs'; // moves HOME and TMPDIR outside /tmp and the user temp, both writable for Codex
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installCodexStableEntry } from './codex-entry.mjs';
import { commentsPath, decisionRoots, evidenceStorage, readProductCatalogs, recordProductCatalog, workerGrants } from './decision-storage.mjs';
import { installAgyStableEntry, installClaudeStableEntry } from './host-entry.mjs';
import { currentName, currentNames, folderProduct, formerName, installerFolder, linkShortName, monoHome, monoHomeShell, productFolder, settleMonoHome } from './mono-home.mjs';
import { liveRunRequestHeads, openHostRun, readCiFallback, readLiveRun, readScreenCheck, readScreenItems, recoverHostRun, writeCiFallback, writeLiveRun, writeLiveRunRequest, writeScreenFindings, writeScreenItems } from './review-rounds.mjs';
import { installBindings, workbenchLocation } from './workbench-install.mjs';
import { checkWatcher } from './workbench-products.mjs';
import { fixtureGitEnv, fixtureProduct } from './fixtures/workbench.mjs';
import { atomicJson, durableDirectory, findMonoStateRoot, readJson } from './runtime.mjs';

const OLD = '.mono-agent-workflow', NEW = '.mono', PRODUCT = 'mono-agent-workflow';
function makeHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
const folder = (home, ...names) => fs.mkdirSync(path.join(home, ...names), { recursive: true });
const link = (home, name, target) => fs.symlinkSync(target, path.join(home, name));
// A moved home built by hand, independent of settleMonoHome: both levels renamed, the old names stay as links.
function move(home) {
  fs.rmSync(path.join(home, NEW), { force: true });
  fs.renameSync(path.join(home, OLD), path.join(home, NEW));
  link(home, OLD, NEW);
  const installer = path.join(home, NEW, 'orchestrator', PRODUCT);
  if (!fs.existsSync(installer)) return;
  fs.renameSync(installer, path.join(home, NEW, 'orchestrator/mono'));
  link(path.dirname(installer), PRODUCT, 'mono');
}

const LAYOUTS = [
  ['a clean home', () => {}, NEW, 'mono'],
  ['only the old folder', home => folder(home, OLD, 'orchestrator', PRODUCT), OLD, PRODUCT],
  ['the old folder without an installer folder', home => folder(home, OLD), OLD, 'mono'],
  ['the old folder and the short link', home => { folder(home, OLD, 'orchestrator', PRODUCT); link(home, NEW, OLD); }, OLD, PRODUCT],
  ['~/.mono with a link at the old name', home => { folder(home, OLD, 'orchestrator', PRODUCT); move(home); }, NEW, 'mono'],
  ['a link at the old name to ~/.mono without the orchestrator', home => { folder(home, NEW, 'decisions'); link(home, OLD, NEW); }, NEW, 'mono'],
  ['a foreign ~/.mono with a registry', home => { folder(home, NEW, 'registry'); folder(home, OLD, 'orchestrator', PRODUCT); }, OLD, PRODUCT],
  ['an empty old folder beside our ~/.mono', home => { folder(home, OLD); folder(home, NEW, 'orchestrator'); }, NEW, 'mono'],
  ['two full folders', home => { folder(home, OLD, 'orchestrator', PRODUCT); folder(home, NEW, 'orchestrator', PRODUCT); }, NEW, PRODUCT],
  ['the old folder is a link to another disk', home => { folder(home, 'disk/orchestrator', PRODUCT); link(home, OLD, 'disk'); }, 'disk', PRODUCT],
  ['the old folder is a link to another disk with the short link', home => { folder(home, 'disk/orchestrator', PRODUCT); link(home, OLD, 'disk'); link(home, NEW, OLD); }, 'disk', PRODUCT],
  ['~/.mono is a link to another disk', home => { folder(home, 'disk/orchestrator/mono'); link(home, NEW, 'disk'); }, 'disk', 'mono'],
  ['~/.mono is a link to an empty folder on another disk', home => { folder(home, 'disk'); link(home, NEW, 'disk'); }, 'disk', 'mono'],
  ['~/.mono is a link to another disk with the old compat link', home => { folder(home, 'disk/orchestrator/mono'); link(home, NEW, 'disk'); link(home, OLD, NEW); }, 'disk', 'mono'],
];
for (const [name, prepare, expected, installer] of LAYOUTS) {
  test(`the Mono folder: ${name}`, t => {
    const home = makeHome(t);
    prepare(home);
    const before = fs.readdirSync(home).sort();
    assert.equal(monoHome(home), path.join(home, expected));
    assert.equal(installerFolder(home), path.join(home, expected, 'orchestrator', installer));
    assert.equal(productFolder(path.join(home, 'orchestrator'), 'demo'), path.join(home, 'orchestrator/demo'));
    const shell = execFileSync('/bin/sh', ['-s'], { input: `set -eu\n${monoHomeShell}\nprintf '%s\\n' "$mono" "$installer"\n`, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.deepEqual(shell.trim().split('\n'), [monoHome(home), installerFolder(home)], 'the shell of another machine follows the same rule');
    assert.deepEqual(fs.readdirSync(home).sort(), before, 'the rule creates nothing');
  });
}

const BROKEN_LINKS = [
  ['old link to missing disk', home => link(home, OLD, 'disk')],
  ['old link to missing disk with short compat link', home => { link(home, OLD, 'disk'); link(home, NEW, OLD); }],
  ['~/.mono link to missing disk', home => link(home, NEW, 'disk')],
  ['~/.mono link to missing disk with old compat link', home => { link(home, NEW, 'disk'); link(home, OLD, NEW); }],
];
for (const [name, prepare] of BROKEN_LINKS) {
  test(`MONO-1281: broken link stops clearly and creates nothing: ${name}`, t => {
    const home = makeHome(t);
    prepare(home);
    const before = snapshot(home);
    assert.throws(() => monoHome(home), /^Error: Диск с папкой Mono недоступен:/u);
    assert.throws(() => installerFolder(home), /^Error: Диск с папкой Mono недоступен:/u);
    assert.throws(() => settleMonoHome(home, free), /^Error: Диск с папкой Mono недоступен:/u);
    let shellErr = null;
    try {
      execFileSync('/bin/sh', ['-s'], { input: `set -eu\n${monoHomeShell}\nprintf '%s\\n' "$mono" "$installer"\n`, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { shellErr = error; }
    assert.ok(shellErr && shellErr.status !== 0, 'shell stops on broken link');
    assert.match(shellErr.stderr, /Диск с папкой Mono недоступен:/u);
    assert.deepEqual(snapshot(home), before, 'broken link creates no folder and stays untouched');
  });
}

test('the short link appears only beside a real old folder and never replaces anything', t => {
  const home = makeHome(t), target = () => fs.readlinkSync(path.join(home, NEW));
  linkShortName(home);
  assert.deepEqual(fs.readdirSync(home), []);
  folder(home, OLD, 'orchestrator');
  linkShortName(home); linkShortName(home);
  assert.equal(target(), OLD);
  assert.equal(monoHome(home), path.join(home, OLD));
  fs.rmSync(path.join(home, NEW));
  folder(home, NEW, 'registry');
  linkShortName(home);
  assert.deepEqual(fs.readdirSync(path.join(home, NEW)), ['registry']);
  linkShortName(path.join(home, 'missing')); // a failure is not an error
});

test('only the own link of Mono is rewritten', t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names);
  folder(home, OLD, 'orchestrator', PRODUCT);
  link(home, NEW, OLD);
  assert.equal(currentName(at(NEW, 'decisions/new.json')), at(OLD, 'decisions/new.json'));
  assert.equal(currentName(at(OLD, 'x')), at(OLD, 'x'));
  move(home);
  assert.equal(currentName(at(OLD, 'orchestrator', PRODUCT, 'workers.json')), at(NEW, 'orchestrator/mono/workers.json'));
  assert.equal(currentName(at('repo', PRODUCT)), at('repo', PRODUCT));
  link(at(NEW), 'foreign', home);
  assert.equal(currentName(at(OLD, 'foreign/x')), at(NEW, 'foreign/x'));
  for (const value of [undefined, null, '', 'relative']) assert.equal(currentName(value), value);
  assert.equal(findMonoStateRoot(at(OLD, 'orchestrator/demo')), at(NEW));
  assert.deepEqual(currentNames({ a: [at(OLD, 'x'), 1, null], b: { c: 'text' } }), { a: [at(NEW, 'x'), 1, null], b: { c: 'text' } });
  assert.deepEqual([OLD, NEW].map(name => folderProduct(currentName(at(name, 'orchestrator', PRODUCT)))), ['mono', 'mono']);
  durableDirectory(at(NEW, 'logs'));
  assert.ok(fs.existsSync(at(NEW, '.metadata_never_index')));
});

test('state saved with old paths works by both names after the move, and Codex gets no links', t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names), env = {};
  const root = at(OLD, 'orchestrator', PRODUCT), evidence = at(OLD, 'evidence', PRODUCT), worktree = at('worktree');
  const reports = path.join(root, 'reports'), attempt = path.join(root, 'dispatch/M-1-a1');
  for (const dir of [reports, evidence, attempt, worktree, at(OLD, 'decisions')]) fs.mkdirSync(dir, { recursive: true });
  const grants = { workerWritableRoots: [reports, worktree], worktree, evidenceRoot: evidence, transport: 'codex-cli' };
  atomicJson(path.join(attempt, 'pins.json'), { ...grants, root });
  atomicJson(path.join(root, 'workers.json'), { 'M-1': { issue: 'M-1', attempt: 1, ...grants, pins: { file: path.join(attempt, 'pins.json') } } });
  atomicJson(at(OLD, 'decisions/comments.json'), []);
  recordProductCatalog(path.dirname(root), { home, env });
  const saved = fs.readFileSync(path.join(root, 'workers.json'), 'utf8'), savedCatalogs = readJson(at(OLD, 'product-catalogs.json')).catalogs;
  link(home, NEW, OLD);
  const check = (real, installer) => {
    for (const name of [OLD, NEW]) for (const last of new Set([PRODUCT, installer])) {
      const given = at(name, 'orchestrator', last);
      const rights = workerGrants(given, { home, env });
      assert.ok(rights.includes(at(real, 'orchestrator', installer, 'reports')) && rights.includes(worktree));
      for (const dir of rights.filter(dir => fs.existsSync(dir))) assert.equal(fs.realpathSync(dir), dir, 'a write permission through a link');
      assert.equal(evidenceStorage(at(name, 'evidence', PRODUCT), rights, 'codex-cli', { home, env }), at(real, 'evidence', PRODUCT));
      assert.equal(commentsPath(at(name, 'decisions/comments.json'), '--owner-comments', rights, { home }), at(real, 'decisions/comments.json'));
      assert.throws(() => evidenceStorage(at(name, 'orchestrator', last, 'reports'), rights, 'codex-cli', { home, env }), /no overlapping grants/);
    }
    assert.deepEqual(readProductCatalogs([], { home, env }).catalogs, [at(real, 'orchestrator')]);
    assert.equal(decisionRoots([], { home }).service, at(real, 'decisions'));
  };
  check(OLD, PRODUCT);
  assert.equal(formerName(root), root);
  move(home);
  check(NEW, 'mono');
  assert.equal(formerName(installerFolder(home)), root);
  assert.equal(fs.readFileSync(at(NEW, 'orchestrator/mono/workers.json'), 'utf8'), saved, 'saved records are not rewritten');
  recordProductCatalog(at(NEW, 'orchestrator'), { home, env });
  assert.deepEqual(readJson(at(NEW, 'product-catalogs.json')).catalogs, savedCatalogs, 'a repeated install keeps the saved catalogs');
  assert.throws(() => commentsPath(at('worktree/c.json'), '--owner-comments', [], { home }), error => error.message.includes(at(NEW, 'decisions')));
  fs.symlinkSync(at(NEW, 'evidence'), at(NEW, 'linked'));
  assert.throws(() => evidenceStorage(at(NEW, 'linked', PRODUCT), [], 'codex-cli', { home, env }), /without symlinks/);
});

// A saved record and a fresh one name the same attempt by different paths; both directions must meet.
test('checks recorded on either side of the move are read on the other', async t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names), head = 'a'.repeat(40), later = 'b'.repeat(40);
  const root = at(OLD, 'orchestrator/demo'), evidence = at(OLD, 'evidence/demo'), file = path.join(root, 'dispatch/M-1-a1/pins.json');
  atomicJson(file, { screenCheck: true, evidenceRoot: evidence });
  atomicJson(path.join(path.dirname(file), 'snapshot/design.json'), { images: 'v1' });
  atomicJson(path.join(root, 'workers.json'), { 'M-1': { issue: 'M-1', attempt: 1 } });
  atomicJson(path.join(evidence, 'history/earlier.json'), { receipt: { producer: 'gate-review-v3', pins: { file }, collectionId: `preflight-collect:${later}:1` } });
  const before = { file, digest: 'd'.repeat(64) }, id = `preflight-collect:${head}:1`;
  const write = (sha, pins) => {
    writeScreenItems(sha, [{ id: 'L', kind: 'look', artboard: 'settings', mode: 'default', source: 'design', expectation: 'Same.' }], pins);
    writeScreenFindings(sha, [{ id: 'L', outcome: 'passed', evidence: [pins.file] }], 'report', pins);
    writeLiveRunRequest(sha, pins, id);
    assert.deepEqual(liveRunRequestHeads(pins), [sha]);
    writeCiFallback(sha, 'CI is down', pins);
  };
  const read = (sha, pins) => {
    assert.ok(readScreenItems(sha, pins)); assert.ok(readScreenCheck(sha, pins)); assert.ok(readCiFallback(sha, pins));
    assert.deepEqual(liveRunRequestHeads(pins), [sha]);
    writeLiveRun({ head: sha, outcome: 'passed', report: 'https://linear.app/demo/issue/M-1/task#comment-1' }, pins);
    for (const known of [before, pins]) assert.ok(readLiveRun(sha, known));
    fs.rmSync(path.join(path.dirname(path.dirname(path.dirname(pins.file))), 'consumed/M-1-a1/live-run-request'), { recursive: true, force: true });
  };
  write(head, before);
  openHostRun(evidence, id, file);
  move(home);
  const after = { ...before, file: at(NEW, 'orchestrator/demo/dispatch/M-1-a1/pins.json') };
  read(head, after);
  write(later, after);
  read(later, before);
  assert.equal(await recoverHostRun(at(NEW, 'evidence/demo'), id, after.file), 'host run interrupted', 'an interrupted full check finds its evidence untouched');
  assert.deepEqual(fs.readdirSync(at(NEW, 'evidence/demo/history')), ['earlier.json']);
  assert.equal(fs.existsSync(at(NEW, 'evidence/demo/quarantine')), false);
});

test('the installer folder is accepted by its short name', t => {
  const home = makeHome(t);
  folder(home, OLD, 'orchestrator', PRODUCT); link(home, NEW, OLD);
  assert.equal(workbenchLocation({ home, root: path.join(home, NEW, 'orchestrator', PRODUCT) }).root, path.join(home, OLD, 'orchestrator', PRODUCT));
});

test('command arguments reach a script with the real folder name', t => {
  const home = makeHome(t), script = path.join(home, 'args.mjs');
  folder(home, OLD, 'orchestrator');
  link(home, NEW, OLD);
  fs.writeFileSync(script, `await import(${JSON.stringify(path.join(import.meta.dirname, 'runtime.mjs'))}); console.log(JSON.stringify(process.argv.slice(2)));`);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
  assert.deepEqual(run('--root', path.join(home, NEW, 'orchestrator/x'), `--log=${path.join(home, NEW, 'a')}`, 'text about .mono'),
    ['--root', path.join(home, OLD, 'orchestrator/x'), `--log=${path.join(home, OLD, 'a')}`, 'text about .mono']);
});

test('installed resolve.mjs files find the release on a clean, an old and a moved home', t => {
  const homes = [
    ...([LAYOUTS[0], LAYOUTS[1], LAYOUTS[3], LAYOUTS[4], LAYOUTS[9], LAYOUTS[11]].map(layout => [layout, () => makeHome(t)])),
    // MONO-1437: a checkout (and its temp home) living inside ~/.mono must not break the moved-home pointer.
    [LAYOUTS[4], () => { const dir = path.join(makeHome(t), NEW, 'repo', 'home'); fs.mkdirSync(dir, { recursive: true }); return dir; }],
  ];
  for (const [[name, prepare, expected], createHome] of homes) {
    const home = createHome();
    prepare(home);
    const pack = path.join(home, expected, 'releases', 'a'.repeat(40)), claude = path.join(home, '.claude'), codex = path.join(home, '.codex');
    for (const dir of [claude, codex, path.join(home, '.gemini/config'), path.join(pack, 'skills/ship')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(pack, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(pack, 'skills/ship/SKILL.md'), '# ship\n');
    // After a move the pointer still names the old path.
    const pointer = expected === NEW && fs.existsSync(path.join(home, OLD)) ? path.join(home, OLD, 'releases', 'a'.repeat(40)) : pack;
    atomicJson(path.join(home, expected, 'releases/current.json'), { schema: 1, sequence: 1, version: '1.0.0', tag: 'v1.0.0', commit: 'a'.repeat(40), packRoot: pointer });
    const scripts = [
      [installClaudeStableEntry({ home, profileDir: claude }).resolverScript, '--host', 'claude'],
      [installAgyStableEntry({ home }).resolverScript, '--host', 'agy'],
      [installCodexStableEntry({ home, codexHome: codex }).resolverScript],
    ];
    for (const [script, ...args] of scripts) {
      const found = JSON.parse(execFileSync(process.execPath, [script, 'resolve', '--home', home, '--skill', 'ship', ...args], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' }));
      assert.equal(fs.realpathSync(found.packRoot), pack, `${name}: ${script}`);
      assert.equal(found.version, '1.0.0');
    }
  }
});

test('MONO-1253: evidence, design and orchestrator folders of Mono: the real older one, else the new', t => {
  const home = makeHome(t);
  for (const parent of ['orchestrator', 'evidence', 'design']) {
    const root = path.join(home, parent), expect = name => {
      for (const product of ['mono', PRODUCT]) assert.equal(productFolder(root, product), path.join(root, name));
    };
    expect('mono');
    folder(home, parent, PRODUCT);
    expect(PRODUCT);
    fs.renameSync(path.join(root, PRODUCT), path.join(root, 'mono'));
    link(root, PRODUCT, 'mono');
    expect('mono');
  }
});

// Every entry of a folder with its type, link target or content; links are not followed.
const snapshot = (dir, at = '') => Object.assign({}, ...fs.readdirSync(path.join(dir, at), { withFileTypes: true }).map(entry => {
  const name = path.join(at, entry.name), file = path.join(dir, name);
  if (entry.isDirectory()) return { [name]: 'folder', ...snapshot(dir, name) };
  return { [name]: entry.isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : fs.readFileSync(file, 'utf8') };
}));
const write = (home, name, text = name) => { folder(home, path.dirname(name)); fs.writeFileSync(path.join(home, name), text); };
const oldHome = home => {
  for (const parent of ['orchestrator', 'evidence', 'design']) write(home, `${OLD}/${parent}/${PRODUCT}/data`, parent);
  write(home, `${OLD}/orchestrator/demo/data`, 'demo');
  link(home, NEW, OLD);
};
const MOVED = (() => {
  const layout = { [OLD]: `-> ${NEW}`, [NEW]: 'folder', [`${NEW}/orchestrator/demo`]: 'folder', [`${NEW}/orchestrator/demo/data`]: 'demo' };
  for (const parent of ['orchestrator', 'evidence', 'design']) Object.assign(layout, {
    [`${NEW}/${parent}`]: 'folder', [`${NEW}/${parent}/mono`]: 'folder', [`${NEW}/${parent}/mono/data`]: parent, [`${NEW}/${parent}/${PRODUCT}`]: '-> mono',
  });
  return layout;
})();
const free = () => null;

test('MONO-1254: the move renames both levels once, waits for running work and finishes after a stop at any point', t => {
  const home = makeHome(t);
  oldHome(home);
  const before = snapshot(home);
  assert.deepEqual(settleMonoHome(home, () => 'busy'), { state: 'later', reason: 'busy' });
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(settleMonoHome(home, free), { state: 'moved' });
  assert.deepEqual(snapshot(home), MOVED);
  assert.deepEqual(settleMonoHome(home, () => assert.fail('nothing to move')), { state: 'done' });
  assert.deepEqual(snapshot(home), MOVED);

  // Stop before every single change of the file system in turn, then run once more.
  for (let stop = 1; ; stop++) {
    const home = makeHome(t), saved = {};
    oldHome(home);
    let step = 0, finished = false;
    for (const name of ['unlinkSync', 'renameSync', 'symlinkSync']) {
      saved[name] = fs[name];
      fs[name] = (...args) => { if (++step >= stop) throw new Error('stopped'); return saved[name](...args); };
    }
    try { settleMonoHome(home, free); finished = true; } catch (error) { assert.equal(error.message, 'stopped'); }
    finally { Object.assign(fs, saved); }
    if (finished) { assert.equal(stop, 10, 'one unlink, four renames and four links'); break; }
    assert.equal(fs.readFileSync(path.join(monoHome(home), 'orchestrator/demo/data'), 'utf8'), 'demo', `the data is found after a stop at ${stop}`);
    assert.equal(fs.readFileSync(path.join(installerFolder(home), 'data'), 'utf8'), 'orchestrator');
    settleMonoHome(home, free);
    assert.deepEqual(snapshot(home), MOVED, `stopped at ${stop}`);
  }
});

test('MONO-1254: a folder whose old name cannot become a link goes back at once', t => {
  for (const failing of [`${OLD}`, `${NEW}/evidence/${PRODUCT}`]) {
    const home = makeHome(t), symlink = fs.symlinkSync;
    oldHome(home);
    const before = snapshot(home), from = path.join(home, failing);
    fs.symlinkSync = (target, file) => { if (file === from) throw new Error('no link'); return symlink(target, file); };
    try { assert.throws(() => settleMonoHome(home, free), /no link/); } finally { fs.symlinkSync = symlink; }
    if (failing === OLD) assert.deepEqual(snapshot(home), before);
    assert.ok(fs.lstatSync(from).isDirectory());
    assert.deepEqual(settleMonoHome(home, free), { state: 'moved' });
    assert.deepEqual(snapshot(home), MOVED);
  }
});

const SETTLED = [
  ['a clean home', () => {}, 'done'],
  ['a new home without old names', home => write(home, `${NEW}/orchestrator/mono/data`), 'done'],
  ['a foreign ~/.mono', home => { oldHome(home); fs.unlinkSync(path.join(home, NEW)); write(home, `${NEW}/registry`); }, 'occupied'],
  ['only a foreign ~/.mono', home => write(home, `${NEW}/registry`), 'done'],
  ['~/.mono is a file', home => { oldHome(home); fs.unlinkSync(path.join(home, NEW)); write(home, NEW); }, 'occupied'],
  ['~/.mono is a foreign link', home => { oldHome(home); fs.unlinkSync(path.join(home, NEW)); folder(home, 'elsewhere'); link(home, NEW, 'elsewhere'); }, 'occupied'],
  ['two full folders', home => { write(home, `${NEW}/orchestrator/mono/data`); write(home, `${OLD}/orchestrator/${PRODUCT}/data`); }, 'stray'],
  ['the old folder is a link to another disk', home => { write(home, `disk/orchestrator/${PRODUCT}/data`); link(home, OLD, 'disk'); }, 'custom'],
  ['the old folder is a link to another disk with short compat link', home => { write(home, `disk/orchestrator/${PRODUCT}/data`); link(home, OLD, 'disk'); link(home, NEW, OLD); }, 'custom'],
  ['~/.mono is a link to another disk', home => { write(home, 'disk/orchestrator/mono/data'); link(home, NEW, 'disk'); }, 'custom'],
  ['~/.mono is a link to another disk with old compat link', home => { write(home, 'disk/orchestrator/mono/data'); link(home, NEW, 'disk'); link(home, OLD, NEW); }, 'custom'],
];
for (const [name, prepare, state] of SETTLED) test(`MONO-1254: nothing changes: ${name}`, t => {
  const home = makeHome(t);
  prepare(home);
  const before = snapshot(home);
  assert.deepEqual(settleMonoHome(home, free), { state });
  assert.deepEqual(snapshot(home), before);
});

test('MONO-1266: a foreign ~/.mono reports occupied at once even when the move is blocked', t => {
  for (const [name, prepare] of [
    ['directory with files', home => write(home, `${NEW}/registry`)],
    ['regular file', home => write(home, NEW)],
    ['foreign link', home => { folder(home, 'elsewhere'); link(home, NEW, 'elsewhere'); }],
  ]) {
    const home = makeHome(t);
    oldHome(home);
    fs.unlinkSync(path.join(home, NEW));
    prepare(home);
    const before = snapshot(home);
    assert.deepEqual(settleMonoHome(home, () => assert.fail(`occupied check must run before blocked (${name})`)), { state: 'occupied' });
    assert.deepEqual(snapshot(home), before);
  }
  const emptyNew = makeHome(t);
  oldHome(emptyNew);
  fs.unlinkSync(path.join(emptyNew, NEW));
  folder(emptyNew, NEW);
  assert.deepEqual(settleMonoHome(emptyNew, () => 'busy'), { state: 'later', reason: 'busy' });
});

test('MONO-1254: empty folders give way, a taken inner name stays, a third name keeps working', t => {
  const emptyNew = makeHome(t);
  oldHome(emptyNew);
  fs.unlinkSync(path.join(emptyNew, NEW)); folder(emptyNew, NEW);
  link(emptyNew, '.linear-agent-workflow', OLD);
  assert.deepEqual(settleMonoHome(emptyNew, free), { state: 'moved' });
  assert.deepEqual(snapshot(emptyNew), { ...MOVED, '.linear-agent-workflow': `-> ${OLD}` });
  assert.equal(fs.readFileSync(path.join(emptyNew, '.linear-agent-workflow/orchestrator', PRODUCT, 'data'), 'utf8'), 'orchestrator');

  const emptyOld = makeHome(t);
  oldHome(emptyOld); settleMonoHome(emptyOld, free);
  fs.unlinkSync(path.join(emptyOld, OLD)); folder(emptyOld, OLD);
  assert.deepEqual(settleMonoHome(emptyOld, free), { state: 'done' });
  assert.deepEqual(snapshot(emptyOld), MOVED);

  const taken = makeHome(t);
  oldHome(taken); write(taken, `${OLD}/evidence/mono/other`);
  assert.deepEqual(settleMonoHome(taken, free), { state: 'moved' });
  assert.equal(fs.readFileSync(path.join(taken, NEW, 'evidence', PRODUCT, 'data'), 'utf8'), 'evidence');
  assert.deepEqual(fs.readdirSync(path.join(taken, NEW, 'evidence/mono')), ['other']);
  assert.throws(() => settleMonoHome(undefined, free), /absolute home/);
});

test('MONO-1281: symlinked Mono folder works in decision-storage without weakening inner or worktree symlink checks', t => {
  for (const [label, setup, inner] of [
    ['old link', home => { folder(home, 'disk/orchestrator', PRODUCT); link(home, OLD, 'disk'); }, PRODUCT],
    ['new link with compat', home => { folder(home, 'disk/orchestrator/mono'); link(home, NEW, 'disk'); link(home, OLD, NEW); }, 'mono'],
  ]) {
    const home = makeHome(t), at = (...names) => path.join(home, ...names), env = {};
    setup(home);
    const realRoot = at('disk/orchestrator', inner);
    const evidence = at('disk/evidence', inner);
    const worktree = at('worktree');
    for (const dir of [path.join(realRoot, 'reports'), evidence, worktree, at('disk/decisions')]) fs.mkdirSync(dir, { recursive: true });
    atomicJson(path.join(realRoot, 'workers.json'), {});
    recordProductCatalog(at(OLD, 'orchestrator'), { home, env });
    assert.deepEqual(readProductCatalogs([], { home, env }).catalogs, [at('disk/orchestrator')], label);
    assert.equal(decisionRoots([], { home }).service, at('disk/decisions'), label);
    assert.equal(evidenceStorage(at(OLD, 'evidence', inner), [worktree], 'codex-cli', { home, env }), evidence, label);
    // A symlink inside the external Mono folder is still refused.
    fs.symlinkSync(at('disk/evidence'), at('disk/linked'));
    assert.throws(() => evidenceStorage(at('disk/linked', inner), [], 'codex-cli', { home, env }), /without symlinks/, `${label}: inner symlink`);
    // A forged .mono symlink inside a worker-writable worktree is still refused.
    fs.symlinkSync(at('disk'), path.join(worktree, NEW));
    assert.throws(() => evidenceStorage(path.join(worktree, NEW, 'evidence', inner), [worktree], 'codex-cli', { home, env }), /without symlinks/, `${label}: worktree .mono symlink`);
  }
});

test('MONO-1284: custom-named Mono folder resolves inner compat links without weakening symlink checks', t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names), env = {};
  const data = at('MonoData');
  for (const parent of ['orchestrator', 'evidence', 'design']) {
    folder(home, 'MonoData', parent, 'mono');
    link(path.join(data, parent), PRODUCT, 'mono');
  }
  folder(home, 'MonoData/orchestrator/mono/reports');
  folder(home, 'MonoData/decisions');
  link(home, NEW, 'MonoData');
  link(home, OLD, NEW);
  atomicJson(path.join(data, 'orchestrator/mono/workers.json'), {});
  recordProductCatalog(path.join(data, 'orchestrator'), { home, env });

  assert.equal(currentName(path.join(data, 'orchestrator', PRODUCT, 'workers.json')), path.join(data, 'orchestrator/mono/workers.json'));
  assert.equal(currentName(path.join(data, 'evidence', PRODUCT)), path.join(data, 'evidence/mono'));
  assert.equal(currentName(path.join(data, 'design', PRODUCT, 'memory.md')), path.join(data, 'design/mono/memory.md'));
  assert.equal(currentName(at(OLD, 'orchestrator', PRODUCT, 'workers.json')), path.join(data, 'orchestrator/mono/workers.json'));
  assert.equal(currentName(at(NEW, 'orchestrator', PRODUCT, 'workers.json')), path.join(data, 'orchestrator/mono/workers.json'));
  const grants = workerGrants(path.join(data, 'orchestrator/mono'), { home, env });
  assert.ok(grants.includes(path.join(data, 'orchestrator/mono/reports')));

  // Inner symlink protection stays strict.
  const outside = at('outside');
  folder(home, 'outside');
  fs.symlinkSync(path.join(data, 'evidence'), path.join(data, 'linked'));
  assert.throws(() => evidenceStorage(path.join(data, 'linked/mono'), [], 'codex-cli', { home, env }), /without symlinks/);
  fs.symlinkSync(outside, path.join(data, 'orchestrator/demo'));
  atomicJson(path.join(outside, 'workers.json'), {});
  assert.throws(() => workerGrants(path.join(data, 'orchestrator/mono'), { home, env }), /without symlinks/);
  fs.unlinkSync(path.join(data, 'orchestrator/demo'));
  // A compat-named link pointing outside sibling `mono` is still refused.
  fs.unlinkSync(path.join(data, 'orchestrator', PRODUCT));
  fs.symlinkSync(outside, path.join(data, 'orchestrator', PRODUCT));
  assert.throws(() => workerGrants(path.join(data, 'orchestrator/mono'), { home, env }), /without symlinks/);
  // Nested ancestor named `.mono-agent-workflow` (both symlinked and plain directory) does not hide an inner `.mono` link rewrite or worktree forgery.
  const nestedLinked = at(OLD, 'qa-copies/copy/tmp/inner');
  folder(nestedLinked, NEW, 'orchestrator/demo');
  link(nestedLinked, OLD, NEW);
  assert.equal(currentName(path.join(nestedLinked, OLD, 'orchestrator/demo')), path.join(data, 'qa-copies/copy/tmp/inner', NEW, 'orchestrator/demo'));
  const nestedPlain = at('plain', OLD, 'qa-copies/copy/tmp/inner');
  folder(nestedPlain, NEW, 'orchestrator/demo');
  link(nestedPlain, OLD, NEW);
  assert.equal(currentName(path.join(nestedPlain, OLD, 'orchestrator/demo')), path.join(nestedPlain, NEW, 'orchestrator/demo'));
  const nestedWt = path.join(nestedPlain, 'worktree');
  fs.mkdirSync(nestedWt, { recursive: true });
  link(nestedWt, NEW, data);
  assert.throws(() => evidenceStorage(path.join(nestedWt, NEW, 'evidence/mono'), [nestedWt], 'codex-cli', { home, env }), /without symlinks/);
});

test('MONO-1284: unmounted disk prints one clear message without stack trace and exits non-zero', t => {
  const home = makeHome(t);
  link(home, NEW, 'missing-disk');
  link(home, OLD, NEW);
  const env = { HOME: home, PATH: process.env.PATH };
  const singleLine = /^Диск с папкой Mono недоступен: [^\n]+\n$/u;
  for (const args of [['scripts/mono-home.mjs'], ['scripts/mono-home.mjs', 'installer']]) {
    const res = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.notEqual(res.status, 0, args.join(' '));
    assert.equal(res.stdout, '', args.join(' '));
    assert.match(res.stderr, singleLine, args.join(' '));
  }
  const cfg = path.join(home, 'repo/.agents/mono.config.json');
  atomicJson(cfg, { projectName: 'Demo', linearTeam: 'Demo' });
  const show = spawnSync(process.execPath, ['scripts/settings-show.mjs', '--config', cfg], { env, encoding: 'utf8' });
  assert.notEqual(show.status, 0);
  assert.match(show.stderr, singleLine);
  const watch = spawnSync(process.execPath, ['scripts/watch-workers.mjs', '--root', path.join(home, NEW, 'orchestrator/demo'), '--once'], { env, encoding: 'utf8' });
  assert.notEqual(watch.status, 0);
  assert.match(watch.stderr, singleLine);
  const pack = spawnSync(process.execPath, ['scripts/pack-install.mjs', '--tag', 'v1.0.0'], { env, encoding: 'utf8' });
  assert.equal(pack.status, 1);
  assert.equal(pack.stderr, '');
  const parsed = JSON.parse(pack.stdout);
  assert.equal(parsed.outcome, 'stopped');
  assert.match(parsed.reason, /^Диск с папкой Mono недоступен:/u);
});

test('MONO-1302: qa.mjs progress step on unmounted disk prints monoHome message without stack and creates nothing', t => {
  const home = makeHome(t);
  link(home, NEW, 'missing-disk');
  link(home, OLD, NEW);
  const env = { HOME: home, PATH: process.env.PATH, MONO_HOST: 'cli' };
  const root = path.join(home, NEW, 'orchestrator/demo');
  const head = 'a'.repeat(40);
  const evidence = path.join(root, 'qa/MONO-1302', head, 'proof.png');
  const step = spawnSync(process.execPath, [
    'scripts/orchestrator/qa.mjs', 'progress', 'step',
    '--root', root, '--issue', 'MONO-1302', '--head', head,
    '--pass', '1', '--item', 'I1', '--result', 'passed', '--evidence', evidence,
  ], { env, encoding: 'utf8' });
  assert.notEqual(step.status, 0);
  assert.equal(step.stdout, '');
  assert.equal(step.stderr, `Диск с папкой Mono недоступен: папка по ссылке ${path.join(home, NEW)} не найдена\n`);
  assert.equal(fs.lstatSync(path.join(home, NEW)).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(home, 'missing-disk')), false);
});

test('MONO-1297: a long comma-separated list with several .mono paths stays unchanged without error', t => {
  const home = makeHome(t);
  folder(home, NEW, 'orchestrator/demo');
  const list = Array.from({ length: 10 }, (_, i) =>
    path.join(home, NEW, 'orchestrator/demo/qa/MONO-1297', 'a'.repeat(40), 'x'.repeat(180), 'y'.repeat(180), `evidence-${i}.png`)).join(',');
  assert.ok(list.length > 4096);
  assert.equal(currentName(list), list);
  assert.deepEqual(currentNames({ evidence: list, nested: [list] }), { evidence: list, nested: [list] });
});

test('MONO-1254: a checkout and its git worktree inside the folder work by both paths', t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  oldHome(home); folder(home, OLD, 'copy');
  git(at(OLD, 'copy'), 'init', '-q'); git(at(OLD, 'copy'), 'commit', '-q', '--allow-empty', '-m', 'one');
  git(at(OLD, 'copy'), 'worktree', 'add', '-q', at(OLD, 'tree'), '-b', 'side');
  settleMonoHome(home, free);
  for (const name of [OLD, NEW]) {
    assert.equal(git(at(name, 'copy'), 'status', '--porcelain'), '');
    git(at(name, 'tree'), 'commit', '-q', '--allow-empty', '-m', name);
    git(at(name, 'copy'), 'worktree', 'prune');
    assert.match(git(at(name, 'copy'), 'worktree', 'list'), /tree/);
  }
  assert.equal(git(at(NEW, 'copy'), 'rev-list', '--count', 'side'), '3');
});

test('MONO-1295: watcher refuses symlinked product folder without writing outside, while symlinked ~/.mono still works', async t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names);
  const external = at('disk/MonoData'), outside = at('outside');
  folder(home, 'disk/MonoData/orchestrator/demo');
  folder(home, 'outside');
  link(home, NEW, external);
  const env = { HOME: home, PATH: process.env.PATH };

  // 1. Legitimate case: ~/.mono is a symlink to another disk, real orchestrator/demo inside it works.
  atomicJson(path.join(external, 'orchestrator/demo/control.json'), { state: 'active', halt: true });
  atomicJson(path.join(external, 'orchestrator/demo/workers.json'), {});
  const okOnce = spawnSync(process.execPath, ['scripts/watch-workers.mjs', '--root', at(NEW, 'orchestrator/demo'), '--once'], { env, encoding: 'utf8' });
  assert.equal(okOnce.status, 0, okOnce.stderr);
  assert.equal(fs.existsSync(path.join(external, 'orchestrator/demo/events.jsonl')), true);

  // 2. Product folder replaced by a symlink pointing outside: watcher refuses and writes nothing outside.
  const swapped = path.join(external, 'orchestrator/swapped');
  fs.symlinkSync(outside, swapped);
  atomicJson(path.join(outside, 'control.json'), { state: 'active', halt: true });
  atomicJson(path.join(outside, 'workers.json'), {});
  const badOnce = spawnSync(process.execPath, ['scripts/watch-workers.mjs', '--root', at(NEW, 'orchestrator/swapped'), '--once'], { env, encoding: 'utf8' });
  assert.notEqual(badOnce.status, 0, 'watcher must refuse symlinked product folder');
  assert.equal(fs.existsSync(path.join(outside, 'events.jsonl')), false, 'must not write events.jsonl outside');
  assert.equal(fs.existsSync(path.join(outside, 'watcher.json')), false, 'must not write watcher.json outside');

  // 3. Running watcher whose product folder is swapped mid-run stops without writing into the symlink target.
  const liveDir = path.join(external, 'orchestrator/live');
  const liveOutside = at('outside-live');
  folder(home, 'disk/MonoData/orchestrator/live');
  folder(home, 'outside-live');
  atomicJson(path.join(liveDir, 'control.json'), { state: 'active', halt: true });
  atomicJson(path.join(liveDir, 'workers.json'), {});
  atomicJson(path.join(liveOutside, 'control.json'), { state: 'active', halt: true });
  atomicJson(path.join(liveOutside, 'workers.json'), {});

  const child = spawn(process.execPath, ['scripts/watch-workers.mjs', '--root', at(NEW, 'orchestrator/live'), '--interval-sec', '1'], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    // The pulse opens a scan and the halt event follows it: swapping between them would test a scan already running.
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(path.join(liveDir, 'events.jsonl')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(path.join(liveDir, 'watcher.json')), true, 'legitimate watcher writes watcher.json on symlinked ~/.mono');

    // Swap product folder with a symlink pointing outside while watcher is alive.
    fs.renameSync(liveDir, path.join(external, 'orchestrator/live-backup'));
    fs.symlinkSync(liveOutside, liveDir);

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('watcher did not exit after product folder was swapped with symlink')), 5_000);
      child.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    assert.notEqual(exitCode, 0);
    assert.equal(fs.existsSync(path.join(liveOutside, 'watcher.json')), false, 'must not write watcher.json into swapped target');
    assert.equal(fs.existsSync(path.join(liveOutside, 'events.jsonl')), false, 'must not write events.jsonl into swapped target');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('MONO-1314: moved ~/.mono-agent-workflow link and ~/.mono count as one place in checkWatcher and reservations; foreign symlinks still fail', t => {
  const home = makeHome(t), at = (...names) => path.join(home, ...names);
  const oldRepo = at(OLD, 'e2e/repos/demo');
  folder(home, OLD, 'orchestrator', PRODUCT, 'workbench');
  folder(home, OLD, 'e2e/repos/demo/.agents');
  folder(home, '.claude/plugins/marketplaces/mono-marketplace');
  for (const f of ['settings.json', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json']) {
    atomicJson(at('.claude', f), {});
  }
  const cfg = path.join(oldRepo, '.agents/mono.config.json');
  atomicJson(cfg, { projectName: 'demo', linearTeam: 'Demo' });
  const savedBinding = fixtureProduct(oldRepo, 'demo', 1, 'Demo', 'DM');
  move(home);
  const newRoot = at(NEW, 'orchestrator/mono');
  const newRepo = at(NEW, 'e2e/repos/demo');
  const newCfg = path.join(newRepo, '.agents/mono.config.json');
  const oldCfg = path.join(oldRepo, '.agents/mono.config.json');

  // checkWatcher accepts both old (~/.mono-agent-workflow) and new (~/.mono) paths after the move.
  checkWatcher(savedBinding, oldCfg);
  checkWatcher(savedBinding, newCfg);
  checkWatcher({ ...savedBinding, productRoot: newRepo }, oldCfg);

  // Real foreign symlinks are still refused.
  const foreignLink = at('foreign-demo');
  fs.symlinkSync(newRepo, foreignLink);
  assert.throws(() => checkWatcher(savedBinding, path.join(foreignLink, '.agents/mono.config.json')), /нужен обычный файл|watcher config/);
  assert.throws(() => checkWatcher({ ...savedBinding, productRoot: foreignLink }, path.join(foreignLink, '.agents/mono.config.json')), /нужен обычный файл|нужен физический путь|watcher config/);

  // reservations accepts a product saved under ~/.mono-agent-workflow and registered under ~/.mono.
  const loc = workbenchLocation({ home, root: newRoot });
  atomicJson(path.join(newRoot, 'workbench/owners.json'), [savedBinding]);
  const updatedBinding = { ...savedBinding, productRoot: newRepo };
  atomicJson(path.join(newRoot, 'workbench/products.json'), [updatedBinding]);
  const owners = installBindings(loc, true, 'null');
  assert.equal(owners.length, 1);
  assert.equal(owners[0].product, 'demo');

  // Another product cannot claim the same root under the new name while owners.json reserves the old name.
  const hijacked = {
    ...updatedBinding,
    product: 'other',
    repository: 'sample-2/other',
    teamName: 'Other',
    teamId: '00000000-0000-4000-a000-000000000022',
    teamKey: 'OT',
    probe: { project: 'P-OT-23', projectId: '00000000-0000-4000-b000-000000000022' },
  };
  atomicJson(newCfg, { projectName: 'other', linearTeam: 'Other' });
  execFileSync('git', ['-C', newRepo, 'remote', 'set-url', 'origin', 'git@github.com:sample-2/other.git'], { env: fixtureGitEnv });
  atomicJson(path.join(newRoot, 'workbench/products.json'), [hijacked]);
  assert.throws(() => installBindings(loc, true, 'null'), /постоянный корень занят другим продуктом/);
});
