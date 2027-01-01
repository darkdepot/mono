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
    assert.ok(s.comment.startsWith('Описание идеи утверждено и записано в проект.\n\nРешение владельца: '));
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
  test(`${host}: verify matches machine block and brief link despite Linear prose reformatting`, () => sandbox(root => {
    const s = setup(root, host);
    write(root, 'notes.md', 'Ссылка разведчика: https://example.com/fact\n\n');
    const recorded = cli([...s.args, '--project', projectId, '--brief', briefUrl, ...briefInputs(root, fs.readFileSync(path.join(root, 'notes.md'), 'utf8'))]);
    assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
    const comment = fs.readFileSync(path.join(root, 'comment.md'), 'utf8');
    assert.ok(!/[\r\n]$/.test(comment), 'record emits no trailing line ending');
    for (const reformatted of [
      comment + '\n\n',
      comment.replace('\n\n', '\n'),
      comment.replaceAll('\n', '\r\n'),
      comment.replace('Решение владельца:', '* Решение владельца:'),
      comment.replace(`Бриф: ${briefUrl}`, `Бриф: [${briefUrl}](${briefUrl})`),
      comment.replace(`Бриф: ${briefUrl}`, `Бриф: <${briefUrl}>`),
    ]) {
      s.pages[0].comments[0].body = reformatted;
      write(root, 'dump/comments-1.json', s.pages[0]);
      verify(s.verify, 'pass');
    }
    write(root, 'comment.md', comment);
    for (const tampered of [
      comment.replace('Бриф:', 'Другая ссылка:'),
      comment.replace(briefUrl, briefUrl + '-other'),
      comment.replace('consent=start', 'consent=defer'),
      comment.replace(s.draft, s.draft + '\nПодмена'),
    ]) {
      s.pages[0].comments[0].body = tampered;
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
    assert.ok(s.comment.startsWith('The idea description is approved and recorded in the project.\n\n'));
    // An unrelated later record with another fingerprint never stands in for the expected one;
    // prose-only edits outside the machine block keep passing.
    single.comments[1].body = noNotes;
    single.comments[0].body = 'Unrelated comment';
    write(root, 'dump/comments-1.json', single);
    assert.equal(verify(s.verify, 'pass').recordId, single.comments[1].id);
    single.comments[1].body = noNotes + '\nnotes reformatted';
    write(root, 'dump/comments-1.json', single);
    assert.equal(verify(s.verify, 'pass').recordId, single.comments[1].id);
    single.comments[1].body = noNotes.replace(/sha256=[a-f0-9]{64}/, 'sha256=' + '0'.repeat(64));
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

for (const [host, manifestHash] of [['claude-code', '01c8fc4b6542cafcc6d5262ac8f5cd14d953210922f254969a5ab62c4fc6746a'], ['codex', '997606c7cf26bf2c28e143d8a32fd3c998e5dfe70622238d980ff2140540ff4a']]) {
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
const relatedCard = '<project id="' + otherId + '" label="Соседний проект" href="' + related.url + '" />';
const second = { id: 'P-TEST-23', uuid: '22222222-2222-2222-2222-222222222222', url: related.url + '-second' };
const secondCard = relatedCard.replace(otherId, second.uuid).replace(related.url, second.url);
const projectPayload = { uuid: projectId, status: { name: 'Idea' } };
const projectBlock = { type: 'text', text: JSON.stringify(projectPayload) };
const archive = '## Отброшено\n\n````text\nСтарый текст.\n' + briefMarker.replace(projectId, otherId) + '\n````';
const storedBrief = archive + '\n\n' + briefMarker;

test('MONO-1126: record checks only brief machine block and binding without prose diff or --reference-read', () => sandbox(root => {
  const draft = 'См. ' + related.id + ' и `src/a.js`';
  const stored = '* См. ' + relatedCard + ' и переформатированный текст\n\n```mono-brief\n{\n\t"project" : "' + projectId + '"\n}\n```\n \n';
  const run = cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', root,
    '--config', write(root, 'config.json', {}), '--project', projectId, '--brief', briefUrl,
    ...briefInputs(root, draft, stored)]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).fingerprint, ideaFingerprint(ideaDraft));
  assert.ok(fs.existsSync(path.join(root, 'comment.md')));
}));

test('MONO-1126 r1-1: verify passes with latest record id when A -> B -> A repeat has new decision text', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const draftB = s.draft.replace('## Что\n', '## Что\nДругая формулировка.\n');
  const recB = cli(['record', '--draft', write(root, 'draft-b.md', draftB), '--out', path.join(root, 'out-b'),
    '--config', path.join(root, 'config.json'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root)]);
  assert.equal(recB.status, 0, recB.stdout + recB.stderr);
  const commentA1 = s.comment;
  const commentB = fs.readFileSync(path.join(root, 'out-b/comment.md'), 'utf8');
  const commentA2 = s.comment.replace('Решение владельца: согласен с описанием идеи.', 'Решение владельца: вернулись к первому варианту.');
  write(root, 'comment.md', commentA2);
  const base = s.pages[0].comments[0];
  const single = {
    comments: [
      { ...base, id: 'c-a2', createdAt: '2026-10-19T12:00:00.000Z', updatedAt: '2026-10-19T12:00:00.000Z', body: commentA2 },
      { ...base, id: 'c-b', createdAt: '2026-10-18T12:00:00.000Z', updatedAt: '2026-10-18T12:00:00.000Z', body: commentB },
      { ...base, id: 'c-a1', createdAt: '2026-10-17T12:00:00.000Z', updatedAt: '2026-10-17T12:00:00.000Z', body: commentA1 },
    ],
    hasNextPage: false,
  };
  write(root, 'dump/comments-1.json', single);
  for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
  assert.equal(verify(s.verify, 'pass').recordId, 'c-a2');
}));

