import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, resolveNativeBin, writeFile } from './mono-parity.mjs';
import { loadCatalog } from './skills-catalog.mjs';
import { releaseReport } from './skills-suite.mjs';
import { resultCard } from './skills-live.mjs';
import { nativeRecords } from './skills-record-data.mjs';

const cases = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-fixtures/skills-parity-cases.json'), 'utf8'));
const liveContext = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-fixtures/skills-host-context-regressions.json'), 'utf8'));
const envInfo = resolveNativeBin({ label: 'mono-skills-parity' });

const parityTest = (name, fn) => test(name, (t) => {
  if (!envInfo.bin) { t.skip(envInfo.skipReason); return; }
  return fn(t);
});

const runNode = (script, args, cwd = REPO_ROOT) =>
  spawnSync(process.execPath, [path.join(REPO_ROOT, script), ...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

const runNative = (args, cwd = REPO_ROOT) =>
  spawnSync(envInfo.bin, ['skills', ...args], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

const traceCaseById = new Map(cases.traceCases.map(tc => [tc.id, tc]));

function buildTraceLines(host, tc) {
  if (tc.rawEvents) return tc.rawEvents.map(JSON.stringify).join('\n') + '\n';
  const mkAssistant = (text) => host === 'claude'
    ? { type: 'assistant', message: { content: [{ type: 'text', text }] } }
    : { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] } };
  const mkUser = (text) => host === 'claude'
    ? { type: 'user', message: { content: [{ type: 'text', text }] } }
    : { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } };
  const terminal = host === 'claude' ? { type: 'result', subtype: 'success' } : { type: 'event_msg', payload: { type: 'task_complete' } };
  const rows = [];
  if (tc.prependEvents) rows.push(...tc.prependEvents);
  if (tc.prependWindow) {
    rows.push(host === 'claude'
      ? { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'win', name: 'AskUserQuestion', input: { questions: [] } }] } }
      : { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'win', arguments: '{"questions":[]}' } });
  }
  const turns = tc.turns ?? traceCaseById.get(tc.base).turns;
  turns.forEach((turn, idx) => {
    if (turn.role === 'assistant') {
      rows.push(mkAssistant(turn.text));
      const isLast = idx === turns.length - 1;
      if (!(tc.omitFinalTerminal && isLast)) rows.push(terminal);
    } else {
      rows.push(mkUser(turn.text));
    }
  });
  return rows.map(JSON.stringify).join('\n') + '\n';
}

parityTest('skills catalog matches JS loadCatalog digest, stages, scenarios, localeCompare sort, and strict type errors', (t) => {
  const indexPath = path.join(REPO_ROOT, 'evals/scenarios/index.json');
  const jsCat = loadCatalog(indexPath);
  const nat = runNative(['catalog', indexPath]);
  assert.equal(nat.status, 0, nat.stderr);
  const parsed = JSON.parse(nat.stdout);
  assert.equal(parsed.indexFile, jsCat.indexFile);
  assert.equal(parsed.digest, jsCat.digest);
  assert.equal(parsed.productName, jsCat.index.productName);
  assert.equal(parsed.skillPrefix, jsCat.index.skillPrefix);
  assert.deepEqual(parsed.stages, [...jsCat.stages.keys()]);
  assert.deepEqual(parsed.scenarios, [...jsCat.scenarios.keys()]);

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-cat-parity-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  // localeCompare vs ASCII sort parity: seeds with `_` vs `-` and uppercase vs lowercase
  const lcDir = path.join(scratch, 'locale-cat');
  fs.cpSync(path.join(REPO_ROOT, 'evals/scenarios'), lcDir, { recursive: true });
  const seedBase = fs.readFileSync(path.join(lcDir, 'seeds/prd-handoff.json'), 'utf8');
  fs.writeFileSync(path.join(lcDir, 'seeds/a_seed.json'), seedBase);
  fs.writeFileSync(path.join(lcDir, 'seeds/a-seed.json'), seedBase);
  const lcIdx = JSON.parse(fs.readFileSync(path.join(lcDir, 'index.json'), 'utf8'));
  lcIdx.stages[0].chainSeed = 'seeds/a_seed.json';
  lcIdx.stages[1].chainSeed = 'seeds/a-seed.json';
  fs.writeFileSync(path.join(lcDir, 'index.json'), JSON.stringify(lcIdx, null, 2));
  const jsLc = loadCatalog(path.join(lcDir, 'index.json'));
  const natLc = runNative(['catalog', path.join(lcDir, 'index.json')]);
  assert.equal(natLc.status, 0, natLc.stderr);
  assert.equal(JSON.parse(natLc.stdout).digest, jsLc.digest);

  // Strict catalog mutation errors (chainSeed=42, deleted next, prdApprovalTemplate=5)
  for (const mc of cases.catalogMutationCases) {
    const dir = path.join(scratch, mc.id);
    fs.cpSync(path.join(REPO_ROOT, 'evals/scenarios'), dir, { recursive: true });
    if (mc.kind === 'chainSeedNum') {
      const idx = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      idx.stages[0].chainSeed = 42;
      fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(idx, null, 2));
    } else if (mc.kind === 'deletedNext') {
      const p = path.join(dir, 'idea/approve/scenario.json');
      const sc = JSON.parse(fs.readFileSync(p, 'utf8'));
      delete sc.next;
      fs.writeFileSync(p, JSON.stringify(sc, null, 2));
    } else if (mc.kind === 'prdTemplateNum') {
      const p = path.join(dir, 'seeds/prd-handoff.json');
      const sd = JSON.parse(fs.readFileSync(p, 'utf8'));
      sd.prdApprovalTemplate = 5;
      fs.writeFileSync(p, JSON.stringify(sd, null, 2));
    }
    assert.throws(() => loadCatalog(path.join(dir, 'index.json')), `${mc.id}: JS should fail`);
    const rNat = runNative(['catalog', path.join(dir, 'index.json')]);
    assert.notEqual(rNat.status, 0, `${mc.id}: native should fail`);
  }
});

