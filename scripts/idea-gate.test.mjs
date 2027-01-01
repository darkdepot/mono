import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { IDEA_GATE_DEFAULT_SINCE, ideaFingerprint, checkIdea, latestApproval, latestDesignApproval, parsePackageStart } from './idea-gate.mjs';
import { digest } from './runtime.mjs';

const fixture = name => {
  const sample = JSON.parse(fs.readFileSync(new URL(`./fixtures/idea-gate/${name.replace('.md', '.json')}`, import.meta.url), 'utf8'));
  assert.equal(crypto.createHash('sha256').update(sample.markdown).digest('hex'), sample.sha256);
  return sample.markdown;
};
const idea = (what = 'Описание') => `## Что\n\n${what}\n\n## Зачем\n\nПроблема\n\n## Образ результата\n\nРезультат\n\n## Неизвестные\n\n1. Важный вопрос\n`;

test('fingerprint hashes canonical UTF-8 bytes and normalizes the live Linear round trip', () => {
  const canonical = idea().trim();
  assert.equal(ideaFingerprint(idea()), crypto.createHash('sha256').update(canonical).digest('hex'));
  const sent = fixture('linear-roundtrip-sent.md');
  const readback = fixture('linear-roundtrip-readback.md');
  const wrap = sample => idea(sample.replace('## Проба сериализации\n', ''));
  assert.equal(ideaFingerprint(wrap(sent)), ideaFingerprint(wrap(readback)));
  assert.notEqual(ideaFingerprint(idea('`a\\_b`')), ideaFingerprint(idea('`a_b`')));
});

const projectId = '59c079b6-fc26-40a6-ba19-9467674fa637';
const otherId = '11111111-1111-1111-1111-111111111111';
test('shared design reader normalizes legacy fields and rejects the newest damaged approval', () => {
  const legacy = JSON.parse(fs.readFileSync(new URL('./fixtures/design-gate/valid/comments-1.json', import.meta.url))).comments[1];
  const parsed = latestDesignApproval([legacy]);
  assert.equal(parsed.fields.canvas, 'https://app.paper.design/file/demo');
  assert.equal(parsed.fields.tool, 'paper');
  assert.equal(Object.hasOwn(parsed.fields, 'paper'), false);
  for (const tool of ['paper', 'wonder', 'figma', 'page']) {
    // MONO-531: a Figma canvas is a design-file link with the page's node id (synthetic key).
    const canvas = tool === 'figma' ? 'https://www.figma.com/design/FixtureKey0000000000000/Fixture-design?node-id=0-1' : 'https://app.paper.design/file/demo';
    const current = { ...legacy, body: legacy.body.replace('paper=https://app.paper.design/file/demo', `canvas=${canvas}`).replace(' images=', ` tool=${tool} images=`) };
    assert.deepEqual(latestDesignApproval([current]).fields, { ...parsed.fields, canvas, tool });
    for (const [from, to] of [
      [`tool=${tool}`, 'tool=sketch'], [`tool=${tool} `, ''],
      [`canvas=${canvas} `, ''],
      ['canvas=', 'paper=https://example.test/old canvas='],
      ['canvas=https:', 'canvas=http:'], ['images=', 'unknown=x images='],
      ['images=', 'tool=paper images='], ['approved', 'broken'],
      ['prd-updatedAt=2026-10-21T01:00:00.000Z', 'prd-updatedAt=broken'],
    ]) {
      const broken = { ...current, createdAt: '2026-10-23T01:00:00Z', body: current.body.replace(from, to) };
      assert.throws(() => latestDesignApproval([legacy, broken]), error => error.code === 'bad-record', broken.body);
    }
  }
});
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const record = (snapshot = idea(), id = 'idea-1', createdAt = '2026-10-17T01:00:00Z', project = projectId) => ({
  id, createdAt,
  body: `Одобрено владельцем.\n\n\`\`\`text\nmono-idea: approved project=${project} sha256=${ideaFingerprint(snapshot)}\n\`\`\`\n\n\`\`\`\`mono-idea-snapshot\n${snapshot}\`\`\`\``,
});
function input() {
  return { mode: 'approved', since: '2026-10-17',
    project: { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Discovery', body: idea(), language: 'ru' },
    records: { complete: true, comments: [record()] } };
}
function expectCode(options, code) {
  const result = checkIdea(options);
  assert.equal(result.code, code, JSON.stringify(options));
  assert.equal(result.ok, ['pass', 'legacy-before-cutoff', 'legacy-migrate'].includes(code));
  assert.equal(result.digest, digest({ projectId: result.projectId, recordId: result.recordId, fingerprint: result.fingerprint, code }));
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'code', 'projectId', 'recordId', 'fingerprint', 'digest'].sort());
  return result;
}

test('approved validates record/project identity and chooses the newest correct record', () => {
  const options = input();
  const result = expectCode(options, 'pass');
  assert.equal(result.recordId, 'idea-1');
  assert.equal(result.fingerprint, ideaFingerprint(idea()));
  options.records.comments.push(record(idea('Новее'), 'idea-2', '2026-10-18T00:00:00Z'));
  options.records.comments.push({ ...record(), id: 'corrupt', createdAt: '2026-10-19T00:00:00Z', body: record().body.replace(/sha256=[a-f0-9]+/, `sha256=${'0'.repeat(64)}`) });
  assert.equal(expectCode(options, 'pass').recordId, 'idea-2');
  options.records.comments = [record(idea(), 'foreign', undefined, otherId)];
  expectCode(options, 'other-project');
  options.records.comments = [record()];
  options.issueContext = { issueId: 'issue-1', issueKey: 'MONO-170', projectId: otherId };
  expectCode(options, 'other-project');
  delete options.issueContext;
  options.records.comments = [{ ...record(), body: record().body.replace(/sha256=[a-f0-9]+/, `sha256=${'0'.repeat(64)}`) }];
  expectCode(options, 'bad-record');
  options.records.comments = [];
  expectCode(options, 'no-record');
});

test('fresh compares three live sections plus recorded unknowns; approved allows later edits', () => {
  const options = { ...input(), mode: 'fresh' };
  options.project.body = idea().split('## Неизвестные')[0] + '## Что входит\n\nИсследование';
  expectCode(options, 'pass');
  options.project.body += '\nДополнение границы';
  expectCode(options, 'pass');
  options.project.body = options.project.body.replace('Проблема', 'Другая проблема');
  expectCode(options, 'stale');
  expectCode({ ...options, mode: 'approved' }, 'pass');
  assert.notEqual(ideaFingerprint(idea()), ideaFingerprint(idea().replace('Важный вопрос', 'Новый вопрос')));
});

test('fresh accepts the blank line Linear inserts between prose and a list', () => {
  const snapshot = idea('Описание\n* пункт один\n* пункт два');
  const options = { ...input(), mode: 'fresh' };
  options.records.comments = [record(snapshot)];
  options.project.body = snapshot.replace('Описание\n*', 'Описание\n\n*');
  const result = expectCode(options, 'pass');
  assert.equal(result.fingerprint, ideaFingerprint(snapshot));
  assert.deepEqual(result, checkIdea({ ...options, mode: 'approved' }));
});

test('fresh tolerates prose-list spacing in either direction with inline code and every list marker', () => {
  for (const heading of ['Что', 'Зачем', 'Образ результата']) {
    for (const prose of ['Описание', 'Описание `code`']) {
      for (const marker of ['*', '+', '-', '1.', '1)']) {
        const compact = idea().replace(`## ${heading}\n\n`, `## ${heading}\n\n${prose}\n${marker} пункт\n\n`);
        const spaced = compact.replace(`${prose}\n${marker}`, `${prose}\n\n\n${marker}`);
        for (const [snapshot, live] of [[compact, spaced], [spaced, compact]]) {
          const options = { ...input(), mode: 'fresh' };
          options.records.comments = [record(snapshot)];
          options.project.body = live;
          assert.deepEqual(expectCode(options, 'pass'), checkIdea({ ...options, mode: 'approved' }));
        }
      }
    }
  }
});

test('fresh keeps prose, list content, paragraph boundaries and fenced bytes significant', () => {
  const what = 'Описание\n* пункт один\n* пункт два\n\nПервый абзац\n\nВторой абзац\n\n```text\nКод\n\n* буквальный пункт\n```\n\n* после кода';
  const snapshot = idea(what);
  for (const [before, after] of [
    ['Описание', 'Другое описание'],
    ['пункт один', 'другой пункт'],
    ['Первый абзац\n\nВторой абзац', 'Первый абзац\nВторой абзац'],
    ['Второй абзац\n\n```', 'Второй абзац\n```'],
    ['Код\n\n* буквальный', 'Код\n* буквальный'],
    ['```\n\n* после', '```\n* после'],
    ['* пункт два\n\nПервый', '* пункт два\nПервый'],
    ['Второй абзац', 'Второй абзац\n\nЛишний абзац'],
  ]) {
    for (const reverse of [false, true]) {
      const changed = snapshot.replace(before, after).replace('Описание\n*', 'Описание\n\n*');
      const options = { ...input(), mode: 'fresh' };
      options.records.comments = [record(reverse ? changed : snapshot)];
      options.project.body = reverse ? snapshot : changed;
      expectCode(options, 'stale');
      expectCode({ ...options, mode: 'approved' }, 'pass');
    }
  }
});

