import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { qaDeliveryState } from './qa-gate.mjs';
import { openQaPass, publishPassFile, settlePass, startPass } from './qa-progress.mjs';
import { confirmQaPublication, formatQaPublication, LEGACY_PUBLICATIONS, verifyQaCommentPublication } from './qa-publication.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { atomicJson } from './runtime.mjs';
import { recordLegacyQaPublications } from './qa-setup.mjs';
import { QA_MARKER, reportCertificate } from './qa-certificate.mjs';

const ISSUE = 'TEST-1', HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40);
const cli = (script, ...args) => spawnSync(process.execPath, [new URL(script, import.meta.url).pathname, ...args], { encoding: 'utf8' });
function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-publication-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = writeQaFixtureInputs({ root, issue: ISSUE, head: HEAD, base: BASE, ...options });
  const short = f.expected.kind === 'no-behavior';
  return { ...f, short, gate: () => qaDeliveryState({ ...f, mode: f.expected.mode }),
    open: (family = 'claude', options = {}) => openQaPass({ ...f, family, model: 'fixture-model', effort: 'high',
      mainVideo: short ? null : f.mainVideo, videoOmissionReason: short ? 'Comments only' : null, ...options }),
    files: Object.fromEntries(['launch', 'report', 'publication', 'progress'].map(name => [name, path.join(f.dir, `task-${name}.json`)])),
    snapshot: path.join(root, LEGACY_PUBLICATIONS) };
}

function save(f, opened, verdict = 'passed') {
  if (!f.short) writeFixtureVideo(f.mainVideo);
  const report = fixtureReport(f, { ...opened, verdict });
  const bytes = Buffer.from(JSON.stringify(report, null, 3) + '\n\n');
  const saved = publishPassFile({ ...f, part: 'report', bytes });
  assert.deepEqual(fs.readFileSync(saved.file), bytes);
  if (opened?.progress) assert.equal(settlePass(f).action, 'closed');
  return report;
}

function readback(f, launch) {
  const bodyFile = path.join(f.root, 'readback.md'), downloadedFile = path.join(f.root, 'download.cast');
  fs.writeFileSync(bodyFile, formatQaPublication({ ...f, launchId: launch.id }));
  if (!f.short) fs.copyFileSync(f.mainVideo, downloadedFile);
  return { launchId: launch.id, commentId: 'comment-from-linear', bodyFile,
    ...(f.short ? {} : { attachmentId: 'attachment-from-linear', downloadedFile }) };
}

for (const family of ['gpt', 'claude']) test(`${family} requires the current launch and matching published bytes`, t => {
  const f = fixture(t);
  const opened = f.open(family);
  save(f, opened);
  assert.match(f.gate().reason, /не опубликовано/);
  const evidence = readback(f, opened.launch);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, attachmentId: undefined }), /attachment is missing/);
  assert.equal(fs.existsSync(f.files.publication), false);
  assert.equal(confirmQaPublication({ ...f, ...evidence }).attachment.id, evidence.attachmentId);
  assert.equal(f.gate().state, 'passed');
  const receipt = JSON.parse(fs.readFileSync(f.files.publication));
  const video = fs.readFileSync(f.mainVideo);
  fs.writeFileSync(f.mainVideo, 'replacement recording');
  assert.match(f.gate().reason, /не опубликовано.*attachment confirmation/);
  fs.writeFileSync(f.mainVideo, video);
  for (const field of ['report', 'certificate', 'launchId']) {
    atomicJson(f.files.publication, { ...receipt, [field]: 'wrong' });
    assert.match(f.gate().reason, /не опубликовано/);
  }
  atomicJson(f.files.publication, receipt);
  fs.unlinkSync(f.files.launch);
  assert.match(f.gate().reason, /не опубликовано.*launch record/);
  if (family === 'gpt') {
    const report = JSON.parse(fs.readFileSync(f.files.report));
    delete report.launchId;
    atomicJson(f.files.report, report);
    assert.match(f.gate().reason, /не опубликовано.*launch record/);
  }
});

