import test, { after } from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBlood, REPO_ROOT } from './mono-parity.mjs';
import { evaluateShip, filterEnforcedRulesetChecks, latestChecksForHead, readShipSnapshot, ShipPending } from './pr-checks.mjs';
import { publishGreptileDecision } from './greptile-ship.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { pushesTo } from './pr-publications.mjs';

const FIXTURE_FILE = path.join(REPO_ROOT, 'scripts/test-fixtures/ship-parity.json');
const LEGACY_SCRIPT = path.join(REPO_ROOT, 'scripts/ship-pr.mjs');
const SCHEMA_URL = new URL('./test-fixtures/graphql-schema.mjs', import.meta.url).href;

let tempBinDir = null;
function resolveExactBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    assert.ok(fs.existsSync(bin), `MONO_BIN does not exist: ${bin}`);
    return { bin, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === '1',
    );
    if (requireNative) {
      throw new Error('live native parity cannot be skipped in CI: MONO_BIN is unset and blood compiler is unavailable');
    }
    return { bin: null, skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native ship parity skipped' };
  }
  tempBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-parity-bin-'));
  const built = path.join(tempBinDir, 'mono');
  const buildRes = spawnSync(blood, ['build', 'mono_cli.main', '-o', built], {
    cwd: path.join(REPO_ROOT, 'native'),
    encoding: 'utf8',
  });
  assert.equal(buildRes.status, 0, `blood build mono_cli.main failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
  return { bin: built, skipReason: null };
}

let cachedNativeEnv = null;
function getNativeEnv() {
  if (cachedNativeEnv) return cachedNativeEnv;
  cachedNativeEnv = resolveExactBin();
  return cachedNativeEnv;
}
after(() => { if (tempBinDir) fs.rmSync(tempBinDir, { recursive: true, force: true }); });

const fixture = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
const expand = (val) => {
  if (typeof val === 'string') {
    return val
      .replaceAll('$HEAD', fixture.head)
      .replaceAll('$OLDER', fixture.older)
      .replaceAll('$BASETIP', fixture.baseTip)
      .replaceAll('$MERGEBASE', fixture.mergeBase);
  }
  if (Array.isArray(val)) return val.map(expand);
  if (val && typeof val === 'object') {
    return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, expand(v)]));
  }
  return val;
};

function setupMockGh(dir, scenario) {
  const stateFile = path.join(dir, 'gh-state.json');
  const scenarioFile = path.join(dir, 'gh-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
  fs.writeFileSync(stateFile, JSON.stringify({ calls: [], ready: false, editedBody: null, postedComments: [...(scenario.issueComments ?? [])] }));
  const ghPath = path.join(dir, 'gh');
  fs.writeFileSync(ghPath, `#!${process.execPath}
(async () => {
  const fs = require('node:fs');
  const s = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
  const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
  const save = () => fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
  const args = process.argv.slice(2);
  st.calls.push(args);
  save();
  const send = v => { process.stdout.write(JSON.stringify(v) + '\\n'); process.exit(0); };
  const fail = (status, msg) => {
    process.stdout.write(JSON.stringify({ status: String(status), message: msg }) + '\\n');
    process.stderr.write('gh: ' + msg + ' (HTTP ' + status + ')\\n');
    process.exit(1);
  };
  if (args[0] === 'pr' && args[1] === 'ready') {
    st.ready = true;
    save();
    process.exit(0);
  }
  if (args[0] === 'pr' && args[1] === 'edit') {
    const idx = args.indexOf('--body-file');
    if (idx >= 0 && args[idx + 1]) st.editedBody = fs.readFileSync(args[idx + 1], 'utf8');
    save();
    process.exit(0);
  }
  if (args[0] === 'pr' && args[1] === 'comment') {
    const idx = args.indexOf('--body');
    const body = idx >= 0 ? args[idx + 1] : '';
    const c = { id: st.postedComments.length + 1, node_id: 'IC_' + (st.postedComments.length + 1), body, html_url: 'https://github.com/owner/repo/pull/12#issuecomment-' + (st.postedComments.length + 1), created_at: '2026-12-23T10:05:00Z', user: { login: 'owner' } };
    st.postedComments.push(c);
    save();
    process.exit(0);
  }
  const query = args.find(a => a.startsWith('query=')) || '';
  if (query) {
    const { assertValidGithubGraphql } = await import(${JSON.stringify(SCHEMA_URL)});
    try { assertValidGithubGraphql(query.slice('query='.length)); }
    catch (err) {
      process.stdout.write(JSON.stringify({ errors: [{ message: err.message }] }) + '\\n');
      process.stderr.write(err.message + '\\n');
      process.exit(1);
    }
  }
  if (args.includes('POST') && args.some(a => a.includes('/issues/') && a.endsWith('/comments'))) {
    const bodyArg = args.find(a => a.startsWith('body=')) || '';
    const body = bodyArg.slice('body='.length);
    const c = { id: st.postedComments.length + 1, node_id: 'IC_' + (st.postedComments.length + 1), body, html_url: 'https://github.com/owner/repo/pull/12#issuecomment-' + (st.postedComments.length + 1), created_at: '2026-12-23T10:05:00Z', user: { login: 'owner' } };
    st.postedComments.push(c);
    save();
    send(c);
  }
  if (args.includes('user')) send({ login: 'owner' });
  if (args.some(a => a.includes('/compare/'))) send({ merge_base_commit: { sha: s.mergeBase } });
  const contentsArg = args.find(a => a.includes('/contents/'));
  if (contentsArg) {
    const wantNames = s.baseConfigFiles ?? ['.agents/mono.config.json'];
    const matched = wantNames.find(name => contentsArg.includes('/contents/' + name + '?ref=' + s.mergeBase));
    if (matched && s.baseConfig !== undefined) {
      send({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(s.baseConfig)).toString('base64') });
    }
    if (contentsArg.includes('/contents/.greptile/config.json?ref=' + s.mergeBase) && s.baseGreptileConfig !== undefined) {
      send({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(s.baseGreptileConfig)).toString('base64') });
    }
    fail(404, 'Not Found');
  }
  const rulesetArg = args.find(a => /\\/rulesets\\/\\d+$/.test(a));
  if (rulesetArg) {
    const id = rulesetArg.split('/').at(-1);
    const entry = (s.rulesets || {})[id];
    if (!entry) fail(404, 'Not Found');
    if (entry.status) fail(entry.status, 'ruleset error');
    send(entry);
  }
  if (args.some(a => a.includes('/rules/branches/'))) {
    if (s.rulesStatus) fail(s.rulesStatus, 'rules unavailable');
    send(s.rules || []);
  }
  if (args.some(a => a.includes('/issues/') && a.endsWith('/comments'))) {
    st.issueCommentsReads = (st.issueCommentsReads ?? 0) + 1;
    save();
    if (s.rawIssueComments !== undefined) send(s.rawIssueComments);
    if (s.thirdIssueComments && st.issueCommentsReads >= 3) send([s.thirdIssueComments]);
    send([st.postedComments]);
  }
  if (args.some(a => a.includes('/pulls/') && a.endsWith('/comments'))) {
    if (s.reviewCommentsStatus) fail(s.reviewCommentsStatus, 'Bad Gateway');
    if (s.rawReviewComments !== undefined) send(s.rawReviewComments);
    send([s.reviewComments || []]);
  }
  if (args.some(a => a.includes('/pulls/') && a.endsWith('/reviews'))) {
    if (s.rawReviews !== undefined) send(s.rawReviews);
    send([s.reviews || []]);
  }
  if (args.some(a => /repos\\/[^/]+\\/[^/]+\\/pulls\\/\\d+$/.test(a))) {
    if (s.rawRestPr !== undefined) send(s.rawRestPr);
    send({
      number: 12,
      state: s.prState ?? 'open',
      draft: s.draftBeforeReady ? !st.ready : false,
      head: { sha: s.restPrHead ?? s.head, ref: s.pr?.ref ?? 'sasha/mono-1556' },
      title: s.pr?.title ?? 'MONO-1556 test',
      html_url: 'https://github.com/owner/repo/pull/12',
      body: s.pr && Object.prototype.hasOwnProperty.call(s.pr, 'body') ? s.pr.body : '',
      user: { login: 'owner' },
      created_at: '2026-12-23T08:00:00Z',
    });
  }
  if (query.includes('statusCheckRollup')) {
    if (s.rollupNull) {
      send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: null } } } });
    }
    const nodes = (s.checks || []).map(c => {
      if (c.__typename === 'CheckRun') {
        return {
          startedAt: '2026-12-23T10:00:00Z',
          completedAt: c.status === 'COMPLETED' ? '2026-12-23T10:01:00Z' : null,
          databaseId: 1,
          ...c,
          checkSuite: { commit: { oid: c.head ?? s.head }, app: { slug: 'github-actions', databaseId: 15368 }, ...(c.checkSuite || {}) },
        };
      }
      return { createdAt: '2026-12-23T10:00:00Z', ...c };
    });
    send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
  }
  if (query.includes('PullRequestReviewThread')) {
    const idArg = args.find(a => a.startsWith('id=')) || '';
    const tid = idArg.slice('id='.length);
    const page = (s.threadCommentPages || {})[tid] ?? { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    send({ data: { node: { comments: page } } });
  }
  if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads || [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  const isDraft = s.draftBeforeReady ? !st.ready : false;
  const mergeStateStatus = st.ready
    ? (s.mergeStateAfterReady ?? 'CLEAN')
    : (isDraft ? 'DRAFT' : (s.mergeStateAfterReady ?? 'CLEAN'));
  const bpr = st.ready && Object.prototype.hasOwnProperty.call(s, 'branchProtectionRuleAfterReady')
    ? s.branchProtectionRuleAfterReady
    : (s.branchProtectionRule ?? null);
  const mergeable = Object.prototype.hasOwnProperty.call(s, 'mergeable') ? s.mergeable : 'MERGEABLE';
  send({
    data: {
      repository: {
        pullRequest: {
          headRefOid: s.head,
          headRefName: s.pr?.ref ?? 'sasha/mono-1556',
          title: s.pr?.title ?? 'MONO-1556 test',
          createdAt: '2026-12-23T00:00:00Z',
          updatedAt: '2026-12-23T10:01:00Z',
          state: 'OPEN',
          isDraft,
          author: { login: 'owner' },
          mergeStateStatus,
          mergeable,
          baseRefName: 'main',
          baseRefOid: s.baseTip,
          baseRef: { branchProtectionRule: bpr },
        },
      },
    },
  });
})();
`, { mode: 0o755 });
  return () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

function runScenario(runner, c, scratchRoot) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, `${c.id}-`));
  const scenario = expand({
    head: fixture.head,
    older: fixture.older,
    baseTip: fixture.baseTip,
    mergeBase: fixture.mergeBase,
    ...c,
  });
  const readState = setupMockGh(dir, scenario);
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  if (scenario.config) {
    const cfgPath = path.join(workDir, scenario.config.file);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(scenario.config.data));
  }
  const extraArgs = [...scenario.args];
  if (scenario.command === 'body') {
    const authorFile = path.join(dir, 'author.md');
    fs.writeFileSync(authorFile, scenario.authorText ?? '');
    extraArgs.push('--file', authorFile, '--worktree', workDir);
  }
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, MONO_PACK_ROOT: REPO_ROOT };
  const res = runner(scenario.command, extraArgs, { cwd: workDir, env, encoding: 'utf8' });
  const state = readState();
  return { res, state, scenario };
}

assert.equal(fixture.cases.length, 31, 'expected 31 scenarios in ship-parity.json');
for (const c of fixture.cases) {
  test(`ship-parity: ${c.id}`, (t) => {
    const nativeEnv = getNativeEnv();
    if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-parity-run-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const hasLegacy = fs.existsSync(LEGACY_SCRIPT);

    const runNative = (cmd, args, opts) => spawnSync(nativeEnv.bin, ['ship', cmd, ...args], opts);
    const runLegacy = (cmd, args, opts) => spawnSync(process.execPath, [LEGACY_SCRIPT, cmd, ...args], opts);

    const nat = runScenario(runNative, c, scratch);
    const exp = nat.scenario.expect;
    assert.equal(nat.res.status, exp.status, `${c.id}: exit mismatch (got ${nat.res.status})\nstdout: ${nat.res.stdout}\nstderr: ${nat.res.stderr}`);
    if (exp.stdout !== undefined) assert.equal(nat.res.stdout, exp.stdout, `${c.id}: stdout mismatch`);
    if (exp.json !== undefined) assert.deepEqual(JSON.parse(nat.res.stdout), exp.json, `${c.id}: JSON output mismatch`);
    if (exp.ship !== undefined) {
      const parsed = JSON.parse(nat.res.stdout);
      assert.equal(parsed.ship, exp.ship, `${c.id}: ship status mismatch (${nat.res.stdout})`);
      if (exp.shipReason !== undefined) assert.equal(parsed.shipReason, exp.shipReason, `${c.id}: shipReason mismatch`);
      if (exp.issue !== undefined) assert.equal(parsed.prReport.issue, exp.issue, `${c.id}: issue mismatch`);
      if (exp.awaitingAfterReady !== undefined) assert.deepEqual(parsed.awaitingAfterReady, exp.awaitingAfterReady, `${c.id}: awaitingAfterReady mismatch`);
    }
    if (exp.readyCalled) assert.equal(nat.state.ready, true, `${c.id}: expected gh pr ready`);
    if (exp.noMutations) {
      assert.equal(nat.state.ready, false, `${c.id}: unexpected gh pr ready`);
      assert.equal(nat.state.editedBody, null, `${c.id}: unexpected gh pr edit`);
    }
    if (exp.editedBodyEquals !== undefined) assert.equal(nat.state.editedBody, exp.editedBodyEquals, `${c.id}: edited body mismatch`);
    for (const sub of exp.editedBodyContains ?? []) assert.ok((nat.state.editedBody ?? '').includes(sub), `${c.id}: edited body missing ${sub}`);
    for (const sub of exp.editedBodyExcludes ?? []) assert.ok(!(nat.state.editedBody ?? '').includes(sub), `${c.id}: edited body unexpectedly contains ${sub}`);
    for (const sub of exp.postedBodyContains ?? []) {
      assert.ok(nat.state.postedComments.some((cm) => cm.body.includes(sub)), `${c.id}: posted comments missing ${sub}`);
    }

    if (hasLegacy) {
      const leg = runScenario(runLegacy, c, scratch);
      assert.equal(nat.res.status, leg.res.status, `${c.id}: native vs JS exit mismatch`);
      assert.equal(nat.res.stdout, leg.res.stdout, `${c.id}: native vs JS stdout mismatch`);
      assert.equal(nat.res.stderr, '', `${c.id}: native unexpectedly wrote stderr: ${nat.res.stderr}`);
      assert.equal(nat.state.ready, leg.state.ready, `${c.id}: native vs JS ready call mismatch`);
      assert.equal(nat.state.editedBody, leg.state.editedBody, `${c.id}: native vs JS editedBody mismatch`);
      assert.deepEqual(
        nat.state.postedComments.map((x) => x.body),
        leg.state.postedComments.map((x) => x.body),
        `${c.id}: native vs JS posted comments mismatch`,
      );
    }
  });
}

test('manual Greptile matrix: none, unconfigured, explicit-bot, on-demand refusal, call-on-draft refusal, repeat refusal, and custom mention', (t) => {
  const nativeEnv = getNativeEnv();
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-greptile-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const hasLegacy = fs.existsSync(LEGACY_SCRIPT);
  const head = fixture.head;

  const matrix = [
    { id: 'mention-none', command: 'mention', args: ['--repo', 'owner/repo', '--pr', '12'], baseConfig: { orchestration: { ship: { greptile: { mode: 'none' } } } }, expectStatus: 0, expectStdout: '{"mentioned":false}\n' },
    { id: 'mention-unconfigured', command: 'mention', args: ['--repo', 'owner/repo', '--pr', '12'], baseConfig: {}, expectStatus: 0, expectStdout: '{"mentioned":false}\n' },
    { id: 'mention-explicit-bot', command: 'mention', args: ['--repo', 'owner/repo', '--pr', '12'], baseConfig: { orchestration: { ship: { botChecks: ['Greptile Review'] } } }, expectStatus: 0, expectStdout: `{"mentioned":true,"head":"${head}"}\n` },
    { id: 'mention-on-demand-refused', command: 'mention', args: ['--repo', 'owner/repo', '--pr', '12'], baseConfig: { orchestration: { ship: { greptile: { mode: 'on-demand', audience: 'internal', securityReview: 'declined' } } } }, expectStatus: 1, expectStdout: 'ship-pr: fail: manual mention refused in Greptile on-demand; use decide\n' },
    { id: 'mention-custom-devin', command: 'mention', args: ['--repo', 'owner/repo', '--pr', '12', '--mention', '@devin'], baseConfig: { orchestration: { ship: { greptile: { mode: 'none' } } } }, expectStatus: 0, expectStdout: `{"mentioned":true,"head":"${head}"}\n` },
    { id: 'decide-empty-reason', command: 'decide', args: ['--repo', 'owner/repo', '--pr', '12', '--head', head, '--decision', 'skip', '--reason', '   '], baseConfig: { orchestration: { ship: { greptile: { mode: 'on-demand', audience: 'internal', securityReview: 'declined' } } } }, expectStatus: 1, expectStdout: 'ship-pr: fail: Greptile decision requires a nonempty reason\n' },
    { id: 'decide-call-on-draft-refused', command: 'decide', args: ['--repo', 'owner/repo', '--pr', '12', '--head', head, '--decision', 'call', '--reason', 'Risky change'], draftBeforeReady: true, baseConfig: { orchestration: { ship: { greptile: { mode: 'on-demand', audience: 'internal', securityReview: 'declined' } } } }, expectStatus: 1, expectStdout: 'ship-pr: fail: Greptile call requires leaving draft first\n' },
    { id: 'decide-call-on-ready-posts-both', command: 'decide', args: ['--repo', 'owner/repo', '--pr', '12', '--head', head, '--decision', 'call', '--reason', 'Risky change'], draftBeforeReady: false, baseConfig: { orchestration: { ship: { greptile: { mode: 'on-demand', audience: 'internal', securityReview: 'declined' } } } }, expectStatus: 0 },
  ];

  const runNative = (cmd, args, opts) => spawnSync(nativeEnv.bin, ['ship', cmd, ...args], opts);
  const runLegacy = (cmd, args, opts) => spawnSync(process.execPath, [LEGACY_SCRIPT, cmd, ...args], opts);

  for (const item of matrix) {
    const nat = runScenario(runNative, item, scratch);
    assert.equal(nat.res.status, item.expectStatus, `${item.id}: status=${nat.res.status} stdout=${nat.res.stdout} stderr=${nat.res.stderr}`);
    if (item.expectStdout !== undefined) assert.equal(nat.res.stdout, item.expectStdout, `${item.id}: stdout mismatch`);
    if (item.id === 'decide-call-on-ready-posts-both') {
      assert.equal(nat.state.postedComments.length, 2);
      assert.match(nat.state.postedComments[0].body, /mono:greptile decision/);
      assert.match(nat.state.postedComments[1].body, new RegExp(`@greptileai review ${head}`));
    }
    if (hasLegacy) {
      const leg = runScenario(runLegacy, item, scratch);
      assert.equal(nat.res.status, leg.res.status, `${item.id}: native vs JS exit mismatch`);
      assert.equal(nat.res.stdout, leg.res.stdout, `${item.id}: native vs JS stdout mismatch`);
      assert.equal(nat.res.stderr, leg.res.stderr, `${item.id}: native vs JS stderr mismatch`);
    }
  }
});

test('Greptile mention and decide fail without posting on /pulls/12/comments 502; custom --mention re-reads publications', (t) => {
  const nativeEnv = getNativeEnv();
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-502-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const head = fixture.head;
  const runNative = (cmd, args, opts) => spawnSync(nativeEnv.bin, ['ship', cmd, ...args], opts);

  const cases = [
    {
      id: 'mention-own-502',
      command: 'mention',
      args: ['--repo', 'owner/repo', '--pr', '12'],
      baseConfig: { orchestration: { ship: { greptile: { mode: 'own', audience: 'internal', securityReview: 'declined' } } } },
      reviewCommentsStatus: 502,
    },
    {
      id: 'decide-call-on-demand-502',
      command: 'decide',
      args: ['--repo', 'owner/repo', '--pr', '12', '--head', head, '--decision', 'call', '--reason', 'Risky change'],
      baseConfig: { orchestration: { ship: { greptile: { mode: 'on-demand', audience: 'internal', securityReview: 'declined' } } } },
      reviewCommentsStatus: 502,
    },
    {
      id: 'mention-none-502',
      command: 'mention',
      args: ['--repo', 'owner/repo', '--pr', '12'],
      baseConfig: { orchestration: { ship: { greptile: { mode: 'none' } } } },
      reviewCommentsStatus: 502,
    },
  ];
  for (const item of cases) {
    const nat = runScenario(runNative, item, scratch);
    assert.equal(nat.res.status, 1, `${item.id}: expected exit 1, got ${nat.res.status} stdout=${nat.res.stdout}`);
    assert.equal(nat.state.postedComments.length, 0, `${item.id}: must not post comments after read failure`);
    assert.match(nat.res.stdout, /^ship-pr: fail:/, `${item.id}: expected ship-pr fail output`);
  }

  // Custom --mention keeps re-reading publications after initial read_pr_state
  const reread = runScenario(runNative, {
    id: 'mention-custom-reread',
    command: 'mention',
    args: ['--repo', 'owner/repo', '--pr', '12', '--mention', '@devin'],
    baseConfig: { orchestration: { ship: { greptile: { mode: 'none' } } } },
    thirdIssueComments: [{ id: 99, body: `<!-- mono:ship -->\n@devin review ${head}`, user: { login: 'owner' } }],
  }, scratch);
  assert.equal(reread.res.status, 0, `custom reread failed: ${reread.res.stdout} ${reread.res.stderr}`);
  assert.equal(reread.res.stdout, '{"mentioned":false}\n');
  assert.equal(reread.state.issueCommentsReads, 3, 'custom --mention must re-read issue comments');
  assert.equal(reread.state.postedComments.length, 0);
});

test('body preserves CRLF blank line after stripping author Checks line', (t) => {
  const nativeEnv = getNativeEnv();
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-crlf-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const runNative = (cmd, args, opts) => spawnSync(nativeEnv.bin, ['ship', cmd, ...args], opts);
  const nat = runScenario(runNative, {
    id: 'body-crlf',
    command: 'body',
    args: ['--repo', 'owner/repo', '--pr', '12', '--head', fixture.head],
    authorText: '🐱 ок\r\n> Проверки: 1\r\nЗадача: MONO-1\r\n',
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }, scratch);
  assert.equal(nat.res.status, 0, `body-crlf failed: ${nat.res.stdout} ${nat.res.stderr}`);
  assert.ok(nat.state.editedBody.includes('🐱 ок\r\n\r\nЗадача: MONO-1'), `CRLF blank line lost in:\n${JSON.stringify(nat.state.editedBody)}`);
});

test('strict GitHub JSON boundary rejects malformed types/nulls across all 5 cases and preserves valid nulls', (t) => {
  const nativeEnv = getNativeEnv();
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-strict-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const head = fixture.head;
  const runNative = (cmd, args, opts) => spawnSync(nativeEnv.bin, ['ship', cmd, ...args], opts);
  const readyArgs = ['--repo', 'owner/repo', '--pr', '12', '--head', head];

  // Case 1a: Two CheckRuns of the same app with numeric name 101 (FAILURE) and 102 (SUCCESS) must fail, not collapse to ""
  const c1a = runScenario(runNative, {
    id: 'strict-1a-numeric-check-name',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    checks: [
      { __typename: 'CheckRun', name: 101, status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-23T10:00:00Z', databaseId: 10 },
      { __typename: 'CheckRun', name: 102, status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:01:00Z', databaseId: 11 },
    ],
  }, scratch);
  assert.equal(c1a.res.status, 1, `1a expected exit 1: ${c1a.res.stdout}`);
  assert.equal(c1a.state.ready, false);

  // Case 1b: StatusContext with numeric creator.login must fail
  const c1b = runScenario(runNative, {
    id: 'strict-1b-numeric-creator-login',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    checks: [
      { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', creator: { __typename: 'Bot', login: 101 } },
    ],
  }, scratch);
  assert.equal(c1b.res.status, 1, `1b expected exit 1: ${c1b.res.stdout}`);
  assert.equal(c1b.state.ready, false);

  // Case 2a/b: Non-array requiredStatusCheckContexts / requiredStatusChecks stops BEFORE ready
  for (const [id, bpr] of [
    ['strict-2a-bpr-contexts-obj', { requiredStatusCheckContexts: { context: 'build' } }],
    ['strict-2b-bpr-checks-str', { requiredStatusChecks: 'build' }],
  ]) {
    const r = runScenario(runNative, {
      id,
      command: 'ready',
      args: readyArgs,
      draftBeforeReady: true,
      rules: [],
      rollupNull: true,
      branchProtectionRule: bpr,
    }, scratch);
    assert.equal(r.res.status, 1, `${id} expected exit 1 before ready: ${r.res.stdout}`);
    assert.equal(r.state.ready, false, `${id} must not leave draft`);
  }

  // Case 2c/d: Same malformed BPR only on second read AFTER ready -> ship: "fail" (not "green" or "pending")
  for (const [id, bprAfter] of [
    ['strict-2c-after-ready-contexts-obj', { requiredStatusCheckContexts: { context: 'build' } }],
    ['strict-2d-after-ready-checks-str', { requiredStatusChecks: 'build' }],
  ]) {
    const r = runScenario(runNative, {
      id,
      command: 'ready',
      args: readyArgs,
      draftBeforeReady: true,
      rules: [],
      rollupNull: true,
      branchProtectionRule: null,
      branchProtectionRuleAfterReady: bprAfter,
    }, scratch);
    assert.equal(r.res.status, 0, `${id} expected JSON ship outcome: ${r.res.stdout} ${r.res.stderr}`);
    assert.equal(r.state.ready, true);
    const parsed = JSON.parse(r.res.stdout);
    assert.equal(parsed.ship, 'fail', `${id} expected ship=fail, got ${r.res.stdout}`);
  }

  // Case 3a: /pulls/12/reviews = [[null]] fails before ready
  const c3a = runScenario(runNative, {
    id: 'strict-3a-reviews-null',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    rawReviews: [[null]],
  }, scratch);
  assert.equal(c3a.res.status, 1, `3a expected exit 1: ${c3a.res.stdout}`);
  assert.equal(c3a.state.ready, false);

  // Case 3b: /issues/12/comments = [[null]] and /pulls/12/comments = [[null]] with --mention @devin must fail with 0 publications
  for (const [id, extra] of [
    ['strict-3b-issue-comments-null', { rawIssueComments: [[null]] }],
    ['strict-3b-review-comments-null', { rawReviewComments: [[null]] }],
  ]) {
    const r = runScenario(runNative, {
      id,
      command: 'mention',
      args: ['--repo', 'owner/repo', '--pr', '12', '--mention', '@devin'],
      baseConfig: { orchestration: { ship: { greptile: { mode: 'none' } } } },
      ...extra,
    }, scratch);
    assert.equal(r.res.status, 1, `${id} expected exit 1: ${r.res.stdout}`);
    assert.equal(r.state.postedComments.length, 0, `${id} must not publish`);
  }

  // Case 3c: Bot comment with body: 13 must fail
  const c3c = runScenario(runNative, {
    id: 'strict-3c-bot-body-number',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    rawIssueComments: [[{ id: 1, node_id: 'IC_1', body: 13, user: { login: 'greptile-apps[bot]', type: 'Bot' }, created_at: '2026-12-23T10:00:00Z' }]],
  }, scratch);
  assert.equal(c3c.res.status, 1, `3c expected exit 1: ${c3c.res.stdout}`);
  assert.equal(c3c.state.ready, false);

  // Case 4a/b/c: Unresolved reviewThread with [null], [greptile, null], or null on continuation page must fail
  const greptileComment = {
    id: 'C1',
    body: 'Minor suggestion',
    publishedAt: '2026-12-23T10:00:00Z',
    author: { login: 'greptile-apps[bot]' },
    pullRequestReview: { state: 'COMMENTED' },
  };
  for (const [id, threads, threadCommentPages] of [
    ['strict-4a-thread-null', [{ id: 'TH1', isResolved: false, comments: { nodes: [null], pageInfo: { hasNextPage: false, endCursor: null } } }], {}],
    ['strict-4b-thread-tail-null', [{ id: 'TH1', isResolved: false, comments: { nodes: [greptileComment, null], pageInfo: { hasNextPage: false, endCursor: null } } }], {}],
    ['strict-4c-thread-page-null', [{ id: 'TH1', isResolved: false, comments: { nodes: [greptileComment], pageInfo: { hasNextPage: true, endCursor: 'CUR1' } } }], { TH1: { nodes: [null], pageInfo: { hasNextPage: false, endCursor: null } } }],
  ]) {
    const r = runScenario(runNative, {
      id,
      command: 'ready',
      args: readyArgs,
      draftBeforeReady: true,
      checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      threads,
      threadCommentPages,
    }, scratch);
    assert.equal(r.res.status, 1, `${id} expected exit 1: ${r.res.stdout}`);
    assert.equal(r.state.ready, false);
  }

  // Case 4d: author: null in reviewThread comment remains allowed (treated as bot/ghost author, same as JS)
  const c4d = runScenario(runNative, {
    id: 'strict-4d-author-null-allowed',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    threads: [{
      id: 'TH1',
      isResolved: false,
      comments: {
        nodes: [{ id: 'C1', body: 'Minor note', publishedAt: '2026-12-23T10:00:00Z', author: null, pullRequestReview: { state: 'COMMENTED' } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    }],
  }, scratch);
  assert.equal(c4d.res.status, 0, `4d expected exit 0: ${c4d.res.stdout} ${c4d.res.stderr}`);
  assert.equal(JSON.parse(c4d.res.stdout).ship, 'green');

  // Case 5a: GET /pulls/12 returns null -> mono ship body exits 1 and does not touch PR description
  const c5a = runScenario(runNative, {
    id: 'strict-5a-rest-pr-null',
    command: 'body',
    args: ['--repo', 'owner/repo', '--pr', '12', '--head', head],
    authorText: 'Описание\nЗадача: MONO-1\n',
    rawRestPr: null,
  }, scratch);
  assert.equal(c5a.res.status, 1, `5a expected exit 1: ${c5a.res.stdout}`);
  assert.equal(c5a.state.editedBody, null, '5a must not edit PR body');

  // Case 5b: GET /pulls/12 with body: null works as before
  const c5b = runScenario(runNative, {
    id: 'strict-5b-rest-pr-null-body',
    command: 'body',
    args: ['--repo', 'owner/repo', '--pr', '12', '--head', head],
    authorText: 'Описание\nЗадача: MONO-1\n',
    pr: { body: null },
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }, scratch);
  assert.equal(c5b.res.status, 0, `5b expected exit 0: ${c5b.res.stdout} ${c5b.res.stderr}`);
  assert.ok((c5b.state.editedBody ?? '').includes('Описание'));

  // Bonus: mergeable: null returns ship: "fail" (not "pending"), matching JS
  const cm = runScenario(runNative, {
    id: 'strict-mergeable-null-fail',
    command: 'ready',
    args: readyArgs,
    draftBeforeReady: true,
    mergeable: null,
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }, scratch);
  assert.equal(cm.res.status, 0, `mergeable-null expected JSON outcome: ${cm.res.stdout}`);
  assert.equal(JSON.parse(cm.res.stdout).ship, 'fail', `mergeable: null must be fail, got ${cm.res.stdout}`);
});

test('remaining JS libraries (pr-checks, greptile-ship, ship-certificate, pr-publications) stay intact for deploy.mjs', async () => {
  const head = fixture.head;
  assert.equal(pushesTo('git@github.com:o/r.git', 'o/r'), true);
  assert.equal(pushesTo('https://github.com/o/r-fork.git', 'o/r'), false);
  const green = { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-23T10:00:00Z', head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions', databaseId: 15368 } } };
  const snap = { head, headRefOid: head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', viewer: 'owner', requiredChecks: ['validate'], rules: { available: true, reason: null }, checks: [green], reviews: [], threads: [], botComments: [] };
  assert.equal(evaluateShip(snap), 'all ship conditions satisfied');
  assert.throws(() => evaluateShip({ ...snap, mergeStateStatus: 'UNKNOWN' }), ShipPending);
  assert.equal(latestChecksForHead([green], head).length, 1);
  assert.deepEqual(filterEnforcedRulesetChecks({ rules: [], branchProtectionChecks: ['validate'] }).requiredChecks, ['validate']);
  assert.equal(shipReportFromPr({ repo: 'o/r', number: 1, issue: 'MONO-1', head, snapshot: snap }).checks.passed, 1);
  await assert.rejects(
    publishGreptileDecision({ repo: 'o/r', number: 1, head, action: 'call', reason: 'test' }, {
      json: () => ({ state: 'open', draft: true, head: { sha: head }, user: { login: 'owner' } }),
    }),
    /draft/i,
  );
  assert.equal(typeof readShipSnapshot, 'function');
});
