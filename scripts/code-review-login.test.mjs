import './test-fixtures/host-slots-isolation.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runReviewRound, runRemarkCheck, resolveReviewRoles } from './code-review.mjs';

// Expired Claude login during review roles. The login check and refresh are injected;
// the real keychain and CLI are never touched (defaults are off under node --test).
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transcripts = JSON.parse(fs.readFileSync(path.join(packRoot, 'evals/code-review/recorded-responses.json'), 'utf8'));
const review = () => ({ ...transcripts.clean, findings: [], reviewedFiles: ['input.mjs'] });
function fixture(t) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-login-review-')); t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(worktree, 'input.mjs'), 'export function value(n) { return 0; }\n'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(worktree, 'input.mjs'), 'export function value(n) { return n; }\n'); git('add', '.'); git('commit', '-qm', 'head'); const head = git('rev-parse', 'HEAD');
  return { worktree, request: { worktree, head, base, contract: 'Return only nonnegative numbers. Manual review; no Linear writes.', packRoot } };
}
const loginError = () => Object.assign(new Error('вход Claude истёк или не найден: role failed (1); no response admitted'), { loginFailure: true });

test('login failure in a round reports not-reviewed with login diagnosis and no Mono refresh loop', async t => {
  const f = fixture(t);
  const launches = [];
  const record = await runReviewRound(f.request, {
    runRole: async request => { launches.push(request); throw loginError(); },
  });
  assert.equal(record.outcome, 'not-reviewed');
  assert.equal(launches.length, 2, 'standard role retry runs once, with no Mono login-refresh loop');
  assert.match(record.failures[0].reason, /^вход Claude истёк или не найден: role failed \(1\)/);
});

test('remark check run by a Claude role classifies real auth failure without misclassifying an answer mentioning 401', async t => {
  const f = fixture(t), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-login-role-')); t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const remarks = [{ id: 'B1', source: 'bot', title: 'Summary', body: 'Greptile summary', urgent: false, head: f.request.head, decision: 'informational', evidence: 'No change requested.' }];
  const counter = path.join(bin, 'launches'), mode = path.join(bin, 'mode');
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs=require('node:fs');
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
 const n=(fs.existsSync(${JSON.stringify(counter)})?Number(fs.readFileSync(${JSON.stringify(counter)},'utf8')):0)+1;fs.writeFileSync(${JSON.stringify(counter)},String(n));
 const emit=o=>console.log(JSON.stringify(o));emit({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]});
 const how=fs.readFileSync(${JSON.stringify(mode)},'utf8');
 if(how==='answer-mentions-401'){emit({type:'assistant',message:{content:[{type:'text',text:'This code returns 401 when the OAuth token has expired.'}]}});process.exit(1);}
 emit({type:'assistant',error:'authentication_failed',message:{content:[{type:'text',text:'Failed to authenticate. API Error: 401 OAuth token has expired'}]}});emit({type:'result',subtype:'success',is_error:true,result:'Failed to authenticate. API Error: 401'});process.exit(1);
});
`, { mode: 0o700 });
  const prior = process.env.PATH; process.env.PATH = bin + path.delimiter + prior;
  const input = { worktree: f.worktree, head: f.request.head, base: f.request.base, remarks, packRoot,
    config: { models: { roles: { 'code-review-checker': { engine: 'claude', model: resolveReviewRoles({}, packRoot)['code-review'].model, effort: 'high' } } } } };
  try {
    fs.writeFileSync(mode, 'always-expired');
    await assert.rejects(runRemarkCheck(input), error => {
      assert.match(error.message, /^вход Claude истёк или не найден: role failed \(1\)/);
      assert.equal(fs.readFileSync(counter, 'utf8'), '1'); return true; });

    fs.writeFileSync(mode, 'answer-mentions-401'); fs.rmSync(counter);
    await assert.rejects(runRemarkCheck(input), error => {
      assert.match(error.message, /^role failed \(1\)/); return true; });
    assert.equal(fs.readFileSync(counter, 'utf8'), '1');
  } finally { process.env.PATH = prior; }
});
