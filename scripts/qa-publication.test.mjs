import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { qaDeliveryState } from './qa-gate.mjs';
import { openQaPass, publishPassFile, settlePass, startPass } from './qa-progress.mjs';
import { confirmQaPublication, formatQaPublication, LEGACY_PUBLICATIONS, publicationDigest, verifyQaCommentPublication } from './qa-publication.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { legacyPublicationsAtAdmission, recordLegacyQaPublications } from './qa-setup.mjs';
import { QA_MARKER, reportCertificate } from './qa-certificate.mjs';
import { packDefaults } from './settings.mjs';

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

function claudeHelper(f, opened) {
  const { launch } = opened;
  const agentId = 'fixture-helper';
  const model = `claude-${launch.model}-fixture`;
  const log = path.join(f.root, 'agent-' + agentId + '.jsonl');
  const run = (command, ...args) => cli('./orchestrator/qa.mjs', command,
    '--root', f.root, '--issue', f.issue, '--head', f.head, '--scope', f.scope, '--launch-id', launch.id, ...args);
  const message = (type, content, extra = {}) => ({ type, agentId, sessionId: 'fixture-session',
    message: { content, ...(type === 'assistant' ? { model, stop_reason: 'end_turn' } : {}), ...extra } });
  const reply = (content, extra) => message('assistant', [{ type: 'text', text: content }], extra);
  const assignment = message('user', [{ type: 'text', text: [
    `mono-qa check: ${launch.id}`, `mono-qa video: ${launch.mainVideo ?? launch.videoOmissionReason}`,
    'Выполни mono:qa для проверенной версии. Верни полный JSON отчёта.',
  ].join('\n') }]);
  const finished = report => reply('\n`````json\n' + JSON.stringify(report) + '\n`````');
  const started = [message('user', `mono-qa launch: ${launch.id}\nПодтверди запуск.`), reply('Готов')];
  const journal = (...rows) => fs.writeFileSync(log, [...started, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n');
  const withLog = (command, id = agentId) => run(command, '--agent-id', id, '--log', log);
  const begin = () => withLog('publication-claude-begin');
  const beginAndEnd = () => {
    const result = begin();
    assert.equal(result.status, 0, result.stderr);
    const turn = JSON.parse(result.stdout);
    const end = run('publication-claude-end', '--token', turn.token);
    assert.equal(end.status, 0, end.stderr);
    return turn;
  };
  return { agentId, model, message, reply, assignment, finished, journal, withLog, begin, beginAndEnd,
    verification: path.join(f.dir, `claude-verification-${launch.id}.json`),
    turnFile: path.join(f.dir, `publish-${launch.id}.json`) };
}

test('MONO-657: early Claude model checks and a legacy receipt do not attest a saved QA pass', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  qa.journal();
  const early = qa.withLog('verify-claude');
  assert.equal(early.status, 0, early.stderr);
  assert.equal(fs.existsSync(qa.verification), false);
  save(f, opened);
  const evidence = readback(f, opened.launch);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /не опубликовано.*нет итоговой сверки/);
  assert.equal(fs.existsSync(f.files.publication), false);
  const previous = { launchId: opened.launch.id, commentId: evidence.commentId,
    report: publicationDigest(fs.readFileSync(f.files.report)),
    certificate: publicationDigest(JSON.parse(fs.readFileSync(f.files.report)).certificate),
    attachment: { id: evidence.attachmentId, sha256: publicationDigest(fs.readFileSync(f.mainVideo)) } };
  atomicJson(f.files.publication, previous);
  assert.match(f.gate().reason, /не опубликовано.*нет итоговой сверки/);
});

