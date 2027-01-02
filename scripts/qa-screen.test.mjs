import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { designArtifactFingerprint } from './design-artifacts.mjs';
import { MONO_LAUNCHER, monoLauncherEnv } from './mono-parity.mjs';
import { acceptedScreenRemarks, remarksFile } from './qa-remarks.mjs';
import { compareScreenComposition, compareScreens, readScreenDesign } from './qa-screen.mjs';
import { screenDesignFixture } from './test-fixtures/qa-screen.mjs';

const textNode = (order, text, layout) => ({ order, kind: 'text', text, layout });
const instance = (order, component, props, children, layout) =>
  ({ order, kind: 'instance', component, props, children, layout });
const screen = (children, tokens = {}, layout) => ({ screen: 'Checkout', state: 'default', children, tokens, layout });
const comparePaper = (approved, build) => compareScreenComposition(approved, build, { paper: true });
const group = (order, children, layout) => ({ order, kind: 'group', children, layout });

test('Paper compares a standalone design text to its matching text inside a build component', () => {
  const approved = screen([textNode(1, 'Купить', { color: '#fff', padding: 4 })]);
  const build = screen([instance(1, 'Button', {}, [
    textNode(1, 'Купить', { color: '#fff', padding: 4, width: 200 }),
  ], { color: '#000', padding: 20 })]);
  assert.deepEqual(comparePaper(approved, build), []);
});

test('Paper lists instance text properties before nested texts and skips a property repeated inside the instance', () => {
  const approved = screen([
    textNode(1, 'Купить'), textNode(2, 'Сейчас'), textNode(3, 'Описание'),
  ]);
  const build = screen([instance(1, 'Card', { title: 'Описание', text: 'Сейчас', label: 'Купить' }, [
    textNode(1, 'Описание'),
  ])]);
  assert.deepEqual(comparePaper(approved, build), []);

  build.children[0].props.label = 'Продать';
  assert.deepEqual(comparePaper(approved, build), [
    { point: 'texts/1', kind: 'visible', description: 'Ожидалось "Купить". Получено "Продать".' },
  ]);
});

test('Paper matches repeated texts in occurrence order and still reports a different screen order', () => {
  const approved = screen([
    textNode(1, 'Buy', { color: '#fff' }), textNode(2, 'Details'), textNode(3, 'Buy', { color: '#000', padding: 4 }),
  ]);
  const build = screen([group(1, [
    textNode(1, 'Buy', { color: '#fff' }), textNode(2, 'Buy', { color: '#f00', padding: 8 }), textNode(3, 'Details'),
  ])]);

  assert.deepEqual(comparePaper(approved, build), [
    { point: 'texts/2', kind: 'visible', description: 'Ожидалось "Details". Получено "Buy".' },
    { point: 'texts/3', kind: 'visible', description: 'Ожидалось "Buy". Получено "Details".' },
    { point: 'children/3/layout/color', kind: 'visible', description: 'Ожидалось "#000". Получено "#f00".' },
    { point: 'children/3/layout/padding', kind: 'visible', description: 'Ожидалось 4. Получено 8.' },
  ]);
});

test('Paper compares only shared layout keys for a text supplied by an instance property', () => {
  const approved = screen([textNode(1, 'Buy', { padding: 4, type: { weight: 700, color: 'text/brand' } })],
    { 'text/brand': '#fff' });
  const build = screen([instance(1, 'Button', { label: 'Buy' }, undefined, { type: { color: '#000', width: 200 } })]);
  assert.deepEqual(comparePaper(approved, build), [
    { point: 'children/1/layout/type/color', kind: 'visible', description: 'Ожидалось "#fff". Получено "#000".' },
  ]);
  build.children[0].layout.type.color = '#fff';
  assert.deepEqual(comparePaper(approved, build), []);
});

test('Paper confirms group-only tokens from build layout literals without comparing container positions', () => {
  const approved = screen([group(1, [textNode(1, 'Buy')], {
    horizontal: { padding: 'space/4', gap: 8, gap_token: 'space/2' },
  })], { 'space/4': 16, 'space/2': 8 });
  const build = screen([instance(1, 'Button', {}, [textNode(1, 'Buy')], {
    vertical: { padding: 16, gap: 8 },
  })]);

  assert.deepEqual(comparePaper(approved, build), []);
  build.children[0].layout.vertical.gap = 12;
  assert.deepEqual(comparePaper(approved, build).map(row => row.point), ['tokens/space/2']);
});

