import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { closePolish, qaDeliveryState, qaPublicationPending } from './qa-gate.mjs';
import { openQaPass, publishPassFile, recordStep, settlePass } from './qa-progress.mjs';
import { confirmQaPublication, formatQaPublication, LEGACY_PUBLICATIONS, publicationDigest, readFences, verifyQaCommentPublication } from './qa-publication.mjs';
import { checkQaVideo, convertQaVideo, recordingBeside, RECORDINGS, requireVideoTools } from './qa-video.mjs';
import { fixtureReport, HOST_PATH, writeQaFixtureInputs, writeFixtureVideo, writeVideoTools } from './fixtures/qa-publication.mjs';
import { atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { QA_MARKER, qaCaptureBindingsFile, reportCertificate } from './qa-certificate.mjs';
import { packDefaults } from './settings.mjs';

const ISSUE = 'TEST-1', HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40);
const cli = (script, ...args) => spawnSync(process.execPath, [new URL(script, import.meta.url).pathname, ...args], { encoding: 'utf8' });
function fixture(t, options = {}) {
  const root = options.root ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-publication-')));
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

function legacyFence(value) {
  const longest = [...value.matchAll(/`+/g)].reduce((max, run) => Math.max(max, run[0].length), 0);
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return `${ticks}\n${value}\n${ticks}`;
}

function legacyFoldedBody(f) {
  const rawReport = fs.readFileSync(f.files.report, 'utf8');
  const report = JSON.parse(rawReport);
  return `Проверка тестировщика пройдена: пунктов 1, прошло 1, не прошло 0, не проверено 0. От владельца ничего не нужно.\n\n>>> **Для агента**\n\nПроверка шла на fixture-model, усилие high.\n\n${legacyFence(rawReport)}\n\n${legacyFence(report.certificate)}\n>>>`;
}

function tamperDigest(body, key) {
  return body.replace(new RegExp(`^(${key}: )([a-f0-9])`, 'm'), (_, prefix, first) =>
    `${prefix}${first === 'a' ? 'b' : 'a'}`);
}

function expectedShortBody({ human, files, issue, head, launchId, verdict, reportSha, certSha }) {
  return [
    human, '', '>>> **Для агента**', '', 'Проверка шла на fixture-model, усилие high.',
    `Файлы в папке проверки: ${files}.`, '', '```text', 'mono-qa publication', 'version: 1',
    `issue: ${issue}`, 'scope: task', `head: ${head}`, `launchId: ${launchId}`, `verdict: ${verdict}`,
    'reportFile: task-report.json', `reportSha256: ${reportSha}`, `certificateSha256: ${certSha}`, '```', '>>>',
  ].join('\n');
}

function readback(f, launch) {
  const bodyFile = path.join(f.root, 'readback.md'), downloadedFile = path.join(f.root, 'download.mp4');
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
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано.*нет итоговой сверки/);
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
    [{ ...qa.assignment, message: { content: qa.assignment.message.content[0].text.replace(opened.launch.mainVideo, '/other.mp4') } }, final],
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
    assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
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
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  atomicJson(f.files.publication, old);
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /отпечаток итоговой сверки/);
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
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  const evidence = readback(f, opened.launch);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence, attachmentId: undefined }), /attachment is missing/);
  assert.equal(fs.existsSync(f.files.publication), false);
  assert.equal(confirmQaPublication({ ...f, ...evidence }).attachment.id, evidence.attachmentId);
  assert.equal(f.gate().state, 'passed');
  assert.equal(f.gate().publicationPending, undefined);
  const receipt = JSON.parse(fs.readFileSync(f.files.publication));
  const video = fs.readFileSync(f.mainVideo);
  fs.writeFileSync(f.mainVideo, 'replacement recording');
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано.*attachment confirmation/);
  fs.writeFileSync(f.mainVideo, video);
  for (const field of ['report', 'certificate', 'launchId']) {
    atomicJson(f.files.publication, { ...receipt, [field]: 'wrong' });
    assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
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
  assert.match(original, /^Проверка тестировщика пройдена: пунктов 1, прошло 1, не прошло 0, не проверено 0\. От владельца ничего не нужно\.\n\n>>> \*\*Для агента\*\*\n\nПроверка шла на fixture-model, усилие high\.\nФайлы в папке проверки: task-report\.json \(отчёт и сертификат\), fixture\.mp4\.\n\n```text\nmono-qa publication\n/);
  assert.match(original, /\n```\n>>>$/);
  for (const [change, reason] of [
    [tamperDigest(original, 'reportSha256'), /report digest differs/],
    [tamperDigest(original, 'certificateSha256'), /certificate digest differs/],
    [original.replace(f.head, 'c'.repeat(40)), /another commit/],
    [original.replace('verdict: passed', 'verdict: failed'), /verdict differs/],
  ]) {
    fs.writeFileSync(evidence.bodyFile, change);
    assert.throws(() => confirmQaPublication({ ...f, ...evidence }), reason);
    assert.equal(fs.existsSync(f.files.publication), false);
  }
  const legacyCrlf = legacyFoldedBody(f).replaceAll('\n', '\r\n');
  fs.writeFileSync(evidence.bodyFile, legacyCrlf);
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /with LF/);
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
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  const otherVideo = path.join(f.dir, 'other.mp4');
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
  const exampleCert = '```text\nmono-qa certificate\n{"issue":"TEST-1","head":"invalid","scope":"task"}\n```';
  const examplePub = '```text\nmono-qa publication\nversion: 1\nissue: OTHER-9\nscope: task\nhead: invalid\nlaunchId: 00000000-0000-0000-0000-000000000000\nverdict: passed\nreportSha256: ' + '0'.repeat(64) + '\ncertificateSha256: ' + '0'.repeat(64) + '\n```';
  // The first block is empty, and the second contains a longer inline backtick run.
  const extra = '```\n```\n\n```text title=Example\nExample with ```` inline backticks\n```\n\n~~~\n```\n~~~';
  const middle = body.indexOf('\n\n```text\nmono-qa publication');
  assert.ok(middle > 0);
  for (const changed of [exampleCert + '\n\n' + body, examplePub + '\n\n' + body, extra + '\n\n' + body,
    body.slice(0, middle) + '\n\n' + examplePub + body.slice(middle) + '\n\n```text\nUnclosed note']) {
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
  f.mainVideo = second.launch.mainVideo;
  save(f, second);
  assert.equal(body('--launch-id', second.launch.id).status, 0);
  atomicJson(f.files.publication, priorReceipt);
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  const current = readback(f, second.launch);
  confirmQaPublication({ ...f, ...current });
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /different launch/);
  assert.equal(f.gate().state, 'passed', 'a late retry of the first launch does not revoke the second receipt');
});

test('MONO-1135: a behavior pass with kind-less items saves its results and settles like any other', t => {
  const f = fixture(t, { kinded: false });
  const opened = f.open();
  assert.deepEqual([opened.progress.action, opened.progress.pending], ['start', ['C1']]);
  assert.equal(JSON.parse(fs.readFileSync(f.files.launch)).id, opened.launch.id);
  save(f, opened);
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(f.gate().state, 'passed');
  assert.equal(f.gate().publicationPending, undefined);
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
  assert.equal(pending.state, 'failed');
  assert.match(pending.reason, new RegExp(`task QA ${verdict}`));
  assert.equal(pending.publicationPending, undefined);
  assert.equal(pending.lists.holding[0].item, 'C1');
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.match(f.gate().reason, new RegExp(`task QA ${verdict}`));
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
  assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(f.gate().state, 'passed');
  assert.equal(f.gate().publicationPending, undefined);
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
  input.mainVideo = run.launch.mainVideo;
  writeFixtureVideo(input.mainVideo);
  assert.match(gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  confirmQaPublication({ ...input, ...readback(input, run.launch) });
  assert.equal(gate().state, 'passed');
  assert.equal(gate().publicationPending, undefined);
});

test('MONO-1224: a pass that did not close has no publication body, confirmation or admission', t => {
  for (const family of ['claude', 'gpt']) for (const kinded of [false, true]) {
    const f = fixture(t, { kinded }), opened = f.open(family);
    writeFixtureVideo(f.mainVideo);
    recordStep({ ...f, pass: opened.progress.pass, item: f.item.id, result: 'failed', evidence: [f.mainVideo] });
    const report = fixtureReport(f, opened);
    publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(report)) });
    assert.equal(settlePass(f).action, 'waiting');
    assert.throws(() => formatQaPublication({ ...f, launchId: opened.launch.id }), /is not finished/);
    const bodyFile = path.join(f.root, 'body.md'), downloadedFile = path.join(f.root, 'download.mp4');
    fs.writeFileSync(bodyFile, '`````\n' + JSON.stringify(report) + '\n`````\n\n```\n' + report.certificate + '\n```');
    fs.copyFileSync(f.mainVideo, downloadedFile);
    assert.throws(() => confirmQaPublication({ ...f, launchId: opened.launch.id, commentId: 'c1', bodyFile, attachmentId: 'v1', downloadedFile }), /is not finished/);
    // A confirmation written before this check opens nothing either.
    atomicJson(f.files.publication, { launchId: opened.launch.id, commentId: 'c1', report: publicationDigest(fs.readFileSync(f.files.report)),
      certificate: publicationDigest(report.certificate), attachment: { id: 'v1', sha256: publicationDigest(fs.readFileSync(f.mainVideo)) } });
    assert.notEqual(f.gate().state, 'passed');
  }
});

