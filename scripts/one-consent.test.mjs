import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { checkIdea, checkResearch, checkResearchSnapshot, ideaFingerprint } from './idea-gate.mjs';
import { dispatchIdea, verifyIdeaArtifact } from './orchestrator/command-state.mjs';
import { prepareSnapshot } from './orchestrator/prepare-snapshot.mjs';
import { copyChainSnapshot } from './orchestrator/chain-snapshot.mjs';
import { ideaDispatchFixture, ideaProjectId } from './fixtures/idea-dispatch.mjs';
import { compositionFixture } from './test-fixtures/design-gate.mjs';
import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { copyPluginFixture } from './plugin-fixture.mjs';
import { fixtureGitEnv } from './fixtures/workbench.mjs';
import { guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
import { DEFAULT_CHILD_EMERGENCY_MS, waitForPidExit } from './test-fixtures/ready-barrier.mjs';

process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname;
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname;

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IDEA_GATE = fileURLToPath(new URL('./idea-gate.mjs', import.meta.url));
const projectId = '11111111-1111-1111-1111-111111111111';
const prdId = '22222222-2222-2222-2222-222222222222';
const specId = '33333333-3333-3333-3333-333333333333';
const researchId = '44444444-4444-4444-4444-444444444444';
const otherProjectId = '99999999-9999-9999-9999-999999999999';
const sha256 = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return file;
};
const cli = args => spawnSync(process.execPath, [IDEA_GATE, ...args], { encoding: 'utf8' });
const cfgRu = { languages: { linear: 'Russian' } };

const writeSnap = (dir, { id = projectId, createdAt = '2026-12-23T00:00:00.000Z', status = 'Ready', body, comments, approvalComment, issueKey = 'MONO-901', blockedBy = [], packageIssues, research = null }) => {
  write(path.join(dir, 'idea/project.json'), { id, createdAt, status, body, language: 'ru' });
  write(path.join(dir, 'idea/idea-records.json'), { complete: true, comments });
  write(path.join(dir, 'approval.md'), approvalComment.body);
  write(path.join(dir, 'approval.json'), { commentId: approvalComment.id, createdAt: approvalComment.createdAt, bodySha256: sha256(approvalComment.body) });
  write(path.join(dir, 'issue-context.json'), { issueId: `issue-${issueKey}`, issueKey, projectId: id, blockedBy, ...(packageIssues ? { packageIssues } : {}) });
  if (research) {
    const resObj = typeof research === 'string'
      ? { id: research, body: `Исследование готово.\n\n\`\`\`mono-research\n${JSON.stringify({ project: id, outcome: 'ready', reason: null, interface: true })}\n\`\`\`\n` }
      : research;
    write(path.join(dir, 'research/document.json'), { id: resObj.id, url: `https://linear.app/monotest/document/${resObj.id}`, projectId: id });
    write(path.join(dir, 'research/document.md'), resObj.body);
  }
  return dir;
};

const ideaDraft = [
  '## Что', 'Упростить запуск задач по одному согласию на идею.', '',
  '## Зачем', 'Сейчас: на каждом этапе нужен отдельный вопрос владельцу.', '',
  '## Образ результата', 'После одного «да» проект сам доходит до старта задач.', '',
  '## Неизвестные', '1. Нужно ли отдельно проверять старые записи согласий?',
].join('\n');

