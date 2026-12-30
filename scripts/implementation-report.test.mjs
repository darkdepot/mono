import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { captureCriteria, publishPhase, validatePhase } from './delivery-state.mjs';
import { implementationComment } from './implementation-comment.mjs';
import { acceptanceCriteria } from './delivery-criteria.mjs';

test('acceptance document sections ignore a nested Issue copy', () => {
  const source = fs.readFileSync('scripts/fixtures/nested-issue-sections.md', 'utf8');
  for (const depth of [2, 3]) {
    const body = source.replace(/^## /gmu, '#'.repeat(depth) + ' ');
    assert.deepEqual(acceptanceCriteria(body), ['AC1: Взяты разделы самой задачи.', 'AC2: Взяты критерии самой задачи.']);
  }
});

test('acceptance document sections retain duplicate and nested-only refusals', () => {
  const source = fs.readFileSync('scripts/fixtures/nested-issue-sections.md', 'utf8');
  const own = '# Критерии приемки\nГотово, когда:\n- AC1: Взяты разделы самой задачи.\n- AC2: Взяты критерии самой задачи.\n';
  assert.throws(() => acceptanceCriteria(source + '\n' + own), /duplicate acceptance section/);
  assert.throws(() => acceptanceCriteria(source.replace(own, '')), /nonempty unambiguous acceptance list required/);
});

test('acceptance document sections use parent headings and retain opaque fences', () => {
  const list = 'Готово, когда:\n- AC1: Проверено.\n';
  assert.deepEqual(acceptanceCriteria('# Задача\n## Критерии приемки\n' + list + '## Контекст\n### Критерии приемки\n' + list), ['AC1: Проверено.']);
  assert.throws(() => acceptanceCriteria('# Один\n## Критерии приемки\n' + list + '# Два\n'), /nonempty unambiguous acceptance list required/);
  for (const fence of ['```', '~~~']) {
    const opaque = `${fence}\n# Ложное название\n# Критерии приемки\n${fence}\n> # Критерии приемки\n`;
    assert.deepEqual(acceptanceCriteria('# Задача\n## Контекст\n' + opaque + '## Критерии приемки\n' + list), ['AC1: Проверено.']);
    assert.throws(() => acceptanceCriteria('# Критерии приемки\n' + list + fence + '\nпример\n' + fence), /fenced acceptance content is ambiguous/);
  }
  for (const heading of ['## Детали', '## Критерии приемки'])
    assert.throws(() => acceptanceCriteria('# Цель PR\nПроверка.\n# Критерии приемки\n' + list + heading + '\n'), /nested acceptance heading is ambiguous/);
  assert.throws(() => acceptanceCriteria('# Критерии приемки\n- AC1: Без маркера.\n'), /canonical list marker required/);
  assert.throws(() => acceptanceCriteria('# Критерии приемки\n' + list + 'Второй список:\n- AC2: Второй.\n'), /acceptance bullet list required/);
});

test('criteria-relative-root resolves from the working copy before persisting', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-relative-root-'));
  try {
    const cli = spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), 'capture-criteria',
      '--issue', 'MONO-993', '--attempt', '1', '--issue-file', path.resolve('scripts/fixtures/implementation-approved-issue.md'), '--root', '.orchestrator'],
    { cwd: root, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(fs.existsSync(path.join(root, '.orchestrator/reports/MONO-993-criteria-a1.json')), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
for (const [name, options, message] of [
  ['root', { root: '' }, /delivery root/],
  ['issue', { issue: '../MONO-993' }, /issue key/],
  ['attempt', { attempt: 0 }, /attempt number/],
]) test(`criteria-invalid-${name} explains the actual identity refusal`, () => {
  assert.throws(() => captureCriteria({ root: os.tmpdir(), issue: 'MONO-993', attempt: 1,
    issueFile: path.resolve('scripts/fixtures/implementation-approved-issue.md'), ...options }), message);
});

for (const [name, file, before, after, pattern] of [
  ['relative-root', 'delivery-criteria.mjs', 'root = path.resolve(root);', "if (!path.isAbsolute(root)) fail('absolute root required'); root = path.resolve(root);", '^criteria-relative-root'],
  ['root-diagnostic', 'delivery-criteria.mjs', "fail('delivery root must name a directory')", "fail('delivery identity required')", '^criteria-invalid-root'],
  ['issue-diagnostic', 'delivery-criteria.mjs', "fail('invalid issue key')", "fail('delivery identity required')", '^criteria-invalid-issue'],
  ['attempt-diagnostic', 'delivery-criteria.mjs', "fail('attempt number must be a positive integer')", "fail('delivery identity required')", '^criteria-invalid-attempt'],
  ['capture-refusal-publication', 'delivery-criteria.mjs', 'const stop = report.pre_capture_stop;', 'return null; const stop = report.pre_capture_stop;', '^stop-after-capture-refusal-'],
  ['start-refusal-publication', 'delivery-criteria.mjs', 'const stop = report.pre_capture_stop;', 'return null; const stop = report.pre_capture_stop;', '^stop-after-start-refusal'],
  ['completed-without-capture', 'delivery-criteria.mjs', "fail('missing immutable delivery-start capture');", 'return;', '^work-without-capture'],
  ['missing-top-level-head', 'delivery-state.mjs', '  report = validatePhase(report);\n  if (report.phase ===', '  report.head ??= report.capsule.head; report = validatePhase(report);\n  if (report.phase ===', '^publication-missing-top-level-head'],
  ['saved-refusal-source', 'delivery-criteria.mjs', "typeof stop.source_text === 'string' ? stop.source_text : ", '', '^saved-capture-refusal'],
  ['initial-refusal-source', 'delivery-state.mjs', 'delete report.pre_capture_stop.source_text;', 'void 0;', '^work-without-capture'],
]) test(`implementation deliberate-break ${name} makes the named regression red`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-implementation-mutation-'));
  try {
    fs.cpSync(path.resolve('scripts'), path.join(root,'scripts'),{recursive:true});
    const target=path.join(root,'scripts',file), source=fs.readFileSync(target,'utf8');
    assert.ok(source.includes(before),name);fs.writeFileSync(target,source.replace(before,after));
    const run=spawnSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern='+pattern,'scripts/implementation-report.test.mjs'],
      {cwd:root,encoding:'utf8',env:Object.fromEntries(Object.entries(process.env).filter(([k])=>k!=='NODE_TEST_CONTEXT'))});
    assert.equal(run.status,1,run.stdout+run.stderr);assert.match(run.stdout,/not ok/);
    assert.doesNotMatch(run.stdout+run.stderr,/ERR_MODULE_NOT_FOUND|SyntaxError/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

const approvedIssue = path.resolve('scripts/fixtures/implementation-approved-issue.md');

function preCaptureReport(root, stop) {
  const r = report(root);
  fs.unlinkSync(path.join(root, 'reports/MONO-993-criteria-a1.json'));
  return { ...r, phase_result: 'blocked', criteria: [], pre_capture_stop: stop };
}
for (const fixture of ['missing-criteria', 'ambiguous-criteria', 'unsupported-language'])
  test(`stop-after-capture-refusal-${fixture} publishes actual refusal with no invented criteria`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pre-capture-'));
    try {
      const source = path.resolve(`scripts/fixtures/implementation-${fixture}-issue.md`);
      assert.throws(() => capture(root, source), /blocked/);
      const r = preCaptureReport(root, { kind: 'capture-refused', issue_file: source,
        command: 'node scripts/delivery-state.mjs capture-criteria ...', exit: 1, reason: 'Захват отказал: неоднозначный или отсутствующий раздел' });
      const out = publishPhase(r, path.join(root, 'reports/stop.json'));
      assert.deepEqual(out.criteria, []);
      const body = implementationComment(out).payload.body;
      assert.match(body, /# Критерии приемки/); assert.match(body, /Готово, когда:/);
      assert.match(body, /Захват отказал/);
      if (fixture === 'ambiguous-criteria') assert.doesNotMatch(body, /Недостающие метки/);
      else assert.match(body, /Недостающие метки/);
      assert.equal(out.phase_result, 'blocked');
      assert.throws(() => publishPhase({ ...r, phase_result: 'implemented-needs-preflight' }, path.join(root, 'reports/bad.json')), /implementation report/);
      assert.throws(() => publishPhase({ ...r, phase_result: 'needs-human' }, path.join(root, 'reports/bad.json')), /implementation report/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

test('stop-after-start-refusal publishes blocked or integrity stop before capture', () => {
  for (const status of ['blocked', 'needs-human']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-start-refused-'));
    try {
      const r = preCaptureReport(root, { kind: 'start-refused', command: 'node scripts/idea-gate.mjs check --mode approved ...',
        exit: 1, verdict: 'read-failed', reason: 'Проверка старта отказала' });
      r.phase_result = status;
      const out = publishPhase(r, path.join(root, 'reports/stop.json'));
      assert.deepEqual(out.criteria, []);
      assert.match(implementationComment(out).payload.body, /Проверка старта отказала/);
      assert.match(implementationComment(out).payload.body, /# Критерии приемки/);
      assert.doesNotMatch(implementationComment(out).payload.body, /Недостающие метки/);
      assert.throws(() => publishPhase({ ...r, kind: 'confirmation-request' }, path.join(root, 'reports/bad.json')), /invalid phase identity/);
      assert.throws(() => publishPhase({ ...r, pre_capture_stop: { ...r.pre_capture_stop, exit: 0, verdict: 'pass' } }, path.join(root, 'bad.json')), /implementation report/);
      const incomplete = { ...r, pre_capture_stop: { ...r.pre_capture_stop } }; delete incomplete.pre_capture_stop.verdict;
      assert.throws(() => publishPhase(incomplete, path.join(root, 'bad.json')), /implementation report/);
      capture(root);
      assert.throws(() => publishPhase(r, path.join(root, 'reports/bad.json')), /cannot replace an existing approved list/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('work-without-capture still refuses completed and ordinary stopped reports', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-no-capture-'));
  try {
    const r = report(root);
    fs.unlinkSync(path.join(root, 'reports/MONO-993-criteria-a1.json'));
    for (const phase_result of ['implemented-needs-preflight', 'blocked', 'needs-human', 'scope-drift-needs-handoff'])
      for (const kind of ['phase'])
        assert.throws(() => publishPhase({ ...r, kind, phase_result }, path.join(root, 'out.json')), /missing immutable/);
    const stop = preCaptureReport(root, { kind: 'capture-refused', issue_file: approvedIssue,
      command: 'capture-criteria', exit: 1, reason: 'Pretend refusal of valid input' });
    assert.throws(() => publishPhase(stop, path.join(root, 'stop.json')), /implementation report/);
    assert.throws(() => publishPhase({...stop,pre_capture_stop:{...stop.pre_capture_stop,source_text:'# Missing acceptance'}},
      path.join(root,'forged-source.json')), /implementation report/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('saved-capture-refusal survives source refresh or deletion without changing its published evidence', async () => {
  for (const change of ['refresh', 'delete']) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-saved-refusal-'));
    try {
      const source=path.join(root,'issue.md');
      fs.writeFileSync(source,fs.readFileSync('scripts/fixtures/implementation-missing-criteria-issue.md'));
      const candidate=preCaptureReport(root,{kind:'capture-refused',issue_file:source,command:'capture-criteria',exit:1,reason:'Раздел отсутствует'});
      const output=path.join(root,'reports/MONO-993-phase-code.json');
      const saved=publishPhase(candidate,output),body=implementationComment(saved).payload.body;
      if(change==='refresh')fs.writeFileSync(source,fs.readFileSync(approvedIssue));else fs.unlinkSync(source);
      assert.doesNotThrow(()=>validatePhase(saved));
      assert.equal(implementationComment(saved).payload.body,body,'the worker posts the original unchanged refusal comment');
      assert.deepEqual(publishPhase(saved,output),saved,'lost-response replay preserves the exact saved report');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  }
});

test('ambiguous-heading-level reports refusal without inventing missing labels', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-refusal-labels-'));
  try {
    const source=path.join(root,'ambiguous.md');
    fs.writeFileSync(source,fs.readFileSync('scripts/fixtures/implementation-ambiguous-criteria-issue.md','utf8')
      .replace('# Критерии приемки','## Критерии приемки ##'));
    assert.throws(()=>capture(root,source),/duplicate acceptance section/);
    const r=preCaptureReport(root,{kind:'capture-refused',issue_file:source,command:'capture-criteria',exit:1,reason:'Неоднозначный раздел'});
    const out=publishPhase(r,path.join(root,'reports/out.json'));
    assert.doesNotMatch(implementationComment(out).payload.body,/Недостающие метки/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
function capture(root, source = approvedIssue) {
  return captureCriteria({ root, issue: 'MONO-993', attempt: 1, issueFile: source });
}

function report(root, source = approvedIssue) {
  capture(root, source);
  const head = 'b'.repeat(40);
  return { issue: 'MONO-993', stage: 'mono-deliver', attempt: 1, packVersion: 'test', surfaceRevision: 4,
    phase: 'code', sequence: 1, kind: 'phase', head, phase_result: 'implemented-needs-preflight',
    summary: 'Справка исправлена. Передаю на проверку перед PR.', not_built: [], not_verified: [],
    criteria: ['Справка называет действующую команду', 'Список содержит все команды', 'Ошибочная команда объясняет исправление'].map(criterion => ({ criterion, done: true, outcome: 'confirmed',
      proof: 'Характеристика: вызов команды с --help', result: 'Команда завершилась с кодом 0', head,
      worktree_fingerprint: 'c'.repeat(64) })),
    linear_mutations_pending: [], capsule: { phase: 'code', head, open_queue: [], decisions: [], writable_roots: [root] } };
}

test('publication-missing-top-level-head refuses a capsule-only head before writing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-missing-report-head-'));
  try {
    const candidate = report(root), output = path.join(root, 'reports/MONO-993-phase-code.json');
    delete candidate.head;
    assert.throws(() => publishPhase(candidate, output, undefined, root), /invalid phase identity/);
    assert.equal(fs.existsSync(output), false);
    assert.equal(candidate.capsule.head, candidate.criteria[0].head, 'nested proof is present but cannot replace delivered identity');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const cases = [
  ['missing criteria', r => { delete r.criteria; }],
  ['empty criteria', r => { r.criteria = []; }],
  ['known broken behavior', r => { r.criteria[0].outcome = 'broken'; }],
  ['unfinished criterion', r => { r.criteria[0].done = false; r.criteria[0].outcome = 'unverified';
    r.not_verified = [{ what: r.criteria[0].criterion, why: 'Не сделано', risk: 'Старая команда' }]; }],
  ['nonboolean done', r => { r.criteria[0].done = 'true'; }],
  ['unknown outcome', r => { r.criteria[0].outcome = 'pass'; }],
  ['missing proof', r => { delete r.criteria[0].proof; }],
  ['missing observed result', r => { delete r.criteria[0].result; }],
  ['stale confirmed head', r => { r.criteria[0].head = 'a'.repeat(40); }],
  ['missing worktree fingerprint', r => { delete r.criteria[0].worktree_fingerprint; }],
  ['missing summary', r => { delete r.summary; }],
  ['missing not_built', r => { delete r.not_built; }],
  ['missing not_verified', r => { delete r.not_verified; }],
  ['unexplained unverified criterion', r => { r.criteria[0].outcome = 'unverified'; }],
];
for (const [name, mutate] of cases) test(`implementation-publication refuses ${name} before writing`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-code-report-'));
  try {
    const candidate = report(root); mutate(candidate);
    const output = path.join(root, 'reports/MONO-993-phase-code.json');
    assert.throws(() => publishPhase(candidate, output, undefined, root), /implementation report/);
    assert.equal(fs.existsSync(output), false);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, 'preserve previous report bytes\n');
    assert.throws(() => publishPhase(candidate, output, undefined, root), /implementation report/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve previous report bytes\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('implementation-publication accepts complete confirmed and explicitly unverified work through CLI', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-code-report-'));
  try {
    for (const outcome of ['confirmed', 'unverified']) {
      const caseRoot = path.join(root, outcome);
      const candidate = report(caseRoot); candidate.criteria[0].outcome = outcome;
      if (outcome === 'unverified') candidate.not_verified = [{ what: candidate.criteria[0].criterion,
        why: 'Нет доступа к установленному приложению', risk: 'Справка может расходиться с установленной версией' }];
      const input = path.join(root, `${outcome}.json`), output = path.join(root, outcome, 'reports/MONO-993-phase-code.json');
      fs.writeFileSync(input, JSON.stringify(candidate));
      const result = spawnSync(process.execPath, ['scripts/delivery-state.mjs', 'publish', '--report', input, '--output', output, '--root', caseRoot], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(output)).criteria, candidate.criteria);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('implementation-publication keeps broken and unfinished work visible as blocked, never confirmed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-code-report-'));
  try {
    for (const outcome of ['broken', 'unverified']) {
      const caseRoot = path.join(root, outcome);
      const candidate = report(caseRoot); candidate.phase_result = 'blocked'; candidate.criteria[0].outcome = outcome;
      candidate.criteria[0].done = false;
      if (outcome === 'unverified') candidate.not_verified = [{ what: candidate.criteria[0].criterion, why: 'Не сделано', risk: 'Критерий не выполнен' }];
      assert.equal(publishPhase(candidate, path.join(caseRoot, 'reports/MONO-993-phase-code.json'), undefined, caseRoot).phase_result, 'blocked');
    }
    const candidate = report(root); candidate.phase_result = 'blocked'; candidate.criteria[0].done = false;
    assert.throws(() => publishPhase(candidate, path.join(root, 'invalid.json'), undefined, root), /implementation report/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const [name, mutate] of [
  ['omitted approved criterion', r => r.criteria.splice(1, 1)],
  ['extra criterion', r => r.criteria.push({ ...r.criteria[0], criterion: 'Непросимый новый экран' })],
  ['reordered criteria', r => r.criteria.reverse()],
  ['reworded criterion', r => { r.criteria[0].criterion = 'Справка примерно верна'; }],
]) test(`approved-list publication refuses ${name} before any write`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-approved-list-'));
  try {
    const candidate = report(root); mutate(candidate);
    const output = path.join(root, 'reports/MONO-993-phase-code.json');
    assert.throws(() => publishPhase(candidate, output), /approved criteria/);
    assert.equal(fs.existsSync(output), false);
    fs.writeFileSync(output, 'preserve previous bytes');
    assert.throws(() => publishPhase(candidate, output), /approved criteria/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve previous bytes');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('approved-list publication accepts the exact list and whitespace-only changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-approved-list-'));
  try {
    for (const whitespace of [false, true]) {
      const caseRoot = path.join(root, String(whitespace));
      const candidate = report(caseRoot);
      if (whitespace) candidate.criteria[1].criterion = '  Список  содержит\nвсе команды  ';
      assert.deepEqual(publishPhase(candidate, path.join(caseRoot, 'reports/exact.json')).criteria, candidate.criteria);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('approved-list publication refuses missing state instead of trusting a report-supplied list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-approved-list-'));
  try {
    const candidate = report(root);
    fs.unlinkSync(path.join(root, 'reports/MONO-993-criteria-a1.json'));
    candidate.approved_criteria = candidate.criteria.map(x => x.criterion);
    assert.throws(() => publishPhase(candidate, path.join(root, 'reports/out.json')), /approved criteria/);
    assert.equal(fs.existsSync(path.join(root, 'reports/out.json')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('approved-list capture freezes dispatch and standalone Issue-start sources', () => {
  for (const lane of ['snapshot/issue-MONO-993.md', 'issue-start-read.md']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-approved-source-'));
    try {
      const source = path.join(root, lane);
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.copyFileSync(approvedIssue, source);
      const cli = spawnSync(process.execPath, ['scripts/delivery-state.mjs', 'capture-criteria', '--issue', 'MONO-993', '--attempt', '1', '--issue-file', source, '--root', root], { encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stderr);
      const state = JSON.parse(cli.stdout.split('\n')[0]), file = path.join(root, 'reports/MONO-993-criteria-a1.json');
      const bytes = fs.readFileSync(file);
      assert.deepEqual(state.criteria, ['Справка называет действующую команду', 'Список содержит все команды', 'Ошибочная команда объясняет исправление']);
      assert.deepEqual(capture(root, source), state);
      fs.appendFileSync(source, '\nEdited after start\n');
      assert.throws(() => capture(root, source), /immutable/);
      assert.deepEqual(fs.readFileSync(file), bytes);
      const alternate = path.join(root, 'other.md'); fs.copyFileSync(approvedIssue, alternate);
      assert.throws(() => capture(root, alternate), /immutable/);
      assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('approved-list deliberate breakage makes the omission regression red', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-approved-mutation-'));
  try {
    fs.cpSync(path.resolve('scripts'), path.join(root, 'scripts'), { recursive: true });
    const file = path.join(root, 'scripts/delivery-criteria.mjs');
    const source = fs.readFileSync(file, 'utf8');
    const comparison = "  if (reported.length !== state.criteria.length || reported.some((criterion, index) => criterion !== state.criteria[index]))\n    fail('report must contain the full ordered approved criteria list');";
    assert.ok(source.includes(comparison), 'mutation must target the actual comparison');
    fs.writeFileSync(file, source.replace(comparison, '  // Deliberate scratch breakage: skip the approved-list comparison.'));
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=approved-list publication refuses omitted approved criterion', 'scripts/implementation-report.test.mjs'], {
      cwd: root, encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')),
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Missing expected exception/);
    assert.match(result.stdout, /not ok.*omitted approved criterion/);
    assert.doesNotMatch(result.stdout + result.stderr, /ERR_MODULE_NOT_FOUND|SyntaxError/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const style of ['numbered-dot', 'numbered-parenthesis-indented']) test(`approved-list capture and publication accept ${style} Issue criteria`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-numbered-criteria-'));
  try {
    let body = fs.readFileSync('scripts/fixtures/implementation-numbered-issue.md', 'utf8');
    if (style === 'numbered-parenthesis-indented') body = body.replace(/^(\d+)\. /gm, '   $1) ');
    const source = path.join(root, 'issue-start.md'); fs.writeFileSync(source, body);
    const expected = ['AC1: Пустое имя отклоняется', 'AC2: Список сохраняет прежние заметки', 'AC3: Число заметок обновляется'];
    const candidate = report(root, source);
    assert.deepEqual(capture(root, source).criteria, expected);
    candidate.criteria = expected.map(criterion => ({ ...candidate.criteria[0], criterion }));
    assert.deepEqual(publishPhase(candidate, path.join(root, 'reports/out.json')).criteria.map(c=>c.criterion), expected);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('approved-list capture keeps nested and wrapped text within its parent criterion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-criteria-continuation-'));
  try {
    const source = path.join(root, 'issue-start.md');
    fs.writeFileSync(source, '# Критерии приемки\nГотово, когда:\n1. AC1: Первое условие\n   продолжается\n   * Деталь первого\n2. AC2: Второе условие\n');
    assert.deepEqual(capture(root, source).criteria, ['AC1: Первое условие продолжается * Деталь первого', 'AC2: Второе условие']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const style of ['English list', 'English numbered']) test(`approved-list canonical capture accepts ${style}`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-english-criteria-'));
  try {
    let body = fs.readFileSync('scripts/fixtures/implementation-english-issue.md', 'utf8');
    if (style === 'English numbered') { let n = 0; body = body.replace(/^- /gm, () => `${++n}. `); }
    const source = path.join(root, 'issue-start.md'); fs.writeFileSync(source, body);
    const cli = spawnSync(process.execPath, ['scripts/delivery-state.mjs', 'capture-criteria', '--issue', 'MONO-993', '--attempt', '1', '--issue-file', source, '--root', root], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const expected = ['AC1: Empty names are rejected', 'AC2: Existing notes are retained', 'AC3: The note count updates'];
    assert.deepEqual(JSON.parse(cli.stdout.split('\n')[0]).criteria, expected);
    const candidate = report(root, source);
    candidate.criteria = expected.map(criterion => ({ ...candidate.criteria[0], criterion }));
    assert.deepEqual(publishPhase(candidate, path.join(root, 'reports/out.json')).criteria.map(c => c.criterion), expected);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const name of ['missing-criteria', 'ambiguous-criteria', 'unsupported-language']) test(`approved-list canonical capture refuses ${name} before any write`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-canonical-refusal-'));
  try {
    const source = path.resolve(`scripts/fixtures/implementation-${name}-issue.md`);
    const cli = spawnSync(process.execPath, ['scripts/delivery-state.mjs', 'capture-criteria', '--issue', 'MONO-993', '--attempt', '1', '--issue-file', source, '--root', root], { encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stderr, /blocked/);
    for (const label of ['# Критерии приемки', 'Готово, когда:', '# Acceptance criteria', 'Done when:']) assert.ok(cli.stderr.includes(label), cli.stderr);
    assert.deepEqual(fs.readdirSync(root), [], 'refusal must precede even creation of delivery state directory');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('approved-list deliberate removal of English support makes the English regression red', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-english-mutation-'));
  try {
    fs.cpSync(path.resolve('scripts'), path.join(root, 'scripts'), { recursive: true });
    const file = path.join(root, 'scripts/delivery-criteria.mjs');
    const source = fs.readFileSync(file, 'utf8'), english = "  ['Acceptance criteria', 'Done when:'],\n";
    assert.ok(source.includes(english), 'mutation must target the English label pair');
    fs.writeFileSync(file, source.replace(english, ''));
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^approved-list canonical capture accepts English list$', 'scripts/implementation-report.test.mjs'], {
      cwd: root, encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')),
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /not ok.*canonical capture accepts English list/);
    assert.match(result.stdout, /approved criteria/);
    assert.doesNotMatch(result.stdout + result.stderr, /ERR_MODULE_NOT_FOUND|SyntaxError/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('implementation publication keeps environment notes optional and warns without dropping valid notes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-environment-report-'));
  try {
    const base = report(root);
    const cli = (command, args) => spawnSync(process.execPath, [
      path.resolve('scripts/delivery-state.mjs'), command, ...args,
    ], { encoding: 'utf8' });
    let sequence = base.sequence;
    const publish = (name, candidate) => {
      const input = path.join(root, `${name}.json`);
      const output = path.join(root, 'reports', `${name}.json`);
      fs.writeFileSync(input, JSON.stringify({ ...candidate, sequence: sequence++ }));
      const saved = cli('publish', ['--report', input, '--output', output]);
      assert.equal(saved.status, 0, saved.stderr);
      const comment = cli('comment', ['--report', output]);
      assert.equal(comment.status, 0, comment.stderr);
      return { warnings: saved.stderr, body: comment.stdout };
    };

    const legacy = publish('legacy', base);
    assert.equal(legacy.warnings, '');
    assert.doesNotMatch(legacy.body, /^Среда:/mu);
    assert.deepEqual(publish('empty', { ...base, environment_problems: [] }), legacy);

    const network = { what: ' Сбой DNS ', impact: 'Список не загрузился', workaround: 'Повторил запрос' };
    const clock = { what: 'Машина уснула', impact: 'Прогон прервался', workaround: 'Продолжил после пробуждения' };
    const networkLine = 'Среда: Сбой DNS; Список не загрузился; Повторил запрос';
    const clockLine = 'Среда: Машина уснула; Прогон прервался; Продолжил после пробуждения';
    const valid = publish('valid', { ...base, environment_problems: [network, clock] });
    assert.equal(valid.warnings, '');
    assert.ok(valid.body.includes(`\n\n${networkLine}\n\n${clockLine}\n\n`));
    assert.equal(valid.body.replace(`\n\n${networkLine}\n\n${clockLine}`, ''), legacy.body);

    const mixed = publish('mixed', {
      ...base, environment_problems: [null, { ...network, impact: ' ' }, network, { ...clock, what: 'Сон\nмашины' }],
    });
    assert.deepEqual(mixed.warnings.trim().split('\n').map(line => line.match(/environment_problems\[\d+\]/u)?.[0]),
      ['environment_problems[0]', 'environment_problems[1]', 'environment_problems[3]']);
    assert.equal(mixed.body.replace(`\n\n${networkLine}`, ''), legacy.body);

    const malformed = publish('malformed', { ...base, environment_problems: network });
    assert.match(malformed.warnings, /warning: environment_problems must be an array/u);
    assert.equal(malformed.body, legacy.body);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('implementation comment opens with the outcome for people and folds the machine fields last (MONO-559)', () => {
  const report = JSON.parse(fs.readFileSync('scripts/fixtures/short-code-report.json', 'utf8'));
  const body = implementationComment(report).payload.body, lines = body.split('\n'), fold = lines.indexOf('>>> **Для агента**');
  assert.equal(lines[0], 'Строка справки исправлена. Передаю на проверку перед PR. От владельца ничего не нужно.');
  assert.ok(fold > 0 && lines.at(-1) === '>>>' && lines[fold + 1] === '```text' && lines.at(-2) === '```');
  for (const field of ['phase_result=', 'head=', 'worktree=']) {
    assert.equal(lines.slice(0, fold).some(line => line.includes(field)), false, `${field} stays out of the human zone`);
    assert.ok(lines.slice(fold).some(line => line.includes(field)), `${field} sits in the fold`);
  }
  assert.match(body, /\n\nДоказательства\n- Справка называет действующую команду: confirmed\./);
  assert.doesNotMatch(body, /Не проверено|Найдена поломка|Не строил/, 'a section without lines is left out');
  const full = implementationComment({ ...report, criteria: [...report.criteria, { ...report.criteria[0], criterion: 'Пример запускается', outcome: 'broken', result: 'код 1' }],
    not_verified: [{ what: 'Windows', why: 'нет машины', risk: 'малый' }], not_built: [{ what: 'Перевод', reason: 'не просили' }] }).payload.body;
  assert.match(full, /\n\nНе проверено\n- Windows: нет машины\. Риск: малый\n\nНайдена поломка\n- Пример запускается: код 1\n\nДоказательства\n[\s\S]*\n\nНе строил\n- Перевод: не просили\n/);
  const asked = implementationComment({ ...report, phase_result: 'needs-human', question: 'Какой текст оставить?',
    capsule: { ...report.capsule, decisions: ['Сверка ```diff``` и ````md````'] } }).payload.body.split('\n');
  assert.match(asked[0], /От владельца: нужен ответ на вопрос ниже\.$/);
  assert.equal(asked[1], 'Вопрос: Какой текст оставить?');
  assert.equal(asked[asked.indexOf('>>> **Для агента**') + 1], '`````text', 'the fence outgrows every backtick run in the machine lines');
  assert.equal(asked.at(-2), '`````');
  const own = implementationComment({ ...report, summary: 'Готово. От владельца ничего.' }).payload.body;
  assert.equal(own.split('\n')[0], 'Готово. От владельца ничего.');
  const later = implementationComment({ ...report, summary: 'Готово.\nОт владельца ничего.' }).payload.body;
  assert.equal(later.split('\n')[0], 'Готово. От владельца ничего не нужно.', 'only the first line counts as the owner line');
  const line = 'Начал на Opus, продолжил на Astra: у Opus кончился лимит'; // MONO-1247
  const switched = implementationComment({ ...report, text: `${report.text ?? 'Готово'}\n${line}` }).payload.body.split('\n');
  assert.ok(switched.includes(line) && switched.indexOf(line) < switched.indexOf('>>> **Для агента**'), 'the owner sees the model change');
  const technical = implementationComment({ ...report, phase_result: 'blocked', question: 'Какой таймаут взять?',
    tests: { run: 'node --test scripts/x.test.mjs', result: 'зелёные' } }).payload.body.split('\n');
  assert.match(technical[0], / Нужен ответ на вопрос ниже\.$/, 'a technical question is not put to the owner');
  const agentFold = technical.indexOf('>>> **Для агента**');
  assert.ok(technical.indexOf('Проверки: node --test scripts/x.test.mjs') > agentFold, 'the check command sits in the fold');
  assert.ok(technical.indexOf('Результат проверок: зелёные') < agentFold);
});