test('MONO-1224: the body takes model and effort from the launch and refuses a report of another task or commit', t => {
  const f = fixture(t, { kind: 'no-behavior' }), opened = f.open('gpt');
  const report = { ...fixtureReport(f, opened), summary: 'Проверила other-model, усилие low' };
  const body = value => {
    publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(value)) });
    return formatQaPublication({ ...f, launchId: opened.launch.id });
  };
  assert.match(body(report), /^Проверка шла на fixture-model, усилие high\.$/m);
  for (const [from, to] of [[ISSUE, 'TEST-2'], [HEAD, 'c'.repeat(40)]])
    assert.throws(() => body({ ...report, certificate: report.certificate.replace(from, to) }), /another task or commit/);
});

test('MONO-1226: antigravity launch publishes and confirms with video, marking unconfirmed models without breaking the pass', t => {
  for (const [modelConfirmed, line] of [
    [undefined, /^Проверка шла на gemini-fixture, усилие high\.$/m],
    [false, /^Проверка: выбрано gemini-fixture, усилие high, не подтверждено\.$/m],
  ]) {
    const f = fixture(t);
    const opened = f.open('antigravity', { model: 'gemini-fixture', effort: 'high', ...(modelConfirmed === false ? { modelConfirmed: false } : {}) });
    assert.equal(opened.launch.family, 'antigravity');
    assert.equal(opened.launch.modelConfirmed, modelConfirmed);
    save(f, opened);
    const body = formatQaPublication({ ...f, launchId: opened.launch.id });
    assert.match(body, line);
    const evidence = readback(f, opened.launch);
    const confirmed = confirmQaPublication({ ...f, ...evidence });
    assert.equal(confirmed.attachment.id, evidence.attachmentId);
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body });
    assert.equal(f.gate().state, 'passed');
  }
  const missing = fixture(t, { kind: 'no-behavior' });
  const orphan = { ...fixtureReport(missing, { launch: { id: undefined, family: 'antigravity', mainVideo: null } }), family: 'antigravity' };
  delete orphan.launchId;
  assert.throws(() => publishPassFile({ ...missing, part: 'report', bytes: Buffer.from(JSON.stringify(orphan)) }), /requires a launch record/);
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
    const problemLines = [
      ...cert.items.filter(item => item.outcome === 'failed').map(item => `- ${item.id} (не прошёл): ${item.reason}`),
      ...cert.items.filter(item => item.outcome === 'unverified').map(item => `- ${item.id} (не проверен): ${item.reason}`),
    ];
    const human = problemLines.length ? `${scenario.summary}\n\nНепройденные и непроверенные пункты:\n${problemLines.join('\n')}` : scenario.summary;
    assert.equal(body, expectedShortBody({
      human, files: 'task-report.json (отчёт и сертификат), fixture.mp4',
      issue: f.issue, head: f.head, launchId: opened.launch.id, verdict: scenario.verdict,
      reportSha: publicationDigest(Buffer.from(rawReport)), certSha: publicationDigest(report.certificate),
    }));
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
  for (const [verdict, label] of Object.entries({ passed: 'пройдена', failed: 'нашла ошибки', unverified: 'не завершена' })) {
    const f = fixture(t, { kind: 'no-behavior' });
    publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: [], taskCriteria: [] } });
    const opened = f.open('claude');
    const report = save(f, opened, verdict);
    const summary = `Проверка тестировщика ${label}: пунктов 0, прошло 0, не прошло 0, не проверено 0. От владельца ничего не нужно.`;
    const body = formatQaPublication({ ...f, launchId: opened.launch.id });
    assert.equal(body, expectedShortBody({
      human: verdict === 'passed' ? summary : `${summary}\n\nПричина: Comments only`,
      files: 'task-report.json (отчёт и сертификат)', issue: f.issue, head: f.head, launchId: opened.launch.id,
      verdict, reportSha: publicationDigest(fs.readFileSync(f.files.report)), certSha: publicationDigest(report.certificate),
    }));
    const evidence = readback(f, opened.launch);
    assert.equal(confirmQaPublication({ ...f, ...evidence }).attachment, null);
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body });
  }
});

test('MONO-721: verifyQaCommentPublication accepts both short, folded and previously confirmed bare-fence comments', t => {
  const f = fixture(t);
  const opened = f.open('claude');
  const report = save(f, opened);
  const rawReport = fs.readFileSync(f.files.report, 'utf8');
  const legacyBody = `\`\`\`\`\`\n${rawReport}\n\`\`\`\`\`\n\n\`\`\`\n${report.certificate}\n\`\`\``;
  const legacyFolded = legacyFoldedBody(f);
  const newBody = formatQaPublication({ ...f, launchId: opened.launch.id });
  assert.notEqual(newBody, legacyBody);

  const downloadedFile = path.join(f.root, 'download-legacy.cast');
  fs.copyFileSync(f.mainVideo, downloadedFile);
  const legacyFile = path.join(f.root, 'legacy-readback.md');
  fs.writeFileSync(legacyFile, legacyBody);
  confirmQaPublication({ ...f, launchId: opened.launch.id, commentId: 'legacy-comment', bodyFile: legacyFile,
    attachmentId: 'attachment-from-linear', downloadedFile });
  verifyQaCommentPublication({ ...f, commentId: 'legacy-comment', body: legacyBody });
  verifyQaCommentPublication({ ...f, commentId: 'legacy-comment', body: legacyFolded });

  const newFile = path.join(f.root, 'new-readback.md');
  fs.writeFileSync(newFile, newBody);
  confirmQaPublication({ ...f, launchId: opened.launch.id, commentId: 'new-comment', bodyFile: newFile,
    attachmentId: 'attachment-from-linear', downloadedFile });
  verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: newBody });
  verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: legacyBody });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: tamperDigest(newBody, 'reportSha256') }), /report digest differs/);
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: 'new-comment', body: legacyBody.replace('Fixture report', 'Tampered report') }), /report digest differs/);
});

test('MONO-1259: a legacy report Linear stored without the last newline of its code block still matches', t => {
  const f = fixture(t), opened = f.open();
  save(f, opened);
  const evidence = readback(f, opened.launch), body = legacyFoldedBody(f);
  const stored = body.replace('}\n\n\n`````\n', '}\n\n`````\n');
  assert.notEqual(stored, body);
  fs.writeFileSync(evidence.bodyFile, stored);
  confirmQaPublication({ ...f, ...evidence });
  for (const text of [body, stored]) verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: text });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: stored.replace('Fixture report', 'Edited report') }), /report digest differs/);
});