parityTest('skills select matches scripts/skills-select.mjs across diff cases, QA config, key order, and wrong types', (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-select-parity-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'evals/scenarios'), path.join(repo, 'evals/scenarios'), { recursive: true });
  writeFile(repo, 'README.md', '# Fixture\n');
  writeFile(repo, 'skills/idea/SKILL.md', 'idea\n');
  writeFile(repo, 'skills/qa/SKILL.md', 'qa\n');
  writeFile(repo, 'scripts/design-artifacts.mjs', '// design\n');
  writeFile(repo, 'agents/code-scout.md', '# scout\n');
  writeFile(repo, 'references/owner-dialog.md', '# dialog\n');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: scratch } }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  for (const sc of cases.selectionCases) {
    git('checkout', '-q', '--detach', baseSha);
    for (const rel of sc.touch) writeFile(repo, rel, `changed ${sc.id}\n`);
    if (sc.touch.length) { git('add', '.'); git('commit', '-q', '-m', sc.id); }
    const headSha = git('rev-parse', 'HEAD');
    const outNode = path.join(scratch, `sel-node-${sc.id}.json`), outNat = path.join(scratch, `sel-nat-${sc.id}.json`);
    const reqNode = path.join(scratch, `req-node-${sc.id}.json`), reqNat = path.join(scratch, `req-nat-${sc.id}.json`);
    const baseReq = { indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: headSha, purpose: sc.purpose };
    fs.writeFileSync(reqNode, JSON.stringify({ ...baseReq, output: outNode }));
    fs.writeFileSync(reqNat, JSON.stringify({ ...baseReq, output: outNat }));
    const rNode = runNode('scripts/skills-select.mjs', [reqNode], scratch);
    const rNat = runNative(['select', reqNat], scratch);
    assert.equal(rNat.status, rNode.status, `${sc.id}: exit mismatch (nat=${rNat.status}, node=${rNode.status})\n${rNat.stderr}`);
    assert.deepEqual(JSON.parse(rNat.stdout), JSON.parse(rNode.stdout), `${sc.id}: stdout mismatch`);
    assert.deepEqual(JSON.parse(fs.readFileSync(outNat, 'utf8')), JSON.parse(fs.readFileSync(outNode, 'utf8')), `${sc.id}: saved file mismatch`);
  }

  // Truthy full: "true" on unrelated diff must select all 25 scenarios like JS
  git('checkout', '-q', '--detach', baseSha);
  writeFile(repo, 'README.md', 'truthy-full\n');
  git('add', '.'); git('commit', '-q', '-m', 'truthy-full');
  const fullHead = git('rev-parse', 'HEAD');
  const fullNodeReq = path.join(scratch, 'full-str-node.json'), fullNatReq = path.join(scratch, 'full-str-nat.json');
  fs.writeFileSync(fullNodeReq, JSON.stringify({ indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: fullHead, full: 'true', output: path.join(scratch, 'full-str-out-node.json') }));
  fs.writeFileSync(fullNatReq, JSON.stringify({ indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: fullHead, full: 'true', output: path.join(scratch, 'full-str-out-nat.json') }));
  const fnNode = runNode('scripts/skills-select.mjs', [fullNodeReq], scratch);
  const fnNat = runNative(['select', fullNatReq], scratch);
  assert.equal(fnNat.status, 0, fnNat.stderr);
  assert.deepEqual(JSON.parse(fnNat.stdout), JSON.parse(fnNode.stdout));
  assert.equal(JSON.parse(fnNat.stdout).selected.length, 25);

  // Existing output file must fail exclusively on both
  assert.equal(runNative(['select', path.join(scratch, 'req-nat-idea-only.json')], scratch).status, 1);

  // QA config mode with choices overlay + taskExpectedFile + ES2015 key order preservation
  git('checkout', '-q', '--detach', baseSha);
  writeFile(repo, 'skills/idea/SKILL.md', 'qa-mode\n');
  git('add', '.'); git('commit', '-q', '-m', 'qa-mode');
  const headSha = git('rev-parse', 'HEAD');
  const cfgPath = path.join(scratch, '.agents/mono.config.json');
  writeFile(scratch, '.agents/mono.config.json', JSON.stringify({
    schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture',
    languages: { linear: 'Russian', repo: 'English' },
  }));
  writeFile(scratch, '.agents/mono.choices.json', JSON.stringify({
    qa: {
      mode: 'terminal', install: [], start: 'node --version',
      ready: { command: 'pwd', identity: 'copy' },
      data: { source: 'synthetic', description: 'test' },
      forbiddenActions: ['production'],
      skills: { indexFile: 'evals/scenarios/index.json', hosts: ['codex'], perChange: true },
    },
  }));
  const expectedInput = { head: headSha, kind: 'behavior', '2': 'b', '1': 'a', expectedItems: [{ id: 'C1', source: 'task', expectation: 'ok' }] };
  const qaNodeReq = path.join(scratch, 'qa-node.json'), qaNatReq = path.join(scratch, 'qa-nat.json');
  const teNode = path.join(scratch, 'te-node.json'), teNat = path.join(scratch, 'te-nat.json');
  fs.writeFileSync(qaNodeReq, JSON.stringify({ configFile: cfgPath, worktree: repo, base: baseSha, head: headSha, purpose: 'change', expected: expectedInput, taskExpectedFile: teNode }));
  fs.writeFileSync(qaNatReq, JSON.stringify({ configFile: cfgPath, worktree: repo, base: baseSha, head: headSha, purpose: 'change', expected: expectedInput, taskExpectedFile: teNat }));
  const qNode = runNode('scripts/skills-select.mjs', [qaNodeReq], scratch);
  const qNat = runNative(['select', qaNatReq], scratch);
  assert.equal(qNat.status, qNode.status, qNat.stderr);
  assert.deepEqual(JSON.parse(qNat.stdout), JSON.parse(qNode.stdout));
  assert.equal(fs.readFileSync(teNat, 'utf8'), fs.readFileSync(teNode, 'utf8'));

  // Wrong-type parity cases (head:null, base:{}, expected.head:12, expectedFile:true, taskExpectedFile:42)
  for (const wc of cases.selectWrongTypeCases) {
    const baseReq = wc.mode === 'qa'
      ? { configFile: cfgPath, worktree: repo, base: baseSha, head: headSha, purpose: 'change', expected: { expectedItems: [] } }
      : { indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: headSha, purpose: 'change' };
    const { withTaskExpected, ...patch } = wc.patch;
    const reqNode = path.join(scratch, `bad-node-${wc.id}.json`), reqNat = path.join(scratch, `bad-nat-${wc.id}.json`);
    fs.writeFileSync(reqNode, JSON.stringify({ ...baseReq, ...patch, ...(withTaskExpected ? { taskExpectedFile: path.join(scratch, `bad-te-node-${wc.id}.json`) } : {}), ...(wc.mode === 'direct' ? { output: path.join(scratch, `bad-out-node-${wc.id}.json`) } : {}) }));
    fs.writeFileSync(reqNat, JSON.stringify({ ...baseReq, ...patch, ...(withTaskExpected ? { taskExpectedFile: path.join(scratch, `bad-te-nat-${wc.id}.json`) } : {}), ...(wc.mode === 'direct' ? { output: path.join(scratch, `bad-out-nat-${wc.id}.json`) } : {}) }));
    const bNode = runNode('scripts/skills-select.mjs', [reqNode], scratch);
    const bNat = runNative(['select', reqNat], scratch);
    assert.equal(bNode.status, 1, `${wc.id}: Node should fail`);
    assert.equal(bNat.status, 1, `${wc.id}: native should fail`);
  }

  // Previous catalog at base with stages: [{ scenarios: {} }] must fail on both
  const badBaseRepo = path.join(scratch, 'bad-base-repo');
  fs.mkdirSync(badBaseRepo, { recursive: true });
  writeFile(badBaseRepo, 'evals/scenarios/index.json', JSON.stringify({ stages: [{ scenarios: {} }] }));
  const bgit = (...args) => execFileSync('git', args, { cwd: badBaseRepo, encoding: 'utf8', env: { ...process.env, HOME: scratch } }).trim();
  bgit('init', '-q'); bgit('config', 'user.email', 'fixture@example.test'); bgit('config', 'user.name', 'Fixture');
  bgit('add', '.'); bgit('commit', '-q', '-m', 'bad-base');
  const badBaseSha = bgit('rev-parse', 'HEAD');
  fs.cpSync(path.join(REPO_ROOT, 'evals/scenarios'), path.join(badBaseRepo, 'evals/scenarios'), { recursive: true });
  bgit('add', '.'); bgit('commit', '-q', '-m', 'valid-head');
  const goodHeadSha = bgit('rev-parse', 'HEAD');
  const bbNode = path.join(scratch, 'bb-node.json'), bbNat = path.join(scratch, 'bb-nat.json');
  fs.writeFileSync(bbNode, JSON.stringify({ indexFile: path.join(badBaseRepo, 'evals/scenarios/index.json'), worktree: badBaseRepo, base: badBaseSha, head: goodHeadSha, output: path.join(scratch, 'bb-out-node.json') }));
  fs.writeFileSync(bbNat, JSON.stringify({ indexFile: path.join(badBaseRepo, 'evals/scenarios/index.json'), worktree: badBaseRepo, base: badBaseSha, head: goodHeadSha, output: path.join(scratch, 'bb-out-nat.json') }));
  assert.equal(runNode('scripts/skills-select.mjs', [bbNode], scratch).status, 1);
  assert.equal(runNative(['select', bbNat], scratch).status, 1);
});

