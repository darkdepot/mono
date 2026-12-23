// Publication records, U4 read-only adoption bundles/verification,
// and legacy U3/PreCompact settings cleanup helpers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expectedReads, fullRead, reading, sha } from './workbench-transition-proof.mjs';

export const PUBLICATION_SCHEMA = 1;
export const ADOPTION_SCHEMA = 1;
const MAX_U4_RULE_BYTES = 32 * 1024;
const MAX_U4_RULE_LINES = 500;

const VALID_ID_RE = /^[\w-]+$/u;

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');

export function durableDir(dir) {
  if (fs.existsSync(dir)) return;
  const parent = path.dirname(dir);
  if (parent !== dir) durableDir(parent);
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  syncDir(parent);
}

export function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function atomicJson(file, value, mode = 0o600) {
  const dir = path.dirname(file);
  durableDir(dir);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  syncDir(dir);
}

export function writeReadOnlyFile(file, content) {
  const dir = path.dirname(file);
  durableDir(dir);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o400);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (stat(file)) fs.chmodSync(file, 0o600);
  } catch { /* best effort before atomic replace */ }
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o400);
  syncDir(dir);
}

export function readRegularFile(file, { allowMultiLink = false } = {}) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile() || (!allowMultiLink && info.nlink !== 1) || fs.realpathSync(file) !== file) {
    throw new Error('не обычный файл: ' + file);
  }
  return fs.readFileSync(file, 'utf8');
}

export function monoStateRoot(home) {
  const realHome = fs.realpathSync(path.resolve(home || os.homedir()));
  return path.join(realHome, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
}

export function validId(id) {
  return typeof id === 'string' && VALID_ID_RE.test(id);
}

export const publicationPath = root => path.join(root, 'workbench/publication.json');
export const operationPath = root => path.join(root, 'workbench/operation.json');
export const u4Dir = (root, pubNumber, profile, claudeId) =>
  path.join(root, 'workbench/publications', String(pubNumber), profile, claudeId);
export const u4ManifestPath = (root, pubNumber, profile, claudeId) =>
  path.join(u4Dir(root, pubNumber, profile, claudeId), 'manifest.json');
export const adoptionPath = (root, pubNumber, claudeId) =>
  path.join(root, 'workbench/adoptions', String(pubNumber), `${claudeId}.json`);

export function claudeReadyDigest(rawOrObj) {
  const obj = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return sha(String(rawOrObj ?? ''));
  let stripped = obj;
  if (obj.packRoots && typeof obj.packRoots === 'object' && !Array.isArray(obj.packRoots) && Object.hasOwn(obj.packRoots, 'antigravity')) {
    const { antigravity: _, ...rest } = obj.packRoots;
    stripped = { ...obj, packRoots: rest };
  }
  return sha(JSON.stringify(stripped, null, 2) + '\n');
}

export function defaultTransitionRules(publication, profile) {
  return [
    [
      `# Правила публикации ${publication.number} (${publication.version}, ${profile})`,
      `Активная папка пакета: \`${publication.packRoots[profile]}\`.`,
      '1. Используй путь активного пакета из этой публикации для всех команд `workbench.mjs`, `workbench-install.mjs` и `agent-launch.mjs`.',
      '2. Продолжай работу в этом же чате после записи принятия установщиком; не проси владельца открыть новый чат.',
      '3. Не пиши владельцу служебных сообщений о версии, переходе или побудке.',
    ].join('\n') + '\n',
  ];
}

// --- Publication records (U6, U10, U11 publication 0) ---

function verifyLegacyPub0(root, home) {
  const readyFile = path.join(root, 'workbench/ready.json');
  const raw = readRegularFile(readyFile);
  if (raw === null) return null;
  const ready = JSON.parse(raw);
  if (ready?.mode !== 'work' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(ready?.version ?? '')) {
    throw new Error('неверный указатель публикации 0');
  }
  const base = path.join(root, 'landing/install', 'v' + ready.version);
  const recordRaw = readRegularFile(base + '.json');
  const progressRaw = readRegularFile(base + '.progress.json');
  if (!recordRaw || !progressRaw) {
    throw new Error('отсутствует журнал установки публикации 0');
  }
  const record = JSON.parse(recordRaw);
  const progress = JSON.parse(progressRaw);
  if (record.version !== ready.version || !['installed', 'rolled-back'].includes(progress.outcome) || progress.pauseActive) {
    throw new Error('публикация 0 не завершена или повреждена');
  }
  const stripAgy = obj => {
    if (!obj?.packRoots || !Object.hasOwn(obj.packRoots, 'antigravity')) return obj;
    const { antigravity: _, ...packRoots } = obj.packRoots;
    return { ...obj, packRoots };
  };
  if (canonical(stripAgy(progress.workbench?.active)) !== canonical(stripAgy(ready))) {
    throw new Error('не совпадает указатель и журнал публикации 0');
  }
  const packRoots = {};
  for (const [profile, dir] of Object.entries(ready.packRoots ?? {})) {
    if (profile === 'antigravity') continue;
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !stat(dir)?.isDirectory()) {
      throw new Error('отсутствует каталог комплекта публикации 0 для ' + profile);
    }
    packRoots[profile] = fs.realpathSync(dir);
  }
  return {
    schema: PUBLICATION_SCHEMA,
    root: fs.realpathSync(root),
    mode: 'work',
    number: 0,
    previousNumber: 0,
    version: ready.version,
    readySha256: claudeReadyDigest(raw),
    packSha256: record.sha ?? null,
    packRoots,
    profiles: Object.keys(packRoots).sort(),
    readyAt: record.createdAt ?? null,
    ready: true,
    legacyPub0: true,
    testIds: [],
    testPairs: {},
    conflictingTestIds: [],
  };
}

