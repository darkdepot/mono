import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import test, { atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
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
  recordResult,
  reviewSessionStore,
} from './review-rounds.mjs';
import {
  readShipSnapshot,
  verifyPreflight,
} from './gate.mjs';
import { parseDeployCli } from './deploy.mjs';
import {
  autoMergePr,
  autoMergeStateFile,
  tryAutoMergeAttempt,
} from './orchestrator/auto-merge.mjs';
import { collectOnce, collectorStart, collectorStop } from './orchestrator/collector.mjs';
import { digest, resolveModelRoutes } from './runtime.mjs';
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
  const schemaFile = path.join(PACK_ROOT, 'skills/code-review/reviewer.schema.json');
  const persistHome = path.join(scratch, 'persist-home');

  const inv1 = roleInvocation('code-review', codexRoute, {
    scratch, worktree: env.repo, schemaFile, sessionPersistence: true, codexHome: persistHome,
  });
  assert.equal(inv1.args.includes('--ephemeral'), false, 'persistent Codex session omits --ephemeral');
  assert.equal(inv1.env.CODEX_HOME, persistHome);
  assert.equal(fs.lstatSync(path.join(persistHome, 'auth.json')).isSymbolicLink(), true);

  const inv2 = roleInvocation('code-review', codexRoute, {
    scratch, worktree: env.repo, schemaFile, sessionPersistence: true, resumeSessionId: 'thread-abc-123', codexHome: persistHome,
  });
  assert.equal(inv2.args[0], 'exec');
  assert.equal(inv2.args[1], 'resume');
  assert.equal(inv2.args.at(-2), 'thread-abc-123');
  assert.equal(inv2.args.at(-1), '-');
  assert.equal(inv2.env.CODEX_HOME, persistHome);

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
    state: 'OPEN', isDraft: false, author: { login: 'sasha' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    baseRefName: 'main', baseRefOid: ${JSON.stringify(base)}, baseRef: { branchProtectionRule: null },
  } } } }));
  process.exit(0);
}
if (args[1] === 'user') { console.log(JSON.stringify({ login: 'sasha' })); process.exit(0); }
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
    spawned_at: spawnedIso,
    ...FIXTURE_IDENTITY,
  };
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

test('MONO-1101: autoMergePr merges immediately when green, arms --auto when allowed, waits until green when --wait, and blocks on red CI or CHANGES_REQUESTED', async () => {
  const head = 'c'.repeat(40);
  const makeSnap = ({ checks, mergeStateStatus = 'CLEAN', mergeable = 'MERGEABLE', reviews = [] } = {}) => ({
    head,
    state: 'OPEN',
    isDraft: false,
    mergeable,
    mergeStateStatus,
    viewer: 'sasha',
    requiredChecks: ['validate'],
    checks: checks ?? [{ __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews,
    threads: [],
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

  const autoCalls = [];
  const armed = await autoMergePr({ repo: 'acme/app', pr: 801, head }, {
    readShipSnapshot: () => makeSnap({
      checks: [{ __typename: 'CheckRun', name: 'validate', head, status: 'IN_PROGRESS', conclusion: null }],
      mergeStateStatus: 'BLOCKED',
    }),
    gh: (...args) => { autoCalls.push(args); return ''; },
    ghJson: () => ({ allow_auto_merge: true }),
  });
  assert.equal(armed.merged, false);
  assert.equal(armed.autoMergeEnabled, true);
  assert.deepEqual(autoCalls, [['pr', 'merge', '801', '--repo', 'acme/app', '--auto', '--squash', '--match-head-commit', head]]);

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
    ghJson: (_cmd, endpoint) => endpoint.includes('/pulls/') ? { merge_commit_sha: 'f'.repeat(40) } : { allow_auto_merge: false },
  });
  assert.equal(waited.merged, true);
  assert.equal(pollCount, 2);
  assert.equal(waitCalls.length, 1);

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
      reviews: [{ id: 1, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-23T00:00:00Z', user: { login: 'reviewer' } }],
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
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  const issue = 'MONO-1109';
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
  const holder = await collectorStart({ root, issue, attempt: 1 });
  t.after(() => {
    try { collectorStop({ root, issue, attempt: 1 }, 'SIGKILL'); } catch {}
  });
  assert.equal(holder.ready, true);
  // Wait long enough for the first collectOnce() tick (including dynamic import of auto-merge.mjs) to finish.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.doesNotThrow(() => process.kill(holder.pid, 0), 'collector must stay alive after importing auto-merge.mjs');
  const stop = collectorStop({ root, issue, attempt: 1 }, 'SIGTERM');
  assert.equal(stop.status, 'stopping');
});
