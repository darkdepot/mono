#!/usr/bin/env node
// MONO-560: hints on text for people before it is published in Linear or on GitHub.
// Advisory only: it prints hints and always exits 0. No readiness check and no Ship command reads it;
// the writer fixes once, checks the facts and publishes. Only the human part is read: the collapsed
// `>>> **Для агента**` block, `<details>`, HTML comments, code fences and inline code are skipped.
// A hint names the line and the kind of problem; it never repeats a harsh phrase.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const KINDS = ['comment', 'document', 'issue', 'pr', 'update'];
const OPENING = 140, LONG = 30, OFFICIALESE = 3;

// The swear list is stored one code point up, so the source does not print it.
const decode = s => [...s].map(c => String.fromCodePoint(c.codePointAt(0) - 1)).join('').split(' ');
// Stems that open a word, alone or after a verb prefix: a stem inside an ordinary word never counts.
const STEMS = decode('цфк!цфж!цфђ!цфѐ!цфй!цфя!рйие!жвбм!жвбо!жвбу!жвф!жвм!жво!жвђу!жвжу!жвй!ђв!вмѐе!вмѐу!нфебл!нфейм!нфебш!рйепс!рйебс!рйес!дбоепо!дпоепо!ибмфр!цжсо!ежсэн!gvdl!npuifsgvdl');
// Words that count only as a whole word.
const WHOLE = new Set(decode('вмѐ!тфлб!тфлй!тфлж!тфлф!тфлпк!цжс!обцжс!рпцжс!tiju!tijuuz!cvmmtiju!xug'));
const PREFIXES = ['', 'на', 'по', 'за', 'вы', 'от', 'отъ', 'о', 'об', 'объ', 'до', 'при', 'раз', 'рас', 'с', 'съ', 'у', 'пере', 'под', 'подъ', 'недо', 'ни', 'а'];
export function swearWord(word) {
  const w = word.toLowerCase();
  if (WHOLE.has(w)) return true;
  return PREFIXES.some(p => w.startsWith(p) && STEMS.some(s => w.slice(p.length).startsWith(s)));
}

// Capitals that are names, not shouting: abbreviations and product, status or file names.
const CAPS_NAMES = new Set(['ИИ', 'РФ', 'ООО', 'ИП', 'НДС', 'ГОСТ', 'СНГ', 'ЖКХ', 'ИНН', 'СНИЛС', 'ОС', 'ПО', 'ТЗ', 'КПИ', 'ДНК', 'США', 'ЕС', 'ВВП', 'МВД', 'МЧС', 'ЦБ', 'АПИ',
  'README', 'AGENTS', 'HANDBOOK', 'CHANGELOG', 'UPGRADING', 'SECURITY', 'VERSION', 'SKILL', 'TODO', 'NOTE', 'PASS', 'FAIL', 'BLOCKED', 'READY', 'JSON', 'YAML', 'HTTP', 'HTTPS', 'HTML',
  'MONO', 'LINEAR', 'GITHUB', 'CODEX', 'CLAUDE', 'GREPTILE', 'CODEQL', 'MACHINE', 'TOKENS', 'HEAD', 'MAIN', 'GREEN', 'ASAP']);
const capsWord = w => /^\p{L}{2,}$/u.test(w) && w === w.toUpperCase() && w !== w.toLowerCase() && !CAPS_NAMES.has(w);
// Shouting needs a long word: short capitals are abbreviations (PR, CI, QA, MCP, API).
const shouting = (a, b) => capsWord(a) && capsWord(b) && Math.max(a.length, b.length) >= 5
  && (/\p{Script=Cyrillic}/u.test(a + b) || Math.min(a.length, b.length) >= 4);

const OFFICIALESE_WORDS = /(?<![\p{L}])(является|являются|осуществля\p{L}*|в рамках|данн(?:ый|ая|ое|ые|ого|ой|ом|ых|ым)|в целях|посредством|в части|на предмет)(?![\p{L}])/giu;