test('only a read-back body and a separately downloaded matching file can confirm a behavior pass', t => {
  const f = fixture(t);
  const opened = f.open(), report = save(f, opened);
  const evidence = readback(f, opened.launch);
  const original = fs.readFileSync(evidence.bodyFile, 'utf8');
  assert.match(original, /^`{5}\n/);
  for (const [change, reason] of [
    [original.replace('Fixture report', 'Edited report'), /report digest differs/],
    [original.replace(/(mono-qa certificate\n[\s\S]*)}([^}]*$)/, '$1} $2'), /certificate digest differs/],
    [original.replaceAll('\n', '\r\n'), /with LF/],
  ]) {
    fs.writeFileSync(evidence.bodyFile, change);
    assert.throws(() => confirmQaPublication({ ...f, ...evidence }), reason);
    assert.equal(fs.existsSync(f.files.publication), false);
  }
  fs.writeFileSync(evidence.bodyFile, JSON.stringify({ report: 'fixed digest', certificate: 'fixed digest' }));
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /two fences/);
  fs.writeFileSync(evidence.bodyFile, original);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, downloadedFile: 4 }), /absolute file path/);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, downloadedFile: f.mainVideo }), /separate file/);
  fs.writeFileSync(evidence.downloadedFile, 'different bytes');
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /attachment digest differs/);
  readback(f, opened.launch);
  assert.equal(confirmQaPublication({ ...f, ...evidence }).launchId, opened.launch.id);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, attachmentId: undefined }), /attachment is missing/);
  assert.equal(fs.existsSync(f.files.publication), false);
  assert.match(f.gate().reason, /не опубликовано/);
  const otherVideo = path.join(f.dir, 'other.cast');
  atomicJson(f.files.report, { ...report, mainVideo: otherVideo });
  assert.throws(() => formatQaPublication({ ...f, launchId: opened.launch.id }), /main video path differs/);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /main video path differs/);
});

test('MONO-692: unrelated fences and certificate examples do not affect confirmed QA blocks', t => {
  const f = fixture(t), opened = f.open();
  save(f, opened);
  const evidence = readback(f, opened.launch);
  const body = fs.readFileSync(evidence.bodyFile, 'utf8');
  confirmQaPublication({ ...f, ...evidence });
  const example = '```text\nmono-qa certificate\n{"issue":"TEST-1","head":"invalid","scope":"task"}\n```';
  // The first block is empty, and the second contains a longer inline backtick run.
  const extra = '```\n```\n\n```text title=Example\nExample with ```` inline backticks\n```\n\n~~~\n```\n~~~';
  const middle = body.indexOf('\n\n```\nmono-qa certificate');
  assert.ok(middle > 0);
  for (const changed of [example + '\n\n' + body, extra + '\n\n' + body,
    body.slice(0, middle) + '\n\n' + example + body.slice(middle) + '\n\n```text\nUnclosed note']) {
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: changed });
    fs.writeFileSync(evidence.bodyFile, changed);
    assert.equal(confirmQaPublication({ ...f, ...evidence }).launchId, opened.launch.id);
  }
});

test('a replacement run on the same head cannot confirm the previous run', t => {
  const f = fixture(t);
  const first = f.open('gpt'); save(f, first);
  const evidence = readback(f, first.launch);
  const priorReceipt = confirmQaPublication({ ...f, ...evidence });
  const second = f.open('gpt');
  assert.notEqual(second.launch.id, first.launch.id);
  const body = (...args) => cli('./orchestrator/qa.mjs', 'publication-body', '--root', f.root,
    '--issue', f.issue, '--head', f.head, ...args);
  assert.equal(body().status, 1);
  const stale = body('--launch-id', first.launch.id);
  assert.equal(stale.status, 1);
  assert.equal(stale.stdout, '');
  assert.match(stale.stderr, /id не совпадает/);
  const unsaved = body('--launch-id', second.launch.id);
  assert.equal(unsaved.status, 1);
  assert.match(unsaved.stderr, /report launch id differs/);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /different launch/);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, launchId: second.launch.id }), /report launch id differs/);
  assert.equal(fs.existsSync(f.files.publication), false);
  save(f, second);
  assert.equal(body('--launch-id', second.launch.id).status, 0);
  atomicJson(f.files.publication, priorReceipt);
  assert.match(f.gate().reason, /не опубликовано/);
  const current = readback(f, second.launch);
  confirmQaPublication({ ...f, ...current });
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /different launch/);
  assert.equal(f.gate().state, 'passed', 'a late retry of the first launch does not revoke the second receipt');
});

test('opening a behavior pass with kind-less items still creates a launch', t => {
  const f = fixture(t, { kinded: false });
  const opened = f.open();
  assert.equal(opened.progress, null);
  assert.equal(fs.existsSync(f.files.progress), false);
  assert.equal(JSON.parse(fs.readFileSync(f.files.launch)).id, opened.launch.id);
  save(f, opened);
  assert.match(f.gate().reason, /не опубликовано/);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(f.gate().state, 'passed');
});

