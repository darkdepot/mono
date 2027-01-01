import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dispatchIdea } from './orchestrator/command-state.mjs';

const samples = new URL('./fixtures/initiative-gate/', import.meta.url);
const hash = text => createHash('sha256').update(text).digest('hex');
const raw = name => JSON.parse(fs.readFileSync(new URL(name, samples), 'utf8'));
// Independent expected read-back bodies: issue/project tags become their stable IDs.
// The link title is significant; only the URL's angle brackets are serialization.
const brief = 'Тестовая инициатива для пробы записи (18754a6a-f035-4808-b77c-ef632740ad9e). Будет отменена.\n\n## Цель\n\nПроверить запись в инициативу.';
const decision = '## Карта проектов\n\n* К1. Проект один; ценность: проба; зависит от: нет\n  Есть проект: [ТЕСТ Mono: проект карты К1](https://linear.app/example/project/test-mono-proekt-karty-k1-f205c01efd11)\n* К2. Проект два; ценность: проба; зависит от: К1\n\n```text\nзабор в документе\n```';
const linkBrief = 'Тестовая инициатива для образца ссылок. Будет отменена.\n\n## Цель\n\nПроект голым идентификатором: db8f0260-fcfc-4218-8a87-9595769b0190\n\nЗадача голым идентификатором: 18754a6a-f035-4808-b77c-ef632740ad9e';
const linkDecision = '## Карта проектов\n\n* К1. Проект один; ценность: образец; зависит от: нет\n  Есть проект: db8f0260-fcfc-4218-8a87-9595769b0190\n* К2. Проект два; ценность: образец; зависит от: К1\n\nЗадача: 18754a6a-f035-4808-b77c-ef632740ad9e\n\nСсылка с названием: [ТЕСТ Mono: проект карты К1](https://linear.app/example/project/test-mono-proekt-karty-k1-f205c01efd11)';

function fixture(run, links = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-initiative-gate-'));
  const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
  const change = (name, mutate) => { const value = read(name); mutate(value); write(name, value); };
  const initiative = raw(links ? 'probe-u1-links/02-readback-initiative.json' : 'probe-u1/17-get-initiative-full.json');
  const doc = raw(links ? 'probe-u1-links/04-readback-document.json' : 'probe-u1/09-readback-document.json');
  const comments = raw('probe-u1/11-readback-list-comments.json');
  // The live probe deliberately wrote placeholder hashes. Bind the test copy to
  // the independently written golden text, without rewriting the captured bytes.
  comments.comments[0].body = comments.comments[0].body
    .replace(/initiative=[\w-]+/, `initiative=${initiative.uuid}`)
    .replace(/decision=[\w-]+/, `decision=${doc.id}`)
    .replace(/brief-sha256=[a-f0-9]{64}/, `brief-sha256=${hash(links ? linkBrief : brief)}`)
    .replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash(links ? linkDecision : decision)}`);
  write('initiative.json', initiative);
  write('decision.json', doc);
  write('comments-1.json', comments);
  write('comments-1.request.json', {});
  write('config.json', {});
  const check = expected => {
    const result = spawnSync(process.execPath, ['scripts/idea-gate.mjs', 'initiative', '--mode', 'fresh', '--dump', root, '--config', path.join(root, 'config.json')], { encoding: 'utf8' });
    const lines = result.stdout.trim().split('\n');
    assert.equal(result.status, expected === 'pass' ? 0 : 1, result.stdout + result.stderr);
    assert.equal(lines.length, 2, result.stdout + result.stderr);
    assert.equal(JSON.parse(lines[1]).code, expected, result.stdout);
    assert.match(lines[0], expected === 'pass' ? /^Готово$/ : /^Стоп: /);
    return JSON.parse(lines[1]);
  };
  try { run({ root, read, write, change, check }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('initiative owner approval binds read-back bodies, ignoring entity updatedAt and approval prose', () => fixture(({ change, check }) => {
  const result = check('pass');
  assert.equal(result.recordId, 'c6879994-01d9-45f1-891d-08f17eeea6ee');
  assert.equal(result.initiativeId, 'fad88837-9c4c-41ef-b3a8-9ec9321cdbca');
  change('initiative.json', d => { d.updatedAt = '2030-01-01T00:00:00Z'; });
  change('decision.json', d => { d.updatedAt = '2030-01-01T00:00:00Z'; });
  change('comments-1.json', p => { p.comments[0].body = p.comments[0].body.replace('нажал «Проба».', 'ответил «Да»'); });
  check('pass');
}));

// MONO-558: the two-zone form (human sentence first, the text fence folded last) passes the same check.
test('MONO-558: a folded initiative approval passes; a changed brief under it is still stale', () => fixture(({ change, check }) => {
  change('comments-1.json', p => {
    const body = p.comments[0].body, end = body.indexOf('\n```', 4) + 4;
    p.comments[0].body = 'Инициатива утверждена, дальше проекты карты. От владельца ничего не нужно.\n\nРешение владельца: согласен с картой.' +
      body.slice(end) + '\n\n>>> **Для агента**\n' + body.slice(0, end) + '\n>>>';
  });
  assert.equal(check('pass').recordId, 'c6879994-01d9-45f1-891d-08f17eeea6ee');
  change('initiative.json', d => { d.description += '\nЕщё строка.'; });
  check('stale-brief');
}));