test('Paper cannot use a coincidental layout literal to confirm a token also used by unmatched text', () => {
  const approved = screen([group(1, [textNode(1, 'Buy', { padding: 'space/4' })], { padding: 'space/4' })],
    { 'space/4': 16 });
  const build = screen([group(1, [textNode(1, 'Sell')], { padding: 16 })]);
  assert.deepEqual(comparePaper(approved, build).map(row => row.point), ['texts/1', 'tokens/space/4']);
});

const shadow = { x: 0, y: 2, blur: 4, color: '#000' };
const shadowToken = 'shadow/md';
const shadowGroup = (layout, tokens = {}) => screen([group(1, [textNode(1, 'Buy')], layout)], tokens);
const missingShadow = {
  point: 'tokens/shadow/md', kind: 'visible',
  description: 'Ожидалось {"x":0,"y":2,"blur":4,"color":"#000"}. Получено отсутствует.',
};

test('Paper confirms an object token named in a group layout from an equal unnamed build object', () => {
  const approved = shadowGroup({ shadow: shadowToken }, { [shadowToken]: shadow });
  assert.deepEqual(comparePaper(approved, shadowGroup({ shadow })), []);
  assert.deepEqual(comparePaper(approved, shadowGroup({ shadow: { color: '#000', blur: 4, y: 2, x: 0 } })), []);
});

test('Paper finds object token references in adjacent fields and nested group layouts', () => {
  const tokens = { [shadowToken]: shadow, 'space/4': 16 };
  const build = shadowGroup({ effects: { shadow, padding: 16 } });
  for (const effects of [
    { shadow: shadowToken, padding: 'space/4' },
    { shadow, shadow_token: shadowToken, padding: 'space/4' },
  ]) {
    const approved = shadowGroup({ effects }, tokens);
    assert.deepEqual(comparePaper(approved, build), []);
  }
});

test('Paper keeps the token finding for changed, extended, missing or named build objects', () => {
  const approved = shadowGroup({ shadow: shadowToken }, { [shadowToken]: shadow });
  for (const layout of [
    { shadow: { ...shadow, blur: 8 } },
    { shadow: { ...shadow, inset: false } },
    {},
    { shadow, shadow_token: 'shadow/other' },
  ]) {
    assert.deepEqual(comparePaper(approved, shadowGroup(layout)), [missingShadow]);
  }
});

test('Paper compares a declared build token by its dictionary value even with an equal layout object', () => {
  const approved = shadowGroup({ shadow: shadowToken }, { [shadowToken]: shadow });
  const build = shadowGroup({ shadow }, { [shadowToken]: { ...shadow, blur: 8 } });
  assert.deepEqual(comparePaper(approved, build), [
    { point: 'tokens/shadow/md/blur', kind: 'visible', description: 'Ожидалось 4. Получено 8.' },
  ]);
});

test('Paper keeps a group token finding when unmatched design text also uses the token', () => {
  for (const layout of [{ shadow: shadowToken }, { shadow, shadow_token: shadowToken }]) {
    const approved = screen([group(1, [textNode(1, 'Buy', layout)], { shadow: shadowToken })],
      { [shadowToken]: shadow });
    const build = screen([group(1, [textNode(1, 'Sell')], { shadow })]);
    assert.deepEqual(comparePaper(approved, build), [
      { point: 'texts/1', kind: 'visible', description: 'Ожидалось "Buy". Получено "Sell".' },
      missingShadow,
    ]);
  }
});

test('Paper keeps a token finding when only one of two texts sharing the token matches', () => {
  const approved = screen([group(1, [
    textNode(1, 'Buy', { shadow: shadowToken }),
    textNode(2, 'Details', { shadow: shadowToken }),
  ], { shadow: shadowToken })], { [shadowToken]: shadow });
  const build = screen([group(1, [
    textNode(1, 'Buy', { shadow }),
    textNode(2, 'Sell', { shadow }),
  ], { shadow })]);

  assert.deepEqual(comparePaper(approved, build), [
    { point: 'texts/2', kind: 'visible', description: 'Ожидалось "Details". Получено "Sell".' },
    missingShadow,
  ]);
  build.children[0].children[1].text = 'Details';
  assert.deepEqual(comparePaper(approved, build), []);
});