test('fresh does not hide a forged snapshot hash behind prose-list equivalence', () => {
  const snapshot = idea('Описание\n* пункт');
  const saved = record(snapshot);
  const options = { ...input(), mode: 'fresh' };
  options.records.comments = [{ ...saved, body: saved.body.replace('Описание\n*', 'Описание\n\n*') }];
  options.project.body = snapshot;
  expectCode(options, 'bad-record');
});

test('fingerprint retains the pre-fix hashes with and without a prose-list blank line', () => {
  assert.equal(ideaFingerprint(idea('Описание\n* пункт один\n* пункт два')),
    '95f9112b3f4336c93a188ea907cdc4b195e4e294b3e7f8b914883103074eb904');
  assert.equal(ideaFingerprint(idea('Описание\n\n* пункт один\n* пункт два')),
    '56034cd7abd7a05de954b88b165b6c8b184ef1487266d428bcd9136b9243df42');
});

test('cutoff requires both dates strictly before since and an approval bound to a project comment', () => {
  const options = input();
  options.project.createdAt = '2026-10-16T00:00:00Z';
  options.records.comments = [];
  let result = expectCode({ ...options, mode: 'fresh' }, 'legacy-migrate');
  assert.equal(result.recordId, null); assert.equal(result.fingerprint, null);
  expectCode(options, 'no-record');
  const approvalComment = { id: 'approval-1', createdAt: '2026-10-16T23:59:59Z', body: 'Пакет одобрен' };
  options.records.comments.push(approvalComment);
  options.approval = { commentId: approvalComment.id, createdAt: approvalComment.createdAt, bodySha256: hash(approvalComment.body), body: approvalComment.body };
  result = expectCode(options, 'legacy-before-cutoff');
  assert.equal(result.recordId, null); assert.equal(result.fingerprint, null);
  for (const status of ['Idea', 'Delivery', 'Completed']) { options.project.status = status; expectCode(options, 'legacy-before-cutoff'); }
  options.project.status = 'Canceled'; expectCode(options, 'idea-status-blocked');
  options.project.status = 'Discovery';
  options.project.createdAt = '2026-10-17T00:00:00Z'; expectCode(options, 'no-record');
  expectCode({ ...options, mode: 'fresh' }, 'no-record');
  options.project.createdAt = '2026-10-16T00:00:00Z';
  options.approval.createdAt = approvalComment.createdAt = '2026-10-17T00:00:00Z'; expectCode(options, 'no-record');
  options.approval.commentId = 'foreign-approval'; expectCode(options, 'other-project');
  expectCode({ ...options, mode: 'fresh' }, 'other-project');
});

test('malformed input and incomplete pagination fail closed with closed codes', () => {
  const cases = [
    [o => { o.records.complete = false; }, 'read-failed'],
    [o => { delete o.records.complete; }, 'read-failed'],
    [o => { o.records.comments[0].createdAt = '2026-02-30T01:00:00Z'; }, 'read-failed'],
    [o => { o.project.createdAt = '2026-10-17T24:00:00Z'; }, 'read-failed'],
    [o => { o.since = '2026-02-30'; }, 'bad-since'],
    [o => { o.since = null; }, 'bad-since'],
    [o => { o.since = '2026-10-17T00:00:00Z'; }, 'bad-since'],
    [o => { o.mode = 'unsafe'; }, 'read-failed'],
    [o => { o.project.language = 'fr'; }, 'read-failed'],
  ];
  for (const [mutate, code] of cases) { const options = input(); mutate(options); expectCode(options, code); }
});

test('planted issue-only.json on a Project snapshot fails closed with other-project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-planted-'));
  try {
    fs.cpSync(path.join(import.meta.dirname, 'fixtures/idea-gate/project'), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'issue-only.json'), JSON.stringify({ seam: { package_kind: 'issue-only', approval_status: 'approved-fresh' } }));
    const res = cli(['check', '--mode', 'approved', '--snapshot', dir, '--config', path.join(dir, 'config.json')]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /^idea-gate: fail: other-project project=59c079b6-fc26-40a6-ba19-9467674fa637$/m);
    expectCode({ ...input(), issueOnlyMarker: true }, 'other-project');
    expectCode({ mode: 'approved', since: '2026-10-17', issueOnlyMarker: true }, 'no-record');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('section failures are closed codes; headings inside fences are literal; inline code is opaque', () => {
  for (const [body, code] of [
    [idea().replace('## Зачем', '## Почему'), 'missing-heading'],
    [idea() + '\n## Что\nПовтор', 'duplicate-heading'],
    [idea('- пункт\n  - вложенный'), 'unsupported-format'],
    [idea('| Имя | Значение |\n| --- | --- |\n| а | б |'), 'unsupported-format'],
  ]) {
    assert.throws(() => ideaFingerprint(body), { code });
    const options = { ...input(), mode: 'fresh' }; options.project.body = body;
    expectCode(options, code);
  }
  const body = idea('```md\n## Зачем\n- literal\\*  \n```');
  assert.doesNotThrow(() => ideaFingerprint(body));
  assert.notEqual(ideaFingerprint(body), ideaFingerprint(body.replace('literal\\*', 'literal*')));
  assert.notEqual(ideaFingerprint(idea('``a`\\*b``')), ideaFingerprint(idea('``a`*b``')));
  assert.equal(ideaFingerprint(idea('a\\_b \\# \\> \\* \\[x\\]')), ideaFingerprint(idea('a_b # > * [x]')));
});