export function readPublication(root, { home = os.homedir(), mode = null, allowLegacyPub0 = true, expectedReadyBytes = undefined } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = publicationPath(realRoot);
  const raw = readRegularFile(file);
  if (raw === null) {
    if (allowLegacyPub0) {
      return verifyLegacyPub0(realRoot, home);
    }
    return null;
  }
  let pub;
  try { pub = JSON.parse(raw); }
  catch { throw new Error('повреждена запись публикации: ' + file); }
  if (!pub || typeof pub !== 'object' || pub.schema !== PUBLICATION_SCHEMA ||
      !Number.isInteger(pub.number) || pub.number < 1 ||
      pub.mode !== 'work' ||
      (mode && pub.mode !== mode) ||
      pub.root !== realRoot ||
      typeof pub.version !== 'string' || !pub.version.trim() ||
      typeof pub.readySha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pub.readySha256) ||
      !pub.packRoots || typeof pub.packRoots !== 'object' || Array.isArray(pub.packRoots) ||
      !Array.isArray(pub.profiles) || !Array.isArray(pub.testIds)) {
    throw new Error('неверная структура записи публикации: ' + file);
  }
  if (pub.ready) {
    const readyRaw = expectedReadyBytes !== undefined
      ? expectedReadyBytes
      : readRegularFile(path.join(realRoot, 'workbench/ready.json'));
    if (readyRaw === null || claudeReadyDigest(readyRaw) !== pub.readySha256) {
      throw new Error('указатель ready.json не совпадает с записью публикации');
    }
    if (typeof pub.readyAt !== 'string' || !Number.isFinite(Date.parse(pub.readyAt))) {
      throw new Error('в готовой записи публикации нет корректного readyAt');
    }
  }
  return pub;
}

export function preparePublication({
  root,
  home = os.homedir(),
  mode = 'work',
  ready,
  readyBytes,
  packSha256 = null,
  previousPublication = undefined,
  selectedAt = null,
  knownOrchestrators = [],
  codexIncompatibleWithPrior = false,
  codexDeferred = false,
  inheritCodexIncompat = true,
}) {
  const realRoot = fs.realpathSync(root);
  if (mode !== 'work') throw new Error('неверный режим публикации: ' + mode);
  const prior = previousPublication !== undefined
    ? previousPublication
    : readPublication(realRoot, { home, mode, allowLegacyPub0: mode === 'work' });
  const prevNum = prior?.number ?? 0;
  const number = prevNum + 1;
  const packRoots = {};
  for (const [profile, dir] of Object.entries(ready.packRoots ?? {})) {
    if (profile === 'antigravity') continue;
    packRoots[profile] = dir;
  }
  const profiles = Object.keys(packRoots).sort();
  if (!profiles.length) throw new Error('в публикации нет профилей Claude');
  // T7 (П5): Carry forward unresolved Codex incompatibility across subsequent forward П4 upgrades
  // while Codex remains deferred on an older version; rollbacks pass inheritCodexIncompat: false
  // so restoring a compatible prior version never inherits the failed newer release's ban.
  const inheritedIncompat = Boolean(inheritCodexIncompat && codexDeferred && prior?.codexDeferred === true && prior?.codexIncompatibleWithPrior === true);
  const effectiveCodexIncompat = Boolean(codexIncompatibleWithPrior || inheritedIncompat);
  const pub = {
    schema: PUBLICATION_SCHEMA,
    root: realRoot,
    mode,
    number,
    previousNumber: prevNum,
    version: ready.version,
    readySha256: claudeReadyDigest(readyBytes),
    packSha256,
    packRoots,
    profiles,
    profilePermissionsVerified: Object.fromEntries(profiles.map(p => [p, true])),
    readyAt: null,
    ready: false,
    selectedAt: selectedAt ?? new Date().toISOString(),
    knownOrchestrators: [...new Set([
      ...(prior?.knownOrchestrators ?? []),
      ...(Array.isArray(knownOrchestrators) ? knownOrchestrators : []),
    ])].filter(validId).sort(),
    testIds: [],
    testPairs: {},
    conflictingTestIds: [],
    ...(effectiveCodexIncompat ? { codexIncompatibleWithPrior: true } : {}),
    ...(codexDeferred ? { codexDeferred: true } : {}),
    previous: prior ? {
      number: prior.number,
      version: prior.version,
      readySha256: prior.readySha256,
      packSha256: prior.packSha256 ?? null,
      legacyPub0: Boolean(prior.legacyPub0),
    } : null,
  };
  const file = publicationPath(realRoot);
  atomicJson(file, pub);
  const check = readPublication(realRoot, { home, mode, allowLegacyPub0: false });
  if (!check || canonical(check) !== canonical(pub)) {
    throw new Error('не удалось подтвердить запись публикации');
  }
  return pub;
}

