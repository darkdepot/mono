import './test-fixtures/decision-home.mjs';
import { atomicJson, digest, readJson, runtimePackRoot } from './runtime.mjs';
import { promisify } from 'node:util';
import { withRemarkLock } from './remark-check.mjs';
import { sha256File } from './orchestrator/command-state.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { SHIP_MARKER, scanBlob, unpushedSecrets, checkSecrets, pushesTo, checksLine, composeBody, authorPart, draftBody, bodyAuthor, prLanguage, prTitle, productRoot, collectRemarks, readyBlockers, mentionNeeded, requestRemark, requiredReadyState, checkReadyChecks, leaveDraft, evaluateReadyShip, u6File, verdictFor, matchesThreadReply, carriedFix } from './ship-pr.mjs';
import { evaluateShip, shipGateResult } from './gate.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { prRemarkFindings, remarkDigest } from './code-review.mjs';
import { greptilePublications, publishGreptileCall } from './greptile-ship.mjs';

const head = 'a'.repeat(40), older = 'b'.repeat(40);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-pr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git'), work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', remote); git(root, 'init', '-q', '-b', 'main', work);
  const commit = (file, text) => { fs.writeFileSync(path.join(work, file), text); git(work, 'add', file); git(work, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-qm', file); };
  commit('a.txt', 'one\n'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'main');
  return { work, commit };
}
// Built at runtime so the source itself carries no secret-shaped literal.
const awsKey = ['AKIA', 'Z'.repeat(16)].join(''), privateKey = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');

test('secrets: only commits not on the remote are scanned, with file and line', t => {
  const { work, commit } = repo(t);
  assert.deepEqual(unpushedSecrets(work, 'origin'), []);
  commit('config.js', `const a = 1;\nconst key = "${awsKey}";\n`);
  assert.deepEqual(unpushedSecrets(work, 'origin').map(({ commit: _, ...item }) => item), [{ file: 'config.js', line: 2, kind: 'AWS access key' }]);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main'); git(work, 'fetch', '-q', 'origin');
  assert.deepEqual(unpushedSecrets(work, 'origin'), [], 'already pushed commits are not scanned again');
  commit('key.pem', `${privateKey}\n`);
  assert.throws(() => checkSecrets({ worktree: work, repo: 'o/r', remote: 'origin', protection: 'disabled' }), /secret before push: private key in key\.pem:1/);
  assert.throws(() => checkSecrets({ worktree: work, repo: 'o/r', remote: 'origin', protection: 'unknown' }), /secret before push/, 'unreadable protection status scans too');
  assert.throws(() => checkSecrets({ worktree: work, repo: 'o/r', remote: 'origin', protection: 'enabled' }), /secret before push/, 'protection of another repository does not count');
  git(work, 'remote', 'set-url', '--push', 'origin', 'git@github.com:o/r.git');
  assert.deepEqual(checkSecrets({ worktree: work, repo: 'o/r', remote: 'origin', protection: 'enabled' }), { scanned: false, protection: 'enabled', found: [] }, 'GitHub push protection is the check');
  assert.throws(() => checkSecrets({ worktree: work, repo: 'o/upstream', remote: 'origin', protection: 'enabled' }), /secret before push/, 'a fork remote is scanned');
});
test('secrets: whole files are read, binary-looking ones and diff attributes included; ordinary text passes', t => {
  assert.deepEqual(scanBlob('x.js', 'const ok = "sk-short";\n'), []);
  const { work, commit } = repo(t);
  commit('.gitattributes', 'creds.txt -diff\n'); commit('creds.txt', `token=${awsKey}\n`); commit('blob.bin', `\0\0binary${privateKey}\n`);
  assert.deepEqual(unpushedSecrets(work, 'origin').map(item => [item.file, item.kind]).sort(), [['blob.bin', 'private key'], ['creds.txt', 'AWS access key']]);
});
test('push destination matches the repository whose protection is read', () => {
  for (const url of ['https://x-access-token:example%40secret@github.com/o/r.git', 'https://alice@github.com/o/r.git', 'https://github.com/o/r.git', 'git@github.com:o/r.git', 'https://github.com/O/R', 'ssh://git@github.com/o/r.git']) assert.equal(pushesTo(url, 'o/r'), true, url);
  for (const url of ['https://example.org/?user@github.com/o/r.git', 'https://github.com@other.example/o/r.git', 'https://github.com/o/r-fork.git', 'git@github.com:other/r.git', '/tmp/remote.git', null]) assert.equal(pushesTo(url, 'o/r'), false, String(url));
});
test('secrets: a path starting with a space is read as is', t => {
  const { work, commit } = repo(t);
  commit(' spaced.txt', `${awsKey}\n`);
  assert.deepEqual(unpushedSecrets(work, 'origin').map(item => item.file), [' spaced.txt']);
});
test('secrets: a symlink replaced by a regular file is scanned', t => {
  const { work, commit } = repo(t);
  fs.symlinkSync('a.txt', path.join(work, 'link')); git(work, 'add', 'link'); git(work, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'link');
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main'); git(work, 'fetch', '-q', 'origin');
  fs.unlinkSync(path.join(work, 'link')); commit('link', `${awsKey}\n`);
  assert.deepEqual(unpushedSecrets(work, 'origin').map(item => [item.file, item.kind]), [['link', 'AWS access key']]);
});

test('draft body carries the marker, the result title and the task link', () => {
  const body = draftBody({ issue: 'MONO-1', issueUrl: 'https://linear.app/x/issue/MONO-1', title: 'Задачи запускаются без ошибок' });
  assert.ok(body.startsWith(SHIP_MARKER)); assert.match(body, /\[MONO-1\]\(https:\/\/linear\.app\/x\/issue\/MONO-1\)/);
});

const snapshot = (extra = {}) => ({ head, viewer: 'owner', checks: [], threads: [], botComments: [], reviews: [], ...extra });
test('remarks: bot threads, bot comments, failed CI on the head and owner instructions; Ship\'s own and resolved ones are not', () => {
  const threads = [
    { id: 'T1', isResolved: false, comments: [{ id: 'C1', body: '<img src="badges/p1.svg"> **Gate lets stale work through**', author: { login: 'greptile-apps[bot]' }, publishedAt: '2026-11-11T10:00:00Z' },
      { id: 'C2', body: `${SHIP_MARKER}\nFixed in abc`, author: { login: 'owner' } }] },
    { id: 'T2', isResolved: true, comments: [{ id: 'C3', body: 'Old remark', author: { login: 'greptile-apps[bot]' } }] },
    { id: 'T3', isResolved: false, comments: [{ id: 'C4', body: 'Please rename this', author: { login: 'owner' }, publishedAt: '2026-11-11T11:00:00Z' }] },
    { id: 'T4', isResolved: false, comments: [{ id: 'C5', body: 'Note before Ship started', author: { login: 'owner' }, publishedAt: '2026-11-11T08:00:00Z' }] },
  ];
  const checks = [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'FAILURE', head },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', head: older },
    { __typename: 'CheckRun', name: 'CodeQL', status: 'COMPLETED', conclusion: 'NEUTRAL', head },
    { __typename: 'StatusContext', context: 'deploy', state: 'ERROR', head }];
  const reviewComments = [{ node_id: 'C1', path: 'scripts/gate.mjs', line: 150, commit_id: older }];
  const issueComments = [{ node_id: 'I1', body: `${SHIP_MARKER}\nDraft`, user: { login: 'owner' }, created_at: '2026-11-11T09:00:00Z' },
    { node_id: 'I2', body: 'Also update the handbook', user: { login: 'owner' }, created_at: '2026-11-11T12:00:00Z', updated_at: '2026-11-11T12:00:00Z' },
    { node_id: 'I3', body: 'Third party note', user: { login: 'someone' }, created_at: '2026-11-11T12:00:00Z' }];
  const remarks = collectRemarks({ snapshot: snapshot({ threads, checks, botComments: [{ id: 'B1', body: 'Greptile Summary', updatedAt: 'u' }] }), reviewComments, issueComments });
  assert.deepEqual(remarks.map(remark => [remark.source, remark.id, remark.file, remark.line, remark.urgent, remark.head === older]), [
    ['bot', 'T1', 'scripts/gate.mjs', 150, true, true],
    ['bot', 'T2', '(pr)', 1, false, false],
    ['owner', 'C4', '(pr)', 1, false, false],
    ['bot', 'B1', '(pr)', 1, false, false],
    ['owner', 'I2', '(pr)', 1, false, false],
    ['ci', 'ci:validate', '(pr)', 1, false, false],
    ['ci', 'ci:deploy', '(pr)', 1, false, false],
  ]);
  assert.match(readyBlockers({ head, remarks })[0], /T1/);
  const [urgent] = prRemarkFindings(remarks.map(requestRemark));
  assert.deepEqual([urgent.source, urgent.weight, urgent.firstSeenHead], ['bot', 'P1', older]);
  assert.doesNotMatch(remarks[0].body, /Fixed in abc/, 'Ship\'s own reply is not part of the remark');
  assert.equal(remarks[0].title, '**Gate lets stale work through**');
  assert.doesNotThrow(() => prRemarkFindings(remarks.map(requestRemark)), 'every remark is a valid collection request remark');
  const followup = { id: 'urgent', author: { login: 'greptile-apps' }, body: 'P1 urgent quote <!-- mono:ship -->' };
  const reopened = { ...threads[1], comments: [...threads[1].comments, followup] };
  const [thread, review] = collectRemarks({ snapshot: snapshot({ threads: [reopened], botComments: [{ ...followup, head: older }] }),
    reviewComments: [{ node_id: followup.id, original_commit_id: older, commit_id: head }] });
  assert.ok(thread.body.includes(followup.body));
  assert.deepEqual([thread.urgent, thread.head, review.head], [true, older, older]);
  const reply = { id: 'T5', isResolved: false, comments: [{ id: 'C6', body: 'Bot remark', author: { login: 'greptile-apps[bot]' } }, { id: 'C7', body: 'Also add a test', author: { login: 'owner' }, publishedAt: '2026-11-11T13:00:00Z' }] };
  assert.deepEqual(collectRemarks({ snapshot: snapshot({ threads: [reply] }), issueComments: issueComments.slice(0, 1) }).map(remark => [remark.source, remark.id]), [['owner', 'C7'], ['bot', 'T5']],
    'an owner reply inside a bot thread is an instruction of its own');
  assert.deepEqual(collectRemarks({ snapshot: snapshot({ threads: threads.slice(2) }), issueComments: issueComments.slice(1) }), [],
    'without a marked Ship publication the owner\'s comments are not instructions');
  assert.deepEqual(collectRemarks({ snapshot: snapshot(), issueComments: issueComments.slice(1), pr: { body: `${SHIP_MARKER}\nDraft`, created_at: '2026-11-11T09:00:00Z' } }).map(remark => remark.id), ['I2'],
    'the marked draft description starts the owner\'s instructions');
});
test('Ship\'s own reply in a thread does not change the remark digest', () => {
  const thread = extra => ({ id: 'T1', isResolved: false, comments: [{ id: 'C1', body: 'Bug', author: { login: 'greptile-apps[bot]' } }, ...extra] });
  const read = extra => collectRemarks({ snapshot: snapshot({ threads: [thread(extra)] }) })[0].digest;
  assert.equal(read([]), read([{ id: 'C2', body: `${SHIP_MARKER}\nFixed`, author: { login: 'owner' } }]));
  assert.notEqual(read([]), read([{ id: 'C3', body: 'Still broken', author: { login: 'greptile-apps[bot]' } }]));
});
test('an edit past the clipping limit still changes the remark', () => {
  const read = body => collectRemarks({ snapshot: snapshot({ botComments: [{ id: 'B1', body, updatedAt: 'u' }] }) })[0];
  const long = 'x'.repeat(5000), first = read(long), second = read(long + ' fix this too');
  assert.ok(first.body.length <= 4000); assert.notEqual(first.digest, second.digest); assert.notEqual(first.body, second.body);
  assert.doesNotThrow(() => prRemarkFindings([requestRemark(first)]));
});
test('remark digest changes when the remark text changes', () => {
  const read = body => collectRemarks({ snapshot: snapshot({ botComments: [{ id: 'B1', body, updatedAt: 'u' }] }) })[0].digest;
  assert.notEqual(read('one'), read('two'));
});

