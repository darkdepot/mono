import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, main, swearWord, humanLines } from './prose-check.mjs';

// Harsh words never appear in this file: each is stored one code point up and decoded here.
const unmask = s => [...s].map(c => String.fromCodePoint(c.codePointAt(0) - 1)).join('');
const SWEAR = { stem: unmask('цфк'), prefixed: unmask('обцфк'), past: unmask('ибжвбм'), short: unmask('вмѐ'), english: unmask('gvdl') };
const rules = (text, options) => check(text, options).map(h => h.rule);
const script = new URL('./prose-check.mjs', import.meta.url).pathname;

test('opening: a hash, a PR number, a code, a path, a fence or a link in the notification preview', () => {
  for (const opening of ['Влито в 3f2a1c9: напоминания теперь приходят один раз.', 'Влито (PR 57). Напоминания приходят один раз.',
    'Изменены R7 и AE2, напоминания приходят один раз.', 'Правка в `push/dedupe.ts` убрала повтор.', '```text\nmono-tech: approved\n```',
    'https://example.com/plant/1 готово', 'mono-idea: approved project=<id>']) {
    assert.ok(rules(opening).includes('opening'), opening);
  }
  assert.ok(!rules('Влито: двойные напоминания пропали. От владельца ничего.\n\n>>> **Для агента**\nВлито (PR 57), 3f2a1c9.\n>>>').includes('opening'));
  assert.ok(!rules('# Коротко\n\nОтправка пропускает повтор напоминания.', { kind: 'issue' }).includes('opening'), 'a heading is not the preview');
});

test('the script always exits 0, also on a bad file and an unknown kind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prose-check-'));
  const file = path.join(dir, 'comment.md');
  fs.writeFileSync(file, '9f8e7d6c5b4a: готово\n');
  const run = spawnSync(process.execPath, [script, '--file', file], { encoding: 'utf8' });
  assert.equal(run.status, 0); assert.match(run.stdout, /хэш/);
  for (const args of [['--file', path.join(dir, 'missing.md')], ['--kind', 'poem', '--file', file]]) {
    assert.equal(spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' }).status, 0, args.join(' '));
  }
  const stdin = spawnSync(process.execPath, [script, '--json'], { input: 'Готово, от владельца ничего.', encoding: 'utf8' });
  assert.equal(stdin.status, 0); assert.deepEqual(JSON.parse(stdin.stdout).hints, []);
  const out = []; assert.equal(main(['--file', file], { log: line => out.push(line) }), 0); assert.match(out.join('\n'), /строка 1/);
});

test('long sentences: over 30 words per sentence, a line break ends a sentence', () => {
  const long = Array.from({ length: 31 }, (_, i) => `слово${i}`).join(' ') + '.';
  assert.deepEqual(check(`Коротко.\n${long}`).filter(h => h.rule === 'long-sentence').map(h => h.line), [2]);
  const lines = Array.from({ length: 3 }, () => Array.from({ length: 20 }, () => 'слово').join(' ')).join('\n');
  assert.ok(!rules(lines).includes('long-sentence'), 'separate lines are separate sentences');
  assert.ok(!rules('Модель gpt-6.2-astra на версии 2026-12-02T00:39:37.412Z проверила 0.60.0.').includes('long-sentence'));
});

test('codes, hashes and paths in the human part; the agent block, fences and anchors are skipped', () => {
  const hint = check('Итог готов.\nПокрывает требования R1–R3 и проверено на e70d53e9, файл scripts/gate.mjs.').find(h => h.rule === 'service-marks');
  assert.match(hint.message, /R1–R3/); assert.match(hint.message, /e70d53e9/); assert.match(hint.message, /scripts\/gate\.mjs/);
  const clean = 'Решение покрывает требования и примеры приёмки PRD (R1–R3, AE1–AE2).\nОткуда: Ф1–Ф4.\n\n>>> **Для агента**\nR1, 3f2a1c9, scripts/gate.mjs\n>>>\n```text\nmono-tech: approved spec=e70d53e9\n```';
  assert.ok(!rules(clean).includes('service-marks'));
  assert.ok(!rules('- R2. Напоминание приходит один раз.', { kind: 'document' }).includes('service-marks'), 'a document anchor');
  assert.ok(rules('- R2. Напоминание приходит один раз.', { kind: 'update' }).includes('service-marks'), 'an update has no anchors');
  assert.ok(!rules('Сумма 1 250 000, версия 0.60.0, слова cafe и added, дата 03.12.2026.').includes('service-marks'));
  assert.ok(!rules('<details>\n<summary>Техника</summary>\n\nscripts/gate.mjs, 3f2a1c9\n</details>\nГотово.', { kind: 'pr' }).includes('service-marks'));
});