test('MONO-657: a pre-upgrade Claude launch cannot gain final verification from a later assignment', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  const report = save(f, opened);
  const old = { ...opened.launch };
  delete old.claudeVerificationVersion;
  atomicJson(f.files.launch, old);
  qa.journal(qa.reply('Итог прежнего прохода.'), qa.assignment, qa.finished(report));
  const evidence = readback(f, opened.launch);
  const legacy = { launchId: old.id, commentId: evidence.commentId,
    report: publicationDigest(fs.readFileSync(f.files.report)), certificate: publicationDigest(report.certificate),
    attachment: { id: evidence.attachmentId, sha256: publicationDigest(fs.readFileSync(f.mainVideo)) } };
  atomicJson(f.files.publication, legacy);
  assert.match(f.gate().reason, /не опубликовано.*повторите проход с новым запуском/);
  const denied = qa.begin();
  assert.equal(denied.status, 1, denied.stdout);
  assert.match(denied.stderr, /повторите проход с новым запуском/);
  assert.equal(fs.existsSync(qa.verification), false);
  assert.equal(fs.existsSync(qa.turnFile), false);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /повторите проход с новым запуском/);
  assert.match(f.gate().reason, /не опубликовано/);
});

test('MONO-657: only the completed Claude check with its full fenced report covers the pass', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  const report = save(f, opened);
  const final = qa.finished(report);
  const paused = qa.reply('Проход на паузе. Продолжу после восстановления стенда.');
  for (const rows of [
    [], [final], [qa.assignment], [qa.assignment, paused], [qa.assignment, qa.reply('Всё прошло')],
    [qa.assignment, { ...final, message: { ...final.message, stop_reason: 'max_tokens' } }],
    [qa.assignment, { ...final, sessionId: 'other-session' }],
    [qa.assignment, final, qa.assignment],
    [qa.assignment, final, qa.message('user', 'Выполни проверку ещё раз.')],
    [{ ...qa.assignment, message: { content: qa.assignment.message.content[0].text.replace(opened.launch.mainVideo, '/other.cast') } }, final],
    [qa.assignment, qa.message('user', [{ type: 'tool_result', content: final.message.content }])],
    [qa.assignment, final, qa.message('assistant', [{ type: 'tool_use', name: 'Read' }])],
  ]) {
    qa.journal(...rows);
    const denied = qa.begin();
    assert.equal(denied.status, 1, denied.stdout);
    assert.match(denied.stderr, /журнал не охватывает проверку|запись сессии Claude не подтвердила модель/);
    assert.equal(JSON.parse(fs.readFileSync(qa.verification)).verdict, 'refused');
    assert.match(f.gate().reason, /не опубликовано/);
    assert.equal(fs.existsSync(qa.turnFile), false);
  }
  const resumed = qa.message('user', 'Стенд восстановлен. Продолжи этот проход.');
  const nativeFinal = { ...final, message: { ...final.message, stop_reason: null } };
  qa.journal(qa.assignment, paused, resumed, nativeFinal);
  qa.beginAndEnd();
  assert.equal(confirmQaPublication({ ...f, ...readback(f, opened.launch) }).launchId, opened.launch.id);
  assert.equal(f.gate().state, 'passed');
});

test('MONO-657: the final Claude check requires JSON equality, including every verdict', t => {
  for (const [saved, returned] of [['passed', 'failed'], ['failed', 'unverified'], ['unverified', 'passed']]) {
    const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
    const qa = claudeHelper(f, opened);
    const savedReport = save(f, opened, saved);
    const otherVerdict = { ...savedReport, certificate: savedReport.certificate.replace(`"verdict": "${saved}"`, `"verdict": "${returned}"`) };
    qa.journal(qa.assignment, qa.finished(otherVerdict));
    const denied = qa.begin();
    assert.equal(denied.status, 1, denied.stdout);
    assert.match(denied.stderr, /отчёт помощника и сохранённый различаются/);
    const verification = JSON.parse(fs.readFileSync(qa.verification));
    assert.equal(verification.report, publicationDigest(fs.readFileSync(f.files.report)));
    assert.equal(verification.verdict, 'refused');
    assert.throws(() => confirmQaPublication({ ...f, ...readback(f, opened.launch) }), /отчёт помощника и сохранённый различаются/);
    assert.match(f.gate().reason, /не опубликовано/);
  }
});