export function setPublicationCodexDeferred(root, deferred, { home = os.homedir(), mode = 'work' } = {}) {
  const realRoot = fs.realpathSync(root);
  const pub = readPublication(realRoot, { home, mode, allowLegacyPub0: false });
  if (!pub) return null;
  const updated = { ...pub };
  if (deferred) {
    updated.codexDeferred = true;
  } else {
    delete updated.codexDeferred;
    delete updated.codexIncompatibleWithPrior;
  }
  const file = publicationPath(realRoot);
  atomicJson(file, updated);
  const check = readPublication(realRoot, { home, mode, allowLegacyPub0: false });
  if (!check || canonical(check) !== canonical(updated)) {
    throw new Error('не удалось подтвердить обновление статуса Codex в публикации');
  }
  return updated;
}

export function markPublicationReady({ root, home = os.homedir(), mode = 'work', readyAt = new Date().toISOString() }) {
  const realRoot = fs.realpathSync(root);
  const pub = readPublication(realRoot, { home, mode, allowLegacyPub0: false });
  if (!pub) throw new Error('нет подготовленной записи публикации для отметки готовности');
  if (pub.mode === 'work') {
    let activeOp = null;
    try {
      const opRaw = readRegularFile(operationPath(realRoot));
      if (opRaw !== null) activeOp = JSON.parse(opRaw);
    } catch { activeOp = null; }
    const installDir = path.join(realRoot, 'landing/install');
    if (stat(installDir)?.isDirectory()) {
      for (const name of fs.readdirSync(installDir).filter(f => f.endsWith('.progress.json'))) {
        const progress = JSON.parse(readRegularFile(path.join(installDir, name)));
        const readyByOp = Boolean(activeOp && progress.operationId === activeOp.id &&
          ['installed', 'rolled-back'].includes(activeOp.outcome) && !progress.pauseActive);
        if (readyByOp) continue;
        if (!['installed', 'rolled-back', 'superseded'].includes(progress.outcome) || progress.pauseActive) {
          throw new Error('нельзя отметить готовность публикации при незавершённой установке или активной паузе');
        }
      }
    }
  }
  const readyRaw = readRegularFile(path.join(realRoot, 'workbench/ready.json'));
  if (readyRaw === null || claudeReadyDigest(readyRaw) !== pub.readySha256) {
    throw new Error('ready.json не совпадает с подготовленной публикацией');
  }
  for (const profile of pub.profiles) {
    if (pub.profilePermissionsVerified?.[profile] !== true) {
      throw new Error('не проверены права профиля ' + profile);
    }
    const packDir = pub.packRoots[profile];
    if (!packDir || !stat(packDir)?.isDirectory()) {
      throw new Error('отсутствует каталог пакета для профиля ' + profile);
    }
  }
  const updated = { ...pub, ready: true, readyAt };
  atomicJson(publicationPath(realRoot), updated);
  const verified = readPublication(realRoot, { home, mode, allowLegacyPub0: false });
  if (!verified?.ready || verified.readyAt !== readyAt || canonical(verified) !== canonical(updated)) {
    throw new Error('не удалось подтвердить готовность записи публикации');
  }
  return verified;
}


// --- U4 Immutable read-only adoption bundles & installer verification ---

export function checkU4RuleSize(file, content) {
  const bytes = Buffer.byteLength(content, 'utf8');
  const lines = content.split('\n').length;
  if (bytes > MAX_U4_RULE_BYTES || lines > MAX_U4_RULE_LINES) {
    throw new Error(`файл правил U4 превышает предел одного Read (${bytes} Б, ${lines} строк): ${file}`);
  }
  return { bytes, lines };
}

