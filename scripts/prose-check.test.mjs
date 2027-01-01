import './test-fixtures/orphan-guard.mjs';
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
  const stdin = spawnSync(process.execPath, [script, '--json', '--kind', 'poem'], { input: 'Готово, от владельца ничего.', encoding: 'utf8' });
  assert.equal(stdin.status, 0); const json = JSON.parse(stdin.stdout); assert.deepEqual(json.hints, []); assert.match(json.note, /poem/);
  const out = []; assert.equal(main(['--file', file], { log: line => out.push(line) }), 0); assert.match(out.join('\n'), /строка 1/);
});

test('long sentences: over 30 words per sentence, a line break ends a sentence', () => {
  const long = Array.from({ length: 31 }, (_, i) => `слово${i}`).join(' ') + '.';
  assert.deepEqual(check(`Коротко.\n${long}`).filter(h => h.rule === 'long-sentence').map(h => h.line), [2]);
  const twenty = Array.from({ length: 20 }, () => 'слово').join(' ');
  assert.ok(!rules(`${twenty}.\n${twenty}.\n- ${twenty}\n- ${twenty}`).includes('long-sentence'), 'a line ending in a stop and a list item end the sentence');
  assert.ok(!rules(`**${twenty}**\n${twenty}.`).includes('long-sentence'), 'a bold title is its own line');
  assert.deepEqual(check(`Готово.\n${twenty}\n${twenty}.`).filter(h => h.rule === 'long-sentence').map(h => h.line), [2], 'a soft-wrapped sentence counts from its first line');
  // From the run: versions, dates and model names count as one word each (28 whitespace words here).
  const versions = 'Модель model-x-1.2 на версии 2026-12-02T00:39:37.412Z проверила выпуск 0.60.0 и сверила его с 0.59.1, 0.58.0 и 0.57.2, а затем подтвердила выпуск 0.61.0 на тех же данных без единого замечания к коду.';
  assert.ok(versions.split(/\s+/).length <= 30 && versions.match(/[\p{L}\p{N}]+/gu).length > 30, 'fits only when counted by whitespace');
  assert.ok(!rules(versions).includes('long-sentence'));
  // From the run: a list of file names is an enumeration, not a sentence.
  const list = 'Файлы: ' + Array.from({ length: 20 }, (_, i) => `file-${i}`).join(', ') + ', one more, last one.';
  assert.ok(!rules(list).includes('long-sentence'));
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
  // A backticked mention of a tag is text: what follows is still checked.
  assert.ok(rules('Техника идёт под `<details>`.\nСверено на 9f8e7d6c5b4a.').includes('service-marks'));
  // Prose after the folded agent block is checked again.
  assert.deepEqual(check('Готово.\n\n>>> **Для агента**\n9f8e7d6c5b4a\n>>>\n\nСверено на 9f8e7d6c5b4a.').filter(h => h.rule === 'service-marks').map(h => h.line), [7]);
  // A labelled coverage list at a line end and the PR reply's fix commit are allowed by the guide.
  assert.ok(!rules('- U3. Гайд письма для этапов. Покрывает R6, AE2, Н2.', { kind: 'document' }).includes('service-marks'));
  assert.ok(!rules('Проверка теперь идёт до счёта лимита. Исправлено в 3f2a1c9.').includes('service-marks'));
});

test('empty sections and «Не относится» sections', () => {
  assert.deepEqual(check('# Коротко\n\nТекст.\n\n# Шаги воспроизведения\n\n# Что не входит\n\nНе относится.', { kind: 'issue' })
    .filter(h => h.rule === 'empty-section').map(h => h.line), [5, 7]);
  assert.ok(!rules('# Раздел\n\n## Подраздел\n\nТекст.\n\n# Машинное\n\n```text\nmono-x: y\n```').includes('empty-section'));
});

test('harsh speech: a standalone swear word, not a stem inside an ordinary word (masked х**)', () => {
  for (const word of Object.values(SWEAR)) assert.ok(swearWord(word), `masked ${word[0]}**`);
  for (const word of ['употреблять', 'хлебать', 'рубля', 'сукно', 'бляха', 'колебать', 'оскорблять', 'требуют', 'служебную', 'хулиган', 'херес', 'небо', 'ребята', 'Себу', 'себум', 'себе', 'спидометр'])
    assert.equal(swearWord(word), false, word);
  const harsh = check(`Готово.\nНу ${SWEAR.stem}, опять сломалось.`).find(h => h.rule === 'harsh');
  assert.equal(harsh.line, 2); assert.match(harsh.message, /мат/);
  for (const word of Object.values(SWEAR)) assert.ok(!harsh.message.toLowerCase().includes(word), 'the hint never repeats the harsh word');
  assert.ok(!rules('Служебную запись требуют употреблять без рубля.').includes('harsh'));
});

