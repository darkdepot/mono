import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import test, { atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { pinLegacyQaFixtureReports } from './test-fixtures/qa-publication.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import {
  runReviewRound,
  roleInvocation,
  resolveReviewRoles,
  GROUP_DIFF_BYTES,
  GROUP_CONCURRENCY,
} from './code-review.mjs';
import {
  admitRound,
  readLedger,
  recordResult,
  reviewSessionStore,
} from './review-rounds.mjs';
import {
  evaluateShip,
  readShipSnapshot,
  verifyPreflight,
} from './gate.mjs';
import { parseDeployCli } from './deploy.mjs';
import {
  approvedReviewHead,
  autoMergePr,
  autoMergeStateFile,
  tryAutoMergeAttempt,
  verifyQaForAutoMerge,
} from './orchestrator/auto-merge.mjs';
import { collectOnce, collectorStart, collectorStop } from './orchestrator/collector.mjs';
import { REVIEW_PRODUCER, digest, lockTreeDead, redactSecrets, resolveModelRoutes } from './runtime.mjs';
import { sha256File } from './orchestrator/command-state.mjs';
import { deliveryConfig } from './settings.mjs';

const PACK_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fast-pack-')));
process.on('exit', () => fs.rmSync(PACK_SCRATCH, { recursive: true, force: true }));
const PACK_ROOT = (() => {
  const dest = path.join(PACK_SCRATCH, 'pack');
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ['scripts', 'skills', 'agents', 'references', 'templates', 'AGENTS.md', 'README.md', 'HANDBOOK.md', 'UPGRADING.md', 'VERSION']) {
    cloneTree(path.join(PACK_SRC, name), path.join(dest, name));
  }
  return dest;
})();

const FIXTURE_IDENTITY = { packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6 };
const PASS_CMD = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
const FAIL_CMD = { command: process.execPath, args: ['-e', 'process.exit(42)'] };
const AUTHOR = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];

function initRepo(t, prefix = 'mono-fast-review-') {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, 'repo');
  const root = path.join(scratch, 'orchestrator');
  const evidenceRoot = path.join(scratch, 'evidence');
  for (const dir of [repo, root, evidenceRoot, path.join(root, 'reports')]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'mono/test');
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Repo Rules\nKeep edits fast and safe.\n'.repeat(20));
  fs.writeFileSync(path.join(repo, 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'b.mjs'), 'export const b = 1;\n');
  fs.writeFileSync(path.join(repo, 'c.mjs'), 'export const c = 1;\n');
  git('add', '.');
  git(...AUTHOR, 'commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('branch', 'review-base');
  const commit = (files, msg = 'edit') => {
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(repo, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      git('add', name);
    }
    git(...AUTHOR, 'commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  return { scratch, repo, root, evidenceRoot, base, git, commit };
}

test('MONO-1101: Claude reviewer reuses session on round 2 with delta-only prompt and clears store on clean', async t => {
  const env = initRepo(t, 'mono-claude-resume-');
  const h1 = env.commit({
    'a.mjs': 'export const a = 2;\n',
    'b.mjs': 'export const b = 2;\n',
    'c.mjs': 'export const c = 2;\n',
  }, 'round 1 changes');

  const bin = path.join(env.scratch, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const logFile = path.join(env.scratch, 'claude-calls.jsonl');
  const finding = {
    class: 'bug',
    file: 'a.mjs',
    anchor: 'export const a',
    line: 1,
    title: 'Wrong constant',
    trigger: 'import a -> 2 instead of 3',
    evidence: 'export const a = 2;',
    weight: 'P1',
    danger: true,
    origin: 'task',
  };
  const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  const resumeIdx = args.indexOf('--resume');
  const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    resumedId,
    noPersist: args.includes('--no-session-persistence'),
    promptBytes: Buffer.byteLength(prompt),
    hasRules: prompt.includes('Keep edits fast and safe.'),
    hasContract: prompt.includes('UniqueTaskContractMarker'),
    hasBFile: prompt.includes('export const b = 2;'),
    hasAFix: prompt.includes('export const a = 3;'),
  }) + '\\n');
  const out = resumedId
    ? { completed: true, reviewedFiles: ['a.mjs'], findings: [] }
    : { completed: true, reviewedFiles: ['a.mjs', 'b.mjs', 'c.mjs'], findings: [${JSON.stringify(finding)}] };
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: resumedId || 'review-sess-1101', tools: ['Read', 'Glob', 'Grep', 'StructuredOutput'], mcp_servers: [] }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: resumedId || 'review-sess-1101', structured_output: out, usage: { input_tokens: 10, output_tokens: 5 } }));
});
`;
  fs.writeFileSync(path.join(bin, 'claude'), fakeClaude, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });

  const contract = '# MONO-1101\nUniqueTaskContractMarker: return 3 from a.mjs.\n';
  const contractDigest = digest(contract);
  const store = reviewSessionStore(env.evidenceRoot, { pinsFile: '/tmp/pins.json', base: env.base, contractDigest });
  const r1 = await runReviewRound({
    worktree: env.repo,
    head: h1,
    base: env.base,
    contract,
    risk: 'risky',
    packRoot: PACK_ROOT,
  }, { sessionStore: store });
  assert.equal(r1.outcome, 'not-converged');
  assert.equal(store.get('code-review')?.sessionId, 'review-sess-1101');
  assert.equal(store.get('code-review')?.head, h1);

  const h2 = env.commit({ 'a.mjs': 'export const a = 3;\n' }, 'fix a.mjs only');
  const r2 = await runReviewRound({
    worktree: env.repo,
    head: h2,
    base: env.base,
    contract,
    risk: 'risky',
    packRoot: PACK_ROOT,
    stageRecord: r1,
  }, { sessionStore: store });
  assert.equal(r2.outcome, 'clean');
  assert.equal(r2.costs.some(c => c.role === 'code-review' && c.resumed === true), true);
  assert.equal(fs.existsSync(store.directory), false, 'clean round clears session store directory');

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].resumedId, null);
  assert.equal(calls[0].noPersist, false);
  assert.equal(calls[0].hasRules, true);
  assert.equal(calls[0].hasContract, true);
  assert.equal(calls[1].resumedId, 'review-sess-1101');
  assert.equal(calls[1].noPersist, false);
  assert.equal(calls[1].hasRules, false, 'resumed round 2 omits full AGENTS.md rules');
  assert.equal(calls[1].hasContract, false, 'resumed round 2 omits full task contract');
  assert.equal(calls[1].hasBFile, false, 'resumed round 2 omits untouched b.mjs diff');
  assert.equal(calls[1].hasAFix, true, 'resumed round 2 carries delta fix diff for a.mjs');
  assert.ok(calls[1].promptBytes < calls[0].promptBytes, 'resumed prompt must be smaller than round 1 prompt');
});

test('MONO-1101: Codex roleInvocation supports persistent session + exec resume, and resume failure falls back transparently to fresh', async t => {
  const env = initRepo(t, 'mono-codex-resume-');
  const h1 = env.commit({ 'a.mjs': 'export const a = 2;\n' }, 'r1');
  const h2 = env.commit({ 'a.mjs': 'export const a = 3;\n' }, 'r2');

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-inv-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const sourceHome = path.join(scratch, 'source-codex');
  fs.mkdirSync(sourceHome, { recursive: true });
  fs.writeFileSync(path.join(sourceHome, 'auth.json'), '{}');
  const savedHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = sourceHome;
  t.after(() => {
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
  });
  const roles = resolveReviewRoles({}, PACK_ROOT);
  const codexRoute = roles['code-review-checker'];
  const schemaFile = path.join(PACK_ROOT, 'scripts/code-review/reviewer.schema.json');

  const inv1 = roleInvocation('code-review', codexRoute, {
    scratch, worktree: env.repo, schemaFile, sessionPersistence: true,
  });
  assert.equal(inv1.args.includes('--ephemeral'), false, 'persistent Codex session omits --ephemeral');
  assert.equal(inv1.env.CODEX_HOME, sourceHome, 'review runs in the regular Codex folder');

  const inv2 = roleInvocation('code-review', codexRoute, {
    scratch, worktree: env.repo, schemaFile, sessionPersistence: true, resumeSessionId: 'thread-abc-123',
  });
  assert.equal(inv2.args[0], 'exec');
  assert.equal(inv2.args[1], 'resume');
  assert.equal(inv2.args.at(-2), 'thread-abc-123');
  assert.equal(inv2.args.at(-1), '-');
  assert.equal(inv2.env.CODEX_HOME, sourceHome);

  // Verify transparent fallback to fresh when resume fails on round 2.
  const contract = '# MONO-1101\nFallback contract.\n';
  const store = reviewSessionStore(env.evidenceRoot, { pinsFile: '/tmp/fallback.json', base: env.base, contractDigest: digest(contract) });
  const observed = [];
  const runRole = async req => {
    observed.push({ resumeSessionId: req.resumeSessionId ?? null, sessionPersistence: Boolean(req.sessionPersistence) });
    if (req.resumeSessionId) throw new Error('session expired on server');
    if (observed.length === 1) {
      return {
        response: {
          completed: true,
          reviewedFiles: ['a.mjs'],
          findings: [{
            class: 'bug', file: 'a.mjs', anchor: 'export const a', line: 1,
            title: 'Bad a', trigger: 'import a -> 2', evidence: 'export const a = 2;', weight: 'P1', danger: true, origin: 'task',
          }],
        },
        sessionId: 'sess-to-expire',
        elapsedMs: 10,
      };
    }
    return {
      response: { completed: true, reviewedFiles: ['a.mjs'], findings: [] },
      sessionId: 'sess-fresh-2',
      elapsedMs: 12,
    };
  };

  env.git('checkout', '-q', h1);
  const r1 = await runReviewRound({
    worktree: env.repo, head: h1, base: env.base, contract, risk: 'risky', packRoot: PACK_ROOT,
  }, { runRole, sessionStore: store });
  assert.equal(r1.outcome, 'not-converged');
  assert.equal(store.get('code-review')?.sessionId, 'sess-to-expire');

  env.git('checkout', '-q', h2);
  const r2 = await runReviewRound({
    worktree: env.repo, head: h2, base: env.base, contract, risk: 'risky', packRoot: PACK_ROOT, stageRecord: r1,
  }, { runRole, sessionStore: store });
  assert.equal(r2.outcome, 'clean', 'fallback to fresh must succeed without failing round');
  assert.deepEqual(observed, [
    { resumeSessionId: null, sessionPersistence: true },
    { resumeSessionId: 'sess-to-expire', sessionPersistence: true },
    { resumeSessionId: null, sessionPersistence: true },
  ]);
  assert.equal(r2.costs.some(c => c.resumeFallback === true), true);
  assert.equal(r2.costs.some(c => c.resumed !== true && c.failure !== true), true);
});

test('MONO-1182: a Codex conversation cut off inside a character is still deleted', async t => {
  const env = initRepo(t, 'mono-codex-cut-');
  const head = env.commit({ 'a.mjs': 'export const a = 2;\n' }, 'r1');
  const bin = path.join(env.scratch, 'bin'), log = path.join(env.scratch, 'deleted.log'), id = '01a2a63b-3291-7420-9868-000000000001';
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args[0] === 'delete') { fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n'); process.exit(0); }
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '${id}' }) + '\\n');
process.stdout.write(Buffer.from([0x22, 0xd1]), () => process.exit(1));
`, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const contract = '# MONO-1182\nReturn 2.\n', roles = resolveReviewRoles({}, PACK_ROOT);
  const store = reviewSessionStore(env.evidenceRoot, { pinsFile: '/tmp/cut.json', base: env.base, contractDigest: digest(contract) });
  const result = await runReviewRound({
    worktree: env.repo, head, base: env.base, contract, risk: 'risky', packRoot: PACK_ROOT,
    roles: { 'code-review': roles['code-review-checker'], 'code-review-checker': roles['code-review'] },
  }, { sessionStore: store, secondMs: 1 });
  assert.equal(result.outcome, 'not-reviewed');
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  for (let n = 0; n < 100 && lines().length < 2; n += 1) await new Promise(done => setTimeout(done, 50));
  assert.deepEqual(lines(), [`delete --force ${id}`, `delete --force ${id}`], 'both failed attempts clean up');
});

test('MONO-1101: non-Mono ciVerification and CI-fix rounds start review in parallel with CI without waiting serially', async t => {
  const env = initRepo(t, 'mono-nonmono-parallel-');
  env.git('remote', 'add', 'origin', 'https://github.com/acme/webapp.git');
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  atomicJson(path.join(env.repo, '.agents/mono-workflow.config.json'), {
    schemaVersion: 1,
    projectName: 'Acme Webapp',
    linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    orchestration: {
      dispatch: { verification: FAIL_CMD },
      delivery: {
        hostVerification: true,
        releaseVerification: true,
        ciVerification: { check: 'ci-build', waitSec: 900 },
      },
    },
    qa: { beforeMerge: false },
  });
  env.git('add', '.agents/mono-workflow.config.json');
  env.git(...AUTHOR, 'commit', '-q', '-m', 'config');
  const base = env.git('rev-parse', 'HEAD');
  env.git('branch', '-f', 'review-base', base);

  const issue = 'ACME-42';
  const dispatchDir = path.join(env.root, 'dispatch', `${issue}-a1`);
  const snapshotDir = path.join(dispatchDir, 'snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  const contractText = `# ${issue}\n\nParallel CI + review for non-Mono repo.\n`;
  fs.writeFileSync(path.join(snapshotDir, `issue-${issue}.md`), contractText);
  const modelRoutes = resolveModelRoutes(env.repo, base, 'worker-default');
  const pinsFile = path.join(dispatchDir, 'pins.json');
  const pinsObj = {
    product: 'acme-webapp',
    root: env.root,
    worktree: env.repo,
    branch: 'mono/test',
    baseRef: 'review-base',
    base,
    packRoot: PACK_ROOT,
    skillsRoot: PACK_ROOT,
    evidenceRoot: env.evidenceRoot,
    workerWritableRoots: [env.repo],
    verification: FAIL_CMD,
    hostVerification: true,
    ciVerification: { check: 'ci-build', waitSec: 900 },
    shipRepo: 'acme/webapp',
    risk: 'risky',
    critical: null,
    release: false,
    modelRoutes,
    snapshot: { file: path.join(snapshotDir, `issue-${issue}.md`), digest: digest(contractText) },
  };
  atomicJson(pinsFile, pinsObj);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(env.root, 'workers.json'), {
    [issue]: {
      issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, branch: 'mono/test',
      packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...FIXTURE_IDENTITY, workerWritableRoots: [env.repo],
      pins: binding, pinsVersion: 0,
    },
  });
  assert.equal(Boolean(pinsObj.ciVerification), true);

  const h1 = env.commit({ 'a.mjs': 'export const a = 42;\n' }, 'feature');
  const req1 = {
    product: 'acme-webapp',
    collectionId: `preflight-collect:${h1}:1`,
    root: env.root,
    worktree: env.repo,
    head: h1,
    packRoot: PACK_ROOT,
    skillsRoot: PACK_ROOT,
    ...FIXTURE_IDENTITY,
    baseRef: 'review-base',
    evidenceRoot: env.evidenceRoot,
    verification: FAIL_CMD,
    risk: 'risky',
    critical: null,
    modelRoutes,
    workerWritableRoots: [env.repo],
    pins: binding,
    collect: true,
  };
  const adm1 = admitRound(env.root, issue, 1, { ...req1, collect: false });

  let releaseCi;
  const ciGate = new Promise(resolve => { releaseCi = resolve; });
  let ciCompleted = false;
  let reviewStartedWhileCiOpen = false;
  let hostRan = false;
  await assert.rejects(
    () => verifyPreflight(req1, null, false, {
      runHostVerification: async () => { hostRan = true; throw new Error('host verification must not run'); },
      readPrHead: () => h1,
      readCiChecks: async () => {
        await ciGate;
        return [{ id: 5001, name: 'ci-build', head_sha: h1, status: 'completed', conclusion: 'success', completed_at: '2026-12-23T00:00:00Z' }];
      },
      runReviewRound: async (_input, opts) => {
        try {
          reviewStartedWhileCiOpen = !ciCompleted;
          assert.ok(opts?.sessionStore?.enabled, 'sessionStore enabled on parallel CI review');
          assert.ok(opts?.groupStore, 'reviewGroupStore enabled on parallel CI review');
        } finally {
          ciCompleted = true;
          releaseCi();
        }
        return {
          outcome: 'not-converged',
          findings: [{
            key: 'ci-key-1', class: 'pr-remark', source: 'ci', file: '(pr)', line: 1,
            anchor: 'ci ci:ci-build', title: 'CI check failed: ci-build',
            status: 'confirmed', outcome: 'confirmed', weight: 'P2', gateWeight: 'P2', danger: false,
          }],
          failures: [], unreviewedFiles: [], costs: [],
        };
      },
    }),
    /review not-converged/,
  );
  recordResult(env.root, issue, 1, adm1, { status: 'done' });
  assert.equal(hostRan, false);
  assert.equal(reviewStartedWhileCiOpen, true, 'non-Mono ciVerification starts review immediately while CI is open');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${h1}.json`), 'utf8')).receipt.verification.source, 'ci');

  // Round 2 (CI-fix push with open ci:ci-build finding + prRemarks): MUST ALSO run review in parallel with CI!
  const h2 = env.commit({ 'a.mjs': 'export const a = 43;\n' }, 'ci fix');
  const req2 = {
    ...req1,
    head: h2,
    collectionId: `preflight-collect:${h2}:1`,
    prRemarks: [{
      id: 'ci:ci-build', source: 'ci', file: '(pr)', line: 1,
      title: 'CI check failed: ci-build', body: 'ci-build: FAILURE', urgent: false, head: h1,
    }],
  };
  const adm2 = admitRound(env.root, issue, 1, { ...req2, collect: false });
  let releaseCi2;
  const ciGate2 = new Promise(resolve => { releaseCi2 = resolve; });
  let ci2Done = false;
  let r2StartedInParallel = false;
  let r2Calls = 0;
  const res2 = await verifyPreflight(req2, null, false, {
    runHostVerification: async () => { throw new Error('host verification must not run on CI fix'); },
    readPrHead: () => h2,
    readCiChecks: async () => {
      await ciGate2;
      return [{ id: 5002, name: 'ci-build', head_sha: h2, status: 'completed', conclusion: 'success', completed_at: '2026-12-23T00:05:00Z' }];
    },
    runReviewRound: async input => {
      try {
        r2Calls += 1;
        r2StartedInParallel = !ci2Done;
        assert.equal(input.remarks ?? undefined, undefined, 'pinned CI remark is cleared for parallel review');
      } finally {
        ci2Done = true;
        releaseCi2();
      }
      return { outcome: 'clean', findings: [], failures: [], unreviewedFiles: [], costs: [] };
    },
  });
  recordResult(env.root, issue, 1, adm2, { status: 'done' });
  assert.equal(r2StartedInParallel, true, 'CI-fix round starts review in parallel with CI');
  assert.equal(r2Calls, 1, 'parallel review result is reused once CI turns green (not re-run)');
  assert.match(res2.reason, /review clean/);
});

test('MONO-1101: readShipSnapshot reads inline reviewThread comments in one GraphQL call without N+1 queries', t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-snap-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const queriesFile = path.join(scratch, 'queries.jsonl');
  const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const qArg = args.find(a => a.startsWith('query='));
if (qArg) {
  const q = qArg.slice(6);
  fs.appendFileSync(${JSON.stringify(queriesFile)}, JSON.stringify(q) + '\\n');
  if (q.includes('reviewThreads')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [
        { id: 'T1', isResolved: true, isOutdated: false, comments: { nodes: [{ id: 'C1', body: 'ok', publishedAt: '2026-12-22T00:00:00Z', lastEditedAt: null, author: { login: 'alice' }, pullRequestReview: { state: 'COMMENTED' } }], pageInfo: { hasNextPage: false, endCursor: null } } },
        { id: 'T2', isResolved: true, isOutdated: false, comments: { nodes: [{ id: 'C2', body: 'ok2', publishedAt: '2026-12-22T00:01:00Z', lastEditedAt: null, author: { login: 'bob' }, pullRequestReview: { state: 'COMMENTED' } }], pageInfo: { hasNextPage: false, endCursor: null } } },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } } }));
    process.exit(0);
  }
  if (q.includes('PullRequestReviewThread')) {
    console.error('unexpected per-thread N+1 query');
    process.exit(1);
  }
  if (q.includes('statusCheckRollup')) {
    console.log(JSON.stringify({ data: { repository: { object: { committedDate: '2026-12-22T00:00:00Z', statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }));
    process.exit(0);
  }
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    headRefOid: ${JSON.stringify(head)}, createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:05:00Z',
    state: 'OPEN', isDraft: false, author: { login: 'owner' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    baseRefName: 'main', baseRefOid: ${JSON.stringify(base)}, baseRef: { branchProtectionRule: null },
  } } } }));
  process.exit(0);
}
if (args[1] === 'user') { console.log(JSON.stringify({ login: 'owner' })); process.exit(0); }
console.log('[]');
`;
  fs.writeFileSync(path.join(scratch, 'gh'), fakeGh, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${scratch}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });

  const snap = readShipSnapshot('acme/app', 12);
  assert.equal(snap.threads.length, 2);
  assert.equal(snap.threads[0].comments[0].id, 'C1');
  assert.equal(snap.threads[1].comments[0].id, 'C2');
  const queries = fs.readFileSync(queriesFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(queries.filter(q => q.includes('PullRequestReviewThread')).length, 0, 'must not spawn per-thread queries when inline comments fit on page 1');
});