export function prepareU4Bundle({
  root,
  publication,
  profile,
  claudeId,
  ruleContents,
  roleRecordPrefix = '',
}) {
  if (!publication?.ready || !publication.readyAt) {
    throw new Error('нельзя готовить список U4 до готовности публикации');
  }
  if (!validId(claudeId)) throw new Error('неверный Claude ID для U4');
  if (!Array.isArray(ruleContents) || !ruleContents.length) {
    throw new Error('нужен хотя бы один файл правил U4');
  }
  const dir = u4Dir(root, publication.number, profile, claudeId);
  durableDir(dir);
  const mark = crypto.randomBytes(16).toString('hex'); // 128-bit random mark
  const roleFile = path.join(dir, `role-${mark}.md`);
  const roleBody = [
    `# Запись роли публикации ${publication.number}`,
    `root: ${publication.root}`,
    `mode: ${publication.mode}`,
    `publication: ${publication.number}`,
    `version: ${publication.version}`,
    `profile: ${profile}`,
    `session: ${claudeId}`,
    `packRoot: ${publication.packRoots[profile]}`,
    `readySha256: ${publication.readySha256}`,
    `mark: ${mark}`,
    ...(roleRecordPrefix ? ['', roleRecordPrefix.trim()] : []),
    '',
  ].join('\n');
  checkU4RuleSize(roleFile, roleBody);
  writeReadOnlyFile(roleFile, roleBody);

  const rules = [];
  for (let i = 0; i < ruleContents.length; i++) {
    const file = path.join(dir, `rule-${i + 1}.md`);
    let body = String(ruleContents[i]);
    if (i === ruleContents.length - 1) {
      // Only the last rule file names the unique role record path.
      body = body.replace(/\s*$/u, '') + '\n\nЗапись роли этой публикации: `' + roleFile + '`\n';
    }
    const { bytes, lines } = checkU4RuleSize(file, body);
    writeReadOnlyFile(file, body);
    rules.push({ file, sha256: sha(body), bytes, lines });
  }

  const listFile = path.join(dir, 'list.md');
  const listBody = [
    `# Список правил публикации ${publication.number}`,
    `Публикация: ${publication.number} (${publication.version}, ${profile})`,
    'Прочитай каждый файл правил целиком одним вызовом Read по порядку, затем запись роли из последнего правила. После чтения закончи ход молча (`<!-- linear:status:quiet -->`), владельцу ничего не пиши.',
    '',
    ...rules.map((r, idx) => `${idx + 1}. ${r.file}`),
    '',
  ].join('\n');
  checkU4RuleSize(listFile, listBody);
  writeReadOnlyFile(listFile, listBody);

  const manifest = {
    schema: PUBLICATION_SCHEMA,
    root: publication.root,
    mode: publication.mode,
    publicationNumber: publication.number,
    version: publication.version,
    profile,
    claudeId,
    readySha256: publication.readySha256,
    readyAt: publication.readyAt,
    packRoot: publication.packRoots[profile],
    mark,
    list: { file: listFile, sha256: sha(listBody), bytes: Buffer.byteLength(listBody, 'utf8') },
    rules,
    role: { file: roleFile, sha256: sha(roleBody), bytes: Buffer.byteLength(roleBody, 'utf8') },
  };
  const mFile = u4ManifestPath(root, publication.number, profile, claudeId);
  writeReadOnlyFile(mFile, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

export function readU4Bundle(root, pubNumber, profile, claudeId) {
  const file = u4ManifestPath(root, pubNumber, profile, claudeId);
  const raw = readRegularFile(file);
  if (raw === null) return null;
  let manifest;
  try { manifest = JSON.parse(raw); }
  catch { throw new Error('повреждён манифест U4: ' + file); }
  if (!manifest || manifest.publicationNumber !== pubNumber || manifest.profile !== profile || manifest.claudeId !== claudeId) {
    throw new Error('не совпадает манифест U4: ' + file);
  }
  return manifest;
}

// Parse main chat journal events across compaction boundaries without losing
// pre-compaction Read calls and results.
export function readJournalToolEvents(journalFile, expectedSessionId) {
  const raw = readRegularFile(journalFile, { allowMultiLink: true });
  if (raw === null) throw new Error('отсутствует журнал главного чата');
  const events = [];
  const seenCalls = new Set();
  const seenResults = new Set();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const sid = row.sessionId ?? row.session_id;
    if (expectedSessionId && sid && sid !== expectedSessionId) {
      throw new Error('другая сессия в журнале главного чата');
    }
    if (row.agentId !== undefined && row.agentId !== null) continue;
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    if (row.type === 'assistant') {
      if (row.message?.model === '<synthetic>') continue;
      for (const part of content) {
        if (part?.type !== 'tool_use' || !part.id || seenCalls.has(part.id)) continue;
        seenCalls.add(part.id);
        events.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input ?? {}, row });
      }
    } else if (row.type === 'user') {
      for (const part of content) {
        if (part?.type !== 'tool_result' || !part.tool_use_id || seenResults.has(part.tool_use_id)) continue;
        seenResults.add(part.tool_use_id);
        events.push({
          type: 'tool_result',
          tool_use_id: part.tool_use_id,
          is_error: Boolean(part.is_error),
          content: part.content,
          row,
        });
      }
    }
  }
  return events;
}