test('live comment bytes remain untouched and its complete four-section snapshot is extracted', () => {
  const body = fixture('linear-comment-record-sent-and-readback.md');
  const snapshot = body.split('```mono-idea-snapshot\n')[1].replace(/\n```\s*$/, '');
  const fingerprint = ideaFingerprint(snapshot);
  const options = { ...input(), mode: 'fresh' };
  const comment = { ...record(), body: body.replace('00000000-0000-0000-0000-000000000000', projectId).replace('0'.repeat(64), fingerprint) };
  const bytes = Buffer.from(comment.body);
  options.records.comments = [comment];
  options.project.body = snapshot.split('## Неизвестные')[0];
  expectCode(options, 'pass');
  assert.deepEqual(Buffer.from(comment.body), bytes);
  options.records.comments[0].body += '\n```mono-idea-snapshot\nduplicate\n```';
  expectCode(options, 'bad-record');
});

function cli(args) { return spawnSync(process.execPath, ['scripts/idea-gate.mjs', ...args], { encoding: 'utf8' }); }
function tempSnapshot(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-'));
  try { return run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function writeJson(root, name, value) {
  const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
test('release cutoff activates on 2026-10-18 UTC and preserves strict boundaries', () => {
  assert.equal(IDEA_GATE_DEFAULT_SINCE, '2026-10-18');
  const options = input();
  delete options.since;
  const comment = { id: 'approval-release', createdAt: '2026-10-17T23:59:59Z', body: 'Пакет одобрен' };
  options.records.comments = [comment];
  options.approval = { commentId: comment.id, createdAt: comment.createdAt, bodySha256: hash(comment.body), body: comment.body };
  expectCode(options, 'legacy-before-cutoff');
  options.approval.createdAt = comment.createdAt = '2026-10-18T00:00:00Z';
  expectCode(options, 'no-record');
  options.approval.createdAt = comment.createdAt = '2026-10-17T23:59:59Z';
  options.project.createdAt = '2026-10-18T00:00:00Z';
  expectCode(options, 'no-record');
});

test('default cutoff refuses post-cutoff projects without a record and accepts a matching record', () => {
  const options = input();
  delete options.since;
  options.project.createdAt = '2026-10-19T00:00:00Z';
  const comment = { id: 'approval-release', createdAt: '2026-10-19T01:00:00Z', body: 'approval_status=approved' };
  options.records.comments = [comment];
  options.approval = { commentId: comment.id, createdAt: comment.createdAt, bodySha256: hash(comment.body), body: comment.body };
  options.issueContext = { issueId: 'issue-1', issueKey: 'MONO-189', projectId };
  expectCode(options, 'no-record');
  expectCode({ ...options, mode: 'fresh' }, 'no-record');
  options.records.comments.push(record(idea(), 'release-record', '2026-10-19T01:01:00Z'));
  assert.equal(expectCode(options, 'pass').recordId, 'release-record');
  expectCode({ ...options, mode: 'fresh' }, 'pass');
  options.records.comments.pop();
  expectCode({ ...options, since: '2026-10-20' }, 'legacy-before-cutoff');
});

test('CLI fresh needs only project and complete comments; default cutoff works and read errors fail closed', () => tempSnapshot(root => {
  const options = input();
  writeJson(root, 'idea/project.json', options.project);
  writeJson(root, 'idea/idea-records.json', options.records);
  writeJson(root, 'config.json', { ideaGate: { since: options.since } });
  const args = ['check', '--mode', 'fresh', '--snapshot', root, '--config', path.join(root, 'config.json')];
  let result = cli(args);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines[0], `idea-gate: pass: pass project=${projectId}`);
  assert.equal(JSON.parse(lines[1]).recordId, 'idea-1');
  const defaults = cli(args.slice(0, -2));
  assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
  assert.equal(JSON.parse(defaults.stdout.trim().split('\n')[1]).code, 'pass');
  writeJson(root, 'idea/idea-records.json', { complete: true, comments: [] });
  assert.equal(JSON.parse(cli(args.slice(0, -2)).stdout.trim().split('\n')[1]).code, 'legacy-migrate');
  assert.equal(cli(args).stdout.trim(), `idea-gate: fail: no-record project=${projectId}`);
  fs.unlinkSync(path.join(root, 'idea/idea-records.json'));
  result = cli(args); assert.equal(result.status, 1); assert.match(result.stdout, /fail: read-failed/);
}));

test('CLI fingerprint and configured custom headings use the same canonical text', () => tempSnapshot(root => {
  const headings = { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' };
  const english = idea().replace('Что', 'What').replace('Зачем', 'Why').replace('Образ результата', 'Target outcome').replace('Неизвестные', 'Unknowns');
  const body = idea().replace('Что', 'A').replace('Зачем', 'B').replace('Образ результата', 'C').replace('Неизвестные', 'D');
  assert.match(ideaFingerprint(english, 'en'), /^[a-f0-9]{64}$/);
  const file = path.join(root, 'idea.md'); fs.writeFileSync(file, idea());
  const result = cli(['fingerprint', '--snapshot', file]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout.trim().split('\n')[1]).fingerprint, ideaFingerprint(idea()));
  const options = input();
  options.project.language = 'custom'; options.project.body = body;
  const comment = record(); comment.body = comment.body.replace(idea(), body).replace(ideaFingerprint(idea()), ideaFingerprint(body, headings));
  writeJson(root, 'idea/project.json', options.project); writeJson(root, 'idea/idea-records.json', { complete: true, comments: [comment] });
  writeJson(root, 'config.json', { ideaGate: { since: options.since, headings } });
  const custom = cli(['check', '--mode', 'fresh', '--snapshot', root, '--config', path.join(root, 'config.json')]);
  assert.equal(custom.status, 0, custom.stdout + custom.stderr);
}));

test('CLI config loading rejects empty or whitespace-padded heading names', () => tempSnapshot(root => {
  const options = input();
  writeJson(root, 'idea/project.json', options.project);
  writeJson(root, 'idea/idea-records.json', options.records);
  const file = path.join(root, 'idea.md'); fs.writeFileSync(file, idea());
  for (const what of [' What', 'What ', '', ' ', '\tWhat', 'What\t']) {
    writeJson(root, 'config.json', { ideaGate: { since: options.since,
      headings: { what, why: 'Why', outcome: 'Target outcome', unknowns: 'Unknowns' } } });
    for (const args of [
      ['check', '--mode', 'fresh', '--snapshot', root],
      ['fingerprint', '--snapshot', file],
    ]) {
      const result = cli([...args, '--config', path.join(root, 'config.json')]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.equal(result.stdout.trim(), `idea-gate: fail: read-failed project=${args[0] === 'check' ? projectId : null}`);
    }
  }
}));

test('complete snapshot examples pass through CLI and exported API with the same verdicts', () => {
  for (const [name, code] of [['project', 'pass'], ['legacy', 'legacy-before-cutoff']]) {
    const root = path.join(import.meta.dirname, 'fixtures/idea-gate', name);
    const result = cli(['check', '--mode', 'approved', '--snapshot', root, '--config', path.join(root, 'config.json')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const actual = JSON.parse(result.stdout.trim().split('\n')[1]);
    assert.equal(actual.code, code);
    const json = name => JSON.parse(fs.readFileSync(path.join(root, name)));
    const options = {
      mode: 'approved', since: '2026-10-17',
      project: json('idea/project.json'), records: json('idea/idea-records.json'),
      approval: { ...json('approval.json'), body: fs.readFileSync(path.join(root, 'approval.md'), 'utf8') },
      issueContext: json('issue-context.json'),
    };
    assert.deepEqual(actual, expectCode(options, code));
  }
});

test('multiline inline code in an idea section refuses unsupported-format (d-004)', () => {
  for (const code of ['`first\n\\* second  \nlast`', '`first\n- \nlast`', '`first\n+ \nlast`', '``first\nlast``']) {
    const body = idea(code);
    assert.throws(() => ideaFingerprint(body), { code: 'unsupported-format' });
    const options = { ...input(), mode: 'fresh' }; options.project.body = body;
    expectCode(options, 'unsupported-format');
  }
});

test('editing single-line inline code changes its literal fingerprint', () => {
  const body = idea('`first \\* second  `');
  assert.notEqual(ideaFingerprint(body), ideaFingerprint(body.replace('\\* second', '* second')));
  assert.notEqual(ideaFingerprint(body), ideaFingerprint(body.replace('second  ', 'second')));
  assert.equal(ideaFingerprint(idea('\\`ordinary \\* text')), ideaFingerprint(idea('\\`ordinary * text')));
});

test('blank lines inside list items disappear while separate prose paragraphs remain separate', () => {
  assert.equal(ideaFingerprint(idea('- first\n\n  continued\n\n+ second')), ideaFingerprint(idea('* first\n  continued\n* second')));
  assert.notEqual(ideaFingerprint(idea('first\n\nsecond')), ideaFingerprint(idea('first\nsecond')));
});

test('package approval hashes bind both snapshot file bytes and project comment bytes', () => {
  const options = input(), body = 'Пакет одобрен';
  options.records.comments.push({ id: 'approval', createdAt: '2026-10-16T00:00:00Z', body });
  options.approval = { commentId: 'approval', createdAt: '2026-10-16T00:00:00Z', bodySha256: hash(body), body };
  expectCode(options, 'pass');
  options.approval.body += '\n'; expectCode(options, 'read-failed');
  options.approval.body = body; options.records.comments.at(-1).body += '\n'; expectCode(options, 'read-failed');
});

test('inline backtick runs cannot open fences; prohibited Markdown variants fail closed', () => {
  const inline = idea('```a`b```');
  assert.notEqual(ideaFingerprint(inline), ideaFingerprint(inline.replace('a`b', 'a`c')));
  for (const text of ['| H |\n| --- |\n| x |', '- parent\n \t- child']) {
    assert.throws(() => ideaFingerprint(idea(text)), { code: 'unsupported-format' });
    const options = { ...input(), mode: 'fresh' }; options.project.body = idea(text);
    expectCode(options, 'unsupported-format');
  }
});

test('a nested list is rejected before multiline inline-code matching', () => {
  const body = idea('- `parent\n  - child`');
  assert.throws(() => ideaFingerprint(body), { code: 'unsupported-format' });
  const options = { ...input(), mode: 'fresh' }; options.project.body = body;
  expectCode(options, 'unsupported-format');
});

test('inline code followed by a prose hyphen does not create list indentation', () => {
  const body = idea('`--flag` - optional');
  assert.match(ideaFingerprint(body), /^[a-f0-9]{64}$/);
  const options = { ...input(), mode: 'fresh' };
  options.project.body = body; options.records.comments = [record(body)];
  expectCode(options, 'pass');
});

test('MONO-983: fresh accepts verified neighboring and self project cards while preserving fingerprint', () => {
  const related = { id: 'P-TEST-17', uuid: otherId, url: 'https://linear.app/monotest/project/source-abcdef123456' };
  const second = { id: 'P-TEST-23', uuid: '22222222-2222-2222-2222-222222222222', url: related.url + '-second' };
  const selfKey = 'P-MONO-270', selfUrl = 'https://linear.app/monotest/project/target-123456abcdef';
  const card = (u, l, h) => `<project id="${u}" label="${l}" href="${h}" />`;
  const paired = (u, l, h) => `<project id="${u}" href="${h}">${l}</project>`;
  const relatedCard = card(otherId, 'Соседний `проект` _A_ | B', related.url);
  const relatedPaired = paired(otherId, 'Соседний проект', related.url);
  const secondCard = card(second.uuid, 'Второй проект', second.url);
  const selfCard = card(projectId, 'Текущий проект', selfUrl);
  const selfNoHref = `<project id="${projectId}" />`;
  const snapshot = [
    '## Что', '', `Дополнить P-TEST-17 и _P-TEST-23_:\n* связать с P-TEST-17\n* обновить ${selfKey}`,
    '', '## Зачем', '', `См. ${selfKey} и P-TEST-17.`,
    '', '## Образ результата', '', 'Результат по P-TEST-17.',
    '', '## Неизвестные', '', '1. Важный вопрос', '',
  ].join('\n');
  const live = [
    '## Что', '', `Дополнить ${relatedCard} и _${secondCard}_:\n\n* связать с ${relatedPaired}\n* обновить ${selfCard}`,
    '', '## Зачем', '', `См. ${selfNoHref} и ${relatedCard}.`,
    '', '## Образ результата', '', `Результат по ${relatedCard}.`, '',
  ].join('\n');
  const options = { ...input(), mode: 'fresh',
    project: { ...input().project, key: selfKey, url: selfUrl, body: live },
    records: { complete: true, comments: [record(snapshot)] } };
  expectCode(options, 'stale');
  const passed = expectCode({ ...options, references: [related, second] }, 'pass');
  assert.equal(passed.fingerprint, ideaFingerprint(snapshot));
  assert.deepEqual(passed, checkIdea({ ...options, mode: 'approved' }));

  // Historical card already in snapshot tolerates project rename only when proved by reference read.
  const historicSnap = idea(`См. ${card(otherId, 'Старое имя', related.url)}.`);
  const historicLive = idea(`См. ${card(otherId, 'Новое имя', related.url)}.`);
  const historic = { ...input(), mode: 'fresh',
    project: { ...input().project, body: historicLive },
    records: { complete: true, comments: [record(historicSnap)] } };
  expectCode(historic, 'stale');
  expectCode({ ...historic, references: [related] }, 'pass');
});

test('MONO-983: fresh rejects unverified, forged, boundary-violating, multiline and code-embedded cards', () => {
  const related = { id: 'P-TEST-17', uuid: otherId, url: 'https://linear.app/monotest/project/source-abcdef123456' };
  const second = { id: 'P-TEST-23', uuid: '22222222-2222-2222-2222-222222222222', url: related.url + '-second' };
  const selfKey = 'P-MONO-270', selfUrl = 'https://linear.app/monotest/project/target-123456abcdef';
  const relatedCard = `<project id="${otherId}" label="Соседний проект" href="${related.url}" />`;
  const secondCard = `<project id="${second.uuid}" label="Второй" href="${second.url}" />`;
  const cases = [
    ['unverified neighbor named like key', 'См. P-TEST-17.', `См. <project id="${otherId}" label="P-TEST-17" href="${related.url}" />.`, []],
    ['swapped neighbor UUID', 'См. P-TEST-17.', `См. <project id="${second.uuid}" label="Соседний проект" href="${related.url}" />.`, [related]],
    ['wrong neighbor URL', 'См. P-TEST-17.', `См. <project id="${otherId}" label="Соседний проект" href="${second.url}" />.`, [related]],
    ['neighbor card without href', 'См. P-TEST-17.', `См. <project id="${otherId}" label="Соседний проект" />.`, [related]],
    ['duplicate id attribute', 'См. P-TEST-17.', `См. <project id="${otherId}" id="${second.uuid}" href="${related.url}" />.`, [related]],
    ['unknown attribute', 'См. P-TEST-17.', `См. <project id="${otherId}" href="${related.url}" data-x="1" />.`, [related]],
    ['swapped proven pair', 'P-TEST-17 и P-TEST-23', `${secondCard} и ${relatedCard}`, [related, second]],
    ['suffix on neighbor card', 'P-TEST-170', `${relatedCard}0`, [related]],
    ['prefix on neighbor card', 'XP-TEST-17', `X${relatedCard}`, [related]],
    ['suffix on self card', 'P-MONO-2700', `<project id="${projectId}" />0`, []],
    ['self card with wrong href', selfKey, `<project id="${projectId}" href="${related.url}" />`, []],
    ['self card with blank href', selfKey, `<project id="${projectId}" href=" " />`, []],
    ['card inside inline code', '`P-TEST-17`', `\`${relatedCard}\``, [related]],
    ['card inside fenced code', '```text\nP-TEST-17\n```', `\`\`\`text\n${relatedCard}\n\`\`\``, [related]],
    ['escaped card tag', '\\P-TEST-17', `\\${relatedCard}`, [related]],
    ['multiline attribute card', 'P-TEST-17', `<project id="${otherId}"\nhref="${related.url}" />`, [related]],
    ['multiline paired card', 'P-TEST-17', `<project id="${otherId}" href="${related.url}">Имя\nстрока</project>`, [related]],
    ['adjacent cards without separator', 'P-TEST-17P-TEST-23', `${relatedCard}${secondCard}`, [related, second]],
  ];
  for (const [name, snapWhat, liveWhat, references] of cases) {
    const snapshot = idea(snapWhat), live = idea(liveWhat);
    const options = { ...input(), mode: 'fresh',
      project: { ...input().project, key: selfKey, url: selfUrl, body: live },
      records: { complete: true, comments: [record(snapshot)] },
      references };
    assert.equal(checkIdea(options).code, 'stale', name);
  }
  // Self card with href when project.url is absent or blank must fail closed.
  for (const badUrl of [undefined, '', ' ']) {
    const snapshot = idea(selfKey), live = idea(`<project id="${projectId}" href="${selfUrl}" />`);
    const options = { ...input(), mode: 'fresh',
      project: { ...input().project, key: selfKey, ...(badUrl === undefined ? {} : { url: badUrl }), body: live },
      records: { complete: true, comments: [record(snapshot)] } };
    expectCode(options, 'stale');
  }
  // Malformed or colliding references fail closed with reference-read-failed.
  for (const badRefs of [
    'not-an-array',
    [null],
    [{ ...related, uuid: projectId }],
    [{ ...related, uuid: 'not-a-uuid' }],
    [{ ...related, id: 'BAD' }],
    [{ ...related, url: 'https://example.com/project/x' }],
    [{ ...related, id: selfKey }],
    [{ ...related, url: selfUrl }],
    [related, related],
    [related, { ...second, id: related.id }],
    [related, { ...second, url: related.url }],
  ]) {
    const options = { ...input(), mode: 'fresh',
      project: { ...input().project, key: selfKey, url: selfUrl },
      references: badRefs };
    expectCode(options, 'reference-read-failed');
  }
});

test('idea-gate CLI accepts RetrieveEntities project/comments dumps and rejects truncated windowed comments', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-new-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dumpDir = path.join(dir, 'dump');
  fs.mkdirSync(dumpDir, { recursive: true });
  const configFile = path.join(dir, 'config.json');
  const body = idea('Описание через RetrieveEntities');
  const approvalComment = record(body, 'c1', '2026-12-22T01:00:00Z', projectId);
  const approvalBody = approvalComment.body;
  const projectFile = path.join(dumpDir, 'project.json');
  const commentsReq = path.join(dumpDir, 'comments-1.request.json');
  const commentsFile = path.join(dumpDir, 'comments-1.json');
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  write(configFile, { projectName: 'Новый проект', linearTeam: 'Mono Dev' });
  write(commentsReq, {});

  // New RetrieveEntities envelope for Project (with `content` as full body and `description` as short summary).
  write(projectFile, {
    entities: [{
      id: projectId,
      type: 'Project',
      entityName: 'Project',
      identifier: 'P-MDEV-428',
      name: 'Новый проект',
      createdAt: '2026-12-21T15:56:09.617Z',
      description: 'Короткое описание',
      content: body,
      status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
      leadTeam: { id: '801d9954-5226-41a1-af36-0f0969eef1dd', key: 'MDEV', name: 'Mono Dev' },
      trashed: false,
    }],
  });
  const wrapComments = comments => ({
    entities: [{ id: projectId, entityName: 'Project', trashed: false, comments }],
  });
  // Complete windowed comments payload under matching Project entity -> passes.
  write(commentsFile, wrapComments({
    page: { offset: 0, hasMore: false, totalCount: 1 },
    items: [{ id: 'c1', body: approvalBody, createdAt: '2026-12-22T01:00:00Z', updatedAt: '2026-12-22T01:00:00Z' }],
  }));
  const cli = new URL('./idea-gate.mjs', import.meta.url).pathname;
  const run = () => spawnSync(process.execPath, [cli, 'check', '--mode', 'fresh', '--dump', dumpDir, '--config', configFile], { encoding: 'utf8' });
  const okRes = run();
  assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
  assert.match(okRes.stdout, /idea-gate: pass:/);

  // Plain array comments payload inside matching Project entity -> passes.
  write(commentsFile, wrapComments([{ id: 'c1', body: approvalBody, createdAt: '2026-12-22T01:00:00Z', updatedAt: '2026-12-22T01:00:00Z' }]));
  const arrRes = run();
  assert.equal(arrRes.status, 0, arrRes.stderr + arrRes.stdout);
  assert.match(arrRes.stdout, /idea-gate: pass:/);

  // Truncated windowed comments (hasMore: true) -> fails closed (read-failed).
  write(commentsFile, wrapComments({
    page: { offset: 0, hasMore: true, totalCount: 2 },
    items: [{ id: 'c1', body: approvalBody, createdAt: '2026-12-22T01:00:00Z', updatedAt: '2026-12-22T01:00:00Z' }],
  }));
  const truncRes = run();
  assert.notEqual(truncRes.status, 0);
  assert.match(truncRes.stdout + truncRes.stderr, /read-failed/);

  // Non-zero offset window -> fails closed.
  write(commentsFile, wrapComments({
    page: { offset: 1, hasMore: false, totalCount: 2 },
    items: [{ id: 'c1', body: approvalBody, createdAt: '2026-12-22T01:00:00Z', updatedAt: '2026-12-22T01:00:00Z' }],
  }));
  const offRes = run();
  assert.notEqual(offRes.status, 0);
  assert.match(offRes.stdout + offRes.stderr, /read-failed/);
});