test('MONO-1101: auto-merge merges green Ship via collector without watcher, supports MONO-1103 instant close & waiting-validation close, and honors halt/autoMerge:false/QA', async t => {
  const env = initRepo(t, 'mono-auto-merge-');
  const issue = 'MONO-999';
  const head = env.commit({ 'a.mjs': 'export const a = 99;\n' }, 'ready');
  const mergeSha = 'd'.repeat(40);
  const configFile = path.join(env.repo, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const writeConfig = (extraDelivery = {}) => atomicJson(configFile, {
    schemaVersion: 1,
    projectName: 'AutoMerge Fixture',
    linearTeam: 'Mono',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    orchestration: { delivery: { ...extraDelivery } },
    qa: { beforeMerge: false },
  });
  writeConfig();
  assert.equal(deliveryConfig(JSON.parse(fs.readFileSync(configFile, 'utf8'))).autoMerge, true);

  const nowMs = Date.now();
  const spawnedIso = new Date(nowMs - 120_000).toISOString();
  const codeIso = new Date(nowMs - 60_000).toISOString();
  const shipIso = new Date(nowMs - 10_000).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const entry = {
    issue,
    attempt: 1,
    stage: 'mono-deliver',
    worktree: env.repo,
    config: configFile,
    evidenceRoot: env.evidenceRoot,
    spawned_at: spawnedIso,
    ...FIXTURE_IDENTITY,
  };
  const passingReceipt = {
    producer: REVIEW_PRODUCER,
    head,
    base: env.base,
    review: { outcome: 'clean', round: 1 },
    consistency: { passed: true, error: null },
    verification: { source: 'ci', exitCode: 0 },
  };
  atomicJson(path.join(env.evidenceRoot, `${head}.json`), { receipt: passingReceipt, checksum: digest(passingReceipt) });
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: entry });
  const phaseBase = {
    issue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY,
  };
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-code.json`), {
    ...phaseBase, phase: 'code', sequence: 1, status: 'done', head, publishedAt: codeIso,
    capsule: { phase: 'code', head, decisions: [], writable_roots: [env.repo] },
  });
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-ship.json`), {
    ...phaseBase,
    phase: 'ship', sequence: 2, status: 'green', head, publishedAt: shipIso,
    capsule: { phase: 'ship', head, decisions: [], writable_roots: [env.repo] },
    pr: 777, prReport: { repo: 'darkdepot/mono', number: 777, head, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' },
  });

  // 1. control.halt: true blocks auto-merge without touching anything.
  atomicJson(path.join(env.root, 'control.json'), { halt: true });
  let deployCalls = 0;
  const haltedRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => Date.parse(nowIso),
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', merge: mergeSha }; },
  });
  assert.equal(haltedRes.action, 'skip');
  assert.equal(haltedRes.reason, 'halted');
  assert.equal(deployCalls, 0);
  fs.rmSync(path.join(env.root, 'control.json'));

  // 2. orchestration.delivery.autoMerge: false disables auto-merge cleanly.
  writeConfig({ autoMerge: false });
  assert.equal(deliveryConfig(JSON.parse(fs.readFileSync(configFile, 'utf8'))).autoMerge, false);
  const disabledRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => Date.parse(nowIso),
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', merge: mergeSha }; },
  });
  assert.equal(disabledRes.action, 'skip');
  assert.equal(disabledRes.reason, 'disabled');
  assert.equal(deployCalls, 0);
  writeConfig();

  // 3. Waiting QA -> retries later once QA passes; waiting-validation -> closes automatically when MONO-1103 returns closed: true!
  let phase = 'waiting-qa';
  let greenShipRecorded = 0;
  const seenDeploy = [];
  const runDeployMock = async (cmd, req) => {
    seenDeploy.push({ cmd, waitLanding: req.waitLanding, afk: req.afk });
    if (cmd === 'merge' && phase === 'waiting-qa') {
      return { state: 'blocked', qa: 'waiting', reason: 'waiting QA pass' };
    }
    if (cmd === 'merge' && phase === 'waiting-val') {
      atomicJson(path.join(env.root, 'landing/deploy', `${head}.json`), {
        head, repo: 'darkdepot/mono', issue, pr: 777, merge: mergeSha, targets: [{ recipe: { kind: 'pack' } }],
      });
      return { state: 'waiting-validation', merge: mergeSha, targets: [0] };
    }
    if (cmd === 'merge' && phase === 'green') {
      return { state: 'merged', closed: true, outcome: 'влито, ждёт выпуска', merge: mergeSha, targets: [0] };
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };

  let clockMs = Date.parse(nowIso);
  const io = {
    now: () => clockMs,
    recordGreenShip: () => { greenShipRecorded += 1; },
    runDeploy: runDeployMock,
  };
  const rQa = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
  assert.equal(rQa.action, 'wait');
  assert.equal(rQa.reason, 'waiting-qa');
  assert.equal(greenShipRecorded, 1, 'green Ship recorded directly on host without watch-workers');

  clockMs += 5_000;
  const rBackoff = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
  assert.equal(rBackoff.action, 'wait');
  assert.equal(seenDeploy.length, 1);

  phase = 'waiting-val';
  clockMs += 30_000;
  await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: io });
  assert.equal(seenDeploy.at(-1).cmd, 'merge');
  assert.equal(seenDeploy.at(-1).waitLanding, false);
  assert.equal(seenDeploy.at(-1).afk, true);
  assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).status, 'awaiting-validation');

  // Main validation turns green -> next collector tick marks closed directly from MONO-1103 merged.closed without extra outcome call or duplicate ledger line.
  phase = 'green';
  clockMs += 20_000;
  await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: io });
  assert.equal(seenDeploy.at(-1).cmd, 'merge');
  assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).status, 'closed');
  const ledgerLines = fs.readFileSync(path.join(env.root, 'ledger.md'), 'utf8').trim().split('\n').filter(l => l.includes('AUTO-MERGED'));
  assert.equal(ledgerLines.length, 1, 'AUTO-MERGED recorded exactly once per head');

  // Subsequent tick is a fast no-op.
  const callsBefore = seenDeploy.length;
  await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: io });
  assert.equal(seenDeploy.length, callsBefore);

  // Verify deploy.mjs --no-wait-landing CLI flag parses cleanly.
  const reqFile = path.join(env.scratch, 'req.json');
  atomicJson(reqFile, { root: env.root, config: configFile, worktree: env.repo, repo: 'darkdepot/mono', issue, head, pr: 777 });
  const parsedCli = parseDeployCli(['merge', '--request', reqFile, '--no-wait-landing']);
  assert.equal(parsedCli.request.waitLanding, false);
});