test('only a checked short certificate and recorded omission reason allow confirmation without a video', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: [], taskCriteria: [] } });
  assert.throws(() => f.open('claude', { videoOmissionReason: null }), /requires a reason/);
  const opened = f.open();
  assert.equal(opened.progress, null);
  save(f, opened);
  const evidence = readback(f, opened.launch);
  assert.equal(confirmQaPublication({ ...f, ...evidence }).attachment, null);
  assert.equal(f.gate().state, 'passed');
  atomicJson(f.files.launch, { ...opened.launch, videoOmissionReason: '' });
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /requires a reason/);
  assert.equal(fs.existsSync(f.files.publication), false);
  atomicJson(f.files.launch, opened.launch);
  const old = fixtureReport(f, opened);
  const cert = JSON.parse(old.certificate.split('\n').slice(1).join('\n'));
  atomicJson(f.files.report, { ...old, certificate: 'mono-qa certificate\n' + JSON.stringify({ ...cert, reason: '' }) });
  assert.throws(() => confirmQaPublication({ ...f, ...readback(f, opened.launch) }), /no-behavior requires task and reason/);
  const behavior = fixture(t);
  assert.throws(() => behavior.open('claude', { mainVideo: null, videoOmissionReason: 'no video' }), /behavior pass requires/);
  const bad = behavior.open();
  save(behavior, bad);
  const readBack = readback(behavior, bad.launch);
  atomicJson(behavior.files.launch, { ...bad.launch, mainVideo: null, videoOmissionReason: 'no video' });
  assert.throws(() => confirmQaPublication({ ...behavior, ...readBack }), /behavior pass requires/);
});

test('a short Claude helper report must carry the launch video omission reason', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  const reason = 'No behavior changed in the checked diff';
  const opened = f.open('claude', { agent: 'mono-fixture-qa', videoOmissionReason: reason });
  const report = fixtureReport(f, opened);
  const cert = reportCertificate(report);
  const withReason = reason => ({ ...report, certificate: `${QA_MARKER}\n${JSON.stringify({ ...cert, reason })}` });
  publishPassFile({ ...f, part: 'report', value: withReason(reason) });
  const readBack = readback(f, opened.launch);
  for (const value of [undefined, 'Different reason']) {
    const wrong = withReason(value);
    assert.throws(() => publishPassFile({ ...f, part: 'report', value: wrong }), /video omission reason differs/);
    atomicJson(f.files.report, wrong);
    assert.throws(() => formatQaPublication({ ...f, launchId: opened.launch.id }), /video omission reason differs/);
    assert.throws(() => confirmQaPublication({ ...f, ...readBack }), /не опубликовано.*video omission reason differs/);
    assert.equal(fs.existsSync(f.files.publication), false);
  }
  publishPassFile({ ...f, part: 'report', value: withReason(reason) });
  assert.equal(confirmQaPublication({ ...f, ...readback(f, opened.launch) }).attachment, null);
  assert.equal(f.gate().state, 'passed');
});

for (const verdict of ['failed', 'unverified']) test(`published ${verdict} retains the certificate verdict`, t => {
  const f = fixture(t), opened = f.open();
  save(f, opened, verdict);
  const pending = f.gate();
  assert.match(pending.reason, /не опубликовано/);
  assert.equal(pending.lists.holding[0].item, 'C1');
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.match(f.gate().reason, new RegExp(`task QA ${verdict}`));
});

test('install includes only complete version 6 pairs and cannot be extended by later certificates or later installs', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  save(f);
  assert.match(f.gate().reason, /не опубликовано/);
  const incomplete = writeQaFixtureInputs({ root: f.root, issue: 'TEST-2', head: HEAD, base: BASE, kind: 'no-behavior' });
  atomicJson(path.join(incomplete.dir, 'task-report.json'), { verdict: 'passed' });
  const open = writeQaFixtureInputs({ root: f.root, issue: 'TEST-3', head: HEAD, base: BASE });
  const progress = startPass(open);
  save(open, { progress: undefined });
  const openReportFile = path.join(open.dir, 'task-report.json');
  atomicJson(openReportFile, fixtureReport(open, { progress }));
  const closed = writeQaFixtureInputs({ root: f.root, issue: 'TEST-4', head: HEAD, base: BASE });
  publishPassFile({ ...closed, part: 'expected', value: { ...closed.expected, shipCertificate: undefined } });
  writeFixtureVideo(closed.mainVideo);
  publishPassFile({ ...closed, part: 'report', value: fixtureReport(closed, { progress: startPass(closed) }) });
  assert.equal(settlePass(closed).action, 'closed', 'Ship came from the separate report at settlement');
  const install = (...extra) => cli('./qa-setup.mjs', 'installed', '--root', f.root, '--config', f.configFile, ...extra);
  const installed = install('--version', '0.67.0');
  assert.equal(installed.status, 0, installed.stderr);
  const snapshot = fs.readFileSync(f.snapshot);
  assert.deepEqual(Object.keys(JSON.parse(snapshot).passes), [`${ISSUE}/${HEAD}/task`, `TEST-4/${HEAD}/task`]);
  const check = subject => qaDeliveryState({ ...subject, state: { tasks: { [subject.issue]: { head: subject.head, project: null } } } });
  assert.equal(check(f).state, 'passed');
  save({ ...incomplete, short: true });
  assert.equal(settlePass(open).action, 'closed');
  for (const subject of [incomplete, open]) assert.match(check(subject).reason, /не опубликовано/);
  for (const version of ['0.67.0', '0.68.0']) {
    const result = install('--version', version);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(f.snapshot), snapshot);
  }
  const report = fs.readFileSync(f.files.report);
  fs.appendFileSync(f.files.report, '\n');
  assert.match(check(f).reason, /не опубликовано/);
  fs.writeFileSync(f.files.report, report);
  assert.equal(check(f).state, 'passed');
});