test('harsh speech: two capitals words, «!!», «??» and a verbatim owner quote; abbreviations and names stay quiet', () => {
  for (const text of ['ДА ДЕЛАЙТЕ уже это.', 'НЕ НАДО так.', 'STOP DOING THIS now.', 'Готово!!', 'Почему так??', 'Владелец: ответил «согласен, можно»']) {
    const hint = check(text).find(h => h.rule === 'harsh');
    assert.ok(hint, text);
  }
  const quote = check('Владелец: ответил «согласен, можно»').find(h => h.rule === 'harsh');
  assert.doesNotMatch(quote.message, /согласен/);
  for (const text of ['Готово!!', 'Почему так??']) assert.doesNotMatch(check(text).find(h => h.rule === 'harsh').message, /!!|\?\?/, 'the marks are named, not echoed');
  // From the run on Linear comments: an identifier with an underscore beside a file name (masked as a synthetic name).
  for (const text of ['Порог MAX_ITEMS равен 5, файл UPGRADING сверен.', 'PR и CI зелёные, QA MCP API на месте.', 'Ключ ASCII UUID в поле.', 'Сначала DO IT, потом проверка.', 'ЖКХ НДС ИНН в отчёте.',
    'README HANDBOOK CHANGELOG обновлены.', 'Решение владельца: согласен, делаем.', 'Код `a ?? b` в строке.\n```\nx!!\n```'])
    assert.ok(!rules(text).includes('harsh'), text);
});

test('officialese is one signal per text, from three turns', () => {
  assert.ok(rules('Данный модуль является частью и осуществляет отправку в рамках расписания.').includes('officialese'));
  assert.ok(!rules('Модуль отправляет напоминания по расписанию.').includes('officialese'));
  assert.ok(!rules('Данные пришли, данных хватает, по данным всё сходится.').includes('officialese'), 'the noun «данные»');
  assert.ok(!rules('Вместо «является», «в рамках» и «данный» пиши простые слова.').includes('officialese'), 'quoted words are mentions');
});

