import './test-fixtures/decision-home.mjs';
import { atomicJson, digest, readJson, runtimePackRoot } from './runtime.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { SHIP_MARKER, scanBlob, unpushedSecrets, checkSecrets, pushesTo, checksLine, composeBody, authorPart, draftBody, bodyAuthor, prLanguage, prTitle, productRoot, collectRemarks, readyBlockers, mentionNeeded, requestRemark, requiredReadyState, checkReadyChecks, leaveDraft, evaluateReadyShip, matchesThreadReply, remarkDigest } from './ship-pr.mjs';
import { evaluateShip, directShipGateResult } from './pr-checks.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';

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

test('draft body carries the result title and the task link without hidden Ship markers', () => {
  const body = draftBody({ issue: 'MONO-1', issueUrl: 'https://linear.app/x/issue/MONO-1', title: 'Задачи запускаются без ошибок' });
  assert.doesNotMatch(body, /<!-- mono:ship/);
  assert.match(body, /^Задачи запускаются без ошибок\n\nЗадача: \[MONO-1\]\(https:\/\/linear\.app\/x\/issue\/MONO-1\)\n$/);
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
  assert.doesNotMatch(remarks[0].body, /Fixed in abc/, 'Ship\'s own reply is not part of the remark');
  assert.equal(remarks[0].title, '**Gate lets stale work through**');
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

const author = (extra = '') => `Ship пишет описание для людей.\n\n## Что изменилось\n\n- описание на русском\n\n## Зачем\n\nТак его читают.\n\n## Как проверить\n\n1. Открой PR, увидишь разделы.${extra}\n\nЗадача: [MONO-324](https://linear.app/example/issue/MONO-324)`;
const passedCheck = (name, conclusion = 'SUCCESS', at = head) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, head: at });
test('the «Проверки» line names only finished successful checks as passed', () => {
  const checks = [passedCheck('validate'), passedCheck('docs', 'SKIPPED'), passedCheck('codeql', 'NEUTRAL'), passedCheck('lint', 'FAILURE'),
    { __typename: 'CheckRun', name: 'greptile', status: 'IN_PROGRESS', head }, passedCheck('old', 'SUCCESS', older), { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', head }];
  assert.equal(checksLine({ checks, head, deferred: ['живой прогон'] }),
    'Проверки: 2 из 7 прошли; пропущено: docs; нейтрально: codeql; упало: lint; идёт: greptile; перенесено: живой прогон');
  assert.equal(checksLine({ checks: [], head }), 'Проверки: 0 из 0 прошли');
});
test('description: clean author text without hidden markers, bot block kept, legacy markers still readable', () => {
  const line = checksLine({ checks: [passedCheck('validate')], head });
  const bot = '<!-- greptile_comment -->\n## Greptile Summary\nBot text\n<!-- /greptile_comment -->';
  const body = composeBody({ author: `${author()}\n\n${line}`, head, current: composeBody({ author: 'old', head: older }) + `\n\n${bot}` });
  assert.doesNotMatch(body, /<!-- mono:ship/);
  assert.ok(body.endsWith(`${bot}\n`));
  assert.doesNotMatch(body, /\bold\b/);
  assert.equal(authorPart(body), null, 'clean bodies carry no legacy marker wrapper');
  const legacy = composeBody({ author: 'new', head, current: `${SHIP_MARKER}\nold draft claim\n\n<!-- greptile_comment -->\nBot\n<!-- /greptile_comment -->` });
  assert.match(legacy, /<!-- greptile_comment -->\nBot/, 'a draft without the author block keeps the bot block');
  assert.doesNotMatch(legacy, /old draft claim/, 'old author text does not stay visible');
  assert.doesNotMatch(legacy, /<!-- mono:ship/, 'rewriting drops legacy markers');
  assert.equal(composeBody({ author: 'new', head, current: `${SHIP_MARKER}\n<!-- mono:ship body head=none -->\nunclosed` }), 'new\n', 'stray markers are dropped on rewrite');
  const commas = checksLine({ checks: [passedCheck('validate')], head, deferred: ['браузер, мобильный экран', 'живой прогон'] });
  assert.match(commas, /перенесено: браузер \/ мобильный экран, живой прогон$/);
  const source = fs.readFileSync(new URL('./ship-pr.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /bodyProblems|descriptionBlockers|description refused|descriptionFailures/, 'publication runs no description check and no description pass');
});
test('legacy Ship body markers remain readable by authorPart', () => {
  const publishedAt = '2026-11-15T10:00:00.000Z';
  const legacyMarked = `${SHIP_MARKER}\n<!-- mono:ship body head=${head} published=${publishedAt} -->\nsummary\n<!-- /mono:ship body -->\n`;
  assert.equal(authorPart(legacyMarked).head, head);
  assert.equal(authorPart(legacyMarked).publishedAt, publishedAt);
  assert.equal(authorPart(legacyMarked).text, 'summary');
  assert.equal(authorPart(legacyMarked).outside, '');
  assert.equal(authorPart(`<!-- mono:ship body head=${head} -->\nlegacy\n<!-- /mono:ship body -->`).publishedAt, null);
  const nested = legacyMarked.replace('<!-- /mono:ship body -->', '<!-- /mono:ship body -->\nhidden claim\n<!-- /mono:ship body -->');
  assert.equal(authorPart(nested), null, 'repeated markers leave no trusted author part');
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
  const withIssueRu = bodyAuthor({ text: 'Напоминание.\n\nЗадача: [PLANT-57](https://linear.app/example/issue/PLANT-57)', checks, head, issue: 'PLANT-57', language: 'ru' });
  assert.equal(withIssueRu.author, 'Напоминание.\n\nЗадача: [PLANT-57](https://linear.app/example/issue/PLANT-57)\n\nПроверки: 1 из 2 прошли; упало: lint', 'do not duplicate Задача: KEY when already present');
  const withIssueEn = bodyAuthor({ text: 'Reminder.\n\nIssue: [PLANT-57](https://linear.app/example/issue/PLANT-57)', checks, head, issue: 'PLANT-57', language: 'en' });
  assert.equal(withIssueEn.author, 'Reminder.\n\nIssue: [PLANT-57](https://linear.app/example/issue/PLANT-57)\n\nChecks: 1 of 2 passed; failed: lint', 'do not duplicate Issue: KEY when already present');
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
  const config = name !== has[0]
    ? { orchestration: { ship: { greptile: { mode: 'own', audience: 'internal', securityReview: 'declined' } } } }
    : mode === 'explicit-bot'
      ? { orchestration: { ship: { botChecks: ['Greptile Review'] } } }
      : mode
        ? { orchestration: { ship: { greptile: mode === 'none' ? { mode } : { mode, audience: 'internal', securityReview: 'declined' } } } }
        : {};
  send({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(config)).toString('base64') });
} else if (args.includes('repos/test/product/contents/.greptile/config.json?ref=' + base)) {
  console.error('gh: Not Found (HTTP 404)'); process.exit(1);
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
  const skipped = run('on-demand', 'decide', decision);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  const saved = JSON.parse(fs.readFileSync(comment, 'utf8'));
  assert.match(saved[0].body, new RegExp(head));
  assert.match(saved[0].body, /Причина: Только тексты/);
  assert.match(run('on-demand', 'decide', decision).stdout, /already published/);
  fs.unlinkSync(comment);
  // MONO-1519: unconfigured product (no greptile and no botChecks) does not call Greptile.
  const unconfigured = run('');
  assert.equal(unconfigured.status, 0, unconfigured.stdout + unconfigured.stderr);
  assert.deepEqual(JSON.parse(unconfigured.stdout), { mentioned: false });
  assert.equal(fs.existsSync(comment), false);
  // Greptile mode=own without botChecks calls @greptileai once per head.
  const ownRun = run('own');
  assert.equal(ownRun.status, 0, ownRun.stdout + ownRun.stderr);
  assert.match(JSON.parse(fs.readFileSync(comment, 'utf8'))[0].body, /@greptileai review /);
  assert.match(run('own').stdout, /already called/);
  assert.equal(JSON.parse(fs.readFileSync(comment, 'utf8')).length, 1);
  // Explicit botChecks: ["Greptile Review"] without greptile also calls @greptileai.
  fs.unlinkSync(comment);
  const explicitBot = run('explicit-bot');
  assert.equal(explicitBot.status, 0, explicitBot.stdout + explicitBot.stderr);
  assert.match(JSON.parse(fs.readFileSync(comment, 'utf8'))[0].body, /@greptileai review /);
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

test('a marked reply must publish the confirmed decision and rationale together', () => {
  const row = { decision: 'rejected', evidence: 'Already guarded.' };
  const reply = { body: [SHIP_MARKER, row.decision, row.evidence].join('\r\n') };
  assert.ok(matchesThreadReply(reply, row));
  assert.equal(matchesThreadReply(reply, { ...row, decision: 'deferred' }), false);
  assert.equal(matchesThreadReply(reply, { ...row, evidence: 'Another reason.' }), false);
  assert.equal(matchesThreadReply(undefined, row), false);
});

test('MONO-1125: ready + ship reads one fresh full snapshot, catches late CHANGES_REQUESTED and null rollup, and guards ready_for_review', async () => {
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

  const moved = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125', snapshot: baseSnap() },
    { readSnapshot: () => baseSnap({ head: movedHead, headRefOid: movedHead }) },
  );
  assert.equal(moved.ship, 'fail');
  assert.match(moved.shipReason, /PR head moved/);

  // 5. directShipGateResult returns structured prReport directly.
  const gateRes = await directShipGateResult({ repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1125' }, { snapshot: baseSnap() });
  assert.match(gateRes.line, /PR darkdepot\/mono#820 ready on/);
  assert.equal(gateRes.prReport.pr, 820);
  assert.equal(gateRes.prReport.checks.passed, 1);
});

test('MONO-1485 R1: P1 #3/#4/#6 and P2 #1/#2/#3 in pr-checks, ship-pr, and greptile-ship', async () => {
  const { evaluateShip, filterEnforcedRulesetChecks, latestChecksForHead, ShipPending } = await import('./pr-checks.mjs');
  const { publishGreptileDecision } = await import('./greptile-ship.mjs');

  const greenCi = { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-23T10:00:00Z', head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } };
  const baseSnap = (extra = {}) => ({
    head, headRefOid: head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    viewer: 'owner', requiredChecks: ['validate'], rules: { available: true, reason: null },
    checks: [greenCi], reviews: [], threads: [], botComments: [], ...extra,
  });

  // P1 #3a: new QUEUED check without timestamps supersedes older COMPLETED SUCCESS of same name.
  const queued = { __typename: 'CheckRun', name: 'validate', status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null, head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } };
  assert.equal(latestChecksForHead([greenCi, queued], head)[0].status, 'QUEUED');
  assert.throws(() => evaluateShip(baseSnap({ checks: [greenCi, queued] })), ShipPending);

  // P1 #3b: active ruleset check missing on head stays required even when mergeStateStatus is CLEAN; inactive rulesets are ignored.
  const activeRes = filterEnforcedRulesetChecks({
    rules: [
      { type: 'required_status_checks', ruleset_id: 1, parameters: { required_status_checks: [{ context: 'Verify' }] } },
      { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'EvalOnly' }] } },
    ],
    rulesetEnforcement: id => (id === 1 ? 'active' : 'evaluate'),
    pr: baseSnap(),
    final: baseSnap(),
    checks: [greenCi],
    head,
  });
  assert.deepEqual(activeRes.requiredChecks, ['Verify']);
  assert.deepEqual(activeRes.ignored.map(item => item.name), ['EvalOnly']);

  // P1 #4: evaluateShip without judgment refuses unresolved human-started thread and bot-started thread with human last word.
  const humanThread = { id: 'TH1', isResolved: false, comments: [{ id: 'C1', author: { login: 'reviewer' }, body: 'Please fix', publishedAt: '2026-12-23T10:01:00Z', pullRequestReview: { state: 'COMMENTED' } }] };
  assert.throws(() => evaluateShip(baseSnap({ threads: [humanThread] })), /unresolved thread TH1/);
  const botThenHuman = {
    id: 'TB1', isResolved: false,
    comments: [
      { id: 'B1', author: { login: 'greptile-apps[bot]' }, body: 'Nit', publishedAt: '2026-12-23T10:01:00Z', pullRequestReview: { state: 'COMMENTED' } },
      { id: 'H1', author: { login: 'reviewer' }, body: 'Actually this is a real bug', publishedAt: '2026-12-23T10:02:00Z', pullRequestReview: { state: 'COMMENTED' } },
    ],
  };
  assert.throws(() => evaluateShip(baseSnap({ threads: [botThenHuman] })), /unresolved thread TB1/);

  // P1 #6: publishGreptileDecision with action=call refuses draft PR before posting, and on non-draft posts decision + @greptileai call.
  const postedDraft = [];
  await assert.rejects(
    publishGreptileDecision({ repo: 'darkdepot/mono', number: 12, head, action: 'call', reason: 'Risky auth change' }, {
      json: (...args) => {
        if (args.includes('POST')) { postedDraft.push(args); return { id: 1, body: '' }; }
        if (args[1] === 'user') return { login: 'owner' };
        if (args.some(a => typeof a === 'string' && a.endsWith('/comments'))) return [[]];
        return { state: 'open', draft: true, head: { sha: head }, user: { login: 'owner' } };
      },
    }),
    /draft/i,
  );
  assert.equal(postedDraft.length, 0, 'draft PR must fail before posting decision');

  const postedBodies = [];
  const comments = [];
  const decided = await publishGreptileDecision({ repo: 'darkdepot/mono', number: 12, head, action: 'call', reason: 'Risky auth change' }, {
    json: (...args) => {
      if (args.includes('POST')) {
        const body = args.find(a => a.startsWith('body=')).slice('body='.length);
        const comment = { id: 100 + postedBodies.length, body, html_url: 'https://github.com/darkdepot/mono/pull/12#issuecomment-1', user: { login: 'owner' }, created_at: '2026-12-23T10:05:00Z' };
        postedBodies.push(body);
        comments.push(comment);
        return comment;
      }
      if (args[1] === 'user') return { login: 'owner' };
      if (args.some(a => typeof a === 'string' && a.endsWith('/comments'))) return [comments];
      return { state: 'open', draft: false, head: { sha: head }, user: { login: 'owner' } };
    },
  });
  assert.equal(decided.called, true);
  assert.equal(postedBodies.length, 2);
  assert.match(postedBodies[0], /mono:greptile decision/);
  assert.match(postedBodies[1], new RegExp(`@greptileai review ${head}`));

  // P2 #1: GitHub-required Greptile Review with app slug greptile-apps is not excluded in evaluateShip or requiredReadyState.
  const reqGreptileRun = { __typename: 'CheckRun', name: 'Greptile Review', status: 'COMPLETED', conclusion: 'FAILURE', head, checkSuite: { commit: { oid: head }, app: { slug: 'greptile-apps' } } };
  const reqGreptileSnap = baseSnap({ requiredChecks: ['validate', 'Greptile Review'], checks: [greenCi, reqGreptileRun] });
  assert.throws(() => evaluateShip(reqGreptileSnap, null, { shipBotMode: 'on-demand' }), /Greptile Review/);
  assert.deepEqual(requiredReadyState({ snapshot: reqGreptileSnap, head, policy: { shipBotMode: 'on-demand' } }).failed, ['Greptile Review']);

  // P2 #2: evaluateShip explicitly refuses isDraft: true even if mergeStateStatus is CLEAN.
  assert.throws(() => evaluateShip(baseSnap({ isDraft: true, mergeStateStatus: 'CLEAN' })), /draft/i);

  // P2 #3: resolved owner thread does not emit an owner remark or hold Ready.
  const resolvedOwner = { id: 'TO1', isResolved: true, comments: [{ id: 'CO1', author: { login: 'owner' }, body: 'Please rename', publishedAt: '2026-12-23T11:00:00Z' }] };
  const shipStart = [{ node_id: 'I0', body: `${SHIP_MARKER}\nDraft`, user: { login: 'owner' }, created_at: '2026-12-23T09:00:00Z' }];
  const ownerRemarks = collectRemarks({ snapshot: baseSnap({ threads: [resolvedOwner] }), issueComments: shipStart }).filter(r => r.source === 'owner');
  assert.deepEqual(ownerRemarks, []);
});

test('MONO-1485 P3: evaluateShip refuses own PENDING review, missing required checks, and UNKNOWN mergeability', async () => {
  const { evaluateShip, ShipPending } = await import('./pr-checks.mjs');
  const greenCi = { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-23T10:00:00Z', head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } };
  const baseSnap = (extra = {}) => ({
    head, headRefOid: head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    viewer: 'owner', requiredChecks: ['validate'], rules: { available: true, reason: null },
    checks: [greenCi], reviews: [], threads: [], botComments: [], ...extra,
  });

  // 1. Unpublished own PENDING review is a terminal refusal.
  assert.throws(
    () => evaluateShip(baseSnap({ reviews: [{ id: 1, state: 'PENDING', user: { login: 'owner' } }] })),
    /unpublished own PENDING review/,
  );

  // 2. Missing required check raises ShipPending (and never passes).
  assert.throws(
    () => evaluateShip(baseSnap({ requiredChecks: ['validate', 'delayed-required-check'] })),
    err => err instanceof ShipPending && /required check delayed-required-check absent or pending/.test(err.message),
  );
  assert.throws(
    () => evaluateShip(baseSnap({ requiredChecks: ['validate'], checks: [{ ...greenCi, conclusion: 'FAILURE' }] }), null, { nonBlockingChecks: [{ name: 'validate', reason: 'override attempt' }] }),
    /required check validate not successful/,
  );

  // 3. UNKNOWN mergeability or UNKNOWN mergeStateStatus always raises ShipPending.
  for (const unknown of [
    { mergeable: 'UNKNOWN' },
    { mergeStateStatus: 'UNKNOWN' },
    { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
  ]) {
    assert.throws(() => evaluateShip(baseSnap(unknown)), ShipPending, JSON.stringify(unknown));
  }
});

test('MONO-1485 P3: readShipSnapshot selects active ruleset checks, ignores evaluate/disabled rulesets, and handles 403/404 vs 500', async t => {
  const { readShipSnapshot, evaluateShip, ShipPending } = await import('./pr-checks.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-p3-rulesets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scenarioFile = path.join(dir, 'scenario.json');
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
const args = process.argv.slice(2);
const send = v => { process.stdout.write(JSON.stringify(v) + '\\n'); process.exit(0); };
const fail = (status, msg) => { process.stdout.write(JSON.stringify({ status: String(status), message: msg }) + '\\n'); process.stderr.write('gh: ' + msg + ' (HTTP ' + status + ')\\n'); process.exit(1); };
const query = args.find(a => a.startsWith('query=')) || '';
if (args.includes('user')) send({ login: 'owner' });
if (args.includes('--slurp')) send([[]]);
const rulesetArg = args.find(a => /\\/rulesets\\/\\d+$/.test(a));
if (rulesetArg) {
  const id = rulesetArg.split('/').at(-1);
  const entry = (s.rulesets || {})[id];
  if (!entry) fail(404, 'Not Found');
  if (entry.status) fail(entry.status, 'ruleset error');
  send(entry);
}
if (args.some(a => a.includes('/rules/branches/'))) send(s.rules || []);
if (query.includes('statusCheckRollup')) send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: { contexts: { nodes: s.checks || [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
send({ data: { repository: { pullRequest: s.pr } } });
`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const basePr = (overrides = {}) => ({
    headRefOid: head, createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:01:00Z', state: 'OPEN', isDraft: false,
    author: { login: 'owner' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    baseRefName: 'main', baseRefOid: 'b'.repeat(40), baseRef: { branchProtectionRule: null }, ...overrides,
  });
  const rules = [{ type: 'required_status_checks', ruleset_id: 19, parameters: { required_status_checks: [{ context: 'Verify' }] } }];
  const checks = [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-23T00:01:00Z', checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } }];

  // 1. Inactive rulesets (evaluate / disabled) are ignored even when BLOCKED.
  for (const enforcement of ['evaluate', 'disabled']) {
    fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr({ mergeStateStatus: 'BLOCKED' }), rules, rulesets: { 19: { id: 19, enforcement } }, checks }));
    const snap = readShipSnapshot('owner/repo', 42);
    assert.deepEqual(snap.requiredChecks, [], enforcement);
    assert.ok(snap.rules.unenforcedChecks.every(item => item.reason.includes(enforcement)));
  }

  // 2. Active ruleset keeps missing check required even when mergeStateStatus is CLEAN.
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules, rulesets: { 19: { id: 19, enforcement: 'active' } }, checks }));
  const activeSnap = readShipSnapshot('owner/repo', 42);
  assert.deepEqual(activeSnap.requiredChecks, ['Verify']);
  assert.throws(() => evaluateShip(activeSnap), ShipPending);

  // 3. Mixed evaluate + active naming the same check keeps it required and excludes it from unenforcedChecks.
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr({ mergeStateStatus: 'BLOCKED' }),
    rules: [
      { type: 'required_status_checks', ruleset_id: 1, parameters: { required_status_checks: [{ context: 'Verify' }] } },
      { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'Verify' }] } },
    ],
    rulesets: { 1: { id: 1, enforcement: 'evaluate' }, 2: { id: 2, enforcement: 'active' } },
    checks,
  }));
  const mixedSnap = readShipSnapshot('owner/repo', 42);
  assert.deepEqual(mixedSnap.requiredChecks, ['Verify']);
  assert.equal(mixedSnap.rules.unenforcedChecks, undefined);

  // 4. Ruleset metadata 403/404 fails closed (keeps check required); 500 throws retryable ShipPending.
  for (const status of [403, 404]) {
    fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules, rulesets: { 19: { status } }, checks }));
    assert.deepEqual(readShipSnapshot('owner/repo', 42).requiredChecks, ['Verify'], `HTTP ${status}`);
  }
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules, rulesets: { 19: { status: 500 } }, checks }));
  assert.throws(() => readShipSnapshot('owner/repo', 42), err => err instanceof ShipPending && /HTTP 500/.test(err.message));
});

test('MONO-1485 R2: P1 #1/#6/#7 and P2 #8/#10 schema validation, incomplete responses, reruns, app identity, and empty-checks repos', async t => {
  const { readShipSnapshot, evaluateShip, filterEnforcedRulesetChecks, latestChecksForHead, ShipPending } = await import('./pr-checks.mjs');
  const { assertValidGithubGraphql } = await import('./test-fixtures/graphql-schema.mjs');

  // P1 #1: GraphQL query in readShipSnapshot must pass real GitHub schema validation (no CheckRun.createdAt).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r2-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scenarioFile = path.join(dir, 'scenario.json');
  const schemaModule = new URL('./test-fixtures/graphql-schema.mjs', import.meta.url).href;
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
(async () => {
  const fs = require('node:fs');
  const { assertValidGithubGraphql } = await import(${JSON.stringify(schemaModule)});
  const s = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
  const args = process.argv.slice(2);
  const send = v => { process.stdout.write(JSON.stringify(v) + '\\n'); process.exit(0); };
  const fail = (status, msg) => { process.stdout.write(JSON.stringify({ status: String(status), message: msg }) + '\\n'); process.stderr.write('gh: ' + msg + ' (HTTP ' + status + ')\\n'); process.exit(1); };
  const query = args.find(a => a.startsWith('query=')) || '';
  if (query) {
    try { assertValidGithubGraphql(query.slice('query='.length)); }
    catch (err) { process.stdout.write(JSON.stringify({ errors: [{ message: err.message }] }) + '\\n'); process.stderr.write(err.message + '\\n'); process.exit(1); }
  }
  if (args.includes('user')) send({ login: 'owner' });
  if (args.includes('--slurp')) send([[]]);
  if (args.some(a => a.includes('/rules/branches/'))) {
    if (s.rulesStatus) fail(s.rulesStatus, 'rules unavailable');
    send(s.rules || []);
  }
  if (query.includes('statusCheckRollup')) {
    if (Object.hasOwn(s, 'object')) send({ data: { repository: { object: s.object } } });
    send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: Object.hasOwn(s, 'rollup') ? s.rollup : { contexts: { nodes: s.checks || [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
  }
  if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  send({ data: { repository: { pullRequest: s.pr } } });
})();
`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const basePr = (overrides = {}) => ({
    headRefOid: head, createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:01:00Z', state: 'OPEN', isDraft: false,
    author: { login: 'owner' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    baseRefName: 'main', baseRefOid: 'b'.repeat(40), baseRef: { branchProtectionRule: null }, ...overrides,
  });

  // P1 #1 + P1 #6: valid schema read + honest statusCheckRollup: null + incomplete responses refused.
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules: [], rollup: null }));
  const emptySnap = readShipSnapshot('owner/repo', 1);
  assert.deepEqual(emptySnap.checks, []);
  // P2 #10: readable empty rules with honest empty checks passes evaluateShip too.
  assert.equal(evaluateShip(emptySnap), 'all ship conditions satisfied');

  // P1 #6: object: null and statusCheckRollup: {} (missing contexts) throw ShipPending.
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules: [], object: null }));
  assert.throws(() => readShipSnapshot('owner/repo', 1), err => err instanceof ShipPending && /incomplete|object/i.test(err.message));
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rules: [], rollup: {} }));
  assert.throws(() => readShipSnapshot('owner/repo', 1), err => err instanceof ShipPending && /incomplete|contexts/i.test(err.message));

  // P2 #10: closed rules (403) + no checks stops evaluateShip with actionable message.
  fs.writeFileSync(scenarioFile, JSON.stringify({ pr: basePr(), rulesStatus: 403, rollup: null }));
  const closedSnap = readShipSnapshot('owner/repo', 1);
  assert.throws(() => evaluateShip(closedSnap), /добавь проверку или влей в GitHub вручную/i);

  // P1 #7: reruns wait on ANY unfinished run (even with older startedAt), and among completed runs pick latest startedAt then databaseId.
  const mkRun = (extra) => ({
    __typename: 'CheckRun', name: 'validate', head,
    checkSuite: { commit: { oid: head }, app: { slug: 'github-actions', databaseId: 15368 } },
    ...extra,
  });
  // Unfinished run with older startedAt still wins over completed run.
  const olderInProgress = mkRun({ status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-23T10:00:00Z', completedAt: null, databaseId: 10 });
  const newerSuccess = mkRun({ status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:01:00Z', completedAt: '2026-12-23T10:02:00Z', databaseId: 11 });
  assert.equal(latestChecksForHead([newerSuccess, olderInProgress], head)[0].status, 'IN_PROGRESS');

  // Among completed runs, latest startedAt wins even if the older run completed later.
  const earlierStartLateFinish = mkRun({ status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:10:00Z', databaseId: 20 });
  const laterStartFastFinish = mkRun({ status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:02:00Z', completedAt: '2026-12-23T10:03:00Z', databaseId: 21 });
  assert.equal(latestChecksForHead([laterStartFastFinish, earlierStartLateFinish], head)[0].conclusion, 'SUCCESS');

  // Tie on startedAt breaks by higher databaseId regardless of array order.
  const tieLower = mkRun({ status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:02:00Z', databaseId: 500 });
  const tieHigher = mkRun({ status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:02:00Z', databaseId: 501 });
  assert.equal(latestChecksForHead([tieHigher, tieLower], head)[0].databaseId, 501);
  assert.equal(latestChecksForHead([tieLower, tieHigher], head)[0].databaseId, 501);

  // P2 #8: required check app identity preserved across rulesets and branchProtectionRule.
  const filtered = filterEnforcedRulesetChecks({
    rules: [{ type: 'required_status_checks', enforcement: 'active', parameters: { required_status_checks: [{ context: 'validate', integration_id: 15368 }] } }],
  });
  assert.deepEqual(filtered.requiredCheckSpecs, [{ context: 'validate', appId: 15368, appSlug: null }]);
  const spoofedSnap = {
    ...emptySnap,
    requiredChecks: ['validate'],
    requiredCheckSpecs: [{ context: 'validate', appId: 15368, appSlug: null }],
    checks: [mkRun({ status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:01:00Z', databaseId: 30, checkSuite: { commit: { oid: head }, app: { slug: 'other-app', databaseId: 99999 } } })],
  };
  assert.throws(() => evaluateShip(spoofedSnap), ShipPending);
  assert.throws(() => assertValidGithubGraphql('{ repository { object { ... on Commit { statusCheckRollup { contexts { nodes { ... on CheckRun { createdAt } } } } } } } }'), /CheckRun/);
});

test('MONO-1508: ship-pr.mjs ready does not refuse ordinary PR comments after an old mono:ship marker', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-ready-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const callsFile = path.join(dir, 'gh-calls.json');
  fs.writeFileSync(callsFile, '[]');
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const calls = JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8'));
calls.push(args);
fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
const send = value => { process.stdout.write(JSON.stringify(value) + '\\n'); process.exit(0); };
if (args[0] === 'pr' && args[1] === 'ready') process.exit(0);
const query = args.find(a => a.startsWith('query=')) || '';
if (args.includes('user')) send({ login: 'owner' });
if (args.some(a => a.includes('/issues/12/comments'))) send([
  { id: 1, node_id: 'I1', body: '<!-- mono:ship -->\\nOld publication', user: { login: 'owner' }, created_at: '2026-12-23T09:00:00Z' },
  { id: 2, node_id: 'I2', body: 'Ordinary harmless comment after marker', user: { login: 'owner' }, created_at: '2026-12-23T10:00:00Z' },
]);
if (args.some(a => a.includes('/pulls/12/comments'))) send([]);
if (args.some(a => a.includes('/pulls/12/reviews'))) send([]);
if (args.some(a => a.includes('/pulls/12'))) send({
  number: 12, state: 'open', draft: true, head: { sha: ${JSON.stringify(head)}, ref: 'feature/MONO-1508' },
  title: 'MONO-1508 test', html_url: 'https://github.com/owner/repo/pull/12',
  body: '<!-- mono:ship -->\\nOld body', user: { login: 'owner' }, created_at: '2026-12-23T08:00:00Z',
});
if (args.some(a => a.includes('/rules/branches/'))) send([]);
if (query.includes('statusCheckRollup')) {
  send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: { contexts: { nodes: [{
    __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS',
    startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:01:00Z', databaseId: 1,
    checkSuite: { commit: { oid: ${JSON.stringify(head)} }, app: { slug: 'github-actions', databaseId: 15368 } },
  }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
}
if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
const isAfterReady = calls.some(c => c[0] === 'pr' && c[1] === 'ready');
send({ data: { repository: { pullRequest: {
  headRefOid: ${JSON.stringify(head)}, headRefName: 'feature/MONO-1508', title: 'MONO-1508 test',
  createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T10:01:00Z',
  state: 'OPEN', isDraft: !isAfterReady, author: { login: 'owner' },
  mergeStateStatus: isAfterReady ? 'CLEAN' : 'DRAFT', mergeable: 'MERGEABLE',
  baseRefName: 'main', baseRefOid: 'b'.repeat(40), baseRef: { branchProtectionRule: null },
} } } });
`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [
    path.resolve('scripts/ship-pr.mjs'), 'ready', '--repo', 'owner/repo', '--pr', '12', '--head', head,
  ], { env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(run.status, 0, `expected ready to succeed past ordinary comments: ${run.stderr}\n${run.stdout}`);
  const calls = JSON.parse(fs.readFileSync(callsFile, 'utf8'));
  assert.ok(calls.some(c => c[0] === 'pr' && c[1] === 'ready' && c[2] === '12'), 'gh pr ready must be invoked');
});

test('MONO-1517: ship-pr ready and evaluateShip name check states or GitHub merge state on non-clean merge state', async t => {
  const greenCi = {
    __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS',
    completedAt: '2026-12-23T10:00:00Z', head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } },
  };
  const baseSnap = (extra = {}) => ({
    head, headRefOid: head, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    viewer: 'owner', requiredChecks: ['validate'], rules: { available: true, reason: null },
    checks: [greenCi], reviews: [], threads: [], botComments: [], ...extra,
  });

  // 1. All checks green, GitHub holds PR as BLOCKED -> names BLOCKED.
  const blocked = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1517', snapshot: baseSnap() },
    { readSnapshot: () => baseSnap({ mergeStateStatus: 'BLOCKED' }) },
  );
  assert.equal(blocked.ship, 'fail');
  assert.match(blocked.shipReason, /merge state is not clean/);
  assert.match(blocked.shipReason, /BLOCKED/);

  // 2. BEHIND with pending required check -> names check as «ещё идёт» and GitHub state BEHIND.
  const pendingCheck = {
    __typename: 'CheckRun', name: 'Verify', status: 'IN_PROGRESS', conclusion: null,
    head, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } },
  };
  const behindPending = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1517', snapshot: baseSnap() },
    { readSnapshot: () => baseSnap({ mergeStateStatus: 'BEHIND', requiredChecks: ['validate', 'Verify'], checks: [greenCi, pendingCheck] }) },
  );
  assert.equal(behindPending.ship, 'fail');
  assert.match(behindPending.shipReason, /merge state is not clean/);
  assert.match(behindPending.shipReason, /Verify/);
  assert.match(behindPending.shipReason, /ещё идёт/);
  assert.match(behindPending.shipReason, /BEHIND/);

  // 3. DIRTY with missing required check -> names check as «не запускалась» and GitHub state DIRTY.
  const dirtyMissing = await evaluateReadyShip(
    { repo: 'darkdepot/mono', number: 820, head, issue: 'MONO-1517', snapshot: baseSnap() },
    { readSnapshot: () => baseSnap({ mergeStateStatus: 'DIRTY', requiredChecks: ['validate', 'required-e2e'], checks: [greenCi] }) },
  );
  assert.equal(dirtyMissing.ship, 'fail');
  assert.match(dirtyMissing.shipReason, /merge state is not clean/);
  assert.match(dirtyMissing.shipReason, /required-e2e/);
  assert.match(dirtyMissing.shipReason, /не запускалась/);
  assert.match(dirtyMissing.shipReason, /DIRTY/);

  // 4. CONFLICTING with green checks -> names CONFLICTING; UNSTABLE without optional failure -> names UNSTABLE.
  assert.throws(
    () => evaluateShip(baseSnap({ mergeable: 'CONFLICTING', mergeStateStatus: 'CLEAN' })),
    /merge state is not clean.*CONFLICTING/,
  );
  assert.throws(
    () => evaluateShip(baseSnap({ mergeStateStatus: 'UNSTABLE' })),
    /merge state is not clean.*UNSTABLE/,
  );

  // 5. Real CLI `ship-pr.mjs ready` with green checks and GitHub BLOCKED reports BLOCKED in shipReason.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-ready-blocked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const send = value => { process.stdout.write(JSON.stringify(value) + '\\n'); process.exit(0); };
if (args[0] === 'pr' && args[1] === 'ready') process.exit(0);
const query = args.find(a => a.startsWith('query=')) || '';
if (args.includes('user')) send({ login: 'owner' });
if (args.some(a => a.includes('/issues/12/comments'))) send([]);
if (args.some(a => a.includes('/pulls/12/comments'))) send([]);
if (args.some(a => a.includes('/pulls/12/reviews'))) send([]);
if (args.some(a => a.includes('/pulls/12'))) send({
  number: 12, state: 'open', draft: false, head: { sha: ${JSON.stringify(head)}, ref: 'sasha/mono-1517' },
  title: 'MONO-1517 test', html_url: 'https://github.com/owner/repo/pull/12',
  body: '', user: { login: 'owner' }, created_at: '2026-12-23T08:00:00Z',
});
if (args.some(a => a.includes('/rules/branches/'))) send([{
  type: 'required_status_checks', enforcement: 'active',
  parameters: { required_status_checks: [{ context: 'validate' }] },
}]);
if (query.includes('statusCheckRollup')) {
  send({ data: { repository: { object: { committedDate: '2026-12-23T00:00:00Z', statusCheckRollup: { contexts: { nodes: [{
    __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS',
    startedAt: '2026-12-23T10:00:00Z', completedAt: '2026-12-23T10:01:00Z', databaseId: 1,
    checkSuite: { commit: { oid: ${JSON.stringify(head)} }, app: { slug: 'github-actions', databaseId: 15368 } },
  }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
}
if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
send({ data: { repository: { pullRequest: {
  headRefOid: ${JSON.stringify(head)}, headRefName: 'sasha/mono-1517', title: 'MONO-1517 test',
  createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T10:01:00Z',
  state: 'OPEN', isDraft: false, author: { login: 'owner' },
  mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE',
  baseRefName: 'main', baseRefOid: 'b'.repeat(40), baseRef: { branchProtectionRule: null },
} } } });
`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [
    path.resolve('scripts/ship-pr.mjs'), 'ready', '--repo', 'owner/repo', '--pr', '12', '--head', head,
  ], { env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ship, 'fail');
  assert.match(out.shipReason, /merge state is not clean/);
  assert.match(out.shipReason, /BLOCKED/);
});