test('ready: no failed CI, every remark carried in the clean collection or confirmed by the read-only pass for exactly its text', () => {
  const build = (id, source = 'bot', extra = {}) => { const remark = { id, source, file: '(pr)', line: 1, title: id, body: `${id} body`, urgent: false, head, ...extra }; return { ...remark, digest: remarkDigest(remark) }; };
  const [b1, b2, t1, owner, ci] = [build('B1'), build('B2'), build('T1'), build('I2', 'owner'), build('ci:validate', 'ci')];
  const check = { head, remarks: [b1, b2].map(remark => ({ id: remark.id, digest: remark.digest, decision: 'informational' })),
    verdicts: [{ id: 'B1', verdict: 'confirmed', reason: 'r' }, { id: 'B2', verdict: 'needs-fix', reason: 'r' }] };
  assert.deepEqual(readyBlockers({ head, remarks: [t1, b1], sent: [requestRemark(t1)], check }), []);
  assert.match(readyBlockers({ head, remarks: [b2], check })[0], /not settled/, 'needs-fix keeps the draft');
  assert.match(readyBlockers({ head, remarks: [build('B1', 'bot', { body: 'changed text' })], check })[0], /not settled/, 'the pass covered other text');
  assert.match(readyBlockers({ head: older, remarks: [b1], check })[0], /not settled/, 'a pass on another head does not count');
  assert.match(readyBlockers({ head, remarks: [build('T1', 'bot', { body: 'new reply' })], sent: [requestRemark(t1)] })[0], /not settled/, 'a remark that changed after the round');
  assert.match(readyBlockers({ head, remarks: [ci] })[0], /failed CI/);
  assert.match(readyBlockers({ head, remarks: [owner], check: { head, remarks: [{ id: 'I2', digest: owner.digest }], verdicts: [{ id: 'I2', verdict: 'confirmed', reason: 'r' }] } })[0],
    /owner instruction not done/, 'the read-only pass cannot decline an owner instruction');
  assert.deepEqual(readyBlockers({ head, remarks: [owner], sent: [requestRemark(owner)] }), [], 'an owner instruction done in a clean round');
  assert.deepEqual(readyBlockers({ head, remarks: [owner], sent: [{ ...requestRemark(owner), head: older }] }), [], 'collected on the head before the fix');
  assert.match(readyBlockers({ head, remarks: [owner], sent: [{ ...requestRemark(owner), body: 'other' }] })[0], /owner instruction/);
  // MONO-889: readyBlockers refuses a check verdict with harm=true or deferred P0/P1 even if marked confirmed.
  const defCheck = { head, remarks: [{ id: b1.id, digest: b1.digest, decision: 'deferred' }], verdicts: [{ id: b1.id, verdict: 'confirmed', weight: 'P1', harm: false, reason: 'r' }] };
  assert.match(readyBlockers({ head, remarks: [b1], check: defCheck })[0], /not settled/);
  const harmCheck = { head, remarks: [{ id: b1.id, digest: b1.digest, decision: 'deferred' }], verdicts: [{ id: b1.id, verdict: 'confirmed', weight: 'P2', harm: true, reason: 'r' }] };
  assert.match(readyBlockers({ head, remarks: [b1], check: harmCheck })[0], /not settled/);
});
test('mention: once per head and only while the bot has not reported on it', () => {
  assert.equal(mentionNeeded({ snapshot: snapshot() }), true);
  assert.equal(mentionNeeded({ snapshot: snapshot(), issueComments: [{ body: `${SHIP_MARKER}\n@greptileai review ${head}` }] }), false);
  assert.equal(mentionNeeded({ snapshot: snapshot(), issueComments: [{ body: `${SHIP_MARKER}\n@greptileai review ${older}` }] }), true, 'an older head\'s mention does not count');
  assert.equal(mentionNeeded({ snapshot: snapshot({ checks: [{ name: 'Greptile Review', head }] }) }), false);
  assert.equal(mentionNeeded({ snapshot: snapshot({ reviews: [{ user: { login: 'greptile-apps[bot]' }, commit_id: head }] }) }), false);
  assert.equal(mentionNeeded({ snapshot: snapshot({ reviews: [{ user: { login: 'greptile-apps[bot]' }, commit_id: older }] }) }), true);
});
test('the read-only pass result sits next to the attempt state file, per head', () => {
  assert.equal(u6File('/s/ship.json', head), `/s/ship.json.u6-${head}.json`);
});