// Verify contiguous read-only U4 chain (list -> every rule whole -> role record)
// inside the main chat transcript. Survives auto-compaction. Supports both
// toolUseResult.file.content and line-numbered text (tab/arrow) via fullRead.
export function verifyU4Chain(u4, journalFile, claudeId) {
  if (!u4 || !u4.list || !Array.isArray(u4.rules) || !u4.rules.length || !u4.role) {
    return { complete: false, failed: true, reads: [], nextIndex: 0, reason: 'нет списка правил U4' };
  }
  // Verify on-disk U4 files still match manifest and size limits.
  const expected = expectedReads(u4);
  for (const item of expected) {
    const content = readRegularFile(item.file);
    if (content === null) {
      return { complete: false, failed: true, reads: [], nextIndex: 0, reason: 'отсутствует файл U4: ' + item.file };
    }
    try { checkU4RuleSize(item.file, content); }
    catch (error) {
      return { complete: false, failed: true, reads: [], nextIndex: 0, reason: error.message };
    }
    if (sha(content) !== item.sha256) {
      return { complete: false, failed: true, reads: [], nextIndex: 0, reason: 'изменён файл U4: ' + item.file };
    }
  }

  let events;
  try { events = readJournalToolEvents(journalFile, claudeId); }
  catch (error) {
    return { complete: false, failed: true, reads: [], nextIndex: 0, reason: error.message };
  }

  // Find the start of the U4 chain (Read(u4.list.file)) — may occur anywhere in
  // the session (e.g. after earlier work on previous publication, or before compaction).
  const firstIdx = events.findIndex(e => e.type === 'tool_use' && reading(e, expected[0]));
  if (firstIdx < 0) {
    return { complete: false, failed: false, reads: [], nextIndex: 0, next: 'list', reason: null };
  }

  // Walk from the first Read(list) forward. Ignore unrelated events ONLY before firstIdx;
  // once the U4 chain starts, require contiguous ordered full-file Reads with no Bash/writes/extras.
  const reads = [];
  let cursor = firstIdx;
  for (let step = 0; step < expected.length; step++) {
    const kind = step === 0 ? 'list' : step === expected.length - 1 ? 'role' : 'rules';
    if (cursor >= events.length) {
      return { complete: false, failed: false, reads, nextIndex: step, next: kind, reason: null };
    }
    const call = events[cursor++];
    if (!reading(call, expected[step])) {
      return { complete: false, failed: true, reads, nextIndex: step, next: kind, reason: 'нарушен порядок или состав цепочки чтения U4' };
    }
    if (cursor >= events.length) {
      return { complete: false, failed: false, reads, nextIndex: step, next: kind, pendingCall: call.id, reason: null };
    }
    const res = events[cursor++];
    if (res.type !== 'tool_result' || res.tool_use_id !== call.id) {
      return { complete: false, failed: true, reads, nextIndex: step, next: kind, reason: 'лишний или параллельный вызов в цепочке U4' };
    }
    if (res.is_error) {
      return { complete: false, failed: true, reads, nextIndex: step, next: kind, deniedCall: call.id, reason: 'отказ инструмента при чтении U4' };
    }
    if (!fullRead(res, expected[step])) {
      return { complete: false, failed: true, reads, nextIndex: step, next: kind, reason: 'неполное или несовпавшее чтение файла U4' };
    }
    reads.push({
      kind: expected[step].kind,
      call: call.id,
      file: expected[step].file,
      sha256: expected[step].sha256,
      timestamp: res.row?.timestamp ?? null,
    });
  }
  return {
    complete: true,
    failed: false,
    reads,
    nextIndex: expected.length,
    next: 'done',
    lastCall: reads.at(-1).call,
    lastResultAt: Date.parse(reads.at(-1).timestamp),
    endIndex: cursor,
    reason: null,
  };
}

// Installer-only writer: verifies U4 chain and persists adoption record.
export function recordAdoption({ root, publication, profile, claudeId, journalFile, clock = null }) {
  if (!publication?.ready || !publication.readyAt) {
    throw new Error('нельзя записать принятие до готовности публикации');
  }
  const u4 = readU4Bundle(root, publication.number, profile, claudeId);
  if (!u4) {
    throw new Error(`нет подготовленного списка U4 для этой сессии и публикации ${publication.number}; если чат стал оркестратором после установки, откройте новый чат`);
  }
  if (u4.readySha256 !== publication.readySha256 || u4.packRoot !== publication.packRoots[profile]) {
    throw new Error('список U4 не соответствует текущей публикации');
  }
  const chain = verifyU4Chain(u4, journalFile, claudeId);
  if (!chain.complete) {
    throw new Error('цепочка чтения U4 не подтверждена: ' + (chain.reason ?? 'не завершена'));
  }
  const record = {
    schema: ADOPTION_SCHEMA,
    root: publication.root,
    mode: publication.mode,
    publicationNumber: publication.number,
    version: publication.version,
    profile,
    claudeId,
    readySha256: publication.readySha256,
    packRoot: publication.packRoots[profile],
    adoptedAt: new Date().toISOString(),
    clock,
    reads: chain.reads,
  };
  const file = adoptionPath(root, publication.number, claudeId);
  atomicJson(file, record);
  const check = readAdoption(root, publication.number, claudeId);
  if (!check || canonical(check) !== canonical(record)) {
    throw new Error('не удалось подтвердить запись принятия');
  }
  // If an open operation is collecting adoptions for this exact ready publication and EVERY
  // selected transitioning session now has a valid adoption record, close collection automatically.
  try {
    const opFile = operationPath(root);
    const opRaw = readRegularFile(opFile);
    if (opRaw !== null) {
      const op = JSON.parse(opRaw);
      const pubMatches = op?.open === true && op.phase === 'collecting' && !op.collected &&
        op.readyAt === publication.readyAt &&
        (op.publicationNumber === publication.number || op.rollbackIntent?.publicationNumber === publication.number);
      if (pubMatches) {
        const expected = Array.isArray(op.selected?.sessions) && op.selected.sessions.length
          ? op.selected.sessions
          : (op.selected?.sessionIds ?? []).map(id => ({ claudeId: id, profile: null }));
        const allAdopted = expected.length > 0 && expected.every(s => {
          if (s.profile) return hasValidAdoption({ root, publication, profile: s.profile, claudeId: s.claudeId });
          return (publication.profiles ?? [profile]).some(prof =>
            hasValidAdoption({ root, publication, profile: prof, claudeId: s.claudeId })
          );
        });
        if (allAdopted) {
          const closed = {
            ...op,
            open: false,
            phase: 'closed',
            collected: true,
            holdU3: false,
            locksTaken: false,
            updatedAt: new Date().toISOString(),
          };
          const historyDir = path.join(root, 'workbench/operations');
          durableDir(historyDir);
          atomicJson(path.join(historyDir, `${closed.id}.json`), closed);
          fs.unlinkSync(opFile);
          syncDir(path.dirname(opFile));
        }
      }
    }
  } catch { /* collection closeout stays fail-safe if operation file is absent or external */ }
  return record;
}

