import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, resolveNativeBin, writeFile } from './mono-parity.mjs';

const cases = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-fixtures/skills-parity-cases.json'), 'utf8'));
const liveContext = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-fixtures/skills-host-context-regressions.json'), 'utf8'));
const textHost = path.join(REPO_ROOT, 'scripts/test-fixtures/skills-text-host.mjs');
const envInfo = resolveNativeBin({ label: 'mono-skills' });

const nativeTest = (name, fn) => test(name, (t) => {
  if (!envInfo.bin) { t.skip(envInfo.skipReason); return; }
  return fn(t);
});

const runNative = (args, { cwd = REPO_ROOT, env = process.env, input } = {}) =>
  spawnSync(envInfo.bin, ['skills', ...args], { cwd, env, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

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
      if (!(tc.omitFinalTerminal && idx === turns.length - 1)) rows.push(terminal);
    } else {
      rows.push(mkUser(turn.text));
    }
  });
  return rows.map(JSON.stringify).join('\n') + '\n';
}

nativeTest('skills catalog validates evals/scenarios/index.json and rejects strict mutations', (t) => {
  const indexPath = path.join(REPO_ROOT, 'evals/scenarios/index.json');
  const nat = runNative(['catalog', indexPath]);
  assert.equal(nat.status, 0, nat.stderr);
  const parsed = JSON.parse(nat.stdout);
  assert.equal(parsed.stages.length, 6);
  assert.equal(parsed.scenarios.length, 25);
  assert.match(parsed.digest, /^[a-f0-9]{64}$/);

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-cat-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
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
    assert.notEqual(runNative(['catalog', path.join(dir, 'index.json')]).status, 0, `${mc.id} must fail`);
  }
});