function recordIdeaComment(root, { id = projectId, consent, decision = 'Решение владельца: согласен, делаем.\n' } = {}) {
  const briefUrl = 'https://linear.app/monotest/document/brief-one-consent';
  const briefText = '## Суть сейчас\nОдно согласие на идею ведёт до старта.';
  const briefBody = `${briefText}\n\n\`\`\`mono-brief\n${JSON.stringify({ project: id })}\n\`\`\``;
  const out = path.join(root, `idea-out-${consent ?? 'default'}`);
  const config = write(path.join(root, 'config.json'), { projectName: 'Demo Product', languages: { linear: 'Russian' } });
  const run = cli([
    'record', '--draft', write(path.join(root, 'approved.md'), ideaDraft), '--project', id,
    '--brief', briefUrl, '--brief-draft', write(path.join(root, 'brief.md'), briefText),
    '--brief-read', write(path.join(root, 'brief-read.json'), { entities: [{ id: 'brief-1', entityName: 'Document', url: briefUrl, body: briefBody, parent: { type: 'Project', id }, trashed: false }] }),
    '--project-read', write(path.join(root, 'project-read.json'), { entities: [{ id, entityName: 'Project', identifier: 'P-MONO-900', name: 'Demo', status: { name: 'Idea' }, content: ideaDraft, url: 'https://linear.app/monotest/project/demo', trashed: false }] }),
    '--decision', write(path.join(root, 'decision.md'), decision),
    ...(consent ? ['--consent', consent] : []),
    '--config', config, '--out', out,
  ]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return { config, body: fs.readFileSync(path.join(out, 'body.md'), 'utf8'), comment: fs.readFileSync(path.join(out, 'comment.md'), 'utf8'), commentFile: path.join(out, 'comment.md') };
}

function createDispatchFixture(issueKey = 'MONO-901') {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-dispatch-')));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const root = path.join(scratch, 'root'), pack = path.join(scratch, 'pack'), repo = path.join(scratch, 'repo');
  const bin = path.join(scratch, 'bin'), snapshot = path.join(scratch, 'snapshot');
  const evidence = path.join(scratch, 'evidence'), config = path.join(repo, '.agents/mono-workflow.config.json');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const env = { ...clean, ...fixtureGitEnv, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const run = (command, args, cwd = repo, extra = {}) => spawnSync(command, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const pass = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.trim(); };
  for (const dir of [repo, bin, path.join(root, 'reports')]) fs.mkdirSync(dir, { recursive: true });
  copyPluginFixture(pack);
  write(path.join(bin, 'codex'), `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === 'debug') process.exit(1);\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"one-consent-fixture"}));setInterval(()=>{},1000);\n`);
  fs.chmodSync(path.join(bin, 'codex'), 0o700);
  write(path.join(bin, 'ps'), '#!/bin/sh\necho fixture-start\n');
  fs.chmodSync(path.join(bin, 'ps'), 0o700);
  const policy = JSON.parse(fs.readFileSync(path.join(checkout, '.agents/mono.config.json'), 'utf8'));
  policy.orchestration.transport = 'codex-cli';
  policy.models = { ...policy.models, roles: { ...policy.models?.roles, 'worker-default': { engine: 'codex' }, 'worker-complex': { engine: 'codex' } } };
  policy.ideaGate = { since: '2026-10-17' };
  policy.orchestration.dispatch = { product: 'one-consent-fixture', evidenceRoot: evidence, openDecisions: 0, lifecycle_moves: [], verification: { command: 'node', args: ['scripts/verify.mjs'] } };
  atomicJson(config, policy);
  write(path.join(repo, '.gitignore'), '.worktrees/\n.orchestrator/\n');
  pass(run('git', ['init', '-b', 'main']));
  pass(run('git', ['add', '.']));
  pass(run('git', ['commit', '-m', 'base']));
  const base = pass(run('git', ['rev-parse', 'HEAD']));
  const origin = path.join(scratch, 'origin.git');
  pass(run('git', ['init', '--bare', origin]));
  pass(run('git', ['remote', 'add', 'origin', origin]));
  pass(run('git', ['push', 'origin', 'main']));
  atomicJson(path.join(root, 'control.json'), { state: 'active' });
  atomicJson(path.join(root, 'workers.json'), {});
  const writable = path.join(scratch, 'writable.json');
  atomicJson(writable, []);
  const writeIssue = key => write(path.join(snapshot, `issue-${key}.md`), `# ${key}\n# Что сделать\nOne consent.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nR1, U1\n# Как проверить\nUnit test.\n# Ключевые контракты\nOne consent.\nРиск: standard\n`);
  writeIssue(issueKey);
  const dispatch = (key = issueKey, extra = {}) => run(process.execPath, [
    path.join(pack, 'scripts/orchestrator/dispatch.mjs'),
    '--issue', key, '--root', root, '--config', config, '--snapshot', snapshot,
    '--skills-root', pack, '--worker-writable-roots', writable,
  ], repo, extra);
  const retire = async () => {
    const workers = JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'));
    for (const entry of Object.values(workers)) {
      if (entry?.pid) await waitForPidExit(entry.pid, { signal: 'SIGTERM', graceMs: 10_000, timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    }
    atomicJson(path.join(root, 'workers.json'), {});
  };
  const cleanup = async () => {
    await retire();
    await reapScratch(scratch, { graceMs: 0 });
    catalog.unregister();
    fs.rmSync(scratch, { recursive: true, force: true });
  };
  return { scratch, root, repo, base, snapshot, writeIssue, dispatch, retire, cleanup };
}

test('MONO-1124 e2e: one Idea consent passes every gate from Idea through Research, PRD, Design, Tech, Handoff and real dispatch/launch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'product');
  const designHome = path.join(root, 'design');
  const productDesign = path.join(designHome, 'demo-product');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.mkdirSync(productDesign, { recursive: true });
  write(path.join(productDesign, 'memory.md'), `Репозиторий: ${repo}\n`);

  const recorded = recordIdeaComment(root);
  const config = write(path.join(repo, '.agents/mono-workflow.config.json'), { projectName: 'Demo Product', languages: { linear: 'Russian' } });
  assert.match(recorded.comment, /mono-idea: approved project=11111111-1111-1111-1111-111111111111 sha256=[a-f0-9]{64} consent=start/);

  const dump = path.join(root, 'dump');
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
  const prdUpdated = '2026-12-23T02:00:00.000Z';
  const prdBody = '## Кратко\n\nОдно согласие.\n\n## Требования\n\n- R1. Задачи стартуют сразу.\n';
  const specBody = '## Кратко\n\nБез лишних ворот.\n\n## Решения\n\n- U1. Принимаем by=idea.\n';
  const techPage = 'Вывод: принимаем by=idea по согласию на идею.\nТебе решить: необратимого нет.';

  write(path.join(dump, 'project.json'), {
    entities: [{
      id: projectId, entityName: 'Project', identifier: 'P-MONO-900', name: 'Demo',
      createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' },
      content: recorded.body, url: 'https://linear.app/monotest/project/demo', trashed: false,
    }],
  });
  write(path.join(dump, 'comments-1.request.json'), {});
  const writeComments = items => write(path.join(dump, 'comments-1.json'), {
    entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: items.length }, items } }],
  });
  writeComments([ideaComment]);

  // 1. Idea verify and Research/Discovery entry check pass with the single Idea consent.
  assert.equal(JSON.parse(cli(['verify', '--project', projectId, '--dump', dump, '--expect', recorded.commentFile, '--config', config]).stdout.trim().split('\n')[1]).code, 'pass');
  assert.match(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout, /^idea-gate: pass: pass /);

  // 2. Discovery records PRD route with by=idea.
  const prdComment = {
    id: 'prd-c2', createdAt: '2026-12-23T02:01:00.000Z',
    body: `PRD записан, дальше Design. От владельца ничего не нужно.\n\n>>> **Для агента**\n\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=${prdUpdated} design=needed next=design by=idea idea=idea-c1\n\`\`\`\n>>>`,
  };
  write(path.join(dump, 'prd.json'), { entities: [{ id: prdId, entityName: 'Document', body: prdBody, updatedAt: prdUpdated, parent: { type: 'Project', id: projectId }, trashed: false }] });
  writeComments([ideaComment, prdComment]);
  assert.deepEqual(JSON.parse(cli(['route', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout.trim().split('\n')[1]).requiredRecords, ['design']);

  // 3. Design records mockup with by=idea.
  fs.cpSync(new URL('./fixtures/design-gate/valid/approved', import.meta.url), path.join(productDesign, 'approved', projectId), { recursive: true });
  const { images } = compositionFixture(path.join(productDesign, 'approved', projectId), dump);
  const designComment = {
    id: 'design-c3', createdAt: '2026-12-23T03:00:00.000Z',
    body: `Макет записан. От владельца ничего не нужно.\n\n>>> **Для агента**\n\`\`\`text\nmono-design: approved project=${projectId} prd=${prdId} prd-updatedAt=${prdUpdated} canvas=https://example.test/design tool=paper images=${images} next=tech-evaluation by=idea idea=idea-c1\n\`\`\`\n>>>`,
  };
  writeComments([ideaComment, prdComment, designComment]);
  assert.equal(JSON.parse(cli(['design', '--mode', 'fresh', '--dump', dump, '--config', config, '--design-dir', designHome]).stdout.trim().split('\n')[1]).code, 'pass');

  // 4. Tech Evaluation records Tech Spec with by=idea.
  write(path.join(dump, 'tech-spec.json'), { entities: [{ id: specId, entityName: 'Document', body: specBody, updatedAt: '2026-12-23T04:00:00.000Z', parent: { type: 'Project', id: projectId }, trashed: false }] });
  const techComment = {
    id: 'tech-c4', createdAt: '2026-12-23T04:01:00.000Z',
    body: `Техническое решение записано.\n\n\`\`\`mono-tech-page\n${techPage}\n\`\`\`\n\n>>> **Для агента**\n\`\`\`text\nmono-tech: approved project=${projectId} prd=${prdId} prd-updatedAt=${prdUpdated} spec=${specId} spec-sha256=${sha256(specBody)} page-sha256=${sha256(techPage + '\n')} by=idea design=design-c3 idea=idea-c1\n\`\`\`\n>>>`,
  };
  writeComments([ideaComment, prdComment, designComment, techComment]);
  assert.equal(JSON.parse(cli(['tech', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout.trim().split('\n')[1]).code, 'pass');
  assert.equal(JSON.parse(cli(['route', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout.trim().split('\n')[1]).next, 'handoff');

  // 5. Handoff records package + start with by=idea idea=idea-c1, then runs REAL dispatch.mjs + launch.mjs + gate start + verifyIdeaArtifact.
  const pkgContent = [
    '## Кратко', 'Одно согласие.', '',
    '## Входы', '- Дизайн: запись mono-design design-c3', '',
    '## Задачи',
    '- T1. Сделать ворота; причина: цель; зависит от: нет; размер: S; покрывает: R1',
    '- T2. Доводка; причина: доводка; зависит от: T1; покрывает: R1',
  ].join('\n');
  const pkgHash = sha256(pkgContent + '\n');
  const pkgComment = {
    id: 'pkg-c5', createdAt: '2026-12-23T05:00:00.000Z',
    body: `Записана версия 1 пакета.\n\n\`\`\`\`\`mono-package\n${pkgContent}\n\`\`\`\`\`\n\n>>> **Для агента**\n\`\`\`text\nmono-package: recorded project=${projectId} version=1 previous=none class=new sha256=${pkgHash}\n\`\`\`\n>>>`,
  };
  const startBody = [
    'Старт работ записан по согласию на идею.', '',
    '>>> **Для агента**', '```text',
    `mono-package: start project=${projectId} record=pkg-c5 sha256=${pkgHash} issues=T1:MONO-901,T2:MONO-902 research=${researchId} by=idea idea=idea-c1`,
    'approval_status=approved', '```', '>>>',
  ].join('\n');
  const startComment = { id: 'start-c6', createdAt: '2026-12-23T05:01:00.000Z', body: startBody };
  const allComments = [ideaComment, prdComment, designComment, techComment, pkgComment, startComment];

  const f = createDispatchFixture('MONO-901');
  try {
    writeSnap(f.snapshot, { body: recorded.body, comments: allComments, approvalComment: startComment, issueKey: 'MONO-901', research: researchId });
    write(path.join(f.snapshot, 'project-brief.md'), 'Бриф.\n');
    write(path.join(f.snapshot, 'prd.md'), prdBody);
    write(path.join(f.snapshot, 'tech-spec.md'), specBody);
    const res = f.dispatch('MONO-901', { MONO_HOUSEKEEP_BACKGROUND: '1' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    // MONO-1180: a real dispatch also starts the background sweep (the fixture's fake ps makes it stop right away).
    const sweepLog = () => fs.readFileSync(path.join(f.root, 'cleanup.log'), 'utf8');
    for (let i = 0; i < 200 && !sweepLog(); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(sweepLog(), /process list unavailable/);
    const launched = JSON.parse(res.stdout.trim());
    const pins = JSON.parse(fs.readFileSync(launched.pins.file, 'utf8'));
    assert.equal(pins.idea.verdict, 'pass');
    assert.equal(pins.idea.recordId, 'idea-c1');
    assert.doesNotThrow(() => verifyIdeaArtifact(pins.idea, 'MONO-901'));
    await f.retire();

    // 6. Short-path real dispatch: mode=short by=idea idea=idea-c1 AND direct mono-idea consent=start pass without Research.
    const shortStartComment = { id: 'short-c7', createdAt: '2026-12-23T05:02:00.000Z', body: `Старт короткого пакета.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-903 by=idea idea=idea-c1\napproval_status=approved\n\`\`\`` };
    fs.rmSync(path.join(f.snapshot, 'research'), { recursive: true, force: true });
    fs.rmSync(path.join(f.snapshot, 'prd.md'), { force: true });
    fs.rmSync(path.join(f.snapshot, 'tech-spec.md'), { force: true });
    fs.rmSync(path.join(f.snapshot, 'project-brief.md'), { force: true });
    f.writeIssue('MONO-903');
    writeSnap(f.snapshot, { body: recorded.body, comments: [ideaComment, shortStartComment], approvalComment: shortStartComment, issueKey: 'MONO-903' });
    const shortRes = f.dispatch('MONO-903');
    assert.equal(shortRes.status, 0, shortRes.stderr + shortRes.stdout);
    assert.doesNotThrow(() => verifyIdeaArtifact(JSON.parse(fs.readFileSync(JSON.parse(shortRes.stdout.trim()).pins.file, 'utf8')).idea, 'MONO-903'));
    await f.retire();

    f.writeIssue('MONO-904');
    writeSnap(f.snapshot, { body: recorded.body, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-904' });
    const directRes = f.dispatch('MONO-904');
    assert.equal(directRes.status, 0, directRes.stderr + directRes.stdout);
    assert.doesNotThrow(() => verifyIdeaArtifact(JSON.parse(fs.readFileSync(JSON.parse(directRes.stdout.trim()).pins.file, 'utf8')).idea, 'MONO-904'));
  } finally { await f.cleanup(); }
});

test('MONO-1124 blocker 1: mode=short by=idea without mono-idea fails checkIdea and dispatchIdea', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-b1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const forgedShort = {
    id: 'short-no-idea', createdAt: '2026-12-23T05:00:00.000Z',
    body: `Старт без идеи.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea\napproval_status=approved\n\`\`\``,
  };
  const verdict = checkIdea({
    mode: 'approved',
    project: { id: projectId, createdAt: '2026-12-23T00:00:00.000Z', status: 'Ready', body: ideaDraft, language: 'ru' },
    records: { complete: true, comments: [forgedShort] },
    approval: { commentId: forgedShort.id, createdAt: forgedShort.createdAt, bodySha256: sha256(forgedShort.body), body: forgedShort.body },
    issueContext: { issueId: 'issue-901', issueKey: 'MONO-901', projectId },
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'no-record');

  const snap = writeSnap(path.join(root, 'snap'), { body: ideaDraft, comments: [forgedShort], approvalComment: forgedShort, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(snap, cfgRu, 'MONO-901'), /idea-gate: fail: no-record/);
});

test('MONO-1124 blocker 2: stale idea, wrong idea/project/issue, and status Idea fail route and dispatch', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-b2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root);
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
  const prdUpdated = '2026-12-23T02:00:00.000Z';
  const prdComment = {
    id: 'prd-c2', createdAt: '2026-12-23T02:01:00.000Z',
    body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=${prdUpdated} design=not-needed next=handoff by=idea idea=idea-c1\n\`\`\``,
  };
  const validStart = {
    id: 'start-c1', createdAt: '2026-12-23T03:00:00.000Z',
    body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-c1\napproval_status=approved\n\`\`\``,
  };
  const editedBody = recorded.body.replace('Упростить запуск задач', 'Совсем другой продукт');

  // 1. Stale project description fails route and direct Idea start, while recorded package start survives later edits (Rule D).
  const dump = path.join(root, 'dump-stale');
  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' }, content: editedBody, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [ideaComment, prdComment] }] });
  const staleRoute = cli(['route', '--mode', 'fresh', '--dump', dump]);
  assert.equal(staleRoute.status, 1);
  assert.equal(JSON.parse(staleRoute.stdout.trim().split('\n')[1]).code, 'stale');

  const staleSnap = writeSnap(path.join(root, 'snap-stale'), { body: editedBody, comments: [ideaComment, validStart], approvalComment: validStart, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(staleSnap, cfgRu, 'MONO-901').code, 'pass');
  const staleDirect = writeSnap(path.join(root, 'snap-stale-direct'), { body: editedBody, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(staleDirect, cfgRu, 'MONO-901'), /idea-gate: fail: stale/);

  // 2. Wrong or missing idea= on BOTH full and short by=idea start fails closed.
  for (const [label, body] of [
    ['short-wrong-idea', validStart.body.replace('idea=idea-c1', 'idea=idea-other')],
    ['short-missing-idea', validStart.body.replace(' idea=idea-c1', '')],
    ['full-wrong-idea', `\`\`\`text\nmono-package: start project=${projectId} record=pkg-1 sha256=${'a'.repeat(64)} issues=T1:MONO-901 research=${researchId} by=idea idea=idea-other\napproval_status=approved\n\`\`\``],
    ['full-missing-idea', `\`\`\`text\nmono-package: start project=${projectId} record=pkg-1 sha256=${'a'.repeat(64)} issues=T1:MONO-901 research=${researchId} by=idea\napproval_status=approved\n\`\`\``],
  ]) {
    const start = { id: `start-${label}`, createdAt: '2026-12-23T03:00:00.000Z', body };
    const snap = writeSnap(path.join(root, `snap-${label}`), { body: recorded.body, comments: [ideaComment, start], approvalComment: start, issueKey: 'MONO-901' });
    assert.throws(() => dispatchIdea(snap, cfgRu, 'MONO-901'), /idea-gate: fail: bad-record/, label);
  }

  // 3. Foreign project= in mono-package: start fails even with a valid mono-idea comment.
  const foreignStart = { id: 'start-foreign', createdAt: '2026-12-23T03:00:00.000Z', body: validStart.body.replace(projectId, otherProjectId) };
  const foreignSnap = writeSnap(path.join(root, 'snap-foreign'), { body: recorded.body, comments: [ideaComment, foreignStart], approvalComment: foreignStart, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(foreignSnap, cfgRu, 'MONO-901'), /idea-gate: fail: other-project/);

  // 4. Project returned to status Idea fails BOTH route and dispatchIdea.
  const ideaDump = path.join(root, 'dump-idea-status');
  write(path.join(ideaDump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Idea' }, content: recorded.body, trashed: false }] });
  write(path.join(ideaDump, 'comments-1.request.json'), {});
  write(path.join(ideaDump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [ideaComment, prdComment] }] });
  const ideaStatusRoute = cli(['route', '--mode', 'fresh', '--dump', ideaDump]);
  assert.equal(ideaStatusRoute.status, 1);
  assert.equal(JSON.parse(ideaStatusRoute.stdout.trim().split('\n')[1]).code, 'idea-status-blocked');

  const ideaStatusSnap = writeSnap(path.join(root, 'snap-idea-status'), { status: 'Idea', body: recorded.body, comments: [ideaComment, validStart], approvalComment: validStart, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(ideaStatusSnap, cfgRu, 'MONO-901'), /idea-gate: fail: idea-status-blocked/);

  // 5. Foreign issueKey not listed in issues= fails dispatchIdea.
  const wrongIssueSnap = writeSnap(path.join(root, 'snap-wrong-issue'), { body: recorded.body, comments: [ideaComment, validStart], approvalComment: validStart, issueKey: 'MONO-999' });
  assert.throws(() => dispatchIdea(wrongIssueSnap, cfgRu, 'MONO-999'), /idea-gate: fail: issue-not-in-start/);
});

test('MONO-1124 blocker 3: consent=defer allows preparation but blocks start until explicit owner resume', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-b3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deferred = recordIdeaComment(root, { consent: 'defer' });
  assert.match(deferred.comment, /mono-idea: approved project=11111111-1111-1111-1111-111111111111 sha256=[a-f0-9]{64} consent=defer/);

  const ideaComment = { id: 'idea-defer', createdAt: '2026-12-23T01:00:00.000Z', body: deferred.comment };
  const prdComment = {
    id: 'prd-defer', createdAt: '2026-12-23T02:00:00.000Z',
    body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=2026-12-23T01:30:00.000Z design=not-needed next=handoff by=idea idea=idea-defer\n\`\`\``,
  };
  const dump = path.join(root, 'dump');
  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' }, content: deferred.body, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [ideaComment, prdComment] }] });

  // Preparation passes under consent=defer.
  assert.equal(cli(['verify', '--project', projectId, '--dump', dump, '--expect', deferred.commentFile, '--config', deferred.config]).status, 0);
  assert.match(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', deferred.config]).stdout, /^idea-gate: pass: pass /);
  assert.equal(JSON.parse(cli(['route', '--mode', 'fresh', '--dump', dump, '--config', deferred.config]).stdout.trim().split('\n')[1]).next, 'handoff');

  // Work start is blocked under consent=defer (both by=idea start and direct Idea comment).
  const startByIdea = { id: 'start-defer', createdAt: '2026-12-23T03:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-defer\napproval_status=approved\n\`\`\`` };
  const deferSnap = writeSnap(path.join(root, 'snap-defer'), { body: deferred.body, comments: [ideaComment, startByIdea], approvalComment: startByIdea, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(deferSnap, cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);
  const deferDirect = writeSnap(path.join(root, 'snap-defer-direct'), { body: deferred.body, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(deferDirect, cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);

  // Explicit owner resume unblocks by=idea start.
  const resumeComment = { id: 'resume-1', createdAt: '2026-12-23T03:30:00.000Z', body: `Решение владельца: можно начинать.\n\n\`\`\`text\nmono-idea: resume project=${projectId} idea=idea-defer by=owner\n\`\`\`` };
  const resumedSnap = writeSnap(path.join(root, 'snap-resumed'), { body: deferred.body, comments: [ideaComment, resumeComment, startByIdea], approvalComment: startByIdea, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(resumedSnap, cfgRu, 'MONO-901').ok, true);

  // Explicit newer by=owner start also unblocks without separate resume.
  const ownerStart = { id: 'owner-start', createdAt: '2026-12-23T04:00:00.000Z', body: `Решение владельца: запускаем.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=owner\napproval_status=approved\n\`\`\`` };
  const ownerSnap = writeSnap(path.join(root, 'snap-owner'), { body: deferred.body, comments: [ideaComment, ownerStart], approvalComment: ownerStart, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(ownerSnap, cfgRu, 'MONO-901').ok, true);

  // Later mono-idea: defer overrides an earlier consent=start.
  const started = recordIdeaComment(root, { consent: 'start' });
  const startIdea = { id: 'idea-start', createdAt: '2026-12-23T01:00:00.000Z', body: started.comment };
  const laterDefer = { id: 'defer-later', createdAt: '2026-12-23T02:00:00.000Z', body: `Решение владельца: пока на паузу.\n\n\`\`\`text\nmono-idea: defer project=${projectId} idea=idea-start by=owner\n\`\`\`` };
  const afterDeferStart = { id: 'start-after-defer', createdAt: '2026-12-23T03:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-start\napproval_status=approved\n\`\`\`` };
  const laterDeferSnap = writeSnap(path.join(root, 'snap-later-defer'), { body: started.body, comments: [startIdea, laterDefer, afterDeferStart], approvalComment: afterDeferStart, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(laterDeferSnap, cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);
});

test('MONO-1167: postponed start line in an orchestrator-led Idea record holds the start until by=owner', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-postponed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root, { consent: 'start', decision: 'Решение владельца: да, но позже.\nВедёт оркестратор.\nСтарт работ за владельцем.\n' });
  const idea = { id: 'idea-postponed', createdAt: '2026-12-24T01:00:00.000Z', body: recorded.comment };
  const start = (by, hour) => ({ id: `start-${by}`, createdAt: `2026-12-24T0${hour}:00:00.000Z`, body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=${by}${by === 'idea' ? ' idea=idea-postponed' : ''}\napproval_status=approved\n\`\`\`` });
  const snap = (name, approval) => writeSnap(path.join(root, name), { body: recorded.body, comments: [idea, approval], approvalComment: approval });
  assert.throws(() => dispatchIdea(snap('held', start('idea', 2)), cfgRu, 'MONO-901'), /idea-gate: fail: owner-start-required/);
  assert.equal(dispatchIdea(snap('owner', start('owner', 3)), cfgRu, 'MONO-901').ok, true);
});

test('MONO-1124 blocker 4: legacy owner-only start restriction and revoked forward consent block start', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-b4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacyIdea = {
    id: 'legacy-idea-1', createdAt: '2026-11-15T10:00:00.000Z',
    body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(ideaDraft)}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${ideaDraft}\n\`\`\``,
  };
  const ownerOnlyComment = {
    id: 'handoff-only-1', createdAt: '2026-11-15T11:00:00.000Z',
    body: 'Ведёт оркестратор до Handoff: 15.11.2026. Старт работ за владельцем.',
  };

  // 1. Legacy Idea + "Старт работ за владельцем" refuses by=idea and by=orchestrator, allows newer by=owner.
  for (const by of ['idea', 'orchestrator']) {
    const start = {
      id: `start-${by}`, createdAt: '2026-12-23T01:00:00.000Z',
      body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=${by}${by === 'idea' ? ' idea=legacy-idea-1' : ''}\napproval_status=approved\n\`\`\``,
    };
    const snap = writeSnap(path.join(root, `owner-only-${by}`), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdea, ownerOnlyComment, start], approvalComment: start, issueKey: 'MONO-901' });
    assert.throws(() => dispatchIdea(snap, cfgRu, 'MONO-901'), /idea-gate: fail: owner-start-required/, by);
  }
  const explicitOwner = { id: 'start-owner', createdAt: '2026-12-23T02:00:00.000Z', body: `Решение владельца: стартуем.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=owner\napproval_status=approved\n\`\`\`` };
  const ownerAllowed = writeSnap(path.join(root, 'owner-only-ok'), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdea, ownerOnlyComment, explicitOwner], approvalComment: explicitOwner, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(ownerAllowed, cfgRu, 'MONO-901').ok, true);

  // 2. Legacy mono-forward: granted followed by mono-forward: revoked blocks BOTH forward start and by=idea start.
  const grant = { id: 'fwd-grant-1', createdAt: '2026-11-15T12:00:00.000Z', body: `\`\`\`text\nmono-forward: granted project=${projectId} scope=start prd=${prdId} prd-updatedAt=2026-11-15T11:30:00.000Z design=none by=owner\n\`\`\`` };
  const revoke = { id: 'fwd-revoke-1', createdAt: '2026-11-15T13:00:00.000Z', body: `\`\`\`text\nmono-forward: revoked project=${projectId} consent=fwd-grant-1\n\`\`\`\n\nПричина: владелец отозвал старт.` };
  const fwdStart = { id: 'start-fwd', createdAt: '2026-11-15T14:00:00.000Z', body: 'approval_status=approved\nРешение владельца: старт по согласию наперёд.\nСогласие наперёд: fwd-grant-1' };
  const fwdSnap = writeSnap(path.join(root, 'fwd-revoked'), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdea, grant, revoke, fwdStart], approvalComment: fwdStart, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(fwdSnap, cfgRu, 'MONO-901'), /idea-gate: fail: consent-revoked/);

  const ideaStartAfterRevoke = { id: 'start-after-revoke', createdAt: '2026-12-23T01:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=legacy-idea-1\napproval_status=approved\n\`\`\`` };
  const revokeBlocksIdea = writeSnap(path.join(root, 'fwd-revoked-idea'), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdea, grant, revoke, ideaStartAfterRevoke], approvalComment: ideaStartAfterRevoke, issueKey: 'MONO-901' });
  assert.throws(() => dispatchIdea(revokeBlocksIdea, cfgRu, 'MONO-901'), /idea-gate: fail: consent-revoked/);

  // Newer explicit by=owner start after revocation succeeds.
  const ownerAfterRevoke = writeSnap(path.join(root, 'fwd-revoked-owner-ok'), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdea, grant, revoke, explicitOwner], approvalComment: explicitOwner, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(ownerAfterRevoke, cfgRu, 'MONO-901').ok, true);
});

test('MONO-1124 blocker 5: direct Idea start and short package enforce Blocked by dependencies in real dispatch', async t => {
  const f = createDispatchFixture('MONO-902');
  try {
    const recorded = recordIdeaComment(f.scratch);
    const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };

    // 1. Direct Idea start on blocked task WITHOUT packageIssues fails closed (never silently drops Blocked by).
    writeSnap(f.snapshot, { body: recorded.body, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-902', blockedBy: ['MONO-901'] });
    const noMembers = f.dispatch('MONO-902');
    assert.notEqual(noMembers.status, 0);
    assert.match(noMembers.stderr, /Blocked by requires issues= in mono-package: start or packageIssues/);

    // 2. Direct Idea start WITH packageIssues blocks while predecessor MONO-901 has no merged report, passes once merged.
    writeSnap(f.snapshot, { body: recorded.body, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-902', blockedBy: ['MONO-901'], packageIssues: ['MONO-901', 'MONO-902'] });
    const unmerged = f.dispatch('MONO-902');
    assert.notEqual(unmerged.status, 0);
    assert.match(unmerged.stderr, /blocked: нет отчёта предшественницы MONO-901/);

    write(path.join(f.snapshot, 'predecessors/MONO-901/merge.json'), { issue: 'MONO-901', mergeCommit: f.base, head: 'a'.repeat(40) });
    write(path.join(f.snapshot, 'predecessors/MONO-901/code-report.json'), { issue: 'MONO-901', phase: 'code', phase_result: 'implemented-needs-preflight', head: 'a'.repeat(40), criteria: [{ criterion: 'OK' }] });
    const mergedDirect = f.dispatch('MONO-902');
    assert.equal(mergedDirect.status, 0, mergedDirect.stderr + mergedDirect.stdout);
    const directOut = JSON.parse(mergedDirect.stdout.trim());
    assert.equal(JSON.parse(fs.readFileSync(path.join(directOut.snapshot, 'chain.json'), 'utf8')).predecessors[0].issue, 'MONO-901');
    await f.retire();

    // 3. Automatic mode=short by=idea idea=idea-c1 with issues= enforces Blocked by and launches once merged.
    const shortStart = { id: 'short-chain', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901,T2:MONO-902 by=idea idea=idea-c1\napproval_status=approved\n\`\`\`` };
    writeSnap(f.snapshot, { body: recorded.body, comments: [ideaComment, shortStart], approvalComment: shortStart, issueKey: 'MONO-902', blockedBy: ['MONO-901'] });
    const chainResult = copyChainSnapshot(f.snapshot, fs.mkdtempSync(path.join(f.scratch, 'chain-out-')), 'MONO-902', shortStart.body, f.repo, f.base);
    assert.equal(chainResult.predecessors[0].issue, 'MONO-901');
  } finally { await f.cleanup(); }
});

test('MONO-1124 r2-5: Research gates only on outcome=hold and passes ready with scope-deferral prose', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-r2-5-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root);
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
  const startOf = (by, createdAt = '2026-12-23T03:00:00.000Z') => ({
    id: `start-${by}`, createdAt,
    body: `\`\`\`text\nmono-package: start project=${projectId} record=pkg-1 sha256=${'a'.repeat(64)} issues=T1:MONO-901 research=${researchId} by=${by}${by === 'idea' ? ' idea=idea-c1' : ''}\napproval_status=approved\n\`\`\``,
  });
  const writeDocSnap = (name, { comments, approvalComment, docBody, docUpdatedAt }) => {
    const dir = writeSnap(path.join(root, name), { body: recorded.body, comments, approvalComment });
    write(path.join(dir, 'research/document.json'), {
      id: researchId, url: `https://linear.app/monotest/document/${researchId}`, projectId,
      ...(docUpdatedAt ? { updatedAt: docUpdatedAt } : {}),
    });
    write(path.join(dir, 'research/document.md'), docBody);
    return dir;
  };

  // 1. outcome=hold blocks automatic start AND pre-Research owner start until a new owner decision after Research.
  const holdBody = `Исследование.\n\n\`\`\`mono-research\n${JSON.stringify({ project: projectId, outcome: 'hold', reason: 'не делать целиком', interface: false })}\n\`\`\``;
  for (const by of ['idea', 'orchestrator']) {
    const start = startOf(by);
    const snap = writeDocSnap(`hold-${by}`, { comments: [ideaComment, start], approvalComment: start, docBody: holdBody, docUpdatedAt: '2026-12-23T02:00:00.000Z' });
    const res = checkResearchSnapshot(snap, cfgRu);
    assert.equal(res.ok, false, by);
    assert.equal(res.code, 'research-needs-owner', by);
  }
  const ownerBefore = startOf('owner', '2026-12-23T01:30:00.000Z');
  assert.equal(checkResearchSnapshot(writeDocSnap('hold-owner-before', { comments: [ideaComment, ownerBefore], approvalComment: ownerBefore, docBody: holdBody, docUpdatedAt: '2026-12-23T02:00:00.000Z' }), cfgRu).code, 'research-needs-owner');

  const ownerAfter = startOf('owner', '2026-12-23T03:00:00.000Z');
  assert.equal(checkResearchSnapshot(writeDocSnap('hold-owner-after', { comments: [ideaComment, ownerAfter], approvalComment: ownerAfter, docBody: holdBody, docUpdatedAt: '2026-12-23T02:00:00.000Z' }), cfgRu).code, 'pass');

  const resumeAfter = { id: 'resume-after-hold', createdAt: '2026-12-23T02:30:00.000Z', body: `Решение владельца: делаем.\n\n\`\`\`text\nmono-idea: resume project=${projectId} idea=idea-c1 by=owner\n\`\`\`` };
  const ideaStartAfterHold = startOf('idea', '2026-12-23T03:00:00.000Z');
  assert.equal(checkResearchSnapshot(writeDocSnap('hold-resume-after', { comments: [ideaComment, resumeAfter, ideaStartAfterHold], approvalComment: ideaStartAfterHold, docBody: holdBody, docUpdatedAt: '2026-12-23T02:00:00.000Z' }), cfgRu).code, 'pass');

  // 2. Legitimate work PASSES: outcome=ready with prose mentioning partial deferral or "не делать" never blocks.
  for (const [label, prose] of [
    ['partial-defer', '**Совет: делать сейчас часть, остальное отложить.** Вторая фаза вне пакета.'],
    ['do-not-build-part', '**Совет:** не делать редкий кейс сейчас, отложить до следующего релиза.'],
    ['en-defer-part', '**Advice:** defer secondary integrations and ship core now.'],
  ]) {
    const readyBody = `Исследование.\n\n## Для Discovery\n\n${prose}\n\n\`\`\`mono-research\n${JSON.stringify({ project: projectId, outcome: 'ready', reason: null, interface: false })}\n\`\`\``;
    for (const by of ['idea', 'orchestrator']) {
      const start = startOf(by);
      const snap = writeDocSnap(`ready-${label}-${by}`, { comments: [ideaComment, start], approvalComment: start, docBody: readyBody, docUpdatedAt: '2026-12-23T02:00:00.000Z' });
      assert.equal(checkResearchSnapshot(snap, cfgRu).code, 'pass', `${label}/${by}`);
    }
  }
});

test('MONO-1124 item 9: inactive old Design/Tech records do not break route after renewed Idea and design=not-needed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-i9-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dump = path.join(root, 'dump');
  const idea1Body = ideaDraft;
  const idea2Body = ideaDraft.replace('Упростить запуск задач по одному согласию на идею.', 'Обновлённая идея без экранов.');
  const idea1 = { id: 'idea-1', createdAt: '2026-12-23T01:00:00.000Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(idea1Body)} consent=start\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${idea1Body}\n\`\`\`` };
  const oldDesign = { id: 'design-old', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-design: approved project=${projectId} prd=${prdId} prd-updatedAt=2026-12-23T01:30:00.000Z canvas=https://example.test/old tool=paper images=${'b'.repeat(64)} next=tech-evaluation by=idea idea=idea-1\n\`\`\`` };
  const oldTechPage = 'Вывод: старое решение.\nТебе решить: нет.';
  const oldTech = { id: 'tech-old', createdAt: '2026-12-23T02:30:00.000Z', body: `\`\`\`mono-tech-page\n${oldTechPage}\n\`\`\`\n\n\`\`\`text\nmono-tech: approved project=${projectId} prd=${prdId} prd-updatedAt=2026-12-23T01:30:00.000Z spec=${specId} spec-sha256=${'c'.repeat(64)} page-sha256=${sha256(oldTechPage + '\n')} by=idea design=design-old idea=idea-1\n\`\`\`` };
  const idea2 = { id: 'idea-2', createdAt: '2026-12-23T03:00:00.000Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(idea2Body)} consent=start\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${idea2Body}\n\`\`\`` };
  const prd2 = { id: 'prd-2', createdAt: '2026-12-23T03:30:00.000Z', body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=2026-12-23T03:20:00.000Z design=not-needed next=handoff by=idea idea=idea-2\n\`\`\`` };

  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' }, content: idea2Body, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [idea1, oldDesign, oldTech, idea2, prd2] }] });

  const route = cli(['route', '--mode', 'fresh', '--dump', dump]);
  assert.equal(route.status, 0, route.stdout + route.stderr);
  const parsed = JSON.parse(route.stdout.trim().split('\n')[1]);
  assert.deepEqual(parsed.requiredRecords, []);
  assert.equal(parsed.next, 'handoff');
});

test('MONO-1124 guards: bad consent token and foreign direct Idea consent in checkResearch fail closed', () => {
  const validIdea = {
    id: 'idea-real', createdAt: '2026-12-23T01:00:00.000Z',
    body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(ideaDraft)} consent=start\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${ideaDraft}\n\`\`\``,
  };
  assert.equal(checkIdea({
    mode: 'fresh',
    project: { id: projectId, createdAt: '2026-12-23T00:00:00.000Z', status: 'Idea', body: ideaDraft, language: 'ru' },
    records: { complete: true, comments: [{ ...validIdea, body: validIdea.body.replace('consent=start', 'consent=invalid') }] },
  }).code, 'bad-record');

  assert.equal(checkResearch({
    ideaVerdict: { ok: true, code: 'pass' },
    project: { id: projectId },
    issueContext: { projectId },
    since: '2026-10-19',
    approval: { createdAt: '2026-12-23T01:00:00.000Z' },
    approvalBody: validIdea.body.replace(projectId, otherProjectId),
  }).code, 'research-other-project');
});

test('MONO-1124 legacy: projects started on earlier versions with old consent records proceed without re-asking and reject foreign issue keys', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Legacy mono-idea: approved WITHOUT consent=start authorizes by=idea stages & start.
  const legacyIdeaBody = `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(ideaDraft)}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${ideaDraft}\n\`\`\``;
  const legacyIdeaComment = { id: 'legacy-idea-1', createdAt: '2026-11-15T10:00:00.000Z', body: legacyIdeaBody };
  const prdByIdea = {
    id: 'prd-new-1', createdAt: '2026-12-23T02:00:00.000Z',
    body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=2026-11-15T12:00:00.000Z design=not-needed next=handoff by=idea idea=legacy-idea-1\n\`\`\``,
  };
  const dump = path.join(root, 'legacy-dump');
  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-11-15T09:00:00.000Z', status: { name: 'Discovery' }, content: ideaDraft, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [legacyIdeaComment, prdByIdea] }] });

  const config = write(path.join(root, 'config.json'), { languages: { linear: 'Russian' } });
  assert.match(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout, /^idea-gate: pass: pass /);
  assert.equal(JSON.parse(cli(['route', '--mode', 'fresh', '--dump', dump, '--config', config]).stdout.trim().split('\n')[1]).next, 'handoff');

  const startComment = { id: 'start-legacy', createdAt: '2026-12-23T03:00:00.000Z', body: `Старт.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-910 by=idea idea=legacy-idea-1\napproval_status=approved\n\`\`\`` };
  const snapLegacy = writeSnap(path.join(root, 'snap-legacy'), { createdAt: '2026-11-15T09:00:00.000Z', body: ideaDraft, comments: [legacyIdeaComment, startComment], approvalComment: startComment, issueKey: 'MONO-910' });
  assert.equal(dispatchIdea(snapLegacy, cfgRu, 'MONO-910').ok, true);
  assert.equal(checkResearchSnapshot(snapLegacy, cfgRu).code, 'not-required');

  // 2. Old unrevoked forward-consent and by=owner/by=orchestrator starts pass without re-asking.
  for (const [issueKey, variant] of [
    ['MONO-911', 'approval_status=approved\nРешение владельца: старт по согласию наперёд.\nСогласие наперёд: c-forward'],
    ['MONO-911', `\`\`\`text\nmono-package: start project=${ideaProjectId} mode=short issues=T1:MONO-911 by=owner\napproval_status=approved\n\`\`\`\nРешение владельца: начинай.`],
    ['MONO-912', `\`\`\`text\nmono-package: start project=${ideaProjectId} mode=short issues=T1:MONO-912 by=orchestrator\napproval_status=approved\n\`\`\`\nПричина: делегированный проект.`],
  ]) {
    const dir = fs.mkdtempSync(path.join(root, 'old-start-'));
    ideaDispatchFixture(dir, issueKey, input => { input.body = variant; });
    assert.equal(dispatchIdea(dir, { ideaGate: { since: '2026-10-17' } }, issueKey).ok, true, variant);
  }
});

test('MONO-1124 r2-1: rules A-C apply to all start paths including pre-cutoff legacy projects', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-r2-1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preApproval = { id: 'pre-1', createdAt: '2026-10-16T23:00:00Z', body: 'Пакет одобрен' };
  const cfg = { ideaGate: { since: '2026-10-17' } };

  // Pre-cutoff project in Delivery without restrictions passes as legacy-before-cutoff.
  const okSnap = writeSnap(path.join(root, 'pre-ok'), { createdAt: '2026-10-16T00:00:00Z', status: 'Delivery', body: ideaDraft, comments: [preApproval], approvalComment: preApproval });
  assert.equal(dispatchIdea(okSnap, cfg, 'MONO-901').code, 'legacy-before-cutoff');

  // Canceled blocks ALL start paths (pre-cutoff, by=owner, by=orchestrator, by=idea).
  const preCanceled = writeSnap(path.join(root, 'pre-Canceled'), { createdAt: '2026-10-16T00:00:00Z', status: 'Canceled', body: ideaDraft, comments: [preApproval], approvalComment: preApproval });
  assert.throws(() => dispatchIdea(preCanceled, cfg, 'MONO-901'), /idea-gate: fail: idea-status-blocked/);
  for (const by of ['owner', 'orchestrator']) {
    const start = { id: `st-${by}-Canceled`, createdAt: '2026-12-23T02:00:00Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=${by}\napproval_status=approved\n\`\`\`` };
    const postCanceled = writeSnap(path.join(root, `post-${by}-Canceled`), { status: 'Canceled', body: ideaDraft, comments: [start], approvalComment: start });
    assert.throws(() => dispatchIdea(postCanceled, cfg, 'MONO-901'), /idea-gate: fail: idea-status-blocked/, `post/${by}/Canceled`);
  }

  // Rule B applies to pre-cutoff projects too (later defer, revoke, or owner-only blocks start).
  for (const [label, body, code] of [
    ['defer', `\`\`\`text\nmono-idea: defer project=${projectId} by=owner\n\`\`\``, 'start-deferred'],
    ['revoked', `\`\`\`text\nmono-forward: revoked project=${projectId}\n\`\`\``, 'consent-revoked'],
    ['owner-only', 'Ведёт оркестратор до Handoff: 17.10.2026. Старт работ за владельцем.', 'owner-start-required'],
  ]) {
    const restriction = { id: `rest-${label}`, createdAt: '2026-10-17T01:00:00Z', body };
    const snap = writeSnap(path.join(root, `pre-${label}`), { createdAt: '2026-10-16T00:00:00Z', status: 'Delivery', body: ideaDraft, comments: [preApproval, restriction], approvalComment: preApproval });
    assert.throws(() => dispatchIdea(snap, cfg, 'MONO-901'), new RegExp(`idea-gate: fail: ${code}`), label);
  }
});

test('MONO-1124 r2-2: rule B blocks granted -> defer -> start citing pre-pause consent even with by=owner', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-r2-2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root, { consent: 'start' });
  const idea1 = { id: 'idea-1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
  const grant = { id: 'fwd-grant-1', createdAt: '2026-12-23T01:30:00.000Z', body: `\`\`\`text\nmono-forward: granted project=${projectId} scope=start prd=${prdId} prd-updatedAt=2026-12-23T01:15:00.000Z design=none by=owner\n\`\`\`` };
  const defer = { id: 'defer-1', createdAt: '2026-12-23T02:00:00.000Z', body: `Решение владельца: на паузу.\n\n\`\`\`text\nmono-idea: defer project=${projectId} by=owner\n\`\`\`` };

  // 1. granted -> defer -> start by=owner citing pre-pause Согласие наперёд stays blocked.
  const ownerCitingFwd = {
    id: 'start-owner-fwd', createdAt: '2026-12-23T03:00:00.000Z',
    body: `Согласие наперёд: fwd-grant-1\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=owner\napproval_status=approved\n\`\`\``,
  };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'owner-fwd'), { body: recorded.body, comments: [idea1, grant, defer, ownerCitingFwd], approvalComment: ownerCitingFwd }), cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);

  // 2. granted -> defer -> legacy non-marker start citing pre-pause Согласие наперёд stays blocked.
  const legacyCitingFwd = { id: 'start-legacy-fwd', createdAt: '2026-12-23T03:00:00.000Z', body: 'approval_status=approved\nСогласие наперёд: fwd-grant-1' };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'legacy-fwd'), { body: recorded.body, comments: [idea1, grant, defer, legacyCitingFwd], approvalComment: legacyCitingFwd }), cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);

  // 3. idea-1 -> defer -> start by=owner citing pre-pause idea=idea-1 stays blocked.
  const ownerCitingIdea = {
    id: 'start-owner-idea', createdAt: '2026-12-23T03:00:00.000Z',
    body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=owner idea=idea-1\napproval_status=approved\n\`\`\``,
  };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'owner-idea'), { body: recorded.body, comments: [idea1, defer, ownerCitingIdea], approvalComment: ownerCitingIdea }), cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);

  // 4. defer -> legacy mono-idea without consent=start does NOT lift pause.
  const legacyAfterDefer = { id: 'idea-legacy-after', createdAt: '2026-12-23T02:30:00.000Z', body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(ideaDraft)}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${ideaDraft}\n\`\`\`` };
  const startLegacy = { id: 'start-after-legacy', createdAt: '2026-12-23T03:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-legacy-after\napproval_status=approved\n\`\`\`` };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'legacy-after-defer'), { body: ideaDraft, comments: [idea1, defer, legacyAfterDefer, startLegacy], approvalComment: startLegacy }), cfgRu, 'MONO-901'), /idea-gate: fail: start-deferred/);

  // 5. New explicit owner decision AFTER defer (resume or fresh by=owner without pre-pause citation) lifts pause.
  const freshOwner = { id: 'start-owner-fresh', createdAt: '2026-12-23T03:30:00.000Z', body: `Решение владельца: возобновляем.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=owner\napproval_status=approved\n\`\`\`` };
  assert.equal(dispatchIdea(writeSnap(path.join(root, 'fresh-owner-ok'), { body: recorded.body, comments: [idea1, grant, defer, freshOwner], approvalComment: freshOwner }), cfgRu, 'MONO-901').code, 'pass');
});

test('MONO-1124 r2-3: rule D checks freshness once on recording or direct Idea start, while recorded start survives later edits', async t => {
  const f = createDispatchFixture('MONO-901');
  try {
    const recorded = recordIdeaComment(f.scratch);
    const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
    const startComment = { id: 'start-pkg', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901,T2:MONO-902 by=idea idea=idea-c1\napproval_status=approved\n\`\`\`` };
    const editedBody = recorded.body.replace('Упростить запуск задач', 'Поздняя правка описания после старта пакета');

    // Negative: direct Idea start (no package start record) fails with stale when description changed.
    writeSnap(f.snapshot, { body: editedBody, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-901' });
    assert.throws(() => dispatchIdea(f.snapshot, cfgRu, 'MONO-901'), /idea-gate: fail: stale/);

    // Positive: once valid mono-package: start exists, later description edits do NOT stop retries OR remaining tasks.
    f.writeIssue('MONO-902');
    for (const key of ['MONO-901', 'MONO-902']) {
      writeSnap(f.snapshot, { body: editedBody, comments: [ideaComment, startComment], approvalComment: startComment, issueKey: key });
      const res = f.dispatch(key);
      assert.equal(res.status, 0, `${key}: ${res.stderr}${res.stdout}`);
      assert.doesNotThrow(() => verifyIdeaArtifact(JSON.parse(fs.readFileSync(JSON.parse(res.stdout.trim()).pins.file, 'utf8')).idea, key));
      await f.retire();
    }
  } finally { await f.cleanup(); }
});

test('MONO-1124 r2-4: verified Linear project cards pass identically across fresh, route, dispatch and verifyIdeaArtifact', async t => {
  const f = createDispatchFixture('MONO-901');
  try {
    const refUuid = '55555555-5555-4555-8555-555555555555';
    const refUrl = 'https://linear.app/monotest/project/neighbor-abcdef123456';
    const refEntity = { entities: [{ id: refUuid, entityName: 'Project', identifier: 'P-TEST-17', name: 'Соседний проект', url: refUrl, trashed: false }] };
    const refCard = `<project id="${refUuid}" label="Соседний проект" href="${refUrl}" />`;
    const draftWithKey = ideaDraft.replace('Упростить запуск задач по одному согласию на идею.', 'Упростить запуск задач вместе с P-TEST-17.');
    const bodyWithCard = draftWithKey.split('## Неизвестные')[0].replace('P-TEST-17', refCard);
    const ideaComment = {
      id: 'idea-card', createdAt: '2026-12-23T01:00:00.000Z',
      body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(draftWithKey)} consent=start\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${draftWithKey}\n\`\`\``,
    };
    const prdComment = {
      id: 'prd-card', createdAt: '2026-12-23T02:00:00.000Z',
      body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=2026-12-23T01:30:00.000Z design=not-needed next=handoff by=idea idea=idea-card\n\`\`\``,
    };
    const refFile = write(path.join(f.scratch, 'P-TEST-17.json'), refEntity);
    const dump = path.join(f.scratch, 'dump');
    const cfg = write(path.join(f.scratch, 'cfg.json'), cfgRu);
    write(path.join(dump, 'project.json'), {
      entities: [{ id: projectId, entityName: 'Project', identifier: 'P-MONO-900', name: 'Demo', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' }, content: bodyWithCard, url: 'https://linear.app/monotest/project/demo', trashed: false }],
    });
    write(path.join(dump, 'comments-1.request.json'), {});
    write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [ideaComment, prdComment] }] });

    // Without reference read: fresh, route, standalone check --mode approved, and dispatchIdea ALL return stale.
    assert.match(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg]).stdout, /fail: stale/);
    assert.equal(JSON.parse(cli(['route', '--mode', 'fresh', '--dump', dump, '--config', cfg]).stdout.trim().split('\n')[1]).code, 'stale');
    writeSnap(f.snapshot, { body: bodyWithCard, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-901' });
    assert.match(cli(['check', '--mode', 'approved', '--snapshot', f.snapshot, '--config', cfg]).stdout, /fail: stale/);
    assert.throws(() => dispatchIdea(f.snapshot, cfgRu, 'MONO-901'), /idea-gate: fail: stale/);

    // With verified reference read: fresh, route, standalone check --mode approved, real dispatch.mjs and verifyIdeaArtifact ALL pass!
    assert.match(cli(['check', '--mode', 'fresh', '--dump', dump, '--config', cfg, '--reference-read', refFile]).stdout, /pass: pass/);
    const routeOk = cli(['route', '--mode', 'fresh', '--dump', dump, '--config', cfg, '--reference-read', refFile]);
    assert.equal(routeOk.status, 0, routeOk.stdout + routeOk.stderr);
    assert.equal(JSON.parse(routeOk.stdout.trim().split('\n')[1]).next, 'handoff');

    write(path.join(f.snapshot, 'idea/references/P-TEST-17.json'), refEntity);
    assert.match(cli(['check', '--mode', 'approved', '--snapshot', f.snapshot, '--config', cfg]).stdout, /pass: pass/);
    const launched = f.dispatch('MONO-901');
    assert.equal(launched.status, 0, launched.stderr + launched.stdout);
    const pins = JSON.parse(fs.readFileSync(JSON.parse(launched.stdout.trim()).pins.file, 'utf8'));
    assert.doesNotThrow(() => verifyIdeaArtifact(pins.idea, 'MONO-901'));
    // Tampering with pinned reference read fails verifyIdeaArtifact.
    write(path.join(pins.idea.path, 'idea/references/P-TEST-17.json'), { entities: [{ ...refEntity.entities[0], identifier: 'P-TEST-99' }] });
    assert.throws(() => verifyIdeaArtifact(pins.idea, 'MONO-901'));
  } finally { await f.cleanup(); }
});

test('MONO-1124 r2-6: standalone check --mode approved enforces the same evaluateIdeaConsent rules', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-r2-6-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = write(path.join(root, 'cfg.json'), cfgRu);
  const started = recordIdeaComment(root, { consent: 'start' });
  const deferred = recordIdeaComment(root, { consent: 'defer' });
  const ideaStart = { id: 'idea-s', createdAt: '2026-12-23T01:00:00.000Z', body: started.comment };
  const ideaDefer = { id: 'idea-d', createdAt: '2026-12-23T01:00:00.000Z', body: deferred.comment };
  const runApproved = dir => cli(['check', '--mode', 'approved', '--snapshot', dir, '--config', cfg]);

  // 1. Standalone without approval.json (only idea/project.json + idea/idea-records.json):
  const bare = (name, { status = 'Ready', body = started.body, comments = [ideaStart] } = {}) => {
    const dir = path.join(root, name);
    write(path.join(dir, 'idea/project.json'), { id: projectId, createdAt: '2026-12-23T00:00:00.000Z', status, body, language: 'ru' });
    write(path.join(dir, 'idea/idea-records.json'), { complete: true, comments });
    return dir;
  };
  assert.match(runApproved(bare('ok-direct')).stdout, /pass: pass/);
  assert.match(runApproved(bare('status-idea', { status: 'Idea' })).stdout, /fail: idea-status-blocked/);
  assert.match(runApproved(bare('status-canceled', { status: 'Canceled' })).stdout, /fail: idea-status-blocked/);
  assert.match(runApproved(bare('deferred', { body: deferred.body, comments: [ideaDefer] })).stdout, /fail: start-deferred/);
  assert.match(runApproved(bare('stale-direct', { body: started.body.replace('Упростить', 'Сломать') })).stdout, /fail: stale/);

  // 2. Standalone with approval.json matches dispatchIdea verdicts.
  const validStart = { id: 'st-1', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-s\napproval_status=approved\n\`\`\`` };
  const wrongIssue = writeSnap(path.join(root, 'wrong-issue'), { body: started.body, comments: [ideaStart, validStart], approvalComment: validStart, issueKey: 'MONO-999' });
  assert.match(runApproved(wrongIssue).stdout, /fail: issue-not-in-start/);
  const okWithStart = writeSnap(path.join(root, 'ok-start'), { body: started.body, comments: [ideaStart, validStart], approvalComment: validStart, issueKey: 'MONO-901' });
  assert.match(runApproved(okWithStart).stdout, /pass: pass/);
});

test('MONO-1124 r2-extra: inactive old design does not break tech', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-r2-extra-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Old historical mono-design does NOT trigger stale-design in tech check when current PRD has design=not-needed.
  const dump = path.join(root, 'tech-dump');
  const recorded = recordIdeaComment(root);
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };
  const oldDesign = { id: 'design-old', createdAt: '2026-12-23T01:30:00.000Z', body: `\`\`\`text\nmono-design: approved project=${projectId} prd=${prdId} prd-updatedAt=2026-12-23T01:15:00.000Z canvas=https://example.test/old tool=paper images=${'b'.repeat(64)} next=tech-evaluation by=idea idea=idea-c1\n\`\`\`` };
  const prdUpdated = '2026-12-23T02:00:00.000Z';
  const prdComment = { id: 'prd-2', createdAt: '2026-12-23T02:01:00.000Z', body: `\`\`\`text\nmono-prd: approved project=${projectId} document=${prdId} updatedAt=${prdUpdated} design=not-needed next=tech-evaluation by=idea idea=idea-c1\n\`\`\`` };
  const specBody = '## Кратко\n\nБез дизайна.\n';
  const techPage = 'Вывод: дизайн не нужен.\nТебе решить: нет.';
  const techComment = { id: 'tech-2', createdAt: '2026-12-23T02:05:00.000Z', body: `\`\`\`mono-tech-page\n${techPage}\n\`\`\`\n\n\`\`\`text\nmono-tech: approved project=${projectId} prd=${prdId} prd-updatedAt=${prdUpdated} spec=${specId} spec-sha256=${sha256(specBody)} page-sha256=${sha256(techPage + '\n')} by=idea design=none idea=idea-c1\n\`\`\`` };
  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Discovery' }, content: recorded.body, trashed: false }] });
  write(path.join(dump, 'prd.json'), { entities: [{ id: prdId, entityName: 'Document', body: '## Кратко\nБез экранов.\n', updatedAt: prdUpdated, parent: { type: 'Project', id: projectId }, trashed: false }] });
  write(path.join(dump, 'tech-spec.json'), { entities: [{ id: specId, entityName: 'Document', body: specBody, updatedAt: '2026-12-23T02:04:00.000Z', parent: { type: 'Project', id: projectId }, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: [ideaComment, oldDesign, prdComment, techComment] }] });
  const techRes = cli(['tech', '--mode', 'fresh', '--dump', dump]);
  assert.equal(techRes.status, 0, techRes.stdout + techRes.stderr);
  assert.equal(JSON.parse(techRes.stdout.trim().split('\n')[1]).code, 'pass');
});

