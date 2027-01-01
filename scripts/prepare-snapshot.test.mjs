import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { prepareSnapshot } from './orchestrator/prepare-snapshot.mjs';
import { dispatchIdea } from './orchestrator/command-state.mjs';
import { ideaFingerprint } from './idea-gate.mjs';
import { disableGitAutoMaintenance } from './runtime.mjs';

const PROJ = '11111111-1111-4111-8111-111111111111', ISSUE_ID = '33333333-3333-4333-8333-333333333333';
const CLI = path.resolve('scripts/orchestrator/prepare-snapshot.mjs');
const BODY = '## Что\nКороткая доработка.\n\n## Зачем\nБыстрый старт.\n\n## Образ результата\nСнимок собирается одной командой.';
const SNAP = `${BODY}\n\n## Неизвестные\n1. Нет.`;
const SHA = ideaFingerprint(SNAP, 'ru');
const ideaC = (id, t, c = 'start') => ({ id, createdAt: t, body: `Идея.\n\n\`\`\`text\nmono-idea: approved project=${PROJ} sha256=${SHA} consent=${c}\n\`\`\`\n\n\`\`\`mono-idea-snapshot\n${SNAP}\n\`\`\`` });
const startC = (id, t, extra = 'mode=short issues=T1:TEST-10 by=idea idea=c-idea') => ({ id, createdAt: t, body: `Старт.\n\n\`\`\`text\nmono-package: start project=${PROJ} ${extra}\n\`\`\`\n\napproval_status=approved` });
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prep-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const wj = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); return p; };
const rawInput = (dir, name, items, { issue = { id: ISSUE_ID, type: 'Issue', identifier: 'TEST-10', project: { id: PROJ }, description: 'Body' }, projField = 'content', page = null } = {}) =>
  wj(path.join(dir, name), { entities: [
    { id: PROJ, type: 'Project', entityName: 'Project', createdAt: '2026-12-22T06:00:00Z', status: 'Ready', [projField]: BODY,
      comments: { page: page ?? { offset: 0, count: items.length, totalCount: items.length, hasMore: false }, items } },
    issue,
  ] });

test('short-path CLI (mode=short and direct consent=start) lays out snapshot and passes all dispatch gates', t => {
  const dir = tmp(t), cfg = wj(path.join(dir, 'cfg.json'), { languages: { linear: 'Russian' } });
  const r1 = rawInput(dir, 'short.json', [ideaC('c-idea', '2026-12-22T06:05:00Z'), startC('c-start', '2026-12-22T06:10:00Z')],
    { projField: 'description', issue: { id: ISSUE_ID, type: 'Issue', entityName: 'Issue', description: '# Коротко\nX.' } });
  const out1 = path.join(dir, 's1');
  const cli = spawnSync(process.execPath, [CLI, '--issue', 'TEST-10', '--out', out1, '--approval-comment', 'c-start', '--config', cfg, '--input', r1], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, true);

  const r2 = rawInput(dir, 'direct.json', [ideaC('c-idea', '2026-12-22T06:05:00Z')]);
  const res2 = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 's2'), approvalComment: 'c-idea', inputs: [r2] });
  assert.equal(res2.ok, true, JSON.stringify(res2));
});

test('refuses full package without writing files, missing --approval-comment, and non-empty --out', t => {
  const dir = tmp(t), outFull = path.join(dir, 'full-out');
  const full = rawInput(dir, 'full.json', [
    ideaC('c-idea', '2026-12-22T06:05:00Z'),
    startC('c-full', '2026-12-22T06:10:00Z', `record=pkg-1 sha256=${'a'.repeat(64)} issues=T1:TEST-10 research=44444444-4444-4444-8444-444444444444 by=idea idea=c-idea`),
  ]);
  const resFull = prepareSnapshot({ issue: 'TEST-10', out: outFull, approvalComment: 'c-full', inputs: [full] });
  assert.equal(resFull.ok, false);
  assert.equal(resFull.code, 'full-package-unsupported');
  assert.match(resFull.message, /полный пакет/);
  assert.equal(fs.existsSync(outFull), false);

  assert.throws(() => prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 'no-app'), inputs: [full] }), /--approval-comment/);
  const nonEmpty = path.join(dir, 'existing');
  wj(path.join(nonEmpty, 'old.txt'), 'keep');
  assert.throws(() => prepareSnapshot({ issue: 'TEST-10', out: nonEmpty, approvalComment: 'c-idea', inputs: [full] }), /empty directory/);
});

test('uses readCommentDump (rejects truncated pages, merges valid pages) and surfaces gate refusals', t => {
  const dir = tmp(t);
  const trunc = rawInput(dir, 'p1.json', [ideaC('c-idea', '2026-12-22T06:05:00Z')], { page: { offset: 0, count: 1, totalCount: 2, hasMore: true } });
  const rTrunc = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 't1'), approvalComment: 'c-idea', inputs: [trunc] });
  assert.equal(rTrunc.ok, false);
  assert.ok(rTrunc.missing.some(m => m.item === 'project-comments'));

  const p2 = wj(path.join(dir, 'p2.json'), { entities: [{ id: PROJ, type: 'Project', comments: {
    page: { offset: 1, count: 1, totalCount: 2, hasMore: false }, items: [startC('c-start', '2026-12-22T06:10:00Z')],
  } }] });
  const rMerged = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 't2'), approvalComment: 'c-start', inputs: [trunc, p2] });
  assert.equal(rMerged.ok, true, JSON.stringify(rMerged));

  // Built-in gate check refuses damaged start and deferred project (never returns false ok:true).
  const bad = rawInput(dir, 'bad.json', [ideaC('c-idea', '2026-12-22T06:05:00Z'), { id: 'c-bad', createdAt: '2026-12-22T06:10:00Z', body: '```text\nmono-package: start project=bad mode=short by=idea\n```' }]);
  assert.equal(prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 't3'), approvalComment: 'c-bad', inputs: [bad] }).code, 'bad-record');

  const deferred = rawInput(dir, 'def.json', [ideaC('c-idea', '2026-12-22T06:05:00Z'), startC('c-start', '2026-12-22T06:10:00Z'),
    { id: 'c-def', createdAt: '2026-12-22T06:20:00Z', body: `\`\`\`text\nmono-idea: defer project=${PROJ} by=owner\n\`\`\`` }]);
  assert.equal(prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 't4'), approvalComment: 'c-start', inputs: [deferred] }).code, 'start-deferred');
});

