import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { copyChainSnapshot, formatChainContext } from './orchestrator/chain-snapshot.mjs';

function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-chain-'));
  const source = path.join(root, 'source'), target = path.join(root, 'snapshot'), key = 'MONO-991';
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'merged predecessor');
  const base = git('rev-parse', 'HEAD'), approval = 'mono-package: start issues=T1:MONO-991,T2:MONO-993';
  fs.mkdirSync(target);
  write(path.join(source, 'issue-context.json'), { issueKey: 'MONO-993', blockedBy: [key, 'OTHER-1'] });
  const directory = path.join(source, 'predecessors', key);
  write(path.join(directory, 'merge.json'), { issue: key, mergeCommit: base, head: 'a'.repeat(40) });
  write(path.join(directory, 'code-report.json'), { issue: key, phase: 'code', phase_result: 'implemented-needs-preflight', head: 'a'.repeat(40), criteria: [{ criterion: 'Команда работает' }] });
  const copy = () => copyChainSnapshot(source, target, 'MONO-993', approval, root, base);
  try { run({ root, source, target, directory, key, base, write, copy }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
test('chain dispatch copies both final report and verified merged commit, only within the package', () => fixture(f => {
  const result = f.copy();
  assert.deepEqual(result.predecessors.map(p => [p.issue, p.mergeCommit, p.legacy]), [[f.key, f.base, false]]);
  assert.ok(fs.existsSync(path.join(f.target, 'predecessors', f.key, 'code-report.json')), 'the copied predecessor report must exist');
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'code-report.json')), fs.readFileSync(path.join(f.directory, 'code-report.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'merge.json'))).mergeCommit, f.base);
  assert.equal(fs.existsSync(path.join(f.target, 'predecessors/OTHER-1')), false);
}));
test('chain dispatch accepts an old report as input without a promised criteria list', () => fixture(f => {
  fs.unlinkSync(path.join(f.directory, 'code-report.json'));
  f.write(path.join(f.directory, 'code-report.md'), 'Код написан. Передан в Preflight.');
  assert.equal(f.copy().predecessors[0].legacy, true);
  assert.match(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'code-report.md'), 'utf8'), /Код написан/);
}));
test('chain dispatch supplies no predecessor files without a package predecessor', () => fixture(f => {
  f.write(path.join(f.source, 'issue-context.json'), { blockedBy: ['OTHER-1'] });
  assert.equal(f.copy(), null); assert.deepEqual(fs.readdirSync(f.target), []);
}));
test('chain dispatch accepts legacy JSON without a criteria or phase field', () => fixture(f => {
  f.write(path.join(f.directory, 'code-report.json'), { issue: f.key, stage: 'mono-implement', status: 'implemented-needs-preflight' });
  assert.equal(f.copy().predecessors[0].legacy, true);
}));
test('a project Issue without a declared package gets no chain input for an external blocker', () => fixture(f => {
  f.write(path.join(f.source, 'issue-context.json'), { blockedBy: ['OTHER-1'] });
  assert.equal(copyChainSnapshot(f.source, f.target, 'MONO-993', 'Approved project Issue', f.root, f.base), null);
  assert.deepEqual(fs.readdirSync(f.target), []);
}));
test('chain dispatch blocks missing reports and commits outside main', () => fixture(f => {
  fs.unlinkSync(path.join(f.directory, 'code-report.json'));
  assert.throws(f.copy, /blocked: нет отчёта предшественницы/);
  f.write(path.join(f.directory, 'code-report.md'), 'Старый отчёт');
  f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: 'a'.repeat(40) });
  assert.throws(f.copy, /not on dispatch main/);
  assert.deepEqual(fs.readdirSync(f.target), []);
}));

test('chain dispatch accepts an earlier code head when Preflight commits advance the merged head', () => fixture(f => {
  const git = (...args) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Preflight commit and review fix');
  const merged = git('rev-parse', 'HEAD');
  f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: merged, head: merged });
  f.write(path.join(f.directory, 'code-report.json'), { issue: f.key, phase: 'code', phase_result: 'implemented-needs-preflight', head: f.base, criteria: [{ criterion: 'Команда работает' }] });
  const result = copyChainSnapshot(f.source, f.target, 'MONO-993', 'mono-package: start issues=T1:MONO-991,T2:MONO-993', f.root, merged);
  assert.equal(result.predecessors[0].mergeCommit, merged);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'code-report.json'))).head, f.base);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'merge.json'))).head, merged);
}));

