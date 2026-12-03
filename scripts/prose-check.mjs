#!/usr/bin/env node
// MONO-560: hints on text for people before it is published in Linear or on GitHub.
// Advisory only: it prints hints and always exits 0. No readiness check and no Ship command reads it;
// the writer fixes once, checks the facts and publishes. Only the human part is read: the folded
// `>>> **Для агента**` block, `<details>`, HTML comments, code fences, inline code and machine lines
// are skipped. A hint names the line and the kind of problem; it never repeats a harsh phrase.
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
const PREFIXES = ['', 'на', 'по', 'за', 'вы', 'от', 'отъ', 'о', 'об', 'объ', 'до', 'при', 'раз', 'рас', 'съ', 'у', 'пере', 'под', 'подъ', 'недо', 'ни', 'а'];
// The bare prefix «с» joins only two stem families; with the others it makes ordinary words.
const S_FAMILIES = decode('цф!рйие');
const S_STEMS = STEMS.filter(s => S_FAMILIES.some(f => s.startsWith(f)));
export function swearWord(word) {
  const w = word.toLowerCase();
  if (WHOLE.has(w)) return true;
  if (w.startsWith('с') && S_STEMS.some(s => w.slice(1).startsWith(s))) return true;
  return PREFIXES.some(p => w.startsWith(p) && STEMS.some(s => w.slice(p.length).startsWith(s)));
}

// Capitals that are names, not shouting: abbreviations and product, status or file names.
const CAPS_NAMES = new Set(['ИИ', 'РФ', 'ООО', 'ИП', 'НДС', 'ГОСТ', 'СНГ', 'ЖКХ', 'ИНН', 'СНИЛС', 'НИОКР', 'ОС', 'ПО', 'ТЗ', 'КПИ', 'ДНК', 'США', 'ЕС', 'ВВП', 'МВД', 'МЧС', 'ЦБ', 'АПИ', 'ОГРН', 'КПП', 'БИК',
  'README', 'AGENTS', 'HANDBOOK', 'CHANGELOG', 'UPGRADING', 'SECURITY', 'VERSION', 'SKILL', 'TODO', 'NOTE', 'PASS', 'FAIL', 'BLOCKED', 'READY', 'JSON', 'YAML', 'HTTP', 'HTTPS', 'HTML',
  'MONO', 'LINEAR', 'GITHUB', 'CODEX', 'CLAUDE', 'GREPTILE', 'CODEQL', 'MACHINE', 'TOKENS', 'HEAD', 'MAIN', 'GREEN', 'ASAP', 'ASCII', 'UUID', 'UTF', 'URL', 'API', 'CLI', 'SDK', 'MCP',
  'SHA', 'PR', 'CI', 'QA', 'UI', 'UX', 'PRD', 'LGTM', 'WIP', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'SQL', 'CSV', 'PDF', 'PNG', 'SVG', 'CSS', 'AWS', 'GCP', 'DNS', 'SSH', 'TLS', 'SSL']);
const capsWord = w => /^\p{L}{2,}$/u.test(w) && w === w.toUpperCase() && w !== w.toLowerCase() && !CAPS_NAMES.has(w);
const cyrillic = w => /\p{Script=Cyrillic}/u.test(w);
// Russian shouting: two capitals words in a row, one of them at least four letters (short ones are abbreviations).
// Latin capitals are mostly technical names, so shouting there takes three words in a row.
function shouting(tokens) {
  for (let i = 1; i < tokens.length; i++) {
    const [a, b] = [tokens[i - 1], tokens[i]];
    if (capsWord(a) && capsWord(b) && cyrillic(a + b) && Math.max(a.length, b.length) >= 4) return true;
    if (i >= 2 && [tokens[i - 2], a, b].every(t => capsWord(t) && !cyrillic(t))) return true;
  }
  return false;
}

// «данные» and «данных» are the ordinary noun, so only the pronoun forms count.
const OFFICIALESE_WORDS = /(?<![\p{L}])(является|являются|осуществля\p{L}*|в рамках|данн(?:ый|ая|ое|ого|ой|ом|ую|ому)|в целях|посредством|в части|на предмет)(?![\p{L}])/giu;