test('MONO-1335: a legacy report and certificate with inline triple backticks still confirm when Linear shortens four-backtick fences to three', t => {
  const expectation = 'Строка в блоке кода (``` и ~~~) не считается.';
  const f = fixture(t);
  const item = { ...f.item, expectation };
  publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: [item], taskCriteria: [item.id] } });
  const opened = f.open();
  writeFixtureVideo(f.mainVideo);
  const cert = {
    issue: f.issue, head: f.head, base: f.expected.base, scope: 'task', kind: 'behavior',
    mode: f.expected.mode, recipeSource: 'config', verdict: 'passed', gateEligible: true,
    pass: opened.progress.pass,
    items: [{ ...item, outcome: 'passed', evidence: [f.mainVideo] }],
  };
  const report = {
    launchId: opened.launch.id, family: opened.launch.family, mainVideo: opened.launch.mainVideo,
    summary: 'Отчёт с инлайновыми ``` и ~~~ в описании.',
    certificate: `${QA_MARKER}\n${JSON.stringify(cert, null, 2)}`,
  };
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(report, null, 2) + '\n') });
  assert.equal(settlePass(f).action, 'closed');

  const evidence = readback(f, opened.launch);
  const sent = legacyFoldedBody(f);
  assert.equal([...sent.matchAll(/^````$/gm)].length, 4);
  // Mirror Linear's readback normalization from 0.97.0 (publication-diff.txt):
  // four-backtick fences become three, trailing blank line in the report block drops, blank line appears before >>>.
  const stored = sent
    .replaceAll('\n````\n', '\n```\n')
    .replace('}\n\n```\n', '}\n```\n')
    .replace('\n```\n>>>', '\n```\n\n>>>');
  assert.notEqual(stored, sent);
  assert.equal([...stored.matchAll(/^```$/gm)].length, 4);

  const blocks = readFences(stored);
  assert.equal(blocks.length, 2);
  const parsed = reportCertificate({ certificate: blocks[1] });
  assert.equal(parsed.issue, f.issue);
  assert.equal(parsed.head, f.head);
  assert.equal(parsed.verdict, 'passed');
  assert.equal(parsed.items[0].expectation, expectation);

  fs.writeFileSync(evidence.bodyFile, stored);
  assert.equal(confirmQaPublication({ ...f, ...evidence }).launchId, opened.launch.id);
  assert.equal(f.gate().state, 'passed');
  for (const text of [sent, stored]) verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: text });

  const tamperedReport = stored.replace('в описании.', 'изменено.');
  const certOffset = stored.lastIndexOf(QA_MARKER);
  const tamperedCert = stored.slice(0, certOffset) + stored.slice(certOffset).replace('не считается.', 'подменена.');
  const tamperedCases = [[tamperedReport, /report digest differs/], [tamperedCert, /certificate digest differs/]];
  for (const [tampered, reason] of tamperedCases)
    assert.throws(() => verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: tampered }), reason);
  for (const [tampered, reason] of tamperedCases) {
    fs.writeFileSync(evidence.bodyFile, tampered);
    assert.throws(() => confirmQaPublication({ ...f, ...evidence }), reason);
  }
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

test('MONO-1252: a pass confirmed before the Mono folder moved stays valid after it', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-moved-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.mono-agent-workflow/orchestrator/demo');
  fs.mkdirSync(root, { recursive: true });
  const f = fixture(t, { root }), opened = f.open();
  save(f, opened);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(f.gate().state, 'passed');
  fs.renameSync(path.join(home, '.mono-agent-workflow'), path.join(home, '.mono'));
  fs.symlinkSync('.mono', path.join(home, '.mono-agent-workflow'));
  for (const name of ['.mono', '.mono-agent-workflow'])
    assert.equal(qaDeliveryState({ ...f, root: path.join(home, name, 'orchestrator/demo'), mode: 'ship' }).state, 'passed', name);
});

test('MONO-1204: a new pass takes only MP4 as its main video and a refusal keeps the previous confirmation', t => {
  const f = fixture(t), opened = f.open();
  save(f, opened);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  for (const format of ['cast', 'webm'])
    assert.throws(() => f.open('claude', { mainVideo: recordingBeside(f.mainVideo, format) }), /должно быть \.mp4/);
  assert.equal(f.gate().state, 'passed');
});

test('MONO-1204: passes launched with .cast or WebM before the update can be confirmed and stay valid', t => {
  for (const format of ['cast', 'webm']) {
    const f = fixture(t), { launch, ...opened } = f.open();
    f.mainVideo = recordingBeside(f.mainVideo, format);
    const old = { ...opened, launch: { ...launch, mainVideo: f.mainVideo } };
    atomicJson(f.files.launch, old.launch);
    save(f, old);
    const evidence = readback(f, launch);
    confirmQaPublication({ ...f, ...evidence });
    assert.equal(f.gate().state, 'passed');
    verifyQaCommentPublication({ ...f, commentId: evidence.commentId, body: fs.readFileSync(evidence.bodyFile, 'utf8') });
  }
});

test('MONO-1204: a recording becomes MP4 beside its source; a failed conversion leaves nothing to publish', t => {
  const f = fixture(t), opened = f.open(), PATH = process.env.PATH;
  save(f, opened);
  const bin = writeVideoTools(path.join(f.root, 'bin')), log = path.join(bin, 'video-calls.jsonl');
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin + path.delimiter + PATH;
  const evidence = readback(f, opened.launch), kept = fs.readdirSync(f.dir);
  for (const format of ['cast', 'webm']) {
    const from = recordingBeside(f.mainVideo, format);
    fs.writeFileSync(from, `source ${format}`); fs.rmSync(f.mainVideo); fs.rmSync(log, { force: true });
    const run = cli('./orchestrator/qa.mjs', 'video', '--from', from, '--to', f.mainVideo);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(from, 'utf8'), fs.readFileSync(f.mainVideo, 'utf8'));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map(call => call[0]), format === 'cast' ? ['agg', 'ffmpeg'] : ['ffmpeg']);
    if (format === 'cast') assert.match(calls[0].join(' '), /--idle-time-limit 3 --font-size 16 --fps-cap 10 --last-frame-duration 5/);
    assert.match(calls.at(-1).join(' '), /-c:v libx264 -pix_fmt yuv420p -movflags \+faststart/);
  }
  fs.rmSync(f.mainVideo);
  // ffmpeg dies after it has written a part of the file.
  fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nfor out; do :; done\necho cut > "$out"\necho "bad stream" >&2\nexit 1\n');
  assert.throws(() => convertQaVideo({ from: recordingBeside(f.mainVideo, 'cast'), to: f.mainVideo }), /не переведено в MP4, ffmpeg: bad stream/);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), [...kept.filter(name => name !== path.basename(f.mainVideo)), 'fixture.cast', 'fixture.webm'].sort());
  assert.throws(() => confirmQaPublication({ ...f, ...evidence }), /не опубликовано/);
  assert.notEqual(f.gate().state, 'passed');
});

test('MONO-1204: a main MP4 without a picture or cut short is not confirmed, whoever made it', t => {
  const f = fixture(t), opened = f.open();
  save(f, opened);
  for (const [bytes, reason] of [['no stream', /обрезано/], ['cut', /не читается, ffprobe: moov atom/],
    ['webm', /не MP4/], ['short', /обрезано/], ['damaged', /не читается, ffmpeg: Invalid NAL/]]) {
    fs.writeFileSync(f.mainVideo, bytes);
    assert.throws(() => confirmQaPublication({ ...f, ...readback(f, opened.launch) }), reason);
    assert.match(f.gate().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  }
});

test('MONO-1204: a new pass on a used video path has no video until its own conversion and keeps the old file', t => {
  const f = fixture(t), first = f.open(), PATH = process.env.PATH;
  save(f, first);
  confirmQaPublication({ ...f, ...readback(f, first.launch) });
  const oldPath = f.mainVideo, old = fs.readFileSync(oldPath);
  const { launch } = f.open();
  assert.notEqual(launch.mainVideo, oldPath);
  assert.equal(fs.existsSync(launch.mainVideo), false);
  assert.deepEqual(fs.readFileSync(oldPath), old);
  const bin = writeVideoTools(path.join(f.root, 'bin')), source = path.join(f.dir, 'second.webm');
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin + path.delimiter + PATH;
  fs.writeFileSync(source, 'second');
  for (let time = 0; time < 3; time++) convertQaVideo({ from: source, to: launch.mainVideo });
  // A repeated conversion that fails leaves no video, and only the last replaced file is kept.
  const slow = (tool, body) => fs.writeFileSync(path.join(bin, tool), `#!${process.execPath}\n${body}`);
  slow('ffmpeg', "process.on('SIGTERM', () => process.exit(0)); require('node:fs').writeFileSync(process.argv.at(-1), 'cut'); setInterval(() => {}, 1000);");
  assert.throws(() => convertQaVideo({ from: source, to: launch.mainVideo, timeout: 2000 }), /не переведено в MP4, ffmpeg: ETIMEDOUT/);
  assert.equal(fs.existsSync(launch.mainVideo), false);
  const aside = fs.readdirSync(f.dir).filter(name => name.endsWith('.old'));
  assert.deepEqual(aside.map(name => fs.readFileSync(path.join(f.dir, name), 'utf8')), ['second']);
});

test('MONO-1204: a broken ffprobe stops a pass of any format and names one package', t => {
  const f = fixture(t), PATH = process.env.PATH;
  const bin = writeVideoTools(path.join(f.root, 'bin'));
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin + path.delimiter + PATH;
  for (const format of RECORDINGS) requireVideoTools(format);
  fs.writeFileSync(path.join(bin, 'ffprobe'), '#!/bin/sh\nexit 127\n', { mode: 0o700 });
  for (const format of RECORDINGS) assert.throws(() => requireVideoTools(format), /не запускается ffprobe\. Установите: brew install ffmpeg$/);
  fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nexit 127\n');
  assert.throws(() => requireVideoTools('webm'), /ffmpeg и ffprobe\. Установите: brew install ffmpeg$/);
});

test('MONO-1204: a recording that is already the main video stays as it is', t => {
  const f = fixture(t), { launch } = f.open();
  writeFixtureVideo(launch.mainVideo);
  const bytes = fs.readFileSync(launch.mainVideo), names = fs.readdirSync(f.dir);
  assert.equal(convertQaVideo({ from: launch.mainVideo, to: launch.mainVideo }), launch.mainVideo);
  assert.deepEqual(fs.readFileSync(launch.mainVideo), bytes);
  assert.deepEqual(fs.readdirSync(f.dir), names);
});

const realTools = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version'], { env: { PATH: HOST_PATH } }).status === 0);
test('MONO-1204: real files that are cut, renamed or have no picture are refused', { skip: !realTools && 'needs ffmpeg and ffprobe' }, t => {
  const f = fixture(t), PATH = process.env.PATH, at = name => path.join(f.root, name);
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = HOST_PATH;
  const run = (tool, ...args) => {
    const result = spawnSync(tool, ['-v', 'error', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  run('ffmpeg', '-f', 'lavfi', '-i', 'testsrc=duration=2:rate=10', '-c:v', 'libvpx', at('source.webm'));
  run('ffmpeg', '-f', 'lavfi', '-i', 'sine=duration=1', at('sound.mp4'));
  const whole = convertQaVideo({ from: at('source.webm'), to: at('whole.mp4') });
  checkQaVideo(whole);
  // An edit list hides the frames before the cut point, yet the file is whole.
  run('ffmpeg', '-ss', '0.5', '-i', whole, '-c', 'copy', at('trimmed.mp4'));
  checkQaVideo(at('trimmed.mp4'));
  const bytes = fs.readFileSync(whole);
  const packets = run('ffprobe', '-show_entries', 'packet=pos', '-of', 'csv=p=0', whole).trim().split('\n').map(line => parseInt(line, 10)).sort((a, b) => a - b);
  const cuts = { header: bytes.indexOf('mdat') + 4, 'inside a frame': packets[10] + 5, 'between frames': packets[10], 'last byte': bytes.length - 1 };
  fs.copyFileSync(at('source.webm'), at('renamed.mp4'));
  const accepted = Object.entries(cuts).map(([name, size]) => { fs.writeFileSync(at(`${name}.mp4`), bytes.subarray(0, size)); return name; })
    .concat('renamed', 'sound').filter(name => { try { checkQaVideo(at(`${name}.mp4`)); return true; } catch { return false; } });
  assert.deepEqual(accepted, []);
  assert.equal(convertQaVideo({ from: whole, to: whole }), whole);
  checkQaVideo(whole);
});

test('MONO-1418: closed pass refuses replacement before capture bindings and accepts identical bytes', t => {
  const f = fixture(t), opened = f.open('claude'), report = save(f, opened);
  const originalBytes = fs.readFileSync(f.files.report);
  const bindingsFile = qaCaptureBindingsFile(f.files.report);
  const withScreen = { ...report, summary: 'Shortened report',
    certificate: `${QA_MARKER}\n${JSON.stringify({ ...reportCertificate(report), screenComparison: [{ screen: 'main', screens: [] }] })}` };
  assert.throws(() => publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(withScreen) + '\n') }), /проход закрыт/i);
  assert.equal(fs.existsSync(bindingsFile), false);
  assert.deepEqual(fs.readFileSync(f.files.report), originalBytes);
  assert.equal(publishPassFile({ ...f, part: 'report', bytes: originalBytes }).file, f.files.report);
  assert.deepEqual(fs.readFileSync(f.files.report), originalBytes);
});

test('MONO-1418: closed green pass yields publicationPending; missing video, open/tampered or unproved progress hold (kinded & kind-less, project)', t => {
  for (const kinded of [true, false]) {
    const f = fixture(t, { kinded }), opened = f.open('claude');
    save(f, opened);
    const gate = f.gate();
    assert.equal(gate.state, 'passed', `kinded=${kinded}: ${gate.reason}`);
    assert.deepEqual(gate.publicationPending.map(({ issue, head, scope }) => ({ issue, head, scope })), [{ issue: f.issue, head: f.head, scope: 'task' }]);
    assert.match(gate.publicationPending[0].reason, /не опубликовано/);
    // Missing main video, tampered report, missing progress, or foreign progress all hold.
    const videoBytes = fs.readFileSync(f.mainVideo), savedBytes = fs.readFileSync(f.files.report), savedProgress = fs.readFileSync(f.files.progress);
    fs.unlinkSync(f.mainVideo);
    assert.equal(f.gate().state, 'waiting');
    fs.writeFileSync(f.mainVideo, videoBytes);
    atomicJson(f.files.report, { ...JSON.parse(savedBytes), summary: 'tampered' });
    assert.equal(f.gate().state, 'waiting');
    fs.writeFileSync(f.files.report, savedBytes);
    fs.unlinkSync(f.files.progress);
    assert.equal(f.gate().state, 'waiting');
    for (const patch of [{ issue: 'OTHER-9' }, { launchId: '00000000-0000-0000-0000-000000000000' }]) {
      atomicJson(f.files.progress, { ...JSON.parse(savedProgress), ...patch });
      assert.equal(f.gate().state, 'waiting');
    }
    // Confirmed pass without progress file keeps legacy behavior; restored progress + confirm has no debt.
    fs.unlinkSync(f.files.progress);
    confirmQaPublication({ ...f, ...readback(f, opened.launch) });
    assert.deepEqual([f.gate().state, f.gate().publicationPending], ['passed', undefined]);
  }
  // Kind-less open pass and project scope without progress file hold when unconfirmed.
  const openF = fixture(t, { kinded: false }), openRun = openF.open('claude');
  writeFixtureVideo(openF.mainVideo);
  publishPassFile({ ...openF, part: 'report', bytes: Buffer.from(JSON.stringify(fixtureReport(openF, openRun)) + '\n') });
  assert.equal(openF.gate().state, 'waiting');
  const pf = fixture(t, { mode: 'main-final' }), taskOpen = pf.open();
  save(pf, taskOpen); confirmQaPublication({ ...pf, ...readback(pf, taskOpen.launch) });
  const project = 'p-r1', build = [{ issue: pf.issue, head: pf.head }], input = { ...pf, scope: 'project' };
  const state = { tasks: { [pf.issue]: { head: pf.head, project } },
    projects: { [project]: { issues: [{ ...build[0], labels: ['Доводка'], statusType: 'started', mergedAt: null }] } } };
  publishPassFile({ ...input, part: 'expected', value: { ...pf.expected, scope: 'project', project, build } });
  const prun = openQaPass({ ...input, mainVideo: pf.mainVideo, family: 'claude', model: 'fixture', effort: 'high' });
  input.mainVideo = prun.launch.mainVideo; writeFixtureVideo(input.mainVideo);
  const preport = fixtureReport(pf, prun);
  publishPassFile({ ...input, part: 'report', bytes: Buffer.from(JSON.stringify({ ...preport, certificate: `${QA_MARKER}\n${JSON.stringify({ ...reportCertificate(preport), scope: 'project', project, build })}` })) });
  assert.equal(settlePass(input).action, 'closed');
  fs.unlinkSync(path.join(pf.dir, 'project-progress.json'));
  assert.equal(qaDeliveryState({ ...pf, state, mode: 'main-final' }).state, 'waiting');
});

test('MONO-1418 R1-2: no-behavior requires confirmation (red->green same launchId and refused Claude + edited summary)', t => {
  const f = fixture(t, { kind: 'no-behavior' });
  publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: [], taskCriteria: [] } });
  const opened = f.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa' });
  save(f, opened, 'failed');
  assert.equal(f.gate().state, 'waiting');
  const green = save(f, opened, 'passed');
  assert.equal(f.gate().state, 'waiting');
  const qa = claudeHelper(f, opened);
  qa.journal(qa.assignment, qa.finished({ ...green, summary: 'other' }));
  assert.equal(qa.begin().status, 1);
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify({ ...green, summary: 'edited summary' }) + '\n') });
  assert.equal(f.gate().state, 'waiting');
  qa.journal(qa.assignment, qa.finished(JSON.parse(fs.readFileSync(f.files.report, 'utf8'))));
  qa.beginAndEnd();
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.deepEqual([f.gate().state, f.gate().publicationPending], ['passed', undefined]);
});