test('initiative fixture bytes retain the anonymized raw responses and their manifest', () => {
  for (const line of fs.readFileSync(new URL('MANIFEST.sha256', samples), 'utf8').trim().split('\n')) {
    const [expected, name] = line.split('  ');
    const bytes = fs.readFileSync(new URL(name, samples));
    assert.equal(hash(bytes), expected, name);
    assert.doesNotMatch(bytes.toString(), /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i);
    const inspect = value => {
      if (Array.isArray(value)) return value.forEach(inspect);
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (['owner', 'creator', 'updatedBy', 'author'].includes(key) && child) {
          assert.equal(child.id, '<user-id>');
          assert.equal(child.name, '<owner>');
          if (child.email) assert.equal(child.email, '<email>');
        }
        inspect(child);
      }
    };
    inspect(JSON.parse(bytes));
  }
  const sent = raw('probe-u1/10-create-comment.json');
  const readBack = raw('probe-u1/11-readback-list-comments.json').comments[0];
  assert.equal(sent.body, readBack.body);
  assert.ok(Date.parse(readBack.updatedAt) < Date.parse(readBack.createdAt));
});

test('missing initiative approval is no-record, while placeholder probe hashes are stale', () => fixture(({ change, write, check }) => {
  write('comments-1.json', raw('probe-u1/11-readback-list-comments.json'));
  check('stale-brief');
  change('comments-1.json', p => { p.comments = []; });
  check('no-record');
}));

test('changed initiative description and changed decision stop independently', () => fixture(({ read, write, change, check }) => {
  const original = read('initiative.json');
  change('initiative.json', d => { d.description += '\nДругая цель.'; });
  check('stale-brief');
  write('initiative.json', original);
  change('decision.json', d => { d.content += '\nДругой выбор модели.'; });
  check('stale-decision');
}));

test('appending Заведён preserves approval, for RetrieveEntities and ListDocuments responses', () => fixture(({ write, check }) => {
  write('decision.json', raw('probe-u1/16-readback-document-after-patch.json'));
  check('pass');
  write('decision.json', raw('probe-u1/18-list-documents-initiative.json'));
  check('pass');
}));

test('self-closing project/issue tags and paired tags share stable identity across renames', () => fixture(({ read, write, change, check }) => {
  const result = check('pass');
  assert.equal(result.briefSha256, hash(linkBrief));
  assert.equal(result.decisionSha256, hash(linkDecision));
  change('decision.json', d => {
    d.content = d.content.replace(/<project id="([^"]+)" label="([^"]+)" href="([^"]+)" \/>/g,
      '<project href="$3" id="$1">Переименованный проект</project>');
  });
  change('initiative.json', d => {
    d.description = d.description.replace(/label="[^"]+"/g, 'label="Новое название"')
      .replace(/href="[^"]+"/g, 'href="https://linear.app/changed-slug"');
  });
  check('pass');
  const original = read('decision.json');
  change('decision.json', d => { d.content = d.content
    .replace('id="db8f0260-fcfc-4218-8a87-9595769b0190"', 'id="aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"'); });
  check('stale-decision');
  write('decision.json', original);
  change('decision.json', d => { d.content = d.content.replace('Ссылка с названием:', 'Иная ссылка:'); });
  check('stale-decision');
}, true));

test('list markers, link angles, trailing whitespace and repeated blank lines are serialization', () => fixture(({ change, check }) => {
  change('decision.json', d => {
    d.content = d.content.replace(/^\* /gm, '- ').replace(/\]\(<([^>]+)>\)/g, ']($1)')
      .replace(/\n\n/g, '\n\n\n\n').split('\n').map(line => line + ' \t').join('\r\n');
  });
  check('pass');
}));

for (const label of ['A > B', 'A /> B', "A id='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' > B"]) {
  test(`quoted tag boundary preserves the whole decision: ${label}`, () => fixture(({ read, change, check }) => {
    const first = 'db8f0260-fcfc-4218-8a87-9595769b0190';
    const second = '689d16af-3131-4680-81bb-62de0155ffb2';
    const body = `<project label="${label}" id="${first}" />\nЦенность: согласованная.\n<project id="${second}">Проект два</project>`;
    const expected = `${first}\nЦенность: согласованная.\n${second}`;
    change('decision.json', d => { d.content = body; });
    change('comments-1.json', p => { p.comments[0].body = p.comments[0].body.replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash(expected)}`); });
    check('pass');
    change('decision.json', d => { d.content = d.content.replace(`label="${label}"`, 'label="Новое имя > без изменения проекта"'); });
    check('pass');
    change('decision.json', d => { d.content = d.content.replace('согласованная.', 'другая.'); });
    check('stale-decision');
    change('decision.json', d => { d.content = d.content.replace('другая.', 'согласованная.').replace(second, 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'); });
    check('stale-decision');
    // A hash produced by the old swallowed-span bug cannot authorize this body.
    change('comments-1.json', p => { p.comments[0].body = p.comments[0].body.replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash(first)}`); });
    check('stale-decision');
    assert.ok(read('decision.json').content.includes('Ценность: согласованная.'));
  }));
}