test('regression(astra-r1 #8): idea-gate verifies comment parent type+UUID on each page, rejects mixed-entity pages, and rejects trashed project/documents/initiative', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-r1-8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = new URL('./idea-gate.mjs', import.meta.url).pathname;
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const configFile = path.join(dir, 'config.json');
  write(configFile, { projectName: 'Новый проект', linearTeam: 'Mono Dev' });
  const body = idea('Описание для проверки #8');
  const approvalComment = record(body, 'c1', '2026-12-22T01:00:00Z', projectId);
  const validProject = {
    entities: [{
      id: projectId, type: 'Project', entityName: 'Project', identifier: 'P-MDEV-428',
      name: 'Новый проект', createdAt: '2026-12-21T15:56:09.617Z',
      content: body, status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
      leadTeam: { id: '801d9954-5226-41a1-af36-0f0969eef1dd', key: 'MDEV', name: 'Mono Dev' },
      trashed: false,
    }],
  };
  const runCheck = dumpDir => spawnSync(process.execPath, [cli, 'check', '--mode', 'fresh', '--dump', dumpDir, '--config', configFile], { encoding: 'utf8' });

  // 1. Bare windowed comments without parent entity envelope -> refused.
  const bareDir = path.join(dir, 'bare');
  write(path.join(bareDir, 'project.json'), validProject);
  write(path.join(bareDir, 'comments-1.request.json'), {});
  write(path.join(bareDir, 'comments-1.json'), {
    page: { offset: 0, hasMore: false, totalCount: 1 },
    items: [{ id: 'c1', body: approvalComment.body, createdAt: '2026-12-22T01:00:00Z' }],
  });
  assert.notEqual(runCheck(bareDir).status, 0);

  // 2. Comments wrapped in a foreign Issue entity (wrong entityType) -> refused.
  const wrongTypeDir = path.join(dir, 'wrong-type');
  write(path.join(wrongTypeDir, 'project.json'), validProject);
  write(path.join(wrongTypeDir, 'comments-1.request.json'), {});
  write(path.join(wrongTypeDir, 'comments-1.json'), {
    entities: [{
      id: projectId, entityName: 'Issue', trashed: false,
      comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: approvalComment.body, createdAt: '2026-12-22T01:00:00Z' }] },
    }],
  });
  assert.notEqual(runCheck(wrongTypeDir).status, 0);

  // 3. Two pages stitched from DIFFERENT Project UUIDs -> refused.
  const mixedDir = path.join(dir, 'mixed-pages');
  write(path.join(mixedDir, 'project.json'), validProject);
  write(path.join(mixedDir, 'comments-1.request.json'), {});
  write(path.join(mixedDir, 'comments-1.json'), {
    entities: [{
      id: projectId, entityName: 'Project', trashed: false,
      comments: { page: { offset: 0, hasMore: true, totalCount: 2 }, items: [{ id: 'c1', body: approvalComment.body, createdAt: '2026-12-22T01:00:00Z' }] },
    }],
  });
  write(path.join(mixedDir, 'comments-2.request.json'), { offset: 1 });
  write(path.join(mixedDir, 'comments-2.json'), {
    entities: [{
      id: otherId, entityName: 'Project', trashed: false,
      comments: { page: { offset: 1, hasMore: false, totalCount: 2 }, items: [{ id: 'c2', body: 'other', createdAt: '2026-12-22T01:01:00Z' }] },
    }],
  });
  assert.notEqual(runCheck(mixedDir).status, 0);

  // 4. Trashed project.json -> refused.
  const trashedProjDir = path.join(dir, 'trashed-project');
  write(path.join(trashedProjDir, 'project.json'), { entities: [{ ...validProject.entities[0], trashed: true }] });
  write(path.join(trashedProjDir, 'comments-1.request.json'), {});
  write(path.join(trashedProjDir, 'comments-1.json'), {
    entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c1', body: approvalComment.body, createdAt: '2026-12-22T01:00:00Z' }] }],
  });
  assert.notEqual(runCheck(trashedProjDir).status, 0);

  // 5. Trashed prd.json in `tech` check -> refused (bad-record), while non-trashed passes.
  const techDir = path.join(dir, 'tech');
  const prdId = '22222222-2222-4222-8222-222222222222';
  const specId = '33333333-3333-4333-8333-333333333333';
  const prdUpdated = '2026-12-22T01:00:00.000Z';
  const specBody = '# Tech Spec\n';
  const techPage = '# Solution page';
  const techApproval = `\`\`\`mono-tech-page\n${techPage}\n\`\`\`\n\n\`\`\`text\nmono-tech: approved project=${projectId} prd=${prdId} prd-updatedAt=${prdUpdated} spec=${specId} spec-sha256=${hash(specBody)} page-sha256=${hash(techPage + '\n')} by=owner\n\`\`\``;
  const prdApproval = `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=${prdUpdated} next=tech-evaluation design=not-needed by=owner\n\`\`\``;
  write(path.join(techDir, 'project.json'), validProject);
  write(path.join(techDir, 'comments-1.request.json'), {});
  write(path.join(techDir, 'comments-1.json'), {
    entities: [{
      id: projectId, entityName: 'Project', trashed: false,
      comments: [
        { id: 'c-prd', body: prdApproval, createdAt: '2026-12-22T01:00:00Z' },
        { id: 'c-tech', body: techApproval, createdAt: '2026-12-22T02:00:00Z' },
      ],
    }],
  });
  const basePrd = { id: prdId, entityName: 'Document', body: '# PRD\n', updatedAt: prdUpdated, parent: { type: 'Project', id: projectId }, trashed: false };
  const baseSpec = { id: specId, entityName: 'Document', body: specBody, updatedAt: '2026-12-22T02:00:00Z', parent: { type: 'Project', id: projectId }, trashed: false };
  write(path.join(techDir, 'prd.json'), { entities: [basePrd] });
  write(path.join(techDir, 'tech-spec.json'), { entities: [baseSpec] });
  const techOk = spawnSync(process.execPath, [cli, 'tech', '--mode', 'fresh', '--dump', techDir, '--config', configFile], { encoding: 'utf8' });
  assert.equal(techOk.status, 0, techOk.stdout + techOk.stderr);
  write(path.join(techDir, 'prd.json'), { entities: [{ ...basePrd, trashed: true }] });
  const techTrashedPrd = spawnSync(process.execPath, [cli, 'tech', '--mode', 'fresh', '--dump', techDir, '--config', configFile], { encoding: 'utf8' });
  assert.notEqual(techTrashedPrd.status, 0);
  assert.match(techTrashedPrd.stdout + techTrashedPrd.stderr, /bad-record/);
  write(path.join(techDir, 'prd.json'), { entities: [basePrd] });
  write(path.join(techDir, 'tech-spec.json'), { entities: [{ ...baseSpec, trashed: true }] });
  const techTrashedSpec = spawnSync(process.execPath, [cli, 'tech', '--mode', 'fresh', '--dump', techDir, '--config', configFile], { encoding: 'utf8' });
  assert.notEqual(techTrashedSpec.status, 0);
  assert.match(techTrashedSpec.stdout + techTrashedSpec.stderr, /bad-record/);
});