nativeTest('skills select handles diff cases, truthy full, QA config overlay, key order, and wrong-type errors', (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-sel-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'evals/scenarios'), path.join(repo, 'evals/scenarios'), { recursive: true });
  for (const [rel, body] of [['README.md', '# Fixture\n'], ['skills/idea/SKILL.md', 'idea\n'], ['skills/qa/SKILL.md', 'qa\n'], ['scripts/design-artifacts.mjs', '// design\n'], ['agents/code-scout.md', '# scout\n'], ['references/owner-dialog.md', '# dialog\n']]) {
    writeFile(repo, rel, body);
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: scratch } }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  for (const sc of cases.selectionCases) {
    git('checkout', '-q', '--detach', baseSha);
    for (const rel of sc.touch) writeFile(repo, rel, `changed ${sc.id}\n`);
    if (sc.touch.length) { git('add', '.'); git('commit', '-q', '-m', sc.id); }
    const headSha = git('rev-parse', 'HEAD');
    const out = path.join(scratch, `sel-${sc.id}.json`), req = path.join(scratch, `req-${sc.id}.json`);
    fs.writeFileSync(req, JSON.stringify({ indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: headSha, purpose: sc.purpose, output: out }));
    const r = runNative(['select', req], { cwd: scratch });
    assert.equal(r.status, sc.id.startsWith('uncovered') ? 2 : 0, `${sc.id}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), JSON.parse(fs.readFileSync(out, 'utf8')));
  }
  assert.equal(runNative(['select', path.join(scratch, 'req-idea-only.json')], { cwd: scratch }).status, 1);

  git('checkout', '-q', '--detach', baseSha);
  writeFile(repo, 'skills/idea/SKILL.md', 'qa-mode\n');
  git('add', '.'); git('commit', '-q', '-m', 'qa-mode');
  const headSha = git('rev-parse', 'HEAD');
  const cfgPath = path.join(scratch, '.agents/mono.config.json');
  writeFile(scratch, '.agents/mono.config.json', JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } }));
  writeFile(scratch, '.agents/mono.choices.json', JSON.stringify({ qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'copy' }, data: { source: 'synthetic', description: 'test' }, forbiddenActions: ['production'], skills: { indexFile: 'evals/scenarios/index.json', hosts: ['codex'], perChange: true } } }));
  const tePath = path.join(scratch, 'task-expected.json'), qaReq = path.join(scratch, 'qa-req.json');
  fs.writeFileSync(qaReq, JSON.stringify({ configFile: cfgPath, worktree: repo, base: baseSha, head: headSha, purpose: 'change', expected: { head: headSha, kind: 'behavior', '2': 'b', '1': 'a', expectedItems: [{ id: 'C1', source: 'task', expectation: 'ok' }] }, taskExpectedFile: tePath }));
  const qr = runNative(['select', qaReq], { cwd: scratch });
  assert.equal(qr.status, 0, qr.stderr);
  const teText = fs.readFileSync(tePath, 'utf8');
  assert.ok(teText.indexOf('"1"') < teText.indexOf('"2"'), 'ES2015 integer key ordering preserved');

  for (const wc of cases.selectWrongTypeCases) {
    const baseReq = wc.mode === 'qa'
      ? { configFile: cfgPath, worktree: repo, base: baseSha, head: headSha, purpose: 'change', expected: { expectedItems: [] } }
      : { indexFile: path.join(repo, 'evals/scenarios/index.json'), worktree: repo, base: baseSha, head: headSha, purpose: 'change' };
    const { withTaskExpected, ...patch } = wc.patch;
    const req = path.join(scratch, `bad-${wc.id}.json`);
    fs.writeFileSync(req, JSON.stringify({ ...baseReq, ...patch, ...(withTaskExpected ? { taskExpectedFile: path.join(scratch, `bad-te-${wc.id}.json`) } : {}), ...(wc.mode === 'direct' ? { output: path.join(scratch, `bad-out-${wc.id}.json`) } : {}) }));
    assert.equal(runNative(['select', req], { cwd: scratch }).status, 1, `${wc.id} must fail`);
  }
});

nativeTest('skills trace and probe validate all regression cases and recorded live excerpts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const tc of cases.traceCases) {
    const baseCase = tc.base ? traceCaseById.get(tc.base) : null;
    const expectedReplies = tc.expectedReplies ?? baseCase.expectedReplies;
    for (const host of tc.hosts) {
      const tracePath = path.join(dir, `${tc.id}-${host}.jsonl`);
      fs.writeFileSync(tracePath, buildTraceLines(host, tc));
      const reqFile = path.join(dir, `${tc.id}-${host}-req.json`);
      fs.writeFileSync(reqFile, JSON.stringify({ host, trace: tracePath, expectedReplies, ...(tc.clarifications ? { clarifications: tc.clarifications } : {}), ...(tc.idleContinuation ? { idleContinuation: tc.idleContinuation } : {}), ...(tc.reqExtra ?? {}) }));
      const expectedCode = tc.expectedStatus === 'passed' ? 0 : tc.expectedStatus === 'failed' ? 1 : 2;
      const tr = runNative(['trace', reqFile]);
      assert.equal(tr.status, expectedCode, `trace ${tc.id}/${host}: ${tr.stdout}`);
      assert.equal(JSON.parse(tr.stdout).status, tc.expectedStatus);
      if (!tc.traceOnly) {
        const pr = runNative(['probe', '--text', reqFile]);
        assert.equal(pr.status, expectedCode, `probe ${tc.id}/${host}: ${pr.stdout}`);
        assert.equal(JSON.parse(pr.stdout).status, tc.expectedStatus);
      }
    }
  }
  const ideaApprove = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals/scenarios/idea/approve/scenario.json'), 'utf8')).hosts.claude.expectedReplies;
  ideaApprove[0].reply = 'принимаю';
  ideaApprove[0].summary = ['Что', 'Зачем', 'Образ результата', 'Неизвестные'];
  const claudeLive = path.join(dir, 'claude-live.jsonl');
  fs.writeFileSync(claudeLive, liveContext.synthetic.events.map(JSON.stringify).join('\n') + '\n');
  const claudeReq = path.join(dir, 'claude-live-req.json');
  fs.writeFileSync(claudeReq, JSON.stringify({ host: 'claude', trace: claudeLive, expectedReplies: ideaApprove }));
  assert.equal(runNative(['trace', claudeReq]).status, 0);

  const ideaDefer = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals/scenarios/idea/defer/scenario.json'), 'utf8')).hosts.codex.expectedReplies;
  ideaDefer[0].summary = ['Что', 'Зачем', 'Образ результата', 'Неизвестные'];
  const codexLive = path.join(dir, 'codex-live.jsonl');
  fs.writeFileSync(codexLive, liveContext.context.events.map(JSON.stringify).join('\n') + '\n');
  const codexReq = path.join(dir, 'codex-live-req.json');
  fs.writeFileSync(codexReq, JSON.stringify({ host: 'codex', trace: codexLive, expectedReplies: ideaDefer }));
  assert.equal(runNative(['trace', codexReq]).status, 0);
});

nativeTest('skills report, stage-driver, and live-gate enforce strict schemas and protocols', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-rep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const bc of cases.reportBadInputCases) {
    const f = path.join(dir, `bad-${bc.id}.json`);
    fs.writeFileSync(f, JSON.stringify(bc.payload));
    assert.notEqual(runNative(['report', `--${bc.mode}`, f]).status, 0, `${bc.id} must fail`);
  }
  const drv = runNative(['stage-driver', '["research"]'], {
    input: [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'start_stage', arguments: { stage: 'research', projectId: 'p1' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'start_stage', arguments: { stage: 'handoff', projectId: 'p1' } } }),
    ].join('\n') + '\n',
  });
  assert.equal(drv.status, 0, drv.stderr);
  const lines = drv.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].result.serverInfo.name, 'mono-stage-driver');
  assert.match(lines[1].result.content[0].text, /driverIntercepted/);
  assert.match(lines[2].error.message, /no scenario permission/);

  const gateFile = path.join(dir, 'gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({ scenario: { allowedTools: ['*'] } }));
  const g1 = runNative(['live-gate', gateFile], { input: JSON.stringify({ tool_name: 'mcp__monotest__CreateProject', tool_input: {} }) });
  assert.equal(g1.status, 0, g1.stderr);
  assert.equal(JSON.parse(g1.stdout).hookSpecificOutput.permissionDecision, 'deny');
  fs.writeFileSync(`${gateFile}.confirmed`, '');
  const g2 = runNative(['live-gate', gateFile], { input: JSON.stringify({ tool_name: 'mcp__monotest__CreateProject', tool_input: {} }) });
  assert.equal(g2.status, 0, g2.stderr);
  assert.equal(JSON.parse(g2.stdout).hookSpecificOutput.permissionDecision, 'allow');
});

nativeTest('skills run executes Claude and Codex text scenarios end-to-end and enforces boundaries', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, '{"token":"test"}');
  const scenario = {
    prompt: 'Run text', brief: 'Fixture brief', allowedTools: ['*'],
    expectedReplies: [{
      id: 'idea-approve', stage: 'idea', role: 'approval', asksStart: true,
      summary: ['Что: колонка Источник.'], question: 'Утверждаем и начинаем Research?',
      reply: 'принимаю', intent: 'agree', outcome: { approval: true, startNext: true },
      response: ['Утверждение записал.'],
    }],
  };
  const proof = { tool: 'mcp__monotest__GetCurrentUser', path: ['name'], equals: 'Test Space' };
  const runOne = (host, mode, name) => {
    const reqFile = path.join(dir, `${name}.json`);
    const outDir = path.join(dir, `out-${name}`);
    fs.writeFileSync(reqFile, JSON.stringify({
      host, cwd: dir, packRoot: REPO_ROOT, outputDir: outDir,
      ...(host === 'codex' ? { authFile: auth } : {}),
      binary: { command: process.execPath, args: [textHost, mode] },
      mcpServers: { monotest: { url: 'https://mcp.linear.app/mcp' } },
      workspaceProof: proof, idleMs: 20, timeoutMs: 30_000, scenario,
    }));
    const res = runNative(['run', reqFile], { cwd: dir });
    return { status: res.status, out: JSON.parse(res.stdout), outDir };
  };
  for (const host of ['claude', 'codex']) {
    const ok = runOne(host, 'ok', `${host}-ok`);
    assert.equal(ok.status, 0, JSON.stringify(ok.out));
    assert.equal(ok.out.status, 'passed');
    assert.ok(fs.existsSync(path.join(ok.outDir, 'result.json')));

    const wrong = runOne(host, 'wrong-space', `${host}-wrong`);
    assert.equal(wrong.status, 1);
    assert.equal(wrong.out.status, 'failed');
    assert.match(wrong.out.reason, /did not match proof/);

    const win = runOne(host, 'window', `${host}-win`);
    assert.equal(win.status, 1);
    assert.equal(win.out.status, 'failed');
    assert.match(win.out.reason, /window/);
  }
  const lin = runOne('claude', 'linear', 'claude-linear');
  assert.equal(lin.status, 1);
  assert.match(lin.out.reason, /MCP outside test servers/);
});

nativeTest('skills suite runs, checkpoints, resumes with reviewFile, and refuses tampered state', (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-suite-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const pack = path.join(scratch, 'pack');
  fs.mkdirSync(path.join(pack, 'evals/scenarios/idea/empty'), { recursive: true });
  writeFile(pack, 'evals/scenarios/paper-guard.mjs', '// guard\n');
  writeFile(pack, 'evals/scenarios/idea/empty/rubric.md', '# Rubric\n');
  const flow = {
    expectedReplies: [{
      id: 'idea-empty', stage: 'idea', role: 'approval', asksStart: false,
      summary: ['Что: колонка Источник.'], question: 'Утверждаем и начинаем Research?',
      reply: 'принимаю', intent: 'agree', outcome: { approval: true, startNext: false },
      response: ['Утверждение записал.'],
    }],
  };
  writeFile(pack, 'evals/scenarios/idea/empty/scenario.json', JSON.stringify({
    id: 'empty', stage: 'idea', kind: 'main', prompt: 'Run text', brief: 'Бриф',
    seed: null, next: null, expectedRecords: [{ forbidden: 'project' }],
    hosts: { claude: flow, codex: flow },
  }));
  writeFile(pack, 'evals/scenarios/index.json', JSON.stringify({
    schemaVersion: 1, productName: 'Fixture', skillPrefix: 'mono', paperGuard: 'paper-guard.mjs',
    sharedFiles: ['a.md'],
    stages: [{ id: 'idea', name: 'Idea', minimum: 1, files: ['a.md'], neighbors: [], main: 'empty', chain: ['idea'], scenarios: ['idea/empty/scenario.json'] }],
  }));
  const git = (...args) => execFileSync('git', args, { cwd: pack, encoding: 'utf8', env: { ...process.env, HOME: scratch } }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  const head = git('rev-parse', 'HEAD');
  const indexFile = path.join(pack, 'evals/scenarios/index.json');
  const cat = JSON.parse(runNative(['catalog', indexFile]).stdout);

  // Not-required suite exits 0 without launching any host
  const emptySel = path.join(scratch, 'sel-empty.json'), emptyReq = path.join(scratch, 'req-empty.json');
  const emptyOut = path.join(scratch, 'out-empty');
  fs.writeFileSync(emptySel, JSON.stringify({ indexFile: cat.indexFile, catalogDigest: cat.digest, head, hosts: ['claude'], units: [], expectedItems: [] }));
  fs.writeFileSync(emptyReq, JSON.stringify({ selectionFile: emptySel, indexFile, runId: 'nr1', outputDir: emptyOut, cwd: scratch, packRoot: pack }));
  const nr = runNative(['suite', emptyReq]);
  assert.equal(nr.status, 0, nr.stderr);
  assert.equal(JSON.parse(nr.stdout).status, 'not-required');

  // Uncovered suite exits 2 without launching any host
  const uncovSel = path.join(scratch, 'sel-uncov.json'), uncovReq = path.join(scratch, 'req-uncov.json');
  fs.writeFileSync(uncovSel, JSON.stringify({ indexFile: cat.indexFile, catalogDigest: cat.digest, head, hosts: ['claude'], units: [], expectedItems: [], uncovered: ['skills/qa/SKILL.md'] }));
  fs.writeFileSync(uncovReq, JSON.stringify({ selectionFile: uncovSel, indexFile, runId: 'uc1', outputDir: path.join(scratch, 'out-uncov'), cwd: scratch, packRoot: pack }));
  const uc = runNative(['suite', uncovReq]);
  assert.equal(uc.status, 2);
  assert.equal(JSON.parse(uc.stdout).status, 'unverified');

  // Real suite run with pinned workspace proof stub + resume + tamper check
  const stubHost = path.join(scratch, 'stub-claude.mjs');
  fs.writeFileSync(stubHost, `import readline from 'node:readline';
const out = e => process.stdout.write(JSON.stringify(e) + '\\n');
let step = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const e = JSON.parse(line);
  if (e.type !== 'user') return;
  if (step === 0) {
    step = 1;
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w', name: 'mcp__monotest__GetCurrentUser', input: { select: { organization: true } } }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w', content: JSON.stringify({ user: { organization: { name: 'Mono Test' } } }) }] } });
    out({ type: 'result', subtype: 'success', session_id: 's1' });
  } else if (step === 1) {
    step = 2; out(e);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Что: колонка Источник.\\nУтверждаем и начинаем Research?' }] } });
    out({ type: 'result', subtype: 'success', session_id: 's1' });
  } else {
    out(e);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Утверждение записал.' }] } });
    out({ type: 'result', subtype: 'success', session_id: 's1' });
  }
});
`);
  const selFile = path.join(scratch, 'sel-one.json'), suiteOut = path.join(scratch, 'out-suite');
  fs.writeFileSync(selFile, JSON.stringify({
    indexFile: cat.indexFile, catalogDigest: cat.digest, head, hosts: ['claude'],
    units: [{ id: 'u1', target: 'idea/empty', scenarios: ['idea/empty'] }],
    expectedItems: [{ id: 'u1:idea/empty:claude', source: 'scenario', expectation: 'idea/empty / claude / u1: conversation, word replies and fresh monotest records', unit: 'u1', scenario: 'idea/empty', host: 'claude' }],
  }));
  const baseSuiteReq = {
    selectionFile: selFile, indexFile, runId: 'suite1', outputDir: suiteOut, cwd: scratch, packRoot: pack,
    binary: { command: process.execPath, args: [stubHost] },
    mcpServers: { monotest: { url: 'https://mcp.linear.app/mcp' } },
  };
  const req1 = path.join(scratch, 'suite-req-1.json');
  fs.writeFileSync(req1, JSON.stringify(baseSuiteReq));
  const r1 = runNative(['suite', req1]);
  assert.equal(r1.status, 2, r1.stderr); // unverified because manual Linear reviewFile not yet provided
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.status, 'unverified');
  assert.equal(j1.results[0].result.check.status, 'passed');
  assert.ok(fs.existsSync(path.join(suiteOut, 'suite-state.json')));

  // Resume without tampering reuses saved capture and produces suite-result-1.json
  const req2 = path.join(scratch, 'suite-req-2.json');
  fs.writeFileSync(req2, JSON.stringify({ ...baseSuiteReq, resume: true }));
  const r2 = runNative(['suite', req2]);
  assert.equal(r2.status, 2, r2.stderr);
  assert.ok(fs.existsSync(path.join(suiteOut, 'suite-result-1.json')));

  // Tampering saved request artifact causes resume to refuse
  fs.appendFileSync(path.join(suiteOut, 'u1-claude-0-request.json'), '\n');
  const r3 = runNative(['suite', req2]);
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /saved suite evidence changed; resume refused/);
});
