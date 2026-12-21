import './test-fixtures/host-slots-isolation.mjs';
import { fixturePack, guardVerificationRoot, registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
// A timely bot remark that needs code is fixed inside the same worker session (skills/ship step 8):
// fix, round per path, reply/resolve, next ship-gate attempt. No undo, park, task change or orchestrator turn.
// Drives the real preflight, ship-pr check/ready and ship gates through their CLI; GitHub is a fake `gh` reading gh-state.json.
import assert from 'node:assert/strict';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { resolveModelRoutes } from './runtime.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import { sha256File } from './orchestrator/command-state.mjs';
import { admitRound, recordResult, readLedger, inFlight } from './review-rounds.mjs';
import { installReviewClis, setReview, reviewCalls, reviewVerdict } from './test-fixtures/review-clis.mjs';
import { usableHostVerificationSandbox } from './test-fixtures/host-verification-sandbox.mjs';

const fakeGh = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const a=process.argv.slice(2),s=JSON.parse(fs.readFileSync(path.join(__dirname,'gh-state.json'),'utf8'));
const page=nodes=>({nodes,pageInfo:{hasNextPage:false,endCursor:null}});
const value=name=>{const item=a.find(arg=>arg.startsWith(name+'='));return item&&item.slice(name.length+1);};
let out;
if(a[0]==='pr'&&a[1]==='list')out=[{number:1,headRefOid:s.head,isCrossRepository:false}];
else if(a[0]==='pr'&&a[1]==='ready'){process.exit(0);}
else if(a[1]==='graphql'){
  const q=value('query');
  if(q.includes('statusCheckRollup'))out={data:{repository:{object:{committedDate:s.committedDate,statusCheckRollup:{contexts:page(s.checks[value('head')]??[])}}}}};
  else if(q.includes('timelineItems'))out={data:{repository:{pullRequest:{timelineItems:page(s.rewrites??[])}}}};
  else if(q.includes('reviewThreads'))out={data:{repository:{pullRequest:{reviewThreads:page(s.threads.map(({id,isResolved})=>({id,isResolved,isOutdated:false})))}}}};
  else if(q.includes('node(id:'))out={data:{node:{comments:page(s.threads.find(t=>t.id===value('id')).comments)}}};
  else out={data:{repository:{pullRequest:{headRefOid:s.head,createdAt:s.createdAt,updatedAt:s.updatedAt??s.createdAt,state:'OPEN',mergeStateStatus:'CLEAN',mergeable:'MERGEABLE',baseRefName:'review-base',baseRefOid:s.base,baseRef:null}}}};
} else if(a[1]==='user')out={login:s.viewer};
else if(a.some(arg=>arg.includes('/rules/branches/')))out=[];
else if(a.some(arg=>arg.endsWith('/pulls/1')))out={head:{sha:s.head},base:{sha:s.base},body:''};
else if(a.some(arg=>arg.endsWith('/commits')))out=[[]];
else if(a.some(arg=>arg.endsWith('/reviews')))out=[s.reviews];
else if(a.some(arg=>arg.endsWith('/pulls/1/comments')))out=[s.reviewComments??[]];
else if(a.some(arg=>arg.endsWith('/comments')))out=[[]];
else {console.error('unexpected gh call '+a.join(' '));process.exit(9);}
console.log(JSON.stringify(out));
`;

for (const [risk, host] of [['standard', false], ['risky', false], ['standard', true]]) test(`post-clean P2 bot remark is frozen as a successor while red CI ship-fix reaches green in the same attempt (${risk}${host ? ', host verification' : ''})`, async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-fix-')));
  registerFixtureCatalog(scratch, { t });
  const cleanup = guardVerificationRoot(scratch);
  try {
    const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'), evidence = path.join(scratch, 'evidence'),
      skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
    for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
    if (host) {
      const probeTemp = fs.mkdtempSync(path.join(scratch, 'verify-probe-'));
      if (!usableHostVerificationSandbox(t, repo, probeTemp)) return;
    }
    const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
    fs.mkdirSync(env.HOME, { recursive: true });
    recordProductCatalog(scratch, { home: env.HOME, env: {} });
    const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
    fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
    const settings = '.agents/mono-workflow.config.json';
    atomicJson(path.join(repo, settings), { orchestration: { delivery: { quietSec: 0.001, pollSec: 0.005, evidenceLimitSec: 1234 } } });
    git('init', '-q', '-b', 'delivery'); git('add', '.gitignore', settings); git(...author, 'commit', '-q', '-m', 'fixture');
    git('branch', 'review-base');
    const base = git('rev-parse', 'HEAD');
    const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
    fs.mkdirSync(path.join(skills, 'references'));
    fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
    installReviewClis(bin, { packRoot: fixturePack() });
    fs.writeFileSync(path.join(bin, 'gh'), fakeGh, { mode: 0o700 });

    const issue = 'MONO-999', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
    fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), `# ${issue}\n\nFixture task contract.\n`);
    const pins = { product: 'fixture', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base', evidenceRoot: evidence,
      risk, critical: null, verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo, path.join(root, 'reports')] };
    // MONO-457: with host verification the collection runs the verification; the worker sends none.
    if (host) pins.hostVerification = true;
    git('remote', 'add', 'origin', 'https://github.com/fixture/repo.git');
    Object.assign(pins, { packRoot: fixturePack(), branch: 'delivery', shipRepo: 'fixture/repo',
      modelRoutes: resolveModelRoutes(repo, base, 'worker-default', { packRoot: fixturePack() }) });
    atomicJson(pinsFile, pins);
    const binding = { file: pinsFile, digest: sha256File(pinsFile) };
    atomicJson(path.join(root, 'workers.json'), { [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo,
      packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 } });

    const reports = path.join(root, 'reports'), requestFile = path.join(reports, 'request.json');
    const gate = (name, value, extra = {}) => { atomicJson(requestFile, value); return spawnSync(process.execPath, [path.join(fixturePack(), 'scripts/gate.mjs'), name, '--request', requestFile], { env, encoding: 'utf8', ...extra }); };
    const at = (tip, extra = {}) => ({ ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1`, pins: binding, ...(host ? {} : { workerVerification: { head: tip, exitCode: 0 } }), ...extra });
    // The collector: admit the worker's round request, run the collection, record the result.
    const round = (value, line) => {
      for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done', cleanReceipt: true });
      admitRound(root, issue, 1, value);
      for (const result of [gate('preflight', { ...value, collect: true }), gate('preflight', value)]) {
        assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, line);
      }
      return JSON.parse(fs.readFileSync(path.join(evidence, `${value.head}.json`), 'utf8')).receipt;
    };
    const limit = risk === 'risky' ? 2 : 1;

    // Round 1 is clean; the PR leaves draft.
    setReview(bin, { findings: [], verdict: reviewVerdict({ outcome: 'rejected', closed: true }) });
    const first = commit('export const one = 1;\n');
    round(at(first), new RegExp(`pass: review clean \\(round 1 of ${limit}\\)`));
    const reviewersAfterRound1 = reviewCalls(bin).length;

    // Greptile answers on time with a P2 thread; clean is final, so a new commit for a non-urgent P2 bot remark is refused.
    const now = () => new Date().toISOString();
    const greptile = { login: 'greptile-apps[bot]', type: 'Bot' };
    const summary = { id: 1, node_id: 'PRR_summary', state: 'COMMENTED', user: greptile, body: 'Greptile summary: 1 comment', commit_id: first, submitted_at: now() };
    const p2 = { id: 'PRRC_p2', body: '**P2** Leftover personal identifier in input.mjs', publishedAt: now(), author: { login: 'greptile-apps[bot]' }, pullRequestReview: { state: 'COMMENTED' } };
    const green = (tip, extra = []) => [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: now(), completedAt: now(),
      checkSuite: { commit: { oid: tip }, app: { slug: 'github-actions' } } }, ...extra];
    const state = { head: first, base, createdAt: now(), committedDate: now(), viewer: 'worker', reviews: [summary],
      reviewComments: [{ node_id: p2.id, path: 'input.mjs', line: 1, original_commit_id: first, commit_id: first, body: p2.body, user: greptile, created_at: p2.publishedAt }],
      checks: { [first]: green(first, [{ __typename: 'CheckRun', name: 'Greptile Review', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: now(), completedAt: now(),
        checkSuite: { commit: { oid: first }, app: { slug: 'greptile-apps' } } }]) },
      threads: [{ id: 'PRRT_p2', isResolved: false, comments: [p2] }] };
    atomicJson(path.join(bin, 'gh-state.json'), state);
    const config = path.join(scratch, 'config.json');
    atomicJson(config, { orchestration: { delivery: { quietSec: 0.001, pollSec: 0.005, evidenceLimitSec: 1234 } } });
    const judgmentFile = path.join(scratch, 'judgment.json');
    const disposition = { id: summary.node_id, commentDigest: null, outcome: 'informational', evidence: 'review summary; its one remark is the P2 thread' };
    const { botRemarkDigest, lateFixReceipt } = await import('./gate.mjs');
    disposition.commentDigest = botRemarkDigest({ body: summary.body, updatedAt: summary.submitted_at });
    const ship = (attempt, preflight, watch, options = { config }, extra = {}) => gate('ship', { preflight, repo: 'fixture/repo', number: 1, attempt, ...options, watch,
      stateFile: path.join(reports, `ship-${attempt}.json`), judgmentFile: options.judgmentFile ?? judgmentFile }, extra);
    atomicJson(judgmentFile, { head: first, preShipReview: 'выполнено', readinessCheck: 'пройдена', documentation: 'без изменений', closures: [], botRemarks: [disposition] });
    const changed = gate('ship', { preflight: at(first), config: { orchestration: { delivery: { quietSec: 0.0001 } } } });
    assert.equal(changed.status, 1);
    assert.match(changed.stdout, /inline Ship quietSec differs from base config/);
    const foreign = path.join(scratch, 'foreign.json');
    atomicJson(foreign, { orchestration: { delivery: { quietSec: 0.0001 } } });
    assert.match(ship(1, at(first), false, { config: foreign }).stdout, /file Ship quietSec differs from base config/);
    // Neither omitting config nor sending null may reset the product's timing to pack defaults.
    const blocked = ship(1, at(first), false, risk === 'risky' ? { config: null } : {});
    assert.equal(blocked.status, 1); assert.match(blocked.stdout, /gate ship: fail: unresolved thread PRRT_p2/, blocked.stdout + blocked.stderr);
    const botFile = path.join(root, 'reports', `${issue}-a1-ship-bot.json`);
    assert.equal(JSON.parse(fs.readFileSync(botFile, 'utf8')).outcome, 'ответил', 'the bot answered within its window');
    const attempt1 = fs.readFileSync(path.join(reports, 'ship-1.json'));
    const { startedAt, evidenceWarnAt } = JSON.parse(attempt1);
    assert.equal(evidenceWarnAt - startedAt, 1234_000);

    // A non-urgent P2 bot remark alone cannot open another round after clean (becomes a successor note).
    const fixed = commit('export const fixed = 1;\n');
    const p2Only = [{ id: 'PRRT_p2', source: 'bot', file: 'input.mjs', line: 1, title: 'P2 Leftover personal identifier in input.mjs',
      body: p2.body, urgent: false, head: first }];
    const refusedP2 = gate('preflight', at(fixed, { prRemarks: p2Only }));
    assert.equal(refusedP2.status, 1, refusedP2.stdout + refusedP2.stderr);
    assert.match(refusedP2.stdout, /clean head .* is final on this contract/);
    assert.equal(reviewCalls(bin).length, reviewersAfterRound1, 'non-urgent P2 after clean spends no review round');

    // A red CI check after clean IS allowed to open a ship-fix round in the same attempt without a park.
    const prRemarks = [{ id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: validate',
      body: 'validate: FAILURE', urgent: false, head: first }];
    const fixRequest = at(fixed, { prRemarks });
    const receipt = round(fixRequest, risk === 'risky'
      ? /pass: review clean \(round 2 of 2\) and verification verified on head/
      : host ? /pass: review clean \(round 2\) and host verification verified on head/
      : /pass: review clean \(round 2\) and verification verified on head/);
    assert.deepEqual(receipt.prRemarks, prRemarks);
    const issued = Date.parse(summary.submitted_at);
    assert.equal(lateFixReceipt(pins, binding, first, issued)?.head, first);
    assert.equal(lateFixReceipt(pins, binding, base, issued), null);
    assert.equal(lateFixReceipt(pins, binding, first, Date.parse(receipt.recordedAt)), null);
    const disguised = gate('preflight', at(fixed, { collectionId: 'preflight-collect:' + fixed + ':2',
      prRemarks: [{ ...prRemarks[0], id: 'ci:new', head: base }] }));
    assert.match(disguised.stdout, /new PR remarks on an accepted head/);
    assert.ok(reviewCalls(bin).length > reviewersAfterRound1, 'red CI ship-fix runs a review round on either path');
    assert.equal(receipt.review.spent, true);

    // Reply in the thread with the Ship marker + exact decision + evidence (successor note), resolve; the bot check on the new head may still run: no new bot wait.
    const reply = { id: 'PRRC_reply', body: '<!-- mono:ship -->\ndeferred\nRecorded as successor issue note.', publishedAt: now(), author: { login: 'worker' }, pullRequestReview: { state: 'COMMENTED' } };
    Object.assign(state, { head: fixed, committedDate: now(), threads: [{ id: 'PRRT_p2', isResolved: true, comments: [p2, reply] }] });
    state.checks[fixed] = green(fixed, [{ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, startedAt: now(), completedAt: null,
      checkSuite: { commit: { oid: fixed }, app: { slug: 'greptile-apps' } } }]);
    // Recover the earlier Greptile answer from the first head via force-push timeline
    // (since resumeClock ignores worker-writable ship-bot.json).
    state.rewrites = [{ createdAt: now(), beforeCommit: { oid: first }, afterCommit: { oid: fixed } }];
    if (risk === 'standard') state.checks[fixed] = green(fixed);
    atomicJson(path.join(bin, 'gh-state.json'), state);
    atomicJson(judgmentFile, { head: fixed, preShipReview: 'выполнено', readinessCheck: 'пройдена', documentation: 'без изменений',
      closures: [{ threadId: 'PRRT_p2', replyId: reply.id }], botRemarks: [disposition] });
    // The collector closed every admitted round: landing finds no round in flight.
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done', cleanReceipt: true });
    assert.deepEqual(inFlight(readLedger(root, issue, 1)), []);
    assert.equal(readLedger(root, issue, 1).length, 2, 'two admitted rounds: the first and the ship fix');

    // Exercise collector admission, U16 pinned check + collector-alive.json, ready, and final Ship.
    const cli = path.join(fixturePack(), 'scripts/ship-pr.mjs'), pr = ['--repo', 'fixture/repo', '--pr', '1'];
    const stateFile = path.join(reports, 'ship-2.json'), proposal = path.join(reports, 'remarks.json');
    // Host-only acceptance uses the same workspace-write configuration as the worker.
    const live = process.env.MONO_REQUIRE_WORKER_SANDBOX === '1' && !host && risk === 'standard';
    const command = live ? execFileSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).trim() : process.execPath;
    const prefix = live ? ['sandbox', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify(pins.workerWritableRoots),
      '-c', 'sandbox_workspace_write.network_access=true', '--', process.execPath] : [];
    const worker = { env, cwd: repo, encoding: 'utf8' };
    if (live) {
      const temp = path.join(reports, 'temp');
      fs.mkdirSync(temp);
      worker.env = { ...env, TMPDIR: temp, CODEX_HOME: path.join(reports, 'codex') };
      fs.mkdirSync(worker.env.CODEX_HOME);
    }
    const argsFor = args => [...prefix, path.resolve(cli), ...args];
    const invoke = args => spawnSync(command, argsFor(args), worker);
    function denyProtected(files) {
      const before = files.map(file => fs.existsSync(file)
        ? { exists: true, content: fs.readFileSync(file), nlink: fs.lstatSync(file).nlink }
        : { exists: false });
      const probe = spawnSync(command, [...prefix, '-e', `
        const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
        fs.writeFileSync(process.argv[1], 'ok');
        const denied = e => ['EPERM','EACCES','EROFS'].includes(e.code);
        for (const file of process.argv.slice(2)) {
          assert.throws(() => fs.openSync(file, fs.existsSync(file) ? 'r+' : 'wx'), denied);
          if (fs.existsSync(file)) {
            assert.throws(() => fs.unlinkSync(file), denied);
            assert.throws(() => fs.renameSync(file, path.join(path.dirname(process.argv[1]), 'moved-' + path.basename(file))), denied);
            assert.throws(() => fs.linkSync(file, path.join(path.dirname(process.argv[1]), 'link-' + path.basename(file))), denied);
          }
        }
      `, path.join(reports, 'writable'), ...files], worker);
      assert.equal(probe.status, 0, probe.stderr);
      files.forEach((file, i) => {
        if (before[i].exists) {
          assert.deepEqual(fs.readFileSync(file), before[i].content);
          assert.equal(fs.lstatSync(file).nlink, before[i].nlink);
        } else {
          assert.equal(fs.existsSync(file), false);
        }
      });
    }
    const lockId = '00000000-0000-4000-8000-000000000001';
    const collectorFile = path.join(root, 'consumed', issue + '-a1', 'collector.json');
    const aliveJsonFile = path.join(root, 'consumed', issue + '-a1', 'collector-alive.json');
    const holder = { pid: process.pid, procStart: 'fixture', lockId, ready: true, remarkProtocol: 1, packRoot: pins.packRoot };
    atomicJson(collectorFile, holder);
    atomicJson(path.join(root, 'reports', issue + '-collector-a1.lock'), holder);
    atomicJson(aliveJsonFile, { pid: process.pid, procStart: 'fixture', lockId, issue, attempt: 1, packRoot: pins.packRoot, requestId: null, counter: 1 });
    if (live) {
      const dirs = [path.join(env.HOME, '.mono-agent-workflow/decisions'), path.join(env.HOME, '.mono-review-trees')];
      for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
      denyProtected([pinsFile, collectorFile, aliveJsonFile, ...[...dirs, evidence].map(dir => path.join(dir, 'denied'))]);
    }
    atomicJson(requestFile, fixRequest);
    const remaining = invoke(['remarks', ...pr, '--preflight', requestFile]);
    assert.equal(remaining.status, 0, remaining.stderr);
    const openList = JSON.parse(remaining.stdout);
    const summaryItem = openList.find(row => row.id === summary.node_id);
    const threadItem = openList.find(row => row.id === 'PRRT_p2');
    assert.ok(summaryItem && threadItem, 'both outside summary and unresolved-in-code P2 thread need checked decisions');
    const proposed = [
      { ...threadItem, decision: 'deferred', evidence: 'Recorded as successor issue note.' },
      { ...summaryItem, decision: disposition.outcome, evidence: disposition.evidence },
    ];
    atomicJson(proposal, proposed);
    const common = ['--head', fixed, '--state-file', stateFile];
    const check = promisify(execFile)(command, argsFor(['check', '--pins', pinsFile, '--worktree', repo,
      '--base', base, '--remarks', proposal, ...common]), { ...worker, timeout: 60000 }).catch(error => error);
    const collect = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { collectOnce } from './scripts/orchestrator/collector.mjs'; import fs from 'node:fs';" +
      "while (!fs.existsSync(" + JSON.stringify(path.join(root, 'reports', issue + '-remarks-a1.json')) + ")) await new Promise(r=>setTimeout(r,20));" +
      "await collectOnce(" + JSON.stringify({ root, issue, attempt: 1 }) + ");"], { env, cwd: fixturePack(), timeout: 55000, encoding: 'utf8' });
    assert.equal(collect.status, 0, collect.stderr);
    const answer = await check;
    assert.ok(!(answer instanceof Error), answer.stdout || answer.stderr || answer.message);
    const readyArgs = ['ready', ...pr, '--preflight', requestFile, ...common];
    if (!host && risk === 'standard') {
      const { channel } = await import('./remark-check.mjs');
      const { file } = channel(binding);
      assert.ok(fs.statSync(file).isFile());
      if (live) denyProtected([file, path.join(path.dirname(file), 'denied')]);
      const saved = fs.readFileSync(file);
      fs.unlinkSync(file);
      assert.match(invoke(readyArgs).stdout, /missing or stale receipt/);
      const changedReceipt = JSON.parse(saved);
      changedReceipt.receipt.checker = 'different';
      atomicJson(file, changedReceipt);
      assert.match(invoke(readyArgs).stdout, /damaged/);
      fs.writeFileSync(file, saved);
      const token = JSON.parse(answer.stdout).file, original = JSON.parse(fs.readFileSync(token));
      atomicJson(token, { ...original, verdicts: [] });
      assert.match(invoke(readyArgs).stdout, /worker verdict/);
      atomicJson(token, { ...original, token: 'stale' });
      assert.match(invoke(readyArgs).stdout, /missing or stale receipt/);
      atomicJson(token, original);
      atomicJson(requestFile, { ...fixRequest, head: first });
      assert.match(invoke(readyArgs).stdout, /for this head/);
      atomicJson(requestFile, fixRequest);
    }
    const original = fs.readFileSync(proposal);
    for (const change of [{ evidence: 'changed' }, { body: 'edited' }]) {
      atomicJson(proposal, [proposed[0], { ...proposed[1], ...change }]);
      assert.match(invoke(readyArgs).stdout, /changed decisions/);
    }
    fs.writeFileSync(proposal, original);
    const ready = invoke(readyArgs);
    assert.equal(ready.status, 0, ready.stderr + ready.stdout);
    const judgment = JSON.parse(fs.readFileSync(judgmentFile));
    atomicJson(judgmentFile, { ...judgment, botRemarks: [{ ...disposition, evidence: 'edited after ready' }] });
    assert.match(ship(2, fixRequest, true).stdout, /matching second-model confirmation/);
    atomicJson(judgmentFile, judgment);
    // An inline bot remark still needs a verified fix or a protected decision even when there is no outside summary.
    const extra = { id: 'PRRT_extra', isResolved: true, comments: [
      { ...p2, id: 'PRRC_extra', body: 'another P2' }, { ...reply, id: 'reply-extra' }] };
    atomicJson(path.join(bin, 'gh-state.json'), { ...state, reviews: [{ ...summary, body: '' }], threads: [extra] });
    atomicJson(judgmentFile, { ...judgment, closures: [{ threadId: extra.id, replyId: 'reply-extra' }], botRemarks: [] });
    const unchecked = ship(2, fixRequest, true);
    assert.equal(unchecked.status, 1, unchecked.stdout);
    assert.match(unchecked.stdout, /missing or stale receipt/);
    atomicJson(path.join(bin, 'gh-state.json'), state);
    atomicJson(judgmentFile, judgment);
    if (risk === 'standard') {
      // Even a matching fingerprint and forged clocks cannot precede the last server event.
      atomicJson(path.join(bin, 'gh-state.json'), { ...state, updatedAt: new Date(Date.now() + 60_000).toISOString() });
      assert.match(ship(2, fixRequest, false).stdout, /quiet period pending/);
      const forged = JSON.parse(fs.readFileSync(stateFile));
      atomicJson(stateFile, { ...forged, lastEventAt: 1, startedAt: 1 });
      assert.match(ship(2, fixRequest, false).stdout, /quiet period pending/);
      atomicJson(path.join(bin, 'gh-state.json'), state);
      fs.unlinkSync(stateFile);
      const single = ship(2, fixRequest, false);
      assert.equal(single.status, 0, single.stdout + single.stderr);
      assert.equal(JSON.parse(fs.readFileSync(botFile)).startedAt, Date.parse(state.checks[first][0].completedAt));
      // Piped judgment via /dev/stdin passes without creating a mutable decision file.
      const piped = ship(2, fixRequest, true, { config, judgmentFile: '/dev/stdin' }, { input: JSON.stringify(judgment) });
      assert.equal(piped.status, 0, piped.stdout + piped.stderr);
      assert.match(piped.stdout, /gate ship: pass: current-head evidence complete and quiet period passed; Бот: ответил/);
    }
    const shipped = ship(2, fixRequest, true);
    assert.equal(shipped.status, 0, shipped.stdout + shipped.stderr);
    assert.match(shipped.stdout, /gate ship: pass: current-head evidence complete and quiet period passed; Бот: ответил/);

    git(...author, 'commit', '--allow-empty', '-qm', 'unchanged tree');
    const empty = git('rev-parse', 'HEAD');
    const unchanged = gate('preflight', at(empty, { prRemarks: [{ ...prRemarks[0], id: 'ci:new', head: base }] }));
    assert.equal(unchanged.status, 1);
    assert.match(unchanged.stdout, /new PR remarks on an accepted head/);

    // Same task attempt, no task change, the earlier gate state kept.
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'))[issue].attempt, 1);
    assert.equal(fs.existsSync(path.join(path.dirname(pinsFile), 'task-changes.json')), false);
    assert.deepEqual(fs.readFileSync(path.join(reports, 'ship-1.json')), attempt1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(reports, 'ship-2.json'), 'utf8')).head, fixed);
  } catch (error) {
    t.diagnostic(error.stack);
    throw error;
  } finally {
    cleanup();
  }
});