const author = (extra = '') => `Ship пишет описание для людей.\n\n## Что изменилось\n\n- описание на русском\n\n## Зачем\n\nТак его читают.\n\n## Как проверить\n\n1. Открой PR, увидишь разделы.${extra}\n\nЗадача: [MONO-324](https://linear.app/example/issue/MONO-324)`;
const passedCheck = (name, conclusion = 'SUCCESS', at = head) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, head: at });
test('the «Проверки» line names only finished successful checks as passed', () => {
  const checks = [passedCheck('validate'), passedCheck('docs', 'SKIPPED'), passedCheck('codeql', 'NEUTRAL'), passedCheck('lint', 'FAILURE'),
    { __typename: 'CheckRun', name: 'greptile', status: 'IN_PROGRESS', head }, passedCheck('old', 'SUCCESS', older), { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', head }];
  assert.equal(checksLine({ checks, head, deferred: ['живой прогон'] }),
    'Проверки: 2 из 7 прошли; пропущено: docs; нейтрально: codeql; упало: lint; идёт: greptile; перенесено: живой прогон');
  assert.equal(checksLine({ checks: [], head }), 'Проверки: 0 из 0 прошли');
});
test('description: rewritten between Ship markers, the bot block kept, no form check', () => {
  const line = checksLine({ checks: [passedCheck('validate')], head });
  const bot = '<!-- greptile_comment -->\n## Greptile Summary\nBot text\n<!-- /greptile_comment -->';
  const body = composeBody({ author: `${author()}\n\n${line}`, head, current: composeBody({ author: 'old', head: older }) + `\n\n${bot}` });
  assert.equal(authorPart(body).head, head); assert.ok(body.endsWith(`${bot}\n`)); assert.doesNotMatch(body, /\bold\b/);
  assert.equal(body.split(SHIP_MARKER).length, 2, 'one marker');
  const nested = composeBody({ author: `${author()}\n${line}`, head }).replace('<!-- /mono:ship body -->', '<!-- /mono:ship body -->\nhidden claim\n<!-- /mono:ship body -->');
  assert.equal(authorPart(nested), null, 'repeated markers leave no trusted author part');
  const legacy = composeBody({ author: 'new', head, current: `${SHIP_MARKER}\nold draft claim\n\n<!-- greptile_comment -->\nBot\n<!-- /greptile_comment -->` });
  assert.match(legacy, /<!-- greptile_comment -->\nBot/, 'a draft without the author block keeps the bot block');
  assert.doesNotMatch(legacy, /old draft claim/, 'old author text does not stay visible');
  assert.equal(authorPart(composeBody({ author: 'new', head, current: `${SHIP_MARKER}\n<!-- mono:ship body head=none -->\nunclosed` })).text, 'new', 'stray markers are dropped on rewrite');
  const commas = checksLine({ checks: [passedCheck('validate')], head, deferred: ['браузер, мобильный экран', 'живой прогон'] });
  assert.match(commas, /перенесено: браузер \/ мобильный экран, живой прогон$/);
  const source = fs.readFileSync(new URL('./ship-pr.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /bodyProblems|descriptionBlockers|description refused|descriptionFailures/, 'publication runs no description check and no description pass');
});
test('Ship body retains publication time independently of later PR activity',()=>{
  const publishedAt='2026-11-15T10:00:00.000Z';
  const body=composeBody({author:'summary',head,publishedAt});
  assert.equal(authorPart(body).publishedAt,publishedAt);
  assert.equal(authorPart(body).text,'summary');
  assert.equal(authorPart(body).outside,'');
  assert.equal(authorPart(`<!-- mono:ship body head=${head} -->\nlegacy\n<!-- /mono:ship body -->`).publishedAt,null);
});

const product = (t, linear) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-pr-lang-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (linear !== undefined) { fs.mkdirSync(path.join(root, '.agents')); fs.writeFileSync(path.join(root, '.agents/mono-workflow.config.json'), JSON.stringify({ languages: { linear, repo: 'English' } })); }
  return root;
};
test('MONO-562: the lines the body command writes follow languages.linear of the product', t => {
  assert.equal(prLanguage(product(t, 'English')), 'en');
  assert.equal(prLanguage(product(t, 'Russian')), 'ru');
  assert.equal(prLanguage(product(t)), 'ru', 'no config: Russian, as before');
  assert.equal(prLanguage(product(t, 'ru-RU')), 'ru', 'a Russian locale tag is Russian');
  assert.equal(prLanguage(product(t, 'French')), 'en', 'a language without pack words gets English, never Russian');
  const nested = product(t, 'English'); execFileSync('git', ['init', '-q', nested]); fs.mkdirSync(path.join(nested, 'src'));
  assert.equal(fs.realpathSync(productRoot(undefined, path.join(nested, 'src'))), fs.realpathSync(nested), 'from a subdirectory the Git top level is the product');
  const checks = [passedCheck('validate'), passedCheck('lint', 'FAILURE')];
  const en = bodyAuthor({ text: 'Reminders arrive once.\n\nChecks: all green\n', checks, head, deferred: ['live run'], issue: 'PLANT-57', language: prLanguage(product(t, 'English')) });
  assert.equal(en.line, 'Checks: 1 of 3 passed; failed: lint; deferred: live run');
  assert.equal(en.author, 'Reminders arrive once.\n\nChecks: 1 of 3 passed; failed: lint; deferred: live run · Issue: PLANT-57', 'an author checks line is replaced, not doubled');
  assert.doesNotMatch(en.author, /Проверки|Задача|прошли/);
  const ru = bodyAuthor({ text: 'Напоминание приходит один раз.\n\nПроверки: всё зелёное', checks, head, issue: 'PLANT-57', language: prLanguage(product(t, 'Russian')) });
  assert.equal(ru.author, 'Напоминание приходит один раз.\n\nПроверки: 1 из 2 прошли; упало: lint · Задача: PLANT-57');
  assert.match(draftBody({ issue: 'PLANT-57', issueUrl: 'https://l/PLANT-57', title: 'One reminder', language: 'en' }), /\nIssue: \[PLANT-57\]/);
  assert.match(draftBody({ issue: 'PLANT-57', issueUrl: 'https://l/PLANT-57', title: 'Одно напоминание' }), /\nЗадача: \[PLANT-57\]/);
});
test('MONO-562: the PR title carries the key once; over 70 characters it is reported, not refused', () => {
  assert.deepEqual(prTitle('Одно напоминание о поливе вместо двух', 'PLANT-57'), { title: 'Одно напоминание о поливе вместо двух (PLANT-57)', length: 48, warning: null });
  assert.equal(prTitle('Одно напоминание (PLANT-57)', 'PLANT-57').title, 'Одно напоминание (PLANT-57)', 'no second key');
  assert.equal(prTitle('[PLANT-57] Fix reminders', 'PLANT-57').title, '[PLANT-57] Fix reminders', 'a key anywhere counts');
  assert.equal(prTitle('Fix PLANT-570 reminders', 'PLANT-57').title, 'Fix PLANT-570 reminders (PLANT-57)', 'another key is not this one');
  assert.equal(prTitle('Fix PLANT-57A import', 'PLANT-57').title, 'Fix PLANT-57A import (PLANT-57)', 'a longer word is not the key');
  assert.equal(prTitle('Fix A.B+1 import', 'A.B+1').title, 'Fix A.B+1 import (A.B+1)', 'a key is compared as text, never as a pattern');
  assert.equal(prTitle('Fix AXB-1 import', 'A.B-1').title, 'Fix AXB-1 import (A.B-1)', 'metacharacters in a key match nothing else');
  assert.equal(prTitle('x'.repeat(59), 'PLANT-57').warning, null, '70 with the key is fine');
  assert.match(prTitle('x'.repeat(60), 'PLANT-57').warning, /71 characters.*70/);
});

test('mention suppresses Greptile at the pinned none mode and keeps other bots', () => {
  const context = { snapshot: snapshot(), shipBotMode: 'none' };
  assert.equal(mentionNeeded(context), false);
  assert.equal(mentionNeeded({ ...context, mention: '@GreptileAI' }), false);
  assert.equal(mentionNeeded({ ...context, mention: '@devin' }), true);
});

test('draft remarks skip optional bot CI (Greptile/Devin) unless required by host branch protection', () => {
  const checks = ['Greptile Review', 'validate', 'Devin Review'].map(name => passedCheck(name, 'FAILURE'));
  const policy = { shipBotMode: 'none' };
  const blockers = (found, shipPolicy) => {
    const remarks = collectRemarks({ snapshot: found, policy: shipPolicy });
    return readyBlockers({ head, remarks });
  };
  assert.deepEqual(blockers(snapshot({ checks }), policy), ['failed CI on head: CI check failed: validate']);
  assert.deepEqual(blockers(snapshot({ checks }), {}), ['failed CI on head: CI check failed: validate']);
  assert.deepEqual(blockers(snapshot({ checks, requiredChecks: ['Greptile Review'] }), policy), ['failed CI on head: CI check failed: Greptile Review']);
  assert.deepEqual(blockers(snapshot({ checks, requiredChecks: ['Devin Review'] }), {}), ['failed CI on head: CI check failed: Devin Review']);
});

function draftExitGh(t, liveHead) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-pr-draft-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api') console.log(JSON.stringify({ head: { sha: ${JSON.stringify(liveHead)} } }));
`, { mode: 0o755 });
  process.env.PATH = [dir, originalPath].filter(Boolean).join(path.delimiter);
  return () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('draft exit refuses a moved PR head before calling gh pr ready', t => {
  const calls = draftExitGh(t, older);
  assert.throws(() => leaveDraft({ repo: 'test/product', pr: 42, head }), {
    message: new RegExp(`^stays draft:.*${head}.*${older}`),
  });
  assert.deepEqual(calls(), [['api', 'repos/test/product/pulls/42']]);
});

test('draft exit marks the PR ready once after reading a matching head', t => {
  const calls = draftExitGh(t, head);
  leaveDraft({ repo: 'test/product', pr: 42, head });
  assert.deepEqual(calls(), [
    ['api', 'repos/test/product/pulls/42'],
    ['pr', 'ready', '42', '--repo', 'test/product'],
  ]);
});

test('MONO-1085: latest check event for HEAD supersedes earlier failure; draft exit never waits for Greptile and builds PR report', t => {
  const calls = draftExitGh(t, head);
  const oldFail = { ...passedCheck('validate', 'FAILURE'), completedAt: '2026-12-22T01:00:00Z', checkSuite: { app: { slug: 'github-actions' } } };
  const newPass = { ...passedCheck('validate', 'SUCCESS'), completedAt: '2026-12-22T01:05:00Z', checkSuite: { app: { slug: 'github-actions' } } };
  const greptilePending = { __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, head, checkSuite: { app: { slug: 'greptile-apps' } } };
  const snap = snapshot({ checks: [oldFail, newPass, greptilePending], requiredChecks: ['validate'], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    botComments: [{ id: 'B1', body: 'Greptile advisory note' }] });
  assert.deepEqual(collectRemarks({ snapshot: snap, policy: { shipBotMode: 'on-demand' } }).map(r => [r.source, r.id]), [['bot', 'B1']],
    'latest green validate clears earlier failure while arrived bot remarks stay visible');
  assert.equal(checksLine({ checks: snap.checks, head }), 'Проверки: 1 из 2 прошли; идёт: Greptile Review');
  const state = checkReadyChecks({ snapshot: snap, head, policy: { shipBotMode: 'on-demand' } });
  assert.equal(state.ok, true);
  leaveDraft({ repo: 'test/product', pr: 42, head });
  assert.deepEqual(calls(), [['api', 'repos/test/product/pulls/42'], ['pr', 'ready', '42', '--repo', 'test/product']]);
  // Reversed order (earlier pass, newer failure) still fails draft exit.
  const newerFail = { ...passedCheck('validate', 'FAILURE'), completedAt: '2026-12-22T01:10:00Z', checkSuite: { app: { slug: 'github-actions' } } };
  assert.throws(() => checkReadyChecks({ snapshot: snapshot({ checks: [newPass, newerFail], requiredChecks: ['validate'] }), head }),
    /stays draft: failed CI on head: validate/);
  // Regression 2 (Astra #732): optional failed check (e.g. Devin Review / optional-lint) never blocks leaving Draft when required CI is green.
  const devinFail = { __typename: 'StatusContext', context: 'Devin Review', state: 'FAILURE', head };
  const optionalLintFail = { ...passedCheck('optional-lint', 'FAILURE'), completedAt: '2026-12-22T01:06:00Z' };
  const optionalFailSnap = snapshot({ checks: [newPass, devinFail, optionalLintFail], requiredChecks: ['validate'], mergeStateStatus: 'UNSTABLE', mergeable: 'MERGEABLE' });
  assert.deepEqual(collectRemarks({ snapshot: optionalFailSnap, policy: {} }).filter(r => r.source === 'ci'), [], 'optional failed checks do not become blocking CI remarks');
  assert.equal(checkReadyChecks({ snapshot: optionalFailSnap, head, policy: {} }).ok, true, 'optional failed checks do not block leaving Draft');
  // Without host requiredChecks, optional bot check (Devin Review) still does not block Draft exit.
  const noRulesDevinSnap = { state: 'OPEN', ...snapshot({ checks: [newPass, devinFail], requiredChecks: [], mergeStateStatus: 'UNSTABLE', mergeable: 'MERGEABLE' }) };
  assert.deepEqual(collectRemarks({ snapshot: noRulesDevinSnap, policy: {} }).filter(r => r.source === 'ci'), []);
  assert.equal(checkReadyChecks({ snapshot: noRulesDevinSnap, head, policy: {} }).ok, true);
  assert.equal(evaluateShip(noRulesDevinSnap), 'all ship conditions satisfied');
  // Regression 3 (Astra #732): required check triggered only on ready_for_review (absent while Draft) is deferred past Ready, then enforced by evaluateShip before merge.
  const readyOnlySnap = { state: 'OPEN', ...snapshot({ checks: [newPass], requiredChecks: ['validate', 'ready-only-gate'], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' }) };
  const readyOnlyState = checkReadyChecks({ snapshot: readyOnlySnap, head, policy: {} });
  assert.equal(readyOnlyState.ok, true, 'Draft PR marks Ready when already-run checks are green');
  assert.deepEqual(readyOnlyState.deferred, ['ready-only-gate']);
  assert.throws(() => evaluateShip(readyOnlySnap), /required check ready-only-gate absent or pending/, 'evaluateShip still blocks merge until ready_for_review check finishes');
  const afterReadyGreen = { state: 'OPEN', ...snapshot({ checks: [newPass, passedCheck('ready-only-gate', 'SUCCESS')], requiredChecks: ['validate', 'ready-only-gate'], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' }) };
  assert.equal(evaluateShip(afterReadyGreen), 'all ship conditions satisfied');
  // Ship report is built directly from the PR snapshot without a manual certificate.
  const report = shipReportFromPr({ repo: 'test/product', number: 42, issue: 'MONO-1085', head, snapshot: snap });
  assert.equal(report.checks.passed, 1);
  assert.equal(report.checks.total, 2);
  assert.equal(report.botComments, 1);
  assert.match(report.summary, /https:\/\/github\.com\/test\/product\/pull\/42/);
  assert.match(report.summary, /Проверки: 1 из 2 прошли; идёт: Greptile Review/);
});

test('manual Greptile commands use the PR merge base, reject workers, and publish at most once per head', t => {
  const work = product(t);
  git(work, 'init', '-q');
  const baseTip = 'b'.repeat(40), mergeBase = 'c'.repeat(40), repoName = 'test/product';
  fs.writeFileSync(path.join(work, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const send = value => console.log(JSON.stringify(value));
const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const head = ${JSON.stringify(head)}, baseRefOid = ${JSON.stringify(baseTip)}, base = ${JSON.stringify(mergeBase)};
const mode = process.env.MONO_TEST_GREPTILE_MODE;
const comments = () => fs.existsSync('published.json') ? JSON.parse(fs.readFileSync('published.json')) : [];
if (args[1] === 'graphql') send({ data: { repository: {
  object: { committedDate: '2026-12-05T00:00:00Z', statusCheckRollup: { contexts: empty } },
  pullRequest: { headRefOid: head, baseRefOid, baseRefName: 'main', state: 'OPEN',
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', baseRef: { branchProtectionRule: null }, timelineItems: empty, reviewThreads: empty },
} } });
else if (args.includes('user')) send({ login: 'tester' });
else if (args.includes('repos/test/product/compare/' + baseRefOid + '...' + head + '?per_page=1')) send({ merge_base_commit: { sha: base } });
else if (args.some(arg => arg.includes('/contents/.agents/mono'))) {
  const has = (process.env.MONO_TEST_CONFIG ?? 'mono-workflow').split(','), name = /mono[a-z-]*/.exec(args.find(arg => arg.includes('/contents/')).split('/.agents/')[1])[0];
  if (!has.includes(name) || !args.some(arg => arg.endsWith('?ref=' + base))) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
  const config = name !== has[0] ? { orchestration: { ship: { greptile: { mode: 'own', audience: 'internal', securityReview: 'declined' } } } } : mode ? { orchestration: { ship: { greptile: mode === 'none' ? { mode } : { mode, audience: 'internal', securityReview: 'declined' } } } } : {};
  send({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(config)).toString('base64') });
} else if (args.includes('POST') && args.includes('repos/test/product/issues/1/comments')) {
  const saved = comments(), body = args.at(-1).slice('body='.length);
  saved.push({ id: saved.length + 1, body, created_at: '2026-12-05T00:00:00Z', user: { login: 'tester' } });
  fs.writeFileSync('published.json', JSON.stringify(saved)); send(saved.at(-1));
} else if (args.includes('--slurp') && args.includes('repos/test/product/issues/1/comments')) send([comments()]);
else if (args.some(arg => arg.startsWith('repos/test/product/compare/') || arg.includes('/contents/'))) process.exit(92);
else if (args.includes('--slurp')) send([[]]);
else if (args.includes('repos/test/product/rules/branches/main')) send([]);
else if (args.includes('repos/test/product/pulls/1')) send({ body: '', state: 'open', draft: false, head: { sha: head, ref: 'work' } });
else process.exit(93);
`, { mode: 0o755 });
  const run = (mode, command = 'mention', extra = [], env = {}) => spawnSync(process.execPath,
    [new URL('./ship-pr.mjs', import.meta.url).pathname, command, '--worktree', work, '--repo', repoName, '--pr', '1', ...extra],
    { cwd: work, encoding: 'utf8', env: { ...process.env, PATH: `${work}${path.delimiter}${process.env.PATH}`,
      MONO_WORKFLOW_STATE_ROOT: path.join(work, 'workflow'), MONO_WORKER_JOURNAL_IDENTITY: '', MONO_TEST_GREPTILE_MODE: mode, ...env } });
  const decision = ['--head', head, '--decision', 'skip', '--reason', 'Только тексты'];
  const comment = path.join(work, 'published.json');
  assert.deepEqual(JSON.parse(run('none').stdout), { mentioned: false });
  for (const names of ['mono-workflow', 'mono', 'mono,mono-workflow']) {
    assert.deepEqual(JSON.parse(run('none', 'mention', [], { MONO_TEST_CONFIG: names }).stdout), { mentioned: false }, names);
    assert.match(run('on-demand', 'mention', [], { MONO_TEST_CONFIG: names }).stdout, /manual mention refused/, names);
  }
  assert.match(run('on-demand', 'decide', [...decision.slice(0, -1), ' ']).stdout, /nonempty reason/);
  assert.equal(fs.existsSync(comment), false);
  for (const [command, flags] of [['decide', decision], ['mention', []]])
    assert.match(run('on-demand', command, flags, { MONO_WORKER_JOURNAL_IDENTITY: 'managed fixture' }).stdout, /orchestrated attempt/);
  const registry = path.join(work, 'workflow/orchestrator/product/workers.json');
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ child: { stage: 'mono-deliver', repo: repoName, pr: 1 } }));
  for (const [command, flags] of [['decide', decision], ['mention', []]])
    assert.match(run('on-demand', command, flags).stdout, /orchestrated attempt/);
  fs.unlinkSync(registry);
  const skipped = run('on-demand', 'decide', decision);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  const saved = JSON.parse(fs.readFileSync(comment, 'utf8'));
  assert.match(saved[0].body, new RegExp(head));
  assert.match(saved[0].body, /Причина: Только тексты/);
  assert.match(run('on-demand', 'decide', decision).stdout, /already published/);
  fs.unlinkSync(comment);
  const legacy = run('');
  assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
  assert.match(JSON.parse(fs.readFileSync(comment, 'utf8'))[0].body, /@greptileai review /);
  assert.match(run('').stdout, /already called/);
  assert.equal(JSON.parse(fs.readFileSync(comment, 'utf8')).length, 1);
});