test('MONO-1418 R2: closePolish live debt and project pass of another task on same SHA', t => {
  // closePolish: live debt in answer (never stored in gate.json), clears on confirm, reappears on loss.
  const f = fixture(t, { mode: 'main-final' }), opened = f.open('claude');
  save(f, opened);
  const closed = closePolish({ root: f.root, config: f.config, issue: f.issue, head: f.head });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.publicationPending?.length, 1);
  assert.match(closed.qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'gate.json'), 'utf8')).publicationPending, undefined);
  confirmQaPublication({ ...f, ...readback(f, opened.launch) });
  assert.equal(closePolish({ root: f.root, config: f.config, issue: f.issue, head: f.head }).qaPublicationPending, undefined);
  fs.unlinkSync(f.files.publication);
  assert.equal(closePolish({ root: f.root, config: f.config, issue: f.issue, head: f.head }).publicationPending?.length, 1);

  // Project pass owned by another task on the SAME SHA is found via build composition.
  const pf = fixture(t), other = 'TEST-2';
  const taskRun = pf.open('claude'); save(pf, taskRun);
  confirmQaPublication({ ...pf, ...readback(pf, taskRun.launch) });
  const projDir = path.join(pf.root, 'qa', other, pf.head), projVideo = path.join(projDir, 'proj.mp4');
  const build = [{ issue: pf.issue, head: pf.head }, { issue: other, head: pf.head }];
  const pState = { tasks: { [pf.issue]: { head: pf.head, project: 'p-same' }, [other]: { head: pf.head, project: 'p-same' } },
    projects: { 'p-same': { heldIssues: [pf.issue, other], issues: build.map(b => ({ ...b, labels: [], statusType: 'started', mergedAt: null })) } } };
  const otherShip = pf.shipCertificate.replace(pf.issue, other);
  const pIn = { ...pf, issue: other, scope: 'project', dir: projDir, mainVideo: projVideo, shipCertificate: otherShip,
    expected: { ...pf.expected, issue: other, scope: 'project', project: 'p-same', build, evidenceRoot: projDir, shipCertificate: otherShip } };
  publishPassFile({ ...pIn, part: 'expected', value: pIn.expected });
  const pRun = openQaPass({ ...pIn, family: 'claude', model: 'fixture', effort: 'high', mainVideo: projVideo });
  writeFixtureVideo(pRun.launch.mainVideo);
  const pRep = fixtureReport(pIn, pRun), pCert = { ...reportCertificate(pRep), issue: other, scope: 'project', project: 'p-same', build };
  publishPassFile({ ...pIn, part: 'report', bytes: Buffer.from(JSON.stringify({ ...pRep, certificate: `${QA_MARKER}\n${JSON.stringify(pCert)}` })) });
  assert.equal(settlePass(pIn).action, 'closed');
  const sameShaDebt = qaPublicationPending({ root: pf.root, issue: pf.issue, head: pf.head, state: pState });
  assert.deepEqual(sameShaDebt.map(({ issue, head, scope }) => ({ issue, head, scope })), [{ issue: other, head: pf.head, scope: 'project' }]);
  confirmQaPublication({ ...pIn, ...readback(pIn, pRun.launch) });
  assert.deepEqual(qaPublicationPending({ root: pf.root, issue: pf.issue, head: pf.head, state: pState }), []);
});