test('MONO-1126 r1-2: verify fails with no-record when new A failed to save and newer B sits above old A', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const draftB = s.draft.replace('## Что\n', '## Что\nДругая формулировка.\n');
  const recB = cli(['record', '--draft', write(root, 'draft-b.md', draftB), '--out', path.join(root, 'out-b'),
    '--config', path.join(root, 'config.json'), '--project', projectId, '--brief', briefUrl, ...briefInputs(root)]);
  assert.equal(recB.status, 0, recB.stdout + recB.stderr);
  const commentB = fs.readFileSync(path.join(root, 'out-b/comment.md'), 'utf8');
  const base = s.pages[0].comments[0];
  const single = {
    comments: [
      { ...base, id: 'c-b', createdAt: '2026-10-18T12:00:00.000Z', updatedAt: '2026-10-18T12:00:00.000Z', body: commentB },
      { ...base, id: 'c-a1', createdAt: '2026-10-17T12:00:00.000Z', updatedAt: '2026-10-17T12:00:00.000Z', body: s.comment },
    ],
    hasNextPage: false,
  };
  write(root, 'dump/comments-1.json', single);
  for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
  verify(s.verify, 'no-record');
}));

test('MONO-1126 r1-3: verify compares Markdown link destination of brief URL and rejects spoofed label', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const otherUrl = briefUrl + '-spoofed';
  for (const valid of [
    s.comment.replace(`Бриф: ${briefUrl}`, `Бриф: <${briefUrl}>`),
    s.comment.replace(`Бриф: ${briefUrl}`, `Бриф: [${briefUrl}](${briefUrl})`),
    s.comment.replace(`Бриф: ${briefUrl}`, `Бриф: [${briefUrl}](<${briefUrl}>)`),
  ]) {
    s.pages[0].comments[0].body = valid;
    write(root, 'dump/comments-1.json', s.pages[0]);
    verify(s.verify, 'pass');
  }
  for (const spoofed of [
    s.comment.replace(`Бриф: ${briefUrl}`, `Бриф: [${briefUrl}](${otherUrl})`),
    s.comment.replace(`Бриф: ${briefUrl}`, `Бриф: [${briefUrl}](<${otherUrl}>)`),
  ]) {
    s.pages[0].comments[0].body = spoofed;
    write(root, 'dump/comments-1.json', s.pages[0]);
    verify(s.verify, 'no-record');
  }
}));

test('MONO-1126 r2-1: verify skips newer comments merely mentioning mono-idea marker', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const base = s.pages[0].comments[0];
  const single = {
    comments: [
      { ...base, id: 'c-code', createdAt: '2026-10-19T12:00:00.000Z', updatedAt: '2026-10-19T12:00:00.000Z', body: 'Пример:\n```text\nmono-idea: что это за маркер?\n```' },
      { ...base, id: 'c-ask', createdAt: '2026-10-18T12:00:00.000Z', updatedAt: '2026-10-18T12:00:00.000Z', body: 'mono-idea: что это за маркер?' },
      { ...base, id: 'c-ok', createdAt: '2026-10-17T12:00:00.000Z', updatedAt: '2026-10-17T12:00:00.000Z', body: s.comment },
    ],
    hasNextPage: false,
  };
  write(root, 'dump/comments-1.json', single);
  for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
  assert.equal(verify(s.verify, 'pass').recordId, 'c-ok');
}));

test('MONO-1126 r2-2: verify keeps no-record when a newer approval record is damaged', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const base = s.pages[0].comments[0];
  const damaged = s.comment.replace(s.draft, s.draft + '\nОбрезано');
  const single = {
    comments: [
      { ...base, id: 'c-bad', createdAt: '2026-10-18T12:00:00.000Z', updatedAt: '2026-10-18T12:00:00.000Z', body: damaged },
      { ...base, id: 'c-old', createdAt: '2026-10-17T12:00:00.000Z', updatedAt: '2026-10-17T12:00:00.000Z', body: s.comment },
    ],
    hasNextPage: false,
  };
  write(root, 'dump/comments-1.json', single);
  for (const n of [2, 3]) for (const suffix of ['.json', '.request.json']) fs.unlinkSync(path.join(root, `dump/comments-${n}${suffix}`));
  verify(s.verify, 'no-record');
}));