test('MONO-1083: short-package start record passes checkIdea without mono-idea, and legacy-migrate accepts both old and new start formats', () => {
  const shortStart = (by = 'owner', proj = projectId, extra = 'mode=short ') => [
    'Старт короткого пакета записан.',
    '',
    'Решение владельца: запускаем.',
    '',
    '```text',
    `mono-package: start project=${proj} ${extra}issues=T1:MONO-999 by=${by}`,
    'approval_status=approved',
    '```',
  ].join('\n');

  // 1. Post-cutoff short package with NO mono-idea comment passes checkIdea (both owner and delegated orchestrator).
  for (const by of ['owner', 'orchestrator']) {
    const body = shortStart(by);
    const startComment = { id: `short-${by}`, createdAt: '2026-12-22T01:00:00Z', body };
    const options = {
      mode: 'approved',
      project: { id: projectId, createdAt: '2026-12-22T00:00:00Z', status: 'Ready', body: idea(), language: 'ru' },
      records: { complete: true, comments: [startComment] },
      approval: { commentId: startComment.id, createdAt: startComment.createdAt, bodySha256: hash(body), body },
    };
    const res = expectCode(options, 'pass');
    assert.equal(res.recordId, startComment.id);
  }

  // Foreign project in short start fails closed with other-project.
  const foreignBody = shortStart('owner', otherId);
  const foreignComment = { id: 'short-foreign', createdAt: '2026-12-22T01:00:00Z', body: foreignBody };
  expectCode({
    mode: 'approved',
    project: { id: projectId, createdAt: '2026-12-22T00:00:00Z', status: 'Ready', body: idea(), language: 'ru' },
    records: { complete: true, comments: [foreignComment] },
    approval: { commentId: foreignComment.id, createdAt: foreignComment.createdAt, bodySha256: hash(foreignBody), body: foreignBody },
  }, 'other-project');

  // 2. Existing pre-cutoff (legacy-migrate) project: BOTH old mono-idea-snapshot format AND new owner start format pass.
  const legacyProject = { id: projectId, createdAt: '2026-10-01T00:00:00Z', status: 'Ready', body: idea(), language: 'ru' };
  const oldBody = `${record().body}\n\n\`\`\`text\nmono-package: start project=${projectId} record=r1 sha256=${'a'.repeat(64)} issues=T1:MONO-999 by=owner\napproval_status=approved\n\`\`\``;
  const oldComment = { id: 'legacy-old', createdAt: '2026-12-22T01:00:00Z', body: oldBody };
  expectCode({
    mode: 'approved',
    project: legacyProject,
    records: { complete: true, comments: [oldComment] },
    approval: { commentId: oldComment.id, createdAt: oldComment.createdAt, bodySha256: hash(oldBody), body: oldBody },
  }, 'pass');

  for (const extra of ['mode=short ', `record=r1 sha256=${'a'.repeat(64)} `]) {
    const newBody = shortStart('owner', projectId, extra);
    const newComment = { id: 'legacy-new', createdAt: '2026-12-22T01:00:00Z', body: newBody };
    expectCode({
      mode: 'approved',
      project: legacyProject,
      records: { complete: true, comments: [newComment] },
      approval: { commentId: newComment.id, createdAt: newComment.createdAt, bodySha256: hash(newBody), body: newBody },
    }, 'pass');
  }

  // Legacy-migrate still refuses orchestrator-only start without owner approval.
  const orchLegacyBody = shortStart('orchestrator');
  const orchLegacyComment = { id: 'legacy-orch', createdAt: '2026-12-22T01:00:00Z', body: orchLegacyBody };
  expectCode({
    mode: 'approved',
    project: legacyProject,
    records: { complete: true, comments: [orchLegacyComment] },
    approval: { commentId: orchLegacyComment.id, createdAt: orchLegacyComment.createdAt, bodySha256: hash(orchLegacyBody), body: orchLegacyBody },
  }, 'no-record');
});