test('MONO-1430: open and launch-claude keep an unpublished passed pass intact without --replace', t => {
  const sf = fixture(t), tools = writeVideoTools(path.join(sf.root, 'tools'), ['agg', 'ffmpeg', 'ffprobe']);
  const tempHome = path.join(sf.root, 'home'); fs.mkdirSync(tempHome, { recursive: true });
  const sopen = sf.open('claude'); save(sf, sopen);
  // 0.104.0 pass without progress.launchId is also protected.
  const legacyProg = JSON.parse(fs.readFileSync(sf.files.progress, 'utf8'));
  delete legacyProg.launchId; atomicJson(sf.files.progress, legacyProg);
  const { model, effort } = packDefaults().models.roles.qa.claude;
  const runQa = (...args) => spawnSync(process.execPath, [new URL('./orchestrator/qa.mjs', import.meta.url).pathname,
    ...args, '--root', sf.root, '--issue', sf.issue, '--head', sf.head, '--config', sf.configFile],
  { encoding: 'utf8', env: { ...process.env, HOME: tempHome, PATH: tools + path.delimiter + HOST_PATH } });
  const snapshotDir = () => Object.fromEntries(fs.readdirSync(sf.dir).sort().map(name => [name, fs.readFileSync(path.join(sf.dir, name))]));
  const before = snapshotDir();

  // open without --replace refuses, leaves every file byte-for-byte intact, and publication-body works with old launchId.
  const blockedOpen = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo);
  assert.equal(blockedOpen.status, 1, blockedOpen.stdout);
  assert.equal(blockedOpen.stdout, '');
  assert.match(blockedOpen.stderr, /готовая проверка/);
  assert.doesNotMatch(blockedOpen.stderr, /Слиянию публикация не нужна/i);
  assert.ok(blockedOpen.stderr.includes(`publication-body`) && blockedOpen.stderr.includes(`--launch-id ${sopen.launch.id}`), blockedOpen.stderr);
  assert.match(blockedOpen.stderr, /Повторите исходную команду с --replace/u);
  assert.deepEqual(snapshotDir(), before);
  const pubBody = spawnSync(process.execPath, [new URL('./orchestrator/qa.mjs', import.meta.url).pathname,
    'publication-body', '--root', sf.root, '--issue', sf.issue, '--head', sf.head, '--launch-id', sopen.launch.id],
  { encoding: 'utf8', env: { ...process.env, HOME: tempHome } });
  assert.equal(pubBody.status, 0, pubBody.stderr);
  assert.ok(pubBody.stdout.includes(`launchId: ${sopen.launch.id}`));

  // launch-claude without --replace also refuses and touches nothing.
  const blockedClaude = runQa('launch-claude', '--recording', 'cast');
  assert.equal(blockedClaude.status, 1, blockedClaude.stdout);
  assert.equal(blockedClaude.stdout, '');
  assert.ok(blockedClaude.stderr.includes(`--launch-id ${sopen.launch.id}`) && blockedClaude.stderr.includes('--replace'), blockedClaude.stderr);
  assert.deepEqual(snapshotDir(), before);

  // With --replace, open starts a new pass without the old late warning.
  const replacedOpen = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo, '--replace');
  assert.equal(replacedOpen.status, 0, replacedOpen.stderr);
  assert.equal(replacedOpen.stderr, '');
  const parsedOpen = JSON.parse(replacedOpen.stdout);
  assert.notEqual(parsedOpen.launch.id, sopen.launch.id);
  sf.mainVideo = parsedOpen.launch.mainVideo; save(sf, parsedOpen);

  // With --replace, launch-claude starts a new pass without warning; an open (unclosed) pass replaces without --replace.
  const replacedClaude = runQa('launch-claude', '--recording', 'cast', '--replace');
  assert.equal(replacedClaude.status, 0, replacedClaude.stderr);
  assert.equal(replacedClaude.stderr, '');
  assert.ok(JSON.parse(replacedClaude.stdout).launch?.id);
  const overOpen = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo);
  assert.equal(overOpen.status, 0, overOpen.stderr);
  assert.ok(JSON.parse(overOpen.stdout).launch.id);

  // Failed, unverified, confirmed and damaged passes replace without --replace.
  for (const verdict of ['failed', 'unverified']) {
    const cur = JSON.parse(runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo).stdout);
    sf.mainVideo = cur.launch.mainVideo; save(sf, cur, verdict);
    const overRed = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo);
    assert.equal(overRed.status, 0, `verdict=${verdict}: ${overRed.stderr}`);
  }
  const fourth = JSON.parse(runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo).stdout);
  sf.mainVideo = fourth.launch.mainVideo; save(sf, fourth);
  confirmQaPublication({ ...sf, ...readback(sf, fourth.launch) });
  const overConfirmed = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo);
  assert.equal(overConfirmed.status, 0, overConfirmed.stderr);
  assert.equal(overConfirmed.stderr, '');

  const fifth = JSON.parse(overConfirmed.stdout);
  sf.mainVideo = fifth.launch.mainVideo; save(sf, fifth);
  fs.writeFileSync(sf.files.report, '{damaged');
  const overDamaged = runQa('open', '--family', 'claude', '--model', model, '--effort', effort, '--main-video', sf.mainVideo);
  assert.equal(overDamaged.status, 0, overDamaged.stderr);
});