test('MONO-731 Paper confirms an object token alias when all texts and shadows match, and keeps real divergences', () => {
  const approved = screen([group(1, [
    textNode(1, 'Buy', { shadow, shadow_token: shadowToken }),
    textNode(2, 'Details', { shadow, shadow_token: shadowToken }),
  ], { shadow: shadowToken })], { [shadowToken]: shadow });
  const build = screen([group(1, [
    textNode(1, 'Buy', { shadow }),
    textNode(2, 'Sell', { shadow }),
  ], { shadow })]);

  assert.deepEqual(comparePaper(approved, build), [
    { point: 'texts/2', kind: 'visible', description: 'Ожидалось "Details". Получено "Sell".' },
    missingShadow,
  ]);

  build.children[0].children[1].text = 'Details';
  assert.deepEqual(comparePaper(approved, build), []);

  // Changed or extended build shadow object still produces a visible finding.
  const changed = structuredClone(build);
  changed.children[0].children[1].layout.shadow = { ...shadow, blur: 8 };
  assert.deepEqual(comparePaper(approved, changed), [
    { point: 'children/1/2/layout/shadow/blur', kind: 'visible', description: 'Ожидалось 4. Получено 8.' },
    missingShadow,
  ]);

  const extended = structuredClone(build);
  extended.children[0].children[1].layout.shadow = { ...shadow, inset: false };
  assert.deepEqual(comparePaper(approved, extended), [
    { point: 'children/1/2/layout/shadow/inset', kind: 'visible', description: 'Ожидалось отсутствует. Получено false.' },
    missingShadow,
  ]);

  // Mismatched build alias still reports the token divergence.
  const wrongAlias = structuredClone(build);
  wrongAlias.children[0].children[0].layout = { shadow, shadow_token: 'shadow/other' };
  wrongAlias.children[0].children[1].layout = { shadow, shadow_token: 'shadow/other' };
  assert.deepEqual(comparePaper(approved, wrongAlias).map(row => row.point), [
    'children/1/1/layout/shadow',
    'children/1/2/layout/shadow',
    'tokens/shadow/md',
  ]);

  // Declared build token dictionary mismatch still reports the token diff.
  const wrongDict = structuredClone(build);
  wrongDict.tokens = { [shadowToken]: { ...shadow, blur: 8 } };
  assert.deepEqual(comparePaper(approved, wrongDict), [
    { point: 'tokens/shadow/md/blur', kind: 'visible', description: 'Ожидалось 4. Получено 8.' },
  ]);
});

test('MONO-731 Paper checks aliased object tokens strictly on matched instances and non-object token definitions', () => {
  const approved = screen([textNode(1, 'Buy', { shadow, shadow_token: shadowToken })], { [shadowToken]: shadow });
  const matched = screen([instance(1, 'Button', { label: 'Buy' }, undefined, { shadow })]);
  assert.deepEqual(comparePaper(approved, matched), []);

  const partial = screen([instance(1, 'Button', { label: 'Buy' }, undefined, { shadow: { x: 0 } })]);
  assert.deepEqual(comparePaper(approved, partial).map(row => row.point), [
    'children/1/layout/shadow/y',
    'children/1/layout/shadow/blur',
    'children/1/layout/shadow/color',
    'tokens/shadow/md',
  ]);

  const omitted = screen([instance(1, 'Button', { label: 'Buy' }, undefined, { color: '#fff' })]);
  assert.deepEqual(comparePaper(approved, omitted), [missingShadow]);

  // An inline object that disagrees with expected.tokens[alias] cannot confirm the token,
  // even when another matched text on the same screen matches expected.tokens[alias] (in either order).
  const driftedShadow = { ...shadow, blur: 8 };
  const driftedInline = screen([textNode(1, 'Buy', { shadow: driftedShadow, shadow_token: shadowToken })],
    { [shadowToken]: shadow });
  assert.deepEqual(comparePaper(driftedInline, screen([textNode(1, 'Buy', { shadow: driftedShadow })])), [
    missingShadow,
  ]);

  for (const [first, second] of [[shadow, driftedShadow], [driftedShadow, shadow]]) {
    const mixedApproved = screen([
      textNode(1, 'Buy', { shadow: first, shadow_token: shadowToken }),
      textNode(2, 'Details', { shadow: second, shadow_token: shadowToken }),
    ], { [shadowToken]: shadow });
    const mixedBuild = screen([
      textNode(1, 'Buy', { shadow: first }),
      textNode(2, 'Details', { shadow: second }),
    ]);
    assert.deepEqual(comparePaper(mixedApproved, mixedBuild), [missingShadow]);

    // Same even when the drifted text matches an instance whose layout omits shadow (or layout itself).
    for (const instanceLayout of [{}, undefined]) {
      const mixedInstanceBuild = first === shadow
        ? screen([
          textNode(1, 'Buy', { shadow }),
          instance(2, 'Button', { label: 'Details' }, undefined, instanceLayout),
        ])
        : screen([
          instance(1, 'Button', { label: 'Buy' }, undefined, instanceLayout),
          textNode(2, 'Details', { shadow }),
        ]);
      assert.deepEqual(comparePaper(mixedApproved, mixedInstanceBuild), [missingShadow]);
    }
  }

  const nonObjectToken = screen([textNode(1, 'Buy', { shadow, shadow_token: shadowToken })],
    { [shadowToken]: '0 2px 4px #000' });
  assert.deepEqual(comparePaper(nonObjectToken, screen([textNode(1, 'Buy', { shadow })])).map(row => row.point), [
    'tokens/shadow/md',
  ]);

  // Same alias on build still requires the token in build.tokens.
  const sameAliasWithoutDict = screen([textNode(1, 'Buy', { shadow, shadow_token: shadowToken })]);
  assert.deepEqual(comparePaper(approved, sameAliasWithoutDict), [missingShadow]);

  // Nested extra keys inside an aliased object token are still caught in Paper mode.
  const nestedShadow = { offset: { x: 0, y: 2 }, blur: 4 };
  const approvedNested = screen([textNode(1, 'Buy', { shadow: nestedShadow, shadow_token: shadowToken })],
    { [shadowToken]: nestedShadow });
  const buildNestedExtra = screen([textNode(1, 'Buy', { shadow: { offset: { x: 0, y: 2, z: 1 }, blur: 4 } })]);
  assert.deepEqual(comparePaper(approvedNested, buildNestedExtra).map(row => row.point), [
    'children/1/layout/shadow/offset/z',
    'tokens/shadow/md',
  ]);
});