test('MONO-1124 compat-1: status Idea passes valid by=owner and by=orchestrator starts while Canceled and by=idea still block', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-c1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root, { consent: 'start' });
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };

  // Valid by=orchestrator and by=owner starts pass even when project status is still Idea, but fail in Canceled.
  for (const by of ['orchestrator', 'owner']) {
    const start = { id: `st-${by}`, createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=${by}\napproval_status=approved\n\`\`\`` };
    assert.equal(dispatchIdea(writeSnap(path.join(root, `${by}-idea`), { status: 'Idea', body: recorded.body, comments: [start], approvalComment: start }), cfgRu, 'MONO-901').code, 'pass', by);
    assert.throws(() => dispatchIdea(writeSnap(path.join(root, `${by}-canceled`), { status: 'Canceled', body: recorded.body, comments: [start], approvalComment: start }), cfgRu, 'MONO-901'), /idea-gate: fail: idea-status-blocked/, by);
  }
  // Autonomous path (by=idea and direct Idea consent) STILL blocks on status Idea.
  const ideaStart = { id: 'st-idea', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-c1\napproval_status=approved\n\`\`\`` };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'by-idea-idea'), { status: 'Idea', body: recorded.body, comments: [ideaComment, ideaStart], approvalComment: ideaStart }), cfgRu, 'MONO-901'), /idea-gate: fail: idea-status-blocked/);
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'direct-idea'), { status: 'Idea', body: recorded.body, comments: [ideaComment], approvalComment: ideaComment }), cfgRu, 'MONO-901'), /idea-gate: fail: idea-status-blocked/);
});