test('MONO-1430 R1: no-behavior open/launch-claude, publish --part expected, and runnable refusal command', async t => {
  const qaScript = new URL('./orchestrator/qa.mjs', import.meta.url).pathname;
  const { model, effort } = packDefaults().models.roles.qa.claude;
  const checkRefusal = (res, expectedLaunchId, tempHome) => {
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.stdout, '');
    assert.doesNotMatch(res.stderr, /Слиянию публикация не нужна/i);
    assert.match(res.stderr, /изменились задача, рецепт или прежняя проверка уже не засчитывается/);
    const cmdLine = res.stderr.split('\n').find(line => line.startsWith('node '));
    assert.ok(cmdLine && cmdLine.includes(qaScript) && !cmdLine.endsWith('.'), res.stderr);
    const ran = spawnSync('/bin/sh', ['-c', cmdLine], { encoding: 'utf8', env: { ...process.env, HOME: tempHome } });
    assert.equal(ran.status, 0, `${cmdLine}\n${ran.stderr}`);
    assert.ok(ran.stdout.includes('mono-qa publication') && ran.stdout.includes(`launchId: ${expectedLaunchId}`), ran.stdout);
  };

  await t.test('no-behavior protected for open and launch-claude', t => {
    const nb = fixture(t, { kind: 'no-behavior' });
    const tempHome = path.join(nb.root, 'home'); fs.mkdirSync(tempHome, { recursive: true });
    publishPassFile({ ...nb, part: 'expected', value: { ...nb.expected, expectedItems: [], taskCriteria: [] } });
    const runNb = (...args) => spawnSync(process.execPath, [qaScript, ...args, '--root', nb.root, '--issue', nb.issue, '--head', nb.head, '--config', nb.configFile],
      { encoding: 'utf8', env: { ...process.env, HOME: tempHome } });
    const reason = 'Только правка комментариев';
    const openedNb = JSON.parse(runNb('open', '--family', 'claude', '--model', model, '--effort', effort, '--video-omission-reason', reason).stdout);
    save(nb, openedNb);
    const snapNb = () => Object.fromEntries(fs.readdirSync(nb.dir).sort().map(n => [n, fs.readFileSync(path.join(nb.dir, n))]));
    const beforeNb = snapNb();
    checkRefusal(runNb('open', '--family', 'claude', '--model', model, '--effort', effort, '--video-omission-reason', reason), openedNb.launch.id, tempHome);
    assert.deepEqual(snapNb(), beforeNb);
    checkRefusal(runNb('launch-claude', '--video-omission-reason', reason), openedNb.launch.id, tempHome);
    assert.deepEqual(snapNb(), beforeNb);
    const replacedNb = runNb('launch-claude', '--video-omission-reason', reason, '--replace');
    assert.equal(replacedNb.status, 0, replacedNb.stderr);
    assert.notEqual(JSON.parse(replacedNb.stdout).launch.id, openedNb.launch.id);
    const openedNb2 = JSON.parse(runNb('open', '--family', 'claude', '--model', model, '--effort', effort, '--video-omission-reason', reason).stdout);
    save(nb, openedNb2);
    confirmQaPublication({ ...nb, ...readback(nb, openedNb2.launch) });
    assert.equal(runNb('open', '--family', 'claude', '--model', model, '--effort', effort, '--video-omission-reason', reason).status, 0);
  });

  await t.test('publish --part expected same bytes pass, changed bytes refuse until --replace', t => {
    const bf = fixture(t), bHome = path.join(bf.root, 'home'); fs.mkdirSync(bHome, { recursive: true });
    const bOpen = bf.open('claude'); save(bf, bOpen);
    const runPub = (...args) => spawnSync(process.execPath, [qaScript, ...args, '--root', bf.root, '--issue', bf.issue, '--head', bf.head],
      { encoding: 'utf8', env: { ...process.env, HOME: bHome } });
    const sameFile = path.join(bf.root, 'same-expected.json'), otherFile = path.join(bf.root, 'other-expected.json');
    fs.writeFileSync(sameFile, fs.readFileSync(path.join(bf.dir, 'task-expected.json')));
    fs.writeFileSync(otherFile, JSON.stringify({ ...bf.expected, expectedItems: [{ ...bf.expected.expectedItems[0], expectation: 'Новое ожидание Парус' }] }, null, 2) + '\n');
    assert.equal(runPub('publish', '--part', 'expected', '--file', sameFile).status, 0);
    const snapBf = () => Object.fromEntries(fs.readdirSync(bf.dir).sort().map(n => [n, fs.readFileSync(path.join(bf.dir, n))]));
    const beforeBf = snapBf();
    checkRefusal(runPub('publish', '--part', 'expected', '--file', otherFile), bOpen.launch.id, bHome);
    assert.deepEqual(snapBf(), beforeBf);
    const repPub = runPub('publish', '--part', 'expected', '--file', otherFile, '--replace');
    assert.equal(repPub.status, 0, repPub.stderr);
    assert.match(fs.readFileSync(path.join(bf.dir, 'task-expected.json'), 'utf8'), /Новое ожидание Парус/);
  });

  await t.test('command line from refusal runs as-is and prints comment body', t => {
    const f = fixture(t), tools = writeVideoTools(path.join(f.root, 'tools'), ['agg', 'ffmpeg', 'ffprobe']);
    const fHome = path.join(f.root, 'home'); fs.mkdirSync(fHome, { recursive: true });
    const opened = f.open('claude'); save(f, opened);
    const blocked = spawnSync(process.execPath, [qaScript, 'open', '--root', f.root, '--issue', f.issue, '--head', f.head,
      '--config', f.configFile, '--family', 'claude', '--model', model, '--effort', effort, '--main-video', f.mainVideo],
    { encoding: 'utf8', env: { ...process.env, HOME: fHome, PATH: tools + path.delimiter + HOST_PATH } });
    checkRefusal(blocked, opened.launch.id, fHome);
  });
});