test('Paper reports extra or missing texts without comparing a missing text to another node', () => {
  const approved = screen([textNode(1, 'Buy', { color: '#fff' })]);
  assert.deepEqual(comparePaper(approved, screen([])).map(row => row.point), ['texts/count']);
  const build = screen([textNode(1, 'Buy', { color: '#fff' }), textNode(2, 'Details')]);
  assert.deepEqual(comparePaper(approved, build).map(row => row.point), ['texts/count']);
});

test('a page design compares texts and tokens like Paper', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-screen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-1', head = 'a'.repeat(40);
  const fixture = screenDesignFixture(path.join(root, 'approved'), issue, { tool: 'page' });
  const design = readScreenDesign(fixture.manifest, issue);
  const input = fixture.capture(root, head, build => {
    build.children[1] = instance(2, 'Button', { label: 'Save changes' }, [textNode(1, 'Save changes')]);
  });
  input.images = design.images;
  assert.deepEqual(compareScreens(design, input, { head }).holding, []);
});

test('Paper continues to honor a persisted remark keyed by the original nested design path', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-screen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-1', head = 'a'.repeat(40);
  const fixture = screenDesignFixture(path.join(root, 'approved'), issue, { tool: 'paper' });
  const snapshot = path.join(path.dirname(fixture.manifest), 'design');
  const manifest = JSON.parse(fs.readFileSync(fixture.manifest, 'utf8'));
  fixture.approved.children = [group(1, [textNode(1, 'Buy', { color: '#fff' })])];
  fs.writeFileSync(path.join(snapshot, '01-settings-default.json'), JSON.stringify(fixture.approved));
  manifest.images = designArtifactFingerprint(snapshot, manifest.files);
  fs.writeFileSync(fixture.manifest, JSON.stringify(manifest));
  const design = readScreenDesign(fixture.manifest, issue);
  const input = fixture.capture(root, head, build => {
    build.children = [instance(1, 'Button', {}, [textNode(1, 'Buy', { color: '#000' })])];
  });
  input.images = design.images;

  const remark = { status: 'принято', screen: 'Settings', point: 'default/children/1/1/layout/color',
    description: 'Ожидалось "#fff". Получено "#000".' };
  fs.writeFileSync(remarksFile(root, issue), JSON.stringify({ issue, remarks: [remark] }));

  const holding = compareScreens(design, input, { head }).holding;
  assert.deepEqual(holding.map(({ screen, point, description }) => ({ screen, point, description })), [
    { screen: remark.screen, point: remark.point, description: remark.description },
  ]);
  const checked = compareScreens(design, input, { head, accepted: acceptedScreenRemarks(root, issue) });
  assert.deepEqual(checked.holding, []);
  assert.deepEqual(checked.accepted, holding);
});