for (const title of ['Решение [v2]', 'Решение \\[v2\\]']) {
  test(`link destination normalizes with a bracketed title: ${title}`, () => fixture(({ change, check }) => {
    const previous = 'ТЕСТ Mono: проект карты К1';
    const expected = decision.replace(`[${previous}]`, `[${title}]`);
    change('decision.json', d => { d.content = d.content.replace(`[${previous}]`, `[${title}]`); });
    change('comments-1.json', p => { p.comments[0].body = p.comments[0].body.replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash(expected)}`); });
    check('pass');
    change('decision.json', d => { d.content = d.content.replace('](<https:', '](https:').replace('f205c01efd11>)', 'f205c01efd11)'); });
    check('pass');
    change('decision.json', d => { d.content = d.content.replace('f205c01efd11)', 'other-project)'); });
    check('stale-decision');
  }));
}

for (const [name, mutate] of [
  ['orchestrator approval', c => { c.body = c.body.replace('by=owner', 'by=orchestrator'); }],
  ['unknown author role', c => { c.body = c.body.replace('by=owner', 'by=worker'); }],
  ['duplicate field', c => { c.body = c.body.replace('by=owner', 'by=owner by=owner'); }],
  ['missing field', c => { c.body = c.body.replace(/ decision=[\w-]+/, ''); }],
  ['unknown field', c => { c.body = c.body.replace('by=owner', 'by=owner extra=1'); }],
  ['bad hash', c => { c.body = c.body.replace(/brief-sha256=[a-f0-9]{64}/, 'brief-sha256=broken'); }],
  ['foreign initiative', c => { c.body = c.body.replace(/initiative=[\w-]+/, 'initiative=aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'); }],
  ['wrong fence', c => { c.body = c.body.replace('```text', '```json'); }],
  ['tech page fence', c => { c.body = c.body.replace('```text', '```mono-tech-page'); }],
  ['unclosed fence', c => { c.body = c.body.replace('\n```\n', '\n'); }],
  ['unfenced record', c => { c.body = c.body.replaceAll('```text\n', '').replaceAll('\n```', ''); }],
  ['record not first in fence', c => { c.body = c.body.replace('```text\n', '```text\nКонтекст\n'); }],
  ['two records', c => { c.body += '\n' + c.body; }],
  ['rejected status', c => { c.body = c.body.replace(': approved ', ': rejected '); }],
]) test(`initiative refuses ${name}`, () => fixture(({ change, check }) => {
  change('comments-1.json', p => { mutate(p.comments[0]); });
  check('bad-record');
}));

test('latest initiative record is by createdAt, even when the older invalid record was edited later', () => fixture(({ change, check }) => {
  change('comments-1.json', p => {
    const older = structuredClone(p.comments[0]);
    older.id = 'old-invalid'; older.createdAt = '2026-10-27T00:00:00Z'; older.updatedAt = '2026-10-29T00:00:00Z';
    older.body = older.body.replace('by=owner', 'by=orchestrator');
    p.comments.unshift(older);
  });
  check('pass');
  change('comments-1.json', p => {
    const newest = structuredClone(p.comments[1]);
    newest.id = 'new-invalid'; newest.createdAt = '2026-10-30T00:00:00Z'; newest.updatedAt = '2026-10-30T00:00:00Z';
    newest.body = newest.body.replace('by=owner', 'by=orchestrator');
    p.comments.unshift(newest);
  });
  check('bad-record');
}));

test('a newer broken fence or unfenced record cannot fall back to old approval', () => {
  for (const body of ['```text\nmono-initiative: approved initiative=broken', 'mono-initiative: approved initiative=broken', '```json\nmono-initiative: approved initiative=broken\n```']) {
    fixture(({ change, check }) => {
      change('comments-1.json', p => {
        p.comments.unshift({ id: 'newer', createdAt: '2026-10-29T00:00:00Z', updatedAt: '2026-10-29T00:00:00Z', body });
      });
      check('bad-record');
    });
  }
});

test('a newer corrected owner record wins over an invalid old one', () => fixture(({ change, check }) => {
  change('comments-1.json', p => {
    const newer = structuredClone(p.comments[0]);
    newer.id = 'new-valid'; newer.createdAt = newer.updatedAt = '2026-10-29T00:00:00Z';
    p.comments[0].body = p.comments[0].body.replace('by=owner', 'by=orchestrator');
    p.comments.unshift(newer);
  });
  assert.equal(check('pass').recordId, 'new-valid');
}));

test('all initiative comment pages require matching actual cursors', () => fixture(({ read, write, change, check, root }) => {
  const page = read('comments-1.json');
  page.hasNextPage = true; page.cursor = page.comments.at(-1).id;
  write('comments-1.json', page);
  write('comments-2.json', { comments: [], hasNextPage: false });
  write('comments-2.request.json', { cursor: page.cursor });
  check('pass');
  change('comments-2.request.json', r => { r.cursor = 'foreign-cursor'; });
  check('bad-record');
  fs.unlinkSync(path.join(root, 'comments-2.json'));
  check('bad-record');
}));

test('missing or foreign initiative/document inputs and malformed comment dates fail closed', () => {
  for (const [name, mutate] of [
    ['initiative.json', d => { d.status = { name: 'Planned' }; }],
    ['initiative.json', d => { delete d.uuid; }],
    ['initiative.json', d => { delete d.description; }],
    ['decision.json', d => { d.initiative.id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'; }],
    ['decision.json', d => { delete d.content; }],
    ['comments-1.json', d => { d.comments[0].createdAt = 'bad-date'; }],
    ['comments-1.json', d => { delete d.comments[0].body; }],
  ]) fixture(({ change, check }) => { change(name, mutate); check('bad-record'); });
});

test('regression(astra-r7 #3): initiative hash command unwraps RetrieveEntities Initiative.content and Document.body identically to old description/content', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-init-hash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = '## Цель\n\nПроверить единый хеш для старого и нового набора Linear.';
  const initId = 'fad88837-9c4c-41ef-b3a8-9ec9321cdbca';
  const docId = '00000000-0000-4000-8000-000000000051';
  const runHash = (name, payload) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(payload));
    const script = `import { initiativeFingerprint as f } from ${JSON.stringify(new URL('./idea-gate.mjs', import.meta.url).href)}; import { readFileSync as r } from "node:fs"; console.log(f(JSON.parse(r(process.argv[1], "utf8"))))`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, file], { encoding: 'utf8' });
  };
  const oldInit = runHash('old-init.json', { uuid: initId, description: text });
  const oldDoc = runHash('old-doc.json', { id: docId, content: text });
  const newInit = runHash('new-init.json', { entities: [{ id: initId, entityName: 'Initiative', content: text, trashed: false }] });
  const newDoc = runHash('new-doc.json', { entities: [{ id: docId, entityName: 'Document', body: text, parent: { type: 'Initiative', id: initId }, trashed: false }] });
  for (const r of [oldInit, oldDoc, newInit, newDoc]) {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^[a-f0-9]{64}$/);
  }
  const expected = oldInit.stdout.trim();
  assert.equal(oldDoc.stdout.trim(), expected);
  assert.equal(newInit.stdout.trim(), expected);
  assert.equal(newDoc.stdout.trim(), expected);

  // Rejects short-description-only Initiative, trashed, wrong type, empty/multi-entity envelopes.
  for (const [name, bad] of [
    ['short-only.json', { entities: [{ id: initId, entityName: 'Initiative', description: text, trashed: false }] }],
    ['trashed.json', { entities: [{ id: initId, entityName: 'Initiative', content: text, trashed: true }] }],
    ['wrong-type.json', { entities: [{ id: initId, entityName: 'Project', content: text, trashed: false }] }],
    ['multi.json', { entities: [{ id: initId, entityName: 'Initiative', content: text }, { id: docId, entityName: 'Document', body: text }] }],
    ['empty.json', { entities: [] }],
  ]) {
    const r = runHash(name, bad);
    assert.notEqual(r.status, 0, `${name} must fail`);
    assert.match(r.stderr, /bad-record/);
  }
});