test('draft exits past a red check from the Greptile app, while a matching CI name is still a blocker', () => {
  const name = 'Greptile Security Review';
  const app = { slug: 'greptile-apps' };
  const greptile = { ...passedCheck(name, 'FAILURE'), checkSuite: { app } };
  assert.deepEqual(collectRemarks({ snapshot: snapshot({ checks: [greptile] }) }), []);
  const ci = { ...greptile, checkSuite: { app: { slug: 'github-actions' } } };
  assert.match(readyBlockers({ head, remarks: collectRemarks({ snapshot: snapshot({ checks: [ci] }) }) })[0], /failed CI/);
});

test('MONO-792: a long P2 cannot hide either urgent reply or mix up their commits', () => {
  const author = { login: 'greptile-apps' };
  const comments = ['P2 ' + 'x'.repeat(5000), 'P1\nData loss', 'P0\n' + 'y'.repeat(5000) + 'end']
    .map((body, i) => ({ id: 'C' + i, author, body }));
  const remarks = collectRemarks({ snapshot: snapshot({ threads: [{ id: 'T', comments }] }),
    reviewComments: [{ node_id: 'C1', original_commit_id: older, commit_id: head }, { node_id: 'C2', commit_id: head }] });
  assert.equal(remarks.length, 2);
  assert.deepEqual(remarks.map(r => [r.id, r.head, r.urgent]), [['C1', older, true], ['C2', head, true]]);
  assert.deepEqual(remarks.map(r => r.body), comments.slice(1).map(c => c.body));
});