export function readAdoption(root, pubNumber, claudeId) {
  const file = adoptionPath(root, pubNumber, claudeId);
  const raw = readRegularFile(file);
  if (raw === null) return null;
  let record;
  try { record = JSON.parse(raw); }
  catch { return null; }
  if (!record || record.schema !== ADOPTION_SCHEMA || record.publicationNumber !== pubNumber || record.claudeId !== claudeId) {
    return null;
  }
  return record;
}

export function hasValidAdoption({ root, publication, profile, claudeId, journalFile = null }) {
  if (!publication?.ready || !publication.readyAt || publication.number < 1) return false;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const record = readAdoption(realRoot, publication.number, claudeId);
  if (!record) return false;
  if (record.root !== realRoot || record.mode !== publication.mode ||
      record.publicationNumber !== publication.number ||
      record.version !== publication.version ||
      record.profile !== profile ||
      record.readySha256 !== publication.readySha256 ||
      record.packRoot !== publication.packRoots[profile]) {
    return false;
  }
  if (journalFile) {
    const u4 = readU4Bundle(realRoot, publication.number, profile, claudeId);
    if (!u4) return false;
    const chain = verifyU4Chain(u4, journalFile, claudeId);
    if (!chain.complete) return false;
  }
  return true;
}


// Exact command shape emitted by the only released format of buildU3HookEntry (MONO-922, c004de70):
// `/bin/sh -c '<6 or 9 fixed lines starting with # mono-workbench-u3:<tag> and ending with workbench-boundary.mjs ... --expected-sid "$sid" || exit 2>'`
const SHELL_SINGLE_QUOTED = "'(?:[^']|'\\\\'')+'";
const MONO_U3_COMMAND_WRAPPER_RE = new RegExp(`^/bin/sh -c ${SHELL_SINGLE_QUOTED}$`, 'u');
const MONO_U3_HEADER_RE = /^# mono-workbench-u3:([\w:.-]+)$/u;
const MONO_U3_SID_RE = new RegExp(
  `^sid=\\$\\(printf '%s' "\\$input" \\| ${SHELL_SINGLE_QUOTED} -er '\\.session_id \\| strings \\| select\\(length > 0\\)' 2>/dev/null\\) \\|\\| exit 2$`,
  'u',
);
const MONO_U3_CASE_ARMS_RE = /^  '[\w-]+'(?:\|'[\w-]+')*\) ;;$/u;
const MONO_U3_EXEC_RE = new RegExp(
  `^printf '%s' "\\$input" \\| ${SHELL_SINGLE_QUOTED} '(?:[^']|'\\\\'')*workbench-boundary\\.mjs' --root ${SHELL_SINGLE_QUOTED} --mono-root ${SHELL_SINGLE_QUOTED} --profile ${SHELL_SINGLE_QUOTED} --config-dir ${SHELL_SINGLE_QUOTED} --mode '(?:work|probe)' --expected-sid "\\$sid" \\|\\| exit 2$`,
  'u',
);

function isMonoU3HookCommand(hook, tag = null) {
  if (!hook || typeof hook !== 'object') return false;
  if (hook.type !== 'command' || typeof hook.command !== 'string') return false;
  const cmd = hook.command;
  if (!MONO_U3_COMMAND_WRAPPER_RE.test(cmd)) return false;
  const body = cmd.slice("/bin/sh -c '".length, -1).replaceAll("'\\''", "'");
  const lines = body.split('\n');
  if (lines.length !== 6 && lines.length !== 9) return false;
  const header = MONO_U3_HEADER_RE.exec(lines[0]);
  if (!header) return false;
  if (tag !== null && header[1] !== tag) return false;
  if (lines[1] !== 'input=$(cat) || exit 2') return false;
  if (lines[2] !== '[ -n "$input" ] || exit 2') return false;
  if (!MONO_U3_SID_RE.test(lines[3])) return false;
  if (lines.length === 6) {
    if (lines[4] !== 'exit 0') return false;
    return MONO_U3_EXEC_RE.test(lines[5]);
  }
  if (lines[4] !== 'case "$sid" in') return false;
  if (!MONO_U3_CASE_ARMS_RE.test(lines[5])) return false;
  if (lines[6] !== '  *) exit 0 ;;') return false;
  if (lines[7] !== 'esac') return false;
  return MONO_U3_EXEC_RE.test(lines[8]);
}

export function isTaggedU3Entry(entry, tag = null) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.matcher !== '.*' || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some(hook => isMonoU3HookCommand(hook, tag));
}

function stripMatchingQuotes(token) {
  if (token.length >= 2 && ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"')))) {
    return token.slice(1, -1);
  }
  return token;
}