test('MONO-931: a returning project accepts archives, nested examples and a multiline final binding', () => sandbox(root => {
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
  ['truncated document', 'brief-truncated', { content: '… (truncated, use `RetrieveEntities` for full description)' }],
  ['empty document', 'brief-empty', { content: '' }],
  ['marker-only document', 'brief-empty', { content: briefMarker }],
  ['missing binding block', 'brief-block-invalid', { content: archive }],
  ['foreign binding block', 'brief-block-project', { content: archive + '\n' + briefMarker.replace(projectId, otherId) }],
  ['nonterminal binding', 'brief-block-invalid', { content: storedBrief + '\nЕщё' }],
  ['text after binding whitespace', 'brief-block-invalid', { content: storedBrief + '\n\u00a0\nЕщё\n\u00a0' }],
  ['duplicate binding', 'brief-block-invalid', { content: storedBrief + '\n' + briefMarker }],
  ['escaped key', 'brief-block-invalid', { content: storedBrief.replaceAll('"project"', '"\\u0070roject"') }],
  ['duplicate JSON key', 'brief-block-invalid', { content: storedBrief.replaceAll('{"project"', '{"project":"x","project"') }],
  ['unbound document', 'brief-unbound', { doc: { project: null } }],
  ['foreign document', 'brief-other-project', { doc: { project: { id: otherId } } }],
  ['conflicting document bindings', 'brief-other-project', { doc: { projectId: otherId } }],
  ['different URL', 'brief-url-mismatch', { doc: { url: briefUrl + '-other' } }],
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
  assert.equal(comment, 'Описание идеи утверждено и записано в проект.\n\n' + owner.trimEnd() +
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
  assert.ok(bareComment.startsWith(`Описание идеи утверждено и записано в проект.\n\n${fence}mono-idea-snapshot\n`));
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

test('MONO-958: a standalone thread records and checks consent and start without product settings, ~/.mono or the default temp folder', () => sandbox(root => {
  const home = path.dirname(write(root, 'home/.keep', ''));
  const work = path.join(root, 'custom work', 'mono-idea', 'idea');
  const env = { ...process.env, HOME: home, TMPDIR: path.join(root, 'custom work') };
  delete env.MONO_HOME;
  const settings = ['--config', path.join(root, 'product/.agents/mono.config.json')];
  const run = args => spawnSync(process.execPath, [script, ...args, ...settings], { cwd: root, env, encoding: 'utf8' });
  const passed = result => { assert.equal(result.status, 0, result.stdout + result.stderr); return result; };
  passed(run(['record', '--draft', write(work, 'shown.md', ideaDraft), '--brief-draft', write(work, 'brief.md', 'Текст брифа'), '--out', work]));
  passed(run(['record', '--project', projectId, '--draft', write(work, 'approved.md', ideaDraft), '--brief', briefUrl,
    '--brief-read', write(work, 'brief-read.json', { project: { id: projectId }, url: briefUrl, content: 'Текст брифа\n\n' + briefMarker }),
    '--project-read', write(work, 'project-read.json', target), '--brief-draft', path.join(work, 'brief.md'),
    '--decision', write(work, 'decision.md', 'Решение владельца: утверждаю.\nВедёт оркестратор.\n'), '--out', work]));
  const comment = fs.readFileSync(path.join(work, 'comment.md'), 'utf8');
  assert.match(comment, new RegExp(`mono-idea: approved project=${projectId} sha256=[a-f0-9]{64} consent=start`));
  const project = { ...json(new URL('./fixtures/idea-gate/probe/codex/project.json', import.meta.url)),
    createdAt: '2026-12-26T01:00:00.000Z', description: fs.readFileSync(path.join(work, 'body.md'), 'utf8') };
  const consent = { id: 'idea-consent', createdAt: '2026-12-26T01:05:00.000Z', updatedAt: '2026-12-26T01:05:00.000Z', body: comment };
  write(work, 'linear/project.json', project);
  write(work, 'linear/comments-1.json', { comments: [consent], hasNextPage: false });
  write(work, 'linear/comments-1.request.json', {});
  const verified = passed(run(['verify', '--project', projectId, '--dump', path.join(work, 'linear'), '--expect', path.join(work, 'comment.md')]));
  assert.equal(JSON.parse(verified.stdout.trim().split('\n')[1]).recordId, consent.id);
  assert.match(passed(run(['check', '--mode', 'fresh', '--dump', path.join(work, 'linear')])).stdout, /^idea-gate: pass: pass /);
  const start = ['Старт работ записан: можно начинать по порядку MONO-901, MONO-902. От владельца ничего не нужно.', '',
    `По согласию на идею: ${consent.id}.`, '', '>>> **Для агента**', '```text',
    `mono-package: start project=${projectId} mode=short issues=T1:MONO-901,T2:MONO-902 by=idea idea=${consent.id}`,
    'approval_status=approved', '```', '>>>'].join('\n');
  const startComment = { id: 'package-start', createdAt: '2026-12-26T01:20:00.000Z', body: start };
  const snapshot = path.join(work, 'snapshot');
  write(snapshot, 'idea/project.json', { id: projectId, createdAt: project.createdAt, status: 'Ready', body: project.description, language: 'ru' });
  write(snapshot, 'idea/idea-records.json', { complete: true, comments: [consent, startComment] });
  write(snapshot, 'approval.json', { commentId: startComment.id, createdAt: startComment.createdAt, bodySha256: crypto.createHash('sha256').update(start).digest('hex') });
  write(snapshot, 'approval.md', start);
  write(snapshot, 'issue-context.json', { issueKey: 'MONO-902', projectId });
  const approved = passed(run(['check', '--mode', 'approved', '--snapshot', snapshot]));
  assert.equal(JSON.parse(approved.stdout.trim().split('\n')[1]).recordId, consent.id);
  assert.deepEqual(fs.readdirSync(home), ['.keep']);
}));

test('MONO-958: product settings come from either name; pack defaults apply only without an installed pack and without both files', () => sandbox(root => {
  const repo = path.join(root, 'product'), settings = path.join(repo, '.agents/mono.config.json');
  const bare = path.join(root, 'bare-home'), installed = path.join(root, 'mac-home');
  fs.mkdirSync(bare);
  write(installed, '.mono/product-catalogs.json', { version: 1, catalogs: [path.join(root, 'products')] });
  const english = ideaDraft.replace('## Что', '## What').replace('## Зачем', '## Why').replace('## Образ результата', '## Target outcome').replace('## Неизвестные', '## Unknowns');
  const record = (draft, home) => {
    const env = { ...process.env, HOME: home }; delete env.MONO_HOME;
    return spawnSync(process.execPath, [script, 'record', '--draft', write(root, 'draft.md', draft), '--config', settings, '--out', path.join(root, 'out')], { cwd: root, env, encoding: 'utf8' });
  };
  assert.equal(record(ideaDraft, bare).status, 0);
  assert.equal(record(english, bare).status, 1);
  const mac = record(ideaDraft, installed);
  assert.equal(mac.status, 1);
  assert.match(mac.stdout, /"code":"read-failed"/);
  for (const name of ['mono-workflow.config.json', 'mono.config.json']) {
    write(repo, `.agents/${name}`, { languages: { linear: 'English' } });
    for (const home of [bare, installed]) {
      const result = record(english, home);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(fs.readFileSync(path.join(root, 'out/body.md'), 'utf8'), /^## What/m);
      assert.equal(record(ideaDraft, home).status, 1);
    }
    fs.rmSync(path.join(repo, `.agents/${name}`));
  }
  assert.equal(cli(['record', '--draft', write(root, 'draft.md', ideaDraft), '--out', path.join(root, 'out')]).status, 1);
}));

test('MONO-1433: record without --brief omits brief line, passes verify and start, and rejects brief-link drift', () => sandbox(root => {
  const s = setup(root, 'claude-code');
  const out = path.join(root, 'no-brief');
  const baseArgs = ['record', '--draft', path.join(root, 'draft.md'), '--project', projectId, '--config', path.join(root, 'config.json'), '--out', out];
  const recorded = cli(baseArgs);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
  const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
  assert.ok(!/^Бриф:/m.test(comment), 'comment without --brief omits Brief line');
  assert.ok(comment.includes(`\n\`\`\`\n\n>>> **Для агента**\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(s.draft)} consent=start\n\`\`\`\n>>>`));

  // Optional --project-read still validates when passed without --brief; partial brief flags without --brief fail closed.
  const withProjectRead = cli([...baseArgs.slice(0, -1), path.join(root, 'with-proj'), '--project-read', write(root, 'proj-ok.json', target)]);
  assert.equal(withProjectRead.status, 0, withProjectRead.stdout + withProjectRead.stderr);
  const badProjectRead = cli([...baseArgs.slice(0, -1), path.join(root, 'bad-proj'), '--project-read', write(root, 'proj-bad.json', { uuid: otherId, status: { name: 'Idea' } })]);
  assert.equal(badProjectRead.status, 1);
  assert.equal(JSON.parse(badProjectRead.stdout.trim().split('\n')[1]).code, 'project-read-mismatch');
  assert.equal(cli([...baseArgs.slice(0, -1), path.join(root, 'orphan-draft'), '--brief-draft', write(root, 'orphan.md', 'Текст')]).status, 1);
  assert.equal(cli([...baseArgs.slice(0, -1), path.join(root, 'orphan-read'), '--brief-read', write(root, 'orphan.json', { project: { id: projectId }, url: briefUrl, content: 'Текст\n\n' + briefMarker })]).status, 1);

  // verify accepts no-brief record, and rejects a published comment where a brief link appears or disappears.
  s.project.description = body;
  write(root, 'dump/project.json', s.project);
  s.pages[0].comments[0].body = comment;
  write(root, 'dump/comments-1.json', s.pages[0]);
  const verifyNoBrief = ['verify', '--project', projectId, '--dump', path.join(root, 'dump'), '--expect', path.join(out, 'comment.md'), '--config', path.join(root, 'config.json')];
  const verified = verify(verifyNoBrief, 'pass');
  assert.equal(verified.recordId, s.pages[0].comments[0].id);
  assert.equal(checkDump(root, 'pass').recordId, verified.recordId);

  s.pages[0].comments[0].body = comment.replace('\n\n>>> **Для агента**', `\n\nБриф: ${briefUrl}\n\n>>> **Для агента**`);
  write(root, 'dump/comments-1.json', s.pages[0]);
  verify(verifyNoBrief, 'no-record');

  // Expected WITH brief, published WITHOUT brief -> verify fails with no-record.
  s.pages[0].comments[0].body = comment;
  write(root, 'dump/comments-1.json', s.pages[0]);
  verify(s.verify, 'no-record');

  // First task start (check --mode approved) passes for both mode=short by=idea and direct mono-idea consent=start.
  const ideaComment = { id: 'idea-nb', createdAt: '2026-12-26T01:05:00.000Z', body: comment };
  const start = `Старт короткого пакета.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901,T2:MONO-902 by=idea idea=idea-nb\napproval_status=approved\n\`\`\``;
  const startComment = { id: 'start-nb', createdAt: '2026-12-26T01:10:00.000Z', body: start };
  for (const [name, comments, approval] of [
    ['short-start', [ideaComment, startComment], startComment],
    ['direct-idea', [ideaComment], ideaComment],
  ]) {
    const snap = path.join(root, `snap-${name}`);
    write(snap, 'idea/project.json', { id: projectId, createdAt: '2026-12-26T01:00:00.000Z', status: 'Ready', body, language: 'ru' });
    write(snap, 'idea/idea-records.json', { complete: true, comments });
    write(snap, 'approval.md', approval.body);
    write(snap, 'approval.json', { commentId: approval.id, createdAt: approval.createdAt, bodySha256: crypto.createHash('sha256').update(approval.body).digest('hex') });
    write(snap, 'issue-context.json', { issueKey: 'MONO-901', projectId });
    const res = cli(['check', '--mode', 'approved', '--snapshot', snap, '--config', path.join(root, 'config.json')]);
    assert.equal(res.status, 0, `${name}: ${res.stdout}${res.stderr}`);
    assert.equal(JSON.parse(res.stdout.trim().split('\n')[1]).recordId, ideaComment.id);
  }
}));

test('MONO-1441: record and verify support 5-section drafts without unknowns, single scope section, clarify line outside snapshot, custom 4 headings, and scope stale checks', () => sandbox(root => {
  for (const [linear, lang, h] of [
    ['Russian', 'ru', { what: 'Что', why: 'Зачем', outcome: 'Образ результата', inScope: 'Что входит', outOfScope: 'Что не входит', unknowns: 'Неизвестные' }],
    ['English', 'en', { what: 'What', why: 'Why', outcome: 'Target outcome', inScope: 'In scope', outOfScope: 'Out of scope', unknowns: 'Unknowns' }],
  ]) {
    const sub = path.join(root, lang);
    const fiveDraft = `## ${h.what}\n\nСуть\n\n## ${h.why}\n\nПричина\n\n## ${h.outcome}\n\nИтог\n\n## ${h.inScope}\n\n* Входит\n\n## ${h.outOfScope}\n\n* Не входит`;
    const cfg = write(sub, 'config.json', { languages: { linear } });
    const decision = write(sub, 'decision.md', 'Решение владельца: утверждено.\nВедёт оркестратор.\n**До начала работы выясню:** когда обновятся машины. От этого зависит день запуска.\n');
    const out = path.join(sub, 'out');
    const rec = cli(['record', '--draft', write(sub, 'draft.md', fiveDraft), '--project', projectId, '--decision', decision, '--config', cfg, '--out', out]);
    assert.equal(rec.status, 0, `${lang}: ${rec.stdout}${rec.stderr}`);
    const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
    const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
    assert.deepEqual(body.match(/^## .+$/gm), [`## ${h.what}`, `## ${h.why}`, `## ${h.outcome}`, `## ${h.inScope}`, `## ${h.outOfScope}`]);
    assert.ok(comment.includes('**До начала работы выясню:** когда обновятся машины. От этого зависит день запуска.'));

    const dump = path.join(sub, 'dump');
    const proj = { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, description: 'Короткая фраза о пользе проекта.', content: body, trashed: false }] };
    write(dump, 'project.json', proj);
    write(dump, 'comments-1.request.json', {});
    write(dump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c1', createdAt: '2026-12-31T01:00:00Z', body: comment }] }] });
    const verArgs = ['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg];
    verify(verArgs, 'pass');

    // Editing or removing a scope section from the project body gives stale ("Нужно новое утверждение").
    write(dump, 'project.json', { entities: [{ ...proj.entities[0], content: body.replace('* Входит', '* Другое') }] });
    verify(verArgs, 'stale');
    write(dump, 'project.json', { entities: [{ ...proj.entities[0], content: body.split(`\n\n## ${h.outOfScope}`)[0] + '\n' }] });
    verify(verArgs, 'stale');
    write(dump, 'project.json', proj);

    // Only one of the two scope sections is accepted; 6-section draft keeps unknowns out of body.md.
    const oneScope = `## ${h.what}\n\nСуть\n\n## ${h.why}\n\nПричина\n\n## ${h.outcome}\n\nИтог\n\n## ${h.inScope}\n\n* Одно`;
    assert.equal(cli(['record', '--draft', write(sub, 'one.md', oneScope), '--config', cfg, '--out', path.join(sub, 'out-one')]).status, 0);
    const sixDraft = `${fiveDraft}\n\n## ${h.unknowns}\n\n1. Вопрос`;
    assert.equal(cli(['record', '--draft', write(sub, 'six.md', sixDraft), '--config', cfg, '--out', path.join(sub, 'out-six')]).status, 0);
    assert.ok(!fs.readFileSync(path.join(sub, 'out-six/body.md'), 'utf8').includes(`## ${h.unknowns}`));

    // Duplicate scope heading and unrecognized ## heading are rejected before writing.
    for (const [name, bad, code] of [
      ['dup', `${fiveDraft}\n\n## ${h.inScope}\n\nПовтор`, 'duplicate-heading'],
      ['extra', `${fiveDraft}\n\n## Extra\n\nЛишнее`, 'unsupported-format'],
    ]) {
      const badOut = path.join(sub, `bad-${name}`);
      const res = cli(['record', '--draft', write(sub, `bad-${name}.md`, bad), '--config', cfg, '--out', badOut]);
      assert.equal(res.status, 1, `${lang}/${name}`);
      assert.equal(JSON.parse(res.stdout.trim().split('\n')[1]).code, code);
      assert.equal(fs.existsSync(path.join(badOut, 'body.md')), false);
    }

    // Custom 4 ideaGate.headings works in both old 4-section and new 5-section forms.
    const customCfg = write(sub, 'custom.json', { languages: { linear }, ideaGate: { headings: { what: 'A', why: 'B', outcome: 'C', unknowns: 'D' } } });
    const customNew = `## A\n\nOne\n\n## B\n\nTwo\n\n## C\n\nThree\n\n## ${h.inScope}\n\n* In\n\n## ${h.outOfScope}\n\n* Out`;
    const customOut = path.join(sub, 'out-custom');
    const customRec = cli(['record', '--draft', write(sub, 'custom-new.md', customNew), '--project', projectId, '--decision', decision, '--config', customCfg, '--out', customOut]);
    assert.equal(customRec.status, 0, `${lang}/custom: ${customRec.stdout}${customRec.stderr}`);
    const customDump = path.join(sub, 'dump-custom');
    write(customDump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: fs.readFileSync(path.join(customOut, 'body.md'), 'utf8'), trashed: false }] });
    write(customDump, 'comments-1.request.json', {});
    write(customDump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c2', createdAt: '2026-12-31T01:00:00Z', body: fs.readFileSync(path.join(customOut, 'comment.md'), 'utf8') }] }] });
    verify(['verify', '--project', projectId, '--dump', customDump, '--expect', path.join(customOut, 'comment.md'), '--config', customCfg], 'pass');
  }
}));

test('MONO-1452: record omits "nothing is needed from the owner" from the lead when decision has questions, and legacy records keep passing', () => sandbox(root => {
  const cases = [
    ['Russian', 'ru', '## Что\n\nСуть\n\n## Зачем\n\nПричина\n\n## Образ результата\n\nИтог\n\n## Что входит\n\n* Входит\n\n## Что не входит\n\n* Не входит',
      '## Неизвестные',
      'Описание идеи утверждено и записано в проект.',
      'Описание идеи утверждено и записано в проект. От владельца ничего не нужно.',
      [
        'Решение владельца: утверждено.\nВедёт оркестратор.\n**До начала работы выясню:** когда обновятся машины. От этого зависит день запуска.\n',
        'Решение владельца: утверждено.\nВедёт владелец.\nДо начала работы выясню: нужен ли экспорт. От этого зависит объём.\n',
        'Решение владельца: утверждено.\nВедёт владелец.\nКакой предел выбрать для первого запуска?\n',
        'Решение владельца: утверждено.\nВедёт владелец.\nИспользовать https://example.org/manual?\n',
      ],
      [
        'Решение владельца: утверждено.\nВедёт оркестратор.\n',
        'Решение владельца: на вопрос «Нужен экспорт?» ответил отказом.\nВедёт оркестратор.\n',
        'Решение владельца: утверждено.\nПоправка: проверить a?.b.\nВедёт оркестратор.\n',
        'Решение владельца: утверждено.\nВедёт оркестратор. Проверить a?.b.\n',
        'Решение владельца: утверждено.\nВедёт оркестратор.\n**До начала работы выясню:**   \n',
        'Решение владельца: утверждено по заметке https://example.test/doc?v=1.\nВедёт оркестратор.\n',
      ]],
    ['English', 'en', '## What\n\nCore\n\n## Why\n\nReason\n\n## Target outcome\n\nOutcome\n\n## In scope\n\n* Included\n\n## Out of scope\n\n* Excluded',
      '## Unknowns',
      'The idea description is approved and recorded in the project.',
      'The idea description is approved and recorded in the project. Nothing is needed from the owner.',
      [
        'Решение владельца: approved.\nВедёт оркестратор.\n**Before starting I\'ll clarify:** rollout timing. This determines the launch window.\n',
        'Решение владельца: approved.\nВедёт владелец.\n**Questions for the owner:** confirm the limit.\n',
        'Решение владельца: approved.\nВедёт владелец.\nUse https://example.org/manual?\n',
        'Решение владельца: approved.\nВедёт владелец.\nWhich limit should apply first?\n',
      ],
      [
        'Решение владельца: approved.\nВедёт оркестратор.\n',
        'Решение владельца: declined the "Need export?" question.\nВедёт оркестратор.\n',
        'Решение владельца: approved.\nВедёт оркестратор.\n**Questions:**   \n',
      ]],
  ];

  for (const [linear, lang, draftText, unknownsHeading, shortLead, plainLead, withQuestions, withoutQuestions] of cases) {
    const sub = path.join(root, lang);
    const cfg = write(sub, 'config.json', { languages: { linear } });
    const draftFile = write(sub, 'draft.md', draftText);

    for (const [i, dec] of withQuestions.entries()) {
      const out = path.join(sub, `q-${i}`);
      const rec = cli(['record', '--draft', draftFile, '--project', projectId, '--decision', write(sub, `q-${i}.md`, dec), '--config', cfg, '--out', out]);
      assert.equal(rec.status, 0, `${lang}/q-${i}: ${rec.stdout}${rec.stderr}`);
      const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
      assert.equal(comment.split('\n')[0], shortLead, `${lang}/q-${i}`);

      if (i === 0) {
        const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
        const legacyComment = comment.replace(shortLead, plainLead);
        assert.notEqual(legacyComment, comment);
        const dump = path.join(sub, 'dump-legacy');
        write(dump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: body, trashed: false }] });
        write(dump, 'comments-1.request.json', {});
        write(dump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c-old', createdAt: '2026-12-31T01:00:00Z', body: legacyComment }] }] });
        verify(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg], 'pass');
        verify(['verify', '--project', projectId, '--dump', dump, '--expect', write(sub, 'legacy-expect.md', legacyComment), '--config', cfg], 'pass');
        const chk = cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]);
        assert.equal(chk.status, 0, `${lang}/legacy-check: ${chk.stdout}${chk.stderr}`);
        assert.match(chk.stdout, /^idea-gate: pass: pass /);
      }
    }

    for (const [i, dec] of withoutQuestions.entries()) {
      const out = path.join(sub, `plain-${i}`);
      const rec = cli(['record', '--draft', draftFile, '--project', projectId, '--decision', write(sub, `plain-${i}.md`, dec), '--config', cfg, '--out', out]);
      assert.equal(rec.status, 0, `${lang}/plain-${i}: ${rec.stdout}${rec.stderr}`);
      const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
      assert.equal(comment.split('\n')[0], plainLead, `${lang}/plain-${i}`);
    }

    // Legacy draft with non-empty Unknowns section omits the phrase even without questions in decision.md;
    // empty Unknowns section keeps it.
    const plainDec = write(sub, 'plain-dec.md', withoutQuestions[0]);
    const legacyWithUnknowns = write(sub, 'legacy-u.md', `${draftText}\n\n${unknownsHeading}\n\n1. Open item\n`);
    const outLegacyU = path.join(sub, 'out-legacy-u');
    const recLegacyU = cli(['record', '--draft', legacyWithUnknowns, '--project', projectId, '--decision', plainDec, '--config', cfg, '--out', outLegacyU]);
    assert.equal(recLegacyU.status, 0, `${lang}/legacy-u: ${recLegacyU.stdout}${recLegacyU.stderr}`);
    assert.equal(fs.readFileSync(path.join(outLegacyU, 'comment.md'), 'utf8').split('\n')[0], shortLead, `${lang}/legacy-u`);

    const legacyEmptyUnknowns = write(sub, 'legacy-empty-u.md', `${draftText}\n\n${unknownsHeading}\n\n   \n`);
    const outLegacyEmpty = path.join(sub, 'out-legacy-empty');
    const recLegacyEmpty = cli(['record', '--draft', legacyEmptyUnknowns, '--project', projectId, '--decision', plainDec, '--config', cfg, '--out', outLegacyEmpty]);
    assert.equal(recLegacyEmpty.status, 0, `${lang}/legacy-empty: ${recLegacyEmpty.stdout}${recLegacyEmpty.stderr}`);
    assert.equal(fs.readFileSync(path.join(outLegacyEmpty, 'comment.md'), 'utf8').split('\n')[0], plainLead, `${lang}/legacy-empty`);
  }
}));