test('MONO-1124 compat-2: task added later outside issues= passes for by=owner and by=orchestrator while by=idea still blocks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-c2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorded = recordIdeaComment(root, { consent: 'start' });
  const ideaComment = { id: 'idea-c1', createdAt: '2026-12-23T01:00:00.000Z', body: recorded.comment };

  // Tasks added later to a started by=owner or by=orchestrator package pass (matches 0.81.0).
  for (const by of ['owner', 'orchestrator']) {
    const start = { id: `st-${by}`, createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} record=pkg-1 sha256=${'a'.repeat(64)} issues=T1:MONO-901 by=${by}\napproval_status=approved\n\`\`\`` };
    const snap = writeSnap(path.join(root, `added-${by}`), { body: recorded.body, comments: [ideaComment, start], approvalComment: start, issueKey: 'MONO-950' });
    assert.equal(dispatchIdea(snap, cfgRu, 'MONO-950').code, 'pass', by);
  }
  // Autonomous by=idea STILL blocks an issueKey outside issues=.
  const ideaStart = { id: 'st-idea', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=idea-c1\napproval_status=approved\n\`\`\`` };
  const snapIdea = writeSnap(path.join(root, 'added-idea'), { body: recorded.body, comments: [ideaComment, ideaStart], approvalComment: ideaStart, issueKey: 'MONO-950' });
  assert.throws(() => dispatchIdea(snapIdea, cfgRu, 'MONO-950'), /idea-gate: fail: issue-not-in-start/);
});