test('MONO-1309 QA CLI help shows <state>/<point>, screen-accept warns without refusing, and screen-check mentions unmatched accept remarks only', t => {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1309-cli-')), issue = 'MONO-999';
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(MONO_LAUNCHER, ['qa', ...args], {
    encoding: 'utf8',
    env: monoLauncherEnv({ ...process.env, MONO_HOST: 'cli' }),
  });

  // Usage/help names <state>/<point> for screen-accept.
  const help = cli('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /screen-accept[^\n]*--point <state>\/<point>/);
  const acceptHelp = cli('screen-accept', '--help');
  assert.equal(acceptHelp.status, 0, acceptHelp.stderr);
  assert.match(acceptHelp.stdout, /screen-accept[^\n]*--point <state>\/<point>/);

  // Without any snapshot under root, screen-accept succeeds with a warning on stderr and in JSON.
  const noSnap = cli('screen-accept', '--root', root, '--issue', 'MONO-998', '--screen', 'Settings', '--point', 'card/padding',
    '--description', 'Padding differs.', '--decision', 'accept', '--reason', 'Before snapshot.');
  assert.equal(noSnap.status, 0, noSnap.stderr);
  assert.match(noSnap.stderr, /нет.*снимк/iu);
  assert.match(JSON.parse(noSnap.stdout).warning ?? '', /<state>\/<point>/);

  // With an approved snapshot, missing state still saves the record and warns with the matching <state>/<point>.
  const attemptDir = path.join(root, 'dispatch', `${issue}-a1`), pinsFile = path.join(attemptDir, 'pins.json');
  fs.mkdirSync(attemptDir, { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ screenCheck: true }));
  const design = screenDesignFixture(path.join(attemptDir, 'snapshot'), issue);
  const bad = cli('screen-accept', '--root', root, '--issue', issue, '--screen', 'Settings', '--point', 'children/2/props/label',
    '--description', 'Ожидалось "Save changes". Получено "Save".', '--decision', 'accept', '--reason', 'Forgot state.');
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stderr, /<state>\/<point>/);
  assert.match(bad.stderr, /default\/children\/2\/props\/label/);
  assert.equal(JSON.parse(bad.stdout).status, 'принято');
  assert.match(JSON.parse(bad.stdout).warning ?? '', /default\/children\/2\/props\/label/);

  // update-design entry does not appear in unmatchedAccepted.
  const upd = cli('screen-accept', '--root', root, '--issue', issue, '--screen', 'Settings', '--point', 'default/screen/layout/padding',
    '--description', 'Updated mockup.', '--decision', 'update-design', '--reason', 'Mockup updated.', '--link', 'https://example.test/design');
  assert.equal(upd.status, 0, upd.stderr);
  assert.equal(JSON.parse(upd.stdout).warning, undefined);

  // Unmatched decision:"accept" remark is reported by screen-check in stdout JSON and stderr, while update-design is silent.
  const head = 'a'.repeat(40);
  const itemsFile = path.join(root, 'items.json'), findingsFile = path.join(root, 'findings.json'), shot = path.join(root, 'shot.png');
  fs.writeFileSync(shot, 'png');
  fs.writeFileSync(itemsFile, JSON.stringify([{ id: 'L', source: 'design', kind: 'look', artboard: 'settings', mode: 'default', expectation: 'Settings matches.' }]));
  const itemsRes = cli('screen-items', '--root', root, '--issue', issue, '--design', path.join(attemptDir, 'snapshot', 'design.json'), '--head', head, '--items', itemsFile);
  assert.equal(itemsRes.status, 0, itemsRes.stderr + itemsRes.stdout);
  const comparison = design.capture(root, head, actual => { actual.children[1].props.label = 'Save'; });
  fs.writeFileSync(findingsFile, JSON.stringify({
    items: [{ id: 'L', outcome: 'holds', actual: 'Ожидалось "Save changes". Получено "Save".', evidence: [shot] }],
    comparison,
  }));
  const checked = cli('screen-check', '--root', root, '--issue', issue, '--head', head, '--findings', findingsFile, '--report', 'https://linear.app/x#comment-1');
  assert.equal(checked.status, 0, checked.stderr);
  const payload = JSON.parse(checked.stdout);
  assert.equal(payload.outcome, 'mismatches');
  assert.deepEqual(payload.unmatchedAccepted.map(row => `${row.screen}/${row.point}`), ['Settings/children/2/props/label']);
  assert.match(checked.stderr, /Settings\/children\/2\/props\/label/);
  assert.doesNotMatch(checked.stderr, /screen\/layout\/padding/);
});