test('chain context strips only known bulky machine fields and preserves capsule.decisions and custom fields', () => fixture(f => {
  f.write(path.join(f.directory, 'code-report.json'), {
    issue: f.key, phase: 'code', phase_result: 'implemented-needs-preflight', head: f.base,
    summary: 'Добавлена миграция 0042.',
    criteria: [{ criterion: 'Миграция работает', done: true, outcome: 'confirmed' }],
    verification_items: ['Миграция работает'],
    not_verified: [{ what: 'Экран', why: 'Песочница', risk: 'Риск верстки' }],
    custom_contract: { version: 2, notes: 'Неизвестное поле должно сохраниться' },
    linear_mutations_pending: [{ body: 'P'.repeat(12000) }],
    superseded_reports: ['old.json'],
    capsule: {
      decisions: ['Выбран fallback для v1 на один релиз'],
      open_queue: [{ body: 'Q'.repeat(12000) }],
      pendingPreviousPhase: [{ body: 'R'.repeat(12000) }],
      confirmed_queue: [{ body: 'S'.repeat(12000) }],
      writable_roots: ['/tmp/x'],
    },
  });
  const finalSnap = path.join(f.root, 'final-snapshot');
  const formatted = formatChainContext(f.copy(), finalSnap);
  const pred = formatted.predecessors[0];
  const parsed = JSON.parse(pred.body);
  assert.equal(pred.reportPath, path.join(finalSnap, 'predecessors', f.key, 'code-report.json'));
  assert.deepEqual(parsed.capsule, { decisions: ['Выбран fallback для v1 на один релиз'] });
  assert.deepEqual(parsed.custom_contract, { version: 2, notes: 'Неизвестное поле должно сохраниться' });
  assert.equal(parsed.not_verified[0].risk, 'Риск верстки');
  assert.equal('linear_mutations_pending' in parsed, false);
  assert.deepEqual(parsed.verification_items, ['Миграция работает']);
  assert.equal('superseded_reports' in parsed, false);
  const onDisk = JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'code-report.json'), 'utf8'));
  assert.equal(onDisk.capsule.open_queue[0].body.length, 12000);
}));

test('chain context keeps .md, corrupt JSON, and unknown JSON formats verbatim with reportPath', () => fixture(f => {
  const finalSnap = path.join(f.root, 'final-snapshot');
  // 1. Markdown with arbitrary custom headings stays verbatim
  fs.unlinkSync(path.join(f.directory, 'code-report.json'));
  const md = '# Произвольный заголовок\n## Нестандартный раздел\nЗначение X=42.\n';
  f.write(path.join(f.directory, 'code-report.md'), md);
  const mdPred = formatChainContext(f.copy(), finalSnap).predecessors[0];
  assert.equal(mdPred.body, md);
  assert.equal(mdPred.reportPath, path.join(finalSnap, 'predecessors', f.key, 'code-report.md'));
  // 2. Corrupt JSON does not crash and stays verbatim
  f.write(path.join(f.directory, 'code-report.json'), '{"issue": "MONO-991", broken');
  const corruptPred = formatChainContext(f.copy(), finalSnap).predecessors[0];
  assert.equal(corruptPred.legacy, true);
  assert.equal(corruptPred.body, '{"issue": "MONO-991", broken');
  // 3. Unknown non-object JSON stays verbatim
  f.write(path.join(f.directory, 'code-report.json'), '["произвольный массив"]');
  const arrayPred = formatChainContext(f.copy(), finalSnap).predecessors[0];
  assert.equal(arrayPred.body, '["произвольный массив"]');
  // 4. Unknown JSON objects without report fields stay verbatim (never fail as invalid code report)
  for (const raw of ['{"owner_decision":"оставить запасной путь"}', '{}']) {
    f.write(path.join(f.directory, 'code-report.json'), raw);
    const objPred = formatChainContext(f.copy(), finalSnap).predecessors[0];
    assert.equal(objPred.legacy, true);
    assert.equal(objPred.body, raw);
  }
}));

test('chain context handles empty report without crashing while keeping ownership and mergeCommit checks', () => fixture(f => {
  f.write(path.join(f.directory, 'code-report.json'), '   \n\t  ');
  const pred = formatChainContext(f.copy(), path.join(f.root, 'final')).predecessors[0];
  assert.equal(pred.body, 'отчёт пустой');
  assert.equal(pred.reportPath, path.join(f.root, 'final/predecessors', f.key, 'code-report.json'));
  // Ownership check still refuses valid JSON belonging to another issue
  f.write(path.join(f.directory, 'code-report.json'), { issue: 'OTHER-9', phase: 'code', phase_result: 'implemented-needs-preflight', criteria: [] });
  assert.throws(f.copy, /invalid final code report/);
}));