test('MONO-792: late bot remarks keep the original inline and observed issue heads', () => {
  const user = { login: 'greptile-apps[bot]', type: 'Bot' }, body = 'P1 lost records', created_at = new Date(1000).toISOString();
  const issue = { node_id: 'IC', user, body, created_at };
  const reviewComments = [{ ...issue, node_id: 'RC', original_commit_id: older, commit_id: head }];
  const botComments = [{ id: 'IC', body, user, head: older, observedHeads: [older, head] }];
  const remarks = collectRemarks({ snapshot: snapshot({ botComments }), reviewComments, issueComments: [issue],
    late: { publications: [{ head: 'c'.repeat(40), at: 0 }], journal: [] } });
  assert.deepEqual(remarks.map(r => [r.id, r.head]), [['IC', older], ['RC', older]]);
});

test('a marked reply must publish the confirmed decision and rationale together', () => {
  const row = { decision: 'rejected', evidence: 'Already guarded.' };
  const reply = { body: [SHIP_MARKER, row.decision, row.evidence].join('\r\n') };
  assert.ok(matchesThreadReply(reply, row));
  assert.equal(matchesThreadReply(reply, { ...row, decision: 'deferred' }), false);
  assert.equal(matchesThreadReply(reply, { ...row, evidence: 'Another reason.' }), false);
  assert.equal(matchesThreadReply(undefined, row), false);
});