test('MONO-1101: autoMergePr merges approved green head, never arms GitHub --auto, waits until green when --wait, and blocks on red CI or CHANGES_REQUESTED', async () => {
  const head = 'c'.repeat(40);
  const makeSnap = ({
    checks,
    mergeStateStatus = 'CLEAN',
    mergeable = 'MERGEABLE',
    reviews = [{ id: 10, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    threads = [],
  } = {}) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable,
    mergeStateStatus,
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: checks ?? [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews,
    threads,
    botComments: [],
  });

  const ghCalls = [];
  const immediate = await autoMergePr({ repo: 'darkdepot/mono', pr: 800, head }, {
    readShipSnapshot: () => makeSnap(),
    gh: (...args) => { ghCalls.push(args); return ''; },
    ghJson: (_cmd, endpoint) => endpoint.includes('/pulls/') ? { merge_commit_sha: 'e'.repeat(40) } : { allow_auto_merge: false },
  });
  assert.equal(immediate.merged, true);
  assert.equal(immediate.mergeCommitSha, 'e'.repeat(40));
  assert.deepEqual(ghCalls, [['pr', 'merge', '800', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', head]]);

  // Pending CI never enables GitHub native --auto even when the repo has allow_auto_merge: true.
  const autoCalls = [];
  const pendingRes = await autoMergePr({ repo: 'acme/app', pr: 801, head }, {
    readShipSnapshot: () => makeSnap({
      checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'IN_PROGRESS', conclusion: null }],
      mergeStateStatus: 'BLOCKED',
    }),
    gh: (...args) => { autoCalls.push(args); return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(pendingRes.merged, false);
  assert.equal(pendingRes.pending, true);
  assert.equal(pendingRes.autoMergeEnabled, undefined);
  assert.deepEqual(autoCalls, [], 'must never call gh pr merge --auto');

  let pollCount = 0;
  let clock = 1_000_000;
  const waitCalls = [];
  const waited = await autoMergePr({ repo: 'darkdepot/mono', pr: 802, head, wait: true, pollMs: 1000, waitSec: 60 }, {
    now: () => clock,
    sleep: async ms => { clock += ms; },
    readShipSnapshot: () => {
      pollCount += 1;
      return pollCount === 1
        ? makeSnap({ checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'IN_PROGRESS', conclusion: null }], mergeStateStatus: 'BLOCKED' })
        : makeSnap();
    },
    gh: (...args) => { waitCalls.push(args); return ''; },
    ghJson: (_cmd, endpoint) => endpoint.includes('/pulls/') ? { merge_commit_sha: 'f'.repeat(40) } : { allow_auto_merge: true },
  });
  assert.equal(waited.merged, true);
  assert.equal(pollCount, 2);
  assert.deepEqual(waitCalls, [['pr', 'merge', '802', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', head]]);

  let blockedMerges = 0;
  const redRes = await autoMergePr({ repo: 'darkdepot/mono', pr: 803, head, wait: true }, {
    readShipSnapshot: () => makeSnap({
      checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'FAILURE' }],
      mergeStateStatus: 'BLOCKED',
    }),
    gh: () => { blockedMerges += 1; return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(redRes.merged, false);
  assert.equal(redRes.blocked, true);
  assert.equal(blockedMerges, 0);

  const crRes = await autoMergePr({ repo: 'darkdepot/mono', pr: 804, head, wait: true }, {
    readShipSnapshot: () => makeSnap({
      reviews: [{ id: 1, state: 'CHANGES_REQUESTED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    }),
    gh: () => { blockedMerges += 1; return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(crRes.merged, false);
  assert.equal(crRes.blocked, true);
  assert.equal(blockedMerges, 0);
});

test('MONO-1101 step 2: single-pass risky review (no checker pass), 700 KB / 8 concurrency, no remark-check LLM, and red CI keeps finished review findings', async t => {
  assert.equal(GROUP_DIFF_BYTES, 700_000);
  assert.equal(GROUP_CONCURRENCY, 8);

  const env = initRepo(t, 'mono-step2-single-pass-');
  const bigBody = Array.from({ length: 4500 }, (_, i) => `export const line_${i} = ${JSON.stringify('x'.repeat(80))};`).join('\n') + '\n';
  const h1 = env.commit({ 'big.mjs': bigBody }, '450KB diff');
  const contract = '# MONO-1101\nSingle-pass review test.\n';
  const calls = [];
  const p1 = {
    class: 'bug', file: 'big.mjs', anchor: 'line_0', line: 1,
    title: 'Reachable bug in big.mjs', trigger: 'import big -> wrong value', evidence: 'line_0', weight: 'P1', danger: true, origin: 'task',
  };
  const r1 = await runReviewRound({
    worktree: env.repo, head: h1, base: env.base, contract, risk: 'risky', packRoot: PACK_ROOT,
  }, {
    runRole: async req => {
      calls.push(req.role);
      return { response: { completed: true, reviewedFiles: ['big.mjs'], findings: [p1] }, elapsedMs: 5 };
    },
  });
  assert.deepEqual(calls, ['code-review'], '450 KB risky diff runs in 1 unchunked reviewer pass with 0 checker calls');
  assert.equal(r1.outcome, 'not-converged');

  const h2 = env.commit({ 'big.mjs': bigBody.replace('line_0', 'line_0_fixed') }, 'fix p1');
  const calls2 = [];
  const r2 = await runReviewRound({
    worktree: env.repo, head: h2, base: env.base, contract, risk: 'risky', packRoot: PACK_ROOT, stageRecord: r1,
  }, {
    runRole: async req => {
      calls2.push(req.role);
      return { response: { completed: true, reviewedFiles: ['big.mjs'], findings: [] }, elapsedMs: 4 };
    },
  });
  assert.deepEqual(calls2, ['code-review']);
  assert.equal(r2.outcome, 'clean');

  // ship-pr.mjs check confirms remark dispositions directly without launching any LLM.
  const remarksFile = path.join(env.scratch, 'remarks.json');
  const stateBase = path.join(env.scratch, 'ship-state');
  atomicJson(remarksFile, [{ id: 'bot-1', source: 'bot', title: 'Nit', body: 'style nit', urgent: false, head: h2, decision: 'deferred', evidence: 'tracked later' }]);
  const checkRes = spawnSync(process.execPath, [
    path.join(PACK_ROOT, 'scripts/ship-pr.mjs'),
    'check', '--worktree', env.repo, '--head', h2, '--base', env.base, '--state-file', stateBase, '--remarks', remarksFile,
  ], { cwd: env.repo, env: { ...process.env, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(checkRes.status, 0, checkRes.stderr + checkRes.stdout);
  assert.deepEqual(JSON.parse(checkRes.stdout).needsFix, []);

  // Red CI during parallel CI+review does NOT abort or discard review; returns both CI failure and findings in one turn.
  env.git('remote', 'add', 'origin', 'https://github.com/acme/redci.git');
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  atomicJson(path.join(env.repo, '.agents/mono-workflow.config.json'), {
    schemaVersion: 1, projectName: 'Red CI Fixture', linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    orchestration: {
      dispatch: { verification: FAIL_CMD },
      delivery: { hostVerification: true, releaseVerification: true, ciVerification: { check: 'validate', waitSec: 900 } },
    },
    qa: { beforeMerge: false },
  });
  env.git('add', '.agents/mono-workflow.config.json');
  env.git(...AUTHOR, 'commit', '-q', '-m', 'cfg');
  const base2 = env.git('rev-parse', 'HEAD');
  env.git('branch', '-f', 'review-base', base2);
  const hRed = env.commit({ 'a.mjs': 'export const a = 500;\n' }, 'red ci commit');
  const issue = 'ACME-99';
  const dispatchDir = path.join(env.root, 'dispatch', `${issue}-a1`);
  fs.mkdirSync(path.join(dispatchDir, 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(dispatchDir, 'snapshot', `issue-${issue}.md`), contract);
  const modelRoutes = resolveModelRoutes(env.repo, base2, 'worker-default');
  const pinsFile = path.join(dispatchDir, 'pins.json');
  atomicJson(pinsFile, {
    product: 'red-ci-fixture', root: env.root, worktree: env.repo, branch: 'mono/test', baseRef: 'review-base', base: base2,
    packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, evidenceRoot: env.evidenceRoot, workerWritableRoots: [env.repo],
    verification: FAIL_CMD, hostVerification: true, ciVerification: { check: 'validate', waitSec: 900 },
    shipRepo: 'acme/redci', risk: 'risky', critical: null, release: false, modelRoutes,
    snapshot: { file: path.join(dispatchDir, 'snapshot', `issue-${issue}.md`), digest: digest(contract) },
  });
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(env.root, 'workers.json'), {
    [issue]: {
      issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, branch: 'mono/test',
      packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...FIXTURE_IDENTITY, workerWritableRoots: [env.repo],
      pins: binding, pinsVersion: 0,
    },
  });
  const reqRed = {
    product: 'red-ci-fixture', collectionId: `preflight-collect:${hRed}:1`, root: env.root, worktree: env.repo, head: hRed,
    packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...FIXTURE_IDENTITY, baseRef: 'review-base', evidenceRoot: env.evidenceRoot,
    verification: FAIL_CMD, risk: 'risky', critical: null, modelRoutes, workerWritableRoots: [env.repo], pins: binding, collect: true,
  };
  const admRed = admitRound(env.root, issue, 1, { ...reqRed, collect: false });
  let abortedOnRedCi = false;
  let sawGroupStore = false;
  await assert.rejects(
    () => verifyPreflight(reqRed, null, false, {
      runHostVerification: async () => { throw new Error('must not run host verification'); },
      readPrHead: () => hRed,
      readCiChecks: () => [{ id: 9001, name: 'validate', head_sha: hRed, status: 'completed', conclusion: 'failure', completed_at: '2026-12-23T00:00:00Z' }],
      runReviewRound: async (_input, { signal, groupStore }) => {
        sawGroupStore = Boolean(groupStore);
        signal?.addEventListener('abort', () => { abortedOnRedCi = true; }, { once: true });
        return {
          outcome: 'not-converged',
          findings: [{
            key: 'f-red-1', class: 'bug', file: 'a.mjs', line: 1, anchor: 'export const a',
            title: 'Wrong 500 constant', status: 'confirmed', outcome: 'confirmed', weight: 'P1', gateWeight: 'P1', danger: true, origin: 'introduced',
          }],
          failures: [], unreviewedFiles: [], costs: [],
        };
      },
    }),
    /concluded failure.*review findings on .*Wrong 500 constant/,
  );
  recordResult(env.root, issue, 1, admRed, { status: 'done' });
  assert.equal(abortedOnRedCi, false, 'red CI must NOT abort running review');
  assert.equal(sawGroupStore, true, 'reviewGroupStore must stay enabled on parallel CI even when hostVerification is pinned');
  const receiptRed = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${hRed}.json`), 'utf8')).receipt;
  assert.equal(receiptRed.review.outcome, 'refused');
  assert.equal(receiptRed.review.spent, false, 'red CI refusal still spends 0 review rounds');
  assert.equal(receiptRed.review.record.findings[0].title, 'Wrong 500 constant', 'review findings are preserved in receipt for one-turn fix');
});

test('MONO-1101 regression: live foreground collector dynamically imports auto-merge.mjs on ship report without ESM top-level-await deadlock', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-col-tla-')));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  const issue = 'MONO-1109';
  let holder = null;
  const waitCollectorExit = async (identity, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (lockTreeDead(identity)) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return lockTreeDead(identity);
  };
  t.after(async () => {
    if (holder && !lockTreeDead(holder)) {
      try { collectorStop({ root, issue, attempt: 1 }, 'SIGKILL'); } catch {}
      try { if (!lockTreeDead(holder)) process.kill(holder.pid, 'SIGKILL'); } catch {}
      await waitCollectorExit(holder, 15_000);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: {
      issue,
      attempt: 1,
      worktree,
      stage: 'mono-deliver',
      packRoot: PACK_ROOT,
      skillsRoot: PACK_ROOT,
      ...FIXTURE_IDENTITY,
      workerWritableRoots: [worktree, path.join(root, 'reports')],
    },
  });
  // Presence of a ship phase report forces the very first collectOnce() tick to dynamically import auto-merge.mjs
  // (which statically imports deploy.mjs -> retire.mjs -> collector.mjs).
  atomicJson(path.join(root, 'reports', `${issue}-phase-ship.json`), { phase: 'ship', result: 'not-green' });
  holder = await collectorStart({ root, issue, attempt: 1 });
  assert.equal(holder.ready, true);
  // Wait long enough for the first collectOnce() tick (including dynamic import of auto-merge.mjs) to finish.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.doesNotThrow(() => process.kill(holder.pid, 0), 'collector must stay alive after importing auto-merge.mjs');
  const stop = collectorStop({ root, issue, attempt: 1 }, 'SIGTERM');
  assert.equal(stop.status, 'stopping');
  assert.equal(await waitCollectorExit(holder, 15_000), true, 'collector must exit before temp directory cleanup');
});

test('Astra #768 blocker 1: autoMergePr refuses stale approval for SHA A after SHA B is pushed and passes --match-head-commit <approved head>', async () => {
  const headA = 'a'.repeat(40);
  const headB = 'b'.repeat(40);
  const baseSnap = (head, reviews) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews,
    threads: [],
    botComments: [],
  });

  // Approval was on SHA A, then SHA B was pushed and CI is green on B -> MUST NOT merge.
  const staleCalls = [];
  const staleSnap = baseSnap(headB, [
    { id: 1, state: 'APPROVED', commit_id: headA, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } },
  ]);
  assert.equal((await approvedReviewHead(staleSnap, headB)).ok, false);
  const staleRes = await autoMergePr({ repo: 'acme/app', pr: 901, head: headB, wait: true }, {
    readShipSnapshot: () => staleSnap,
    gh: (...args) => { staleCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '1'.repeat(40) }),
  });
  assert.equal(staleRes.merged, false);
  assert.equal(staleRes.blocked, true);
  assert.match(staleRes.reason, /approval is stale/);
  assert.deepEqual(staleCalls, [], 'stale approval for SHA A must never merge SHA B');

  // No approval at all on SHA B -> MUST NOT merge.
  const noApprovalRes = await autoMergePr({ repo: 'acme/app', pr: 902, head: headB }, {
    readShipSnapshot: () => baseSnap(headB, []),
    gh: (...args) => { staleCalls.push(args); return ''; },
  });
  assert.equal(noApprovalRes.merged, false);
  assert.equal(noApprovalRes.blocked, true);
  assert.match(noApprovalRes.reason, /no approving/);
  assert.deepEqual(staleCalls, []);

  // Re-approved on exact SHA B -> merges with --match-head-commit <approvedHead>.
  const okCalls = [];
  const okSnap = baseSnap(headB, [
    { id: 1, state: 'APPROVED', commit_id: headA, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } },
    { id: 2, state: 'APPROVED', commit_id: headB, submitted_at: '2026-12-23T00:05:00Z', user: { login: 'reviewer' } },
  ]);
  const okRes = await autoMergePr({ repo: 'acme/app', pr: 903, head: headB }, {
    readShipSnapshot: () => okSnap,
    gh: (...args) => { okCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '2'.repeat(40) }),
  });
  assert.equal(okRes.merged, true);
  assert.equal(okRes.head, headB);
  assert.deepEqual(okCalls, [['pr', 'merge', '903', '--repo', 'acme/app', '--squash', '--match-head-commit', headB]]);
});

test('Astra #768 blocker 2: evaluateShip and autoMergePr pass real judgment and block any unresolved review thread on the head', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-astra-b2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const head = 'c'.repeat(40);
  const oldHead = 'd'.repeat(40);
  const snap = ({ threads = [], botComments = [] } = {}) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    threads,
    botComments,
  });

  // evaluateShip with any real judgment (even without closures) refuses unresolved review threads.
  const openThread = { id: 'T-open-1', isResolved: false, comments: [{ id: 'C1', body: 'Fix edge case', author: { login: 'reviewer' } }] };
  assert.throws(() => evaluateShip(snap({ threads: [openThread] }), { head }), /unresolved thread T-open-1/);

  // autoMergePr blocks open review thread with 0 gh merge calls.
  const calls = [];
  const openRes = await autoMergePr({ repo: 'acme/app', pr: 910, head }, {
    readShipSnapshot: () => snap({ threads: [openThread] }),
    gh: (...args) => { calls.push(args); return ''; },
  });
  assert.equal(openRes.merged, false);
  assert.equal(openRes.blocked, true);
  assert.match(openRes.reason, /unresolved review thread T-open-1/);
  assert.deepEqual(calls, []);

  // autoMergePr reads the real judgmentFile and enforces it (stale judgment head & unaddressed bot remark both block).
  const staleJudgmentFile = path.join(dir, 'stale-judgment.json');
  atomicJson(staleJudgmentFile, { head: oldHead, closures: [], botRemarks: [] });
  const staleRes = await autoMergePr({ repo: 'acme/app', pr: 911, head, judgmentFile: staleJudgmentFile }, {
    readShipSnapshot: () => snap(),
    gh: (...args) => { calls.push(args); return ''; },
  });
  assert.equal(staleRes.merged, false);
  assert.equal(staleRes.blocked, true);
  assert.match(staleRes.reason, /judgment.*stale/);
  assert.deepEqual(calls, []);

  const unaddressedJudgmentFile = path.join(dir, 'bot-judgment.json');
  atomicJson(unaddressedJudgmentFile, { head, closures: [], botRemarks: [] });
  const botRes = await autoMergePr({ repo: 'acme/app', pr: 912, head, judgmentFile: unaddressedJudgmentFile }, {
    readShipSnapshot: () => snap({ botComments: [{ id: 'B-1', body: 'Potential leak', user: { login: 'greptile-apps[bot]', type: 'Bot' } }] }),
    gh: (...args) => { calls.push(args); return ''; },
  });
  assert.equal(botRes.merged, false);
  assert.equal(botRes.blocked, true);
  assert.match(botRes.reason, /unaddressed bot remark B-1/);
  assert.deepEqual(calls, []);

  // Resolved thread + valid judgment on head merges cleanly.
  const resolvedThread = {
    id: 'T-ok-1',
    isResolved: true,
    comments: [
      { id: 'C1', body: 'Fix edge case', author: { login: 'reviewer' } },
      { id: 'C2', body: 'Fixed', publishedAt: '2026-12-23T00:01:00Z', pullRequestReview: { state: 'COMMENTED' }, author: { login: 'owner' } },
    ],
  };
  const validJudgmentFile = path.join(dir, 'valid-judgment.json');
  atomicJson(validJudgmentFile, { head, closures: [{ threadId: 'T-ok-1', replyId: 'C2' }], botRemarks: [] });
  const okRes = await autoMergePr({ repo: 'acme/app', pr: 913, head, judgmentFile: validJudgmentFile }, {
    readShipSnapshot: () => snap({ threads: [resolvedThread] }),
    gh: (...args) => { calls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '3'.repeat(40) }),
  });
  assert.equal(okRes.merged, true);
  assert.deepEqual(calls, [['pr', 'merge', '913', '--repo', 'acme/app', '--squash', '--match-head-commit', head]]);
});

test('Astra #768 blocker 3: ship-pr.mjs ready --auto-merge and autoMergePr refuse merge when product QA failed on that SHA and merge once QA passes', async t => {
  const env = initRepo(t, 'mono-astra-b3-');
  const qaConfig = {
    schemaVersion: 1,
    projectName: 'QA Product Fixture',
    linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'none' }] },
    qa: {
      beforeMerge: true,
      mode: 'terminal',
      install: [],
      start: 'true',
      ready: { command: 'true', identity: 'copy' },
      data: { source: 'synthetic', description: 'fixture' },
      forbiddenActions: ['no external writes'],
    },
  };
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  atomicJson(path.join(env.repo, '.agents/mono-workflow.config.json'), qaConfig);
  const head = env.commit({ '.agents/mono-workflow.config.json': JSON.stringify(qaConfig, null, 2) + '\n' }, 'enable qa');
  const issue = 'ACME-42';
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: { issue, risk: 'risky' } });

  // Record a failed QA gate for this exact head.
  atomicJson(path.join(env.root, 'qa', issue, head, 'gate.json'), {
    issue,
    head,
    state: 'failed',
    reason: 'QA: checkout screen crashed on head',
  });

  const greenApprovedSnap = () => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    threads: [],
    botComments: [],
  });

  // 1. Direct autoMergePr blocks on failed QA for head (0 gh merge calls).
  const mergeCalls = [];
  const failedQaCheck = verifyQaForAutoMerge({ worktree: env.repo, root: env.root, issue, head });
  assert.equal(failedQaCheck.ok, false);
  assert.equal(failedQaCheck.state, 'failed');
  const blockedRes = await autoMergePr({ repo: 'acme/app', pr: 920, head, worktree: env.repo, root: env.root, issue }, {
    readShipSnapshot: greenApprovedSnap,
    gh: (...args) => { mergeCalls.push(args); return ''; },
  });
  assert.equal(blockedRes.merged, false);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.qa, 'failed');
  assert.match(blockedRes.reason, /checkout screen crashed/);
  assert.deepEqual(mergeCalls, []);

  // 2. Real CLI `ship-pr.mjs ready --auto-merge` marks PR ready but refuses to merge when QA failed for that SHA.
  const binDir = path.join(env.scratch, 'fake-gh-bin');
  const ghLog = path.join(env.scratch, 'gh-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(ghLog, '');
  fs.writeFileSync(path.join(binDir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');
const head = ${JSON.stringify(head)};
if (args[0] === 'api' && args[1] === 'graphql') {
  const q = args.find(a => a.startsWith('query=')) || '';
  if (q.includes('statusCheckRollup')) {
    console.log(JSON.stringify({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T00:00:00Z', completedAt: '2026-12-23T00:01:00Z', checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }));
  } else if (q.includes('reviewThreads')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
  } else {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head, createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:01:00Z', state: 'OPEN', isDraft: false, author: { login: 'owner' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', baseRefName: 'main', baseRefOid: head, baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ['validate'] } } } } } }));
  }
} else if (args[0] === 'api' && args.includes('user')) {
  console.log(JSON.stringify({ login: 'owner' }));
} else if (args[0] === 'api' && args.some(a => a.includes('/rules/branches/'))) {
  console.log(JSON.stringify([]));
} else if (args[0] === 'api' && args.some(a => a.endsWith('/reviews'))) {
  console.log(JSON.stringify([[{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:30Z', user: { login: 'reviewer' } }]]));
} else if (args[0] === 'api' && args.some(a => /\\/comments$|\\/commits$/.test(a))) {
  console.log(JSON.stringify([[]]));
} else if (args[0] === 'api' && args.some(a => /pulls\\/920$/.test(a))) {
  console.log(JSON.stringify({ head: { sha: head }, state: 'open', body: '' }));
} else if (args[0] === 'pr' && args[1] === 'ready') {
  console.log('');
} else {
  console.log(JSON.stringify({}));
}
`, { mode: 0o755 });

  const cliRes = spawnSync(process.execPath, [
    path.join(PACK_ROOT, 'scripts/ship-pr.mjs'),
    'ready', '--repo', 'acme/app', '--pr', '920', '--head', head,
    '--worktree', env.repo, '--root', env.root, '--issue', issue, '--auto-merge',
  ], {
    cwd: env.repo,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(cliRes.status, 1, `ready --auto-merge must exit 1 on failed QA: ${cliRes.stdout}\n${cliRes.stderr}`);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.equal(cliJson.ready, true);
  assert.equal(cliJson.autoMerge.merged, false);
  assert.equal(cliJson.autoMerge.blocked, true);
  assert.equal(cliJson.autoMerge.qa, 'failed');
  const recordedGh = fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(recordedGh.some(a => a[0] === 'pr' && a[1] === 'merge'), false, 'gh pr merge must NEVER run when QA failed');

  // 3. Once QA passes on that exact head (and failed gate.json is replaced), autoMergePr merges.
  fs.rmSync(path.join(env.root, 'qa', issue, head, 'gate.json'));
  const passedRes = await autoMergePr({ repo: 'acme/app', pr: 920, head, worktree: env.repo, root: env.root, issue }, {
    readShipSnapshot: greenApprovedSnap,
    qaDeliveryState: ({ head: checkedHead }) => {
      assert.equal(checkedHead, head);
      return { state: 'passed', reason: 'QA passed' };
    },
    gh: (...args) => { mergeCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '4'.repeat(40) }),
  });
  assert.equal(passedRes.merged, true);
  assert.deepEqual(mergeCalls, [['pr', 'merge', '920', '--repo', 'acme/app', '--squash', '--match-head-commit', head]]);
});

test('Astra #768 blocker 4: pending CI never enables GitHub native --auto and a later control.halt stops merge right before gh pr merge', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-astra-b4-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const head = 'e'.repeat(40);
  const makeSnap = (ciStatus, mergeStateStatus) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus,
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: ciStatus, conclusion: ciStatus === 'COMPLETED' ? 'SUCCESS' : null }],
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    threads: [],
    botComments: [],
  });

  // Scenario A: pending CI on repo with allow_auto_merge: true -> no --auto, owner sets control.halt while CI runs -> CI turns green -> halted, 0 merges.
  atomicJson(path.join(root, 'control.json'), { halt: false });
  let poll = 0;
  let clock = 1_000_000;
  const ghCalls = [];
  const resA = await autoMergePr({ repo: 'acme/app', pr: 930, head, root, wait: true, pollMs: 1000, waitSec: 60 }, {
    now: () => clock,
    sleep: async ms => {
      clock += ms;
      // Owner sets control.halt while waiting for CI.
      atomicJson(path.join(root, 'control.json'), { halt: true });
    },
    readShipSnapshot: () => {
      poll += 1;
      return poll === 1 ? makeSnap('IN_PROGRESS', 'BLOCKED') : makeSnap('COMPLETED', 'CLEAN');
    },
    gh: (...args) => { ghCalls.push(args); return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(resA.merged, false);
  assert.equal(resA.halted, true);
  assert.equal(poll, 1, 'halt observed before second merge attempt');
  assert.deepEqual(ghCalls, [], 'must never call gh pr merge --auto or gh pr merge after halt');

  // Scenario B: control.halt flips DURING readShipSnapshot right before the merge call -> re-check catches halt and skips merge.
  atomicJson(path.join(root, 'control.json'), { halt: false });
  const resB = await autoMergePr({ repo: 'acme/app', pr: 931, head, root }, {
    readShipSnapshot: () => {
      atomicJson(path.join(root, 'control.json'), { halt: true });
      return makeSnap('COMPLETED', 'CLEAN');
    },
    gh: (...args) => { ghCalls.push(args); return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(resB.merged, false);
  assert.equal(resB.halted, true);
  assert.deepEqual(ghCalls, [], 'pre-merge halt re-check must stop gh pr merge');
});

test('Astra #768 blocker 5: red CI finding titles/triggers and collector gate logs redact tokens and env secrets', async t => {
  const env = initRepo(t, 'mono-astra-b5-');
  const ghToken = ['ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const envSecret = 'super-secret-env-token-xyz-987654';
  const bearerJwt = ['Bearer ', 'eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('');
  const inlineSecret = 'secret-inline-val-42';
  const savedEnvToken = process.env.MONO_ASTRA_TEST_API_TOKEN;
  process.env.MONO_ASTRA_TEST_API_TOKEN = envSecret;
  t.after(() => {
    if (savedEnvToken === undefined) delete process.env.MONO_ASTRA_TEST_API_TOKEN;
    else process.env.MONO_ASTRA_TEST_API_TOKEN = savedEnvToken;
  });

  // 1. Direct redactSecrets preserves 40-char git SHAs while masking tokens & env secrets.
  const sampleSha = '0123456789abcdef0123456789abcdef01234567';
  const masked = redactSecrets(`head ${sampleSha} leaked ${ghToken} and ${envSecret} and ${bearerJwt} and token=${inlineSecret}`);
  assert.ok(masked.includes(sampleSha), '40-char git SHA must not be redacted');
  assert.ok(masked.includes('[REDACTED]'));
  for (const leaked of [ghToken, envSecret, bearerJwt.slice(7), inlineSecret]) {
    assert.equal(masked.includes(leaked), false, `secret must be redacted: ${leaked}`);
  }

  // 2. Red CI preserved findings in gate.mjs redact tokens in both thrown refusal reason and receipt.
  env.git('remote', 'add', 'origin', 'https://github.com/acme/redact.git');
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  atomicJson(path.join(env.repo, '.agents/mono-workflow.config.json'), {
    schemaVersion: 1, projectName: 'Redact Fixture', linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    orchestration: {
      dispatch: { verification: FAIL_CMD },
      delivery: { hostVerification: true, releaseVerification: true, ciVerification: { check: 'validate', waitSec: 900 } },
    },
    qa: { beforeMerge: false },
  });
  env.git('add', '.agents/mono-workflow.config.json');
  env.git(...AUTHOR, 'commit', '-q', '-m', 'cfg');
  const base2 = env.git('rev-parse', 'HEAD');
  env.git('branch', '-f', 'review-base', base2);
  const hRed = env.commit({ 'a.mjs': 'export const a = 777;\n' }, 'red ci token finding');
  const issue = 'ACME-95';
  const contract = '# ACME-95\nRedact secrets on red CI.\n';
  const dispatchDir = path.join(env.root, 'dispatch', `${issue}-a1`);
  fs.mkdirSync(path.join(dispatchDir, 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(dispatchDir, 'snapshot', `issue-${issue}.md`), contract);
  const modelRoutes = resolveModelRoutes(env.repo, base2, 'worker-default');
  const pinsFile = path.join(dispatchDir, 'pins.json');
  atomicJson(pinsFile, {
    product: 'redact-fixture', root: env.root, worktree: env.repo, branch: 'mono/test', baseRef: 'review-base', base: base2,
    packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, evidenceRoot: env.evidenceRoot, workerWritableRoots: [env.repo],
    verification: FAIL_CMD, hostVerification: true, ciVerification: { check: 'validate', waitSec: 900 },
    shipRepo: 'acme/redact', risk: 'risky', critical: null, release: false, modelRoutes,
    snapshot: { file: path.join(dispatchDir, 'snapshot', `issue-${issue}.md`), digest: digest(contract) },
  });
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(env.root, 'workers.json'), {
    [issue]: {
      issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, branch: 'mono/test',
      packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...FIXTURE_IDENTITY, workerWritableRoots: [env.repo],
      pins: binding, pinsVersion: 0,
    },
  });
  const reqRed = {
    product: 'redact-fixture', collectionId: `preflight-collect:${hRed}:1`, root: env.root, worktree: env.repo, head: hRed,
    packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...FIXTURE_IDENTITY, baseRef: 'review-base', evidenceRoot: env.evidenceRoot,
    verification: FAIL_CMD, risk: 'risky', critical: null, modelRoutes, workerWritableRoots: [env.repo], pins: binding, collect: true,
  };
  const admRed = admitRound(env.root, issue, 1, { ...reqRed, collect: false });
  let caughtMessage = '';
  try {
    await verifyPreflight(reqRed, null, false, {
      runHostVerification: async () => { throw new Error('must not run host verification'); },
      readPrHead: () => hRed,
      readCiChecks: () => [{ id: 9002, name: 'validate', head_sha: hRed, status: 'completed', conclusion: 'failure', completed_at: '2026-12-23T00:00:00Z' }],
      runReviewRound: async () => ({
        outcome: 'not-converged',
        findings: [{
          key: 'f-tok-1', class: 'security', file: 'a.mjs', line: 1, anchor: 'export const a',
          title: `Hardcoded token ${ghToken} / ${envSecret}`,
          trigger: `when header is ${bearerJwt} and token=${inlineSecret}`,
          reason: `leaks ${ghToken}`,
          status: 'confirmed', outcome: 'confirmed', weight: 'P1', gateWeight: 'P1', danger: true, origin: 'introduced',
        }],
        failures: [], unreviewedFiles: [], costs: [],
      }),
    });
    assert.fail('expected red CI refusal');
  } catch (error) {
    caughtMessage = error.message;
  }
  recordResult(env.root, issue, 1, admRed, { status: 'done' });
  assert.match(caughtMessage, /\[REDACTED\]/);
  const receiptReason = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${hRed}.json`), 'utf8')).receipt.review.reason;
  assert.match(receiptReason, /\[REDACTED\]/);
  for (const leaked of [ghToken, envSecret, bearerJwt.slice(7), inlineSecret]) {
    assert.equal(caughtMessage.includes(leaked), false, `thrown red-CI message must not leak ${leaked}`);
    assert.equal(receiptReason.includes(leaked), false, `saved receipt reason must not leak ${leaked}`);
  }

  // 3. collector.mjs gate child stream logging redacts tokens even when split across stdout chunks.
  const stubPack = path.join(env.scratch, 'stub-pack');
  cloneTree(PACK_ROOT, stubPack);
  const splitA = ghToken.slice(0, 12);
  const splitB = ghToken.slice(12);
  fs.writeFileSync(path.join(stubPack, 'scripts/gate.mjs'), `
process.stdout.write('gate preflight: fail: review findings leaked ' + ${JSON.stringify(splitA)});
setTimeout(() => {
  process.stdout.write(${JSON.stringify(splitB)} + ' and ' + ${JSON.stringify(envSecret)} + '\\n');
  process.exit(1);
}, 20);
`);
  const issue2 = 'ACME-96';
  const head2 = env.commit({ 'b.mjs': 'export const b = 2;\n' }, 'collector log test');
  const dispatchDir2 = path.join(env.root, 'dispatch', `${issue2}-a1`);
  fs.mkdirSync(path.join(dispatchDir2, 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(dispatchDir2, 'snapshot', `issue-${issue2}.md`), contract);
  const pinsFile2 = path.join(dispatchDir2, 'pins.json');
  atomicJson(pinsFile2, {
    product: 'redact-fixture', root: env.root, worktree: env.repo, branch: 'mono/test', baseRef: 'review-base', base: base2,
    packRoot: stubPack, skillsRoot: stubPack, evidenceRoot: env.evidenceRoot, workerWritableRoots: [env.repo],
    verification: FAIL_CMD, hostVerification: false, shipRepo: 'acme/redact', risk: 'standard', critical: null, release: false, modelRoutes,
    snapshot: { file: path.join(dispatchDir2, 'snapshot', `issue-${issue2}.md`), digest: digest(contract) },
  });
  const binding2 = { file: pinsFile2, digest: sha256File(pinsFile2) };
  const req2 = {
    product: 'redact-fixture', collectionId: `preflight-collect:${head2}:1`, root: env.root, worktree: env.repo, head: head2,
    packRoot: stubPack, skillsRoot: stubPack, ...FIXTURE_IDENTITY, baseRef: 'review-base', evidenceRoot: env.evidenceRoot,
    verification: FAIL_CMD, risk: 'standard', critical: null, modelRoutes, workerWritableRoots: [env.repo], pins: binding2, collect: false,
  };
  atomicJson(path.join(env.root, 'workers.json'), {
    [issue2]: {
      issue: issue2, attempt: 1, stage: 'mono-deliver', worktree: env.repo, branch: 'mono/test',
      packRoot: stubPack, skillsRoot: stubPack, ...FIXTURE_IDENTITY, workerWritableRoots: [env.repo],
      pins: binding2, pinsVersion: 0,
    },
  });
  const stubCollector = await import(pathToFileURL(path.join(stubPack, 'scripts/orchestrator/collector.mjs')));
  admitRound(env.root, issue2, 1, req2);
  await stubCollector.collectOnce({ root: env.root, issue: issue2, attempt: 1 });
  const collectorLog = fs.readFileSync(path.join(env.root, 'reports', `${issue2}-collector-a1.log`), 'utf8');
  assert.match(collectorLog, /\[REDACTED\]/);
  assert.equal(collectorLog.includes(ghToken), false, 'split GitHub token must be redacted in collector log');
  assert.equal(collectorLog.includes(envSecret), false, 'env secret must be redacted in collector log');
});

test('MONO-1101 solo-owner flow: zero GitHub reviews + passing Mono receipt merges exact head, stale receipt for older head blocks, empty threads pass', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-solo-receipt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headA = '1'.repeat(40);
  const headB = '2'.repeat(40);
  const base = '0'.repeat(40);
  const makeReceiptEnvelope = (head, outcome = 'clean') => {
    const receipt = {
      producer: REVIEW_PRODUCER,
      head,
      base,
      review: { outcome, round: 1 },
      consistency: { passed: true, error: null },
      verification: { source: 'ci', exitCode: 0 },
    };
    return { receipt, checksum: digest(receipt) };
  };
  const makeSoloSnap = (head, extra = {}) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    viewer: 'owner',
    requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [],
    threads: [],
    botComments: [],
    ...extra,
  });

  // Confirm evaluateShip accepts empty threads: [] cleanly (both with real judgment and null).
  assert.equal(evaluateShip(makeSoloSnap(headB), { head: headB }), 'all ship conditions satisfied');
  assert.equal(evaluateShip(makeSoloSnap(headB), null), 'all ship conditions satisfied');

  const receiptAFile = path.join(dir, `${headA}.json`);
  const receiptBFile = path.join(dir, `${headB}.json`);
  atomicJson(receiptAFile, makeReceiptEnvelope(headA, 'clean'));
  atomicJson(receiptBFile, makeReceiptEnvelope(headB, 'clean'));

  // 1. Zero GitHub reviews + passing Mono receipt for exact headB -> merges with --match-head-commit headB.
  const okCalls = [];
  const resReceipt = await autoMergePr({ repo: 'darkdepot/mono', pr: 767, head: headB, receiptFile: receiptBFile }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { okCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '9'.repeat(40) }),
  });
  assert.equal(resReceipt.merged, true);
  assert.equal(resReceipt.head, headB);
  assert.equal(resReceipt.approvalSource, 'mono-receipt');
  assert.deepEqual(okCalls, [['pr', 'merge', '767', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', headB]]);

  // 2. Zero GitHub reviews + evidenceRoot containing <headB>.json -> merges.
  const evCalls = [];
  const resEv = await autoMergePr({ repo: 'darkdepot/mono', pr: 762, head: headB, evidenceRoot: dir }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { evCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '8'.repeat(40) }),
  });
  assert.equal(resEv.merged, true);
  assert.equal(resEv.approvalSource, 'mono-receipt');
  assert.deepEqual(evCalls, [['pr', 'merge', '762', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', headB]]);

  // 3. Zero GitHub reviews + explicit judgmentFile for exact headB -> merges.
  const jFile = path.join(dir, 'judgment-b.json');
  atomicJson(jFile, { head: headB, closures: [], botRemarks: [] });
  const jCalls = [];
  const resJudgment = await autoMergePr({ repo: 'darkdepot/mono', pr: 761, head: headB, judgmentFile: jFile }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { jCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '7'.repeat(40) }),
  });
  assert.equal(resJudgment.merged, true);
  assert.equal(resJudgment.approvalSource, 'mono-judgment');
  assert.deepEqual(jCalls, [['pr', 'merge', '761', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', headB]]);

  // 4. Zero GitHub reviews + preflight proof for exact headB -> merges.
  const preflightCalls = [];
  const resPreflight = await autoMergePr({
    repo: 'darkdepot/mono', pr: 760, head: headB, preflight: { head: headB, collect: false },
  }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    verifyPreflight: async req => ({ receipt: { head: req.head } }),
    gh: (...args) => { preflightCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '6'.repeat(40) }),
  });
  assert.equal(resPreflight.merged, true);
  assert.equal(resPreflight.approvalSource, 'mono-preflight');
  assert.deepEqual(preflightCalls, [['pr', 'merge', '760', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', headB]]);

  // 5. Passing Mono receipt for OLDER headA while current PR head is headB -> MUST NOT merge.
  const blockedCalls = [];
  const resStaleReceipt = await autoMergePr({ repo: 'darkdepot/mono', pr: 758, head: headB, receiptFile: receiptAFile }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { blockedCalls.push(args); return ''; },
  });
  assert.equal(resStaleReceipt.merged, false);
  assert.equal(resStaleReceipt.blocked, true);
  assert.match(resStaleReceipt.reason, /Mono review receipt is stale/);
  assert.deepEqual(blockedCalls, [], 'receipt for older head A must never merge head B');

  // 6. evidenceRoot only has older headA receipt (missing headB) -> MUST NOT merge.
  const staleDir = path.join(dir, 'only-a');
  atomicJson(path.join(staleDir, `${headA}.json`), makeReceiptEnvelope(headA, 'clean'));
  const resMissingHead = await autoMergePr({ repo: 'darkdepot/mono', pr: 759, head: headB, evidenceRoot: staleDir }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { blockedCalls.push(args); return ''; },
  });
  assert.equal(resMissingHead.merged, false);
  assert.equal(resMissingHead.blocked, true);
  assert.match(resMissingHead.reason, /no Mono review receipt for head/);
  assert.deepEqual(blockedCalls, []);

  // 7. Non-passing Mono receipt (not-converged) for headB -> MUST NOT merge.
  const failReceiptFile = path.join(dir, 'not-converged.json');
  atomicJson(failReceiptFile, makeReceiptEnvelope(headB, 'not-converged'));
  const resNotClean = await autoMergePr({ repo: 'darkdepot/mono', pr: 757, head: headB, receiptFile: failReceiptFile }, {
    readShipSnapshot: () => makeSoloSnap(headB),
    gh: (...args) => { blockedCalls.push(args); return ''; },
  });
  assert.equal(resNotClean.merged, false);
  assert.equal(resNotClean.blocked, true);
  assert.match(resNotClean.reason, /did not pass/);
  assert.deepEqual(blockedCalls, []);

  // 8. Passing Mono receipt for headB + GitHub CHANGES_REQUESTED -> still BLOCKS!
  const resChangesRequested = await autoMergePr({ repo: 'darkdepot/mono', pr: 756, head: headB, receiptFile: receiptBFile }, {
    readShipSnapshot: () => makeSoloSnap(headB, {
      reviews: [{ id: 1, state: 'CHANGES_REQUESTED', commit_id: headB, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    }),
    gh: (...args) => { blockedCalls.push(args); return ''; },
  });
  assert.equal(resChangesRequested.merged, false);
  assert.equal(resChangesRequested.blocked, true);
  assert.match(resChangesRequested.reason, /outstanding changes requested/);
  assert.deepEqual(blockedCalls, []);
});

test('MONO-1110: collector auto-merge requires a passing Mono review receipt for exact head, triggers review when missing, rejects older-head receipts, and deliver skill requires review', async t => {
  const env = initRepo(t, 'mono-1110-review-receipt-');
  const configFile = path.join(env.repo, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  atomicJson(configFile, {
    schemaVersion: 1,
    projectName: 'AutoMerge Review Gate Fixture',
    linearTeam: 'Mono',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    orchestration: { delivery: { autoMerge: true } },
    qa: { beforeMerge: false },
  });
  env.git('add', '.agents/mono-workflow.config.json');
  env.git(...AUTHOR, 'commit', '-q', '-m', 'config');
  const base = env.git('rev-parse', 'HEAD');
  env.git('branch', '-f', 'review-base', base);

  const headA = env.commit({ 'a.mjs': 'export const a = 10;\n' }, 'commit A');
  const headB = env.commit({ 'a.mjs': 'export const a = 20;\n' }, 'commit B');
  const mergeSha = 'f'.repeat(40);
  const issue = 'MONO-1110';
  const modelRoutes = resolveModelRoutes(env.repo, base, 'worker-default');

  const stubPack = path.join(env.scratch, 'stub-pack-1110');
  cloneTree(PACK_ROOT, stubPack);
  // Preserve gate.mjs exports for auto-merge.mjs while stubbing CLI preflight execution to write a passing receipt.
  fs.renameSync(path.join(stubPack, 'scripts/gate.mjs'), path.join(stubPack, 'scripts/gate-real.mjs'));
  fs.writeFileSync(path.join(stubPack, 'scripts/gate.mjs'), `
export * from './gate-real.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
if (process.argv[2] === 'preflight') {
  const reqIdx = process.argv.indexOf('--request');
  const req = JSON.parse(fs.readFileSync(process.argv[reqIdx + 1], 'utf8'));
  const receipt = {
    producer: 'gate-review-v3',
    recordedAt: new Date().toISOString(),
    packRoot: req.packRoot,
    collectionId: req.collectionId,
    head: req.head,
    base: ${JSON.stringify(base)},
    product: req.product,
    skillsRoot: req.skillsRoot,
    pins: req.pins,
    root: fs.realpathSync(req.root),
    worktree: fs.realpathSync(req.worktree),
    evidenceRoot: fs.realpathSync(req.evidenceRoot),
    risk: req.risk,
    critical: req.critical,
    workerWritableRoots: req.workerWritableRoots.map(p => fs.realpathSync(p)).sort(),
    modelRoutes: req.modelRoutes ?? null,
    runId: crypto.randomUUID(),
    review: { outcome: 'clean', round: 1 },
    verification: { ...req.verification, source: 'ci', exitCode: 0 },
    consistency: { passed: true, error: null },
  };
  const histDir = path.join(req.evidenceRoot, 'history');
  fs.mkdirSync(histDir, { recursive: true });
  fs.writeFileSync(path.join(histDir, receipt.runId + '.json'), JSON.stringify({ receipt }));
  fs.writeFileSync(path.join(req.evidenceRoot, req.head + '.json'), JSON.stringify({ receipt }));
  console.log('gate preflight: pass: review clean (round 1 of 2)');
}
`);

  const setupAttempt = (targetIssue, targetHead, { withPins = true, packRoot = PACK_ROOT } = {}) => {
    const nowMs = Date.now();
    const dispatchDir = path.join(env.root, 'dispatch', `${targetIssue}-a1`);
    fs.mkdirSync(path.join(dispatchDir, 'snapshot'), { recursive: true });
    const contractText = `# ${targetIssue}\nMandatory review before auto-merge.\n`;
    fs.writeFileSync(path.join(dispatchDir, 'snapshot', `issue-${targetIssue}.md`), contractText);
    const reportsDir = path.join(env.root, 'reports');
    const writableRoots = [env.repo, reportsDir].map(p => fs.realpathSync(p)).sort();
    let pinsBinding = null;
    if (withPins) {
      const pinsFile = path.join(dispatchDir, 'pins.json');
      atomicJson(pinsFile, {
        product: 'automerge-review-fixture',
        root: env.root,
        worktree: env.repo,
        branch: 'mono/test',
        baseRef: 'review-base',
        base,
        packRoot,
        skillsRoot: packRoot,
        evidenceRoot: env.evidenceRoot,
        workerWritableRoots: writableRoots,
        verification: PASS_CMD,
        shipRepo: 'darkdepot/mono',
        risk: 'standard',
        critical: null,
        release: false,
        modelRoutes,
        snapshot: { file: path.join(dispatchDir, 'snapshot', `issue-${targetIssue}.md`), digest: digest(contractText) },
      });
      pinsBinding = { file: pinsFile, digest: sha256File(pinsFile) };
    }
    const workersFile = path.join(env.root, 'workers.json');
    const workers = fs.existsSync(workersFile) ? JSON.parse(fs.readFileSync(workersFile, 'utf8')) : {};
    workers[targetIssue] = {
      issue: targetIssue,
      attempt: 1,
      stage: 'mono-deliver',
      worktree: env.repo,
      branch: 'mono/test',
      config: configFile,
      evidenceRoot: env.evidenceRoot,
      packRoot,
      skillsRoot: packRoot,
      workerWritableRoots: writableRoots,
      spawned_at: new Date(nowMs - 120_000).toISOString(),
      ...FIXTURE_IDENTITY,
      ...(pinsBinding ? { pins: pinsBinding, pinsVersion: 0 } : {}),
    };
    atomicJson(workersFile, workers);
    const phaseBase = {
      issue: targetIssue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY,
    };
    atomicJson(path.join(reportsDir, `${targetIssue}-phase-code.json`), {
      ...phaseBase, phase: 'code', sequence: 1, status: 'done', head: targetHead, publishedAt: new Date(nowMs - 60_000).toISOString(),
      capsule: { phase: 'code', head: targetHead, decisions: [], writable_roots: writableRoots },
    });
    atomicJson(path.join(reportsDir, `${targetIssue}-phase-ship.json`), {
      ...phaseBase, phase: 'ship', sequence: 2, status: 'green', head: targetHead, publishedAt: new Date(nowMs - 10_000).toISOString(),
      capsule: { phase: 'ship', head: targetHead, decisions: [], writable_roots: writableRoots },
      pr: 780, prReport: { repo: 'darkdepot/mono', number: 780, head: targetHead, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' },
    });
  };

  const writeReceipt = (receiptHead, outcome = 'clean', { filenameHead = receiptHead } = {}) => {
    const receipt = {
      producer: REVIEW_PRODUCER,
      head: receiptHead,
      base,
      review: { outcome, round: 1 },
      consistency: { passed: true, error: null },
      verification: { source: 'ci', exitCode: 0 },
    };
    atomicJson(path.join(env.evidenceRoot, `${filenameHead}.json`), { receipt, checksum: digest(receipt) });
  };

  // 1. No receipt -> collector auto-merge DOES NOT merge and admits/triggers the review round instead of stalling.
  setupAttempt(issue, headA, { withPins: true });
  let deployCalls = 0;
  const noReceiptRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(deployCalls, 0, 'missing review receipt must never merge');
  assert.equal(noReceiptRes.action, 'review-requested');
  assert.equal(noReceiptRes.collectionId, `preflight-collect:${headA}:1`);
  const admittedLedger = readLedger(env.root, issue, 1);
  assert.equal(admittedLedger.length, 1, 'review round admitted into host round ledger');
  assert.equal(admittedLedger[0].admission.collectionId, `preflight-collect:${headA}:1`);
  assert.equal(admittedLedger[0].admission.request.head, headA);
  assert.equal(admittedLedger[0].result, null, 'newly requested round is in-flight for collector execution');

  // While that admitted round is in-flight, a repeated tryAutoMergeAttempt waits without merging or double-admitting.
  const waitingRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(deployCalls, 0);
  assert.equal(waitingRes.action, 'wait');
  assert.equal(waitingRes.reason, 'waiting-review');
  assert.equal(readLedger(env.root, issue, 1).length, 1);

  // 2. Once the review round completes with a passing receipt for exact headA -> collector auto-merge MERGES.
  recordResult(env.root, issue, 1, admittedLedger[0].admission, { status: 'done', gate: 'gate preflight: pass: review clean' });
  writeReceipt(headA, 'clean');
  const mergedA = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha, outcome: 'влито, ждёт выпуска' }; },
  });
  assert.equal(mergedA.action, 'merged');
  assert.equal(mergedA.closed, true);
  assert.equal(mergedA.merge, mergeSha);
  assert.equal(deployCalls, 1);

  // 3. Receipt for an OLDER headA when current Ship head is headB -> DOES NOT merge (triggers review for headB).
  const issueOlder = 'MONO-1111';
  setupAttempt(issueOlder, headB, { withPins: true });
  let olderDeployCalls = 0;
  // evidenceRoot already has passing receipt for headA, but NO receipt for headB.
  assert.equal(fs.existsSync(path.join(env.evidenceRoot, `${headA}.json`)), true);
  assert.equal(fs.existsSync(path.join(env.evidenceRoot, `${headB}.json`)), false);
  const olderRes = await tryAutoMergeAttempt({ root: env.root, issue: issueOlder, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { olderDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(olderDeployCalls, 0, 'receipt for older headA must never merge headB');
  assert.equal(olderRes.action, 'review-requested');
  assert.equal(olderRes.collectionId, `preflight-collect:${headB}:1`);

  // Tampered/stale receipt written at <headB>.json whose receipt.head is headA -> MUST NOT merge.
  const issueStalePayload = 'MONO-1112';
  setupAttempt(issueStalePayload, headB, { withPins: false });
  writeReceipt(headA, 'clean', { filenameHead: headB });
  let staleDeployCalls = 0;
  const stalePayloadRes = await tryAutoMergeAttempt({ root: env.root, issue: issueStalePayload, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { staleDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(staleDeployCalls, 0, 'receipt carrying older headA inside headB file must never merge');
  assert.equal(stalePayloadRes.action, 'stopped');
  assert.match(stalePayloadRes.reason, /Mono review receipt is stale/);
  fs.rmSync(path.join(env.evidenceRoot, `${headB}.json`), { force: true });

  // 4. Non-passing receipt (not-converged) on headB -> DOES NOT merge and does not loop; later passing receipt unblocks.
  const issueFail = 'MONO-1113';
  setupAttempt(issueFail, headB, { withPins: true });
  writeReceipt(headB, 'not-converged');
  let failDeployCalls = 0;
  const failRes = await tryAutoMergeAttempt({ root: env.root, issue: issueFail, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { failDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(failDeployCalls, 0);
  assert.equal(failRes.action, 'stopped');
  assert.match(failRes.reason, /did not pass/);
  assert.equal(readLedger(env.root, issueFail, 1).length, 0, 'non-passing receipt must not trigger an infinite review loop');
  const repeatFail = await tryAutoMergeAttempt({ root: env.root, issue: issueFail, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { failDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(repeatFail.action, 'skip');
  assert.equal(failDeployCalls, 0);
  // Once a passing receipt lands for headB (e.g. after reviewRetry), collector unblocks and merges cleanly.
  writeReceipt(headB, 'clean');
  const recoveredRes = await tryAutoMergeAttempt({ root: env.root, issue: issueFail, attempt: 1 }, {
    recordGreenShip: () => {},
    runDeploy: async () => { failDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha }; },
  });
  assert.equal(recoveredRes.action, 'merged');
  assert.equal(failDeployCalls, 1);

  // 5. End-to-end collectOnce with missing receipt: triggers review round, executes gate, writes passing receipt, and merges in one cycle.
  const headC = env.commit({ 'a.mjs': 'export const a = 30;\n' }, 'commit C');
  const issueE2e = 'MONO-1114';
  setupAttempt(issueE2e, headC, { withPins: true, packRoot: stubPack });
  let e2eDeployCalls = 0;
  const stubCollector = await import(pathToFileURL(path.join(stubPack, 'scripts/orchestrator/collector.mjs')));
  await stubCollector.collectOnce(
    { root: env.root, issue: issueE2e, attempt: 1 },
    {
      autoMergeIo: {
        recordGreenShip: () => {},
        runDeploy: async () => { e2eDeployCalls += 1; return { state: 'merged', closed: true, merge: mergeSha, outcome: 'влито, ждёт выпуска' }; },
      },
    },
  );
  assert.equal(e2eDeployCalls, 1, 'collectOnce triggers missing review round and auto-merges immediately after passing receipt');
  assert.equal(fs.existsSync(path.join(env.evidenceRoot, `${headC}.json`)), true, 'review receipt written for headC');
  assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issueE2e, 1), 'utf8')).status, 'closed');

  // 6. Delivery skill requires the review round (not optional).
  const deliverSkill = fs.readFileSync(path.join(PACK_SRC, 'skills/delivery/SKILL.md'), 'utf8');
  assert.doesNotMatch(deliverSkill, /Optional Preflight|optional preflight|добровольный круг ревью/i);
  assert.match(deliverSkill, /\*\*Круг ревью\*\* \(обязателен перед `mono:ship` и автослиянием\)/);
});

test('MONO-1119: tryAutoMergeAttempt skips closed and waiting-ci fast without reading workers.json, computes nextAt after deployFn, and collector-alive-worker.mjs is removed', async t => {
  assert.equal(fs.existsSync(path.join(PACK_SRC, 'scripts/orchestrator/collector-alive-worker.mjs')), false, 'dead collector-alive-worker.mjs must be deleted');

  const env = initRepo(t, 'mono-1119-am-');
  const issue = 'MONO-1119';
  const head = env.commit({ 'a.mjs': 'export const x = 1;\n' }, 'ready');
  const configFile = path.join(env.repo, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  atomicJson(configFile, {
    schemaVersion: 1,
    projectName: 'FastSkip Fixture',
    linearTeam: 'Mono',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    qa: { beforeMerge: false },
  });
  let clockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
  const entry = {
    issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, config: configFile,
    evidenceRoot: env.evidenceRoot, spawned_at: new Date(clockMs - 60_000).toISOString(), ...FIXTURE_IDENTITY,
  };
  const passingReceipt = {
    producer: REVIEW_PRODUCER, head, base: env.base,
    review: { outcome: 'clean', round: 1 }, consistency: { passed: true, error: null },
    verification: { source: 'ci', exitCode: 0 },
  };
  atomicJson(path.join(env.evidenceRoot, `${head}.json`), { receipt: passingReceipt, checksum: digest(passingReceipt) });
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: entry });
  const phaseBase = { issue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY };
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-code.json`), {
    ...phaseBase, phase: 'code', sequence: 1, status: 'done', head, publishedAt: new Date(clockMs - 30_000).toISOString(),
    capsule: { phase: 'code', head, decisions: [], writable_roots: [env.repo] },
  });
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-ship.json`), {
    ...phaseBase, phase: 'ship', sequence: 2, status: 'green', head, publishedAt: new Date(clockMs - 5_000).toISOString(),
    capsule: { phase: 'ship', head, decisions: [], writable_roots: [env.repo] },
    pr: 888, prReport: { repo: 'darkdepot/mono', number: 888, head, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' },
  });

  // 1. Slow deploy returning pending CI -> nextAt must be computed AFTER deployFn finishes (not before).
  let deployCalls = 0;
  const first = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => clockMs,
    pollCiMs: 15_000,
    recordGreenShip: () => {},
    readShipSnapshot: () => ({
      head, state: 'OPEN', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE',
      threads: [], reviews: [],
      checks: [{ __typename: 'CheckRun', name: 'ci-tests', head_sha: head, commit: { oid: head }, status: 'IN_PROGRESS', conclusion: null }],
    }),
    runDeploy: async () => {
      deployCalls += 1;
      clockMs += 20_000; // simulate 20s slow deploy call
      throw new Error('checks unfinished or red');
    },
  });
  assert.equal(first.action, 'wait');
  assert.equal(first.reason, 'waiting-ci');
  assert.equal(deployCalls, 1);
  const savedWait = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
  assert.equal(savedWait.nextAt, clockMs + 15_000, 'nextAt must be offset from post-deploy completion time');

  // 2. While nowMs < nextAt and ship/config files are unchanged, fast skip returns without reading workers.json.
  const workersPath = path.join(env.root, 'workers.json');
  const origWorkers = fs.readFileSync(workersPath, 'utf8');
  fs.writeFileSync(workersPath, '{INVALID JSON SHOULD NOT BE READ');
  try {
    clockMs += 5_000;
    const fastWait = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
      now: () => clockMs,
      recordGreenShip: () => {},
      runDeploy: async () => { deployCalls += 1; return { state: 'merged' }; },
    });
    assert.equal(fastWait.action, 'wait');
    assert.equal(fastWait.reason, 'waiting-ci');
    assert.equal(deployCalls, 1);
  } finally {
    fs.writeFileSync(workersPath, origWorkers);
  }

  // 3. Once merged & closed, subsequent calls fast-skip without touching workers.json.
  clockMs = savedWait.nextAt + 1_000;
  const merged = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => clockMs,
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true, merge: 'e'.repeat(40) }; },
  });
  assert.equal(merged.action, 'merged');
  assert.equal(deployCalls, 2);
  fs.writeFileSync(workersPath, '{INVALID JSON SHOULD NOT BE READ');
  try {
    const fastClosed = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
      now: () => clockMs + 1_000,
      recordGreenShip: () => {},
      runDeploy: async () => { deployCalls += 1; return { state: 'merged' }; },
    });
    assert.equal(fastClosed.action, 'skip');
    assert.equal(fastClosed.reason, 'closed');
    assert.equal(deployCalls, 2);
  } finally {
    fs.writeFileSync(workersPath, origWorkers);
  }
});

test('MONO-1119 Astra #2: stopped state for HEAD A is never inherited by HEAD B even if shipFile keeps identical size and mtime', async t => {
  const env = initRepo(t, 'mono-1119-head-reset-');
  const issue = 'MONO-1119';
  const headA = env.commit({ 'a.mjs': 'export const v = 1;\n' }, 'commit A');
  const headB = env.commit({ 'a.mjs': 'export const v = 2;\n' }, 'commit B');
  const configFile = path.join(env.repo, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  atomicJson(configFile, {
    schemaVersion: 1,
    projectName: 'HeadReset Fixture',
    linearTeam: 'Mono',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] },
    qa: { beforeMerge: false },
  });
  let clockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
  const entry = {
    issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, config: configFile,
    evidenceRoot: env.evidenceRoot, spawned_at: new Date(clockMs - 60_000).toISOString(), ...FIXTURE_IDENTITY,
  };
  const writePassingReceipt = h => {
    const rec = {
      producer: REVIEW_PRODUCER, head: h, base: env.base,
      review: { outcome: 'clean', round: 1 }, consistency: { passed: true, error: null },
      verification: { source: 'ci', exitCode: 0 },
    };
    atomicJson(path.join(env.evidenceRoot, `${h}.json`), { receipt: rec, checksum: digest(rec) });
  };
  writePassingReceipt(headA);
  writePassingReceipt(headB);
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: entry });
  const phaseBase = { issue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY };
  const codeFile = path.join(env.root, 'reports', `${issue}-phase-code.json`);
  const shipFile = path.join(env.root, 'reports', `${issue}-phase-ship.json`);
  const writePhases = h => {
    atomicJson(codeFile, {
      ...phaseBase, phase: 'code', sequence: 1, status: 'done', head: h, publishedAt: new Date(clockMs - 30_000).toISOString(),
      capsule: { phase: 'code', head: h, decisions: [], writable_roots: [env.repo] },
    });
    const payload = JSON.stringify({
      ...phaseBase, phase: 'ship', sequence: 2, status: 'green', head: h, publishedAt: new Date(clockMs - 5_000).toISOString(),
      capsule: { phase: 'ship', head: h, decisions: [], writable_roots: [env.repo] },
      pr: 889, prReport: { repo: 'darkdepot/mono', number: 889, head: h, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' },
    }, null, 2) + '\n';
    fs.writeFileSync(shipFile, payload);
  };
  writePhases(headA);

  // 1. HEAD A hits a terminal stopped error -> recorded in auto-merge.json with shipStamp bound to headA.
  let deployCalls = 0;
  const resA = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => clockMs,
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; throw new Error('PR has merge conflicts on headA'); },
  });
  assert.equal(resA.action, 'stopped');
  assert.equal(deployCalls, 1);

  // Confirm HEAD A stays cached-stopped while unchanged.
  const repeatA = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => clockMs + 1_000,
    recordGreenShip: () => {},
    runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true }; },
  });
  assert.equal(repeatA.action, 'skip');
  assert.equal(repeatA.reason, 'stopped');
  assert.equal(deployCalls, 1);

  // 2. Replace shipFile IN-PLACE with HEAD B (exact same byte size and restored mtime/atime!):
  //    cache MUST invalidate because HEAD changed from A to B, and HEAD B must merge cleanly.
  const statA = fs.statSync(shipFile);
  writePhases(headB);
  assert.equal(fs.statSync(shipFile).size, statA.size, 'headB ship report has identical byte size to headA');
  fs.utimesSync(shipFile, statA.atime, statA.mtime);

  const resB = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => clockMs + 2_000,
    recordGreenShip: () => {},
    runDeploy: async (_cmd, req) => {
      deployCalls += 1;
      assert.equal(req.head, headB);
      return { state: 'merged', closed: true, merge: 'f'.repeat(40) };
    },
  });
  assert.equal(resB.action, 'merged', 'new HEAD B must reset stopped cache from HEAD A and merge');
  assert.equal(deployCalls, 2);
  assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).head, headB);
});