test('MONO-1365: standard Linear project statuses Backlog, Planned and In Progress pass the same Idea checks as Mono statuses', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-std-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draftText = idea('Проект в обычном Linear со стандартными статусами');
  const body = draftText.split('## Неизвестные')[0];
  const fp = ideaFingerprint(draftText);
  const directIdeaComment = {
    id: 'idea-std',
    createdAt: '2026-12-27T01:00:00Z',
    body: `Описание утверждено.\n\n\`\`\`mono-idea-snapshot\n${draftText}\`\`\`\n\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fp} consent=start\n\`\`\``,
  };
  const startBody = `Старт записан.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-1365 by=idea idea=idea-std\napproval_status=approved\n\`\`\``;
  const startComment = { id: 'start-std', createdAt: '2026-12-27T02:00:00Z', body: startBody };

  const baseline = (mode, approval) => checkIdea({
    mode,
    since: '2026-10-18',
    project: { id: projectId, createdAt: '2026-12-27T00:00:00Z', status: 'Discovery', body, language: 'ru' },
    records: { complete: true, comments: [directIdeaComment, startComment] },
    approval,
  });
  const directApproval = { commentId: directIdeaComment.id, createdAt: directIdeaComment.createdAt, bodySha256: hash(directIdeaComment.body), body: directIdeaComment.body };
  const packageApproval = { commentId: startComment.id, createdAt: startComment.createdAt, bodySha256: hash(startBody), body: startBody };
  const expectedFresh = baseline('fresh', undefined);
  const expectedDirect = baseline('approved', directApproval);
  const expectedStart = baseline('approved', packageApproval);
  assert.equal(expectedFresh.code, 'pass');
  assert.equal(expectedDirect.code, 'pass');
  assert.equal(expectedStart.code, 'pass');

  for (const status of ['Backlog', 'Planned', 'In Progress', 'Discovery', 'Ready', 'Delivery']) {
    const project = { id: projectId, createdAt: '2026-12-27T00:00:00Z', status, body, language: 'ru' };
    const records = { complete: true, comments: [directIdeaComment, startComment] };
    assert.deepEqual(checkIdea({ mode: 'fresh', since: '2026-10-18', project, records }), expectedFresh, status);
    assert.deepEqual(checkIdea({ mode: 'approved', since: '2026-10-18', project, records, approval: directApproval }), expectedDirect, status);
    assert.deepEqual(checkIdea({ mode: 'approved', since: '2026-10-18', project, records, approval: packageApproval }), expectedStart, status);
  }
  // Mono statuses Idea (for autonomous start) and Canceled retain their existing blocking behavior.
  expectCode({ mode: 'approved', since: '2026-10-18', project: { id: projectId, createdAt: '2026-12-27T00:00:00Z', status: 'Idea', body, language: 'ru' },
    records: { complete: true, comments: [directIdeaComment, startComment] }, approval: packageApproval }, 'idea-status-blocked');
  expectCode({ mode: 'approved', since: '2026-10-18', project: { id: projectId, createdAt: '2026-12-27T00:00:00Z', status: 'Canceled', body, language: 'ru' },
    records: { complete: true, comments: [directIdeaComment, startComment] }, approval: packageApproval }, 'idea-status-blocked');

  // CLI record -> verify -> check with RetrieveEntities dumps for Backlog, Planned and In Progress.
  const configFile = path.join(dir, 'config.json');
  const draftFile = path.join(dir, 'approved.md');
  const briefDraftFile = path.join(dir, 'brief.md');
  const decisionFile = path.join(dir, 'decision.md');
  const briefUrl = 'https://linear.app/example/document/brief-std-status';
  const briefBody = `## Суть сейчас\n\nКоротко.\n\n\`\`\`mono-brief\n{"project":"${projectId}"}\n\`\`\`\n`;
  fs.writeFileSync(configFile, JSON.stringify({ projectName: 'Demo', linearTeam: 'Demo' }));
  fs.writeFileSync(draftFile, draftText);
  fs.writeFileSync(briefDraftFile, briefBody);
  fs.writeFileSync(decisionFile, 'Решение владельца: делаем.\nВедёт оркестратор.\n');
  const briefReadFile = path.join(dir, 'brief-read.json');
  fs.writeFileSync(briefReadFile, JSON.stringify({
    entities: [{ id: '22222222-2222-4222-8222-222222222222', entityName: 'Document', title: 'Бриф: Demo', body: briefBody, url: briefUrl, workspaceLevel: false, parent: { type: 'Project', id: projectId }, trashed: false }],
  }));

  for (const statusName of ['Backlog', 'Planned', 'In Progress']) {
    const slug = statusName.toLowerCase().replace(/\s+/g, '-');
    const outDir = path.join(dir, `out-${slug}`);
    const dumpDir = path.join(dir, `dump-${slug}`);
    fs.mkdirSync(dumpDir, { recursive: true });
    const projectDump = {
      entities: [{
        id: projectId, entityName: 'Project', identifier: 'P-DEMO-1', name: 'Demo',
        createdAt: '2026-12-27T00:00:00Z', content: body,
        status: { id: '33333333-3333-4333-8333-333333333333', name: statusName },
        url: 'https://linear.app/example/project/demo-1', trashed: false,
      }],
    };
    const projectReadFile = path.join(dumpDir, 'project.json');
    fs.writeFileSync(projectReadFile, JSON.stringify(projectDump));
    const rec = cli(['record', '--project', projectId, '--draft', draftFile, '--brief-read', briefReadFile,
      '--project-read', projectReadFile, '--brief', briefUrl, '--brief-draft', briefDraftFile,
      '--decision', decisionFile, '--config', configFile, '--out', outDir]);
    assert.equal(rec.status, 0, `${statusName} record: ${rec.stdout}${rec.stderr}`);
    const commentBody = fs.readFileSync(path.join(outDir, 'comment.md'), 'utf8');
    fs.writeFileSync(path.join(dumpDir, 'comments-1.request.json'), JSON.stringify({}));
    fs.writeFileSync(path.join(dumpDir, 'comments-1.json'), JSON.stringify({
      entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: commentBody, createdAt: '2026-12-27T01:00:00Z' }] } }],
    }));
    const ver = cli(['verify', '--project', projectId, '--dump', dumpDir, '--expect', path.join(outDir, 'comment.md'), '--config', configFile]);
    assert.equal(ver.status, 0, `${statusName} verify: ${ver.stdout}${ver.stderr}`);
    assert.match(ver.stdout, /^Готово\n/);
    const chk = cli(['check', '--mode', 'fresh', '--dump', dumpDir, '--config', configFile]);
    assert.equal(chk.status, 0, `${statusName} check: ${chk.stdout}${chk.stderr}`);
    assert.match(chk.stdout, /idea-gate: pass: pass /);
  }
});