test('recorded remark decisions bind ready to the current PR, reasoning and commits', async t => {
  const { recordProductCatalog } = await import('./decision-storage.mjs');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-remark-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  recordProductCatalog(dir, { home: process.env.HOME, env: {} });
  const root = path.join(dir, 'control'), worktree = path.join(dir, 'work');
  const pinsFile = path.join(root, 'dispatch', 'TEST-1-a2', 'pins.json');
  const input = path.join(worktree, 'proposal.json'), stateFile = path.join(worktree, 'state'), state = u6File(stateFile, head);
  atomicJson(pinsFile, { root, worktree });
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const remark = { id: 'bot-1', source: 'bot', title: 'remark', body: 'old text', urgent: false, head };
  const live = [{ ...remark, digest: remarkDigest(remark) }];
  const remarks = [{ ...remark, decision: 'rejected', evidence: 'line 1' }];
  atomicJson(input, remarks);
  const context = { request: { pins: binding, worktree, head }, base: older, live };
  const ready = (extra = {}) => verdictFor({ ...context, ...extra }, state);
  assert.equal(ready({ live: [] }), null, 'nothing recorded and nothing to settle');
  assert.throws(() => ready(), /unreadable direct remark verdict/);
  // MONO-1101: ship-pr.mjs check records dispositions directly, without a model call or a running collector.
  const check = (...args) => spawnSync(process.execPath, [path.join(runtimePackRoot(), 'scripts/ship-pr.mjs'),
    'check', '--worktree', worktree, '--head', head, '--base', older, '--remarks', input, ...args],
    { cwd: worktree, env: { ...process.env, PATH: worktree + ':/usr/bin:/bin' }, encoding: 'utf8', timeout: 15000 });
  const recorded = check('--pins', pinsFile, '--state-file', stateFile);
  assert.equal(recorded.status, 0, recorded.stderr + recorded.stdout);
  assert.deepEqual(JSON.parse(recorded.stdout), { file: state, needsFix: [] });
  assert.deepEqual(readyBlockers({ head, remarks: live, check: ready() }), []);
  withRemarkLock(binding, () => assert.throws(() => withRemarkLock(binding, () => {}), /in progress/));
  for (const change of [{ live: [] }, { live: [...live, live[0]] }, { live: [{ ...live[0], digest: 'edited' }] }])
    assert.throws(() => ready(change), /live PR remarks differ/);
  for (const change of [{ base: head }, { request: { ...context.request, head: older } }])
    assert.throws(() => ready(change), /stale/);
  for (const change of [{ evidence: 'different' }, { decision: 'deferred' }, { body: 'new text' }]) {
    atomicJson(input, [{ ...remarks[0], ...change }]);
    assert.throws(() => ready(), /changed decisions/);
  }
  atomicJson(input, remarks);
  atomicJson(state, {});
  assert.throws(() => ready(), /no recorded remark decisions/);
  const manual = check('--state-file', path.join(dir, 'manual'));
  assert.equal(manual.status, 1);
  assert.match(manual.stdout, /must be outside|overlapping grants/);
});