test('every «Стало» example of the writing guide gets no hint', () => {
  const KIND = { 'Описание проекта': 'document', 'Бриф': 'document', 'Исследование': 'document', 'PRD': 'document', 'Tech Spec': 'document',
    'Описание задачи': 'issue', 'Комментарий в задаче': 'comment', 'Запись этапа': 'comment', 'Ответ в обсуждении PR': 'comment',
    'Апдейт проекта': 'update', 'PR': 'pr', 'Слова владельца': 'comment' };
  const lines = fs.readFileSync(new URL('../references/writing.md', import.meta.url), 'utf8').split('\n');
  let section = null, checked = 0;
  for (let i = 0; i < lines.length; i++) {
    const heading = /^#{2,3} (.+)$/.exec(lines[i]); if (heading) section = heading[1];
    const open = /^(`{3,})/.exec(lines[i]);
    if (!open) continue;
    let j = i + 1; const body = [];
    while (j < lines.length && lines[j] !== open[1]) body.push(lines[j++]);
    if (lines[i - 2] === 'Стало:' && KIND[section]) { assert.deepEqual(check(body.join('\n'), { kind: KIND[section] }), [], section); checked++; }
    i = j;
  }
  assert.ok(checked >= 12, `checked ${checked}`);
  assert.deepEqual(check(lines.join('\n'), { kind: 'document' }), [], 'the guide itself');
});

test('markup: comments, fences, folds and code spans hide only themselves; line numbers stay true', () => {
  const text = 'Готово.\n<!-- note\n```\n-->\nСверено на 9f8e7d6c5b4a.\nКод ``a ?? b`` в строке.';
  assert.deepEqual(check(text).map(h => [h.rule, h.line]), [['service-marks', 5]]);
  const opening = check('<!-- скрыто\nещё -->\n\nPR #57 опубликован, всё готово.').find(h => h.rule === 'opening');
  assert.equal(opening.line, 4); assert.match(opening.message, /номер PR/);
  assert.match(check('Отчёт готов: https://example.org/a').find(h => h.rule === 'opening').message, /ссылка/);
  assert.ok(!rules('Отчёт в [задаче](https://example.org) готов.').includes('opening'), 'a named link reads as words');
});

test('paths: a root file, an absolute or home path; product names ending in .js are not paths', () => {
  for (const text of ['Обновил README.md.', 'Конфиг в /tmp/config.json.', 'Лежит в ~/work/app.json.'])
    assert.ok(rules(`Итог.\n${text}`).includes('service-marks'), text);
  assert.ok(!rules('Итог.\nСайт на Node.js и Next.js.').includes('service-marks'));
  assert.ok(rules('Итог.\nОткуда: scripts/gate.mjs на 9f8e7d6c5b4a.', { kind: 'update' }).includes('service-marks'), 'a label exempts only its codes');
});

test('empty sections: a comment placeholder is empty, a list «Не относится» is a «Не относится» section', () => {
  assert.deepEqual(check('# А\n<!-- заполнить позже -->\n# Б\n- Не относится.\n# В\nТекст.', { kind: 'issue' }).filter(h => h.rule === 'empty-section').map(h => h.line), [1, 3]);
});

test('officialese counts within one paragraph', () => {
  assert.ok(!rules('Модуль является частью.\n\nОн работает в рамках плана.\n\nДанный план готов.').includes('officialese'));
});

test('round two: fences, headings, code-only lines, traceability and leaks', () => {
  assert.deepEqual(check('Готово.\n```\nкод\n````\nСверено на 9f8e7d6c5b4a.').map(h => [h.rule, h.line]), [['service-marks', 5]], 'a longer run closes the fence');
  assert.ok(rules('Готово.\n## НЕ НАДО так').includes('harsh'), 'a heading is visible text');
  assert.ok(rules('Готово.\n## Изменён scripts/gate.mjs на 9f8e7d6c5b4a').includes('service-marks'), 'a heading shows its marks');
  assert.ok(!rules('# Требования\n\n## R2. Одно напоминание', { kind: 'document' }).includes('service-marks'), 'a document heading anchor');
  const twenty = Array.from({ length: 20 }, () => 'слово').join(' ');
  assert.ok(rules(`${twenty}; ${twenty}.`).includes('long-sentence'), 'a semicolon does not end a sentence');
  assert.ok(!rules('# Где менять\n\n- `scripts/a.mjs`', { kind: 'issue' }).includes('empty-section'), 'a code-only line is content');
  assert.ok(!rules('# Покрытие\n\nR6, R10, AE2; U3, U5.', { kind: 'issue' }).includes('service-marks'), 'a traceability line of codes');
  assert.ok(rules('**Готово**\n\nЗавершили. Исправлено в 3f2a1c9.', { kind: 'update' }).includes('service-marks'), 'an update has no fix-commit exception');
  assert.ok(rules('Итог.\nКонфиг в /config.json.').includes('service-marks'));
  assert.ok(!rules('Знаки «!!» и «??» названы как пример.').includes('harsh'), 'quoted marks are a mention');
  assert.ok(!rules('Готово <!-- 9f8e7d6c5b4a --> и [итог](https://x.org/?head=ab12345cd).').includes('opening'), 'hidden parts are not the preview');
  const leak = check(`Итог.\nФайл ${SWEAR.english}.js готов.`);
  assert.ok(leak.some(h => h.rule === 'service-marks'));
  for (const h of leak) assert.ok(!h.message.toLowerCase().includes(SWEAR.english), 'no hint prints a harsh word');
});

test('humanLines blanks machine parts but keeps line numbers', () => {
  const lines = humanLines('Текст\n<!-- note\nmore -->\n`код` здесь\n>>> **Для агента**\nmono-x\n>>>');
  assert.equal(lines.length, 7); assert.equal(lines[0], 'Текст'); assert.equal(lines[1], ''); assert.equal(lines[3].trim(), 'здесь'); assert.equal(lines[5], '');
});

test('no readiness check and no Ship command reads the hint', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const file of ['scripts/ship-pr.mjs', 'scripts/pr-checks.mjs', 'scripts/idea-gate.mjs', 'scripts/lint-mono-artifacts.mjs'])
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /prose-check/, file);
});