parityTest('skills trace and probe match Node across all data-driven cases, regressions, and recorded live excerpts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-trace-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const tc of cases.traceCases) {
    const baseCase = tc.base ? traceCaseById.get(tc.base) : null;
    const expectedReplies = tc.expectedReplies ?? baseCase.expectedReplies;
    for (const host of tc.hosts) {
      const tracePath = path.join(dir, `${tc.id}-${host}.jsonl`);
      fs.writeFileSync(tracePath, buildTraceLines(host, tc));
      const req = {
        host, trace: tracePath, expectedReplies,
        ...(tc.clarifications ? { clarifications: tc.clarifications } : {}),
        ...(tc.idleContinuation ? { idleContinuation: tc.idleContinuation } : {}),
        ...(tc.reqExtra ?? {}),
      };
      const reqFile = path.join(dir, `${tc.id}-${host}-req.json`);
      fs.writeFileSync(reqFile, JSON.stringify(req));

      const trNode = runNode('scripts/skills-trace.mjs', [reqFile]);
      const trNat = runNative(['trace', reqFile]);
      assert.equal(trNat.status, trNode.status, `trace ${tc.id}/${host}: exit mismatch (nat=${trNat.status}, node=${trNode.status})`);
      const trNodeJ = JSON.parse(trNode.stdout), trNatJ = JSON.parse(trNat.stdout);
      assert.equal(trNatJ.status, tc.expectedStatus, `trace ${tc.id}/${host}: expected ${tc.expectedStatus}`);
      if (tc.id === 'bg-tasks-null') {
        assert.equal(trNatJ.status, trNodeJ.status);
      } else {
        assert.deepEqual(trNatJ, trNodeJ, `trace ${tc.id}/${host}: JSON mismatch`);
      }

      if (!tc.traceOnly) {
        const prNode = runNode('scripts/skills-probe.mjs', ['--text', reqFile]);
        const prNat = runNative(['probe', '--text', reqFile]);
        assert.equal(prNat.status, prNode.status, `probe ${tc.id}/${host}: exit mismatch`);
        const prNodeJ = JSON.parse(prNode.stdout), prNatJ = JSON.parse(prNat.stdout);
        assert.equal(prNatJ.status, tc.expectedStatus, `probe ${tc.id}/${host}: expected ${tc.expectedStatus}`);
        if (tc.id === 'bg-tasks-null') {
          assert.equal(prNatJ.status, prNodeJ.status);
        } else {
          assert.deepEqual(prNatJ, prNodeJ, `probe ${tc.id}/${host}: JSON mismatch`);
        }
      }
    }
  }

  // Recorded v0.45.0 live excerpts from skills-host-context-regressions.json
  const ideaApprove = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals/scenarios/idea/approve/scenario.json'), 'utf8')).hosts.claude.expectedReplies;
  ideaApprove[0].reply = 'принимаю';
  ideaApprove[0].summary = ['Что', 'Зачем', 'Образ результата', 'Неизвестные'];
  const claudeLive = path.join(dir, 'claude-live.jsonl');
  fs.writeFileSync(claudeLive, liveContext.synthetic.events.map(JSON.stringify).join('\n') + '\n');
  const claudeReq = path.join(dir, 'claude-live-req.json');
  fs.writeFileSync(claudeReq, JSON.stringify({ host: 'claude', trace: claudeLive, expectedReplies: ideaApprove }));
  const clNode = runNode('scripts/skills-trace.mjs', [claudeReq]);
  const clNat = runNative(['trace', claudeReq]);
  assert.equal(clNat.status, 0);
  assert.deepEqual(JSON.parse(clNat.stdout), JSON.parse(clNode.stdout));

  const ideaDefer = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals/scenarios/idea/defer/scenario.json'), 'utf8')).hosts.codex.expectedReplies;
  ideaDefer[0].summary = ['Что', 'Зачем', 'Образ результата', 'Неизвестные'];
  const codexLive = path.join(dir, 'codex-live.jsonl');
  fs.writeFileSync(codexLive, liveContext.context.events.map(JSON.stringify).join('\n') + '\n');
  const codexReq = path.join(dir, 'codex-live-req.json');
  fs.writeFileSync(codexReq, JSON.stringify({ host: 'codex', trace: codexLive, expectedReplies: ideaDefer }));
  const cxNode = runNode('scripts/skills-trace.mjs', [codexReq]);
  const cxNat = runNative(['trace', codexReq]);
  assert.equal(cxNat.status, 0);
  assert.deepEqual(JSON.parse(cxNat.stdout), JSON.parse(cxNode.stdout));

  // Window ban via expectedWindows array
  const winReq = path.join(dir, 'win-req.json');
  fs.writeFileSync(winReq, JSON.stringify({ host: 'claude', trace: claudeLive, expectedWindows: [{ id: 'approval' }] }));
  const wnNode = runNode('scripts/skills-trace.mjs', [winReq]);
  const wnNat = runNative(['trace', winReq]);
  assert.equal(wnNat.status, wnNode.status);
  assert.deepEqual(JSON.parse(wnNat.stdout), JSON.parse(wnNode.stdout));
});