// Codes and service marks.
const CODE = /(?<![\p{L}\p{N}_-])(?:R|U|AE|Ф|Н)\d+(?:[–-](?:R|U|AE|Ф|Н)?\d+)?(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_-])P[0-3]-/gu;
const HASH = /(?<![\p{L}\p{N}_/.-])(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{7,64}(?![\p{L}\p{N}_])/gu;
const PATH = /(?<![\p{L}\p{N}_/@.:-])(?:[\w.-]+\/)+[\w.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|mdx|ya?ml|sh|py|rb|go|rs|swift|kt|sql|toml|css|html)(?![\p{L}\p{N}_])/gu;
const PR_NUMBER = /(?:^|[\s(])(?:#\d+|PR\s*#?\d+)(?![\p{L}\p{N}_])/u;
const URL = /^(?:<?https?:\/\/|\[[^\]]*\]\(<?https?:)/;
// A code that opens a line of a document is its anchor, and labelled source lines list codes on purpose.
const ANCHOR = /^(?:[-*+]\s+|\d+\.\s+)?(?:\*\*)?(?:R|U|AE|Ф|Н)\d+\b/u;
const SOURCE_LINE = /^(?:[-*+]\s+)?(?:Откуда|Примеры|Покрывает|Покрытие|Source|Covers):/u;
const EMPTY_BODY = /^(?:не относится|не применимо|n\/a|—|-|–)\.?$/iu;

// The human part, line by line, with machine parts blanked so line numbers stay true.
export function humanLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null, agent = false, details = 0, comment = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (agent) { out.push(''); continue; }
    if (fence) { if (line.startsWith(fence)) fence = null; out.push(''); continue; }
    const open = /^(`{3,}|~{3,})/.exec(line);
    if (open) { fence = open[1]; out.push(''); continue; }
    if (/^>>>\s*\*\*Для агента\*\*/u.test(line) || /^>>>\s*\*\*For the agent\*\*/u.test(line)) { agent = true; out.push(''); continue; }
    let rest = raw;
    if (comment) { const end = rest.indexOf('-->'); if (end < 0) { out.push(''); continue; } rest = rest.slice(end + 3); comment = false; }
    rest = rest.replace(/<!--[\s\S]*?-->/g, ' ');
    if (rest.includes('<!--')) { rest = rest.slice(0, rest.indexOf('<!--')); comment = true; }
    const opens = (rest.match(/<details\b/gi) ?? []).length, closes = (rest.match(/<\/details>/gi) ?? []).length;
    const inside = details > 0;
    details = Math.max(0, details + opens - closes);
    if (inside || opens > 0) { out.push(''); continue; }
    out.push(rest.replace(/`[^`]*`/g, ' ').replace(/\s+$/, ''));
  }
  return out;
}

const words = s => s.match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu) ?? [];
const isHeading = line => /^#{1,6}\s/.test(line.trim());

// Linear and GitHub keep line breaks in comments, so a sentence never spans lines; tables are skipped.
function sentences(lines) {
  const out = [];
  lines.forEach((raw, index) => {
    const line = raw.trim().replace(/^(?:[-*+>]|\d+\.)\s+/, '');
    if (!line || isHeading(line) || line.startsWith('|')) return;
    for (const part of line.split(/(?<=[.!?…])\s+(?=[^\p{Ll}])|;\s+/u)) if (words(part).length) out.push({ line: index + 1, text: part });
  });
  return out;
}