test('MONO-657: the helper, report digest, launch and model route must match at confirmation and admission', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  const report = save(f, opened);
  qa.journal(qa.assignment, qa.finished(report));
  qa.beginAndEnd();
  const evidence = readback(f, opened.launch);
  const receipt = confirmQaPublication({ ...f, ...evidence });
  const verification = JSON.parse(fs.readFileSync(qa.verification));
  const body = fs.readFileSync(evidence.bodyFile, 'utf8');
  assert.equal(verification.verdict, 'matched');
  assert.equal(verification.launchId, opened.launch.id);
  assert.equal(verification.agentId, qa.agentId);
  assert.equal(verification.model, qa.model);
  assert.equal(verification.effort, opened.launch.effort);
  assert.equal(receipt.claudeVerification, publicationDigest(fs.readFileSync(qa.verification)));
  assert.equal(f.gate().state, 'passed');
  verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body });
  for (const [field, value, reason] of [
    ['agentId', 'other-helper', /другому помощнику/],
    ['report', 'c'.repeat(64), /другому сохранённому отчёту/],
    ['launchId', 'another-launch', /другому запуску/],
    ['requestedModel', 'opus', /другой модели или усилию/],
  ]) {
    atomicJson(qa.verification, { ...verification, [field]: value });
    atomicJson(f.files.publication, receipt);
    assert.match(f.gate().reason, /не опубликовано/);
    assert.throws(() => verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body }), reason);
    assert.throws(() => confirmQaPublication({ ...f, ...evidence }), reason);
    assert.equal(fs.existsSync(f.files.publication), false);
  }
});

test('MONO-657: every new Claude check revokes the receipt, and a publication continuation preserves coverage', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  const report = save(f, opened);
  const final = qa.finished(Object.fromEntries(Object.entries(report).reverse()));
  qa.journal(qa.assignment, final);
  const turn = qa.beginAndEnd();
  const evidence = readback(f, opened.launch);
  const old = confirmQaPublication({ ...f, ...evidence });
  const publication = qa.message('user', `<teammate-message teammate_id="orchestrator">\n${turn.prompt}\n</teammate-message>`);
  const followUp = qa.message('user', 'Верни id созданного вложения после восстановления Linear.');
  qa.journal(qa.assignment, final, publication, qa.reply('Жду ответа Linear.'), followUp, qa.reply('Опубликовал этот итог.'));
  qa.beginAndEnd();
  assert.equal(fs.existsSync(f.files.publication), false);
  assert.match(f.gate().reason, /не опубликовано/);
  atomicJson(f.files.publication, old);
  assert.match(f.gate().reason, /отпечаток итоговой сверки/);
  const updated = confirmQaPublication({ ...f, ...evidence });
  assert.notEqual(updated.claudeVerification, old.claudeVerification);
  assert.equal(f.gate().state, 'passed');
  qa.journal(qa.assignment, final, publication, qa.reply('Опубликовал этот итог.'), qa.assignment);
  const repeatedCheck = qa.begin();
  assert.equal(repeatedCheck.status, 1, repeatedCheck.stdout);
  assert.match(repeatedCheck.stderr, /журнал не охватывает проверку/);
  assert.equal(fs.existsSync(f.files.publication), false);
  qa.journal(qa.assignment, final, publication, qa.reply('Опубликовал этот итог.'));
  qa.beginAndEnd();
  confirmQaPublication({ ...f, ...evidence });
  const otherModel = packDefaults().models.roles['stage-research'].claude.model;
  qa.journal(qa.assignment, { ...final, message: { ...final.message, model: otherModel } });
  const denied = qa.begin();
  assert.equal(denied.status, 1, denied.stdout);
  assert.match(denied.stderr, /не подтвердила модель/);
  assert.equal(JSON.parse(fs.readFileSync(qa.verification)).verdict, 'refused');
  assert.equal(fs.existsSync(f.files.publication), false);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /не подтвердила модель/);
  assert.match(f.gate().reason, /не опубликовано/);
});