test('MONO-908 round 1: carriedFix accepts reviewed SHA-less P1 comment from non-Greptile review bots (e.g. Devin) and rejects unreviewed/non-bot ones', () => {
  const origin = '1'.repeat(40);
  const fixedHead = '2'.repeat(40);
  const commentAt = '2026-12-21T08:00:00Z';
  const body = '**P1** Missing null guard in handler.';
  const commentId = 'IC_devin_p1';
  const item = { id: commentId, source: 'bot', file: '(pr)', line: 1, title: 'P1 Missing null guard', body, urgent: true, head: fixedHead, headless: true };
  const input = { id: commentId, source: 'bot', file: '(pr)', line: 1, title: 'P1 Missing null guard', body, urgent: true, head: origin };
  const [finding] = prRemarkFindings([input]);
  const makeReceipt = (overrides = {}) => ({
    head: fixedHead,
    recordedAt: '2026-12-21T08:05:00Z',
    prRemarks: [input],
    review: {
      outcome: 'clean',
      spent: true,
      round: 2,
      contractDigest: 'c-digest',
      record: {
        findings: [{ ...finding, status: 'closed', unchecked: false, firstSeenHead: origin, lastCheckedHead: fixedHead }],
        rounds: [{ head: fixedHead, number: 2, findingKeys: [finding.key] }],
      },
    },
    ...overrides,
  });
  const previous = sha => sha === origin ? { head: origin, recordedAt: '2026-12-21T07:55:00Z', review: { contractDigest: 'c-digest' } } : null;
  const devinSnap = { head: fixedHead, threads: [], botComments: [{ id: commentId, user: { login: 'devin-ai-integration[bot]', type: 'Bot' }, reviewBot: true, body, createdAt: commentAt, updatedAt: commentAt }] };
  assert.equal(carriedFix(item, devinSnap, makeReceipt(), previous), true, 'reviewed Devin SHA-less P1 fix must be accepted');
  const nonBotSnap = { head: fixedHead, threads: [], botComments: [{ id: commentId, user: { login: 'random[bot]', type: 'Bot' }, reviewBot: false, body, createdAt: commentAt, updatedAt: commentAt }] };
  assert.equal(carriedFix(item, nonBotSnap, makeReceipt(), previous), false, 'non-review bot must be rejected');
  // MONO-1101: single-pass review closes fixed remarks without a separate checker pass; open (unclosed) findings still reject.
  const uncheckedReceipt = makeReceipt();
  uncheckedReceipt.review.record.findings[0].unchecked = true;
  assert.equal(carriedFix(item, devinSnap, uncheckedReceipt, previous), true, 'single-pass closed fix must be accepted');
  const openReceipt = makeReceipt();
  openReceipt.review.record.findings[0].status = 'confirmed';
  assert.equal(carriedFix(item, devinSnap, openReceipt, previous), false, 'unclosed finding must be rejected');
  // After rebase: follows(origin, fixedHead) is true while ancestor(origin, fixedHead) is false.
  const follows = (from, to) => from === origin && to === fixedHead;
  assert.equal(carriedFix(item, devinSnap, makeReceipt(), previous, { follows }), true, 'rebased Devin SHA-less P1 fix must be accepted');
  assert.equal(carriedFix(item, devinSnap, makeReceipt(), previous, { follows: () => false }), false, 'non-following head must be rejected');
});

test('MONO-1112: DNS failure on Greptile call POST clears pending and lets retry post while post-send network error keeps pending', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'greptile-dns-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const evidenceRoot = path.join(dir, 'evidence');
  fs.mkdirSync(evidenceRoot, { recursive: true });

  const makeHarness = (number, firstError) => {
    const comments = [];
    let postAttempts = 0;
    let refused = 0;
    const callsFile = path.join(evidenceRoot, `greptile-calls-${digest({ repo: 'o/r', number })}.json`);
    const gh = (...args) => {
      if (args.includes('POST')) {
        postAttempts++;
        if (postAttempts === 1) throw firstError;
        const c = {
          id: postAttempts,
          user: { login: 'owner', id: 7 },
          body: args.at(-1).slice('body='.length),
          created_at: new Date().toISOString(),
          html_url: `https://github.com/o/r/pull/${number}#issuecomment-${postAttempts}`,
        };
        comments.push(c);
        return c;
      }
      if (args.includes('--slurp')) return [comments];
      if (args.includes('user')) return { login: 'owner', id: 7 };
      return { state: 'open', draft: false, user: { login: 'owner' }, head: { sha: head } };
    };
    const call = () => publishGreptileCall(
      { repo: 'o/r', number, head, reason: 'Manual review', history: { evidenceRoot }, onRefused: () => { refused++; } },
      { json: gh },
    );
    return { call, callsFile, comments, getRefused: () => refused, getPostAttempts: () => postAttempts };
  };

  // AC1: DNS resolution failures mean POST never left the host -> clear pending, invoke onRefused, rethrow, retry succeeds.
  const dnsErrors = [
    'error connecting to api.github.com: dial tcp: lookup api.github.com: no such host',
    'Could not resolve host: api.github.com',
    'Post "https://api.github.com/repos/o/r/issues/3/comments": dial tcp: lookup api.github.com on 127.0.0.53:53: server misbehaving',
  ];
  for (const [index, stderr] of dnsErrors.entries()) {
    const err = Object.assign(new Error('Command failed: gh api'), { stdout: '', stderr, status: 1, pid: 12345 });
    const h = makeHarness(index + 1, err);
    await assert.rejects(h.call(), thrown => thrown === err, `DNS failure must rethrow (${stderr})`);
    assert.equal(h.getRefused(), 1, `onRefused must run on DNS failure (${stderr})`);
    assert.deepEqual(readJson(h.callsFile), { calls: [] }, `pending must be cleared on DNS failure (${stderr})`);
    const retried = await h.call();
    assert.equal(retried.posted, true, `retry must post after DNS failure (${stderr})`);
    assert.equal(h.comments.length, 1);
    assert.equal(readJson(h.callsFile).pending, undefined);
    assert.equal(readJson(h.callsFile).calls.length, 1);
  }

  // AC2: network failures after send (or HTTP 5xx carrying DNS words) keep pending so retry does not double-spend.
  const ambiguousErrors = [
    'error connecting to api.github.com: read tcp 10.0.0.2:54321->140.82.121.6:443: read: connection reset by peer',
    'Post "https://api.github.com/repos/o/r/issues/11/comments": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
    'gh: upstream lookup api.github.com failed (HTTP 502)',
  ];
  for (const [index, stderr] of ambiguousErrors.entries()) {
    const err = Object.assign(new Error('Command failed: gh api'), { stdout: '', stderr, status: 1, pid: 12345 });
    const h = makeHarness(index + 10, err);
    await assert.rejects(h.call(), thrown => thrown === err, `ambiguous failure must rethrow (${stderr})`);
    assert.equal(h.getRefused(), 0, `onRefused must not run on ambiguous failure (${stderr})`);
    assert.deepEqual(readJson(h.callsFile), { calls: [], pending: { head } }, `pending must remain on ambiguous failure (${stderr})`);
    await assert.rejects(h.call(), /Greptile call awaiting read-back/, `retry must block without read-back (${stderr})`);
    assert.equal(h.getPostAttempts(), 1, 'second call must not POST while pending awaits read-back');
  }
});