test('MONO-1124 compat-3: legacy bundled Idea approval with edited body and unreadable old Idea record pass valid by=owner/by=orchestrator starts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-c3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Legacy bundled mono-idea: approved + approval_status=approved (no consent=) on a project whose body lacks standard headings.
  const bundled = {
    id: 'legacy-bundled', createdAt: '2026-10-18T12:00:00.000Z',
    body: `approval_status=approved\n\n\`\`\`text\nmono-idea: approved project=${projectId} sha256=${ideaFingerprint(ideaDraft)}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${ideaDraft}\n\`\`\``,
  };
  const bodyWithoutHeadings = '## Что\nСтарое описание без остальных разделов.\n';
  const bundledSnap = writeSnap(path.join(root, 'bundled'), { createdAt: '2026-10-10T00:00:00.000Z', status: 'Delivery', body: bodyWithoutHeadings, comments: [bundled], approvalComment: bundled, issueKey: 'MONO-901' });
  assert.equal(dispatchIdea(bundledSnap, { ideaGate: { since: '2026-10-18' } }, 'MONO-901').code, 'pass');

  // 2. Unreadable old-format mono-idea comment (missing headings) does NOT block a valid by=owner or by=orchestrator start.
  const oldBrokenIdea = {
    id: 'old-idea-missing-heading', createdAt: '2026-12-20T01:00:00.000Z',
    body: `\`\`\`text\nmono-idea: approved project=${projectId} sha256=${'a'.repeat(64)}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n## Что\nТолько один раздел.\n\`\`\``,
  };
  for (const by of ['owner', 'orchestrator']) {
    const start = { id: `start-over-old-${by}`, createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} record=pkg-1 sha256=${'b'.repeat(64)} issues=T1:MONO-901 by=${by}\napproval_status=approved\n\`\`\`` };
    const snap = writeSnap(path.join(root, `old-idea-${by}`), { body: bodyWithoutHeadings, comments: [oldBrokenIdea, start], approvalComment: start, issueKey: 'MONO-901' });
    assert.equal(dispatchIdea(snap, cfgRu, 'MONO-901').code, 'pass', by);
  }
  // Autonomous by=idea STILL rejects unreadable Idea record.
  const startIdea = { id: 'start-over-old-idea', createdAt: '2026-12-23T02:00:00.000Z', body: `\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=old-idea-missing-heading\napproval_status=approved\n\`\`\`` };
  assert.throws(() => dispatchIdea(writeSnap(path.join(root, 'old-idea-by-idea'), { body: bodyWithoutHeadings, comments: [oldBrokenIdea, startIdea], approvalComment: startIdea, issueKey: 'MONO-901' }), cfgRu, 'MONO-901'), /idea-gate: fail: missing-heading/);
});