test('chain context truncates oversized predecessor body with explicit path notice', () => fixture(f => {
  f.write(path.join(f.directory, 'code-report.json'), {
    issue: f.key, phase: 'code', phase_result: 'implemented-needs-preflight', head: f.base,
    summary: 'Кратко', criteria: [{ criterion: 'C1' }], text: 'Длинный текст '.repeat(200),
  });
  const finalSnap = path.join(f.root, 'final-snapshot');
  const pred = formatChainContext(f.copy(), finalSnap, 200).predecessors[0];
  assert.ok(pred.body.endsWith(`\nсокращено, полный отчёт: ${path.join(finalSnap, 'predecessors', f.key, 'code-report.json')}`));
  assert.ok(pred.body.length < 360);
}));

test('chain dispatch accepts a finished unified single report (phase=ship, status=green) and rejects parked/preflight', () => fixture(f => {
  f.write(path.join(f.directory, 'code-report.json'), {
    issue: f.key, stage: 'mono-deliver', attempt: 1, phase: 'ship', sequence: 2, kind: 'phase',
    status: 'green', phase_result: 'green', head: f.base,
    summary: 'Готово в одном отчёте.',
    criteria: [{ criterion: 'Команда работает', done: true, outcome: 'confirmed' }],
    capsule: { phase: 'ship', head: f.base, decisions: ['решение из code'], writable_roots: ['/tmp/x'] },
  });
  const pred = formatChainContext(f.copy(), path.join(f.root, 'final')).predecessors[0];
  assert.equal(pred.legacy, false);
  const parsed = JSON.parse(pred.body);
  assert.equal(parsed.summary, 'Готово в одном отчёте.');
  assert.deepEqual(parsed.capsule, { phase: 'ship', head: f.base, decisions: ['решение из code'] });

  for (const bad of [
    { issue: f.key, phase: 'ship', status: 'parked', phase_result: 'blocked', criteria: [] },
    { issue: f.key, phase: 'preflight', phase_result: 'ready', criteria: [] },
  ]) {
    f.write(path.join(f.directory, 'code-report.json'), bad);
    assert.throws(f.copy, /invalid final code report/);
  }
}));

test('MONO-1403: chain snapshot matches renamed issue and blocker by number against old-key start list and old-key predecessor folder', () => fixture(f => {
  const approval = 'mono-package: start issues=T1:TEST-991,T2:TEST-993';
  // Predecessor was merged under old key MONO-991 (existing f.directory with merge.json + code-report.json); Linear now returns REN-991.
  f.write(path.join(f.source, 'issue-context.json'), { issueKey: 'REN-993', blockedBy: ['REN-991', 'OTHER-1'] });
  const result = copyChainSnapshot(f.source, f.target, 'REN-993', approval, f.root, f.base);
  assert.deepEqual(result.predecessors.map(p => p.issue), ['REN-991']);
  assert.equal(fs.existsSync(path.join(f.target, 'predecessors/REN-991/merge.json')), true);
  assert.equal(fs.existsSync(path.join(f.target, 'predecessors/OTHER-1')), false);

  f.write(path.join(f.directory, 'merge.json'), { issue: 'MONO-992', mergeCommit: f.base, head: 'a'.repeat(40) });
  assert.throws(() => copyChainSnapshot(f.source, f.target, 'REN-993', approval, f.root, f.base), /invalid predecessor/);

  assert.throws(() => copyChainSnapshot(f.source, f.target, 'REN-999', approval, f.root, f.base), /approved package Issue set/);
  f.write(path.join(f.source, 'issue-context.json'), { issueKey: 'REN-993', blockedBy: ['TEST-993'] });
  assert.throws(() => copyChainSnapshot(f.source, f.target, 'REN-993', approval, f.root, f.base), /cannot depend on itself/);
}));