test('empty sections and «Не относится» sections', () => {
  assert.deepEqual(check('# Коротко\n\nТекст.\n\n# Шаги воспроизведения\n\n# Что не входит\n\nНе относится.', { kind: 'issue' })
    .filter(h => h.rule === 'empty-section').map(h => h.line), [5, 7]);
  assert.ok(!rules('# Раздел\n\n## Подраздел\n\nТекст.\n\n# Машинное\n\n```text\nmono-x: y\n```').includes('empty-section'));
});

test('harsh speech: a standalone swear word, not a stem inside an ordinary word (masked х**)', () => {
  for (const word of Object.values(SWEAR)) assert.ok(swearWord(word), `masked ${word[0]}**`);
  for (const word of ['употреблять', 'хлебать', 'рубля', 'сукно', 'бляха', 'колебать', 'оскорблять', 'требуют', 'служебную', 'хулиган', 'херес', 'небо', 'ребята'])
    assert.equal(swearWord(word), false, word);
  const harsh = check(`Готово.\nНу ${SWEAR.stem}, опять сломалось.`).find(h => h.rule === 'harsh');
  assert.equal(harsh.line, 2); assert.match(harsh.message, /мат/);
  for (const word of Object.values(SWEAR)) assert.ok(!harsh.message.toLowerCase().includes(word), 'the hint never repeats the harsh word');
  assert.ok(!rules('Служебную запись требуют употреблять без рубля.').includes('harsh'));
});

test('harsh speech: two capitals words, «!!», «??» and a verbatim owner quote; abbreviations and names stay quiet', () => {
  for (const text of ['ДА ДЕЛАЙТЕ уже это.', 'STOP DOING this.', 'Готово!!', 'Почему так??', 'Владелец: ответил «да, запускай»']) {
    const hint = check(text).find(h => h.rule === 'harsh');
    assert.ok(hint, text);
  }
  const quote = check('Владелец: ответил «да, запускай»').find(h => h.rule === 'harsh');
  assert.doesNotMatch(quote.message, /запускай/);
  // From the run on Linear comments: an identifier with an underscore beside a file name (masked as a synthetic name).
  for (const text of ['UPGRADING 0.58.0 соответствует дереву (RETRY_LIMIT 2).', 'PR и CI зелёные, QA MCP API на месте.', 'ЖКХ НДС ИНН в отчёте.',
    'README HANDBOOK CHANGELOG обновлены.', 'Решение владельца: согласен, делаем.', 'Код `a ?? b` в строке.\n```\nx!!\n```'])
    assert.ok(!rules(text).includes('harsh'), text);
});

test('officialese is one signal per text, from three turns', () => {
  assert.ok(rules('Данный модуль является частью и осуществляет отправку в рамках расписания.').includes('officialese'));
  assert.ok(!rules('Модуль отправляет напоминания по расписанию.').includes('officialese'));
});

test('humanLines blanks machine parts but keeps line numbers', () => {
  const lines = humanLines('Текст\n<!-- note\nmore -->\n`код` здесь\n>>> **Для агента**\nmono-x\n>>>');
  assert.equal(lines.length, 7); assert.equal(lines[0], 'Текст'); assert.equal(lines[1], ''); assert.equal(lines[3].trim(), 'здесь'); assert.equal(lines[5], '');
});

test('no readiness check and no Ship command reads the hint', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const file of ['scripts/ship-pr.mjs', 'scripts/gate.mjs', 'scripts/idea-gate.mjs', 'scripts/resolve-issue-context.mjs', 'scripts/lint-mono-artifacts.mjs', 'scripts/implementation-comment.mjs'])
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /prose-check/, file);
});