test('MONO-1433: Idea recorded without brief passes verify, dispatchIdea and checkResearchSnapshot for first short-package task', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-one-consent-nb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'idea-no-brief');
  const config = write(path.join(root, 'config.json'), { projectName: 'Demo Product', languages: { linear: 'Russian' } });
  const run = cli([
    'record', '--draft', write(path.join(root, 'approved.md'), ideaDraft), '--project', projectId,
    '--decision', write(path.join(root, 'decision.md'), 'Решение владельца: согласен.\nВедёт оркестратор.\n'),
    '--config', config, '--out', out,
  ]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
  const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');
  assert.ok(!/^Бриф:/m.test(comment));

  const ideaComment = { id: 'idea-nb-1', createdAt: '2026-12-23T01:00:00.000Z', body: comment };
  const dump = path.join(root, 'dump');
  write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-23T00:00:00.000Z', status: { name: 'Idea' }, content: body, trashed: false }] });
  write(path.join(dump, 'comments-1.request.json'), {});
  write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [ideaComment] } }] });
  const verified = cli(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', config]);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.equal(JSON.parse(verified.stdout.trim().split('\n')[1]).code, 'pass');

  const shortStart = { id: 'short-nb-1', createdAt: '2026-12-23T01:10:00.000Z', body: `Старт короткого пакета.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901,T2:MONO-902 by=idea idea=idea-nb-1\napproval_status=approved\n\`\`\`` };
  const shortSnap = writeSnap(path.join(root, 'snap-short'), { body, comments: [ideaComment, shortStart], approvalComment: shortStart, issueKey: 'MONO-901' });
  const shortVerdict = dispatchIdea(shortSnap, cfgRu, 'MONO-901');
  assert.equal(shortVerdict.code, 'pass');
  assert.equal(shortVerdict.recordId, ideaComment.id);
  assert.equal(checkResearchSnapshot(shortSnap, cfgRu, shortVerdict).code, 'not-required');

  const directSnap = writeSnap(path.join(root, 'snap-direct'), { body, comments: [ideaComment], approvalComment: ideaComment, issueKey: 'MONO-901' });
  const directVerdict = dispatchIdea(directSnap, cfgRu, 'MONO-901');
  assert.equal(directVerdict.code, 'pass');
  assert.equal(directVerdict.recordId, ideaComment.id);
  assert.equal(checkResearchSnapshot(directSnap, cfgRu, directVerdict).code, 'not-required');
});