test('MONO-1132 round 2: auto-merge accepts mixed-case repo in QA binding and rejects foreign repo or PR URL', async t => {
  const env = initRepo(t, 'mono-1132-r2-automerge-');
  const qaConfig = {
    schemaVersion: 1,
    projectName: 'QA Case Fixture',
    linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'none' }] },
    qa: {
      beforeMerge: true,
      mode: 'terminal',
      install: [],
      start: 'true',
      ready: { command: 'true', identity: 'copy' },
      data: { source: 'synthetic', description: 'fixture' },
      forbiddenActions: ['no external writes'],
    },
  };
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  const head = env.commit({ '.agents/mono-workflow.config.json': JSON.stringify(qaConfig, null, 2) + '\n' }, 'enable qa');
  const issue = 'ACME-42';
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: { issue, risk: 'risky' } });
  const qaRoot = path.join(env.root, 'qa');
  const dir = path.join(qaRoot, issue, head);
  fs.mkdirSync(dir, { recursive: true });
  const proof = path.join(dir, 'session.cast');
  fs.writeFileSync(proof, 'recorded session');
  atomicJson(path.join(qaRoot, 'state.json'), { tasks: { [issue]: { head, project: null } }, projects: {} });

  const baseExpected = {
    issue, head, base: env.base, scope: 'task', mode: 'ship', recipeSource: 'config', kind: 'behavior',
    evidenceRoot: qaRoot, expectedItems: [{ id: 'C1', source: 'task', expectation: 'Case check passes' }], taskCriteria: ['C1'],
  };
  const qaCert = {
    ...baseExpected, gateEligible: true, verdict: 'passed',
    items: [{ id: 'C1', source: 'task', expectation: 'Case check passes', outcome: 'passed', evidence: [proof] }],
  };
  const saveQa = shipFields => {
    atomicJson(path.join(dir, 'task-report.json'), { certificate: 'mono-qa certificate\n' + JSON.stringify(qaCert) });
    atomicJson(path.join(dir, 'task-expected.json'), { ...baseExpected, ...shipFields });
    pinLegacyQaFixtureReports(env.root);
  };
  const greenSnap = () => ({
    head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    viewer: 'owner', requiredChecks: ['validate'],
    checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
    threads: [], botComments: [],
  });

  // 1. Mixed-case repo (ACME/App vs acme/app, acme/app.git, lowercase PR URL) passes QA check and merges preserving ACME/App.
  for (const savedShip of [
    { ship: { issue, head, pr: 920, repo: 'acme/app' } },
    { ship: { issue, head, pr: 'https://github.com/acme/app/pull/920' } },
    { ship: { issue, head, pr: '#920', repo: 'https://github.com/acme/app.git' } },
    { shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/acme/app/pull/920` },
  ]) {
    saveQa(savedShip);
    const check = verifyQaForAutoMerge({ worktree: env.repo, root: env.root, issue, head, repo: 'ACME/App', pr: 920 });
    assert.equal(check.ok, true, JSON.stringify({ savedShip, check }));
  }
  const mergeCalls = [];
  const merged = await autoMergePr({ repo: 'ACME/App', pr: 920, head, worktree: env.repo, root: env.root, issue }, {
    readShipSnapshot: greenSnap,
    gh: (...args) => { mergeCalls.push(args); return ''; },
    ghJson: () => ({ merge_commit_sha: '5'.repeat(40) }),
  });
  assert.equal(merged.merged, true, JSON.stringify(merged));
  assert.deepEqual(mergeCalls, [['pr', 'merge', '920', '--repo', 'ACME/App', '--squash', '--match-head-commit', head]]);

  // 2. Foreign repo or foreign PR (including via PR URL) still blocks auto-merge with 0 gh merge calls.
  for (const [label, savedShip, pattern] of [
    ['foreign repo slug', { ship: { issue, head, pr: 920, repo: 'other/app' } }, /repository mismatch/],
    ['foreign repo via PR URL', { ship: { issue, head, pr: 'https://github.com/other/app/pull/920' } }, /repository mismatch/],
    ['foreign PR via PR URL', { ship: { issue, head, pr: 'https://github.com/acme/app/pull/999' } }, /PR number mismatch/],
  ]) {
    saveQa(savedShip);
    const blockedCalls = [];
    const res = await autoMergePr({ repo: 'ACME/App', pr: 920, head, worktree: env.repo, root: env.root, issue }, {
      readShipSnapshot: greenSnap,
      gh: (...args) => { blockedCalls.push(args); return ''; },
    });
    assert.equal(res.merged, false, label);
    assert.equal(res.blocked, true, label);
    assert.match(res.reason, pattern, label);
    assert.deepEqual(blockedCalls, [], label);
  }
});

function makeAutoMergeFixture(t, prefix, commitVal) {
  const env = initRepo(t, prefix);
  const head = env.commit({ 'a.mjs': `export const a = ${commitVal};\n` }, 'ready');
  const configFile = path.join(env.repo, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  atomicJson(configFile, { schemaVersion: 1, projectName: 'AM', linearTeam: 'Mono', languages: { linear: 'Russian', repo: 'English' }, deploy: { targets: [{ kind: 'pack' }] }, qa: { beforeMerge: false } });
  const baseClockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
  const rec = { producer: REVIEW_PRODUCER, head, base: env.base, review: { outcome: 'clean', round: 1 }, consistency: { passed: true, error: null }, verification: { source: 'ci', exitCode: 0 } };
  atomicJson(path.join(env.evidenceRoot, `${head}.json`), { receipt: rec, checksum: digest(rec) });
  const setupIssue = (issue, pr) => {
    const wf = path.join(env.root, 'workers.json');
    const workers = fs.existsSync(wf) ? JSON.parse(fs.readFileSync(wf, 'utf8')) : {};
    workers[issue] = { issue, attempt: 1, stage: 'mono-deliver', worktree: env.repo, config: configFile, evidenceRoot: env.evidenceRoot, spawned_at: new Date(baseClockMs - 60_000).toISOString(), ...FIXTURE_IDENTITY };
    atomicJson(wf, workers);
    const pb = { issue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY };
    atomicJson(path.join(env.root, 'reports', `${issue}-phase-code.json`), { ...pb, phase: 'code', sequence: 1, status: 'done', head, publishedAt: new Date(baseClockMs - 30_000).toISOString(), capsule: { phase: 'code', head, decisions: [], writable_roots: [env.repo] } });
    atomicJson(path.join(env.root, 'reports', `${issue}-phase-ship.json`), { ...pb, phase: 'ship', sequence: 2, status: 'green', head, publishedAt: new Date(baseClockMs - 5_000).toISOString(), capsule: { phase: 'ship', head, decisions: [], writable_roots: [env.repo] }, pr, prReport: { repo: 'darkdepot/mono', number: pr, head, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' } });
  };
  return { env, head, baseClockMs, setupIssue };
}

test('MONO-1165 A: tryAutoMergeAttempt waits with nextAt on unfinished main validation without logging merge, while red tip stops', async t => {
  const { env, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-am-a-', 1165);
  let clockMs = baseClockMs, callsA = 0;
  setupIssue('MONO-1165', 901);
  const resWait = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1165', attempt: 1 }, {
    now: () => clockMs, pollCiMs: 15_000, recordGreenShip: () => {},
    runDeploy: async () => { callsA += 1; throw new Error('deploy: landing tip validation unfinished (check unfinished); repeat deploy merge'); },
  });
  assert.equal(resWait.action, 'wait');
  assert.equal(resWait.reason, 'waiting-ci');
  const savedA = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1165', 1), 'utf8'));
  assert.equal(savedA.status, 'waiting-ci');
  assert.equal(savedA.nextAt, clockMs + 15_000);
  assert.equal(fs.existsSync(path.join(env.root, 'ledger.md')), false, 'unfinished main check must not record AUTO-MERGED');
  clockMs = savedA.nextAt + 1_000;
  const resMerged = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1165', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    runDeploy: async () => { callsA += 1; return { state: 'merged', closed: true, merge: 'e'.repeat(40) }; },
  });
  assert.equal(resMerged.action, 'merged');
  assert.equal(callsA, 2);

  setupIssue('MONO-1166', 902);
  const resRed = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1166', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    runDeploy: async () => { throw new Error('deploy: landing tip is red; corrective authorization required'); },
  });
  assert.equal(resRed.action, 'stopped');
});

test('MONO-1165 B: tryAutoMergeAttempt waits with nextAt on PR file list unavailable/incomplete and transient GitHub error, while real refusals stop', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-am-b-', 1166);
  let clockMs = baseClockMs;
  for (const [issue, pr, outcome] of [
    ['MONO-1167', 903, async () => ({ state: 'blocked', outcome: null, targets: [0], reason: 'PR file list unavailable: HTTP 502 Bad Gateway' })],
    ['MONO-1168', 904, async () => ({ state: 'blocked', outcome: null, targets: [0], reason: 'PR file list incomplete: expected 5, read 3' })],
    ['MONO-1169', 905, async () => { throw new Error('Command failed: gh api repos/darkdepot/mono/pulls/905\nHTTP 503 Service Unavailable'); }],
  ]) {
    setupIssue(issue, pr);
    const waitRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, { now: () => clockMs, pollQueueMs: 15_000, recordGreenShip: () => {}, runDeploy: outcome });
    assert.equal(waitRes.action, 'wait', issue);
    const saved = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.equal(saved.nextAt, clockMs + 15_000, issue);
    clockMs = saved.nextAt + 1_000;
    assert.equal((await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, { now: () => clockMs, recordGreenShip: () => {}, runDeploy: async () => ({ state: 'merged', closed: true, merge: 'f'.repeat(40) }) })).action, 'merged', issue);
  }
  setupIssue('MONO-1170', 906);
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1170', attempt: 1 }, { now: () => clockMs, recordGreenShip: () => {}, runDeploy: async () => { throw new Error('deploy: head changed; back to Ship'); } })).action, 'stopped');
  setupIssue('MONO-1171', 907);
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1171', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    readShipSnapshot: () => ({ head, state: 'OPEN', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', threads: [], reviews: [], checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    runDeploy: async () => { throw new Error('deploy: checks unfinished or red'); },
  })).action, 'stopped');
});

const makePrSnap = (head, extra = {}) => ({
  head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', viewer: 'owner', requiredChecks: ['validate'],
  checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
  reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-24T00:00:00Z', user: { login: 'reviewer' } }], threads: [], botComments: [], ...extra,
});

test('MONO-1165 D: autoMergePr and pending-CI classification ignore non-urgent bot threads but block urgent bot and human threads', async t => {
  const head = 'c'.repeat(40);
  const botP2 = { id: 'T-bot-p2', isResolved: false, comments: [{ id: 'B1', body: 'P2: consider renaming helper', author: { login: 'greptile-apps[bot]' } }] };
  const okCalls = [];
  const resBotP2 = await autoMergePr({ repo: 'darkdepot/mono', pr: 950, head }, { readShipSnapshot: () => makePrSnap(head, { threads: [botP2] }), gh: (...a) => { okCalls.push(a); return ''; }, ghJson: () => ({ merge_commit_sha: '1'.repeat(40) }) });
  assert.equal(resBotP2.merged, true, JSON.stringify(resBotP2));
  assert.deepEqual(okCalls, [['pr', 'merge', '950', '--repo', 'darkdepot/mono', '--squash', '--match-head-commit', head]]);

  const resPending = await autoMergePr({ repo: 'darkdepot/mono', pr: 951, head }, { readShipSnapshot: () => makePrSnap(head, { threads: [botP2], mergeStateStatus: 'BLOCKED', checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'IN_PROGRESS', conclusion: null }] }), gh: () => { throw new Error('no merge'); } });
  assert.equal(resPending.merged, false); assert.equal(resPending.pending, true);

  const customBot = { id: 'T-custom-bot', isResolved: false, comments: [{ id: 'B-c', body: 'Minor nit', author: { login: 'custom-review[bot]' } }] };
  const resCustom = await autoMergePr({ repo: 'darkdepot/mono', pr: 952, head, policy: { botChecks: ['Custom Review'] } }, {
    readShipSnapshot: () => makePrSnap(head, { threads: [customBot], checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'Custom Review', head, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'custom-review' } } }] }),
    gh: () => '', ghJson: () => ({ merge_commit_sha: '2'.repeat(40) }),
  });
  assert.equal(resCustom.merged, true);

  const blockedCalls = [];
  for (const thread of [
    { id: 'T-bot-p1', isResolved: false, comments: [{ id: 'B2', body: 'P1: null dereference', author: { login: 'greptile-apps[bot]' } }] },
    { id: 'T-bot-p0-reply', isResolved: false, comments: [{ id: 'B3', body: 'P2: nit', author: { login: 'greptile-apps[bot]' } }, { id: 'B4', body: 'Actually P0: data loss', author: { login: 'greptile-apps[bot]' } }] },
    { id: 'T-human', isResolved: false, comments: [{ id: 'H1', body: 'Please rename this', author: { login: 'reviewer' } }] },
  ]) {
    const res = await autoMergePr({ repo: 'darkdepot/mono', pr: 953, head }, { readShipSnapshot: () => makePrSnap(head, { threads: [thread] }), gh: (...a) => { blockedCalls.push(a); return ''; } });
    assert.equal(res.merged, false, thread.id); assert.equal(res.blocked, true, thread.id);
    assert.match(res.reason, new RegExp(`unresolved review thread ${thread.id}`));
  }
  assert.deepEqual(blockedCalls, []);

  const { env, head: h, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-bot-ci-', 2);
  setupIssue('MONO-1165', 955);
  const waitBotRes = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1165', attempt: 1 }, {
    now: () => baseClockMs, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(h, { mergeStateStatus: 'BLOCKED', threads: [botP2], reviews: [], checks: [{ __typename: 'CheckRun', name: 'validate', head: h, status: 'IN_PROGRESS', conclusion: null }] }),
    runDeploy: async () => { throw new Error('deploy: checks unfinished or red'); },
  });
  assert.equal(waitBotRes.action, 'wait'); assert.equal(waitBotRes.reason, 'waiting-ci');
});

test('MONO-1165 addendum: unresolved threads stop with PR link without retry loops and merge once resolved', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-threads-', 1167);
  let clockMs = baseClockMs, resolved = false, deployCalls = 0, snapCalls = 0;
  setupIssue('MONO-1180', 960);
  const io1 = {
    now: () => clockMs, pollThreadsMs: 30_000, recordGreenShip: () => {},
    readShipSnapshot: () => { snapCalls += 1; return makePrSnap(head, { mergeStateStatus: resolved ? 'CLEAN' : 'BLOCKED', reviews: [], threads: [{ id: 'T-cq-960', isResolved: resolved, comments: [{ id: 'C1', body: 'P2: nit', author: { login: 'greptile-apps[bot]' } }] }] }); },
    runDeploy: async () => { deployCalls += 1; if (!resolved) throw new Error('deploy: merge state is not clean'); return { state: 'merged', closed: true, merge: 'a'.repeat(40) }; },
  };
  const r1 = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1180', attempt: 1 }, io1);
  assert.equal(r1.action, 'stopped'); assert.match(r1.reason, /unresolved review thread T-cq-960.*https:\/\/github\.com\/darkdepot\/mono\/pull\/960/);
  const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1180', 1), 'utf8'));
  assert.equal(st1.status, 'stopped'); assert.equal(st1.threadsBlocked, true);
  clockMs += 5_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1180', attempt: 1 }, io1)).action, 'skip');
  assert.equal(deployCalls, 1); assert.equal(snapCalls, 1);
  clockMs = st1.nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1180', attempt: 1 }, io1)).action, 'skip');
  assert.equal(deployCalls, 1, 'must not retry deploy merge while thread stays open'); assert.equal(snapCalls, 2);
  resolved = true;
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1180', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1180', attempt: 1 }, io1)).action, 'merged');
  assert.equal(deployCalls, 2);

  setupIssue('MONO-1181', 961);
  let resolved2 = false;
  const io2 = {
    now: () => clockMs, pollThreadsMs: 30_000, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: resolved2 ? 'CLEAN' : 'BLOCKED', reviews: [], threads: [{ id: 'T-rule-961', isResolved: resolved2, comments: [{ id: 'C2', body: 'Fix', author: { login: 'reviewer' } }] }] }),
    runDeploy: async () => { if (!resolved2) throw new Error('gh: GraphQL: Pull request is not mergeable: review threads must be resolved'); return { state: 'merged', closed: true, merge: 'b'.repeat(40) }; },
  };
  const rRule = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1181', attempt: 1 }, io2);
  assert.equal(rRule.action, 'stopped'); assert.match(rRule.reason, /https:\/\/github\.com\/darkdepot\/mono\/pull\/961/);
  resolved2 = true;
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1181', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1181', attempt: 1 }, io2)).action, 'merged');

  let polls = 0;
  const blockedRule = await autoMergePr({ repo: 'darkdepot/mono', pr: 962, head, wait: true, pollMs: 1000, waitSec: 60 }, {
    readShipSnapshot: () => { polls += 1; return makePrSnap(head, { mergeStateStatus: 'BLOCKED', threads: [{ id: 'T-cq-962', isResolved: false, comments: [{ id: 'C3', body: 'P2: nit', author: { login: 'greptile-apps[bot]' } }] }] }); },
    gh: () => { throw new Error('must not call gh pr merge'); },
  });
  assert.equal(blockedRule.merged, false); assert.equal(blockedRule.blocked, true); assert.equal(polls, 1);
  assert.match(blockedRule.reason, /unresolved review thread T-cq-962.*https:\/\/github\.com\/darkdepot\/mono\/pull\/962/);

  const ghRefused = await autoMergePr({ repo: 'darkdepot/mono', pr: 963, head }, {
    readShipSnapshot: () => makePrSnap(head),
    gh: () => { throw new Error('Pull request #963 is not mergeable: All comments must be resolved'); },
  });
  assert.equal(ghRefused.merged, false); assert.equal(ghRefused.blocked, true);
  assert.match(ghRefused.reason, /unresolved review thread.*https:\/\/github\.com\/darkdepot\/mono\/pull\/963/);
});

test('MONO-1165 Notes: transient CLEAN re-read and UNSTABLE optional check wait and merge, while conflict and open thread stop with clear reason', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-notes-', 1168);
  let clockMs = baseClockMs, callsA = 0, callsB = 0;

  setupIssue('MONO-1182', 970);
  const ioA = {
    now: () => clockMs, pollCiMs: 15_000, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { reviews: [] }),
    runDeploy: async () => { callsA += 1; if (callsA === 1) throw new Error('deploy: merge state is not clean'); return { state: 'merged', closed: true, merge: 'c'.repeat(40) }; },
  };
  const rClean = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1182', attempt: 1 }, ioA);
  assert.equal(rClean.action, 'wait'); assert.equal(rClean.reason, 'waiting-ci');
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1182', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1182', attempt: 1 }, ioA)).action, 'merged');
  assert.equal(callsA, 2);

  setupIssue('MONO-1183', 971);
  const ioB = {
    now: () => clockMs, pollCiMs: 15_000, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: 'UNSTABLE', reviews: [], checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'optional-preview', head, status: 'IN_PROGRESS', conclusion: null }] }),
    runDeploy: async () => { callsB += 1; if (callsB === 1) throw new Error('deploy: merge state is not clean'); return { state: 'merged', closed: true, merge: 'd'.repeat(40) }; },
  };
  const rUnstable = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1183', attempt: 1 }, ioB);
  assert.equal(rUnstable.action, 'wait'); assert.equal(rUnstable.reason, 'waiting-ci');
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1183', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1183', attempt: 1 }, ioB)).action, 'merged');

  setupIssue('MONO-1184', 972);
  const rConflict = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1184', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING', reviews: [] }),
    runDeploy: async () => { throw new Error('deploy: merge state is not clean'); },
  });
  assert.equal(rConflict.action, 'stopped'); assert.match(rConflict.reason, /conflict/i); assert.doesNotMatch(rConflict.reason, /merge state is not clean/i);

  setupIssue('MONO-1185', 973);
  const rThread = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1185', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: 'BLOCKED', reviews: [], threads: [{ id: 'T-hum-973', isResolved: false, comments: [{ id: 'H9', body: 'Fix', author: { login: 'reviewer' } }] }] }),
    runDeploy: async () => { throw new Error('deploy: merge state is not clean'); },
  });
  assert.equal(rThread.action, 'stopped');
  assert.match(rThread.reason, /unresolved review thread T-hum-973.*https:\/\/github\.com\/darkdepot\/mono\/pull\/973/);
  assert.doesNotMatch(rThread.reason, /merge state is not clean/i);
});

test('MONO-1165 r1 #1: bot-started thread with published human reply blocks autoMergePr while Ship reply does not', async () => {
  const head = 'c'.repeat(40);
  const botRoot = { id: 'B1', body: 'P2: style nit', author: { login: 'greptile-apps[bot]' }, pullRequestReview: { state: 'COMMENTED' } };
  const humanReply = { id: 'H2', body: 'Не вливай, здесь гонка при рестарте', author: { login: 'owner' }, pullRequestReview: { state: 'COMMENTED' } };
  const shipReply = { id: 'S2', body: '<!-- mono:ship --> deferred', author: { login: 'owner' }, pullRequestReview: { state: 'COMMENTED' } };
  const pendingHuman = { id: 'H3', body: 'draft note', author: { login: 'owner' }, pullRequestReview: { state: 'PENDING' } };

  const blockedCalls = [];
  const resHuman = await autoMergePr({ repo: 'darkdepot/mono', pr: 980, head }, {
    readShipSnapshot: () => makePrSnap(head, { threads: [{ id: 'T-bot-hum', isResolved: false, comments: [botRoot, humanReply] }] }),
    gh: (...a) => { blockedCalls.push(a); return ''; },
    ghJson: () => ({ merge_commit_sha: '8'.repeat(40) }),
  });
  assert.deepEqual(blockedCalls, [], 'human reply inside bot thread must prevent gh pr merge');
  assert.equal(resHuman.merged, false);
  assert.equal(resHuman.blocked, true);
  assert.match(resHuman.reason, /unresolved review thread T-bot-hum/);

  for (const [pr, comments] of [[981, [botRoot, shipReply]], [982, [botRoot, pendingHuman]]]) {
    const resOk = await autoMergePr({ repo: 'darkdepot/mono', pr, head }, {
      readShipSnapshot: () => makePrSnap(head, { threads: [{ id: `T-ok-${pr}`, isResolved: false, comments }] }),
      gh: () => '', ghJson: () => ({ merge_commit_sha: '9'.repeat(40) }),
    });
    assert.equal(resOk.merged, true, `PR ${pr} should merge`);
  }
});

test('MONO-1165 r1 #3: late remark after Ship pauses with nextAt, stays quiet on same reason, and merges once closed on same SHA', async t => {
  const { env, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-r1-late-', 1186);
  let clockMs = baseClockMs, closed = false, deployCalls = 0;
  setupIssue('MONO-1186', 983);
  const io = {
    now: () => clockMs, pollThreadsMs: 30_000, recordGreenShip: () => {},
    runDeploy: async () => {
      deployCalls += 1;
      if (!closed) throw new Error('deploy: new remarks after Ship: PRRC_late_p2; use pr-publications.mjs reply');
      return { state: 'merged', closed: true, merge: 'e'.repeat(40) };
    },
  };
  const r1 = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1186', attempt: 1 }, io);
  assert.equal(r1.action, 'stopped');
  assert.match(r1.reason, /new remarks after Ship: PRRC_late_p2/);
  const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1186', 1), 'utf8'));
  assert.equal(st1.status, 'stopped');
  assert.equal(st1.nextAt, clockMs + 30_000);

  clockMs += 5_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1186', attempt: 1 }, io)).action, 'skip');
  assert.equal(deployCalls, 1);

  clockMs = st1.nextAt + 1_000;
  const rSame = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1186', attempt: 1 }, io);
  assert.equal(rSame.action, 'skip', 'unchanged late remark reason must not emit repeat stop notifications');
  assert.equal(deployCalls, 2);
  const st2 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1186', 1), 'utf8'));
  assert.equal(st2.status, 'stopped');
  assert.equal(st2.reason, st1.reason);
  assert.equal(st2.nextAt, clockMs + 30_000);

  closed = true;
  clockMs = st2.nextAt + 1_000;
  const rMerged = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1186', attempt: 1 }, io);
  assert.equal(rMerged.action, 'merged');
  assert.equal(deployCalls, 3);
});

test('MONO-1165 r1 #4: base branch policy prohibits the merge re-reads PR and classifies thread, transient state, and real obstacle', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-r1-policy-', 1187);
  let clockMs = baseClockMs;
  const policyErr = 'gh: GraphQL: Pull request is not mergeable: the base branch policy prohibits the merge';

  // A: thread appeared between read and gh pr merge -> threadsBlocked with PR link, merges after resolve.
  setupIssue('MONO-1187', 984);
  let resolved = false;
  const ioThread = {
    now: () => clockMs, pollThreadsMs: 30_000, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: resolved ? 'CLEAN' : 'BLOCKED', reviews: [], threads: [{ id: 'T-race-984', isResolved: resolved, comments: [{ id: 'R1', body: 'P2: nit', author: { login: 'greptile-apps[bot]' } }] }] }),
    runDeploy: async () => { if (!resolved) throw new Error(policyErr); return { state: 'merged', closed: true, merge: 'a'.repeat(40) }; },
  };
  const rThr = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1187', attempt: 1 }, ioThread);
  assert.equal(rThr.action, 'stopped');
  assert.match(rThr.reason, /unresolved review thread T-race-984.*https:\/\/github\.com\/darkdepot\/mono\/pull\/984/);
  assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1187', 1), 'utf8')).threadsBlocked, true);
  resolved = true;
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1187', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1187', attempt: 1 }, ioThread)).action, 'merged');

  // B: transient CLEAN re-read -> waiting-ci, then merges.
  setupIssue('MONO-1188', 985);
  let callsB = 0;
  const ioClean = {
    now: () => clockMs, pollCiMs: 15_000, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { reviews: [] }),
    runDeploy: async () => { callsB += 1; if (callsB === 1) throw new Error(policyErr); return { state: 'merged', closed: true, merge: 'b'.repeat(40) }; },
  };
  const rWait = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1188', attempt: 1 }, ioClean);
  assert.equal(rWait.action, 'wait'); assert.equal(rWait.reason, 'waiting-ci');
  clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, 'MONO-1188', 1), 'utf8')).nextAt + 1_000;
  assert.equal((await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1188', attempt: 1 }, ioClean)).action, 'merged');

  // C: real conflict -> stopped with conflict reason.
  setupIssue('MONO-1189', 986);
  const rConf = await tryAutoMergeAttempt({ root: env.root, issue: 'MONO-1189', attempt: 1 }, {
    now: () => clockMs, recordGreenShip: () => {},
    readShipSnapshot: () => makePrSnap(head, { mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING', reviews: [] }),
    runDeploy: async () => { throw new Error(policyErr); },
  });
  assert.equal(rConf.action, 'stopped'); assert.match(rConf.reason, /conflict/i);

  // D: autoMergePr also re-reads and classifies on base branch policy error instead of throwing raw error.
  let snapCount = 0;
  const rPr = await autoMergePr({ repo: 'darkdepot/mono', pr: 987, head }, {
    readShipSnapshot: () => {
      snapCount += 1;
      return snapCount === 1
        ? makePrSnap(head)
        : makePrSnap(head, { mergeStateStatus: 'BLOCKED', threads: [{ id: 'T-race-987', isResolved: false, comments: [{ id: 'R2', body: 'P2: nit', author: { login: 'greptile-apps[bot]' } }] }] });
    },
    gh: () => { throw new Error(policyErr); },
  });
  assert.equal(rPr.merged, false); assert.equal(rPr.blocked, true);
  assert.match(rPr.reason, /unresolved review thread T-race-987.*https:\/\/github\.com\/darkdepot\/mono\/pull\/987/);
});

test('MONO-1165 r1 #5: Go HTTP timeout errors wait via waiting-queue and retry to merge', async t => {
  const { env, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1165-r1-timeout-', 1190);
  let clockMs = baseClockMs;
  for (const [issue, pr, msg] of [
    ['MONO-1190', 988, 'Post "https://api.github.com/graphql": context deadline exceeded (Client.Timeout exceeded while awaiting headers)'],
    ['MONO-1191', 989, 'gh: request failed: Client.Timeout exceeded'],
    ['MONO-1192', 990, 'read tcp 10.0.0.1:54321->140.82.121.6:443: i/o timeout'],
  ]) {
    setupIssue(issue, pr);
    const rWait = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
      now: () => clockMs, pollQueueMs: 15_000, recordGreenShip: () => {},
      runDeploy: async () => { throw new Error(msg); },
    });
    assert.equal(rWait.action, 'wait', issue);
    assert.equal(rWait.reason, 'waiting-queue', issue);
    clockMs = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).nextAt + 1_000;
    assert.equal((await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
      now: () => clockMs, recordGreenShip: () => {},
      runDeploy: async () => ({ state: 'merged', closed: true, merge: 'f'.repeat(40) }),
    })).action, 'merged', issue);
  }
});

test('MONO-1135 verifyQaForAutoMerge waits only for risky non-release tasks and still blocks on explicit failed gate.json', async t => {
  const env = initRepo(t, 'mono-1135-automerge-qa-');
  const qaConfig = {
    schemaVersion: 1, projectName: 'QA Risk Fixture', linearTeam: 'Acme',
    languages: { linear: 'Russian', repo: 'English' }, deploy: { targets: [{ kind: 'none' }] },
    qa: { beforeMerge: true, mode: 'terminal', install: [], start: 'true',
      ready: { command: 'true', identity: 'copy' }, data: { source: 'synthetic', description: 'fixture' },
      forbiddenActions: ['no external writes'] },
  };
  fs.mkdirSync(path.join(env.repo, '.agents'), { recursive: true });
  const head = env.commit({ '.agents/mono-workflow.config.json': JSON.stringify(qaConfig, null, 2) + '\n' }, 'enable qa');
  const issue = 'ACME-1135';
  const workersFile = path.join(env.root, 'workers.json');
  const check = (config = qaConfig) => verifyQaForAutoMerge({ config, root: env.root, issue, head });

  // Risky waits; tiny, standard, deep proceed without QA.
  atomicJson(workersFile, { [issue]: { issue, risk: 'risky' } });
  assert.equal(check().ok, false);
  assert.equal(check().waiting, true);
  for (const risk of ['tiny', 'standard', 'deep']) {
    atomicJson(workersFile, { [issue]: { issue, risk } });
    const res = check();
    assert.deepEqual([res.ok, res.state, res.reason], [true, 'not-connected', 'тестировщик проверит выпуск целиком'], risk);
  }
  // Unrecorded risk (no risk class, no entry) proceeds openly.
  atomicJson(workersFile, { [issue]: { issue } });
  assert.deepEqual(check(), { ok: true, state: 'not-connected', reason: 'риск задачи не записан, тестировщик проверит её в выпуске' });
  fs.rmSync(workersFile);
  assert.deepEqual(check(), { ok: true, state: 'not-connected', reason: 'риск задачи не записан, тестировщик проверит её в выпуске' });
  // Risky with unreadable pins still waits; beforeMerge: false with risky does not wait.
  const pinsFile = path.join(env.root, 'dispatch', `${issue}-a1`, 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  fs.writeFileSync(pinsFile, '{ broken');
  atomicJson(workersFile, { [issue]: { issue, risk: 'risky', pins: { file: pinsFile } } });
  assert.equal(check().waiting, true);
  assert.equal(check({ ...qaConfig, qa: { ...qaConfig.qa, beforeMerge: false } }).ok, true);
  // Without the task key the risk is unknown: refuse, never guess.
  const keyless = verifyQaForAutoMerge({ config: qaConfig, root: env.root, head });
  assert.deepEqual([keyless.ok, keyless.blocked, keyless.state], [false, true, 'missing']);
  // Explicit failed gate.json on the same head still blocks even for an ordinary task.
  atomicJson(workersFile, { [issue]: { issue, risk: 'standard' } });
  atomicJson(path.join(env.root, 'qa', issue, head, 'gate.json'), { issue, head, state: 'failed', reason: 'QA: crash on head' });
  const failed = check();
  assert.equal(failed.ok, false);
  assert.equal(failed.blocked, true);
  assert.equal(failed.state, 'failed');
  // The owner switched QA off: its old failure holds nothing.
  assert.equal(check({ ...qaConfig, qa: { ...qaConfig.qa, enabled: false } }).reason, 'владелец отключил тестировщика');
});

test('MONO-1418 R2: autoMergePr and tryAutoMergeAttempt return debt at merge without storing it in gate.json or auto-merge.json', async t => {
  const env = initRepo(t, 'mono-1418-am-');
  const { writeQaFixtureInputs, writeFixtureVideo, fixtureReport } = await import('./fixtures/qa-publication.mjs');
  const { openQaPass, publishPassFile, settlePass } = await import('./qa-progress.mjs');
  const issue = 'ACME-1418', base = env.commit({ 'a.txt': 'base\n' }, 'base'), head = env.commit({ 'a.txt': 'change\n' }, 'change');
  const qa = writeQaFixtureInputs({ root: env.root, issue, head, base });
  const config = { schemaVersion: 1, projectName: 'Маяк', linearTeam: 'ACME', languages: { linear: 'Russian', repo: 'English' },
    deploy: { targets: [{ kind: 'pack' }] }, qa: { ...qa.config.qa, beforeMerge: true } };
  const configPath = path.join(env.repo, '.agents/mono-workflow.config.json');
  atomicJson(configPath, config);
  const opened = openQaPass({ ...qa, config, family: 'claude', model: 'fixture', effort: 'high', mainVideo: qa.mainVideo });
  writeFixtureVideo(qa.mainVideo);
  publishPassFile({ ...qa, part: 'report', bytes: Buffer.from(JSON.stringify(fixtureReport(qa, opened)) + '\n') });
  assert.equal(settlePass({ ...qa, config }).action, 'closed');

  const snap = () => ({ head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', viewer: 'owner',
    requiredChecks: ['validate'], checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [{ id: 1, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-30T00:00:00Z', user: { login: 'reviewer' } }], threads: [], botComments: [] });
  const prRes = await autoMergePr({ repo: 'acme/app', pr: 1, head, root: env.root, issue, configPath, shipCertificate: qa.shipCertificate },
    { readShipSnapshot: snap, gh: () => '', ghJson: () => ({ merge_commit_sha: '9'.repeat(40) }) });
  assert.equal(prRes.merged, true);
  assert.equal(prRes.publicationPending?.length, 1);
  assert.match(prRes.qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
  assert.equal(fs.existsSync(path.join(qa.dir, 'gate.json')), false, 'autoMergePr must not write gate.json');

  const nowMs = Date.now(), iso = d => new Date(nowMs + d).toISOString();
  const passingReceipt = { producer: REVIEW_PRODUCER, head, base, review: { outcome: 'clean', round: 1 }, consistency: { passed: true, error: null }, verification: { source: 'ci', exitCode: 0 } };
  atomicJson(path.join(env.evidenceRoot, `${head}.json`), { receipt: passingReceipt, checksum: digest(passingReceipt) });
  atomicJson(path.join(env.root, 'workers.json'), { [issue]: { issue, attempt: 1, stage: 'mono-deliver', risk: 'risky', worktree: env.repo, config: configPath, evidenceRoot: env.evidenceRoot, spawned_at: iso(-120_000), ...FIXTURE_IDENTITY } });
  const phaseBase = { issue, attempt: 1, stage: 'mono-deliver', kind: 'phase', ...FIXTURE_IDENTITY };
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-code.json`), { ...phaseBase, phase: 'code', sequence: 1, status: 'done', head, publishedAt: iso(-60_000), capsule: { phase: 'code', head, decisions: [], writable_roots: [env.repo] } });
  atomicJson(path.join(env.root, 'reports', `${issue}-phase-ship.json`), { ...phaseBase, phase: 'ship', sequence: 2, status: 'green', head, publishedAt: iso(-10_000), pr: 1, prReport: { repo: 'acme/app', number: 1, head, checks: { passed: 1, total: 1 }, mergeState: 'CLEAN' }, capsule: { phase: 'ship', head, decisions: [], writable_roots: [env.repo] } });
  const pending = [{ issue, head, scope: 'task', reason: 'не опубликовано: matching publication confirmation is missing' }];
  const line = 'отчёт тестировщика или видео ещё не опубликованы в Linear, опубликуйте';
  const amRes = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
    now: () => nowMs, recordGreenShip: () => {},
    runDeploy: async () => ({ state: 'merged', closed: true, outcome: 'влито, ждёт выпуска', merge: '9'.repeat(40), targets: [0], publicationPending: pending, qaPublicationPending: line }),
  });
  assert.deepEqual([amRes.action, amRes.closed, amRes.publicationPending?.length, amRes.qaPublicationPending], ['merged', true, 1, line]);
  const saved = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
  assert.deepEqual([saved.publicationPending, saved.qaPublicationPending], [undefined, undefined]);
});