test('MONO-1444: record, verify and check accept both new 5-section product briefs and legacy briefs in one save', () => sandbox(root => {
  const draftText = '## Что\n\nОбщий чек-лист снаряжения для выезда.\n\n## Зачем\n\nСписок теряется в чате.\n\n## Образ результата\n\nОткрыл ссылку и отметил свои вещи.\n\n## Что входит\n\n* Список вещей с закреплением по имени\n\n## Что не входит\n\n* Учёт расходов';
  const cfg = write(root, 'config.json', { languages: { linear: 'Russian' } });
  const draftFile = write(root, 'draft.md', draftText);
  const decision = write(root, 'decision.md', 'Решение владельца: утверждаю.\nВедёт оркестратор.\n');
  const briefs = [
    ['new-5-section-partial', [
      '## Контекст и примеры',
      'На выезде список снаряжения потерялся в чате.',
      '',
      '## Позиция владельца и ориентиры',
      'Простая страница по ссылке без паролей.',
      '',
      '## Риски и скользкие места',
      'Два участника могут одновременно отметить одну вещь.',
    ].join('\n')],
    ['legacy-sections', [
      '## Суть сейчас',
      'Общий список снаряжения.',
      '',
      '## Как это видит владелец',
      '05.11.2026, Idea: без паролей.',
      '',
      '## Решения и повороты',
      '05.11.2026, Idea: выбрали простую ссылку, https://linear.app/monotest/project/demo#comment-11111111-1111-4111-8111-111111111111',
      '',
      '## Что знаем',
      '05.11.2026, Idea: карточка выезда уже есть.',
      '',
      '## Отброшено',
      '05.11.2026, Idea: личный кабинет не берём.',
    ].join('\n')],
  ];

  for (const [label, briefBody] of briefs) {
    const sub = path.join(root, label);
    const out = path.join(sub, 'out');
    const stored = `${briefBody}\n\n${briefMarker}`;
    const projRead = write(sub, 'project-read.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: draftText, trashed: false }] });
    const briefRead = write(sub, 'brief-read.json', { entities: [{ id: '22222222-2222-4222-8222-222222222222', entityName: 'Document', title: 'Бриф: Выезды', body: stored, url: briefUrl, workspaceLevel: false, parent: { type: 'Project', id: projectId }, trashed: false }] });
    const rec = cli(['record', '--draft', draftFile, '--project', projectId, '--brief', briefUrl,
      '--brief-draft', write(sub, 'brief.md', briefBody), '--brief-read', briefRead, '--project-read', projRead,
      '--decision', decision, '--config', cfg, '--out', out]);
    assert.equal(rec.status, 0, `${label}: ${rec.stdout}${rec.stderr}`);
    const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
    const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
    assert.ok(comment.includes(`\n\nБриф: ${briefUrl}\n\n>>> **Для агента**\n`), label);

    const dump = path.join(sub, 'dump');
    write(dump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: body, trashed: false }] });
    write(dump, 'comments-1.request.json', {});
    write(dump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: `c-${label}`, createdAt: '2026-12-31T01:00:00Z', body: comment }] }] });
    verify(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg], 'pass');
    const chk = cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]);
    assert.equal(chk.status, 0, `${label}/check: ${chk.stdout}${chk.stderr}`);
    assert.match(chk.stdout, /^idea-gate: pass: pass /);
  }
}));