test('MONO-1499: two-zone issue template, tiny/standard samples, and legacy Review-gate issue work cleanly', () => {
  const template = fs.readFileSync(new URL('../templates/issue.md', import.meta.url), 'utf8');
  assert.deepEqual(check(template, { kind: 'issue' }), [], 'templates/issue.md itself has no hints');

  const standardIssue = [
    '# Зачем и что изменится',
    '',
    'Сейчас длинные фильтры на экране отчёта сбивают раскладку на телефоне. После правки фильтры переносятся в компактную панель и не перекрывают таблицу.',
    '',
    '# Что делаем',
    '',
    '- Выносим выбор периода и статуса в сворачиваемую панель над таблицей.',
    '- Сохраняем выбранные фильтры при обновлении страницы.',
    '',
    '# Готово, когда',
    '',
    '- На узком экране панель не обрезает названия колонок таблицы.',
    '- Выбранный период остаётся активным после перезагрузки страницы.',
    '',
    '# Не входит',
    '',
    '- Новые виды отчётов и экспорт таблицы.',
    '',
    'Риск: `standard` · Размер: `M` (~320 строк, тесты ~35%) · Зависимости: нет',
    '',
    '>>> **Для агента**',
    '',
    '**Контекст и ловушки (на 02.01.2027):**',
    '- Покрытие: `R2`, `AE1`, `U3`; коммит базы `3f2a1c9`, файлы `src/ui/filter-bar.tsx`, `src/state/filters.ts`.',
    '',
    '**Инварианты:**',
    '- Пустой фильтр не пишет пустую строку в URL.',
    '',
    '**Обязано выжить:**',
    '- Старые закладки с параметром `period=month`.',
    '',
    '**Где менять (на 02.01.2027):** `src/ui/filter-bar.tsx`, `src/state/filters.ts`.',
    '**Как проверить:** `npm test -- filter-bar`.',
    '**После PR:** ревью на другой модели.',
    '',
    '>>>',
  ].join('\n');
  assert.deepEqual(check(standardIssue, { kind: 'issue' }), [], 'standard two-zone issue');

  const tinyIssue = [
    '# Зачем и что изменится',
    '',
    'В пустом списке напоминаний сейчас показывается технический прочерк. После правки человек увидит короткую подсказку с кнопкой создания первого напоминания.',
    '',
    '# Готово, когда',
    '',
    '- На пустом экране вместо прочерка видна подсказка и кнопка добавления.',
    '- После создания первого напоминания подсказка сразу исчезает.',
    '',
    '# Не входит',
    '',
    '- Изменение формы создания напоминания.',
    '',
    'Риск: `tiny` · Зависимости: нет',
    '',
    '>>> **Для агента**',
    '- Где менять (на 02.01.2027): `src/ui/empty-state.tsx`. Как проверить: `npm test -- empty-state`.',
    '>>>',
  ].join('\n');
  assert.deepEqual(check(tinyIssue, { kind: 'issue' }), [], 'tiny two-zone issue');

  // Technical details leaked into the human zone still trigger a hint.
  const leaked = tinyIssue.replace('технический прочерк', 'прочерк в src/ui/empty-state.tsx на 3f2a1c9');
  assert.ok(rules(leaked, { kind: 'issue' }).includes('service-marks'));

  // Legacy 18-section issue with «Ревью-гейт» stays readable without errors.
  const legacyIssue = [
    '# Коротко',
    '',
    'Кнопка сохранения больше не отправляет форму дважды.',
    '',
    '# Что сделать',
    '',
    'Отключать кнопку на время отправки запроса.',
    '',
    '# Критерии приемки',
    '',
    'Готово, когда: двойной клик создаёт одну запись.',
    '',
    '# Как проверить',
    '',
    'Проверить повторное нажатие на форме.',
    '',
    '# Что не входит',
    '',
    'Изменение внешнего вида кнопки.',
    '',
    '# Ревью-гейт',
    '',
    'Риск: `standard`',
  ].join('\n');
  assert.deepEqual(check(legacyIssue, { kind: 'issue' }), [], 'legacy Review-gate issue');
  const legacyRun = spawnSync(process.execPath, [script, '--kind', 'issue', '--json'], { input: legacyIssue, encoding: 'utf8' });
  assert.equal(legacyRun.status, 0);
  assert.deepEqual(JSON.parse(legacyRun.stdout).hints, []);
});