// Codes and service marks.
const CODE_ITEM = String.raw`(?:R|U|AE|Ф|Н)\d+(?:[–-](?:R|U|AE|Ф|Н)?\d+)?`;
const CODE = new RegExp(String.raw`(?<![\p{L}\p{N}_-])${CODE_ITEM}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_-])P[0-3]-`, 'gu');
// A git abbreviation has a digit in practice; a word of letters a-f only is an ordinary word.
const HASH = /(?<![\p{L}\p{N}_/.-])(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{7,64}(?![\p{L}\p{N}_])/gu;
const EXT = 'mjs|cjs|js|ts|tsx|jsx|json|md|mdx|ya?ml|sh|py|rb|go|rs|swift|kt|sql|toml|css|html|lock';
// A path with a directory (relative, absolute or home), or a bare file name with a code extension.
const PATH = new RegExp(String.raw`(?<![\p{L}\p{N}_/@.:-])(?:~?\/(?:[\w.-]+\/)*|(?:[\w.-]+\/)+)[\w.-]+\.(?:${EXT})(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_/@.:-])[\w-]+(?:\.[\w-]+)*\.(?:${EXT})(?![\p{L}\p{N}_]|\.[\p{L}\p{N}])`, 'gu');
// Product names that end like a file name.
const NOT_PATH = /\b(?:Node|Next|Nuxt|Vue|Three|Express|Chart|D3|Ember|Backbone)\.js\b/g;
const PR_NUMBER = /(?:^|[\s(])(?:#\d+|PR\s*#?\d+)(?![\p{L}\p{N}_])/u;
// A preview shows a bare address as is; a named link mid-line reads as its words.
const LINK = /^(?:<?https?:\/\/|\[[^\]]*\]\(<?https?:)|(?<!\]\(<?)https?:\/\//;
// A code that opens a line of a document is its anchor.
const ANCHOR = new RegExp(String.raw`^(?:[-*+]\s+|\d+\.\s+)?(?:\*\*)?${CODE_ITEM}\b`, 'u');
// A labelled list of codes (source, examples, coverage) names them on purpose, at a line start or a line end.
const LABELLED_CODES = new RegExp(String.raw`(?:Откуда|Примеры|Покрывает|Покрытие|Source|From|Covers):?\s+${CODE_ITEM}(?:\s*(?:,|и|and)\s*${CODE_ITEM})*`, 'gu');
// Machine lines that stand outside fences by their own rule: mono-* lines and the issue-only marker fields.
const MACHINE_LINE = /^(?:mono-[a-z-]+(?::|\s|$)|(?:Marker version|Scope fingerprint|Acceptance IDs|Risk class|Approval|Owner principal):\s)/;
// The PR thread reply form ends with the fix commit.
const FIX_COMMIT = /(?:Исправлено в|Fixed in)\s+[a-f0-9]{7,40}\.?\s*$/u;
const TRACE_LINE = new RegExp(String.raw`^(?:[-*+]\s+)?${CODE_ITEM}(?:\s*(?:[,;]|и|and)\s*${CODE_ITEM})*\.?$`, 'u');
const EMPTY_BODY = /^(?:не относится|не применимо|n\/a|—|-|–)\.?$/iu;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const HAS_CODE = /(`+)[\s\S]*?\1/;

// Every source line gets a kind and its visible text; line numbers stay true.
// Kinds: blank, text, heading, fence, agent, details, comment, machine.
export function scan(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null, agent = false, details = 0, comment = false;
  const visible = source => {
    // Inline code first: a backticked mention of a tag or a marker is text, not markup.
    let rest = source.replace(INLINE_CODE, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
    if (rest.includes('<!--')) { rest = rest.slice(0, rest.indexOf('<!--')); comment = true; }
    const opens = (rest.match(/<details\b/gi) ?? []).length, closes = (rest.match(/<\/details>/gi) ?? []).length;
    const inside = details > 0;
    details = Math.max(0, details + opens - closes);
    if (inside || opens > 0) return { kind: 'details', text: '' };
    const trimmed = rest.trim();
    if (/^(?:[-*+>]|\d+\.)?$/.test(trimmed) && HAS_CODE.test(source)) return { kind: 'code', text: '' };
    if (!trimmed) return { kind: HAS_CODE.test(source) ? 'code' : source.trim() ? 'comment' : 'blank', text: '' };
    if (MACHINE_LINE.test(trimmed)) return { kind: 'machine', text: '' };
    return { kind: /^#{1,6}\s/.test(trimmed) ? 'heading' : 'text', text: rest.replace(/\s+$/, '') };
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (comment) {
      const end = raw.indexOf('-->');
      if (end < 0) { out.push({ kind: 'comment', text: '' }); continue; }
      comment = false;
      const tail = raw.slice(end + 3);
      out.push(tail.trim() ? visible(tail) : { kind: 'comment', text: '' });
      continue;
    }
    if (agent) { if (line === '>>>') agent = false; out.push({ kind: 'agent', text: '' }); continue; }
    // A fence closes on a run of its own character at least as long as the opener.
    if (fence) { if (new RegExp(`^\\${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = null; out.push({ kind: 'fence', text: '' }); continue; }
    const open = /^(`{3,}|~{3,})/.exec(line);
    if (open) { fence = open[1]; out.push({ kind: 'fence', text: '' }); continue; }
    if (/^>>>\s*\*\*(?:Для агента|For the agent)\*\*/u.test(line)) { agent = true; out.push({ kind: 'agent', text: '' }); continue; }
    out.push(visible(raw));
  }
  return out;
}

export const humanLines = text => scan(text).map(l => l.text);

const words = s => s.match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu) ?? [];
const LIST_ITEM = /^(?:[-*+>]|\d+\.)\s+/;
const boldOnly = line => /^\*\*[^*]+\*\*:?$/.test(line);

// Sentences over soft-wrapped lines of one paragraph. A list item, a heading, a table row, a bold title
// and a line ending in a stop or a colon end the run; Linear keeps such lines apart.
function sentences(lines) {
  const out = [];
  let buffer = '', start = 0;
  const flush = () => {
    for (const part of buffer.split(/(?<=[.!?…])\s+(?=[^\p{Ll}])/u)) if (words(part).length) out.push({ line: start, text: part });
    buffer = '';
  };
  lines.forEach((entry, index) => {
    const line = entry.text.trim();
    if (entry.kind !== 'text' || line.startsWith('|')) { flush(); return; }
    if (LIST_ITEM.test(line) || boldOnly(line)) flush();
    if (!buffer) start = index + 1;
    buffer += (buffer ? ' ' : '') + line.replace(LIST_ITEM, '');
    if (/[.!?…:;]$/.test(line) || boldOnly(line)) flush();
  });
  flush();
  return out;
}

export function check(text, { kind = 'comment' } = {}) {
  const hints = [];
  const add = (rule, line, message) => hints.push({ rule, line, message });
  const source = String(text ?? '');
  const lines = scan(source);
  const raw = source.replace(/\r\n?/g, '\n').split('\n');
  const doc = kind === 'document' || kind === 'issue';
  // Only a PR thread reply (a comment or PR text) ends with its fix commit; an update has no identifiers at all.
  const reply = kind === 'comment' || kind === 'pr';

  // 1. Opening: the first visible line, as a notification shows it.
  const first = lines.findIndex(l => ['text', 'code', 'fence', 'agent', 'details', 'machine'].includes(l.kind));
  if (first >= 0) {
    const entry = lines[first];
    let opening = (entry.kind === 'text' ? entry.text : raw[first]).trim();
    if (reply) opening = opening.replace(FIX_COMMIT, ' ');
    if (doc) opening = opening.replace(ANCHOR, ' ');
    opening = opening.replace(/^(?:[-*+>]\s+|\*\*|__)+/, '').slice(0, OPENING);
    // The preview keeps inline code text and link labels, without comments and link addresses.
    const preview = raw[first].trim().replace(/<!--[\s\S]*?-->/g, ' ').replace(/\]\([^)]*\)/g, ']');
    const withCode = (reply ? preview.replace(FIX_COMMIT, ' ') : preview).slice(0, OPENING + 20);
    const reason = entry.kind === 'fence' ? 'забор кода'
      : entry.kind === 'agent' || entry.kind === 'details' ? 'служебный блок'
      : entry.kind === 'machine' ? 'машинная строка'
      : LINK.test(opening) ? 'ссылка'
      : (HASH.lastIndex = 0, HASH.test(withCode)) ? 'хэш'
      : PR_NUMBER.test(opening) ? 'номер PR'
      : (PATH.lastIndex = 0, PATH.test(withCode.replace(NOT_PATH, ' '))) ? 'путь к файлу'
      : (CODE.lastIndex = 0, CODE.test(opening)) ? 'внутренний код'
      : /^`/.test(raw[first].trim().replace(/^(?:[-*+>]\s+|\*\*|__)+/, '')) ? 'код'
      : null;
    if (reason) add('opening', first + 1, `первая строка (превью уведомления) начинается или содержит: ${reason}; начни со слов о том, что случилось и нужно ли что-то от владельца`);
  }

  // 2. Long sentences.
  for (const s of sentences(lines)) {
    // Whitespace words: a version, a date or a model name counts once.
    const count = s.text.split(/\s+/).filter(t => /[\p{L}\p{N}]/u.test(t)).length;
    // An enumeration (file names, keys) is a list, not a sentence: many commas, one or two words between them.
    const parts = s.text.split(',');
    if (parts.length >= 6 && count / parts.length <= 2) continue;
    if (count > LONG) add('long-sentence', s.line, `предложение из ${count} слов (больше ${LONG}); раздели на короткие`);
  }

  // 3. Codes, hashes, paths in the human part, headings included.
  lines.forEach((entry, index) => {
    const trimmed = entry.text.trim().replace(/^#{1,6}\s+/, '');
    if ((entry.kind !== 'text' && entry.kind !== 'heading') || !trimmed) return;
    // A document line made only of codes is its required traceability (coverage, contracts).
    if (doc && TRACE_LINE.test(trimmed)) return;
    let body = doc && ANCHOR.test(trimmed) ? trimmed.replace(ANCHOR, ' ') : trimmed;
    if (reply) body = body.replace(FIX_COMMIT, ' ');
    body = body.replace(LABELLED_CODES, ' ').replace(/\]\([^)]*\)/g, ']').replace(/<https?:[^>]*>|https?:\/\/\S+/g, ' ').replace(NOT_PATH, ' ');
    // Codes in parentheses after words explain them, as the guide allows.
    body = body.replace(new RegExp(String.raw`\(\s*(?:${CODE_ITEM}[,;\s]*)+\)`, 'gu'), ' ');
    const found = [];
    // A sample with a harsh word inside is masked, so the hint never prints it.
    const safe = hit => words(hit).some(swearWord) ? `${hit[0]}${'*'.repeat(hit.length - 1)}` : hit;
    const sample = (pattern, label) => { const hits = [...new Set(body.match(pattern) ?? [])].map(safe); if (hits.length) found.push(`${label} ${hits.slice(0, 3).join(', ')}`); };
    sample(CODE, 'код'); sample(HASH, 'хэш'); sample(PATH, 'путь');
    if (found.length) add('service-marks', index + 1, `в части для людей: ${found.join(', ')}; замени словами или перенеси в блок «Для агента»`);
  });

  // 4. Empty sections: a heading with no visible content before the next heading of its level.
  // A fence, a folded block or a machine line is content; an HTML comment is not.
  lines.forEach((entry, index) => {
    if (entry.kind !== 'heading') return;
    const level = /^(#+)/.exec(entry.text.trim())[1].length;
    const body = [];
    for (let next = index + 1; next < lines.length; next++) {
      const l = lines[next];
      if (l.kind === 'heading' && /^(#+)/.exec(l.text.trim())[1].length <= level) break;
      if (l.kind === 'heading' || ['code', 'fence', 'agent', 'details', 'machine'].includes(l.kind)) body.push('#');
      else if (l.kind === 'text') body.push(l.text.trim().replace(LIST_ITEM, ''));
    }
    const content = body.join(' ').trim();
    if (!content) add('empty-section', index + 1, 'пустой раздел; убери его или заполни');
    else if (EMPTY_BODY.test(content)) add('empty-section', index + 1, 'раздел вида «Не относится»; такой раздел не пишут');
  });

  // 5. Harsh speech: named by line and kind, never quoted.
  lines.forEach((entry, index) => {
    if (entry.kind !== 'text' && entry.kind !== 'heading') return;
    const line = entry.text.replace(/^\s*#{1,6}\s+/, '');
    const kinds = [];
    if (words(line).some(swearWord)) kinds.push('мат');
    // Whole words only: identifiers such as ROUND_LIMIT or v2-API are names, not shouting.
    if (shouting(line.split(/\s+/).map(t => t.replace(/^[«"'(\[*_]+|[»"')\].,:;!?*_]+$/gu, '')))) kinds.push('капс');
    if (/!!|\?\?/.test(line.replace(/«[!?]+»/g, ' '))) kinds.push('повторные знаки препинания');
    if (/Владелец:\s*ответил\s*«/u.test(line)) kinds.push('дословная цитата владельца');
    if (kinds.length) add('harsh', index + 1, `резкая речь (${kinds.join(', ')}); перескажи по-деловому по правилу «Слова владельца», фразу не повторяй`);
  });

  // 6. Officialese density, as a signal only: three turns within one paragraph. A word in «» is quoted, not used.
  let paragraph = [], from = 0;
  const flushParagraph = () => {
    const count = (paragraph.join(' ').replace(/«[^»]*»/g, ' ').match(OFFICIALESE_WORDS) ?? []).length;
    if (count >= OFFICIALESE) add('officialese', from, `канцелярит, оборотов в абзаце: ${count} (вида «является», «в рамках», «данный»); замени простыми словами`);
    paragraph = [];
  };
  lines.forEach((entry, index) => {
    if (entry.kind !== 'text') { flushParagraph(); return; }
    if (LIST_ITEM.test(entry.text.trim())) flushParagraph();
    if (!paragraph.length) from = index + 1;
    paragraph.push(entry.text);
  });
  flushParagraph();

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
    const note = KINDS.includes(args.kind) ? null : `неизвестный вид «${args.kind}», проверено как comment`;
    if (note) args.kind = 'comment';
    const text = !args.file || args.file === '-' ? stdin() : fs.readFileSync(args.file, 'utf8');
    const hints = check(text, { kind: args.kind });
    log(args.json ? JSON.stringify({ kind: args.kind, hints, ...(note ? { note } : {}) }) : `${note ? `prose-check: ${note}\n` : ''}${render(hints)}`);
  } catch (error) {
    log(`prose-check: не проверено (${error.message}); публикуй как есть`);
  }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