test('MONO-657: saved report and closed progress are prerequisites to final verification', t => {
  const f = fixture(t), opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  const qa = claudeHelper(f, opened);
  const report = fixtureReport(f, opened);
  qa.journal(qa.assignment, qa.finished(report));
  assert.equal(qa.begin().status, 1);
  assert.equal(fs.existsSync(qa.verification), false);
  writeFixtureVideo(f.mainVideo);
  publishPassFile({ ...f, part: 'report', value: report });
  const blocked = qa.begin();
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /pass 1 .* is not finished/);
  assert.equal(fs.existsSync(qa.verification), false);
  assert.equal(settlePass(f).action, 'closed');
  qa.beginAndEnd();
});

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
  assert.match(original, /^Проверка тестировщика пройдена: пунктов 1, прошло 1, не прошло 0, не проверено 0\. От владельца ничего не нужно\.\n\n>>> \*\*Для агента\*\*\n\n`{5}\n/);
  assert.match(original, /\n```\n>>>$/);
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
  const opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa', videoOmissionReason: reason });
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
  const qa = claudeHelper(f, opened);
  qa.journal(qa.assignment, qa.finished(withReason(reason)));
  qa.beginAndEnd();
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

test('MONO-655 legacy snapshot honors issue, project and carried polish context without explicit expected.polish', t => {
  const f = fixture(t);
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const writeLegacy = ({ issue, head, scope, expected, certOverrides = {} }) => {
    const dir = path.join(f.root, 'qa', issue, head);
    fs.mkdirSync(dir, { recursive: true });
    const evidence = path.join(dir, 'fixture.cast');
    writeFixtureVideo(evidence);
    const fullExpected = {
      issue, head, base: BASE, scope, kind: 'behavior', mode: 'ship', recipeSource: 'config',
      evidenceRoot: dir, expectedItems: [f.item, look], taskCriteria: ['C1', 'L1'],
      shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`,
      ...expected,
    };
    const cert = {
      issue, head, base: BASE, scope, kind: fullExpected.kind, mode: fullExpected.mode,
      recipeSource: 'config', verdict: 'passed', gateEligible: true,
      ...(scope === 'project' ? { project: fullExpected.project, build: fullExpected.build } : {}),
      items: fullExpected.expectedItems.map(item => ({ ...item, outcome: 'passed', evidence: [evidence] })),
      ...certOverrides,
    };
    publishPassFile({ root: f.root, issue, head, scope, part: 'expected', value: fullExpected });
    publishPassFile({ root: f.root, issue, head, scope, part: 'report',
      value: { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) } });
  };

  // 1. Issue-only polish tasks (ship + main-final with expected.mode left at ship + screenNoiseOnly without polish field).
  const mainFinalIssue = 'TEST-6', headMainFinal = 'c'.repeat(40);
  const noiseIssue = 'TEST-7', headNoise = 'd'.repeat(40);
  writeLegacy({ issue: ISSUE, head: HEAD, scope: 'task', expected: {} });
  writeLegacy({ issue: mainFinalIssue, head: headMainFinal, scope: 'task', expected: {}, certOverrides: { mode: 'main-final' } });
  writeLegacy({ issue: noiseIssue, head: headNoise, scope: 'task', expected: {
    expectedItems: [f.item], taskCriteria: ['C1'], screenNoiseOnly: true,
  } });

  // 2. Project polish task (task + project scopes, neither carrying expected.polish) and a later fix PR with carried polish.
  const polishIssue = 'TEST-2', polishHead = 'e'.repeat(40);
  const fixIssue = 'TEST-3', fixHead = 'f'.repeat(40);
  const project = 'fixture-project';
  const polishBuild = [{ issue: polishIssue, head: polishHead }];
  const fixBuild = [{ issue: polishIssue, head: polishHead }, { issue: fixIssue, head: fixHead }];
  writeLegacy({ issue: polishIssue, head: polishHead, scope: 'task', expected: { project } });
  writeLegacy({ issue: polishIssue, head: polishHead, scope: 'project', expected: { project, build: polishBuild } });
  writeLegacy({ issue: fixIssue, head: fixHead, scope: 'task', expected: { project, expectedItems: [f.item], taskCriteria: ['C1'] } });
  writeLegacy({ issue: fixIssue, head: fixHead, scope: 'project', expected: { project, build: fixBuild } });

  // 3. Negative cases: non-polish task with look in taskCriteria or spoofed expected.polish, and carried-polish main-final.
  const ordinaryIssue = 'TEST-4', ordinaryHead = '1'.repeat(40);
  writeLegacy({ issue: ordinaryIssue, head: ordinaryHead, scope: 'task', expected: { polish: true } });
  const badMainFinalHead = '2'.repeat(40);
  writeLegacy({ issue: fixIssue, head: badMainFinalHead, scope: 'project',
    expected: { project, build: fixBuild }, certOverrides: { mode: 'main-final' } });
  // 4. Legacy 0.58 polish task without kind cannot qualify for main-final.
  const legacyNoKindIssue = 'TEST-5', legacyNoKindHead = '3'.repeat(40);
  writeLegacy({ issue: legacyNoKindIssue, head: legacyNoKindHead, scope: 'task',
    expected: { expectedItems: [{ id: 'C1', source: 'task', expectation: 'Plain check' }], taskCriteria: ['C1'] },
    certOverrides: { mode: 'main-final' } });
  // 5. Foreign issue outside state cannot inherit carried polish by naming an existing project.
  const foreignIssue = 'TEST-8', foreignHead = '4'.repeat(40);
  writeLegacy({ issue: foreignIssue, head: foreignHead, scope: 'project',
    expected: { project, build: [{ issue: polishIssue, head: polishHead }, { issue: foreignIssue, head: foreignHead }] } });

  const state = {
    tasks: {
      [ISSUE]: { head: HEAD, project: null, polish: true },
      [mainFinalIssue]: { head: headMainFinal, project: null, polish: true },
      [noiseIssue]: { head: headNoise, project: null, polish: true },
      [polishIssue]: { head: polishHead, project },
      [fixIssue]: { head: fixHead, project },
      [ordinaryIssue]: { head: ordinaryHead, project: null },
      [legacyNoKindIssue]: { head: legacyNoKindHead, project: null, polish: true },
    },
    projects: {
      [project]: {
        heldIssues: [],
        issues: [
          { issue: 'TEST-99', head: null, statusType: 'started', mergedAt: null, labels: [] },
          { issue: polishIssue, head: polishHead, statusType: 'completed', mergedAt: '2026-12-06T00:00:00Z', labels: ['Доводка'] },
          { issue: fixIssue, head: fixHead, statusType: 'started', mergedAt: null, labels: [] },
        ],
      },
    },
  };

  // Admission view works from in-memory state even before qa/state.json has it and skips missing qa/<member> folders.
  fs.unlinkSync(path.join(f.root, 'qa/state.json'));
  const admission = legacyPublicationsAtAdmission(f.root, ['TEST-99', polishIssue, fixIssue], 'config', state);
  assert.deepEqual(Object.keys(admission.passes).sort(), [
    `${polishIssue}/${polishHead}/project`,
    `${polishIssue}/${polishHead}/task`,
    `${fixIssue}/${fixHead}/project`,
    `${fixIssue}/${fixHead}/task`,
  ].sort());

  // Install snapshot uses qa/state.json.
  atomicJson(path.join(f.root, 'qa/state.json'), state);
  const recorded = recordLegacyQaPublications([{ root: f.root, config: f.configFile }]);
  assert.deepEqual(recorded.errors, []);
  const passes = Object.keys(JSON.parse(fs.readFileSync(f.snapshot, 'utf8')).passes).sort();
  assert.deepEqual(passes, [
    `${ISSUE}/${HEAD}/task`,
    `${mainFinalIssue}/${headMainFinal}/task`,
    `${noiseIssue}/${headNoise}/task`,
    `${polishIssue}/${polishHead}/project`,
    `${polishIssue}/${polishHead}/task`,
    `${fixIssue}/${fixHead}/project`,
    `${fixIssue}/${fixHead}/task`,
  ].sort());

  // Every valid legacy polish pass opens qaDeliveryState without "не опубликовано".
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: ISSUE, head: HEAD, shipCertificate: f.shipCertificate, state }).state, 'passed');
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: mainFinalIssue, head: headMainFinal, mode: 'main-final', state }).state, 'passed');
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: noiseIssue, head: headNoise,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${noiseIssue}\nHead SHA: ${headNoise}\nPR: #1`, state }).state, 'passed');
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: fixIssue, head: fixHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fixIssue}\nHead SHA: ${fixHead}\nPR: #1`, state }).state, 'passed');
  // Rejected non-polish spoofed pass stays ungrandfathered.
  assert.match(qaDeliveryState({ root: f.root, config: f.config, issue: ordinaryIssue, head: ordinaryHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${ordinaryIssue}\nHead SHA: ${ordinaryHead}\nPR: #1`, state }).reason, /не опубликовано/);
});

test('MONO-655 stale admission state cannot shadow live carried polish of a neighbor project task', t => {
  const f = fixture(t);
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const project = 'fixture-project';
  const polishIssue = 'TEST-2', polishHead = 'e'.repeat(40);
  const fixIssue = 'TEST-3', fixHead = 'f'.repeat(40);
  const build = [{ issue: polishIssue, head: polishHead }, { issue: fixIssue, head: fixHead }];
  const writeLegacy = ({ issue, head, scope, expected }) => {
    const dir = path.join(f.root, 'qa', issue, head);
    fs.mkdirSync(dir, { recursive: true });
    const evidence = path.join(dir, 'fixture.cast');
    writeFixtureVideo(evidence);
    const fullExpected = {
      issue, head, base: BASE, scope, kind: 'behavior', mode: 'ship', recipeSource: 'config',
      evidenceRoot: dir, expectedItems: [f.item, look], taskCriteria: ['C1', 'L1'],
      shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`,
      ...expected,
    };
    const cert = {
      issue, head, base: BASE, scope, kind: 'behavior', mode: 'ship', recipeSource: 'config',
      verdict: 'passed', gateEligible: true,
      ...(scope === 'project' ? { project, build: fullExpected.build } : {}),
      items: fullExpected.expectedItems.map(item => ({ ...item, outcome: 'passed', evidence: [evidence] })),
    };
    publishPassFile({ root: f.root, issue, head, scope, part: 'expected', value: fullExpected });
    publishPassFile({ root: f.root, issue, head, scope, part: 'report',
      value: { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) } });
  };
  writeLegacy({ issue: polishIssue, head: polishHead, scope: 'task', expected: { project } });
  writeLegacy({ issue: fixIssue, head: fixHead, scope: 'task', expected: { project, expectedItems: [f.item], taskCriteria: ['C1'] } });
  writeLegacy({ issue: fixIssue, head: fixHead, scope: 'project', expected: { project, build } });

  // Saved qaAdmission.state from before polishIssue merged and before fixIssue had a HEAD.
  const staleAdmission = {
    tasks: { [polishIssue]: { head: polishHead, project } },
    projects: {
      [project]: {
        heldIssues: [],
        issues: [
          { issue: polishIssue, head: polishHead, statusType: 'started', mergedAt: null, labels: ['Доводка'] },
          { issue: fixIssue, head: null, statusType: 'started', mergedAt: null, labels: [] },
        ],
      },
    },
  };
  // Live qa/state.json now has polishIssue merged and fixIssue at fixHead carrying polish duty.
  const liveState = {
    tasks: {
      [polishIssue]: { head: polishHead, project },
      [fixIssue]: { head: fixHead, project },
    },
    projects: {
      [project]: {
        heldIssues: [],
        issues: [
          { issue: polishIssue, head: polishHead, statusType: 'completed', mergedAt: '2026-12-06T00:00:00Z', labels: ['Доводка'] },
          { issue: fixIssue, head: fixHead, statusType: 'started', mergedAt: null, labels: [] },
        ],
      },
    },
  };
  atomicJson(path.join(f.root, 'qa/state.json'), liveState);

  const recorded = recordLegacyQaPublications([{ root: f.root, config: f.configFile, state: staleAdmission }]);
  assert.deepEqual(recorded.errors, []);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.snapshot, 'utf8')).passes).sort(), [
    `${polishIssue}/${polishHead}/task`,
    `${fixIssue}/${fixHead}/project`,
    `${fixIssue}/${fixHead}/task`,
  ].sort());
  // Both tasks pass qaDeliveryState against the permanent snapshot.
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: polishIssue, head: polishHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${polishIssue}\nHead SHA: ${polishHead}\nPR: #1`,
    state: staleAdmission }).state, 'passed');
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: fixIssue, head: fixHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fixIssue}\nHead SHA: ${fixHead}\nPR: #1`,
    state: liveState }).state, 'passed');
});

