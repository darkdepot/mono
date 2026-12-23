import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { checkIdea, ideaFingerprint, lintNotes, RESEARCH_GATE_DEFAULT_SINCE } from './idea-gate.mjs';
import { resolveRole } from './runtime.mjs';
import { packDefaults } from './settings.mjs';

test('Research cutoff starts on the first full UTC day after release 0.33.0', () => {
  assert.equal(RESEARCH_GATE_DEFAULT_SINCE, '2026-10-19');
});

const projectId = '59c079b6-fc26-40a6-ba19-9467674fa637';
const otherId = '11111111-1111-1111-1111-111111111111';
// MONO-558: a record with a project needs the owner's visible lines; calls that do not test them get one.
const decisionFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-decision-')), 'decision.md');
fs.writeFileSync(decisionFile, 'Решение владельца: согласен с описанием идеи.\n');
const withDecision = args => args[0] === 'record' && args.includes('--project') && !args.includes('--decision') ? [...args, '--decision', decisionFile] : args;
const cli = args => spawnSync(process.execPath, ['scripts/idea-gate.mjs', ...withDecision(args)], { encoding: 'utf8' });
// The record as it was written before MONO-558: machine line first, snapshot, then an optional tail.
function legacy(comment, tail = '') {
  const marker = comment.match(/^mono-idea: approved .*$/m)[0];
  const start = comment.search(/^`{3,}mono-idea-snapshot$/m), end = comment.indexOf('\n\nБриф:');
  return `\`\`\`text\n${marker}\n\`\`\`\n\n${comment.slice(start, end)}${tail}`;
}
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function sandbox(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-record-'));
  try { run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function write(root, file, value) {
  const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  return target;
}
function saveRequests(root, source) {
  const calls = json(new URL('calls.json', source));
  for (const n of [1, 2, 3]) {
    const args = calls.find(call => call.file === `comments.limit4.page-${n}.json`).arguments;
    write(root, `dump/comments-${n}.request.json`, Object.hasOwn(args, 'cursor') ? { cursor: args.cursor } : {});
  }
}
function setup(root, host, language = 'Russian', draftOverride) {
  const source = new URL(`./fixtures/idea-gate/probe/${host}/`, import.meta.url);
  const project = json(new URL('project.json', source));
  const pages = [1, 2, 3].map(n => json(new URL(`comments.limit4.page-${n}.json`, source)));
  const existing = pages.flatMap(page => page.comments).find(c => c.body.includes('mono-idea: approved'));
  assert.ok(existing, 'live probe has an approval record');
  let draft = draftOverride ?? existing.body.split('```mono-idea-snapshot\n')[1].split('\n```')[0];
  if (language === 'English') for (const [ru, en] of [['Что', 'What'], ['Зачем', 'Why'], ['Образ результата', 'Target outcome'], ['Неизвестные', 'Unknowns']]) draft = draft.replace(`## ${ru}\n`, `## ${en}\n`);
  write(root, 'draft.md', draft);
  write(root, 'config.json', { languages: { linear: language } });
  write(root, 'notes.md', 'Ссылка разведчика: https://example.com/fact\n\n## Что входит\nСтарый раздел');
  const args = ['record', '--draft', path.join(root, 'draft.md'), '--config', path.join(root, 'config.json'), '--out', root];
  let result = cli(args); assert.equal(result.status, 0, result.stdout + result.stderr);
  result = cli([...args, '--project', projectId, '--brief', briefUrl, ...briefInputs(root, fs.readFileSync(path.join(root, 'notes.md'), 'utf8'))]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const body = fs.readFileSync(path.join(root, 'body.md'), 'utf8');
  const comment = fs.readFileSync(path.join(root, 'comment.md'), 'utf8');
  project.description = body;
  // Keep live metadata, including updatedAt before createdAt. Replace only content
  // for the generated-record round trip; raw probe files remain byte-for-byte.
  pages[0].comments[0].body = comment;
  write(root, 'dump/project.json', project);
  pages.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
  saveRequests(root, source);
  return { project, pages, draft, body, comment, args,
    verify: ['verify', '--project', projectId, '--dump', path.join(root, 'dump'), '--expect', path.join(root, 'comment.md'), '--config', path.join(root, 'config.json')] };
}
function verify(args, code) {
  const result = cli(args), lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 2, result.stdout + result.stderr);
  const verdict = JSON.parse(lines[1]);
  assert.equal(verdict.code, code, result.stdout + result.stderr);
  assert.equal(result.status, code === 'pass' ? 0 : 1, result.stdout + result.stderr);
  assert.match(lines[0], code === 'pass' ? /^Готово$/ : code === 'stale' ? /^Нужно новое утверждение: / : /^Стоп: /);
  return verdict;
}
for (const host of ['claude-code', 'codex']) {
  test(`${host}: verify accepts a saved project with a blank line before the approved list`, () => sandbox(root => {
    const draft = '## Что\n\nОписание\n* пункт один\n* пункт два\n\n## Зачем\n\nПроблема\n\n## Образ результата\n\nРезультат\n\n## Неизвестные\n\nВопрос';
    const s = setup(root, host, 'Russian', draft);
    const before = verify(s.verify, 'pass');
    s.project.description = s.body.replace('Описание\n*', 'Описание\n\n*');
    assert.notEqual(s.project.description, s.body);
    write(root, 'dump/project.json', s.project);
    assert.deepEqual(verify(s.verify, 'pass'), before);
    assert.equal(before.fingerprint, ideaFingerprint(draft));
    assert.ok(s.comment.includes(`sha256=${before.fingerprint}`));
    assert.equal(fs.readFileSync(path.join(root, 'comment.md'), 'utf8'), s.comment);
  }));
  test(`${host}: record body and comment round trip through complete live-shaped pages`, () => sandbox(root => {
    const s = setup(root, host);
    assert.equal((s.body.match(/^## /gm) ?? []).length, 3);
    assert.ok(s.comment.includes(s.draft));
    assert.ok(s.comment.startsWith('Описание идеи утверждено и записано в проект. От владельца ничего не нужно.\n\nРешение владельца: '));
    assert.ok(s.comment.includes(`\n\nБриф: ${briefUrl}\n\n>>> **Для агента**\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=`));
    assert.ok(s.comment.endsWith('\n```\n>>>'));
    assert.ok(!s.comment.includes('## Заметки'));
    const result = verify(s.verify, 'pass');
    assert.equal(result.recordId, s.pages[0].comments[0].id);
    assert.equal(result.fingerprint, ideaFingerprint(s.draft));
    assert.equal(checkIdea({ mode: 'fresh', project: { id: projectId, createdAt: s.project.createdAt, status: s.project.status.name, body: s.body, language: 'ru' }, records: { complete: true, comments: [{ ...s.pages[0].comments[0] }] } }).code, 'pass');
    const command = cli([...s.args, '--project', projectId, '--brief', briefUrl, ...briefInputs(root)]);
    assert.equal(command.status, 0, command.stdout + command.stderr);
    const withoutNotes = fs.readFileSync(path.join(root, 'comment.md'), 'utf8');
    assert.match(withoutNotes, new RegExp(`sha256=${result.fingerprint}`));
  }));
  test(`${host}: incomplete, duplicate, unordered and malformed pages stop`, () => sandbox(root => {
    const s = setup(root, host);
    fs.unlinkSync(path.join(root, 'dump/comments-2.json')); verify(s.verify, 'read-failed');
    write(root, 'dump/comments-2.json', s.pages[1]);
    fs.unlinkSync(path.join(root, 'dump/comments-3.json')); verify(s.verify, 'read-failed');
    write(root, 'dump/comments-3.json', s.pages[2]);
    for (const mutate of [
      pages => { pages[0].cursor = 'wrong'; },
      pages => { pages[2].cursor = 'unexpected'; },
      pages => { pages[0].hasNextPage = false; delete pages[0].cursor; },
      pages => { pages[1].comments[0] = pages[0].comments[0]; },
      pages => { pages[1].comments.reverse(); },
      pages => { delete pages[1].comments[0].createdAt; },
    ]) {
      const pages = structuredClone(s.pages); mutate(pages);
      pages.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
      verify(s.verify, 'read-failed');
    }
  }));
  test(`${host}: skipped middle page and invalid request cursors stop`, () => sandbox(root => {
    const s = setup(root, host);
    verify(s.verify, 'pass');
    for (const request of [{ cursor: 'unexpected' }, { cursor: null }, { extra: true }]) {
      write(root, 'dump/comments-1.request.json', request); verify(s.verify, 'read-failed');
    }
    write(root, 'dump/comments-1.request.json', {});
    const second = json(path.join(root, 'dump/comments-2.request.json'));
    for (const request of [{}, { cursor: 'wrong' }, { ...second, extra: true }]) {
      write(root, 'dump/comments-2.request.json', request); verify(s.verify, 'read-failed');
    }
    fs.unlinkSync(path.join(root, 'dump/comments-2.request.json')); verify(s.verify, 'read-failed');
    // Keep page 3's actual request when renumbering: its cursor proves page 2 was skipped.
    write(root, 'dump/comments-2.json', s.pages[2]);
    fs.renameSync(path.join(root, 'dump/comments-3.request.json'), path.join(root, 'dump/comments-2.request.json'));
    fs.unlinkSync(path.join(root, 'dump/comments-3.json'));
    verify(s.verify, 'read-failed');
  }));
  test(`${host}: exact expected comment, project UUID and changed body`, () => sandbox(root => {
    const s = setup(root, host);
    s.project.uuid = otherId; write(root, 'dump/project.json', s.project); verify(s.verify, 'other-project');
    s.project.uuid = projectId; write(root, 'dump/project.json', s.project);
    write(root, 'comment.md', s.comment.replace('Бриф:', 'Другая ссылка:')); verify(s.verify, 'no-record');
    write(root, 'comment.md', s.comment);
    s.project.description += '\nChanged outcome'; write(root, 'dump/project.json', s.project); verify(s.verify, 'stale');
    s.project.description = s.body; write(root, 'dump/project.json', s.project);
    const foreign = s.comment.replace(`project=${projectId}`, `project=${otherId}`);
    write(root, 'comment.md', foreign); s.pages[0].comments[0].body = foreign;
    write(root, 'dump/comments-1.json', s.pages[0]); verify(s.verify, 'other-project');
  }));
  test(`${host}: record and verify tolerate only trailing line endings`, () => sandbox(root => {
    const s = setup(root, host);
    write(root, 'notes.md', 'Ссылка разведчика: https://example.com/fact\n\n');
    const recorded = cli([...s.args, '--project', projectId, '--brief', briefUrl, ...briefInputs(root, fs.readFileSync(path.join(root, 'notes.md'), 'utf8'))]);
    assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
    const comment = fs.readFileSync(path.join(root, 'comment.md'), 'utf8');
    s.pages[0].comments[0].body = comment.replace(/[\r\n]+$/, '');
    write(root, 'dump/comments-1.json', s.pages[0]);
    verify(s.verify, 'pass');
    assert.ok(!/[\r\n]$/.test(comment), 'record emits no trailing line ending');
    for (const expectedSuffix of ['', '\n', '\n\n', '\r\n', '\r\n\r\n']) {
      for (const savedSuffix of ['', '\n', '\n\n', '\r\n', '\r\n\r\n']) {
        write(root, 'comment.md', comment + expectedSuffix);
        s.pages[0].comments[0].body = comment + savedSuffix;
        write(root, 'dump/comments-1.json', s.pages[0]);
        verify(s.verify, 'pass');
      }
    }
    write(root, 'comment.md', comment);
    for (const changed of [comment.replace('Бриф:', 'Другая ссылка:'),
      comment.replace('\n\n', '\n'), comment.replace('\n', '\r\n'), ' ' + comment, comment + ' ', comment + '\n \n']) {
      s.pages[0].comments[0].body = changed;
      write(root, 'dump/comments-1.json', s.pages[0]);
      verify(s.verify, 'no-record');
    }
    const noNotes = cli([...s.args, '--project', projectId, '--brief', briefUrl, ...briefInputs(root)]);
    assert.equal(noNotes.status, 0, noNotes.stdout + noNotes.stderr);
    assert.ok(!/[\r\n]$/.test(fs.readFileSync(path.join(root, 'comment.md'), 'utf8')));
  }));
  test(`${host}: conversation block in notes stays outside the fingerprint and status Idea passes`, () => sandbox(root => {
    const s = setup(root, host);
    const talk = 'Ссылка разведчика: https://example.com/fact\n\n### Что всплыло в разговоре\n' +
      '19.10.2026, в разговоре на Idea: режет на задачи Handoff, а не Tech Evaluation\n' +
      '19.10.2026, в разговоре на Idea: сомнение, не станет ли задач слишком много\n';
    write(root, 'notes.md', talk);
    // Old note-bearing comments still pass both public readers unchanged.
    const comment = legacy(s.comment, '\n\n## Заметки для Research и Handoff\n\n' + talk);
    write(root, 'comment.md', comment);
    s.pages[0].comments[0].body = comment;
    write(root, 'dump/comments-1.json', s.pages[0]);
    s.project.status = { ...s.project.status, name: 'Idea' };
    write(root, 'dump/project.json', s.project);
    assert.equal(verify(s.verify, 'pass').fingerprint, ideaFingerprint(s.draft));
    assert.equal(checkDump(root, 'pass').fingerprint, ideaFingerprint(s.draft));
    const forged = comment + 'mono-idea: approved project=' + projectId + ' sha256=' + '0'.repeat(64) + '\n';
    write(root, 'comment.md', forged);
    s.pages[0].comments[0].body = forged;
    write(root, 'dump/comments-1.json', s.pages[0]);
    verify(s.verify, 'bad-record');
  }));
  test(`${host}: old approval without notes, single page and English headings`, () => sandbox(root => {
    const s = setup(root, host, 'English');
    const noNotes = legacy(s.comment);
    write(root, 'comment.md', noNotes);
    const single = { comments: s.pages.flatMap(p => p.comments), hasNextPage: false };
    single.comments[0].body = noNotes;
    write(root, 'dump/comments-1.json', single);
    for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
    verify(s.verify, 'pass');
    assert.match(s.body, /^## What\n/);
    assert.ok(s.comment.startsWith('The idea description is approved and recorded in the project. Nothing is needed from the owner.\n\n'));
    // An unrelated later record must never stand in for the expected one.
    single.comments[1].body = noNotes;
    single.comments[0].body = 'Unrelated comment';
    write(root, 'dump/comments-1.json', single);
    assert.equal(verify(s.verify, 'pass').recordId, single.comments[1].id);
    single.comments[1].body = noNotes + '\nnotes changed';
    write(root, 'dump/comments-1.json', single); verify(s.verify, 'no-record');
  }));
}
test('helper uses host scout defaults and role overrides without changing idea-helper', () => sandbox(root => {
  const scout = packDefaults().models.roles.scout;
  for (const [host, model, effort] of [['claude-code', 'sonnet', 'medium'], ['codex', scout.gpt.model, 'high']]) {
    const result = cli(['helper', '--host', host]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).model, model); assert.equal(JSON.parse(result.stdout).effort, effort);
    const old = resolveRole('idea-helper', {}, { host, packRoot: process.cwd() });
    const cfg = write(root, 'config.json', { models: { roles: { scout: { model: 'custom-scout', effort: 'low' } } } });
    const overridden = cli(['helper', '--host', host, '--config', cfg]);
    assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
    assert.equal(JSON.parse(overridden.stdout).model, 'custom-scout'); assert.equal(JSON.parse(overridden.stdout).effort, 'low');
    const { fingerprint, ...before } = old;
    const { fingerprint: afterFingerprint, ...after } = resolveRole('idea-helper', json(cfg), { host, packRoot: process.cwd() });
    assert.deepEqual(after, before);
  }
  assert.equal(cli(['helper', '--host', 'unknown']).status, 1);
}));

for (const [host, manifestHash] of [['claude-code', '5f321ff06fcc9151fd09fead13f7bf9b28b675f56f2f6011141adfec7fde8534'], ['codex', '5b4edb3d5c2f1345932c1e91c7ebb51cb65b07556ccefc0b8c1ba4d637da78f5']]) {
  test(`${host}: captured probe bytes retain the approved manifest`, () => {
    const directory = new URL(`./fixtures/idea-gate/probe/${host}/`, import.meta.url);
    const manifest = fs.readFileSync(new URL('MANIFEST.sha256', directory));
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(manifest), manifestHash);
    for (const line of manifest.toString().trim().split('\n')) {
      const [, expected, file] = /^(\w{64})  (.+)$/.exec(line);
      assert.equal(hash(fs.readFileSync(new URL(file, directory))), expected, file);
    }
  });
  test(`${host}: unmodified raw connector responses verify their exact existing record`, () => sandbox(root => {
    const source = new URL(`./fixtures/idea-gate/probe/${host}/`, import.meta.url);
    const pages = [1, 2, 3].map(n => json(new URL(`comments.limit4.page-${n}.json`, source)));
    const expected = pages.flatMap(p => p.comments).find(c => c.body.includes('mono-idea: approved'));
    fs.mkdirSync(path.join(root, 'dump'));
    fs.copyFileSync(new URL('project.json', source), path.join(root, 'dump/project.json'));
    for (const n of [1, 2, 3]) fs.copyFileSync(new URL(`comments.limit4.page-${n}.json`, source), path.join(root, `dump/comments-${n}.json`));
    saveRequests(root, source);
    write(root, 'expect.md', expected.body); write(root, 'config.json', { languages: { linear: 'Russian' } });
    assert.equal(verify(['verify', '--project', projectId, '--dump', path.join(root, 'dump'), '--expect', path.join(root, 'expect.md'), '--config', path.join(root, 'config.json')], 'pass').recordId, expected.id);
  }));
}

test('record refuses unrecognized sections and text outside sections before writing', () => sandbox(root => {
  const draft = '## Что\nWhat\n\n## Зачем\nWhy\n\n## Образ результата\nOutcome\n\n## Неизвестные\nQuestion';
  write(root, 'config.json', { languages: { linear: 'Russian' } });
  for (const [i, invalid] of [draft + '\n\n## Другое\nApproved extra text', draft + '\n\n  ## Другое\nExtra', draft + '\n\n##', 'Approved preamble\n\n' + draft, '```txt\nPreamble\n```\n' + draft].entries()) {
    write(root, 'draft.md', invalid);
    const out = path.join(root, `out-${i}`);
    const result = cli(['record', '--draft', path.join(root, 'draft.md'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root), '--config', path.join(root, 'config.json'), '--out', out]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^Стоп: /);
    assert.equal(JSON.parse(result.stdout.trim().split('\n')[1]).code, 'unsupported-format');
    assert.equal(fs.existsSync(path.join(out, 'body.md')), false);
    assert.equal(fs.existsSync(path.join(out, 'comment.md')), false);
  }
}));

test('record retains literal fence whitespace and configured custom headings', () => sandbox(root => {
  const config = { languages: { linear: 'Other' }, ideaGate: { headings: { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' } } };
  const draft = '## A\n\n```txt\nvalue  \n```  \n\n## B\n\nWhy\n\n## C\n\nOutcome\n\n## D\n\nQuestion';
  write(root, 'config.json', config); write(root, 'draft.md', draft);
  const result = cli(['record', '--draft', path.join(root, 'draft.md'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root), '--config', path.join(root, 'config.json'), '--out', root]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const body = fs.readFileSync(path.join(root, 'body.md'), 'utf8');
  const comment = fs.readFileSync(path.join(root, 'comment.md'), 'utf8');
  assert.equal(checkIdea({ mode: 'fresh', headings: config.ideaGate.headings, project: { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Idea', language: 'Other', body }, records: { complete: true, comments: [{ id: 'expected', createdAt: '2026-10-17T01:00:00Z', body: comment }] } }).code, 'pass');
  assert.ok(body.includes('```  \n'));
  write(root, 'config.json', { languages: { linear: 'Other' } });
  assert.equal(cli(['record', '--draft', path.join(root, 'draft.md'), '--config', path.join(root, 'config.json'), '--out', root]).status, 1);
}));

function checkDump(root, code, extra = [], expectedProject = projectId) {
  const result = cli(['check', '--mode', 'fresh', '--dump', path.join(root, 'dump'), '--config', path.join(root, 'config.json'), ...extra]);
  const lines = result.stdout.trim().split('\n');
  const ok = ['pass', 'legacy-migrate'].includes(code);
  assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr);
  assert.equal(lines[0], `idea-gate: ${ok ? 'pass' : 'fail'}: ${code} project=${expectedProject}`);
  assert.equal(lines.length, ok ? 2 : 1, result.stdout);
  return ok ? JSON.parse(lines[1]) : null;
}
for (const host of ['claude-code', 'codex']) {
  for (const language of ['Russian', 'English']) {
    test(`${host} check --dump: ${language}, complete pages, pass/stale/legacy-migrate/no-record`, () => sandbox(root => {
      const s = setup(root, host, language);
      const before = fs.readFileSync(path.join(root, 'dump/comments-1.json'));
      assert.equal(checkDump(root, 'pass').recordId, s.pages[0].comments[0].id);
      assert.deepEqual(fs.readFileSync(path.join(root, 'dump/comments-1.json')), before);
      write(root, 'dump/project.json', { ...s.project, description: s.body.replace(/## (Что|What)\n/, '$&\nChanged\n') });
      checkDump(root, 'stale');
      const noRecords = s.pages.map(page => ({ ...page, comments: page.comments.map(c => ({ ...c, body: 'Ordinary comment' })) }));
      noRecords.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
      write(root, 'dump/project.json', { ...s.project, createdAt: '2026-10-19T00:00:00Z' });
      checkDump(root, 'no-record');
      write(root, 'dump/project.json', { ...s.project, createdAt: '2026-10-16T00:00:00Z' });
      checkDump(root, 'legacy-migrate');
    }));
  }
  test(`${host} check --dump: partial pages, invalid cursor and malformed pages refuse`, () => sandbox(root => {
    const s = setup(root, host);
    for (const n of [2, 3]) {
      const file = path.join(root, `dump/comments-${n}.json`);
      fs.unlinkSync(file); checkDump(root, 'read-failed'); write(root, `dump/comments-${n}.json`, s.pages[n - 1]);
    }
    const request = json(path.join(root, 'dump/comments-2.request.json'));
    write(root, 'dump/comments-2.request.json', { cursor: 'wrong' }); checkDump(root, 'read-failed');
    write(root, 'dump/comments-2.request.json', request);
    for (const mutate of [
      pages => { pages[0].cursor = 'wrong'; },
      pages => { pages[2].cursor = 'unexpected'; },
      pages => { pages[0].hasNextPage = false; delete pages[0].cursor; },
      pages => { pages[1].comments[0] = pages[0].comments[0]; },
      pages => { pages[1].comments.reverse(); },
    ]) {
      const pages = structuredClone(s.pages); mutate(pages);
      pages.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
      checkDump(root, 'read-failed');
    }
    s.pages.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
    checkDump(root, 'read-failed', ['--mode', 'approved'], null);
    checkDump(root, 'read-failed', ['--snapshot', root], null);
  }));
}


test('check --dump accepts one complete page and refuses non-fresh modes or missing config', () => sandbox(root => {
  const s = setup(root, 'codex');
  const single = { comments: s.pages.flatMap(page => page.comments), hasNextPage: false };
  write(root, 'dump/comments-1.json', single);
  for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
  checkDump(root, 'pass');
  const args = ['check', '--dump', path.join(root, 'dump'), '--config', path.join(root, 'config.json')];
  for (const mode of ['approved', 'unsafe']) {
    const result = cli([...args, '--mode', mode]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), `idea-gate: fail: read-failed project=${projectId}`);
  }
  const missingConfig = cli(['check', '--mode', 'fresh', '--dump', path.join(root, 'dump')]);
  assert.equal(missingConfig.status, 1);
  assert.equal(missingConfig.stdout.trim(), `idea-gate: fail: read-failed project=${projectId}`);
}));

const script = path.join(import.meta.dirname, 'idea-gate.mjs');
const runIn = (cwd, args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
function productRepo(root, remote = 'git@github.com:acme/app.git') {
  const repo = path.join(root, 'product');
  write(repo, '.git/config', `[remote "origin"]\n\turl = ${remote}\n`);
  write(repo, 'src/a.go', 'package a\n');
  return repo;
}
const ideaDraft = '## Что\nWhat\n\n## Зачем\nWhy\n\n## Образ результата\nOutcome\n\n## Неизвестные\nQuestion';

test('record --brief-draft without --project lints the first draft and writes no comment', () => sandbox(root => {
  const repo = productRepo(root);
  write(root, 'config.json', { languages: { linear: 'Russian' } }); write(root, 'draft.md', ideaDraft);
  write(root, 'notes.md', [
    'Факт — https://github.com/acme/app/blob/main/src/a.go#L3.',
    'Нет файла: https://github.com/acme/app/blob/main/src/b.go',
    'Чужой репозиторий: https://github.com/other/x/blob/main/zzz.go',
    'Закреплено коммитом: https://github.com/acme/app/blob/abc1234/old.go',
    'Код: `src/a.go:12`, `src/c.ts`, `issueOnlyLane.enabled`',
  ].join('\n'));
  const out = path.join(root, 'out');
  const result = runIn(path.join(repo, 'src'), ['record', '--draft', path.join(root, 'draft.md'), '--brief-draft', path.join(root, 'notes.md'), '--config', path.join(root, 'config.json'), '--out', out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout.trim());
  assert.deepEqual(output.warnings, [
    { line: 1, kind: 'long-dash' },
    { line: 2, kind: 'missing-path', path: 'src/b.go' },
    { line: 5, kind: 'missing-path', path: 'src/c.ts' },
  ]);
  assert.equal(output.comment, undefined);
  assert.ok(fs.existsSync(path.join(out, 'body.md')));
  assert.equal(fs.existsSync(path.join(out, 'comment.md')), false);
}));

test('record --brief-draft warnings never change the comment and stay absent when the draft is clean', () => sandbox(root => {
  const repo = productRepo(root);
  write(root, 'config.json', { languages: { linear: 'Russian' } }); write(root, 'draft.md', ideaDraft);
  const args = notes => ['record', '--draft', path.join(root, 'draft.md'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root, notes), '--decision', decisionFile, '--config', path.join(root, 'config.json'), '--out', root];
  let result = runIn(repo, args('Факт: https://github.com/acme/app/blob/main/src/a.go'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).warnings, undefined);
  const dirty = 'Старый текст проекта — как был';
  result = runIn(repo, args(dirty));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()).warnings, [{ line: 1, kind: 'long-dash' }]);
  assert.ok(!fs.readFileSync(path.join(root, 'comment.md'), 'utf8').includes(dirty));
  assert.ok(fs.readFileSync(path.join(root, 'comment.md'), 'utf8').includes('\n\nБриф: https://linear.app/monotest/document/brief-test\n\n>>> **Для агента**\n'));
  // Outside any checkout only the long dash is reported: paths cannot be resolved.
  assert.deepEqual(lintNotes('Нет файла: `src/zzz.go` \u2014 старое', null), [{ line: 1, kind: 'long-dash' }]);
}));

test('record --brief-draft checks root files and extensionless paths without treating tokens as files', () => sandbox(root => {
  const repo = productRepo(root);
  write(repo, 'package.json', '{}');
  write(repo, 'src/Justfile', 'default:\n');
  write(root, 'config.json', { languages: { linear: 'Russian' } });
  write(root, 'draft.md', ideaDraft);
  write(root, 'notes.md', [
    'Missing root file: `README.md`',
    'Existing root file: `package.json`',
    'Missing extensionless file: `src/Makefile:12`',
    'Existing extensionless file: `src/Justfile`',
    'Tokens: `issueOnlyLane.enabled`, `models.roles.scout`, `approval_status=approved`, `RetrieveEntities`',
  ].join('\n'));
  const result = runIn(repo, ['record', '--draft', path.join(root, 'draft.md'), '--brief-draft', path.join(root, 'notes.md'),
    '--config', path.join(root, 'config.json'), '--out', path.join(root, 'out')]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.warnings, [
    { line: 1, kind: 'missing-path', path: 'README.md' },
    { line: 3, kind: 'missing-path', path: 'src/Makefile' },
  ]);
  assert.equal(output.paths, undefined);
}));

test('record --brief-draft reports the same root and extensionless paths unchecked outside a checkout', () => sandbox(root => {
  assert.equal(repositoryLike(root), false);
  write(root, 'config.json', { languages: { linear: 'Russian' } });
  write(root, 'draft.md', ideaDraft);
  for (const notes of ['`README.md`', '`package.json`', '`src/Makefile`']) {
    const result = runIn(root, ['record', '--draft', path.join(root, 'draft.md'), '--brief-draft', write(root, 'notes.md', notes),
      '--config', path.join(root, 'config.json'), '--out', path.join(root, 'out')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.paths, 'unchecked', notes);
    assert.equal(output.warnings, undefined);
  }
  const result = runIn(root, ['record', '--draft', path.join(root, 'draft.md'),
    '--brief-draft', write(root, 'notes.md', '`issueOnlyLane.enabled`, `models.roles.scout`, `approval_status=approved`, `RetrieveEntities`'),
    '--config', path.join(root, 'config.json'), '--out', path.join(root, 'out')]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).paths, undefined);
}));

test('notes repository identity distinguishes hosts for SSH and HTTPS remotes', () => sandbox(root => {
  for (const remote of ['git@github.com:acme/app.git', 'https://github.com/acme/app.git', 'ssh://git@github.com/acme/app.git']) {
    const repo = productRepo(root, remote);
    assert.deepEqual(lintNotes([
      'Other host: https://gitlab.com/acme/app/blob/main/src/b.go',
      'Same host: https://github.com/acme/app/blob/main/src/b.go',
      'Existing: https://github.com/acme/app/blob/main/src/a.go',
    ].join('\n'), repo), [{ line: 2, kind: 'missing-path', path: 'src/b.go' }], remote);
  }
}));

test('record --brief-draft checks blob links on the named branch and reports unchecked paths outside a checkout', t => sandbox(root => {
  const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  const repo = path.join(root, 'product');
  fs.mkdirSync(repo, { recursive: true });
  if (git(repo, 'init', '-q').status !== 0) return t.skip('git is unavailable');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  write(repo, 'src/a.go', 'package a\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'feature/x');
  write(repo, 'src/only.go', 'package a\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'feature');
  git(repo, 'checkout', '-q', 'main');
  write(repo, 'src/local.go', 'package a\n');
  write(root, 'config.json', { languages: { linear: 'Russian' } }); write(root, 'draft.md', ideaDraft);
  const notes = write(root, 'notes.md', [
    'Есть: https://github.com/acme/app/blob/main/src/a.go',
    'Ветка со слешем: https://github.com/acme/app/blob/feature/x/src/only.go',
    'Только в рабочей копии: https://github.com/acme/app/blob/main/src/local.go',
    'Нет на main: https://github.com/acme/app/blob/main/src/only.go',
    'Код: `src/local.go`',
  ].join('\n'));
  const args = ['record', '--draft', path.join(root, 'draft.md'), '--brief-draft', notes, '--config', path.join(root, 'config.json'), '--out', path.join(root, 'out')];
  let result = runIn(repo, args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  let output = JSON.parse(result.stdout.trim());
  assert.deepEqual(output.warnings, [
    { line: 3, kind: 'missing-path', path: 'src/local.go' },
    { line: 4, kind: 'missing-path', path: 'src/only.go' },
  ]);
  assert.equal(output.paths, undefined);
  // Outside any checkout the paths cannot be checked, and the answer says so.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-idea-outside-'));
  try {
    if (repositoryLike(outside)) return t.skip('temporary directory is inside a checkout');
    result = runIn(outside, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    output = JSON.parse(result.stdout.trim());
    assert.equal(output.paths, 'unchecked');
    assert.equal(output.warnings, undefined);
    result = runIn(outside, [...args.slice(0, 4), write(root, 'plain.md', 'Факт без путей: https://example.com/fact'), ...args.slice(5)]);
    assert.equal(JSON.parse(result.stdout.trim()).paths, undefined);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));

function repositoryLike(start) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

for (const host of ['claude-code', 'codex']) {
  test(`${host}: verify accepts non-record comments without body; check --dump does not`, () => sandbox(root => {
    const s = setup(root, host);
    const elided = s.pages.map((page, i) => ({ ...page, comments: page.comments.map((comment, j) => {
      if (i === 0 && j === 0) return comment;
      const { body, ...rest } = comment; return rest;
    }) }));
    elided.forEach((page, i) => write(root, `dump/comments-${i + 1}.json`, page));
    assert.equal(verify(s.verify, 'pass').recordId, s.pages[0].comments[0].id);
    const missingRecord = elided.map((page, i) => i === 0 ? { ...page, comments: page.comments.map((comment, j) => {
      if (j) return comment; const { body, ...rest } = comment; return rest;
    }) } : page);
    write(root, 'dump/comments-1.json', missingRecord[0]);
    verify(s.verify, 'no-record');
    write(root, 'dump/comments-1.json', { ...elided[0], comments: elided[0].comments.map((comment, j) => j === 1 ? { ...comment, body: 7 } : comment) });
    verify(s.verify, 'read-failed');
    write(root, 'dump/comments-1.json', elided[0]);
    checkDump(root, 'read-failed');
  }));
}

const briefUrl = 'https://linear.app/monotest/document/brief-test';
const target = { uuid: projectId, id: 'P-MONO-270', status: { name: 'Idea' } };
const linkedTarget = { ...target, url: 'https://linear.app/monotest/project/target-123456abcdef' };
const briefMarker = '```mono-brief\n' + JSON.stringify({project: projectId}) + '\n```';
function briefInputs(root, draft = 'Текст брифа', content = draft + '\n\n' + briefMarker, project = target) {
  return ['--brief-draft', write(root, 'brief.md', draft),
    '--brief-read', write(root, 'brief-read.json', { project: { id: projectId }, url: briefUrl, content }),
    '--project-read', write(root, 'project-read.json', project)];
}

test('MONO-931: record compares Linear list markers, link wrappers, escapes and chips against the draft', () => sandbox(root => {
  const draft = '- [факт](README.md) [суть] MONO-1 и P-MONO-270';
  const stored = '* [факт](<README.md>) \\[суть\\] <issue label="MONO-1" /> и <project id="' + projectId + '" />';
  const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, draft, stored + '\n\n' + briefMarker)]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = fs.readFileSync(path.join(root, 'comment.md'), 'utf8').split('\n');
  assert.deepEqual(lines.filter(line => line.startsWith('Бриф:')), [`Бриф: ${briefUrl}`]);
}));

for (const kind of ['text', 'structuredContent']) {
  test(`MONO-931: full MCP ${kind} replies retain the document and project fields`, () => sandbox(root => {
    const inputs = briefInputs(root);
    const wrap = value => kind === 'text'
      ? { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
      : { structuredContent: value, content: [{ type: 'text', text: 'Linear' }] };
    for (const file of ['brief-read.json', 'project-read.json']) write(root, file, wrap(json(path.join(root, file))));
    const args = ['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
      '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl, ...inputs];
    const run = cli(args);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(JSON.parse(run.stdout).fingerprint, ideaFingerprint(ideaDraft));
  }));
}

const related = { id: 'P-TEST-17', uuid: otherId, url: 'https://linear.app/monotest/project/source-abcdef123456' };
const relatedDraft = 'См. также P-TEST-17 для сравнения.';
const relatedCard = '<project id="' + otherId + '" label="Соседний проект" href="' + related.url + '" />';
const selfNoHref = '<project id="' + projectId + '" />';
const selfCard = '<project id="' + projectId + '" label="Пример" href="' + linkedTarget.url + '" />';
const selfPaired = '<project id="' + projectId + '" href="' + linkedTarget.url + '">Пример</project>';
const wrongSelf = selfCard.replace(linkedTarget.url, related.url);
const noAddress = selfCard.replace(linkedTarget.url, '');
const pairedCard = '<project id="' + otherId + '" href="' + related.url + '">Соседний проект</project>';
const relatedRead = relatedDraft.replace(related.id, relatedCard) + '\n\n' + briefMarker;
const second = { id: 'P-TEST-23', uuid: '22222222-2222-2222-2222-222222222222', url: related.url + '-second' };
const secondCard = relatedCard.replace(otherId, second.uuid).replace(related.url, second.url);
const quotedCode = 'Пример\n\n> ```js\n> total = a + b\n> ```';
const nestedExample = '> ```md\n> > ```\n> total = a + b\n> > ```\n> ```';
const afterRule = 'Пример\n\n***\n    total = a + b';
const continuation = 'Источник данных\n    [описание](README.md)';
const wrapped = continuation.replace('README.md', '<README.md>');
const longerKey = { ...second, id: 'P-TEST-170' };
const pairDraft = 'P-TEST-17 и P-TEST-170';
const repeatedCard = relatedCard + ' и ' + relatedCard;
const linkDraft = 'P-TEST-17 и P-TEST-23.md:7';
const linkRead = relatedCard + ' и [P-TEST-23.md:7](<http://P-TEST-23.md:7>)';
const listCode = '- Пример\n    ```js\n    total = a + b\n    ```';
const tabCode = '>\t  total = a + b';
const quotedList = '> 1. Пример\n>     ~~~js\n>     total = a + b\n>     ~~~';
const lazyList = '- Пример\nпродолжение\n    ~~~js\n    total = a + b\n    ~~~';
const numberedProse = 'Данные для варианта\n2. Пример расчёта\n\n    total = a + b';
const openingItem = '-   ~~~js\n    total = a + b\n    ~~~';
const positionDraft = 'Ссылка P-TEST-17, подпись P TEST 17';
const emphasized = 'Ссылка _P-TEST-17_, подпись _P TEST 17_';
const selfPositionDraft = 'Ссылка P-MONO-270, подпись P MONO 270';
const selfEmphasized = 'Ссылка _P-MONO-270_, подпись _P MONO 270_';
const zeroPadded = 'Данные\n01. Пример\n    ~~~js\n    total = a + b\n    ~~~';
const indentedItem = '-     total = a + b';
const emptyItem = 'Пример\n\n-   \n      total = a + b';
const lastCodeLine = 'Пример\n\n-\n\n    total = a + b\n    \u00a0';
const listBoundaries = [
  ['blank after empty item', 'Пример\r\n\r\n-\r\n\r\n    total = a + b'],
  ['blank after nested empty item', '> - пункт\n>\n>   *\n>   \n>       total = a + b'],
  ['nonbreaking space in item', '-   \u00a0\n    Пример\n      ~~~js\n      total = a + b\n      ~~~'],
  ['content before blank in initially empty item', '-\n  Пример\n\n      total = a + b'],
];
const afterEquals = '===\n    [описание](README.md)';
const afterEqualsWrapped = '===\n    [описание](<README.md>)';

test('MONO-931 AC2: a separate project read proves a neighboring card in prose', () => sandbox(root => {
  const args = ['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, relatedDraft, relatedRead)];
  const missing = cli(args);
  assert.equal(JSON.parse(missing.stdout.trim().split('\n').at(-1)).code, 'brief-mismatch');
  assert.equal(fs.existsSync(path.join(root, 'comment.md')), false);
  const result = cli([...args, '--reference-read', write(root, 'related.json', related)]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).fingerprint, ideaFingerprint(ideaDraft));
}));

for (const [name, draft, read, references = [], project] of [
  ['SelfExact', target.id, selfCard, [], linkedTarget],
  ['PairedExact', target.id, selfPaired, [], linkedTarget],
  ['WithNeighbor', target.id + ' и ' + related.id, selfCard + ' и ' + relatedCard, [related], linkedTarget],
  ['NoHref', target.id, selfNoHref, [], linkedTarget],
  ['NoHrefNoProjectUrl', target.id, selfNoHref],
  ['validPair', pairDraft, relatedCard + ' и ' + secondCard, [related, longerKey]],
  ['validLink', linkDraft, linkRead, [related]],
  ['validContinuation', 'Пример\n\n' + afterEquals, 'Пример\n\n' + afterEqualsWrapped],
  ['listIntact', listCode, listCode],
  ['quoted ordered list', quotedList, quotedList],
  ['continued list paragraph', lazyList, lazyList],
  ['number inside a paragraph', numberedProse, numberedProse],
  ['marker on opening line', openingItem, openingItem.replace('-   ~~~', '*   ~~~')],
  ['card at the original position', positionDraft, 'Ссылка ' + relatedCard + ', подпись P TEST 17', [related]],
  ['emphasized card', emphasized, 'Ссылка _' + relatedCard + '_, подпись _P TEST 17_', [related]],
  ['MONO-981: own card at original position without references', selfPositionDraft, 'Ссылка ' + selfCard + ', подпись P MONO 270', [], linkedTarget],
  ['MONO-981: emphasized own card at original position without references', selfEmphasized, 'Ссылка _' + selfNoHref + '_, подпись _P MONO 270_'],
  ['zero-padded item', zeroPadded, zeroPadded],
  ['indented item bullet', indentedItem, '*     total = a + b'],
  ['empty item before code', emptyItem, 'Пример\n\n*\n      total = a + b'],
  ['nonbreaking space as final code line', lastCodeLine, lastCodeLine],
  ['trailing blank after final code line', lastCodeLine + '\n\t', lastCodeLine],
  ...listBoundaries.map(([name, draft]) => [name, draft, draft]),
  ['list marker outside code', listCode, listCode.replace('- Пример', '* Пример')],
  ['tabIntact', tabCode, tabCode],
  ['exactQuote', nestedExample, nestedExample],
  ['exactCode', afterRule, afterRule],
  ['historicalCard', relatedCard, relatedCard, [related]],
  ['historicalCard unchanged without translation', relatedCard, relatedCard],
  ['pairedCard', related.id, pairedCard, [related]],
  ['canonicalCard', related.id, relatedCard, [related]],
  ['quoted code', quotedCode, quotedCode],
  ['quoted example of a binding', '> ' + briefMarker.replaceAll('\n', '\n> '), '> ' + briefMarker.replaceAll('\n', '\n> ')],
  ['paragraph continuation', continuation, wrapped],
  ['two verified references with the same name', 'P-TEST-17 и P-TEST-23', relatedCard + ' и ' + secondCard,
    [{ content: [{ type: 'text', text: JSON.stringify(second) }] }, related]],
]) test('MONO-931 AC2: record accepts ' + name, () => sandbox(root => {
  const run = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, draft, read + '\n\n' + briefMarker, project),
    ...references.flatMap((ref, i) => ['--reference-read', write(root, 'ref-' + i + '.json', ref)])]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(fs.existsSync(path.join(root, 'comment.md')));
}));

const indentedCode = 'Пример\n\n    total = a + b\n\n\tprint(total)';
const projectPayload = { uuid: projectId, status: { name: 'Idea' } };
const projectBlock = { type: 'text', text: JSON.stringify(projectPayload) };
const archive = '## Отброшено\n\n````text\nСтарый текст.\n' + briefMarker.replace(projectId, otherId) + '\n````';
const storedBrief = archive + '\n\n' + briefMarker;
const crlfBinding = '\r\n\r\n' + briefMarker.replaceAll('\n', '\r\n');
const terminalCode = [
  ['Indented', '    const a = 1\r\n    total = a + b'],
  ['Fenced', '~~~js\r\ntotal = a + b\r\n~~~'],
  ['Quoted', '> ~~~js\r\n> total = a + b\r\n> ~~~'],
];

for (const [kind, code] of terminalCode) {
  for (const [name, ending, separator] of [
    ['NoNewline', '', ''],
    ['Terminated', '\r\n', ''],
    ['OutsideSpace', '\r\n', '\r\n\u00a0'],
    ['EmptyQuote', '\r\n>\r\n', '\r\n\u00a0'],
    ['OutsideRule', '\r\n', '\r\n\r\n***'],
  ]) test('MONO-931 AC2: CRLF' + kind + name, () => sandbox(root => {
    const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
      '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
      ...briefInputs(root, code + ending, code + separator + crlfBinding)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }));
}

for (const [kind, code, directProse] of [
  ...terminalCode.map(([kind, code]) => [kind, code, kind !== 'Indented']),
  ['ListFenced', openingItem.replaceAll('\n', '\r\n'), false],
]) {
  for (const [name, draftTail, readTail] of [
    ['BlankAndProseCrlfToLf', '\r\n\r\nТекст дальше', '\n\nТекст дальше'],
    ['BlankAndProseLfToCrlf', '\n\nТекст дальше', '\r\n\r\nТекст дальше'],
    ...(directProse ? [['DirectProseCrlfToLf', '\r\nТекст дальше', '\nТекст дальше']] : []),
  ]) test('MONO-982: CRLF after ' + kind + ' ' + name, () => sandbox(root => {
    const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
      '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
      ...briefInputs(root, code + draftTail, code + readTail + '\n\n' + briefMarker)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }));
}

test('MONO-982: CRLF separator between adjacent fenced blocks followed by prose', () => sandbox(root => {
  const first = '~~~js\r\na = 1\r\n~~~', second = '~~~js\r\nb = 2\r\n~~~';
  const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, first + '\r\n' + second + '\r\n\r\nТекст дальше',
      first + '\n' + second + '\n\nТекст дальше\n\n' + briefMarker)]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}));

test('MONO-931: whitespace after the binding is outside code on either side', () => sandbox(root => {
  const bound = lastCodeLine + '\n\n' + briefMarker;
  const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, bound + '\n\u00a0', bound + '\r\n\t\u00a0\r\n')]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}));

test('MONO-931: exact indented code with an internal blank line survives prose formatting', () => sandbox(root => {
  const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, '- ' + indentedCode, '* ' + indentedCode + '\n\n' + briefMarker)]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}));

test('MONO-931: a returning project accepts exact archives, nested examples and a multiline final binding', () => sandbox(root => {
  const stored = archive + '\n\n```mono-brief\n{\n\t"project" : "' + projectId + '"\n}\n```\n \n';
  const inputs = briefInputs(root, storedBrief, stored);
  write(root, 'brief-read.json', { projectId, url: briefUrl, content: stored });
  write(root, 'project-read.json', { uuid: projectId, status: { name: 'Discovery' } });
  const result = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl, ...inputs]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).fingerprint, ideaFingerprint(ideaDraft));
}));

for (const [name, code, change] of [
  ['missing document read', 'brief-read-failed', { omit: '--brief-read' }],
  ['missing project read', 'project-read-failed', { omit: '--project-read' }],
  ['unreadable document', 'brief-read-failed', { remove: 'brief-read.json' }],
  ['malformed project', 'project-read-failed', { project: '{' }],
  ['MCP text block error', 'project-read-failed', { project: { content: [{ ...projectBlock, isError: true }] } }],
  ['MCP text block is_error', 'project-read-failed', { project: { content: [{ ...projectBlock, is_error: true }] } }],
  ['MCP block error alongside structured data', 'project-read-failed', { project: {
    structuredContent: projectPayload, content: [{ ...projectBlock, isError: true }] } }],
  ['MCP error with a project payload', 'project-read-failed', { project: { isError: true, structuredContent: { uuid: projectId, status: { name: 'Idea' } } } }],
  ['ambiguous MCP response', 'project-read-failed', { project: { content: [{ type: 'text', text: '{}' }, { type: 'text', text: '{}' }] } }],
  ['wrong project inside MCP response', 'project-read-mismatch', { project: { structuredContent: { uuid: otherId, status: { name: 'Idea' } } } }],
  ['missing draft', 'brief-draft-missing', { omit: '--brief-draft' }],
  ['unreadable draft', 'brief-draft-unreadable', { remove: 'brief.md' }],
  ['blank draft', 'brief-draft-empty', { draft: ' \n' }],
  ['marker-only draft', 'brief-draft-empty', { draft: briefMarker }],
  ['archive punctuation', 'brief-mismatch', { content: storedBrief.replace('текст.', 'текст!') }],
  ['indented operator', 'brief-mismatch', { draft: indentedCode, content: indentedCode.replace('+', '-') + '\n\n' + briefMarker }],
  ['tab-indented code', 'brief-mismatch', { draft: indentedCode, content: indentedCode.replace('(total)', '[total]') + '\n\n' + briefMarker }],
  ['indented blank line', 'brief-mismatch', { draft: indentedCode, content: indentedCode.replace('b\n\n', 'b\n') + '\n\n' + briefMarker }],
  ['quoted operator', 'brief-mismatch', { draft: quotedCode, content: quotedCode.replace('+', '-') + '\n\n' + briefMarker }],
  ['listSwap', 'brief-mismatch', { draft: listCode, content: listCode.replace('+', '-') + '\n\n' + briefMarker }],
  ['tabSwap', 'brief-mismatch', { draft: tabCode, content: tabCode.replace('+', '-') + '\n\n' + briefMarker }],
  ['equivalent columns with changed bytes', 'brief-mismatch', { draft: tabCode, content: '>     total = a + b\n\n' + briefMarker }],
  ['quoted ordered list operator', 'brief-mismatch', { draft: quotedList, content: quotedList.replace('+', '-') + '\n\n' + briefMarker }],
  ['continued list operator', 'brief-mismatch', { draft: lazyList, content: lazyList.replace('+', '-') + '\n\n' + briefMarker }],
  ['code after numbered prose', 'brief-mismatch', { draft: numberedProse, content: numberedProse.replace('+', '-') + '\n\n' + briefMarker }],
  ['operator below opening marker', 'brief-mismatch', { draft: openingItem,
    content: openingItem.replace('-   ~~~', '*   ~~~').replace('+', '-') + '\n\n' + briefMarker }],
  ['moved card in prose', 'brief-mismatch', { draft: positionDraft, reference: related,
    content: 'Ссылка P TEST 17, подпись ' + relatedCard + '\n\n' + briefMarker }],
  ['moved emphasized card', 'brief-mismatch', { draft: emphasized, reference: related,
    content: 'Ссылка _P TEST 17_, подпись _' + relatedCard + '_\n\n' + briefMarker }],
  ['MONO-981 boundCardMoved with href', 'brief-mismatch', { project: linkedTarget, draft: selfPositionDraft,
    content: 'Ссылка P MONO 270, подпись ' + selfCard + '\n\n' + briefMarker }],
  ['MONO-981 boundCardMoved without href', 'brief-mismatch', { draft: selfPositionDraft,
    content: 'Ссылка P MONO 270, подпись ' + selfNoHref + '\n\n' + briefMarker }],
  ['MONO-981 boundCardMoved paired card', 'brief-mismatch', { project: linkedTarget, draft: selfPositionDraft,
    content: 'Ссылка P MONO 270, подпись ' + selfPaired + '\n\n' + briefMarker }],
  ['MONO-981 boundCardMoved emphasized', 'brief-mismatch', { project: linkedTarget, draft: selfEmphasized,
    content: 'Ссылка _P MONO 270_, подпись _' + selfCard + '_\n\n' + briefMarker }],
  ['MONO-981 own key split into words without references', 'brief-mismatch', { project: linkedTarget, draft: 'Ссылка P MONO 270',
    content: 'Ссылка ' + selfCard + '\n\n' + briefMarker }],
  ['zero-padded item operator', 'brief-mismatch', { draft: zeroPadded, content: zeroPadded.replace('+', '-') + '\n\n' + briefMarker }],
  ['indented item operator', 'brief-mismatch', { draft: indentedItem, content: '*     total = a - b\n\n' + briefMarker }],
  ['missing final code line', 'brief-mismatch', { draft: lastCodeLine,
    content: lastCodeLine.slice(0, lastCodeLine.lastIndexOf('\n')) + '\n\n' + briefMarker }],
  ...listBoundaries.map(([name, draft]) => ['operator with ' + name, 'brief-mismatch',
    { draft, content: draft.replace('+', '-') + '\n\n' + briefMarker }]),
  ...['', ' ', '  ', '   ', '    ', '\t'].map(padding => {
    const draft = 'Пример\n\n-' + padding + '\n      total = a + b';
    return ['operator after empty item ' + JSON.stringify(padding), 'brief-mismatch',
      { draft, content: draft.replace('+', '-') + '\n\n' + briefMarker }];
  }),
  ['invalidHeadingCode', 'brief-mismatch', { draft: 'Заголовок\n' + afterEquals, content: 'Заголовок\n' + afterEqualsWrapped + '\n\n' + briefMarker }],
  ['operatorInNestedExample', 'brief-mismatch', { draft: nestedExample, content: nestedExample.replace('+', '-') + '\n\n' + briefMarker }],
  ['operatorAfterRule', 'brief-mismatch', { draft: afterRule, content: afterRule.replace('+', '-') + '\n\n' + briefMarker }],
  ['operator after a setext heading', 'brief-mismatch', { draft: 'Пример\n===\n    a + b', content: 'Пример\n===\n    a - b\n\n' + briefMarker }],
  ['indented code link', 'brief-mismatch', { draft: 'Источник данных\n\n    [описание](README.md)',
    content: 'Источник данных\n\n    [описание](<README.md>)\n\n' + briefMarker }],
  ['changed link in a continuation', 'brief-mismatch', { draft: continuation, content: wrapped.replace('README', 'LICENSE') + '\n\n' + briefMarker }],
  ['archive line endings', 'brief-mismatch', { content: storedBrief.replace('текст.\n', 'текст.\r\n') }],
  ...terminalCode.map(([kind, draft]) => ['internal CR removed from ' + kind, 'brief-mismatch',
    { draft, content: draft.replace('\r\n', '\n') + crlfBinding }]),
  ...terminalCode.map(([kind, draft]) => ['MONO-982 internal CR removed before prose in ' + kind, 'brief-mismatch',
    { draft: draft + '\r\n\r\nТекст дальше', content: draft.replace('\r\n', '\n') + '\n\nТекст дальше\n\n' + briefMarker }]),
  ...terminalCode.map(([kind, draft]) => ['MONO-982 bare trailing CR at EOF in ' + kind, 'brief-mismatch',
    { draft: draft + '\r', content: draft + crlfBinding }]),
  ['MONO-982 literal CR before CRLF in indented code followed by prose', 'brief-mismatch', {
    draft: '    const a = 1\r\n    total = a + b\r\r\n\r\nТекст дальше',
    content: '    const a = 1\r\n    total = a + b\n\nТекст дальше\n\n' + briefMarker }],
  ['indented nonbreaking space before CRLF binding', 'brief-mismatch', {
    draft: lastCodeLine, content: lastCodeLine.replace('    \u00a0', '\u00a0') + crlfBinding }],
  ['truncated document', 'brief-truncated', { content: '… (truncated, use `RetrieveEntities` for full description)' }],
  ['empty document', 'brief-empty', { content: '' }],
  ['missing binding block', 'brief-block-invalid', { content: archive }],
  ['foreign binding block', 'brief-block-project', { content: archive + '\n' + briefMarker.replace(projectId, otherId) }],
  ['nonterminal binding', 'brief-block-invalid', { content: storedBrief + '\nЕщё' }],
  ['text after binding whitespace', 'brief-block-invalid', { content: storedBrief + '\n\u00a0\nЕщё\n\u00a0' }],
  ['duplicate binding', 'brief-block-invalid', { content: storedBrief + '\n' + briefMarker }],
  ['escaped key', 'brief-block-invalid', { content: storedBrief.replaceAll('"project"', '"\\u0070roject"') }],
  ['duplicate JSON key', 'brief-block-invalid', { content: storedBrief.replaceAll('{"project"', '{"project":"x","project"') }],
  ['unbound document', 'brief-unbound', { doc: { project: null } }],
  ['foreign document', 'brief-other-project', { doc: { project: { id: otherId } } }],
  ['MONO-931 AC2: swapped neighboring UUID', 'brief-mismatch', { draft: relatedDraft, reference: related,
    content: relatedRead.replace(otherId, second.uuid) }],
  ['wrong neighbor URL', 'brief-mismatch', { draft: relatedDraft, reference: related, content: relatedRead.replace(related.url, second.url) }],
  ['suffixSwap', 'brief-mismatch', { draft: pairDraft, references: [related, longerKey], content: repeatedCard + '0\n\n' + briefMarker }],
  ['suffixSwapOneRead', 'brief-mismatch', { draft: pairDraft, reference: related, content: repeatedCard + '0\n\n' + briefMarker }],
  ['suffix on paired card', 'brief-mismatch', { draft: longerKey.id, reference: related, content: pairedCard + '0\n\n' + briefMarker }],
  ['suffix on target card', 'brief-mismatch', { draft: 'P-MONO-2700', content: '<project id="' + projectId + '" />0\n\n' + briefMarker }],
  ['wrongPair', 'brief-mismatch', { draft: pairDraft, references: [related, longerKey], content: repeatedCard + '\n\n' + briefMarker }],
  ['SelfWrongAddress', 'brief-mismatch', { project: linkedTarget, draft: target.id, content: wrongSelf + '\n\n' + briefMarker }],
  ['PairedWrongAddress', 'brief-mismatch', { project: linkedTarget, draft: target.id,
    content: selfPaired.replace(linkedTarget.url, related.url) + '\n\n' + briefMarker }],
  ['WithNeighborWrongAddress', 'brief-mismatch', { project: linkedTarget, draft: target.id + ' и ' + related.id,
    reference: related, content: wrongSelf + ' и ' + relatedCard + '\n\n' + briefMarker }],
  ['HrefNoProjectUrl', 'brief-mismatch', { draft: target.id, content: selfCard + '\n\n' + briefMarker }],
  ['HrefMissingValue', 'brief-mismatch', { project: linkedTarget, draft: target.id, content: noAddress + '\n\n' + briefMarker }],
  ['empty href without project URL', 'brief-mismatch', { draft: target.id, content: noAddress + '\n\n' + briefMarker }],
  ['blank href and URL', 'brief-mismatch', { project: { ...target, url: ' ' }, draft: target.id,
    content: selfCard.replace(linkedTarget.url, ' ') + '\n\n' + briefMarker }],
  ['HrefInDraft', 'brief-mismatch', { project: linkedTarget, draft: wrongSelf, content: target.id + '\n\n' + briefMarker }],
  ['HrefOnBoth', 'brief-mismatch', { project: linkedTarget, draft: wrongSelf, content: wrongSelf + '\n\n' + briefMarker }],
  ['wrongLink', 'brief-mismatch', { draft: linkDraft, reference: related, content: linkRead.replaceAll('23.md', '24.md') + '\n\n' + briefMarker }],
  ['changed self-link destination', 'brief-mismatch', { draft: linkDraft, reference: related,
    content: linkRead.replace('http://P-TEST-23', 'http://P-TEST-24') + '\n\n' + briefMarker }],
  ['badCard', 'brief-mismatch', { draft: related.id, reference: related, content: relatedCard.replace(otherId, second.uuid) + '\n\n' + briefMarker }],
  ['historicalCard with foreign UUID', 'brief-mismatch', { draft: relatedCard, reference: related,
    content: relatedCard.replace(otherId, second.uuid) + '\n\n' + briefMarker }],
  ['historicalCard with changed URL punctuation', 'brief-mismatch', { draft: relatedCard,
    content: relatedCard.replace('source-', 'source_') + '\n\n' + briefMarker }],
  ['pairedCard with foreign UUID', 'brief-mismatch', { draft: related.id, reference: related,
    content: pairedCard.replace(otherId, second.uuid) + '\n\n' + briefMarker }],
  ['pairedCard with wrong URL', 'brief-mismatch', { draft: related.id, reference: related,
    content: pairedCard.replace(related.url, second.url) + '\n\n' + briefMarker }],
  ['pairedCard with only a matching label', 'brief-mismatch', { draft: related.id,
    content: pairedCard.replace('Соседний проект', related.id) + '\n\n' + briefMarker }],
  ['wrong neighbor key', 'brief-mismatch', { draft: relatedDraft, reference: { ...related, id: second.id }, content: relatedRead }],
  ['neighbor key split into words', 'brief-mismatch', { draft: relatedDraft.replaceAll('-', ' '), reference: related, content: relatedRead }],
  ['conflicting reference reads', 'reference-read-failed', { draft: relatedDraft, references: [related, { ...second, id: related.id }], content: relatedRead }],
  ['reference MCP error', 'reference-read-failed', { draft: relatedDraft, reference: { isError: true, structuredContent: related }, content: relatedRead }],
  ['duplicate card identity', 'brief-mismatch', { draft: relatedDraft, reference: related, content: relatedRead.replace('label=', 'id="' + second.uuid + '" label=') }],
  ['unverified neighbor named like the key', 'brief-mismatch', { draft: relatedDraft, content: relatedRead.replace('Соседний проект', related.id) }],
  ['neighbor claiming the current UUID', 'reference-read-failed', { draft: relatedDraft, reference: { ...related, uuid: projectId }, content: relatedRead }],
  ['swapped proven cards', 'brief-mismatch', { draft: 'P-TEST-17 и P-TEST-23', references: [related, second],
    content: secondCard + ' и ' + relatedCard + '\n\n' + briefMarker }],
  ['card substituted inside quoted code', 'brief-mismatch', { draft: quotedCode.replace('total', related.id), reference: related,
    content: quotedCode.replace('total', relatedCard) + '\n\n' + briefMarker }],
  ['conflicting document bindings', 'brief-other-project', { doc: { projectId: otherId } }],
  ['different URL', 'brief-url-mismatch', { doc: { url: briefUrl + '-other' } }],
  ['changed word', 'brief-mismatch', { content: storedBrief.replace('Отброшено', 'Решено') }],
  ['foreign project read', 'project-read-mismatch', { project: { uuid: otherId, status: { name: 'Idea' } } }],
  ['missing status name', 'project-status-missing', { project: { uuid: projectId, status: {} } }],
  ['blank status name', 'project-status-missing', { project: { uuid: projectId, status: { name: '  ' } } }],
]) test(`MONO-931: record refuses ${name} before writing either output`, () => sandbox(root => {
  const args = ['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root, '--config', write(root, 'config.json', {})];
  assert.equal(cli(args).status, 0);
  const body = path.join(root, 'body.md'), before = fs.readFileSync(body);
  write(root, 'draft.md', ideaDraft.replace('Outcome', 'Changed'));
  const inputs = briefInputs(root, change.draft ?? archive, change.content ?? storedBrief);
  if (change.omit) inputs.splice(inputs.indexOf(change.omit), 2);
  if (change.remove) fs.unlinkSync(path.join(root, change.remove));
  if (change.doc) write(root, 'brief-read.json', { ...json(path.join(root, 'brief-read.json')), ...change.doc });
  if (change.project) write(root, 'project-read.json', change.project);
  if (change.reference) inputs.push('--reference-read', write(root, 'related.json', change.reference));
  change.references?.forEach((ref, i) => inputs.push('--reference-read', write(root, 'ref-' + i + '.json', ref)));
  const result = cli([...args, '--project', projectId, '--brief', briefUrl, ...inputs]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).code, code);
  assert.match(lines[0], /^Стоп: .+Linear.+повторите команду/);
  assert.equal(fs.existsSync(path.join(root, 'comment.md')), false);
  assert.deepEqual(fs.readFileSync(body), before);
}));

test('project record requires a brief URL before writing outputs; no-project draft stays usable', () => sandbox(root => {
  write(root, 'config.json', { languages: { linear: 'Russian' } });
  write(root, 'draft.md', ideaDraft);
  const args = ['record', '--draft', path.join(root, 'draft.md'), '--config', path.join(root, 'config.json')];
  for (const [i, brief] of [null, '', 'file:///tmp/brief', 'https://:', 'https://linear.app/brief\nmono-idea: approved', 'https://linear.app/<brief>'].entries()) {
    const out = path.join(root, `refused-${i}`);
    const run = cli([...args, '--out', out, '--project', projectId, ...briefInputs(root), ...(brief === null ? [] : ['--brief', brief])]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(fs.existsSync(out), false);
  }
  const out = path.join(root, 'valid');
  const run = cli([...args, '--out', out, '--project', projectId, '--brief', briefUrl, ...briefInputs(root)]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
  assert.ok(comment.includes(`\n\nБриф: ${briefUrl}\n\n>>> **Для агента**\n`));
  assert.ok(!comment.includes('Заметки для Research и Handoff'));
  assert.equal(JSON.parse(run.stdout).fingerprint, ideaFingerprint(ideaDraft));
  assert.equal(cli([...args, '--out', path.join(root, 'no-project')]).status, 0);
  assert.equal(fs.existsSync(path.join(root, 'no-project/comment.md')), false);
}));

test('MONO-558: the record starts with the human sentence and owner lines, the machine line is folded last', () => sandbox(root => {
  write(root, 'config.json', { languages: { linear: 'Russian' } });
  write(root, 'draft.md', ideaDraft);
  const args = ['record', '--draft', path.join(root, 'draft.md'), '--config', path.join(root, 'config.json'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root)];
  const owner = 'Решение владельца: согласен с описанием, только для этого проекта.\nПоправка: уточнена цель.\n' +
    'Ведёт оркестратор: владелец принёс идею оркестратору 04.12.2026.\n';
  const out = path.join(root, 'valid');
  const run = cli([...args, '--decision', write(root, 'decision.md', owner), '--out', out]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8'), fingerprint = ideaFingerprint(ideaDraft);
  const fence = comment.match(/^(`{3,})mono-idea-snapshot$/m)[1];
  assert.equal(comment, 'Описание идеи утверждено и записано в проект. От владельца ничего не нужно.\n\n' + owner.trimEnd() +
    `\n\n${fence}mono-idea-snapshot\n${ideaDraft}\n${fence}\n\nБриф: ${briefUrl}\n\n>>> **Для агента**\n` +
    `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fingerprint} consent=start\n\`\`\`\n>>>`);
  const project = { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Idea', language: 'ru', body: fs.readFileSync(path.join(out, 'body.md'), 'utf8') };
  const records = body => ({ complete: true, comments: [{ id: 'record', createdAt: '2026-10-17T01:00:00Z', body }] });
  assert.equal(checkIdea({ mode: 'fresh', project, records: records(comment) }).code, 'pass');
  // The older order (machine line first, brief and owner line after the snapshot, without consent=start) stays valid.
  const old = legacy(comment.replace(' consent=start', ''), `\n\nБриф: ${briefUrl}\nРешение владельца: согласен с описанием.`);
  assert.ok(old.startsWith('```text\nmono-idea: approved '));
  assert.equal(checkIdea({ mode: 'fresh', project, records: records(old) }).code, 'pass');
  // A second machine line, even in the human zone, still fails closed.
  assert.equal(checkIdea({ mode: 'fresh', project, records: records(`mono-idea: approved project=${projectId} sha256=${fingerprint}\n\n` + comment) }).code, 'bad-record');
  // A session on the older record steps calls without --decision: the record has no owner lines and still verifies.
  const bare = spawnSync(process.execPath, ['scripts/idea-gate.mjs', ...args, '--out', path.join(root, 'bare')], { encoding: 'utf8' });
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  const bareComment = fs.readFileSync(path.join(root, 'bare/comment.md'), 'utf8');
  assert.ok(bareComment.startsWith(`Описание идеи утверждено и записано в проект. От владельца ничего не нужно.\n\n${fence}mono-idea-snapshot\n`));
  assert.equal(checkIdea({ mode: 'fresh', project, records: records(bareComment) }).code, 'pass');
  for (const [i, bad] of ['', 'Поправка: только поправка\n', 'Решение владельца:\n', 'Решение владельца: да\nРешение владельца: ещё\n',
    'Решение владельца: да\n```text\nx\n```\n', 'Решение владельца: да\n>>>\n', 'Решение владельца: да\nmono-idea: approved\n',
    'Решение владельца: да\nБриф: https://linear.app/x\n', 'Решение владельца: да\nВладелец: ответил «да»\n'].entries()) {
    const refused = path.join(root, `refused-${i}`);
    const result = cli([...args, '--decision', write(root, `bad-${i}.md`, bad), '--out', refused]);
    assert.equal(result.status, 1, `${JSON.stringify(bad)}: ${result.stdout}${result.stderr}`);
    assert.equal(fs.existsSync(refused), false);
  }
}));

test('MONO-558: the Idea record lead follows the Linear language; an unknown language opens in English', () => sandbox(root => {
  write(root, 'draft.md', ideaDraft);
  for (const [linear, lead] of [[undefined, 'Описание идеи'], ['Russian', 'Описание идеи'], ['English', 'The idea description'], ['German', 'The idea description']]) {
    write(root, 'config.json', linear ? { languages: { linear }, ideaGate: { headings: { what: 'Что', why: 'Зачем', outcome: 'Образ результата', unknowns: 'Неизвестные' } } } : {});
    const out = path.join(root, `out-${linear}`);
    const run = cli(['record', '--draft', path.join(root, 'draft.md'), '--config', path.join(root, 'config.json'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root), '--out', out]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
    assert.ok(comment.startsWith(lead), `${linear}: ${comment.split('\n')[0]}`);
    const project = { id: projectId, createdAt: '2026-10-17T00:00:00Z', status: 'Idea', language: 'ru', body: fs.readFileSync(path.join(out, 'body.md'), 'utf8') };
    assert.equal(checkIdea({ mode: 'fresh', project, records: { complete: true, comments: [{ id: 'r', createdAt: '2026-10-17T01:00:00Z', body: comment }] } }).code, 'pass');
  }
}));

test('MONO-983: verify and check --mode fresh --dump accept --reference-read for neighboring project cards', () => sandbox(root => {
  const draft = `## Что\n\nДополнить ${related.id} и ${second.id}.\n\n## Зачем\n\nСм. ${target.id} и ${related.id}.\n\n## Образ результата\n\nРезультат для ${related.id}.\n\n## Неизвестные\n\n1. Вопрос`;
  const s = setup(root, 'claude-code', 'Russian', draft);
  const selfLiveCard = `<project id="${projectId}" label="${s.project.name}" href="${s.project.url}" />`;
  s.project.description = s.body
    .replaceAll(related.id, relatedCard)
    .replaceAll(second.id, secondCard)
    .replaceAll(target.id, selfLiveCard);
  write(root, 'dump/project.json', s.project);

  // Without --reference-read, neighboring project cards remain unverified and fail closed as stale.
  verify(s.verify, 'stale');
  checkDump(root, 'stale');

  // With --reference-read (raw JSON and wrapped MCP text/structuredContent), both verify and check --dump pass.
  const ref1 = write(root, 'ref-1.json', related);
  const ref2Text = write(root, 'ref-2.json', { content: [{ type: 'text', text: JSON.stringify(second) }], isError: false });
  const ref2Struct = write(root, 'ref-2-struct.json', { structuredContent: second, content: [{ type: 'text', text: 'Linear' }] });
  const v = verify([...s.verify, '--reference-read', ref1, '--reference-read', ref2Text], 'pass');
  assert.equal(v.fingerprint, ideaFingerprint(draft));
  assert.deepEqual(verify([...s.verify, '--reference-read', ref1, '--reference-read', ref2Struct], 'pass'), v);
  assert.equal(checkDump(root, 'pass', ['--reference-read', ref1, '--reference-read', ref2Text]).fingerprint, v.fingerprint);

  // Self-project card alone passes without --reference-read when project.json carries id and url.
  s.project.description = s.body.replaceAll(target.id, selfLiveCard);
  write(root, 'dump/project.json', s.project);
  assert.equal(verify(s.verify, 'pass').fingerprint, v.fingerprint);
  assert.equal(checkDump(root, 'pass').fingerprint, v.fingerprint);

  // Minimal project.json (without id and url) still verifies neighboring project cards via --reference-read.
  const { id: _dropId, url: _dropUrl, ...minimalProject } = s.project;
  minimalProject.description = s.body.replaceAll(related.id, relatedCard).replaceAll(second.id, secondCard);
  write(root, 'dump/project.json', minimalProject);
  verify(s.verify, 'stale');
  assert.equal(verify([...s.verify, '--reference-read', ref1, '--reference-read', ref2Text], 'pass').fingerprint, v.fingerprint);
  assert.equal(checkDump(root, 'pass', ['--reference-read', ref1, '--reference-read', ref2Text]).fingerprint, v.fingerprint);
  write(root, 'dump/project.json', s.project);

  // Invalid, colliding, missing or MCP-error --reference-read files fail closed with reference-read-failed.
  const badFiles = [
    path.join(root, 'missing-ref.json'),
    write(root, 'err-ref.json', { isError: true, structuredContent: related }),
    write(root, 'self-uuid-ref.json', { ...related, uuid: projectId }),
    write(root, 'self-key-ref.json', { ...related, id: s.project.id }),
    write(root, 'self-url-ref.json', { ...related, url: s.project.url }),
  ];
  for (const bad of badFiles) {
    const vr = cli([...s.verify, '--reference-read', bad]);
    assert.equal(vr.status, 1, vr.stdout + vr.stderr);
    const lines = vr.stdout.trim().split('\n');
    assert.match(lines[0], /^Стоп: проверьте отдельные ответы RetrieveEntities/);
    assert.ok(!lines[0].includes('бриф'), lines[0]);
    assert.equal(JSON.parse(lines[1]).code, 'reference-read-failed');
    checkDump(root, 'reference-read-failed', ['--reference-read', bad]);
  }
  // Missing argument after --reference-read and duplicate reference reads fail with reference-read-failed.
  verify([...s.verify, '--reference-read'], 'reference-read-failed');
  verify([...s.verify, '--reference-read', ref1, '--reference-read', ref1], 'reference-read-failed');
  checkDump(root, 'reference-read-failed', ['--reference-read', ref1, '--reference-read', ref1]);
  checkDump(root, 'reference-read-failed', ['--reference-read'], null);

  // --dump still requires --mode fresh; --snapshot accepts valid --reference-read and rejects malformed ones.
  checkDump(root, 'read-failed', ['--mode', 'approved', '--reference-read', ref1], null);
  const snapOk = cli(['check', '--mode', 'fresh', '--snapshot', path.join(import.meta.dirname, 'fixtures/idea-gate/project'),
    '--config', path.join(import.meta.dirname, 'fixtures/idea-gate/project/config.json'), '--reference-read', ref1]);
  assert.equal(snapOk.status, 0, snapOk.stdout + snapOk.stderr);
  const snapBad = cli(['check', '--mode', 'fresh', '--snapshot', path.join(import.meta.dirname, 'fixtures/idea-gate/project'),
    '--config', path.join(import.meta.dirname, 'fixtures/idea-gate/project/config.json'), '--reference-read', badFiles[0]]);
  assert.equal(snapBad.status, 1);
  assert.match(snapBad.stdout.trim(), /^idea-gate: fail: reference-read-failed project=/);
}));