parityTest('skills report matches releaseReport, resultCard, excerpt endLine starts, reviewFile matching, and wrong-type rejections', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-report-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const suiteResult = {
    status: 'unverified', durationMs: 1234, monotestTasks: 3,
    items: [
      { host: 'claude', scenario: 'idea/approve', status: 'passed', evidence: '/out/0' },
      { host: 'codex', scenario: 'idea/approve', status: 'unverified', evidence: '/out/1', reason: 'line1|line2\nline3' },
    ],
    results: [{ host: 'claude', result: { video: '/out/0/session.mp4' } }, { host: 'codex', result: {} }],
  };
  const suiteFile = path.join(dir, 'suite-result.json');
  fs.writeFileSync(suiteFile, JSON.stringify(suiteResult));
  const rep = runNative(['report', '--release', suiteFile]);
  assert.equal(rep.status, 0, rep.stderr);
  assert.equal(rep.stdout, releaseReport(suiteResult) + '\n');

  const evFile = path.join(dir, 'review-evidence.json');
  fs.writeFileSync(evFile, JSON.stringify({
    project: { name: 'monotest-run1-claude-release', url: 'https://linear.app/monotest/project/abc' },
    request: { projectName: 'monotest-run1-claude-release' },
  }));
  const review = { status: 'passed', reason: 'Подтверждено в Linear', url: 'https://linear.app/monotest/project/abc' };
  const cardReq = path.join(dir, 'card-req.json');
  fs.writeFileSync(cardReq, JSON.stringify({ reviewEvidence: evFile, review }));
  const cardNat = runNative(['report', '--card', cardReq]);
  assert.equal(cardNat.status, 0, cardNat.stderr);
  assert.equal(cardNat.stdout, resultCard(evFile, review) + '\n');

  // Stage start extraction on JSONL and on excerpt with endLine boundary
  const pid = '00000000-0000-4000-8000-000000000022';
  const callEv = { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: `const r = await tools.mcp__stage_driver__start_stage(${JSON.stringify({ stage: 'research', projectId: pid })}); text(r);` } };
  const outEv = { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: JSON.stringify({ driverIntercepted: true, stage: 'research', projectId: pid }) } };
  const traceFile = path.join(dir, 'codex-starts.jsonl');
  fs.writeFileSync(traceFile, [{ type: 'session_meta', payload: { id: 't1' } }, callEv, outEv, { type: 'event_msg', payload: { type: 'task_complete' } }].map(JSON.stringify).join('\n') + '\n');
  const startsReq = path.join(dir, 'starts-req.json');
  fs.writeFileSync(startsReq, JSON.stringify({ host: 'codex', trace: traceFile, projectId: pid }));
  const stNat = runNative(['report', '--starts', startsReq]);
  assert.equal(stNat.status, 0, stNat.stderr);
  assert.deepEqual(JSON.parse(stNat.stdout), [{ stage: 'research', projectId: pid, line: 2 }]);

  const excerptFile = path.join(dir, 'codex-excerpt.json');
  fs.writeFileSync(excerptFile, JSON.stringify({ events: [{ line: 1, event: callEv }, { line: 2, event: outEv }] }));
  assert.equal(nativeRecords('codex', excerptFile, 1).rows.length, 1);
  const exCutReq = path.join(dir, 'starts-excerpt-cut.json');
  fs.writeFileSync(exCutReq, JSON.stringify({ host: 'codex', trace: excerptFile, endLine: 1, projectId: pid }));
  const exCutNat = runNative(['report', '--starts', exCutReq]);
  assert.equal(exCutNat.status, 0, exCutNat.stderr);
  assert.deepEqual(JSON.parse(exCutNat.stdout), []);
  const exFullReq = path.join(dir, 'starts-excerpt-full.json');
  fs.writeFileSync(exFullReq, JSON.stringify({ host: 'codex', trace: excerptFile, endLine: 2, projectId: pid }));
  assert.deepEqual(JSON.parse(runNative(['report', '--starts', exFullReq]).stdout), [{ stage: 'research', projectId: pid, line: 1 }]);

  // Review entry matching (including U+FEFF inside URL rejected)
  const target = { unitId: 'release', scenarioKey: 'idea/approve', host: 'claude', projectId: pid };
  const validEntry = { scenario: 'idea/approve', projectId: pid, status: 'passed', reason: 'Проверено', url: 'https://linear.app/monotest/project/abc' };
  const checkReview = (name, entries, allTargets = [target]) => {
    const f = path.join(dir, `rev-${name}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...target, entries, allTargets }));
    const res = runNative(['report', '--review', f]);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.deepEqual(checkReview('ok', [validEntry]), { review: validEntry, reason: null });
  assert.equal(checkReview('foreign', [{ ...validEntry, projectId: '99999999-9999-4999-8999-999999999999' }]).reason, 'review entry projectId does not match run project');
  assert.equal(checkReview('bad-url', [{ ...validEntry, url: 'https://example.test/x' }]).reason, 'review entry url must start with https://linear.app/');
  assert.equal(checkReview('ufeff-url', [{ ...validEntry, url: 'https://linear.app/monotest/project/p\uFEFFx' }]).reason, 'review entry url must start with https://linear.app/');
  assert.equal(checkReview('dup', [validEntry, validEntry]).reason, 'multiple review entries match this scenario and projectId');

  // Strict wrong-type rejections across --release, --card, and --review
  for (const bc of cases.reportBadInputCases) {
    const f = path.join(dir, `bad-rep-${bc.id}.json`);
    fs.writeFileSync(f, JSON.stringify(bc.payload));
    if (bc.mode === 'release') assert.throws(() => releaseReport(bc.payload), `${bc.id}: JS releaseReport should fail`);
    if (bc.mode === 'card') assert.throws(() => resultCard(bc.payload.reviewEvidence), `${bc.id}: JS resultCard should fail`);
    const res = runNative(['report', `--${bc.mode}`, f]);
    assert.notEqual(res.status, 0, `${bc.id}: native --${bc.mode} should fail`);
  }
});