test('MONO-1125: ready + ship reads one fresh full snapshot, catches late CHANGES_REQUESTED and null rollup, guards ready_for_review and preflight base', async () => {
  const baseOid = '9'.repeat(40);
  const movedHead = '8'.repeat(40);
  const movedBaseOid = '7'.repeat(40);
  const greenCheck = { __typename: 'CheckRun', name: 'validate/validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:01:00Z', checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } }, head };
  const queuedReadyCheck = { __typename: 'CheckRun', name: 'deploy-preview', status: 'QUEUED', conclusion: null, startedAt: '2026-12-23T10:02:00Z', completedAt: null, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } }, head };
  const baseSnap = (overrides = {}) => ({
    head, headRefOid: head, headRefName: 'owner/MONO-1125', title: 'MONO-1125 test', state: 'OPEN', isDraft: false,
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', baseRefName: 'main', baseRefOid: baseOid,
    updatedAt: '2026-12-23T10:01:00Z', viewer: 'owner', requiredChecks: ['validate/validate'],
    checks: [greenCheck], threads: [], reviews: [], botComments: [], rules: { available: true, reason: null },
    ...overrides,
  });

  // 1. Clean draft exit reads one full snapshot and returns ship: green with prReport.
  let fullReads = 0;
  const g1 = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap({ isDraft: true, mergeStateStatus: 'DRAFT' }), wasDraft: true, deferred: [] },
    { readSnapshot: () => { fullReads += 1; return baseSnap(); } },
  );
  assert.equal(fullReads, 1);
  assert.equal(g1.ship, 'green');
  assert.equal(g1.prReport.pr, 820);
  assert.equal(g1.prReport.head, head);
  assert.equal(g1.prReport.checks.passed, 1);

  // 2. Regression #1: CHANGES_REQUESTED arriving between pre-ready read and post-ready snapshot fails Ship.
  const lateChangesRequested = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap({ isDraft: true, mergeStateStatus: 'DRAFT', reviews: [] }), wasDraft: true, deferred: [] },
    { readSnapshot: () => baseSnap({ reviews: [{ id: 1, state: 'CHANGES_REQUESTED', user: { login: 'reviewer' }, submitted_at: '2026-12-23T10:02:00Z' }] }) },
  );
  assert.equal(lateChangesRequested.ship, 'fail');
  assert.match(lateChangesRequested.shipReason, /outstanding changes requested by reviewer/);

  // 3. Regression #2: repeat ready on open PR with empty checks (statusCheckRollup: null) returns pending, never reusing stale green checks.
  const nullRollup = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap({ checks: [greenCheck] }), wasDraft: false },
    { readSnapshot: () => baseSnap({ checks: [] }) },
  );
  assert.equal(nullRollup.ship, 'pending');
  assert.match(nullRollup.shipReason, /checks not created on head/);

  // 4. ready_for_review deferred / DRAFT / newly queued checks stay pending.
  const p1 = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap({ isDraft: true, mergeStateStatus: 'DRAFT' }), wasDraft: true, deferred: ['ready-only-ci'] },
    { readSnapshot: () => baseSnap() },
  );
  assert.equal(p1.ship, 'pending');
  assert.match(p1.shipReason, /ready_for_review.*ready-only-ci/);

  const p2 = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap({ isDraft: true, mergeStateStatus: 'DRAFT' }), wasDraft: true, deferred: [] },
    { readSnapshot: () => baseSnap({ mergeStateStatus: 'BLOCKED', checks: [greenCheck, queuedReadyCheck] }) },
  );
  assert.equal(p2.ship, 'pending');
  assert.match(p2.shipReason, /deploy-preview pending/);

  // 5. Preflight proof is reused only when head and base match; moved head or moved base drops cached proof.
  const seenProofs = [];
  const fakeProof = { receipt: { path: '/tmp/r.json', digest: 'd' } };
  await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap(), proof: fakeProof },
    {
      readSnapshot: () => baseSnap(),
      shipGateResult: async (_req, io) => { seenProofs.push(io.proof); return { line: 'ok', prReport: { pr: 820 } }; },
    },
  );
  await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap(), proof: fakeProof },
    {
      readSnapshot: () => baseSnap({ baseRefOid: movedBaseOid }),
      shipGateResult: async (_req, io) => { seenProofs.push(io.proof); return { line: 'ok', prReport: { pr: 820 } }; },
    },
  );
  assert.equal(seenProofs[0], fakeProof, 'same head and base reuses preflight proof');
  assert.equal(seenProofs[1], null, 'changed baseRefOid must re-verify preflight');

  const moved = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap() },
    { readSnapshot: () => baseSnap({ head: movedHead, headRefOid: movedHead }) },
  );
  assert.equal(moved.ship, 'fail');
  assert.match(moved.shipReason, /PR head moved/);

  // 6. gate.mjs ship returns structured prReport directly.
  const gateRes = await shipGateResult({ repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125' }, { snapshot: baseSnap() });
  assert.match(gateRes.line, /PR darkdepot\/mono#820 ready on/);
  assert.equal(gateRes.prReport.pr, 820);
  assert.equal(gateRes.prReport.checks.passed, 1);
});