// Exact PreCompact command prescribed by Mono's orchestrate SKILL.md since MONO-34 (da3933b2):
// matcher: "auto", type: "command", command: "bash <orchestrator-root>/hooks/defer-auto-compaction.sh <orchestrator-root>"
function isMonoPreCompactHookCommand(hook) {
  if (!hook || typeof hook !== 'object') return false;
  if (hook.type !== 'command' || typeof hook.command !== 'string') return false;
  const trimmed = hook.command.trim();
  const match = /^bash\s+((?:'[^'\r\n]+'|"[^"\r\n]+"|[^\s"'`;&|<>()]+))\s+((?:'[^'\r\n]+'|"[^"\r\n]+"|[^\s"'`;&|<>()]+))$/u.exec(trimmed);
  if (!match) return false;
  const scriptPath = stripMatchingQuotes(match[1]);
  const argRoot = stripMatchingQuotes(match[2]).replace(/\/+$/, '');
  const suffix = '/hooks/defer-auto-compaction.sh';
  if (!scriptPath.endsWith(suffix)) return false;
  const scriptRoot = scriptPath.slice(0, -suffix.length).replace(/\/+$/, '');
  if (!scriptRoot || scriptRoot !== argRoot) return false;
  return /^(?:~|\/).*\/\.mono-agent-workflow\/orchestrator\/[^/]+$/u.test(scriptRoot);
}

export function isLegacyMonoPreCompactEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.matcher !== 'auto' || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some(hook => isMonoPreCompactHookCommand(hook));
}

// SHA-256 of the only released version of orchestrator-compaction-hook.sh (MONO-34 da3933b2 through MONO-857 daf3005b).
export const RELEASED_COMPACTION_HOOK_SHA256 = new Set([
  '61f04aadce7e06e9a0c8ccdbbac71bb4c445a62318e36c5c0bff81bc017e2ac2',
]);
export const RETIRED_COMPACTION_HOOK_SCRIPT = [
  '#!/bin/sh',
  '# Mono compaction deferral hook retired (MONO-1122); always allow compaction.',
  'cat >/dev/null 2>&1 || true',
  "printf '{}\\n'",
  '',
].join('\n');
export const LEGACY_SETTINGS_MAX_ATTEMPTS = 5;


function writeFileTempWithMode(file, content, mode) {
  const dir = path.dirname(file);
  durableDir(dir);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return temp;
}