test('MONO-1446: single owner approval covers bet and map together across Planned->Active transitions and Заведён updates', () => fixture(({ change, check }) => {
  const mapDecision = [
    '## Карта проектов',
    '',
    '* К1. Общий график смен на неделю',
    '  Ценность: сотрудники видят смены и отмечают замены в одном месте.',
    '  Входит: просмотр недели, отметка замены.',
    '  Не входит: автоподбор и расчёт часов.',
    '  Проверяет: открывают ли расписание вместо чата; при провале останавливаемся.',
    '  Зависимости: нет',
    '  Приоритет: High',
    '* К2. Шаблоны повторяющихся смен',
    '  Ценность: менеджер собирает неделю за минуту.',
    '  Зависимости: К1',
    '  Приоритет: Medium',
  ].join('\n');
  change('decision.json', d => { d.content = mapDecision; });
  change('comments-1.json', p => {
    const body = p.comments[0].body.replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash(mapDecision)}`);
    const fenceEnd = body.indexOf('\n```', 4) + 4;
    p.comments[0].body = 'Инициатива и карта утверждены, ведёт оркестратор, стартует К1.\n\n' +
      'Решение владельца: утвердил ставку и карту одним согласием.\n' +
      'Условия перехода: к К2 после подтверждения привычки в К1; при провале остановка.\n\n' +
      '>>> **Для агента**\n' + body.slice(0, fenceEnd) + '\n>>>';
  });
  for (const status of ['Proposed', 'Planned', 'Active', 'Completed']) {
    change('initiative.json', d => { d.status = status; });
    check('pass');
  }
  change('decision.json', d => {
    d.content = d.content.replace('  Приоритет: High', '  Приоритет: High\n  Заведён: P-DEMO-1');
  });
  check('pass');
  change('decision.json', d => {
    d.content = d.content.replace('  Не входит: автоподбор и расчёт часов.', '  Не входит: только автоподбор.');
  });
  check('stale-decision');
}));

test('MONO-1446: legacy two-consent initiatives remain valid when the newer map approval matches current bodies', () => fixture(({ change, check }) => {
  change('comments-1.json', p => {
    const first = structuredClone(p.comments[0]);
    first.id = 'legacy-first-brief-only';
    first.createdAt = '2026-10-20T00:00:00Z';
    first.updatedAt = '2026-10-20T00:00:00Z';
    first.body = first.body.replace(/decision-sha256=[a-f0-9]{64}/, `decision-sha256=${hash('## План\n\nБез карты.')}`);
    p.comments.push(first);
  });
  assert.equal(check('pass').recordId, 'c6879994-01d9-45f1-891d-08f17eeea6ee');
}));