test('MONO-1423: stopped retries after 300s with stable dedup keys, legacy stopped re-checks, and closed/merged-awaiting-deploy stay terminal', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1423-stopped-retry-', 1423);
  let clockMs = baseClockMs;

  // 1. Default stop backoff is 300s (CI/QA/queue unchanged), fast-skips before nextAt, honors halt on retry, recovers on same commit.
  await t.test('300s default stopped backoff, fast-skip before nextAt, halt on retry, merge on recovery', async () => {
    const issue = 'MAYA-101';
    setupIssue(issue, 1001);
    let fixed = false, deployCalls = 0, snapCalls = 0;
    const io = {
      now: () => clockMs, recordGreenShip: () => {},
      readShipSnapshot: () => { snapCalls += 1; return makePrSnap(head, { reviews: [] }); },
      runDeploy: async () => {
        deployCalls += 1;
        if (!fixed) throw new Error('deploy: landing tip is red; corrective authorization required');
        return { state: 'merged', closed: true, merge: '1'.repeat(40) };
      },
    };
    const r1 = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
    assert.equal(r1.action, 'stopped');
    const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.equal(st1.nextAt, clockMs + 300_000, 'default stopped backoff must be 300s');

    const workersPath = path.join(env.root, 'workers.json');
    const origWorkers = fs.readFileSync(workersPath, 'utf8');
    fs.writeFileSync(workersPath, '{INVALID JSON BEFORE NEXT_AT');
    try {
      clockMs += 60_000;
      const before = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
      assert.deepEqual([before.action, before.reason, deployCalls, snapCalls], ['skip', 'stopped', 1, 0]);
    } finally {
      fs.writeFileSync(workersPath, origWorkers);
    }

    fixed = true;
    clockMs = st1.nextAt + 1_000;
    const controlPath = path.join(env.root, 'control.json');
    atomicJson(controlPath, { state: 'halt', halt: true });
    assert.equal((await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io)).reason, 'halted');
    assert.equal(deployCalls, 1);
    fs.rmSync(controlPath, { force: true });

    assert.equal((await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io)).action, 'merged');
    assert.equal(deployCalls, 2);
    assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).notifiedStops, undefined, 'notifiedStops clears on merge');
  });

  // 2. Stable dedup keys: reversed remarks, alternating causes, timestamps/durations/request IDs deduplicate,
  //    while tests-1 vs tests-2, HTTP 403 vs 429, and PRRT_b vs PRRT_B stay distinct.
  await t.test('stable dedup keys normalize volatile parts without hiding distinct checks, HTTP codes, or case-sensitive IDs', async () => {
    const issue = 'MAYA-104';
    setupIssue(issue, 1004);
    const errors = [
      'deploy: new remarks after Ship: PRRC_b, PRRC_a; use pr-publications.mjs reply',
      'deploy: new remarks after Ship: PRRC_a, PRRC_b; use pr-publications.mjs reply',
      'deploy: timeout at 2026-12-30T15:01:02Z after 59m10s (request_id=req-111)',
      'deploy: timeout at 2026-12-30T15:06:02Z after 1h2m5s (request_id=req-222)',
      'deploy: new remarks after Ship: PRRC_b, PRRC_a; use pr-publications.mjs reply',
      'check tests-1 failed',
      'check tests-2 failed',
      'gh: HTTP 403',
      'gh: HTTP 429',
      'unresolved review thread PRRT_b',
      'unresolved review thread PRRT_B',
    ];
    let idx = 0;
    const autoMergeIo = {
      now: () => clockMs, recordGreenShip: () => {},
      readShipSnapshot: () => makePrSnap(head, { reviews: [] }),
      runDeploy: async () => {
        const msg = errors[idx++];
        if (msg) throw new Error(msg);
        return { state: 'merged', closed: true, merge: '4'.repeat(40) };
      },
    };
    const logPath = path.join(env.root, 'reports', `${issue}-collector-a1.log`);
    const readAttention = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '')
      .split('\n').filter(line => line.includes('attention:'));

    const expectedAttention = [1, 1, 2, 2, 2, 3, 4, 5, 6, 7, 8];
    for (let i = 0; i < errors.length; i += 1) {
      await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo });
      assert.equal(readAttention().length, expectedAttention[i], `step ${i}: ${errors[i]}`);
      const st = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
      assert.match(st.reason, new RegExp(errors[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'full reason text must remain stored');
      clockMs = st.nextAt + 1_000;
    }
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo });
    const finalSt = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.equal(finalSt.status, 'closed');
    assert.equal(finalSt.notifiedStops, undefined);
  });

  // 3. Legacy stopped without nextAt re-checks immediately (silent when unchanged, merges when cleared).
  await t.test('legacy stopped without nextAt re-checks immediately', async () => {
    const configPath = path.join(env.repo, '.agents/mono-workflow.config.json');
    const statOf = f => {
      const s = fs.statSync(f, { bigint: true });
      return { dev: s.dev.toString(), ino: s.ino.toString(), mtimeNs: s.mtimeNs.toString(), size: Number(s.size) };
    };
    const legacyReason = 'deploy: landing tip is red; corrective authorization required';
    for (const [issue, pr, cleared] of [['MAYA-105', 1005, false], ['MAYA-106', 1006, true]]) {
      setupIssue(issue, pr);
      const shipPath = path.join(env.root, 'reports', `${issue}-phase-ship.json`);
      atomicJson(autoMergeStateFile(env.root, issue, 1), {
        issue, attempt: 1, repo: 'darkdepot/mono', pr, head,
        shipFile: shipPath, shipStamp: { ...statOf(shipPath), head },
        configFile: configPath, configStamp: statOf(configPath),
        status: 'stopped', reason: legacyReason,
      });
      let calls = 0;
      const res = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, {
        now: () => clockMs, recordGreenShip: () => {},
        runDeploy: async () => { calls += 1; if (!cleared) throw new Error(legacyReason); return { state: 'merged', closed: true, merge: '6'.repeat(40) }; },
      });
      assert.equal(calls, 1, issue);
      assert.equal(res.action, cleared ? 'merged' : 'skip', issue);
      if (!cleared) assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).nextAt, clockMs + 300_000);
    }
  });

  // 4. reviewBlocked keeps 0.104.0 behavior: no receiptFile/receiptStamp/nextAt, never re-requests a review round, unblocks when receipt lands.
  await t.test('reviewBlocked keeps 0.104.0 behavior without receiptFile/receiptStamp/nextAt or repeat round request', async () => {
    const issue = 'MAYA-109';
    setupIssue(issue, 1009);
    const receiptPath = path.join(env.evidenceRoot, `${head}.json`);
    const savedReceipt = fs.readFileSync(receiptPath, 'utf8');
    fs.rmSync(receiptPath);
    let roundRequests = 0, deployCalls = 0;
    const io = {
      now: () => clockMs, recordGreenShip: () => {},
      requestReviewRound: async () => { roundRequests += 1; throw new Error('temporary failure'); },
      runDeploy: async () => { deployCalls += 1; return { state: 'merged', closed: true, merge: '9'.repeat(40) }; },
    };
    try {
      const r1 = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
      assert.equal(r1.action, 'stopped');
      assert.equal(roundRequests, 1);
      const st = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
      assert.equal(st.reviewBlocked, true);
      assert.deepEqual([st.nextAt, st.receiptFile, st.receiptStamp], [undefined, undefined, undefined]);
      clockMs += 600_000;
      const r2 = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
      assert.equal(r2.action, 'skip');
      assert.equal(roundRequests, 1, 'reviewBlocked must never send a new review round request on retry');
      fs.writeFileSync(receiptPath, savedReceipt);
      const r3 = await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io);
      assert.equal(r3.action, 'merged');
      assert.equal(deployCalls, 1);
    } finally {
      if (!fs.existsSync(receiptPath)) fs.writeFileSync(receiptPath, savedReceipt);
    }
  });

  // 5. closed and merged-awaiting-deploy remain permanently terminal even far in the future or after shipFile touch.
  await t.test('closed and merged-awaiting-deploy stay terminal', async () => {
    for (const [issue, pr, status] of [['MAYA-107', 1007, 'closed'], ['MAYA-108', 1008, 'merged-awaiting-deploy']]) {
      setupIssue(issue, pr);
      let deployCalls = 0;
      const io = {
        now: () => clockMs, recordGreenShip: () => {},
        canAutoCloseRun: () => status === 'closed',
        runDeploy: async () => {
          deployCalls += 1;
          return status === 'closed'
            ? { state: 'merged', closed: true, merge: '7'.repeat(40) }
            : { state: 'merged', closed: false, merge: '8'.repeat(40), targets: [0] };
        },
      };
      assert.equal((await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io)).action, 'merged');
      clockMs += 24 * 3600_000;
      assert.deepEqual([(await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io)).reason, deployCalls], [status, 1]);
      const shipFile = path.join(env.root, 'reports', `${issue}-phase-ship.json`);
      const future = new Date(clockMs + 10_000);
      fs.utimesSync(shipFile, future, future);
      assert.deepEqual([(await tryAutoMergeAttempt({ root: env.root, issue, attempt: 1 }, io)).reason, deployCalls], [status, 1]);
    }
  });
});