test('MONO-721: formatQaPublication leads with summary line above folded verbatim blocks and ignores excluded items', t => {
  const cases = [
    {
      verdict: 'passed',
      outcomes: ['passed', 'passed', 'excluded'],
      summary: 'Проверка тестировщика пройдена: пунктов 2, прошло 2, не прошло 0, не проверено 0. От владельца ничего не нужно.',
    },
    {
      verdict: 'failed',
      outcomes: ['passed', 'failed', 'failed', 'unverified', 'excluded', 'excluded'],
      summary: 'Проверка тестировщика нашла ошибки: пунктов 4, прошло 1, не прошло 2, не проверено 1. От владельца ничего не нужно.',
    },
    {
      verdict: 'unverified',
      outcomes: ['passed', 'unverified', 'unverified', 'excluded'],
      summary: 'Проверка тестировщика не завершена: пунктов 3, прошло 1, не прошло 0, не проверено 2. От владельца ничего не нужно.',
    },
  ];
  for (const scenario of cases) {
    const f = fixture(t);
    const items = scenario.outcomes.map((outcome, index) => ({
      id: `C${index + 1}`,
      source: outcome === 'excluded' ? 'requirement' : 'task',
      expectation: `Check ${index + 1}`,
      ...(outcome === 'excluded' ? {} : { kind: 'action', artboard: 'terminal', mode: 'default' }),
    }));
    publishPassFile({ ...f, part: 'expected', value: {
      ...f.expected,
      expectedItems: items,
      taskCriteria: items.filter((_, i) => scenario.outcomes[i] !== 'excluded').map(item => item.id),
    } });
    const opened = f.open('claude');
    writeFixtureVideo(f.mainVideo);
    const cert = {
      issue: f.issue, head: f.head, base: f.expected.base, scope: 'task', kind: 'behavior',
      mode: f.expected.mode, recipeSource: 'config', verdict: scenario.verdict, gateEligible: true,
      ...(opened.progress ? { pass: opened.progress.pass } : {}),
      items: items.map((item, i) => {
        const outcome = scenario.outcomes[i];
        return {
          ...item, outcome, evidence: [f.mainVideo],
          ...(outcome === 'excluded' ? { reason: 'Flaky on main', successor: 'https://linear.app/fixture/issue/TEST-99' }
            : outcome === 'passed' ? {} : { reason: `Outcome ${outcome}` }),
        };
      }),
    };
    const report = {
      certificate: `${QA_MARKER}\n${JSON.stringify(cert, null, 2)}`,
      summary: 'Fixture report with ```` characters and trailing space. ',
      launchId: opened.launch.id, family: opened.launch.family, mainVideo: opened.launch.mainVideo,
    };
    const rawReport = JSON.stringify(report, null, 3) + '\n\n';
    publishPassFile({ ...f, part: 'report', bytes: Buffer.from(rawReport) });
    assert.equal(settlePass(f).action, 'closed');

    const body = formatQaPublication({ ...f, launchId: opened.launch.id });
    const expectedBody = `${scenario.summary}\n\n>>> **Для агента**\n\n\`\`\`\`\`\n${rawReport}\n\`\`\`\`\`\n\n\`\`\`\n${report.certificate}\n\`\`\`\n>>>`;
    assert.equal(body, expectedBody);
    const firstLine = body.split('\n', 1)[0];
    assert.equal(firstLine, scenario.summary);
    assert.doesNotMatch(firstLine, /[A-Za-z/\\]/);
    assert.equal(firstLine.includes(opened.launch.id), false);
    assert.equal(formatQaPublication({ ...f, launchId: opened.launch.id }), body, 'deterministic across calls');
    const cliBody = cli('./orchestrator/qa.mjs', 'publication-body', '--root', f.root, '--issue', f.issue, '--head', f.head, '--launch-id', opened.launch.id);
    assert.equal(cliBody.status, 0, cliBody.stderr);
    assert.equal(cliBody.stdout, body);

    const evidence = readback(f, opened.launch);
    assert.equal(confirmQaPublication({ ...f, ...evidence }).launchId, opened.launch.id);
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body });
  }
});