test('MONO-1446: K1 from map passes record/verify/fresh, blocks start under consent=defer, and K2 auto-transition passes with honest decision', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1446-k1-k2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, val) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof val === 'string' ? val : JSON.stringify(val, null, 2));
    return full;
  };
  const cli = args => spawnSync(process.execPath, ['scripts/idea-gate.mjs', ...args], { encoding: 'utf8' });
  const cfgPath = write('config.json', { projectName: 'Demo Shifts', languages: { linear: 'Russian' } });
  const cfgObj = { languages: { linear: 'Russian' } };
  const initApprovalUrl = 'https://linear.app/demo/initiative/shifts#comment-55555555-5555-4555-8555-555555555555';

  // Raw map item is rejected by record --draft (why K1 unpacks shown meaning into 5 sections).
  const rawRes = cli(['record', '--draft', write('raw.md', '* К1. График смен\n  Ценность: общий график.\n'), '--config', cfgPath, '--out', path.join(dir, 'raw-out')]);
  assert.equal(rawRes.status, 1);
  assert.equal(JSON.parse(rawRes.stdout.trim().split('\n')[1]).code, 'unsupported-format');

  const runProject = (prefix, { projectId, key, name, draft, decision, consent, commentId, issueKey }) => {
    const draftFile = write(`${prefix}/approved.md`, draft);
    const pre = cli(['record', '--draft', draftFile, '--config', cfgPath, '--out', path.join(dir, `${prefix}/out`)]);
    assert.equal(pre.status, 0, pre.stdout + pre.stderr);
    const body = fs.readFileSync(path.join(dir, `${prefix}/out/body.md`), 'utf8');
    const project = {
      id: projectId, entityName: 'Project', identifier: key, name, content: body,
      status: { name: 'Idea' }, createdAt: '2026-12-31T10:05:00.000Z',
      url: `https://linear.app/demo/project/${prefix}`, teams: [{ id: 't1', key: 'DEMO' }], trashed: false,
    };
    const rec = cli([
      'record', '--project', projectId, '--draft', draftFile,
      '--project-read', write(`${prefix}/project-read.json`, { entities: [project] }),
      '--decision', write(`${prefix}/decision.md`, decision),
      '--consent', consent, '--config', cfgPath, '--out', path.join(dir, `${prefix}/out`),
    ]);
    assert.equal(rec.status, 0, rec.stdout + rec.stderr);
    const commentFile = path.join(dir, `${prefix}/out/comment.md`);
    const commentBody = fs.readFileSync(commentFile, 'utf8');
    write(`${prefix}/dump/project.json`, { entities: [project] });
    write(`${prefix}/dump/comments-1.json`, {
      entities: [{
        id: projectId, entityName: 'Project', identifier: key, url: project.url, teams: project.teams, trashed: false,
        comments: { page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [{ id: commentId, createdAt: '2026-12-31T10:06:00.000Z', body: commentBody }] },
      }],
    });
    write(`${prefix}/dump/comments-1.request.json`, { offset: 0 });
    const ver = cli(['verify', '--project', projectId, '--dump', path.join(dir, `${prefix}/dump`), '--expect', commentFile, '--config', cfgPath]);
    assert.equal(ver.status, 0, ver.stdout + ver.stderr);
    const fresh = cli(['check', '--mode', 'fresh', '--dump', path.join(dir, `${prefix}/dump`), '--config', cfgPath]);
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    assert.match(fresh.stdout, /^idea-gate: pass: pass /);
    const snap = path.join(dir, `${prefix}/snap`);
    const commentObj = { id: commentId, createdAt: '2026-12-31T10:06:00.000Z', body: commentBody };
    write(`${prefix}/snap/idea/project.json`, { id: projectId, createdAt: project.createdAt, status: 'Ready', body, language: 'ru' });
    write(`${prefix}/snap/idea/idea-records.json`, { complete: true, comments: [commentObj] });
    write(`${prefix}/snap/approval.md`, commentBody);
    write(`${prefix}/snap/approval.json`, { commentId, createdAt: commentObj.createdAt, bodySha256: hash(commentBody) });
    write(`${prefix}/snap/issue-context.json`, { issueId: `iss-${issueKey}`, issueKey, projectId, blockedBy: [] });
    return { snap, commentBody };
  };

  const k1Draft = [
    '## Что', 'Сотрудники видят общий график смен на неделю и отмечают замены в одном месте.', '',
    '## Зачем', 'График ведут в чате, сотрудники пропускают замены и путают время выхода.', '',
    '## Образ результата', 'Сотрудник открывает неделю, отмечает замену и менеджер получает уведомление.', '',
    '## Что входит', '- Просмотр недели и отметка замены', '- Уведомление менеджеру', '',
    '## Что не входит', '- Автоподбор смен и учёт зарплаты',
  ].join('\n');

  // 1. K1 under orchestrator-led one-consent -> passes record/verify/fresh and dispatches.
  const k1Orch = runProject('k1-orch', {
    projectId: '33333333-3333-4333-8333-333333333333', key: 'P-DEMO-1', name: 'Общий график смен на неделю',
    draft: k1Draft, consent: 'start', commentId: 'c-k1-orch', issueKey: 'DEMO-1',
    decision: `Решение владельца: утвердил ставку, карту и К1 общим согласием на инициативу ([Единое расписание смен](${initApprovalUrl})).\nВедёт оркестратор.\n`,
  });
  assert.equal(dispatchIdea(k1Orch.snap, cfgObj, 'DEMO-1').ok, true);

  // 2. K1 under owner-led consent=defer -> passes record/verify/fresh, but start is refused with start-deferred.
  const k1Owner = runProject('k1-owner', {
    projectId: '33333333-3333-4333-8333-333333333333', key: 'P-DEMO-1', name: 'Общий график смен на неделю',
    draft: k1Draft, consent: 'defer', commentId: 'c-k1-owner', issueKey: 'DEMO-1',
    decision: `Решение владельца: утвердил ставку, карту и К1 общим согласием на инициативу ([Единое расписание смен](${initApprovalUrl})); ведёт владелец.\nВедёт владелец.\n`,
  });
  assert.throws(() => dispatchIdea(k1Owner.snap, cfgObj, 'DEMO-1'), /idea-gate: fail: start-deferred/);

  // 3. K2 auto-transition after K1 facts confirm transition conditions -> honest record passes and dispatches.
  const k2Draft = [
    '## Что', 'Менеджер сохраняет шаблон недели и заполняет новую неделю в одно действие.', '',
    '## Зачем', 'По фактам К1 78% замен идут через расписание, но менеджер всё ещё заполняет смены вручную.', '',
    '## Образ результата', 'Менеджер применяет шаблон к пустой неделе и получает готовый график.', '',
    '## Что входит', '- Сохранение недели как шаблона и применение к пустой неделе', '',
    '## Что не входит', '- Напоминания (К3) и автоподбор смен',
  ].join('\n');
  const k2 = runProject('k2-auto', {
    projectId: '44444444-4444-4444-8444-444444444444', key: 'P-DEMO-2', name: 'Шаблоны повторяющихся смен',
    draft: k2Draft, consent: 'start', commentId: 'c-k2-orch', issueKey: 'DEMO-2',
    decision: `Решение владельца: по согласию на инициативу ([Единое расписание смен](${initApprovalUrl})) с ведущим оркестратором и условиями перехода; подтверждено фактами К1 (78% замен за две недели через расписание); описание К2 владельцу отдельно не показывалось.\nВедёт оркестратор.\n`,
  });
  assert.match(k2.commentBody, /описание К2 владельцу отдельно не показывалось/);
  assert.equal(dispatchIdea(k2.snap, cfgObj, 'DEMO-2').ok, true);
});