test('MONO-1468: cross-repo predecessor merge.json checks default branch via GitHub API and keeps same-repo local', () => fixture(f => {
  const git = (...args) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('remote', 'add', 'origin', 'https://github.com/example/product-a.git');
  const otherCommit = 'b'.repeat(40);
  const calls = [];
  const runCopy = ghJson => copyChainSnapshot(f.source, f.target, 'MONO-993', 'mono-package: start issues=T1:MONO-991,T2:MONO-993', f.root, f.base, { ghJson });

  // 1. Same repo (case-insensitive): stays local, zero GitHub API calls.
  f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: f.base, head: 'a'.repeat(40), repo: 'Example/Product-A' });
  const sameRes = runCopy((...args) => { calls.push(args); throw new Error('must not call GitHub for same repo'); });
  assert.equal(calls.length, 0);
  assert.equal(sameRes.predecessors[0].mergeCommit, f.base);

  // 2. Other repo with commit on its default branch: verifies via read-only GET and copies report.
  fs.rmSync(f.target, { recursive: true, force: true }); fs.mkdirSync(f.target);
  f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: otherCommit, head: otherCommit, repo: 'example/product-b' });
  const okCalls = [];
  const otherOk = runCopy((...args) => {
    okCalls.push(args);
    if (args.includes('repos/example/product-b')) return { default_branch: 'main' };
    if (args.includes(`repos/example/product-b/compare/${otherCommit}...main?per_page=1`)) return { status: 'ahead' };
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  });
  assert.equal(okCalls.length, 2);
  assert.equal(otherOk.predecessors[0].mergeCommit, otherCommit);
  assert.equal(otherOk.predecessors[0].repo, 'example/product-b');
  assert.ok(fs.existsSync(path.join(f.target, 'predecessors', f.key, 'code-report.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'merge.json'), 'utf8')).repo, 'example/product-b');

  // 3. Other repo where commit is NOT on default branch (diverged / behind / 404 on compare): distinct error.
  fs.rmSync(f.target, { recursive: true, force: true }); fs.mkdirSync(f.target);
  for (const stub of [
    (...args) => args.includes('repos/example/product-b') ? { default_branch: 'main' } : { status: 'diverged' },
    (...args) => args.includes('repos/example/product-b') ? { default_branch: 'main' } : { status: 'behind' },
    (...args) => {
      if (args.includes('repos/example/product-b')) return { default_branch: 'main' };
      throw new Error('gh: Not Found (HTTP 404)');
    },
  ]) {
    assert.throws(() => runCopy(stub), /not on example\/product-b default branch/i);
  }
  assert.deepEqual(fs.readdirSync(f.target), []);

  // 4. Unavailable repo (cannot reach/read repo or compare 500): distinct error from missing commit.
  for (const stub of [
    () => { throw new Error('gh: Could not resolve host: api.github.com'); },
    (...args) => {
      if (args.includes('repos/example/product-b')) return { default_branch: 'main' };
      throw new Error('gh: HTTP 503 Service Unavailable');
    },
  ]) {
    assert.throws(() => runCopy(stub), /cannot verify predecessor merge in example\/product-b/i);
  }
  assert.deepEqual(fs.readdirSync(f.target), []);

  // 5. Invalid repo format: refused BEFORE any GitHub call.
  for (const badRepo of ['', '   ', 'no-slash', 'a/b/c', '../evil', 'owner/..', './repo', 'https://github.com/a/b', 'owner/repo?x=1', 'owner/repo;id', 42, null]) {
    let called = false;
    f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: otherCommit, head: otherCommit, repo: badRepo });
    assert.throws(() => runCopy(() => { called = true; return {}; }), /invalid predecessor repo/i);
    assert.equal(called, false, `must not call GitHub for bad repo ${JSON.stringify(badRepo)}`);
  }

  // 6. Repo slug containing "404" failing with HTTP 503 must report unavailable, not missing commit.
  fs.rmSync(f.target, { recursive: true, force: true }); fs.mkdirSync(f.target);
  f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: otherCommit, head: otherCommit, repo: 'example/repo-404' });
  assert.throws(() => runCopy((...args) => {
    if (args.includes('repos/example/repo-404')) return { default_branch: 'main' };
    throw new Error('gh: GET repos/example/repo-404/compare/...: Service Unavailable (HTTP 503)');
  }), /cannot verify predecessor merge in example\/repo-404/i);

  // 7. Verified merge.json content is written from memory (no second read / TOCTOU swap on copy).
  fs.rmSync(f.target, { recursive: true, force: true }); fs.mkdirSync(f.target);
  const originalMerge = { issue: f.key, mergeCommit: otherCommit, head: otherCommit, repo: 'example/product-b' };
  f.write(path.join(f.directory, 'merge.json'), originalMerge);
  runCopy((...args) => {
    if (args.includes('repos/example/product-b')) return { default_branch: 'main' };
    f.write(path.join(f.directory, 'merge.json'), { issue: f.key, mergeCommit: 'f'.repeat(40), head: 'f'.repeat(40), repo: 'example/tampered' });
    return { status: 'ahead' };
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.target, 'predecessors', f.key, 'merge.json'), 'utf8')), originalMerge);
}));