test('MONO-1469: link angle brackets pass freshness without changing fingerprints, and --consent defer omits nothing-needed lead', () => sandbox(root => {
  const draft = [
    '## Что',
    '',
    'Сделать [справочник](https://example.test/docs) и [`код`](https://example.test/code).',
    'В коде `[x](https://example.test/inline)` остаётся буквальным.',
    '',
    '```markdown',
    '[y](https://example.test/fenced)',
    '```',
    '',
    '## Зачем',
    '',
    'Повторное согласие тратит время.',
    '',
    '## Образ результата',
    '',
    'Проверка проходит с первого раза.',
    '',
    '## Что входит',
    '',
    '* Ссылка [пример](https://example.test/item)',
    '',
    '## Что не входит',
    '',
    '* Изменение старых отпечатков',
  ].join('\n');
  // Legacy fingerprint on the exact text must stay identical (angle brackets stay unstripped in fingerprint).
  const expectedFp = crypto.createHash('sha256').update(draft, 'utf8').digest('hex');
  assert.equal(ideaFingerprint(draft, 'ru'), expectedFp);
  assert.notEqual(ideaFingerprint(draft.replace('(https://example.test/docs)', '(<https://example.test/docs>)'), 'ru'), expectedFp);

  const cfg = write(root, 'config.json', { languages: { linear: 'Russian' } });
  const draftFile = write(root, 'draft.md', draft);
  const dec = write(root, 'dec.md', 'Решение владельца: да.\nВедёт оркестратор.\n');
  const out = path.join(root, 'out-links');
  const rec = cli(['record', '--draft', draftFile, '--project', projectId, '--decision', dec, '--config', cfg, '--out', out]);
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
  const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');

  const dump = path.join(root, 'dump-links');
  const angleBody = body
    .replace('(https://example.test/docs)', '(<https://example.test/docs>)')
    .replace('(https://example.test/code)', '(<https://example.test/code>)')
    .replace('(https://example.test/item)', '(<https://example.test/item>)');
  const writeDump = content => {
    write(dump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content, trashed: false }] });
    write(dump, 'comments-1.request.json', {});
    write(dump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c1', createdAt: '2026-12-31T01:00:00Z', body: comment }] }] });
  };
  writeDump(angleBody);
  verify(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg], 'pass');
  assert.equal(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]).status, 0);

  // Real changes to link text, link URL, inline backticks, fenced code, or non-simple/non-link forms must still be stale.
  for (const [label, mutated] of [
    ['link-text', angleBody.replace('[справочник](<https://example.test/docs>)', '[другое](<https://example.test/docs>)')],
    ['link-url', angleBody.replace('[справочник](<https://example.test/docs>)', '[справочник](<https://example.test/other>)')],
    ['inline-code', angleBody.replace('`[x](https://example.test/inline)`', '`[x](<https://example.test/inline>)`')],
    ['fenced-code', angleBody.replace('[y](https://example.test/fenced)', '[y](<https://example.test/fenced>)')],
  ]) {
    writeDump(mutated);
    verify(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg], 'stale');
    assert.equal(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]).status, 1, label);
  }

  // Review rounds 1-2: narrow rule accepts simple http(s) links in prose/lists/bold/parens/punctuation,
  // and keeps nested links inside URLs, escaped brackets, titles, bare `](...)`, and indented code stale.
  for (const [label, origLine, mutatedLine, expectedCode] of [
    ['simple-in-paragraph-dot', 'См. [документ](https://a.test/a).', 'См. [документ](<https://a.test/a>).', 'pass'],
    ['simple-in-list', '* [пункт](https://a.test/a)', '* [пункт](<https://a.test/a>)', 'pass'],
    ['simple-bold', '**[жирный](https://a.test/a)**', '**[жирный](<https://a.test/a>)**', 'pass'],
    ['simple-in-parens', 'Смотри ([скобки](https://a.test/a)).', 'Смотри ([скобки](<https://a.test/a>)).', 'pass'],
    ['simple-http', 'Адрес [http](http://a.test/a).', 'Адрес [http](<http://a.test/a>).', 'pass'],
    ['simple-with-trailing', '[x](https://a.test/a) (v2)', '[x](<https://a.test/a>) (v2)', 'pass'],
    ['trailing-swallowed', '[x](https://a.test/a) (v2)', '[x](<https://a.test/a) (v2>)', 'stale'],
    ['link-title-swallowed', '[x](https://a.test/a "help")', '[x](<https://a.test/a "help">)', 'stale'],
    ['bare-closing-bracket', 'literal ](foo)', 'literal ](<foo>)', 'stale'],
    ['indented-4-space-code', '    [x](https://a.test/a)', '    [x](<https://a.test/a>)', 'stale'],
    ['blockquote-link', '> [x](https://a.test/a)', '> [x](<https://a.test/a>)', 'stale'],
    ['blockquote-link-rev', '> [x](<https://a.test/a>)', '> [x](https://a.test/a)', 'stale'],
    ['blockquote-4-space-code', '>     [x](https://a.test/a)', '>     [x](<https://a.test/a>)', 'stale'],
    ['blockquote-tilde-fence', '> ~~~\n> [x](https://a.test/a)\n> ~~~', '> ~~~\n> [x](<https://a.test/a>)\n> ~~~', 'stale'],
    ['nested-in-angled-url', '[doc](<https://a.test/path/[x](v2)>)', '[doc](<https://a.test/path/[x](<v2>)>)', 'stale'],
    ['nested-in-bare-url', '[doc](https://a.test/path/[x](v2))', '[doc](https://a.test/path/[x](<v2>))', 'stale'],
    ['nested-http-in-url', '[doc](<https://a.test/path/[x](https://b.test)>)', '[doc](<https://a.test/path/[x](<https://b.test>)>)', 'stale'],
    ['pipe-in-url', '[doc](https://a.test/path/|[x](https://a.test/a))', '[doc](https://a.test/path/|[x](<https://a.test/a>))', 'stale'],
    ['pipe-in-url-rev', '[doc](https://a.test/path/|[x](<https://a.test/a>))', '[doc](https://a.test/path/|[x](https://a.test/a))', 'stale'],
    ['escaped-brackets-to-link', '\\[x\\](https://a.test/a)', '[x](<https://a.test/a>)', 'stale'],
    ['link-to-escaped-brackets', '[x](<https://a.test/a>)', '\\[x\\](https://a.test/a)', 'stale'],
    ['escaped-angle-to-link', '\\[x\\](<https://a.test/a>)', '[x](https://a.test/a)', 'stale'],
    ['link-to-escaped-angle', '[x](https://a.test/a)', '\\[x\\](<https://a.test/a>)', 'stale'],
  ]) {
    const mk = line => `## Что\n\n${line}\n\n## Зачем\n\nПричина.\n\n## Образ результата\n\nИтог.\n`;
    const snap = mk(origLine), fp = ideaFingerprint(snap, 'ru');
    const cmt = { id: `c-${label}`, createdAt: '2026-12-31T01:00:00Z', body: `\`\`\`mono-idea-snapshot\n${snap}\`\`\`\n\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=${fp} consent=start\n\`\`\`` };
    const got = checkIdea({ mode: 'fresh', since: '2026-10-18', project: { id: projectId, createdAt: '2026-12-31T00:00:00Z', status: 'Idea', body: mk(mutatedLine), language: 'ru' }, records: { complete: true, comments: [cmt] } });
    assert.equal(got.code, expectedCode, label);
  }

  // Item 2: --consent defer omits "nothing is needed from the owner" (RU & EN), while legacy defer records still pass verify.
  for (const [linear, lang, shortLead, legacyLead, text] of [
    ['Russian', 'ru', 'Описание идеи утверждено и записано в проект.', 'Описание идеи утверждено и записано в проект. От владельца ничего не нужно.',
      '## Что\n\nСуть\n\n## Зачем\n\nПричина\n\n## Образ результата\n\nИтог\n\n## Что входит\n\n* Одно\n\n## Что не входит\n\n* Другое'],
    ['English', 'en', 'The idea description is approved and recorded in the project.', 'The idea description is approved and recorded in the project. Nothing is needed from the owner.',
      '## What\n\nCore\n\n## Why\n\nReason\n\n## Target outcome\n\nOutcome\n\n## In scope\n\n* One\n\n## Out of scope\n\n* Two'],
  ]) {
    const sub = path.join(root, `defer-${lang}`);
    const lcfg = write(sub, 'config.json', { languages: { linear } });
    const lout = path.join(sub, 'out');
    const lrec = cli(['record', '--draft', write(sub, 'd.md', text), '--project', projectId,
      '--decision', write(sub, 'dec.md', 'Решение владельца: утверждено.\nВедёт владелец.\n'),
      '--consent', 'defer', '--config', lcfg, '--out', lout]);
    assert.equal(lrec.status, 0, `${lang}: ${lrec.stdout}${lrec.stderr}`);
    const c = fs.readFileSync(path.join(lout, 'comment.md'), 'utf8');
    assert.equal(c.split('\n')[0], shortLead, `${lang}: defer lead must omit nothing-needed`);
    const legacyComment = c.replace(shortLead, legacyLead);
    const ldump = path.join(sub, 'dump');
    write(ldump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: fs.readFileSync(path.join(lout, 'body.md'), 'utf8'), trashed: false }] });
    write(ldump, 'comments-1.request.json', {});
    write(ldump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [{ id: 'c-old', createdAt: '2026-12-31T01:00:00Z', body: legacyComment }] }] });
    verify(['verify', '--project', projectId, '--dump', ldump, '--expect', write(sub, 'legacy.md', legacyComment), '--config', lcfg], 'pass');
  }
}));