test('MONO-1441 AC1: 5-section idea without unknowns passes record, verify, prepareSnapshot and dispatchIdea in RU and EN', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1441-short-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [linear, lang, draft, customHeadings] of [
    ['Russian', 'ru', '## Что\n\nПонятное описание.\n\n## Зачем\n\nВидно границы.\n\n## Образ результата\n\nЧитается за полминуты.\n\n## Что входит\n\n* Новые разделы\n\n## Что не входит\n\n* Правка старых проектов', null],
    ['English', 'en', '## What\n\nClear overview.\n\n## Why\n\nScope is visible.\n\n## Target outcome\n\nReadable in half a minute.\n\n## In scope\n\n* Scope sections\n\n## Out of scope\n\n* Editing old projects', null],
    ['English', 'en', '## Summary\n\nClear overview.\n\n## Motivation\n\nScope is visible.\n\n## Result\n\nReadable.\n\n## In scope\n\n* Scope sections\n\n## Out of scope\n\n* Old projects', { what: 'Summary', why: 'Motivation', outcome: 'Result', unknowns: 'Questions' }],
    ['French', 'fr', '## Quoi\n\nVue claire.\n\n## Pourquoi\n\nLimites visibles.\n\n## Résultat\n\nLisible.\n\n## Что входит\n\n* Новые разделы\n\n## Что не входит\n\n* Старые проекты', { what: 'Quoi', why: 'Pourquoi', outcome: 'Résultat', unknowns: 'Questions' }],
  ]) {
    const tag = `${lang}${customHeadings ? '-custom' : ''}`;
    const sub = path.join(root, tag);
    const cfgObj = { projectName: 'Demo', languages: { linear }, ...(customHeadings ? { ideaGate: { headings: customHeadings } } : {}) };
    const cfg = write(path.join(sub, 'config.json'), cfgObj);
    const out = path.join(sub, 'out');
    const decision = write(path.join(sub, 'decision.md'), 'Решение владельца: утверждаю.\nВедёт оркестратор.\nДо начала работы выясню: срок обновления.\n');
    const rec = cli(['record', '--draft', write(path.join(sub, 'draft.md'), draft), '--project', projectId, '--decision', decision, '--config', cfg, '--out', out]);
    assert.equal(rec.status, 0, `${tag} record: ${rec.stdout}${rec.stderr}`);
    const body = fs.readFileSync(path.join(out, 'body.md'), 'utf8');
    const comment = fs.readFileSync(path.join(out, 'comment.md'), 'utf8');

    const ideaComment = { id: `idea-${tag}`, createdAt: '2026-12-31T01:00:00.000Z', body: comment };
    const startComment = { id: `start-${tag}`, createdAt: '2026-12-31T01:05:00.000Z', body: `Старт.\n\n\`\`\`text\nmono-package: start project=${projectId} mode=short issues=T1:MONO-901 by=idea idea=${ideaComment.id}\napproval_status=approved\n\`\`\`` };
    const dump = path.join(sub, 'dump');
    write(path.join(dump, 'project.json'), { entities: [{ id: projectId, entityName: 'Project', createdAt: '2026-12-31T00:00:00.000Z', status: { name: 'Idea' }, content: body, trashed: false }] });
    write(path.join(dump, 'comments-1.request.json'), {});
    write(path.join(dump, 'comments-1.json'), { entities: [{ id: projectId, entityName: 'Project', trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [ideaComment] } }] });
    const ver = cli(['verify', '--project', projectId, '--dump', dump, '--expect', path.join(out, 'comment.md'), '--config', cfg]);
    assert.equal(ver.status, 0, `${tag} verify: ${ver.stdout}${ver.stderr}`);

    // Short package via prepareSnapshot -> dispatchIdea (both mode=short start and direct Idea start).
    const rawShort = write(path.join(sub, 'raw-short.json'), {
      entities: [
        { id: projectId, type: 'Project', entityName: 'Project', createdAt: '2026-12-31T00:00:00.000Z', status: 'Ready', content: body,
          comments: { page: { offset: 0, count: 2, totalCount: 2, hasMore: false }, items: [ideaComment, startComment] } },
        { id: '55555555-5555-4555-8555-555555555555', type: 'Issue', entityName: 'Issue', identifier: 'MONO-901', project: { id: projectId }, description: '# Коротко\nПервая задача.' },
      ],
    });
    const prepShort = prepareSnapshot({ issue: 'MONO-901', out: path.join(sub, 'snap-short'), approvalComment: startComment.id, config: cfg, inputs: [rawShort] });
    assert.equal(prepShort.ok, true, `${tag} prepareSnapshot(short): ${JSON.stringify(prepShort)}`);
    assert.equal(dispatchIdea(path.join(sub, 'snap-short'), cfgObj, 'MONO-901').recordId, ideaComment.id);

    const prepDirect = prepareSnapshot({ issue: 'MONO-901', out: path.join(sub, 'snap-direct'), approvalComment: ideaComment.id, config: cfg, inputs: [rawShort] });
    assert.equal(prepDirect.ok, true, `${tag} prepareSnapshot(direct): ${JSON.stringify(prepDirect)}`);
    assert.equal(dispatchIdea(path.join(sub, 'snap-direct'), cfgObj, 'MONO-901').recordId, ideaComment.id);

    // Direct Idea start fails closed as stale if a scope section is edited in the project body.
    const rawStale = write(path.join(sub, 'raw-stale.json'), {
      entities: [
        { id: projectId, type: 'Project', entityName: 'Project', createdAt: '2026-12-31T00:00:00.000Z', status: 'Ready', content: body.replace(/\* (Новые разделы|Scope sections)/, '* Изменено'),
          comments: { page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [ideaComment] } },
        { id: '55555555-5555-4555-8555-555555555555', type: 'Issue', entityName: 'Issue', identifier: 'MONO-901', project: { id: projectId }, description: '# Коротко\nПервая задача.' },
      ],
    });
    assert.equal(prepareSnapshot({ issue: 'MONO-901', out: path.join(sub, 'snap-stale'), approvalComment: ideaComment.id, config: cfg, inputs: [rawStale] }).code, 'stale');
  }
});