test('MONO-1446 r2: existing K1 leader switch uses mono-idea defer/resume, and replaced K2 is found in both new and legacy brief sections', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1446-r2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, val) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof val === 'string' ? val : JSON.stringify(val, null, 2));
    return full;
  };
  const cli = args => spawnSync(process.execPath, ['scripts/idea-gate.mjs', ...args], { encoding: 'utf8' });
  const cfgPath = write('config.json', { projectName: 'Demo Shifts', languages: { linear: 'Russian' } });
  const cfgObj = { languages: { linear: 'Russian' } };
  const initUrl = 'https://linear.app/demo/initiative/shifts';
  const k1Id = '33333333-3333-4333-8333-333333333333';
  const k2NewId = '44444444-4444-4444-8444-444444444444';
  const k2OldId = '55555555-5555-4555-8555-555555555555';

  const makeK1Snap = (name, consent, extraComments = []) => {
    const draft = [
      '## Что', 'Общий график смен на неделю.', '',
      '## Зачем', 'В чате теряются замены.', '',
      '## Образ результата', 'Сотрудник отмечает замену в графике.', '',
      '## Что входит', '- Просмотр недели и отметка замены', '',
      '## Что не входит', '- Автоподбор смен',
    ].join('\n');
    const draftFile = write(`${name}/approved.md`, draft);
    assert.equal(cli(['record', '--draft', draftFile, '--config', cfgPath, '--out', path.join(dir, `${name}/out`)]).status, 0);
    const body = fs.readFileSync(path.join(dir, `${name}/out/body.md`), 'utf8');
    const proj = { id: k1Id, entityName: 'Project', identifier: 'P-DEMO-1', name: 'График смен', content: body, status: { name: 'Idea' }, createdAt: '2026-12-31T10:00:00.000Z', url: 'https://linear.app/demo/project/k1', teams: [{ id: 't1', key: 'DEMO' }], trashed: false };
    assert.equal(cli([
      'record', '--project', k1Id, '--draft', draftFile,
      '--project-read', write(`${name}/proj-read.json`, { entities: [proj] }),
      '--decision', write(`${name}/dec.md`, `Решение владельца: старое согласие проекта.\n${consent === 'start' ? 'Ведёт оркестратор.' : 'Ведёт владелец.'}\n`),
      '--consent', consent, '--config', cfgPath, '--out', path.join(dir, `${name}/out`),
    ]).status, 0);
    const ideaBody = fs.readFileSync(path.join(dir, `${name}/out/comment.md`), 'utf8');
    const ideaComment = { id: `idea-${name}`, createdAt: '2026-12-31T10:01:00.000Z', body: ideaBody };
    const snap = path.join(dir, `${name}/snap`);
    write(`${name}/snap/idea/project.json`, { id: k1Id, createdAt: proj.createdAt, status: 'Ready', body, language: 'ru' });
    write(`${name}/snap/idea/idea-records.json`, { complete: true, comments: [ideaComment, ...extraComments] });
    write(`${name}/snap/approval.md`, ideaBody);
    write(`${name}/snap/approval.json`, { commentId: ideaComment.id, createdAt: ideaComment.createdAt, bodySha256: hash(ideaBody) });
    write(`${name}/snap/issue-context.json`, { issueId: 'iss-1', issueKey: 'DEMO-1', projectId: k1Id, blockedBy: [] });
    return snap;
  };

  // Case 1a: existing K1 with consent=start -> allowed before switch, blocked after mono-idea: defer.
  assert.equal(dispatchIdea(makeK1Snap('k1-start-before', 'start'), cfgObj, 'DEMO-1').ok, true);
  const deferComment = {
    id: 'switch-defer', createdAt: '2026-12-31T10:05:00.000Z',
    body: `Решение владельца: при утверждении инициативы выбрал режим «Ведёт владелец.».\nВедёт владелец.\n\n>>> **Для агента**\n\`\`\`text\nmono-idea: defer project=${k1Id} idea=idea-k1-start-after by=owner\n\`\`\`\n>>>`,
  };
  assert.throws(() => dispatchIdea(makeK1Snap('k1-start-after', 'start', [deferComment]), cfgObj, 'DEMO-1'), /idea-gate: fail: start-deferred/);

  // Case 1b: existing K1 with consent=defer -> blocked before switch, allowed after mono-idea: resume.
  assert.throws(() => dispatchIdea(makeK1Snap('k1-defer-before', 'defer'), cfgObj, 'DEMO-1'), /idea-gate: fail: start-deferred/);
  const resumeComment = {
    id: 'switch-resume', createdAt: '2026-12-31T10:05:00.000Z',
    body: `Решение владельца: при утверждении инициативы передал ведение оркестратору.\nВедёт оркестратор.\n\n>>> **Для агента**\n\`\`\`text\nmono-idea: resume project=${k1Id} idea=idea-k1-defer-after by=owner\n\`\`\`\n>>>`,
  };
  assert.equal(dispatchIdea(makeK1Snap('k1-defer-after', 'defer', [resumeComment]), cfgObj, 'DEMO-1').ok, true);

  // Case 2: K2 with replaced 5-section body and no «Заведён» in Decision is found in both new and legacy Brief sections.
  const k2Draft = [
    '## Что', 'Шаблоны повторяющихся смен.', '',
    '## Зачем', 'Менеджер заполняет неделю вручную.', '',
    '## Образ результата', 'Неделя заполняется шаблоном в одно действие.', '',
    '## Что входит', '- Сохранение и применение шаблона недели', '',
    '## Что не входит', '- Напоминания (К3)',
  ].join('\n');
  const k2DraftFile = write('k2/approved.md', k2Draft);
  const k2NewBriefText = [
    '## Выбранная рамка и что отбросили',
    'Автопереход по фактам К1; прежнее двухстрочное тело сохранено ниже.',
    '```text',
    `[Единое расписание смен](${initUrl}) — К2: менеджер собирает неделю за минуту.`,
    'Зависит от: P-DEMO-1',
    '```',
  ].join('\n');
  const k2NewBriefBody = `${k2NewBriefText}\n\n\`\`\`mono-brief\n${JSON.stringify({ project: k2NewId })}\n\`\`\``;
  const k2OldBriefBody = [
    '## Отброшено',
    '```text',
    `[Единое расписание смен](${initUrl}) — К2: менеджер собирает неделю за минуту.`,
    'Зависит от: P-DEMO-1',
    '```',
    '',
    '```mono-brief',
    JSON.stringify({ project: k2OldId }),
    '```',
  ].join('\n');
  const k2NewProj = { id: k2NewId, entityName: 'Project', identifier: 'P-DEMO-2', name: 'Шаблоны смен', content: k2Draft, status: { name: 'Idea' }, createdAt: '2026-12-31T10:10:00.000Z', url: 'https://linear.app/demo/project/k2-new', teams: [{ id: 't1', key: 'DEMO' }], trashed: false };
  const briefUrl = 'https://linear.app/demo/document/brief-k2-new';
  const k2Rec = cli([
    'record', '--project', k2NewId, '--draft', k2DraftFile,
    '--brief', briefUrl, '--brief-draft', write('k2/brief.md', k2NewBriefText),
    '--brief-read', write('k2/brief-read.json', { entities: [{ id: 'doc-k2-new', entityName: 'Document', title: 'Бриф: Шаблоны смен', url: briefUrl, body: k2NewBriefBody, parent: { type: 'Project', id: k2NewId }, workspaceLevel: false, trashed: false }] }),
    '--project-read', write('k2/proj-read.json', { entities: [k2NewProj] }),
    '--decision', write('k2/dec.md', `Решение владельца: по согласию на инициативу ([Единое расписание смен](${initUrl}#comment-1)) с ведущим оркестратором и условиями перехода; описание К2 отдельно не показывалось.\nВедёт оркестратор.\n`),
    '--consent', 'start', '--config', cfgPath, '--out', path.join(dir, 'k2/out'),
  ]);
  assert.equal(k2Rec.status, 0, k2Rec.stdout + k2Rec.stderr);

  const findMapItem = (projects, itemKey, url) => projects.filter(p => {
    const inBody = p.content.includes(url) && p.content.includes(itemKey);
    const inBrief = /^## (?:Выбранная рамка и что отбросили|Отброшено)$/m.test(p.briefBody)
      && p.briefBody.includes(url) && p.briefBody.includes(itemKey);
    return inBody || inBrief;
  });
  assert.deepEqual(findMapItem([{ id: k2NewId, content: k2Draft, briefBody: k2NewBriefBody }], 'К2', initUrl).map(p => p.id), [k2NewId]);
  assert.deepEqual(findMapItem([{ id: k2OldId, content: k2Draft, briefBody: k2OldBriefBody }], 'К2', initUrl).map(p => p.id), [k2OldId]);
});