test('MONO-1419: huge reports, truncated lists/reasons, Linear markup variants and foreign report refusal', t => {
  const f = fixture(t), opened = f.open('claude'); writeFixtureVideo(f.mainVideo);
  const bigReport = { ...fixtureReport(f, opened), summary: 'Маяк: ' + 'Длинная строка отчёта. '.repeat(5500) };
  const rawBig = JSON.stringify(bigReport, null, 2) + '\n';
  assert.ok(rawBig.length > 100_000);
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(rawBig) });
  assert.equal(settlePass(f).action, 'closed');
  const body = formatQaPublication({ ...f, launchId: opened.launch.id }), ev = readback(f, opened.launch);
  assert.ok(body.length < 100_000 && !body.includes(f.root) && !body.includes(bigReport.summary.slice(0, 80)));
  assert.equal(confirmQaPublication({ ...f, ...ev }).launchId, opened.launch.id);
  assert.equal(f.gate().state, 'passed');
  for (const variant of [
    body.replaceAll('\n', '\r\n'),
    body.replace('```text\n', '```\n').replace('\n```\n>>>', '\n```\n\n>>>'),
    body.replace('```text\n', '~~~~\n').replace('\n```\n>>>', '\n~~~~\n>>>'),
    body.replace('mono-qa publication\n', 'mono-qa publication   \n\n').replace('reportSha256:', '\nreportSha256:  '),
    body.replace('>>> **Для агента**\n\n', '> **Для агента**\n>\n').replace(/^```text\n([\s\S]*?)\n```$/m, (_, s) => '> ```\n' + s.split('\n').map(l => `> ${l}`).join('\n') + '\n> ```'),
    body.replace('```text\n', '').replace('\n```\n>>>', '\n>>>\nNote: текст после раздела').replace('mono-qa publication', 'mono\\-qa publication')
      .replace('task-report.json', 'task\\-report\\.json').replaceAll(f.issue, f.issue.replace('-', '\\-')),
  ]) {
    fs.writeFileSync(ev.bodyFile, variant);
    assert.equal(confirmQaPublication({ ...f, ...ev }).launchId, opened.launch.id);
    verifyQaCommentPublication({ ...f, commentId: ev.commentId, body: variant });
  }
  const otherBytes = Buffer.from(JSON.stringify({ ...bigReport, summary: 'Изменённый отчёт Маяк' }, null, 2) + '\n');
  fs.writeFileSync(f.files.report, otherBytes);
  atomicJson(f.files.progress, { ...JSON.parse(fs.readFileSync(f.files.progress, 'utf8')), certificate: publicationDigest(otherBytes) });
  fs.writeFileSync(ev.bodyFile, body);
  assert.throws(() => confirmQaPublication({ ...f, ...ev }), /report digest differs/);
  const f35 = fixture(t), items = Array.from({ length: 35 }, (_, i) => ({ id: `C${i + 1}`, source: 'task', expectation: `Парус ${i + 1}`, kind: 'action', artboard: 'Main', mode: 'default' }));
  publishPassFile({ ...f35, part: 'expected', value: { ...f35.expected, expectedItems: items, taskCriteria: items.map(x => x.id) } });
  const o35 = f35.open('claude', { model: 'model-' + 'm'.repeat(500), effort: 'high' }); writeFixtureVideo(f35.mainVideo);
  const cert35 = { issue: f35.issue, head: f35.head, base: f35.expected.base, scope: 'task', kind: 'behavior', mode: f35.expected.mode, recipeSource: 'config', verdict: 'failed', gateEligible: true, pass: o35.progress.pass,
    items: items.map((item, i) => ({ ...item, outcome: i < 25 ? 'failed' : 'unverified', evidence: [f35.mainVideo], reason: `Парус ошибка ${i + 1}: ` + 'Длинная причина с переносом\nи ```заборами```. '.repeat(120) })) };
  const raw35 = JSON.stringify({ launchId: o35.launch.id, family: o35.launch.family, mainVideo: o35.launch.mainVideo, certificate: `${QA_MARKER}\n${JSON.stringify(cert35, null, 2)}` }) + '\n';
  assert.ok(raw35.length > 100_000);
  publishPassFile({ ...f35, part: 'report', bytes: Buffer.from(raw35) });
  assert.equal(settlePass(f35).action, 'closed');
  const b35 = formatQaPublication({ ...f35, launchId: o35.launch.id }), e35 = readback(f35, o35.launch);
  assert.ok(b35.length < 15_000 && !b35.includes(f35.root) && !b35.includes('- C21 ('));
  for (const re of [/- C1 \(не прошёл\): Парус ошибка 1: .*…$/m, /- C20 \(не прошёл\): Парус ошибка 20: .*…$/m, /^Ещё 15 записей в полном отчёте \(task-report\.json\)\.$/m]) assert.match(b35, re);
  assert.equal(confirmQaPublication({ ...f35, ...e35 }).launchId, o35.launch.id);
  verifyQaCommentPublication({ ...f35, commentId: e35.commentId, body: b35 });
});

test('MONO-1419 R1-1: verifyQaCommentPublication checks saved publication and launch binding without report file', t => {
  const f = fixture(t), opened = f.open('claude'); save(f, opened, 'failed');
  const ev = readback(f, opened.launch), orig = fs.readFileSync(ev.bodyFile, 'utf8');
  confirmQaPublication({ ...f, ...ev });
  const savedReport = fs.readFileSync(f.files.report), savedLaunch = JSON.parse(fs.readFileSync(f.files.launch, 'utf8'));
  fs.unlinkSync(f.files.report);
  verifyQaCommentPublication({ ...f, commentId: ev.commentId, body: orig });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: ev.commentId, body: orig.replace('verdict: failed', 'verdict: passed') }), /verdict differs/);
  atomicJson(f.files.report, { ...JSON.parse(savedReport), summary: 'Подменённый отчёт Маяк' });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: ev.commentId, body: orig.replace('verdict: failed', 'verdict: passed') }), /verdict differs/);
  fs.unlinkSync(f.files.report);
  atomicJson(f.files.launch, { ...savedLaunch, family: 'gpt' });
  assert.throws(() => verifyQaCommentPublication({ ...f, commentId: ev.commentId, body: orig }), /report family differs/);
  const nb = fixture(t, { kind: 'no-behavior' });
  publishPassFile({ ...nb, part: 'expected', value: { ...nb.expected, expectedItems: [], taskCriteria: [] } });
  const nbOpen = nb.open('claude', { model: 'sonnet', agent: 'mono-fixture-qa', videoOmissionReason: 'Comments only' });
  const nbReport = save(nb, nbOpen, 'failed'), qa = claudeHelper(nb, nbOpen);
  qa.journal(qa.assignment, qa.finished(nbReport)); qa.beginAndEnd();
  const nbEv = readback(nb, nbOpen.launch), nbBody = fs.readFileSync(nbEv.bodyFile, 'utf8');
  confirmQaPublication({ ...nb, ...nbEv });
  fs.unlinkSync(nb.files.report);
  verifyQaCommentPublication({ ...nb, commentId: nbEv.commentId, body: nbBody });
  assert.throws(() => verifyQaCommentPublication({ ...nb, commentId: nbEv.commentId, body: nbBody.replace('verdict: failed', 'verdict: passed') }), /verdict differs/);
  atomicJson(nb.files.launch, { ...nbOpen.launch, videoOmissionReason: 'Other reason' });
  assert.throws(() => verifyQaCommentPublication({ ...nb, commentId: nbEv.commentId, body: nbBody }), /video omission reason differs/);
});