test('a failed first install cannot grandfather a report written before the retry', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  const blockedLock = path.join(f.root, 'qa/state-mutex.db');
  fs.mkdirSync(blockedLock);
  const failed = recordLegacyQaPublications([{ root: f.root, config: f.configFile }]);
  assert.equal(failed.errors.length, 1);
  assert.equal(fs.existsSync(f.snapshot), false);
  fs.rmdirSync(blockedLock);
  save(f);
  assert.deepEqual(recordLegacyQaPublications([{ root: f.root, config: f.configFile }]).written, [f.snapshot]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.snapshot)).passes, {});
  assert.match(f.gate().reason, /не опубликовано/);
});

test('open canonicalizes a root alias and can use a given-version assignment recipe', t => {
  const f = fixture(t, { mode: 'given-version' });
  const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-alias-'));
  t.after(() => fs.rmSync(aliasParent, { recursive: true, force: true }));
  const root = path.join(aliasParent, 'qa-root');
  fs.symlinkSync(f.root, root, 'dir');
  const recipeFile = path.join(f.root, 'assignment-recipe.md');
  fs.writeFileSync(recipeFile, 'Run the chosen terminal command and read its result.');
  const expected = { ...f.expected, recipeSource: 'file', recipeFile };
  publishPassFile({ ...f, part: 'expected', value: expected });
  const opened = openQaPass({ ...f, root, config: {}, family: 'claude', model: 'fixture', effort: 'high',
    mainVideo: path.join(root, path.relative(f.root, f.mainVideo)) });
  assert.equal(opened.launch.mainVideo, f.mainVideo);
  assert.equal(opened.progress.pass, 1);
  writeFixtureVideo(f.mainVideo);
  const report = fixtureReport(f, opened);
  const certificate = JSON.parse(report.certificate.slice('mono-qa certificate\n'.length));
  report.certificate = 'mono-qa certificate\n' + JSON.stringify({ ...certificate, recipeSource: 'file', gateEligible: false });
  publishPassFile({ ...f, part: 'report', value: report });
  assert.equal(settlePass({ ...f, config: {} }).action, 'closed');
});

test('main-final and project scopes use the same publication gate', t => {
  const f = fixture(t, { mode: 'main-final' });
  const opened = f.open();
  save(f, opened);
  assert.match(f.gate().reason, /не опубликовано/);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(f.gate().state, 'passed');
  const project = 'fixture-project', build = [{ issue: f.issue, head: f.head }];
  const scope = 'project', expected = { ...f.expected, scope, project, build };
  const input = { ...f, scope };
  const state = { tasks: { [f.issue]: { head: f.head, project } },
    projects: { [project]: { issues: [{ ...build[0], labels: ['Доводка'], statusType: 'started', mergedAt: null }] } } };
  publishPassFile({ ...input, part: 'expected', value: expected });
  const run = openQaPass({ ...input, mainVideo: f.mainVideo, family: 'claude', model: 'fixture', effort: 'high' });
  const report = fixtureReport(f, run);
  const cert = JSON.parse(report.certificate.slice('mono-qa certificate\n'.length));
  Object.assign(cert, { scope, project, build });
  report.certificate = 'mono-qa certificate\n' + JSON.stringify(cert);
  publishPassFile({ ...input, part: 'report', bytes: Buffer.from(JSON.stringify(report)) });
  assert.equal(settlePass(input).action, 'closed');
  const gate = () => qaDeliveryState({ ...f, state, mode: 'main-final' });
  assert.match(gate().reason, /не опубликовано/);
  confirmQaPublication({ ...input, ...readback(input, run.launch) });
  assert.equal(gate().state, 'passed');
});