test('MONO-1487: short initiative approval passes without decision.json or hashes, rejects partial/foreign/non-owner, and respects createdAt against legacy full records', () => fixture(({ root, read, write, change, check }) => {
  const initId = read('initiative.json').uuid;
  const runRaw = () => spawnSync(process.execPath, ['scripts/idea-gate.mjs', 'initiative', '--mode', 'fresh', '--dump', root, '--config', path.join(root, 'config.json')], { encoding: 'utf8' });

  // Verify no-record points to «Идея» and stale-* points to «Апдейт инициативы» while keeping codes.
  change('initiative.json', d => { d.description += '\nОбновление.'; });
  const staleBriefRun = runRaw();
  assert.equal(staleBriefRun.status, 1);
  assert.match(staleBriefRun.stdout.split('\n')[0], /Апдейт инициативы/);
  assert.equal(JSON.parse(staleBriefRun.stdout.trim().split('\n')[1]).code, 'stale-brief');

  // Newer short approval overrides stale legacy full record and passes even without decision.json and after edits.
  change('comments-1.json', p => {
    p.comments.unshift({
      id: 'short-owner-approval',
      createdAt: '2027-01-01T10:00:00Z',
      updatedAt: '2027-01-01T10:00:00Z',
      body: `Инициатива согласована.\n\n>>> **Для агента**\n\`\`\`text\nmono-initiative: approved initiative=${initId} by=owner\n\`\`\`\n>>>`,
    });
  });
  fs.rmSync(path.join(root, 'decision.json'));
  const shortRes = check('pass');
  assert.equal(shortRes.recordId, 'short-owner-approval');
  change('initiative.json', d => { d.description += '\nПлановая правка после этапа.'; });
  assert.equal(check('pass').recordId, 'short-owner-approval');

  // Partial hash sets, foreign initiative UUID, and non-owner on short records fail with bad-record.
  const badBodies = [
    `\`\`\`text\nmono-initiative: approved initiative=${initId} brief-sha256=${'a'.repeat(64)} by=owner\n\`\`\``,
    `\`\`\`text\nmono-initiative: approved initiative=${initId} decision=3b07a9b4-9351-4bed-a2d3-ed9ce8ccd9e8 by=owner\n\`\`\``,
    `\`\`\`text\nmono-initiative: approved initiative=${initId} brief-sha256=${'a'.repeat(64)} decision=3b07a9b4-9351-4bed-a2d3-ed9ce8ccd9e8 by=owner\n\`\`\``,
    `\`\`\`text\nmono-initiative: approved initiative=aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa by=owner\n\`\`\``,
    `\`\`\`text\nmono-initiative: approved initiative=${initId} by=orchestrator\n\`\`\``,
  ];
  for (const body of badBodies) {
    change('comments-1.json', p => { p.comments[0].body = body; });
    check('bad-record');
  }

  // Newer legacy full record overrides older short record and keeps hash checks (stale-decision).
  write('initiative.json', raw('probe-u1/17-get-initiative-full.json'));
  write('decision.json', raw('probe-u1/09-readback-document.json'));
  change('comments-1.json', p => {
    p.comments[0].body = `\`\`\`text\nmono-initiative: approved initiative=${initId} by=owner\n\`\`\``;
    p.comments.unshift({
      id: 'newer-full-approval',
      createdAt: '2027-01-02T10:00:00Z',
      updatedAt: '2027-01-02T10:00:00Z',
      body: `\`\`\`text\nmono-initiative: approved initiative=${initId} brief-sha256=${hash(brief)} decision=3b07a9b4-9351-4bed-a2d3-ed9ce8ccd9e8 decision-sha256=${'0'.repeat(64)} by=owner\n\`\`\``,
    });
  });
  const staleDecRun = runRaw();
  assert.equal(staleDecRun.status, 1);
  assert.match(staleDecRun.stdout.split('\n')[0], /Апдейт инициативы/);
  assert.equal(JSON.parse(staleDecRun.stdout.trim().split('\n')[1]).code, 'stale-decision');

  // Empty comments -> no-record points to «Идея».
  change('comments-1.json', p => { p.comments = []; });
  const noRecRun = runRaw();
  assert.equal(noRecRun.status, 1);
  assert.match(noRecRun.stdout.split('\n')[0], /«Идея»/);
  assert.equal(JSON.parse(noRecRun.stdout.trim().split('\n')[1]).code, 'no-record');
}));