test('MONO-1403: approved package start recorded with old team key accepts same issue number under new key and still checks other-project', () => {
  const pid = '11111111-1111-4111-8111-111111111199';
  const otherProjectId = '22222222-2222-4222-8222-222222222299';
  const draftText = idea('Переименованная команда');
  const body = draftText.split('## Неизвестные')[0];
  const fp = ideaFingerprint(draftText);
  const ideaComment = {
    id: 'idea-ren', createdAt: '2026-12-27T01:00:00Z',
    body: `Описание утверждено.\n\n\`\`\`mono-idea-snapshot\n${draftText}\`\`\`\n\n\`\`\`text\nmono-idea: approved project=${pid} sha256=${fp} consent=start\n\`\`\``,
  };
  const startBody = `Старт.\n\n\`\`\`text\nmono-package: start project=${pid} mode=short issues=T1:TEST-10 by=idea idea=idea-ren\napproval_status=approved\n\`\`\``;
  const startComment = { id: 'start-ren', createdAt: '2026-12-27T02:00:00Z', body: startBody };
  const approval = { commentId: startComment.id, createdAt: startComment.createdAt, bodySha256: hash(startBody), body: startBody };
  const project = { id: pid, createdAt: '2026-12-27T00:00:00Z', status: 'In Progress', body, language: 'ru' };
  const records = { complete: true, comments: [ideaComment, startComment] };

  assert.equal(checkIdea({ mode: 'approved', since: '2026-10-18', project, records, approval, issueContext: { projectId: pid, issueKey: 'REN-10' } }).code, 'pass');
  expectCode({ mode: 'approved', since: '2026-10-18', project, records, approval, issueContext: { projectId: pid, issueKey: 'REN-11' } }, 'issue-not-in-start');

  const wrongStartBody = startBody.replace(pid, otherProjectId);
  const wrongApproval = { commentId: 'start-wrong', createdAt: startComment.createdAt, bodySha256: hash(wrongStartBody), body: wrongStartBody };
  expectCode({ mode: 'approved', since: '2026-10-18', project, records: { complete: true, comments: [ideaComment, { ...startComment, id: 'start-wrong', body: wrongStartBody }] }, approval: wrongApproval, issueContext: { projectId: pid, issueKey: 'REN-10' } }, 'other-project');
});