test('MONO-1419 R1-2: block identity comes from certificate; project without/null issue and foreign cert fields', t => {
  for (const [family, certPatch] of [['claude', {}], ['claude', { issue: null }], ['gpt', { issue: null }]]) {
    const pf = fixture(t, { mode: 'main-final' }), project = 'proj-r1', build = [{ issue: pf.issue, head: pf.head }], pIn = { ...pf, scope: 'project' };
    publishPassFile({ ...pIn, part: 'expected', value: { ...pf.expected, scope: 'project', project, build } });
    const pRun = openQaPass({ ...pIn, family, model: 'fixture-model', effort: 'high', mainVideo: pf.mainVideo });
    pIn.mainVideo = pRun.launch.mainVideo; writeFixtureVideo(pIn.mainVideo);
    const baseRep = fixtureReport(pf, pRun);
    const writeProj = patch => {
      const cert = { ...reportCertificate(baseRep), scope: 'project', project, build, ...patch };
      if (!Object.hasOwn(patch, 'issue')) delete cert.issue;
      const raw = JSON.stringify({ ...baseRep, mainVideo: pRun.launch.mainVideo, certificate: `${QA_MARKER}\n${JSON.stringify(cert)}` }) + '\n';
      fs.writeFileSync(path.join(pf.dir, 'project-report.json'), raw);
      atomicJson(path.join(pf.dir, 'project-progress.json'), { ...JSON.parse(fs.readFileSync(path.join(pf.dir, 'project-progress.json'), 'utf8')),
        closedAt: '2026-12-30T00:00:00Z', closedBy: 'certificate', certificate: publicationDigest(Buffer.from(raw)) });
    };
    writeProj(certPatch);
    const projBody = formatQaPublication({ ...pIn, launchId: pRun.launch.id }), pEv = readback(pIn, pRun.launch);
    assert.doesNotMatch(projBody, /^issue:/m);
    confirmQaPublication({ ...pIn, ...pEv });
    confirmQaPublication({ ...pIn, ...pEv });
    assert.ok(fs.existsSync(path.join(pf.dir, 'project-publication.json')));
    assert.throws(() => verifyQaCommentPublication({ ...pf, commentId: pEv.commentId, body: projBody }), /QA certificate/);
    if (family === 'claude' && !Object.hasOwn(certPatch, 'issue')) {
      writeProj({ issue: 'OTHER-2' });
      assert.throws(() => formatQaPublication({ ...pIn, launchId: pRun.launch.id }), /another task or commit/);
      fs.writeFileSync(pEv.bodyFile, projBody);
      assert.throws(() => confirmQaPublication({ ...pIn, ...pEv }), /another task or commit/);
    }
  }
  const nb = fixture(t, { kind: 'no-behavior' });
  publishPassFile({ ...nb, part: 'expected', value: { ...nb.expected, expectedItems: [], taskCriteria: [] } });
  const nbRun = nb.open('claude'), good = save(nb, nbRun), goodCert = reportCertificate(good), nbEv = readback(nb, nbRun.launch);
  for (const patch of [{ issue: 'OTHER-2' }, { head: 'c'.repeat(40) }, { scope: 'project' }]) {
    const bad = { ...good, certificate: `${QA_MARKER}\n${JSON.stringify({ ...goodCert, ...patch })}` }, raw = JSON.stringify(bad) + '\n';
    fs.writeFileSync(nb.files.report, raw);
    fs.writeFileSync(nbEv.bodyFile, fs.readFileSync(nbEv.bodyFile, 'utf8')
      .replace(/^reportSha256: .+$/m, `reportSha256: ${publicationDigest(Buffer.from(raw))}`)
      .replace(/^certificateSha256: .+$/m, `certificateSha256: ${publicationDigest(bad.certificate)}`));
    assert.throws(() => confirmQaPublication({ ...nb, ...nbEv }), /another task or commit/);
  }
});

test('MONO-1419 R1-3: blocking bugs on passed/unverified/failed items (including acceptance, regression and >299-char diff)', t => {
  const publishCert = (f, opened, items, bugs) => {
    writeFixtureVideo(f.mainVideo);
    const cert = { issue: f.issue, head: f.head, base: f.expected.base, scope: 'task', kind: 'behavior',
      mode: f.expected.mode, recipeSource: 'config', verdict: 'failed', gateEligible: true, pass: opened.progress.pass, items, bugs };
    publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify({
      launchId: opened.launch.id, family: opened.launch.family, mainVideo: opened.launch.mainVideo, certificate: `${QA_MARKER}\n${JSON.stringify(cert)}`,
    }) + '\n') });
    assert.equal(settlePass(f).action, 'closed');
    return formatQaPublication({ ...f, launchId: opened.launch.id });
  };
  for (const outcome of ['passed', 'unverified']) for (const why of ['crash', 'security', 'data']) {
    const f = fixture(t), o = f.open('claude'), summary = `Парус ${why} на ${outcome}`;
    const body = publishCert(f, o,
      [{ ...f.item, outcome, evidence: [f.mainVideo], ...(outcome === 'unverified' ? { reason: 'Стенд недоступен' } : {}) }],
      [{ id: 'B1', class: 'blocking', why, item: f.item.id, summary }]);
    assert.match(body, new RegExp(`B1.*${why}.*${summary}`), `missing ${why} bug for ${outcome}`);
  }
  const prefix299 = 'П'.repeat(299);
  for (const [name, count, reason, bugs, present, absent] of [
    ['acceptance', 1, 'Сбой кнопки', [
      { id: 'B1', class: 'blocking', why: 'acceptance', item: 'C1', summary: 'Сбой   кнопки' },
      { id: 'B2', class: 'blocking', why: 'acceptance', item: 'C1', summary: 'Потеря данных в форме' },
      { id: 'B3', class: 'blocking', why: 'crash', summary: 'Аварийное завершение процесса' },
    ], ['- B2 (блокирующий баг, acceptance, C1): Потеря данных в форме', '- B3 (блокирующий баг, crash): Аварийное завершение процесса'], ['- B1 (']],
    ['regression', 1, `${prefix299}1`, [
      { id: 'B1', class: 'blocking', why: 'regression', item: 'C1', summary: `${prefix299}1` },
      { id: 'B2', class: 'blocking', why: 'regression', item: 'C1', summary: `${prefix299}2` },
    ], ['- B2 (блокирующий баг, regression, C1): '], ['- B1 (']],
    ['same-summary-diff-why', 1, 'Сбой кнопки', [
      { id: 'B1', class: 'blocking', why: 'crash', item: 'C1', summary: 'Обрыв записи' },
      { id: 'B2', class: 'blocking', why: 'data', item: 'C1', summary: 'Обрыв записи' },
      { id: 'B3', class: 'blocking', why: 'data', item: 'C1', summary: 'Обрыв   записи' },
      { id: 'B4', class: 'blocking', why: 'crash', summary: 'Общий сбой' },
      { id: 'B5', class: 'blocking', why: 'data', summary: 'Общий сбой' },
    ], ['- B1 (блокирующий баг, crash, C1): Обрыв записи', '- B2 (блокирующий баг, data, C1): Обрыв записи',
      '- B4 (блокирующий баг, crash): Общий сбой', '- B5 (блокирующий баг, data): Общий сбой'], ['- B3 (']],
    ['tail-19-failed', 19, 'Сбой', [
      { id: 'B1', class: 'blocking', why: 'crash', item: 'C1', summary: 'Обрыв записи' },
      { id: 'B2', class: 'blocking', why: 'data', item: 'C1', summary: 'Обрыв записи' },
    ], ['- B1 (блокирующий баг, crash, C1): Обрыв записи', 'Ещё 1 запись в полном отчёте (task-report.json).'], ['- B2 (']],
  ]) {
    const f = fixture(t), items = Array.from({ length: count }, (_, i) => ({ ...f.item, id: `C${i + 1}` }));
    if (count > 1) publishPassFile({ ...f, part: 'expected', value: { ...f.expected, expectedItems: items, taskCriteria: items.map(x => x.id) } });
    const body = publishCert(f, f.open('claude'), items.map(x => ({ ...x, outcome: 'failed', reason, evidence: [f.mainVideo] })), bugs);
    for (const s of present) assert.ok(body.includes(s), `${name}: expected ${s}`);
    for (const s of absent) assert.equal(body.includes(s), false, `${name}: unexpected ${s}`);
  }
});