test('Blocked by requires --package-issues and validates predecessors via copyChainSnapshot', t => {
  const dir = tmp(t);
  const blocked = rawInput(dir, 'blk.json', [ideaC('c-idea', '2026-12-22T06:05:00Z')], {
    issue: { id: ISSUE_ID, type: 'Issue', identifier: 'TEST-10', project: { id: PROJ }, description: 'Body',
      relations: [{ relationType: 'blockedBy', direction: 'inbound', issue: { identifier: 'TEST-9' } },
        { relationType: 'blocks', direction: 'inbound', issue: { identifier: 'EXT-1' } }] },
  });
  const outbound = rawInput(dir, 'out.json', [ideaC('c-idea', '2026-12-22T06:05:00Z')], {
    issue: { id: ISSUE_ID, type: 'Issue', identifier: 'TEST-10', project: { id: PROJ }, description: 'Body',
      relations: [{ relationType: 'blocks', direction: 'outbound', issue: { identifier: 'TEST-11' } },
        { relationType: 'related', direction: 'outbound', issue: { identifier: 'TEST-12' } }] },
  });
  const rOutbound = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 'b0'), approvalComment: 'c-idea', inputs: [outbound] });
  assert.equal(rOutbound.ok, true, JSON.stringify(rOutbound));
  const rNoPkg = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 'b1'), approvalComment: 'c-idea', inputs: [blocked] });
  assert.equal(rNoPkg.ok, false);
  assert.ok(rNoPkg.missing.some(m => m.item === 'package-issues'));

  const rNoPred = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 'b2'), approvalComment: 'c-idea', inputs: [blocked], packageIssues: ['TEST-9', 'TEST-10'] });
  assert.equal(rNoPred.ok, false);
  assert.deepEqual(rNoPred.missing.map(m => m.item), ['predecessor']);

  const repo = path.join(dir, 'repo'), env = disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'base');
  const head = git('rev-parse', 'HEAD'), preds = path.join(dir, 'preds');
  wj(path.join(preds, 'TEST-9/merge.json'), { issue: 'TEST-9', mergeCommit: head, head });
  wj(path.join(preds, 'TEST-9/code-report.json'), { issue: 'TEST-9', phase: 'code', phase_result: 'implemented-needs-preflight', criteria: [] });
  const rOk = prepareSnapshot({ issue: 'TEST-10', out: path.join(dir, 'b3'), approvalComment: 'c-idea', inputs: [blocked], packageIssues: ['TEST-9', 'TEST-10'], predecessorsRoot: preds, repo, base: head });
  assert.equal(rOk.ok, true, JSON.stringify(rOk));

  // MONO-1403: predecessor merged under old key (preds/TEST-9 with TEST-9 in merge.json/code-report.json), Linear now returns REN-9 / REN-10.
  const renamedBlocked = rawInput(dir, 'ren-blk.json', [ideaC('c-idea', '2026-12-22T06:05:00Z')], {
    issue: { id: ISSUE_ID, type: 'Issue', identifier: 'REN-10', project: { id: PROJ }, description: 'Body',
      relations: [{ relationType: 'blockedBy', direction: 'inbound', issue: { identifier: 'REN-9' } }] },
  });
  const rRen = prepareSnapshot({ issue: 'REN-10', out: path.join(dir, 'b4'), approvalComment: 'c-idea', inputs: [renamedBlocked], packageIssues: ['TEST-9', 'TEST-10'], predecessorsRoot: preds, repo, base: head });
  assert.equal(rRen.ok, true, JSON.stringify(rRen));
  assert.equal(fs.existsSync(path.join(dir, 'b4/predecessors/REN-9/merge.json')), true);

  // MONO-1468: cross-repo predecessor merge.json passes prepareSnapshot via GitHub API check.
  const otherCommit = 'd'.repeat(40);
  wj(path.join(preds, 'TEST-9/merge.json'), { issue: 'TEST-9', mergeCommit: otherCommit, head: otherCommit, repo: 'example/other-repo' });
  const rCross = prepareSnapshot({
    issue: 'TEST-10', out: path.join(dir, 'b5'), approvalComment: 'c-idea', inputs: [blocked],
    packageIssues: ['TEST-9', 'TEST-10'], predecessorsRoot: preds, repo, base: head,
    ghJson: (...args) => args.includes('repos/example/other-repo') ? { default_branch: 'main' } : { status: 'ahead' },
  });
  assert.equal(rCross.ok, true, JSON.stringify(rCross));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'b5/predecessors/TEST-9/merge.json'), 'utf8')).repo, 'example/other-repo');
});

test('dispatchIdea reports exact missing files alongside idea-gate: fail: read-failed project=null', t => {
  assert.throws(() => dispatchIdea(tmp(t), {}, 'TEST-10'), /idea-gate: fail: read-failed project=null \(missing:.*idea\/project\.json.*issue-context\.json\)/);
});