test('MONO-721: no-behavior formatQaPublication uses certificate verdict with zero counters', t => {
  const labels = {
    passed: 'пройдена',
    failed: 'нашла ошибки',
    unverified: 'не завершена',
  };
  for (const [verdict, label] of Object.entries(labels)) {
    const f = fixture(t, { kind: 'no-behavior' });
    publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: [], taskCriteria: [] } });
    const opened = f.open('claude');
    const report = save(f, opened, verdict);
    const rawReport = fs.readFileSync(f.files.report, 'utf8');
    const summary = `Проверка тестировщика ${label}: пунктов 0, прошло 0, не прошло 0, не проверено 0. От владельца ничего не нужно.`;
    const body = formatQaPublication({ ...f, launchId: opened.launch.id });
    assert.equal(body, `${summary}\n\n>>> **Для агента**\n\n\`\`\`\`\`\n${rawReport}\n\`\`\`\`\`\n\n\`\`\`\n${report.certificate}\n\`\`\`\n>>>`);
    const evidence = readback(f, opened.launch);
    assert.equal(confirmQaPublication({ ...f, ...evidence }).attachment, null);
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body });
  }
});

test('MONO-721: verifyQaCommentPublication accepts both folded and previously confirmed bare-fence comments', t => {
  const f = fixture(t);
  const opened = f.open('claude');
  const report = save(f, opened);
  const rawReport = fs.readFileSync(f.files.report, 'utf8');
  const legacyBody = `\`\`\`\`\`\n${rawReport}\n\`\`\`\`\`\n\n\`\`\`\n${report.certificate}\n\`\`\``;
  const newBody = formatQaPublication({ ...f, launchId: opened.launch.id });
  assert.notEqual(newBody, legacyBody);

  const downloadedFile = path.join(f.root, 'download-legacy.cast');
  fs.copyFileSync(f.mainVideo, downloadedFile);
  const legacyFile = path.join(f.root, 'legacy-readback.md');
  fs.writeFileSync(legacyFile, legacyBody);
  confirmQaPublication({ ...f, launchId: opened.launch.id, commentId: 'legacy-comment', bodyFile: legacyFile,
    attachmentId: 'attachment-from-linear', downloadedFile });
  verifyQaCommentPublication({ ...f, commentId: 'legacy-comment', body: legacyBody });

  const newFile = path.join(f.root, 'new-readback.md');
  fs.writeFileSync(newFile, newBody);
  confirmQaPublication({ ...f, launchId: opened.launch.id, commentId: 'new-comment', bodyFile: newFile,
    attachmentId: 'attachment-from-linear', downloadedFile });
  verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: newBody });
  verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: legacyBody });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: newBody.replace('Fixture report', 'Tampered report') }), /report digest differs/);
});

test('MONO-721: formatQaPublication rejects malformed certificate inputs', t => {
  const f = fixture(t);
  const opened = f.open('claude');
  const report = save(f, opened);
  const cert = reportCertificate(report);
  const badCertificates = [
    JSON.stringify(cert),
    `${QA_MARKER}\n${JSON.stringify({ ...cert, verdict: 'unknown' })}`,
    `${QA_MARKER}\n${JSON.stringify({ ...cert, kind: 'no-behavior' })}`,
    `${QA_MARKER}\n${JSON.stringify({ ...cert, items: undefined })}`,
    `${QA_MARKER}\n${JSON.stringify({ ...cert, items: [{ ...cert.items[0], outcome: 'skipped' }] })}`,
  ];
  for (const certificate of badCertificates) {
    atomicJson(f.files.report, { ...report, certificate });
    assert.throws(() => formatQaPublication({ ...f, launchId: opened.launch.id }));
  }
});