export function check(text, { kind = 'comment' } = {}) {
  const hints = [];
  const add = (rule, line, message) => hints.push({ rule, line, message });
  const source = String(text ?? '');
  const lines = humanLines(source);
  const raw = source.replace(/\r\n?/g, '\n').split('\n');

  // 1. Opening: the first words a notification shows.
  const first = raw.findIndex(line => line.trim() && !isHeading(line) && !/^<!--.*-->$/.test(line.trim()));
  if (first >= 0) {
    const opening = raw[first].trim().replace(/^(?:[-*+>]\s+|\*\*|__)+/, '').slice(0, OPENING);
    const reason = /^(?:`{3}|~{3})/.test(raw[first].trim()) ? 'забор кода'
      : /^>>>/.test(raw[first].trim()) ? 'служебный блок'
      : URL.test(opening) ? 'ссылка'
      : /^mono-[a-z-]+:/.test(opening) ? 'машинная строка'
      : (HASH.lastIndex = 0, HASH.test(opening)) ? 'хэш'
      : PR_NUMBER.test(opening) ? 'номер PR'
      : (PATH.lastIndex = 0, PATH.test(opening)) ? 'путь к файлу'
      : (CODE.lastIndex = 0, CODE.test(opening.replace(/`[^`]*`/g, ' '))) ? 'внутренний код'
      : /^`/.test(opening) ? 'код'
      : null;
    if (reason) add('opening', first + 1, `первая строка (превью уведомления) начинается или содержит: ${reason}; начни со слов о том, что случилось и нужно ли что-то от владельца`);
  }

  // 2. Long sentences.
  for (const s of sentences(lines)) {
    // Whitespace words: a version, a date or a model name counts once.
    const count = s.text.split(/\s+/).filter(t => /[\p{L}\p{N}]/u.test(t)).length;
    if (count > LONG) add('long-sentence', s.line, `предложение из ${count} слов (больше ${LONG}); раздели на короткие`);
  }

  // 3. Codes, hashes, paths in the human part.
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || SOURCE_LINE.test(trimmed)) return;
    const anchored = (kind === 'document' || kind === 'issue') && ANCHOR.test(trimmed);
    let body = anchored ? trimmed.replace(ANCHOR, ' ') : trimmed;
    body = body.replace(/\]\([^)]*\)/g, ']').replace(/<https?:[^>]*>|https?:\/\/\S+/g, ' ');
    // Codes in parentheses after words explain them, as the guide allows.
    body = body.replace(/\(\s*(?:(?:R|U|AE|Ф|Н)\d+(?:[–-](?:R|U|AE|Ф|Н)?\d+)?[,;\s]*)+\)/gu, ' ');
    const found = [];
    const sample = (pattern, label) => { const hits = [...new Set(body.match(pattern) ?? [])]; if (hits.length) found.push(`${label} ${hits.slice(0, 3).join(', ')}`); };
    sample(CODE, 'код'); sample(HASH, 'хэш'); sample(PATH, 'путь');
    if (found.length) add('service-marks', index + 1, `в части для людей: ${found.join(', ')}; замени словами или перенеси в блок «Для агента»`);
  });

  // 4. Empty sections.
  for (let index = 0; index < lines.length; index++) {
    if (!isHeading(lines[index])) continue;
    const level = /^(#+)/.exec(lines[index].trim())[1].length;
    const body = [];
    for (let next = index + 1; next < lines.length; next++) {
      const h = /^(#+)\s/.exec(lines[next].trim());
      if (h && h[1].length <= level) break;
      // A machine part (fence, agent block) still counts as content.
      if (raw[next].trim()) body.push(h ? '#' : lines[next].trim() || '#');
    }
    const content = body.join(' ').trim();
    if (!content) add('empty-section', index + 1, 'пустой раздел; убери его или заполни');
    else if (EMPTY_BODY.test(content)) add('empty-section', index + 1, 'раздел вида «Не относится»; такой раздел не пишут');
  }

  // 5. Harsh speech: named by line and kind, never quoted.
  lines.forEach((line, index) => {
    const kinds = [];
    const list = words(line);
    if (list.some(swearWord)) kinds.push('мат');
    // Whole words only: identifiers such as ROUND_LIMIT or v2-API are names, not shouting.
    const letters = line.split(/\s+/).map(t => t.replace(/^[«"'(\[*_]+|[»"')\].,:;!?*_]+$/gu, ''));
    for (let i = 1; i < letters.length; i++) if (shouting(letters[i - 1], letters[i])) { kinds.push('капс'); break; }
    if (/!!|\?\?/.test(line)) kinds.push('«!!» или «??»');
    if (/Владелец:\s*ответил\s*«/u.test(line)) kinds.push('дословная цитата владельца');
    if (kinds.length) add('harsh', index + 1, `резкая речь (${kinds.join(', ')}); перескажи по-деловому по правилу «Слова владельца», фразу не повторяй`);
  });

  // 6. Officialese density, as a signal only.
  const plain = lines.join('\n');
  const officialese = (plain.match(OFFICIALESE_WORDS) ?? []).length;
  if (officialese >= OFFICIALESE) add('officialese', 0, `канцелярит: ${officialese} оборота вида «является», «в рамках», «данный»; замени простыми словами`);

  return hints.sort((a, b) => a.line - b.line);
}

export function render(hints) {
  if (!hints.length) return 'prose-check: замечаний нет';
  return hints.map(h => `prose-check: ${h.line ? `строка ${h.line}: ` : ''}${h.message}`).join('\n');
}

const usage = `Usage: prose-check.mjs [--kind ${KINDS.join('|')}] [--json] [--file F | -]
Hints on text for people before publication; reads the file or stdin. Always exits 0.`;

export function main(argv = process.argv.slice(2), { stdin = () => fs.readFileSync(0, 'utf8'), log = console.log } = {}) {
  try {
    const args = { kind: 'comment', json: false, file: null };
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--help' || arg === '-h') { log(usage); return 0; }
      if (arg === '--json') args.json = true;
      else if (arg === '--kind') args.kind = argv[++i];
      else if (arg === '--file') args.file = argv[++i];
      else if (arg === '-') args.file = '-';
      else if (!args.file) args.file = arg;
    }
    if (!KINDS.includes(args.kind)) { log(`prose-check: неизвестный вид «${args.kind}», проверяю как comment`); args.kind = 'comment'; }
    const text = !args.file || args.file === '-' ? stdin() : fs.readFileSync(args.file, 'utf8');
    const hints = check(text, { kind: args.kind });
    log(args.json ? JSON.stringify({ kind: args.kind, hints }) : render(hints));
  } catch (error) {
    log(`prose-check: не проверено (${error.message}); публикуй как есть`);
  }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