test('MONO-1483: legacy project place comment line is read as ordinary text without affecting project checks or routing', () => sandbox(root => {
  const sub = path.join(root, 'legacy-place');
  const cfg = write(sub, 'config.json', { languages: { linear: 'Russian' } });
  const out = path.join(sub, 'out');
  const rec = cli(['record', '--draft', write(sub, 'd.md', ideaDraft), '--project', projectId,
    '--decision', write(sub, 'dec.md', 'Решение владельца: утверждено.\nВедёт оркестратор.\n'),
    '--config', cfg, '--out', out]);
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  const consentBody = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
  const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
  const consent = { id: 'c-idea', createdAt: '2026-12-31T01:00:00Z', updatedAt: '2026-12-31T01:00:00Z', body: consentBody };
  const legacyPlace = { id: 'c-place', createdAt: '2026-12-31T01:05:00Z', updatedAt: '2026-12-31T01:05:00Z', body: 'Проект идёт в Capy.' };
  const startBody = ['Старт работ записан: можно начинать по порядку MONO-901. От владельца ничего не нужно.', '',
    `По согласию на идею: ${consent.id}.`, '', '>>> **Для агента**', '```text',
    `mono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=${consent.id}`,
    'approval_status=approved', '```', '>>>'].join('\n');
  const startComment = { id: 'c-start', createdAt: '2026-12-31T01:10:00Z', updatedAt: '2026-12-31T01:10:00Z', body: startBody };

  const dump = path.join(sub, 'dump');
  write(dump, 'project.json', { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00Z', status: { name: 'Idea' }, content: body, trashed: false }] });
  write(dump, 'comments-1.request.json', {});
  write(dump, 'comments-1.json', { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [consent, legacyPlace, startComment] }] });

  const checked = cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /^idea-gate: pass: pass /);
  verify(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg], 'pass');

  const snapshot = path.join(sub, 'snapshot');
  write(snapshot, 'idea/project.json', { id: projectId, createdAt: '2026-12-31T00:00:00Z', status: 'Ready', body, language: 'ru' });
  write(snapshot, 'idea/idea-records.json', { complete: true, comments: [consent, legacyPlace, startComment] });
  write(snapshot, 'approval.json', { commentId: startComment.id, createdAt: startComment.createdAt, bodySha256: crypto.createHash('sha256').update(startBody).digest('hex') });
  write(snapshot, 'approval.md', startBody);
  write(snapshot, 'issue-context.json', { issueKey: 'MONO-901', projectId });
  const approved = cli(['check', '--mode', 'approved', '--snapshot', snapshot, '--config', cfg]);
  assert.equal(approved.status, 0, approved.stdout + approved.stderr);
  assert.equal(JSON.parse(approved.stdout.trim().split('\n')[1]).recordId, consent.id);
}));