test('MONO-1441: optional scope sections and optional unknowns work in RU/EN, preserve old fingerprints, and enforce scope freshness', () => {
  const mk = (h, opts = {}) => [
    `## ${h.what}\n\nОписание\n* пункт один`,
    `## ${h.why}\n\nПроблема`,
    `## ${h.outcome}\n\nРезультат`,
    ...(opts.inScope !== undefined ? [`## ${h.inScope}\n\n${opts.inScope}`] : []),
    ...(opts.outOfScope !== undefined ? [`## ${h.outOfScope}\n\n${opts.outOfScope}`] : []),
    ...(opts.unknowns !== undefined ? [`## ${h.unknowns}\n\n${opts.unknowns}`] : []),
  ].join('\n\n') + '\n';

  const dicts = [
    ['ru', { what: 'Что', why: 'Зачем', outcome: 'Образ результата', inScope: 'Что входит', outOfScope: 'Что не входит', unknowns: 'Неизвестные' }],
    ['en', { what: 'What', why: 'Why', outcome: 'Target outcome', inScope: 'In scope', outOfScope: 'Out of scope', unknowns: 'Unknowns' }],
  ];
  for (const [lang, h] of dicts) {
    const five = mk(h, { inScope: 'Граница:\n* фича А', outOfScope: '* не берём Б' });
    const fpFive = ideaFingerprint(five, lang);
    assert.equal(fpFive, hash(five.trim()));
    const commentBody = `Описание утверждено.\n\nРешение владельца: да.\nДо начала работы выясню: срок обновления.\n\n\`\`\`mono-idea-snapshot\n${five}\`\`\`\n\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fpFive} consent=start\n\`\`\``;
    const base = {
      mode: 'fresh', since: '2026-10-17',
      project: { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Discovery', body: five, language: lang },
      records: { complete: true, comments: [{ id: 'c1', createdAt: '2026-10-17T01:00:00Z', body: commentBody }] },
    };
    expectCode(base, 'pass');
    // Linear prose-list blank line inside scope section stays fresh.
    expectCode({ ...base, project: { ...base.project, body: five.replace('Граница:\n*', 'Граница:\n\n*') } }, 'pass');
    // Editing or removing an approved scope section requires re-approval (stale).
    expectCode({ ...base, project: { ...base.project, body: five.replace('фича А', 'фича В') } }, 'stale');
    expectCode({ ...base, project: { ...base.project, body: five.replace('не берём Б', 'не берём В') } }, 'stale');
    expectCode({ ...base, project: { ...base.project, body: mk(h, { outOfScope: '* не берём Б' }) } }, 'stale');
    expectCode({ ...base, project: { ...base.project, body: mk(h, { inScope: 'Граница:\n* фича А' }) } }, 'stale');
    expectCode({ ...base, project: { ...base.project, body: mk(h) } }, 'stale');

    // Only one of the two scope sections, or neither (3 sections without unknowns), or all 6 (with unknowns omitted from body).
    for (const opts of [{}, { inScope: '* только входит' }, { outOfScope: '* только не входит' }, { inScope: '* а', outOfScope: '* б', unknowns: '1. Вопрос' }]) {
      const snap = mk(h, opts);
      const body = mk(h, { ...(opts.inScope !== undefined ? { inScope: opts.inScope } : {}), ...(opts.outOfScope !== undefined ? { outOfScope: opts.outOfScope } : {}) });
      const fp = ideaFingerprint(snap, lang);
      const c = { id: 'c1', createdAt: '2026-10-17T01:00:00Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fp}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${snap}\`\`\`` };
      expectCode({ ...base, project: { ...base.project, body }, records: { complete: true, comments: [c] } }, 'pass');
    }

    // Old 4-section snapshot remains valid when scope sections are later appended to the live project body.
    const oldSnap = mk(h, { unknowns: '1. Старый вопрос' });
    const oldFp = ideaFingerprint(oldSnap, lang);
    const oldRec = { id: 'c-old', createdAt: '2026-10-17T01:00:00Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${oldFp}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${oldSnap}\`\`\`` };
    const bodyWithAddedScopes = mk(h, { inScope: '* дописали входит', outOfScope: '* дописали не входит' });
    expectCode({ ...base, project: { ...base.project, body: bodyWithAddedScopes }, records: { complete: true, comments: [oldRec] } }, 'pass');

    // Duplicate scope heading fails closed with duplicate-heading.
    assert.throws(() => ideaFingerprint(`${five}\n## ${h.inScope}\n\nПовтор`, lang), { code: 'duplicate-heading' });
    expectCode({ ...base, project: { ...base.project, body: `${five}\n## ${h.outOfScope}\n\nПовтор` } }, 'duplicate-heading');
  }
});

test('MONO-1441: custom four-key ideaGate.headings defaults scope headings to product Linear language', () => tempSnapshot(root => {
  for (const [linear, lang, inScope, outOfScope] of [
    ['Russian', 'ru', 'Что входит', 'Что не входит'],
    ['English', 'en', 'In scope', 'Out of scope'],
  ]) {
    const headings = { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' };
    const oldForm = '## A\n\nOne\n\n## B\n\nTwo\n\n## C\n\nThree\n\n## D\n\nFour\n';
    const newForm = `## A\n\nOne\n\n## B\n\nTwo\n\n## C\n\nThree\n\n## ${inScope}\n\n* In\n\n## ${outOfScope}\n\n* Out\n`;
    const cfg = path.join(root, `config-${lang}.json`);
    writeJson(root, `config-${lang}.json`, { languages: { linear }, ideaGate: { since: '2026-10-17', headings } });
    for (const [label, snap] of [['old', oldForm], ['new', newForm]]) {
      const snapFile = path.join(root, `snap-${lang}-${label}.md`);
      fs.writeFileSync(snapFile, snap);
      const fpRes = cli(['fingerprint', '--snapshot', snapFile, '--config', cfg]);
      assert.equal(fpRes.status, 0, `${lang}/${label}: ${fpRes.stdout}${fpRes.stderr}`);
      const fp = JSON.parse(fpRes.stdout.trim().split('\n')[1]).fingerprint;
      const body = label === 'old' ? oldForm.split('## D')[0] : newForm;
      const dir = path.join(root, `s-${lang}-${label}`);
      writeJson(dir, 'idea/project.json', { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Discovery', body, language: lang });
      writeJson(dir, 'idea/idea-records.json', { complete: true, comments: [{ id: 'c1', createdAt: '2026-10-17T01:00:00Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fp}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${snap}\`\`\`` }] });
      const checkRes = cli(['check', '--mode', 'fresh', '--snapshot', dir, '--config', cfg]);
      assert.equal(checkRes.status, 0, `${lang}/${label}: ${checkRes.stdout}${checkRes.stderr}`);
      assert.equal(JSON.parse(checkRes.stdout.trim().split('\n')[1]).code, 'pass');
    }

    // A 4-key product whose own heading matches a default scope name keeps its old record valid (colliding optional key omitted).
    const colliding = { what: inScope, why: 'B', outcome: 'C', unknowns: 'D' };
    const oldColliding = `## ${inScope}\n\nOne\n\n## B\n\nTwo\n\n## C\n\nThree\n\n## D\n\nFour\n`;
    const colFp = ideaFingerprint(oldColliding, colliding, lang);
    assert.equal(colFp, hash(oldColliding.trim()));
    const colBody = oldColliding.split('## D')[0];
    const colComment = { id: 'c-col', createdAt: '2026-10-17T01:00:00Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${colFp}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${oldColliding}\`\`\`` };
    expectCode({ mode: 'fresh', since: '2026-10-17', headings: colliding,
      project: { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Discovery', body: colBody, language: lang },
      records: { complete: true, comments: [colComment] } }, 'pass');
    const colCfg = path.join(root, `config-col-${lang}.json`);
    writeJson(root, `config-col-${lang}.json`, { languages: { linear }, ideaGate: { since: '2026-10-17', headings: colliding } });
    const colDir = path.join(root, `s-col-${lang}`);
    writeJson(colDir, 'idea/project.json', { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Discovery', body: colBody, language: lang });
    writeJson(colDir, 'idea/idea-records.json', { complete: true, comments: [colComment] });
    const colCheck = cli(['check', '--mode', 'fresh', '--snapshot', colDir, '--config', colCfg]);
    assert.equal(colCheck.status, 0, `${lang}/col: ${colCheck.stdout}${colCheck.stderr}`);
    assert.equal(JSON.parse(colCheck.stdout.trim().split('\n')[1]).code, 'pass');
    const colDraft = path.join(root, `draft-col-${lang}.md`);
    fs.writeFileSync(colDraft, oldColliding);
    const colRec = cli(['record', '--draft', colDraft, '--config', colCfg, '--out', path.join(root, `out-col-${lang}`)]);
    assert.equal(colRec.status, 0, `${lang}/col record: ${colRec.stdout}${colRec.stderr}`);
    if (lang === 'en') {
      fs.writeFileSync(colDraft, `${oldColliding}\n## Что входит\n\nLeak\n`);
      assert.equal(cli(['record', '--draft', colDraft, '--config', colCfg, '--out', path.join(root, 'out-col-en-leak')]).status, 1);
    }
  }
}));

test('MONO-1452: checkIdea accepts both short lead (with questions) and legacy lead with "nothing is needed from the owner"', () => {
  const five = '## Что\n\nОписание\n\n## Зачем\n\nПроблема\n\n## Образ результата\n\nРезультат\n\n## Что входит\n\n* Одно\n\n## Что не входит\n\n* Другое\n';
  const fp = ideaFingerprint(five, 'ru');
  const buildComment = lead => [
    lead,
    '',
    'Решение владельца: утверждено.',
    'Ведёт оркестратор.',
    '**До начала работы выясню:** нужен ли экспорт. От этого зависит объём.',
    '',
    '```mono-idea-snapshot',
    five.trimEnd(),
    '```',
    '',
    '>>> **Для агента**',
    '```text',
    `mono-idea: approved project=${projectId} sha256=${fp} consent=start`,
    '```',
    '>>>',
  ].join('\n');

  for (const [id, lead] of [
    ['c-new', 'Описание идеи утверждено и записано в проект.'],
    ['c-legacy', 'Описание идеи утверждено и записано в проект. От владельца ничего не нужно.'],
  ]) {
    const body = buildComment(lead);
    const comment = { id, createdAt: '2026-12-31T01:00:00Z', body };
    const project = { id: projectId, createdAt: '2026-12-31T00:00:00Z', status: 'Discovery', body: five, language: 'ru' };
    const fresh = expectCode({ mode: 'fresh', since: '2026-10-18', project, records: { complete: true, comments: [comment] } }, 'pass');
    assert.equal(fresh.fingerprint, fp);
    const approved = expectCode({
      mode: 'approved', since: '2026-10-18', project,
      records: { complete: true, comments: [comment] },
      approval: { commentId: id, createdAt: comment.createdAt, bodySha256: hash(body), body },
    }, 'pass');
    assert.equal(approved.recordId, id);
  }
});

test('MONO-1458: stage record checks accept model line inside agent fold and in legacy visible part', () => {
  const five = '## Что\n\nОписание\n\n## Зачем\n\nПроблема\n\n## Образ результата\n\nРезультат\n\n## Что входит\n\n* Одно\n\n## Что не входит\n\n* Другое\n';
  const fp = ideaFingerprint(five, 'ru'), docId = '22222222-2222-4222-8222-222222222222';
  const modelLine = 'Модель: выбрано opus в claude, усилие high; работало claude-opus-fixture, high';
  const wrap = (core, where) => where === 'fold'
    ? `Записано.\n\n>>> **Для агента**\n${modelLine}\n\`\`\`text\n${core}\n\`\`\`\n>>>`
    : where === 'visible-before'
      ? `Записано.\n\n${modelLine}\n\n>>> **Для агента**\n\`\`\`text\n${core}\n\`\`\`\n>>>`
      : `Записано.\n\n>>> **Для агента**\n\`\`\`text\n${core}\n\`\`\`\n>>>\n\n${modelLine}`;

  for (const where of ['fold', 'visible-before', 'visible-after']) {
    const ideaBody = `\`\`\`mono-idea-snapshot\n${five.trimEnd()}\n\`\`\`\n\n${wrap(`mono-idea: approved project=${projectId} sha256=${fp} consent=start`, where)}`;
    const project = { id: projectId, createdAt: '2026-12-31T00:00:00Z', status: 'Discovery', body: five, language: 'ru' };
    const comment = { id: `idea-${where}`, createdAt: '2026-12-31T01:00:00Z', body: ideaBody };
    expectCode({ mode: 'fresh', since: '2026-10-18', project, records: { complete: true, comments: [comment] } }, 'pass');
    expectCode({
      mode: 'approved', since: '2026-10-18', project, records: { complete: true, comments: [comment] },
      approval: { commentId: comment.id, createdAt: comment.createdAt, bodySha256: hash(ideaBody), body: ideaBody },
    }, 'pass');
    const prdBody = wrap(`mono-prd: approved project=${projectId} document=${docId} updatedAt=2026-12-31T01:00:00Z design=not-needed next=handoff by=idea`, where);
    assert.equal(latestApproval([{ id: 'p', createdAt: '2026-12-31T02:00:00Z', body: prdBody }], 'mono-prd: approved', ['project', 'document', 'updatedAt', 'by'], ['next', 'design', 'idea']).fields.document, docId);
    const startBody = wrap(`mono-package: start project=${projectId} mode=short issues=1:MONO-1 by=idea idea=${comment.id}\napproval_status=approved`, where);
    assert.equal(parsePackageStart(startBody)?.by, 'idea');
  }
});