test('MONO-1423 R1: collectOnce + real runDeploy blocks pre-Ship CHANGES_REQUESTED, old open thread, and empty checks after CI without second snapshot read, while CI-less repos merge', async t => {
  const { env, head, baseClockMs, setupIssue } = makeAutoMergeFixture(t, 'mono-1423-r1-deploy-', 1424);
  const binDir = path.join(env.scratch, 'fake-gh');
  const stateFile = path.join(env.scratch, 'gh-state.json');
  const logFile = path.join(env.scratch, 'gh-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const head = ${JSON.stringify(head)};
if (args[0] === 'pr' && args[1] === 'merge') {
  st.merged = true;
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
  console.log('');
} else if (args[0] === 'api' && args[1] === 'graphql') {
  const q = args.find(a => a.startsWith('query=')) || '';
  if (q.includes('statusCheckRollup')) {
    console.log(JSON.stringify({ data: { repository: { object: { committedDate: st.beforeShip, statusCheckRollup: { contexts: { nodes: st.checks, pageInfo: { hasNextPage: false, endCursor: null } } } } } } }));
  } else if (q.includes('timelineItems')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
  } else if (q.includes('reviewThreads')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: st.threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
  } else if (q.includes('reviews(first:100')) {
    const nodes = st.reviews.map(r => ({ id: 'PRR_' + r.id, body: r.body || '', submittedAt: r.submitted_at, updatedAt: r.submitted_at, author: r.user, commit: { oid: r.commit_id } }));
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
  } else {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head, createdAt: st.beforeShip, updatedAt: st.beforeShip, state: st.merged ? 'MERGED' : 'OPEN', isDraft: false, author: { login: 'owner' }, mergeStateStatus: st.mergeState, mergeable: 'MERGEABLE', baseRefName: 'main', baseRefOid: head, baseRef: { branchProtectionRule: null } } } } }));
  }
} else if (args[0] === 'api' && args.includes('user')) {
  console.log(JSON.stringify({ login: 'owner' }));
} else if (args[0] === 'api' && args.some(a => a.includes('/rules/branches/'))) {
  console.log(JSON.stringify([]));
} else if (args[0] === 'api' && args.some(a => a.endsWith('/reviews'))) {
  console.log(JSON.stringify([st.reviews]));
} else if (args[0] === 'api' && args.some(a => a.endsWith('/files'))) {
  console.log(JSON.stringify([[{ filename: 'a.mjs', patch: '+export const a = 1;' }]]));
} else if (args[0] === 'api' && args.some(a => /\\/issues\\/\\d+\\/comments$/.test(a))) {
  console.log(JSON.stringify([[{ id: 1, node_id: 'IC_ship', user: { login: 'owner' }, body: '<!-- mono:ship --> ' + head, created_at: st.shipAt, updated_at: st.shipAt }]]));
} else if (args[0] === 'api' && args.some(a => /\\/comments$|\\/commits$/.test(a))) {
  console.log(JSON.stringify([[]]));
} else if (args[0] === 'api' && args.some(a => /\\/collaborators\\/.*\\/permission$/.test(a))) {
  console.log(JSON.stringify({ permission: 'read' }));
} else if (args[0] === 'api' && args.some(a => /pulls\\/\\d+$/.test(a))) {
  console.log(JSON.stringify({ number: st.pr, head: { sha: head }, state: st.merged ? 'closed' : 'open', merged: st.merged, merge_commit_sha: st.merged ? 'a'.repeat(40) : null, merged_at: st.merged ? new Date(st.nowMs).toISOString() : null, mergeable_state: st.mergeState.toLowerCase(), changed_files: 1, body: '<!-- mono:ship -->\\n' + head, updated_at: st.shipAt, base: { repo: { full_name: 'darkdepot/mono' } } }));
} else {
  console.log(JSON.stringify({}));
}
`, { mode: 0o755 });

  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}:${origPath}`;
  t.after(() => { process.env.PATH = origPath; });

  const nowBase = Date.now();
  const beforeShip = new Date(baseClockMs - 20_000).toISOString();
  const shipAt = new Date(baseClockMs - 5_000).toISOString();
  const checkRun = conclusion => ({
    __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion,
    startedAt: beforeShip, completedAt: beforeShip,
    checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } },
  });
  const readCalls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
    .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const resetCalls = () => fs.writeFileSync(logFile, '');
  const writeGh = data => fs.writeFileSync(stateFile, JSON.stringify({ beforeShip, shipAt, merged: false, nowMs: nowBase, ...data }));
  const clearLanding = () => fs.rmSync(path.join(env.root, 'landing'), { recursive: true, force: true });
  const setupManaged = (issue, pr) => {
    clearLanding();
    setupIssue(issue, pr);
    const af = path.join(env.root, 'attempts.json');
    const attempts = fs.existsSync(af) ? JSON.parse(fs.readFileSync(af, 'utf8')) : {};
    attempts[issue] = 1;
    atomicJson(af, attempts);
  };
  let clockMs = nowBase;

  await t.test('pre-Ship CHANGES_REQUESTED stays blocked on CLEAN retry and red CI uses single snapshot read', async () => {
    const issue = 'MAYA-201';
    setupManaged(issue, 2001);
    const rev = [{ id: 1, state: 'CHANGES_REQUESTED', commit_id: head, submitted_at: beforeShip, user: { login: 'reviewer' } }];
    writeGh({ pr: 2001, mergeState: 'BLOCKED', checks: [checkRun('FAILURE')], reviews: rev, threads: [] });
    resetCalls();
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    const redCalls = readCalls();
    const rollupReads = redCalls.filter(a => a[0] === 'api' && a[1] === 'graphql' && a.some(x => x.includes('statusCheckRollup'))).length;
    const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.equal(st1.status, 'stopped');

    clockMs = st1.nextAt + 1_000;
    writeGh({ pr: 2001, nowMs: clockMs, mergeState: 'CLEAN', checks: [checkRun('SUCCESS')], reviews: rev, threads: [] });
    resetCalls();
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    assert.equal(readCalls().some(a => a[0] === 'pr' && a[1] === 'merge'), false, 'must NOT gh pr merge with active pre-Ship CHANGES_REQUESTED');
    const st2 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.equal(st2.status, 'stopped');
    assert.match(st2.reason, /changes requested/i);
    assert.equal(rollupReads, 1, `red CI must read PR snapshot once, not twice (total gh calls=${redCalls.length}, rollupReads=${rollupReads})`);
    assert.equal(redCalls.length, 12, `red CI retry must make 12 gh calls (1 snapshot), not 20 (2 snapshots)`);
  });

  await t.test('old unresolved review thread stays blocked on CLEAN retry', async () => {
    const issue = 'MAYA-202';
    setupManaged(issue, 2002);
    const oldThread = [{ id: 'T-old-2002', isResolved: false, comments: { nodes: [{ id: 'C-old', body: 'Fix this', author: { login: 'reviewer' }, publishedAt: beforeShip, lastEditedAt: beforeShip, pullRequestReview: { state: 'COMMENTED' } }], pageInfo: { hasNextPage: false, endCursor: null } } }];
    const reqRev = [{ id: 2, state: 'CHANGES_REQUESTED', commit_id: head, submitted_at: beforeShip, user: { login: 'reviewer' } }];
    writeGh({ pr: 2002, nowMs: clockMs, mergeState: 'BLOCKED', checks: [checkRun('FAILURE')], reviews: reqRev, threads: oldThread });
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    clockMs = st1.nextAt + 1_000;
    const dismissed = [{ id: 3, state: 'DISMISSED', commit_id: head, submitted_at: beforeShip, user: { login: 'reviewer' } }];
    writeGh({ pr: 2002, nowMs: clockMs, mergeState: 'CLEAN', checks: [checkRun('SUCCESS')], reviews: dismissed, threads: oldThread });
    resetCalls();
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    assert.equal(readCalls().some(a => a[0] === 'pr' && a[1] === 'merge'), false, 'must NOT gh pr merge with old unresolved review thread');
    assert.equal(JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8')).threadsBlocked, true);
  });

  await t.test('empty checks after red CI stop for 300s while running required CI waits 15s and CI-less repo merges', async () => {
    const issue = 'MAYA-203';
    setupManaged(issue, 2003);
    writeGh({ pr: 2003, nowMs: clockMs, mergeState: 'BLOCKED', checks: [checkRun('FAILURE')], reviews: [], threads: [] });
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    const st1 = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    clockMs = st1.nextAt + 1_000;
    writeGh({ pr: 2003, nowMs: clockMs, mergeState: 'CLEAN', checks: [], reviews: [], threads: [] });
    resetCalls();
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    assert.equal(readCalls().some(a => a[0] === 'pr' && a[1] === 'merge'), false, 'must NOT merge on empty checks when Ship saw checks');
    const stEmpty = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.deepEqual([stEmpty.status, stEmpty.nextAt], ['stopped', clockMs + 300_000], 'missing checks after Ship must stop for 300s');

    clockMs = stEmpty.nextAt + 1_000;
    writeGh({ pr: 2003, nowMs: clockMs, mergeState: 'BLOCKED', checks: [{ ...checkRun(null), status: 'IN_PROGRESS', conclusion: null }], reviews: [], threads: [] });
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    const stRun = JSON.parse(fs.readFileSync(autoMergeStateFile(env.root, issue, 1), 'utf8'));
    assert.deepEqual([stRun.status, stRun.nextAt], ['waiting-ci', clockMs + 15_000], 'running required CI must still wait 15s');

    const issueNoCi = 'MAYA-204';
    setupManaged(issueNoCi, 2004);
    const shipPath = path.join(env.root, 'reports', `${issueNoCi}-phase-ship.json`);
    const shipData = JSON.parse(fs.readFileSync(shipPath, 'utf8'));
    shipData.prReport.checks = { passed: 0, total: 0 };
    atomicJson(shipPath, shipData);
    writeGh({ pr: 2004, nowMs: clockMs, mergeState: 'CLEAN', checks: [], reviews: [], threads: [] });
    resetCalls();
    await collectOnce({ root: env.root, issue: issueNoCi, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    assert.equal(readCalls().some(a => a[0] === 'pr' && a[1] === 'merge'), true, 'repo with no CI checks must still merge');
  });

  await t.test('UNSTABLE with pending bot/optional check merges cleanly when required checks are green', async () => {
    const issue = 'MAYA-205';
    setupManaged(issue, 2005);
    const pendingBot = {
      __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null,
      startedAt: beforeShip, completedAt: null,
      checkSuite: { commit: { oid: head }, app: { slug: 'greptile-apps' } },
    };
    writeGh({ pr: 2005, nowMs: clockMs, mergeState: 'UNSTABLE', checks: [checkRun('SUCCESS'), pendingBot], reviews: [], threads: [] });
    resetCalls();
    await collectOnce({ root: env.root, issue, attempt: 1 }, { autoMergeIo: { now: () => clockMs } });
    assert.equal(readCalls().some(a => a[0] === 'pr' && a[1] === 'merge'), true, 'UNSTABLE with pending Greptile Review must merge like base');
  });
});