function writeSettingsBackup(settingsFile, rawBytes, mode) {
  const candidates = [
    `${settingsFile}.pre-u3-cleanup.bak`,
    `${settingsFile}.pre-u3-cleanup.${Date.now()}-${crypto.randomUUID().slice(0, 8)}.bak`,
  ];
  for (const target of candidates) {
    try {
      const fd = fs.openSync(target, 'wx', mode);
      try {
        fs.fchmodSync(fd, mode);
        fs.writeFileSync(fd, rawBytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      syncDir(path.dirname(target));
      return target;
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('Workbench: не удалось создать резервную копию ' + settingsFile);
}

function filterHookList(list, expectedMatcher, matchesHook) {
  let count = 0;
  const filtered = [];
  for (const item of list) {
    if (item && typeof item === 'object' && item.matcher === expectedMatcher && Array.isArray(item.hooks)) {
      const keptHooks = item.hooks.filter(hook => !matchesHook(hook));
      if (keptHooks.length === item.hooks.length) {
        filtered.push(item);
      } else {
        count += item.hooks.length - keptHooks.length;
        if (keptHooks.length > 0) filtered.push({ ...item, hooks: keptHooks });
      }
    } else {
      filtered.push(item);
    }
  }
  return { filtered, count };
}

// Removes exact Mono-generated legacy `# mono-workbench-u3:` PreToolUse entries (and optionally
// Mono's exact PreCompact deferral entries) while keeping every foreign hook and setting untouched.
// Preserves exact file mode via fchmod, creates a byte-exact backup before modifying, and re-checks
// file bytes immediately before rename to avoid overwriting concurrent Claude writes (up to maxAttempts).
export function removeLegacyU3Hooks(settingsFile, {
  tag = null,
  includePreCompact = false,
  backup = true,
  removeEmptyFile = false,
  preserveHooks = false,
  preservePreToolUse = false,
  maxAttempts = LEGACY_SETTINGS_MAX_ATTEMPTS,
  beforeRename = null,
} = {}) {
  const dir = path.dirname(settingsFile);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const info = stat(settingsFile);
    if (!info || !info.isFile()) return { file: settingsFile, changed: false, removed: 0, backup: null };
    const rawBytes = fs.readFileSync(settingsFile);
    const raw = rawBytes.toString('utf8');
    let doc;
    try { doc = JSON.parse(raw); }
    catch (error) {
      return { file: settingsFile, changed: false, removed: 0, backup: null, error: `неверный JSON: ${error.message}` };
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { file: settingsFile, changed: false, removed: 0, backup: null };
    }

    const nextDoc = structuredClone(doc);
    let removed = 0;

    const preList = Array.isArray(doc?.hooks?.PreToolUse) ? doc.hooks.PreToolUse : null;
    if (preList) {
      const { filtered, count } = filterHookList(preList, '.*', hook => isMonoU3HookCommand(hook, tag));
      if (count > 0) {
        removed += count;
        if (filtered.length > 0 || preservePreToolUse) nextDoc.hooks.PreToolUse = filtered;
        else delete nextDoc.hooks.PreToolUse;
      }
    }

    if (includePreCompact) {
      const compactList = Array.isArray(doc?.hooks?.PreCompact) ? doc.hooks.PreCompact : null;
      if (compactList) {
        const { filtered, count } = filterHookList(compactList, 'auto', isMonoPreCompactHookCommand);
        if (count > 0) {
          removed += count;
          if (filtered.length > 0) nextDoc.hooks.PreCompact = filtered;
          else delete nextDoc.hooks.PreCompact;
        }
      }
    }

    if (removed === 0) return { file: settingsFile, changed: false, removed: 0, backup: null };

    if (nextDoc.hooks && !Object.keys(nextDoc.hooks).length && !preserveHooks) {
      delete nextDoc.hooks;
    }

    const mode = (info.mode & 0o777) || 0o600;
    if (removeEmptyFile && !Object.keys(nextDoc).length) {
      if (typeof beforeRename === 'function') beforeRename({ attempt, settingsFile, stage: 'unlink' });
      const currentInfo = stat(settingsFile);
      if (!currentInfo || !currentInfo.isFile()) return { file: settingsFile, changed: false, removed: 0, backup: null };
      if (!fs.readFileSync(settingsFile).equals(rawBytes)) continue;
      const backupFile = backup ? writeSettingsBackup(settingsFile, rawBytes, mode) : null;
      if (!fs.readFileSync(settingsFile).equals(rawBytes)) {
        if (backupFile) try { fs.rmSync(backupFile, { force: true }); } catch { /* ignore */ }
        continue;
      }
      fs.unlinkSync(settingsFile);
      syncDir(dir);
      return { file: settingsFile, changed: true, removed, backup: backupFile };
    }

    const temp = writeFileTempWithMode(settingsFile, JSON.stringify(nextDoc, null, 2) + '\n', mode);
    let backupFile = null;
    try {
      if (typeof beforeRename === 'function') beforeRename({ attempt, settingsFile, temp });
      const currentInfo = stat(settingsFile);
      if (!currentInfo || !currentInfo.isFile()) {
        fs.rmSync(temp, { force: true });
        return { file: settingsFile, changed: false, removed: 0, backup: null };
      }
      if (!fs.readFileSync(settingsFile).equals(rawBytes)) {
        fs.rmSync(temp, { force: true });
        continue;
      }
      if (backup) {
        backupFile = writeSettingsBackup(settingsFile, rawBytes, mode);
        if (!fs.readFileSync(settingsFile).equals(rawBytes)) {
          fs.rmSync(temp, { force: true });
          try { fs.rmSync(backupFile, { force: true }); } catch { /* ignore */ }
          continue;
        }
      }
      fs.renameSync(temp, settingsFile);
      syncDir(dir);
      return { file: settingsFile, changed: true, removed, backup: backupFile };
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  return {
    file: settingsFile,
    changed: false,
    removed: 0,
    backup: null,
    deferred: true,
    warning: `файл ${settingsFile} изменялся параллельно (${maxAttempts} попыток); оставлен без изменений, хук будет снят при следующем обновлении`,
  };
}

// Replaces an exact released copy of Mono's defer-auto-compaction.sh with a harmless allow-all no-op.
// Files with modified or unknown contents are never touched.
export function neutralizeLegacyCompactionHook(hookFile, {
  maxAttempts = LEGACY_SETTINGS_MAX_ATTEMPTS,
  beforeRename = null,
} = {}) {
  const dir = path.dirname(hookFile);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const info = stat(hookFile);
    if (!info || !info.isFile()) return { file: hookFile, changed: false };
    const rawBytes = fs.readFileSync(hookFile);
    if (!RELEASED_COMPACTION_HOOK_SHA256.has(sha(rawBytes))) {
      return { file: hookFile, changed: false };
    }
    const mode = (info.mode & 0o777) || 0o755;
    const temp = writeFileTempWithMode(hookFile, RETIRED_COMPACTION_HOOK_SCRIPT, mode);
    try {
      if (typeof beforeRename === 'function') beforeRename({ attempt, hookFile, temp });
      const currentInfo = stat(hookFile);
      if (!currentInfo || !currentInfo.isFile()) {
        fs.rmSync(temp, { force: true });
        return { file: hookFile, changed: false };
      }
      if (!fs.readFileSync(hookFile).equals(rawBytes)) {
        fs.rmSync(temp, { force: true });
        continue;
      }
      fs.renameSync(temp, hookFile);
      syncDir(dir);
      return { file: hookFile, changed: true };
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }
  return {
    file: hookFile,
    changed: false,
    deferred: true,
    warning: `файл ${hookFile} изменялся параллельно (${maxAttempts} попыток); оставлен без изменений, будет обновлён при следующем обновлении`,
  };
}


export function locateSessionJournal(configDir, claudeId, cwd = null) {
  if (!configDir || !validId(claudeId)) return null;
  const projDir = path.join(configDir, 'projects');
  if (!stat(projDir)?.isDirectory()) return null;
  if (cwd) {
    const slug = path.resolve(cwd).replace(/[^A-Za-z0-9-]/gu, '-');
    const direct = path.join(projDir, slug, `${claudeId}.jsonl`);
    if (stat(direct)?.isFile()) return fs.realpathSync(direct);
  }
  for (const sub of fs.readdirSync(projDir, { withFileTypes: true })) {
    if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
    const candidate = path.join(projDir, sub.name, `${claudeId}.jsonl`);
    if (stat(candidate)?.isFile()) return fs.realpathSync(candidate);
  }
  return null;
}

