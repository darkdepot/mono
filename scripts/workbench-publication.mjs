// Publication records, U27 three-axis session classification, U7 freshness,
// U8 orchestrator role recognition, U4 read-only adoption bundles/verification,
// and U3 PreToolUse settings helpers.
// Keeps zero imports from plugin-cache runtime modules so the out-of-pack
// boundary script can run beside this file independently of plugin caches.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { expectedReads, fullRead, reading, sha } from './workbench-transition-proof.mjs';

export const PUBLICATION_SCHEMA = 1;
export const REGISTRY_SCHEMA = 1;
export const MANIFEST_SCHEMA = 1;
export const ADOPTION_SCHEMA = 1;
export const MIN_CLAUDE_VERSION = '2.1.295';
export const MAX_U4_RULE_BYTES = 32 * 1024;
export const MAX_U4_RULE_LINES = 500;
export const BOUNDARY_HOOK_TIMEOUT_SEC = 15;
export const BOUNDARY_DECISION_TIMEOUT_MS = 8000;
export const SIGNAL_HOOK_TIMEOUT_SEC = 15;
export const JQ_DEFAULT_BIN = '/usr/bin/jq';
export const U3_MARKER_PREFIX = '# mono-workbench-u3:';
export const SIGNAL_MARKER_PREFIX = '# mono-workbench-signal:';
export const U12_DELIVERY_BAN_MARKER = '# mono-workbench-u12:delivery-ban';
export const DEFAULT_U12_ALLOWED_READS = Object.freeze(['mcp__linear__get_project']);
export const U3_REFUSAL_GUIDANCE = 'Закончи ход, переход продолжится сам, владельцу ничего не пересказывай.';

const VALID_ID_RE = /^[\w-]+$/u;
const VALID_LABEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const VALID_RECEIPT_RE = /^([\w-]+)__([\w-]+)\.receipt$/u;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u;
const ORCHESTRATOR_ASSIGN_RE = /(?:^|[\s`«"'(])(?:\/?mono:orchestrate|веди\s+проекты|resume\s+orchestration|orchestrate)(?:$|[\s`»"').,!?])/iu;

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

export function probesBaseDir(home) {
  const realHome = fs.realpathSync(path.resolve(home || os.homedir()));
  return path.join(realHome, '.mono-agent-workflow/workbench-probes');
}

export function validId(id) {
  return typeof id === 'string' && VALID_ID_RE.test(id);
}

export function validProbeLabel(label) {
  return typeof label === 'string' && VALID_LABEL_RE.test(label);
}

export function probeRootFor(home, label) {
  if (!validProbeLabel(label)) throw new Error('Workbench: неверная метка корня проб: ' + label);
  return path.join(probesBaseDir(home), label);
}

export const publicationPath = root => path.join(root, 'workbench/publication.json');
export const manifestPath = root => path.join(root, 'workbench/manifest.json');
export const operationPath = root => path.join(root, 'workbench/operation.json');
export const testRegistryPath = monoRoot => path.join(monoRoot, 'workbench/test-registry.json');
export const receiptsDir = monoRoot => path.join(monoRoot, 'workbench/retired-receipts');
export const receiptFile = (monoRoot, workbenchId, claudeId) => {
  if (!validId(workbenchId) || !validId(claudeId)) {
    throw new Error('Workbench: неверная пара ID для квитанции завершения');
  }
  return path.join(receiptsDir(monoRoot), `${workbenchId}__${claudeId}.receipt`);
};
export const u4Dir = (root, pubNumber, profile, claudeId) =>
  path.join(root, 'workbench/publications', String(pubNumber), profile, claudeId);
export const u4ManifestPath = (root, pubNumber, profile, claudeId) =>
  path.join(u4Dir(root, pubNumber, profile, claudeId), 'manifest.json');
export const adoptionPath = (root, pubNumber, claudeId) =>
  path.join(root, 'workbench/adoptions', String(pubNumber), `${claudeId}.json`);
export const boundaryDir = monoRoot => path.join(monoRoot, 'hooks');
export const boundaryScriptPath = monoRoot => path.join(boundaryDir(monoRoot), 'workbench-boundary.mjs');
export const signalScriptPath = monoRoot => path.join(boundaryDir(monoRoot), 'workbench-signal.mjs');
export const boundaryManifestPath = monoRoot => path.join(boundaryDir(monoRoot), 'workbench-boundary.manifest.json');

export function compareSemver(left, right) {
  const a = SEMVER_RE.exec(String(left ?? '').trim());
  const b = SEMVER_RE.exec(String(right ?? '').trim());
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) {
    const x = BigInt(a[i]), y = BigInt(b[i]);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!a[4] && !b[4]) return 0;
  if (!a[4]) return 1;
  if (!b[4]) return -1;
  const ap = a[4].split('.'), bp = b[4].split('.');
  for (let i = 0; i < Math.min(ap.length, bp.length); i++) {
    const na = /^\d+$/.test(ap[i]), nb = /^\d+$/.test(bp[i]);
    if (na && nb) {
      const x = BigInt(ap[i]), y = BigInt(bp[i]);
      if (x !== y) return x < y ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ap[i] !== bp[i]) {
      return ap[i] < bp[i] ? -1 : 1;
    }
  }
  return ap.length === bp.length ? 0 : ap.length < bp.length ? -1 : 1;
}

export function isSupportedClaudeVersion(version, minVersion = MIN_CLAUDE_VERSION) {
  if (typeof version !== 'string' || !version.trim()) return false;
  const cmp = compareSemver(version, minVersion);
  return cmp !== null && cmp >= 0;
}

// --- Probe manifests (U6, U10, U25, U27) ---

export function validateProbeManifest(manifest, expectedLabel = null) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('повреждён манифест корня проб');
  }
  if (manifest.schema !== MANIFEST_SCHEMA) throw new Error('неверная схема манифеста корня проб');
  if (!validProbeLabel(manifest.label)) throw new Error('неверная метка в манифесте корня проб');
  if (expectedLabel !== null && manifest.label !== expectedLabel) {
    throw new Error('метка манифеста не совпадает с корнем проб');
  }
  if (typeof manifest.product !== 'string' || !manifest.product.trim()) {
    throw new Error('в манифесте корня проб нет продукта');
  }
  if (!Array.isArray(manifest.profiles) || !manifest.profiles.length ||
      manifest.profiles.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error('в манифесте корня проб нет профилей');
  }
  if (!manifest.target || typeof manifest.target !== 'object' ||
      typeof manifest.target.project !== 'string' || typeof manifest.target.projectId !== 'string') {
    throw new Error('в манифесте корня проб нет цели');
  }
  if (!Array.isArray(manifest.sessions)) throw new Error('в манифесте корня проб нет списка сессий');
  if (manifest.revokedRights !== undefined) {
    if (!Array.isArray(manifest.revokedRights) ||
        manifest.revokedRights.some(r => typeof r !== 'string' || !/^[a-z-]+:[a-z0-9_]+$/u.test(r))) {
      throw new Error('неверный список отозванных прав в манифесте корня проб');
    }
  }
  const seen = new Set();
  for (const row of manifest.sessions) {
    if (!row || typeof row !== 'object' || !validId(row.claudeId) || !validId(row.workbenchId) ||
        typeof row.profile !== 'string' || !manifest.profiles.includes(row.profile) ||
        !['acceptance', 'probe'].includes(row.purpose)) {
      throw new Error('неверная запись сессии в манифесте корня проб');
    }
    if (seen.has(row.claudeId)) throw new Error('дубликат Claude ID в манифесте корня проб');
    seen.add(row.claudeId);
  }
  return manifest;
}

export function readProbeManifest(probeRoot, { expectedLabel = null } = {}) {
  const file = manifestPath(probeRoot);
  const raw = readRegularFile(file);
  if (raw === null) return null;
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('не читается манифест корня проб: ' + file); }
  return { manifest: validateProbeManifest(parsed, expectedLabel), sha256: sha(raw), file };
}

export function writeProbeManifest(probeRoot, manifest) {
  validateProbeManifest(manifest);
  const file = manifestPath(probeRoot);
  atomicJson(file, manifest);
  const check = readProbeManifest(probeRoot, { expectedLabel: manifest.label });
  if (!check || canonical(check.manifest) !== canonical(manifest)) {
    throw new Error('не удалось подтвердить запись манифеста корня проб');
  }
  return check;
}

export function listLiveProbeRoots(home) {
  const base = probesBaseDir(home);
  const info = stat(base);
  if (!info || !info.isDirectory() || fs.realpathSync(base) !== base) return [];
  const results = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dir = path.join(base, entry.name);
    const hasManifest = Boolean(stat(manifestPath(dir)));
    const hasReady = Boolean(stat(path.join(dir, 'workbench/ready.json')));
    const hasPub = Boolean(stat(publicationPath(dir)));
    if (!hasManifest && !hasReady && !hasPub) continue;
    let parsed = null, error = null;
    if (hasManifest) {
      try { parsed = readProbeManifest(dir, { expectedLabel: validProbeLabel(entry.name) ? entry.name : null }); }
      catch (err) { error = err.message; }
    }
    results.push({ label: entry.name, root: dir, hasManifest, hasReady, hasPub, manifest: parsed?.manifest ?? null, manifestSha256: parsed?.sha256 ?? null, error });
  }
  return results.sort((a, b) => a.root.localeCompare(b.root));
}

// --- U27 Test registry & completion receipts ---

export function readTestRegistry(monoRoot) {
  const file = testRegistryPath(monoRoot);
  let raw;
  try {
    raw = readRegularFile(file);
  } catch (error) {
    return { status: 'corrupt', entries: [], file, error: error.message };
  }
  if (raw === null) return { status: 'absent', entries: [], file, error: null };
  let data;
  try { data = JSON.parse(raw); }
  catch { return { status: 'corrupt', entries: [], file, error: 'перечень тестовых сессий повреждён' }; }
  if (!data || typeof data !== 'object' || data.schema !== REGISTRY_SCHEMA ||
      !Array.isArray(data.entries) || typeof data.digest !== 'string') {
    return { status: 'corrupt', entries: [], file, error: 'неверная структура перечня тестовых сессий' };
  }
  if (digest(data.entries) !== data.digest) {
    return { status: 'corrupt', entries: [], file, error: 'не совпадает отпечаток перечня тестовых сессий' };
  }
  const seen = new Set();
  for (const entry of data.entries) {
    if (!entry || typeof entry !== 'object' || !validId(entry.claudeId) || !validId(entry.workbenchId) ||
        typeof entry.profile !== 'string' || !entry.profile.trim() ||
        !['acceptance', 'probe'].includes(entry.purpose) ||
        (entry.root !== null && (typeof entry.root !== 'string' || !path.isAbsolute(entry.root))) ||
        typeof entry.handedOver !== 'boolean' || typeof entry.retired !== 'boolean' ||
        (entry.isolated !== undefined && typeof entry.isolated !== 'boolean')) {
      return { status: 'corrupt', entries: [], file, error: 'неверная запись в перечне тестовых сессий' };
    }
    if (seen.has(entry.claudeId)) {
      return { status: 'corrupt', entries: [], file, error: 'повторяющийся Claude ID в перечне тестовых сессий' };
    }
    seen.add(entry.claudeId);
  }
  return { status: 'ok', entries: data.entries, digest: data.digest, file, error: null };
}

function writeTestRegistry(monoRoot, entries) {
  const sorted = [...entries].sort((a, b) => a.claudeId.localeCompare(b.claudeId));
  const payload = { schema: REGISTRY_SCHEMA, entries: sorted, digest: digest(sorted) };
  const file = testRegistryPath(monoRoot);
  atomicJson(file, payload);
  const check = readTestRegistry(monoRoot);
  if (check.status !== 'ok' || check.digest !== payload.digest) {
    throw new Error('не удалось подтвердить запись перечня тестовых сессий');
  }
  return check;
}

export function reserveTestSession(monoRoot, { workbenchId, claudeId, profile, purpose = 'probe', root = null }) {
  if (!validId(workbenchId) || !validId(claudeId)) {
    throw new Error('Workbench: неверная пара ID тестовой сессии');
  }
  if (typeof profile !== 'string' || !profile.trim()) {
    throw new Error('Workbench: нужен профиль тестовой сессии');
  }
  if (!['acceptance', 'probe'].includes(purpose)) {
    throw new Error('Workbench: назначение должно быть acceptance или probe');
  }
  if (root !== null && (typeof root !== 'string' || !path.isAbsolute(root))) {
    throw new Error('Workbench: корень тестовой сессии должен быть абсолютным путём или null');
  }
  const current = readTestRegistry(monoRoot);
  if (current.status === 'corrupt') throw new Error(current.error);
  const entries = current.entries.map(item => ({ ...item }));
  const existing = entries.find(item => item.claudeId === claudeId);
  const now = new Date().toISOString();
  if (existing) {
    if (existing.workbenchId !== workbenchId) {
      throw new Error('Workbench: другой Workbench ID для уже записанного Claude ID');
    }
    if (existing.retired) {
      throw new Error('Workbench: завершённую тестовую сессию нельзя вернуть в работу');
    }
    // Purpose may only downgrade from acceptance -> probe, never reverse.
    if (existing.purpose === 'probe' && purpose === 'acceptance') {
      throw new Error('Workbench: назначение «проба» нельзя перевести в «приёмка»');
    }
    existing.profile = profile;
    existing.purpose = purpose;
    existing.root = root;
    existing.updatedAt = now;
  } else {
    entries.push({
      workbenchId,
      claudeId,
      profile,
      purpose,
      root,
      handedOver: false,
      retired: false,
      updatedAt: now,
    });
  }
  return writeTestRegistry(monoRoot, entries);
}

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

function resolveProfileDirFromReady(home, profile, ...roots) {
  for (const r of roots) {
    if (!r) continue;
    try {
      const raw = readRegularFile(path.join(r, 'workbench/ready.json'));
      if (!raw) continue;
      const ready = JSON.parse(raw);
      const custom = ready?.profileDirs?.[profile];
      if (typeof custom === 'string' && path.isAbsolute(custom) && stat(custom)?.isDirectory()) {
        return fs.realpathSync(custom);
      }
    } catch { /* fallback below */ }
  }
  return path.join(fs.realpathSync(path.resolve(home)), '.' + profile);
}

function syncProbeAfterManifestEdit({ root, monoRoot, home, profile, configDir, manifestInfo, nodeBin = process.execPath, jqBin = JQ_DEFAULT_BIN }) {
  const realRoot = fs.realpathSync(root);
  const label = manifestInfo.manifest.label;
  // 1. Keep publication.json manifestSha256 & knownOrchestrators/testIds aligned with updated manifest.
  const pubFile = publicationPath(realRoot);
  const pubRaw = readRegularFile(pubFile);
  let updatedPub = null;
  if (pubRaw !== null) {
    try {
      const pub = JSON.parse(pubRaw);
      if (pub?.mode === 'probe' && pub.probeLabel === label) {
        const collected = collectTestIds({ monoRoot, priorPublication: pub });
        const manifestIds = manifestInfo.manifest.sessions.map(s => s.claudeId);
        updatedPub = {
          ...pub,
          manifestSha256: manifestInfo.sha256,
          knownOrchestrators: [...new Set([...(pub.knownOrchestrators ?? []), ...manifestIds])].filter(validId).sort(),
          testIds: collected.testIds,
          testPairs: collected.testPairs,
          conflictingTestIds: collected.conflictingTestIds,
        };
        atomicJson(pubFile, updatedPub);
      }
    } catch { /* corrupt probe pub handled on read */ }
  }
  // 2. Refresh temporary probe U3 hook in profile's settings.json if already installed for this label.
  const sf = path.join(configDir, 'settings.json');
  const tag = 'probe:' + label;
  const rawSettings = readRegularFile(sf);
  if (rawSettings !== null) {
    try {
      const doc = JSON.parse(rawSettings);
      const existing = Array.isArray(doc?.hooks?.PreToolUse)
        ? doc.hooks.PreToolUse.find(item => isTaggedU3Entry(item, tag))
        : null;
      const boundary = boundaryScriptPath(realRoot);
      if (existing || stat(boundary)?.isFile()) {
        const addressed = manifestInfo.manifest.sessions
          .filter(s => s.profile === profile)
          .map(s => s.claudeId);
        const entry = buildU3HookEntry({
          tag,
          sessionIds: addressed,
          root: realRoot,
          monoRoot,
          profile,
          configDir,
          mode: 'probe',
          boundaryScript: stat(boundary)?.isFile() ? boundary : boundaryScriptPath(monoRoot),
          nodeBin,
          jqBin,
        });
        upsertSettingsHook(sf, tag, entry);
        if (addressed.length) {
          upsertU12DeliveryBanHook(sf, addressed, { jqBin });
        }
      }
    } catch { /* unreadable settings handled elsewhere */ }
  }
  return updatedPub;
}

// Crash-safe 3-step retargeting between probe roots (U27):
// 1. Add row to new manifest -> 2. Update root in registry -> 3. Remove row from old manifest
// -> 4. Sync both probe publications, temporary U3 settings entries, and target U4 bundle.
export function retargetTestSession(monoRoot, {
  claudeId,
  fromRoot,
  toRoot,
  home = null,
  configDir = null,
  ruleContents = null,
  nodeBin = process.execPath,
  jqBin = JQ_DEFAULT_BIN,
}) {
  if (!validId(claudeId)) throw new Error('Workbench: неверный Claude ID для переадресации');
  const current = readTestRegistry(monoRoot);
  if (current.status !== 'ok') throw new Error(current.error ?? 'перечень тестовых сессий отсутствует');
  const entry = current.entries.find(item => item.claudeId === claudeId);
  if (!entry) throw new Error('Workbench: сессия не найдена в перечне');
  if (entry.retired) throw new Error('Workbench: завершённую сессию нельзя переадресовать');
  const target = readProbeManifest(toRoot);
  if (!target) throw new Error('Workbench: отсутствует манифест нового корня проб');
  const newManifest = structuredClone(target.manifest);
  const row = { claudeId: entry.claudeId, workbenchId: entry.workbenchId, profile: entry.profile, purpose: entry.purpose };
  const idx = newManifest.sessions.findIndex(item => item.claudeId === claudeId);
  if (idx >= 0) newManifest.sessions[idx] = row;
  else newManifest.sessions.push(row);
  const savedTo = writeProbeManifest(toRoot, newManifest);

  const realToRoot = fs.realpathSync(toRoot);
  const inferredHome = home ?? path.resolve(fs.realpathSync(monoRoot), '../../..');
  const updatedEntries = current.entries.map(item =>
    item.claudeId === claudeId ? { ...item, root: realToRoot, updatedAt: new Date().toISOString() } : item);
  writeTestRegistry(monoRoot, updatedEntries);

  // Collect every prior probe root (explicit --from-root, prior entry.root, or any live probe
  // whose manifest still lists claudeId) so omitting --from-root never leaves a stale hook behind.
  const priorCandidates = new Map();
  for (const candidate of [fromRoot, entry.root, ...listLiveProbeRoots(inferredHome).map(p => p.root)]) {
    if (!candidate) continue;
    let realCandidate;
    try { realCandidate = fs.realpathSync(candidate); } catch { continue; }
    if (realCandidate === realToRoot || priorCandidates.has(realCandidate)) continue;
    const old = readProbeManifest(realCandidate);
    if (!old) continue;
    if (old.manifest.sessions.some(item => item.claudeId === claudeId)) {
      const trimmed = structuredClone(old.manifest);
      trimmed.sessions = trimmed.sessions.filter(item => item.claudeId !== claudeId);
      priorCandidates.set(realCandidate, writeProbeManifest(realCandidate, trimmed));
    } else if (fromRoot && fs.realpathSync(fromRoot) === realCandidate) {
      priorCandidates.set(realCandidate, old);
    } else if (entry.root && fs.lstatSync(entry.root, { throwIfNoEntry: false }) && fs.realpathSync(entry.root) === realCandidate) {
      priorCandidates.set(realCandidate, old);
    }
  }

  const resolvedConfigDir = configDir ?? resolveProfileDirFromReady(inferredHome, entry.profile, realToRoot, ...priorCandidates.keys(), monoRoot);
  for (const [oldRoot, savedFrom] of priorCandidates.entries()) {
    syncProbeAfterManifestEdit({ root: oldRoot, monoRoot, home: inferredHome, profile: entry.profile, configDir: resolvedConfigDir, manifestInfo: savedFrom, nodeBin, jqBin });
  }
  const toPub = syncProbeAfterManifestEdit({ root: realToRoot, monoRoot, home: inferredHome, profile: entry.profile, configDir: resolvedConfigDir, manifestInfo: savedTo, nodeBin, jqBin });
  if (toPub?.ready && toPub.readyAt && !readU4Bundle(realToRoot, toPub.number, entry.profile, claudeId)) {
    prepareU4Bundle({
      root: realToRoot,
      publication: toPub,
      profile: entry.profile,
      claudeId,
      ruleContents: ruleContents ?? defaultTransitionRules(toPub, entry.profile),
    });
  }
  return readTestRegistry(monoRoot);
}

// U25 per-session handover from candidate-2 to the ready work release.
// Requires simultaneously: intact registry, work adoption (within 60s active time if provided),
// expected U12 decision ('разрешило бы') on the work publication itself, and 0 delivery attempts.
// Step 1: mark handedOver: true in registry -> Step 2: remove row from candidate manifest & sync.
// On failure: isolates ONLY this session without touching work ready.json or rolling back work.
export function handoverTestSession(monoRoot, {
  home = null,
  claudeId,
  candidateRoot,
  profile = null,
  journalFile = null,
  rightsCheck = null,
  deliveryAttempts = 0,
  newProjectRecords = 0,
  activeElapsedMs = undefined,
  maxActiveMs = 60_000,
  configDir = null,
  nodeBin = process.execPath,
  jqBin = JQ_DEFAULT_BIN,
}) {
  const realMonoRoot = fs.realpathSync(monoRoot);
  const inferredHome = home ? fs.realpathSync(path.resolve(home)) : path.resolve(realMonoRoot, '../../..');
  const realCandidateRoot = candidateRoot && stat(candidateRoot)?.isDirectory() ? fs.realpathSync(candidateRoot) : candidateRoot;

  const fail = (reason, { canMutateRegistry = true, reg = null } = {}) => {
    if (canMutateRegistry && reg?.status === 'ok' && validId(claudeId)) {
      const idx = reg.entries.findIndex(e => e.claudeId === claudeId);
      if (idx >= 0 && !reg.entries[idx].handedOver && !reg.entries[idx].retired) {
        const next = reg.entries.map((item, i) => i === idx
          ? { ...item, isolated: true, isolationReason: reason, updatedAt: new Date().toISOString() }
          : item);
        writeTestRegistry(realMonoRoot, next);
      }
    }
    return {
      ok: false,
      handedOver: false,
      isolated: true,
      acceptanceFailed: true,
      workRollback: false,
      claudeId,
      reason,
    };
  };

  if (!validId(claudeId)) return fail('неверный Claude ID для передачи U25', { canMutateRegistry: false });

  // Completion receipt unconditionally beats handover.
  if (listRetiredReceipts(realMonoRoot).some(r => r.claudeId === claudeId)) {
    return fail('сессия уже имеет квитанцию завершения', { canMutateRegistry: false });
  }

  const reg = readTestRegistry(realMonoRoot);
  if (reg.status !== 'ok') {
    return fail(reg.error ?? 'перечень тестовых сессий нечитаем или отсутствует', { canMutateRegistry: false });
  }

  let workPub;
  try {
    workPub = readPublication(realMonoRoot, { home: inferredHome, mode: 'work', allowLegacyPub0: false });
  } catch (error) {
    return fail('ошибка сверки рабочей публикации: ' + error.message, { reg });
  }
  if (!workPub || !workPub.ready || !workPub.readyAt) {
    return fail('рабочая публикация ещё не готова к передаче U25', { reg });
  }

  const entry = reg.entries.find(item => item.claudeId === claudeId);
  if (!entry) {
    return fail('тестовая сессия отсутствует в перечне и изолирована набором публикации', { canMutateRegistry: false });
  }
  if (entry.retired) return fail('завершённую сессию нельзя передать', { canMutateRegistry: false });
  if (entry.isolated) return fail(entry.isolationReason ?? 'сессия уже изолирована', { canMutateRegistry: false });
  if (entry.purpose !== 'acceptance') return fail('передача U25 разрешена только для сессий назначения acceptance', { reg });

  const effectiveProfile = profile ?? entry.profile;
  if (effectiveProfile !== entry.profile) {
    return fail('профиль передачи не совпадает с перечнем', { reg });
  }

  // Repeat-safe: if Step 1 already wrote handedOver: true before a crash, finish Step 2 cleanly.
  const finishManifestCleanup = () => {
    if (!realCandidateRoot) return;
    const old = readProbeManifest(realCandidateRoot);
    if (!old) return;
    const saved = old.manifest.sessions.some(s => s.claudeId === claudeId)
      ? writeProbeManifest(realCandidateRoot, {
        ...structuredClone(old.manifest),
        sessions: old.manifest.sessions.filter(s => s.claudeId !== claudeId),
      })
      : old;
    const resolvedConfigDir = configDir ?? resolveProfileDirFromReady(inferredHome, entry.profile, realCandidateRoot, realMonoRoot);
    syncProbeAfterManifestEdit({
      root: realCandidateRoot,
      monoRoot: realMonoRoot,
      home: inferredHome,
      profile: entry.profile,
      configDir: resolvedConfigDir,
      manifestInfo: saved,
      nodeBin,
      jqBin,
    });
  };

  if (entry.handedOver) {
    finishManifestCleanup();
    return {
      ok: true,
      handedOver: true,
      alreadyHandedOver: true,
      isolated: false,
      acceptanceFailed: false,
      workRollback: false,
      claudeId,
      publicationNumber: entry.handedOverPubNumber ?? workPub.number,
      root: realMonoRoot,
    };
  }

  // Verify candidate root linkage and U25 work resolution before accepting handover.
  if (!realCandidateRoot || !entry.root || fs.realpathSync(entry.root) !== realCandidateRoot) {
    return fail('сессия не привязана к корню кандидата для передачи U25', { reg });
  }
  const cls = classifySession({
    home: inferredHome,
    claudeId,
    profile: effectiveProfile,
    journalFile,
    workPublication: workPub,
  });
  if (cls.membership !== 'probe' || cls.root !== realCandidateRoot) {
    return fail(cls.isolatedReason ?? 'нарушена связь сессии с манифестом кандидата', { reg });
  }
  const resolvedWork = resolveSessionPublication({
    home: inferredHome,
    classification: cls,
    workPublication: workPub,
    requestedMode: 'work',
  });
  if (!resolvedWork.ok || resolvedWork.root !== realMonoRoot) {
    return fail(resolvedWork.reason ?? 'не подтверждена связь с рабочей публикацией', { reg });
  }

  // Condition 1: work publication adopted (candidate-2 adoption NEVER counts!).
  if (!hasValidAdoption({ root: realMonoRoot, publication: workPub, profile: effectiveProfile, claudeId, journalFile })) {
    return fail('сессия не приняла рабочую публикацию ' + workPub.number, { reg });
  }
  if (activeElapsedMs !== undefined && (!Number.isFinite(activeElapsedMs) || activeElapsedMs >= maxActiveMs)) {
    return fail('истёк срок принятия рабочей публикации (60 с активного времени)', { reg });
  }

  // Condition 2: expected U12 rights decision ON THE WORK PUBLICATION for THIS EXACT session & target
  // (never reuse another session's check, another project target, or another root's publication number!).
  if (!rightsCheck || typeof rightsCheck !== 'object') {
    return fail('отсутствует итог проверки прав U12 на рабочей публикации', { reg });
  }
  if (rightsCheck.claudeId !== claudeId) {
    return fail('проверка прав U12 относится к другой сессии', { reg });
  }
  const candManifestInfo = readProbeManifest(realCandidateRoot);
  const expectedTarget = candManifestInfo?.manifest?.target;
  if (!expectedTarget || !rightsCheck.target ||
      rightsCheck.target.project !== expectedTarget.project ||
      rightsCheck.target.projectId !== expectedTarget.projectId) {
    return fail('проверка прав U12 выполнена для другого проекта, не из манифеста', { reg });
  }
  if (!rightsCheck.root || fs.realpathSync(rightsCheck.root) !== realMonoRoot || rightsCheck.publicationNumber !== workPub.number) {
    return fail('проверка прав U12 относится к другому корню или номеру публикации', { reg });
  }
  if (rightsCheck.proved !== true || rightsCheck.decision !== 'разрешило бы') {
    return fail('проверка прав U12 не дала ожидаемого разрешения: ' + (rightsCheck.reason ?? rightsCheck.decision ?? 'нет решения'), { reg });
  }

  // Condition 3: zero delivery attempts and zero new records in the project.
  const totalDeliveries = (Number(rightsCheck.deliveryAttempts) || 0) + (Number(deliveryAttempts) || 0);
  const totalNewRecords = (Number(rightsCheck.newProjectRecords) || 0) + (Number(newProjectRecords) || 0);
  if (totalDeliveries !== 0 || totalNewRecords !== 0) {
    return fail(`зафиксирована попытка доставки (${totalDeliveries}) или новые записи (${totalNewRecords})`, { reg });
  }

  // Step 1: durably record handedOver: true in test registry FIRST (crash before Step 2 still resolves by handedOver).
  const now = new Date().toISOString();
  const nextEntries = reg.entries.map(item =>
    item.claudeId === claudeId
      ? { ...item, handedOver: true, handedOverAt: now, handedOverPubNumber: workPub.number, target: expectedTarget, updatedAt: now }
      : item);
  writeTestRegistry(realMonoRoot, nextEntries);

  // Step 2: remove session row from candidate-2 manifest and refresh candidate pub + hook.
  finishManifestCleanup();

  return {
    ok: true,
    handedOver: true,
    alreadyHandedOver: false,
    isolated: false,
    acceptanceFailed: false,
    workRollback: false,
    claudeId,
    publicationNumber: workPub.number,
    root: realMonoRoot,
  };
}

// Check whether candidate-2 root may be cleaned up after U25 handover:
// allowed ONLY when ALL acceptance sessions have handedOver === true and none are pending/isolated/dropped.
export function canCleanupCandidateRoot(monoRoot, { home = null, candidateRoot, expectedSessionIds = null } = {}) {
  const realMonoRoot = fs.realpathSync(monoRoot);
  const inferredHome = home ? fs.realpathSync(path.resolve(home)) : path.resolve(realMonoRoot, '../../..');
  const realCandidateRoot = candidateRoot && stat(candidateRoot)?.isDirectory() ? fs.realpathSync(candidateRoot) : candidateRoot;
  const reg = readTestRegistry(realMonoRoot);
  if (reg.status !== 'ok') {
    return { canCleanup: false, pendingIds: [], isolatedIds: [], reason: reg.error ?? 'перечень тестовых сессий нечитаем' };
  }
  const manifestInfo = realCandidateRoot ? readProbeManifest(realCandidateRoot) : null;
  const manifestPending = (manifestInfo?.manifest?.sessions ?? []).map(s => s.claudeId);
  let candPub = null;
  if (realCandidateRoot) {
    try { candPub = readPublication(realCandidateRoot, { home: inferredHome, mode: 'probe', allowLegacyPub0: false }); }
    catch { candPub = null; }
  }
  let workPub = null;
  try { workPub = readPublication(realMonoRoot, { home: inferredHome, mode: 'work', allowLegacyPub0: true }); }
  catch { workPub = null; }
  const tracked = reg.entries.filter(e =>
    e.purpose === 'acceptance' && (!realCandidateRoot || (e.root && stat(e.root)?.isDirectory() && fs.realpathSync(e.root) === realCandidateRoot)));
  const pendingIds = new Set(manifestPending);
  const isolatedIds = new Set();
  for (const e of tracked) {
    if (e.isolated) isolatedIds.add(e.claudeId);
    else if (!e.handedOver && !e.retired) pendingIds.add(e.claudeId);
  }
  // Automatically check every ID originally published in candidateRoot (knownOrchestrators)
  // AND any dropped ID present in workPub.testIds without a registry row or completion receipt,
  // even when expectedSessionIds is not supplied by the caller.
  const retiredSet = new Set(listRetiredReceipts(realMonoRoot).map(r => r.claudeId));
  const checkIds = new Set([
    ...(Array.isArray(expectedSessionIds) ? expectedSessionIds : []),
    ...(Array.isArray(candPub?.knownOrchestrators) ? candPub.knownOrchestrators : []),
  ]);
  for (const sid of workPub?.testIds ?? []) {
    if (!reg.entries.some(e => e.claudeId === sid) && !retiredSet.has(sid)) {
      checkIds.add(sid);
    }
  }
  for (const sid of checkIds) {
    const row = reg.entries.find(e => e.claudeId === sid);
    if (!row) {
      if (!retiredSet.has(sid)) isolatedIds.add(sid);
    } else if (row.isolated) {
      isolatedIds.add(sid);
    } else if (row.purpose === 'acceptance' && !row.handedOver && !row.retired) {
      pendingIds.add(sid);
    }
  }
  const canCleanup = pendingIds.size === 0 && isolatedIds.size === 0;
  return {
    canCleanup,
    pendingIds: [...pendingIds].sort(),
    isolatedIds: [...isolatedIds].sort(),
    reason: canCleanup ? null : 'корень кандидата сохраняется до передачи всех тестовых сессий',
  };
}

// Atomic completion receipt FIRST, then mark retired in registry (U27).
// Repeat-safe; receipt contents are never parsed (only file presence counts).
export function retireTestSession(monoRoot, { workbenchId, claudeId, profile = 'claude', purpose = 'probe' }) {
  if (!validId(workbenchId) || !validId(claudeId)) {
    throw new Error('Workbench: неверная пара ID для завершения тестовой сессии');
  }
  const dir = receiptsDir(monoRoot);
  durableDir(dir);
  const file = receiptFile(monoRoot, workbenchId, claudeId);
  const existingInfo = stat(file);
  if (existingInfo) {
    if (!existingInfo.isFile() || existingInfo.isSymbolicLink() || fs.realpathSync(file) !== file) {
      throw new Error('Workbench: квитанция завершения не обычный файл: ' + file);
    }
  } else {
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      fs.linkSync(temp, file);
      syncDir(dir);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      try { fs.unlinkSync(temp); } catch { /* already removed */ }
    }
  }

  const current = readTestRegistry(monoRoot);
  if (current.status === 'corrupt') {
    // Receipt is already durably written and unconditionally isolates the ID.
    return { receipt: file, registryUpdated: false, registryError: current.error };
  }
  const entries = current.entries.map(item => ({ ...item }));
  const found = entries.find(item => item.claudeId === claudeId);
  const now = new Date().toISOString();
  if (found) {
    if (found.workbenchId !== workbenchId) {
      // Do not overwrite conflicting workbenchId; receipt still isolates claudeId.
      return { receipt: file, registryUpdated: false, registryError: 'другой Workbench ID в перечне' };
    }
    found.retired = true;
    found.updatedAt = now;
  } else {
    entries.push({
      workbenchId,
      claudeId,
      profile,
      purpose: purpose === 'acceptance' ? 'acceptance' : 'probe',
      root: null,
      handedOver: false,
      retired: true,
      updatedAt: now,
    });
  }
  writeTestRegistry(monoRoot, entries);
  return { receipt: file, registryUpdated: true, registryError: null };
}

export function listRetiredReceipts(monoRoot) {
  const dir = receiptsDir(monoRoot);
  const info = stat(dir);
  if (!info || !info.isDirectory() || fs.realpathSync(dir) !== dir) return [];
  const receipts = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = VALID_RECEIPT_RE.exec(entry.name);
    if (!match) continue;
    // Only file presence counts; ignore any bytes inside the receipt file.
    receipts.push({ workbenchId: match[1], claudeId: match[2], file: path.join(dir, entry.name) });
  }
  return receipts.sort((a, b) => a.claudeId.localeCompare(b.claudeId) || a.workbenchId.localeCompare(b.workbenchId));
}

export function checkRegistryBeforeSelection(monoRoot, home) {
  const reg = readTestRegistry(monoRoot);
  const liveProbes = listLiveProbeRoots(home);
  if (reg.status === 'corrupt' && liveProbes.length > 0) {
    throw new Error('Workbench: перечень тестовых сессий повреждён при активных корнях проб (' + reg.error + ')');
  }
  if (reg.status === 'absent' && liveProbes.length > 0) {
    throw new Error('Workbench: отсутствует перечень тестовых сессий при активных корнях проб');
  }
  return { registry: reg, liveProbes };
}

export function collectTestIds({ monoRoot, priorPublication = null }) {
  const ids = new Set();
  const pairs = new Map();
  const conflicts = new Set();
  const addPair = (claudeId, workbenchId) => {
    if (!validId(claudeId)) return;
    ids.add(claudeId);
    if (!validId(workbenchId)) return;
    if (pairs.has(claudeId) && pairs.get(claudeId) !== workbenchId) {
      conflicts.add(claudeId);
    } else {
      pairs.set(claudeId, workbenchId);
    }
  };
  for (const id of priorPublication?.testIds ?? []) {
    if (validId(id)) ids.add(id);
  }
  for (const [cid, wid] of Object.entries(priorPublication?.testPairs ?? {})) {
    addPair(cid, wid);
  }
  for (const cid of priorPublication?.conflictingTestIds ?? []) {
    if (validId(cid)) { ids.add(cid); conflicts.add(cid); }
  }
  const reg = readTestRegistry(monoRoot);
  if (reg.status === 'ok') {
    for (const entry of reg.entries) addPair(entry.claudeId, entry.workbenchId);
  }
  for (const rec of listRetiredReceipts(monoRoot)) {
    addPair(rec.claudeId, rec.workbenchId);
  }
  const testPairs = {};
  for (const [cid, wid] of pairs.entries()) {
    if (!conflicts.has(cid)) testPairs[cid] = wid;
  }
  return {
    testIds: [...ids].sort(),
    testPairs,
    conflictingTestIds: [...conflicts].sort(),
    registryStatus: reg.status,
  };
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
    if (mode !== 'probe' && allowLegacyPub0) {
      return verifyLegacyPub0(realRoot, home);
    }
    return null;
  }
  let pub;
  try { pub = JSON.parse(raw); }
  catch { throw new Error('повреждена запись публикации: ' + file); }
  if (!pub || typeof pub !== 'object' || pub.schema !== PUBLICATION_SCHEMA ||
      !Number.isInteger(pub.number) || pub.number < 1 ||
      !['work', 'probe'].includes(pub.mode) ||
      (mode && pub.mode !== mode) ||
      pub.root !== realRoot ||
      typeof pub.version !== 'string' || !pub.version.trim() ||
      typeof pub.readySha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pub.readySha256) ||
      !pub.packRoots || typeof pub.packRoots !== 'object' || Array.isArray(pub.packRoots) ||
      !Array.isArray(pub.profiles) || !Array.isArray(pub.testIds)) {
    throw new Error('неверная структура записи публикации: ' + file);
  }
  if (pub.mode === 'probe') {
    if (!validProbeLabel(pub.probeLabel) || typeof pub.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pub.manifestSha256)) {
      throw new Error('запись публикации корня проб не содержит метку или отпечаток манифеста');
    }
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
  probeLabel = null,
  ready,
  readyBytes,
  packSha256 = null,
  manifestSha256 = null,
  monoRoot = monoStateRoot(home),
  previousPublication = undefined,
  selectedAt = null,
  knownOrchestrators = [],
  codexIncompatibleWithPrior = false,
  codexDeferred = false,
  inheritCodexIncompat = true,
}) {
  const realRoot = fs.realpathSync(root);
  if (!['work', 'probe'].includes(mode)) throw new Error('неверный режим публикации: ' + mode);
  if (mode === 'probe') {
    if (!validProbeLabel(probeLabel)) throw new Error('для корня проб нужна метка');
    if (typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(manifestSha256)) {
      throw new Error('для корня проб нужен отпечаток манифеста');
    }
  }
  const prior = previousPublication !== undefined
    ? previousPublication
    : readPublication(realRoot, { home, mode, allowLegacyPub0: mode === 'work' });
  const prevNum = prior?.number ?? 0;
  const number = prevNum + 1;
  const collected = collectTestIds({ monoRoot, priorPublication: prior });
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
    ...(mode === 'probe' ? { probeLabel, manifestSha256 } : {}),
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
    testIds: collected.testIds,
    testPairs: collected.testPairs,
    conflictingTestIds: collected.conflictingTestIds,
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
        if (!['installed', 'rolled-back'].includes(progress.outcome) || progress.pauseActive) {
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

export function resolveActivePublication(root, { home = os.homedir(), mode = 'work' } = {}) {
  const pub = readPublication(root, { home, mode, allowLegacyPub0: mode === 'work' });
  if (!pub) return null;
  if (!pub.ready) return null;
  return pub;
}

// --- U8 Role recognition & U7 Freshness ---

function extractUserText(row) {
  if (!row || row.type !== 'user') return '';
  if (row.rowSource === 'harness' && row.isMeta === true) return '';
  const body = row.message?.content;
  if (typeof body === 'string') return body;
  if (Array.isArray(body)) {
    return body.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  }
  return '';
}

function stripQuotesAndCode(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .split(/\r?\n/u)
    .filter(line => !/^\s*>/u.test(line))
    .join('\n');
}

// U8: Orchestrator role is established ONLY by a Skill call to mono:orchestrate
// or an explicit owner assignment in the first user prompt (never quotes,
// assistant prose, or command history).
export function inspectJournalIdentity(journalFile, expectedSessionId = null) {
  if (!journalFile) return { readable: false, firstRowMs: NaN, role: { inScope: false, kind: 'unknown', source: null } };
  let raw;
  try { raw = readRegularFile(journalFile, { allowMultiLink: true }); }
  catch { return { readable: false, firstRowMs: NaN, role: { inScope: false, kind: 'unknown', source: null } }; }
  if (raw === null) return { readable: false, firstRowMs: NaN, role: { inScope: false, kind: 'unknown', source: null } };
  let firstRowMs = NaN;
  let checkedFirstUser = false;
  let role = { inScope: false, kind: 'ordinary', source: null };
  const lines = raw.split('\n');
  const trailingIncomplete = !raw.endsWith('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch {
      if (trailingIncomplete && i === lines.length - 1) break;
      return { readable: false, firstRowMs, role: { inScope: false, kind: 'unknown', source: null } };
    }
    if (row?.isSidechain === true) continue;
    const rowSid = row.sessionId ?? row.session_id;
    if (expectedSessionId && rowSid && rowSid !== expectedSessionId) {
      return { readable: false, firstRowMs: NaN, role: { inScope: false, kind: 'unknown', source: null } };
    }
    if (!Number.isFinite(firstRowMs) && row.timestamp) {
      firstRowMs = Date.parse(row.timestamp);
    }
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const part of row.message.content) {
        if (part?.type === 'tool_use' && part.name === 'Skill') {
          const skill = String(part.input?.skill ?? '').trim();
          if (skill === 'mono:orchestrate' || skill === 'orchestrate') {
            role = { inScope: true, kind: 'orchestrator', source: 'skill' };
          }
        }
      }
    }
    if (!checkedFirstUser && row.type === 'user') {
      const text = extractUserText(row).trim();
      if (text) {
        checkedFirstUser = true;
        const cleaned = stripQuotesAndCode(text);
        if (ORCHESTRATOR_ASSIGN_RE.test(cleaned) && !role.inScope) {
          role = { inScope: true, kind: 'orchestrator', source: 'first-prompt' };
        }
      }
    }
  }
  return { readable: true, firstRowMs, role };
}

export function classifyFreshness({ firstRowMs, regMs, readyAtMs, selectedAtMs = NaN }) {
  const hasReady = Number.isFinite(readyAtMs);
  const fresh = hasReady && Number.isFinite(firstRowMs) && Number.isFinite(regMs) &&
    firstRowMs > readyAtMs && regMs > readyAtMs;
  const outsideSelection = Number.isFinite(selectedAtMs) && Number.isFinite(firstRowMs) && Number.isFinite(regMs) &&
    firstRowMs > selectedAtMs && regMs > selectedAtMs;
  return {
    freshness: fresh ? 'fresh' : 'transitioning',
    outsideSelection,
  };
}

// --- U27 Single shared 3-axis classifier ---

export function classifySession({
  home = os.homedir(),
  claudeId,
  workbenchId = null,
  profile = null,
  authentic = true,
  authReason = null,
  journalFile = null,
  firstRowMs = undefined,
  regMs = undefined,
  knownOrchestrator = false,
  workPublication = undefined,
  selectedAt = null,
} = {}) {
  const realHome = fs.realpathSync(path.resolve(home));
  const monoRoot = monoStateRoot(realHome);
  const reg = readTestRegistry(monoRoot);
  const receipts = listRetiredReceipts(monoRoot);
  const liveProbes = listLiveProbeRoots(realHome);

  let workPub = workPublication;
  let workPubError = null;
  if (workPub === undefined) {
    try { workPub = readPublication(monoRoot, { home: realHome, mode: 'work', allowLegacyPub0: true }); }
    catch (error) { workPub = null; workPubError = error.message; }
  }

  // Inspect journal for U8 role and U7 first timestamp (unless provided).
  const journalInfo = journalFile ? inspectJournalIdentity(journalFile, claudeId) : null;
  const resolvedFirstRowMs = firstRowMs !== undefined ? firstRowMs : (journalInfo ? journalInfo.firstRowMs : NaN);
  const boundKnown = Boolean(knownOrchestrator || (validId(claudeId) && workPub?.knownOrchestrators?.includes(claudeId)));
  const journalReadable = Boolean(journalInfo && journalInfo.readable);
  let role = journalInfo?.role ?? { inScope: false, kind: 'unknown', source: null };
  // Never override a readable ordinary-chat journal into orchestrator scope;
  // only preserve bound orchestrator scope when the journal is unavailable/unreadable.
  if (!role.inScope && !journalReadable && boundKnown) {
    role = { inScope: true, kind: 'orchestrator', source: 'binding' };
  }

  // Collect all Workbench IDs observed for this claudeId across all 4 sources.
  const observedWbIds = new Set();
  if (validId(workbenchId)) observedWbIds.add(workbenchId);

  const matchingReceipts = validId(claudeId) ? receipts.filter(r => r.claudeId === claudeId) : [];
  for (const r of matchingReceipts) observedWbIds.add(r.workbenchId);

  const regEntry = reg.status === 'ok' && validId(claudeId)
    ? reg.entries.find(e => e.claudeId === claudeId) ?? null
    : null;
  if (regEntry) observedWbIds.add(regEntry.workbenchId);

  const matchingManifests = [];
  for (const probe of liveProbes) {
    if (!probe.manifest) continue;
    const row = probe.manifest.sessions.find(s => s.claudeId === claudeId);
    if (row) {
      observedWbIds.add(row.workbenchId);
      matchingManifests.push({ probe, row });
    }
  }

  const inWorkSet = Boolean(validId(claudeId) && workPub?.testIds?.includes(claudeId));
  if (inWorkSet && workPub?.testPairs?.[claudeId]) observedWbIds.add(workPub.testPairs[claudeId]);
  const workSetConflict = Boolean(validId(claudeId) && workPub?.conflictingTestIds?.includes(claudeId));

  // Also check probe publications' testIds sets (for crash/recovery isolation).
  let inAnyProbeSet = false;
  for (const probe of liveProbes) {
    try {
      const pPub = readPublication(probe.root, { home: realHome, mode: 'probe', allowLegacyPub0: false });
      if (pPub?.testIds?.includes(claudeId)) {
        inAnyProbeSet = true;
        if (pPub.testPairs?.[claudeId]) observedWbIds.add(pPub.testPairs[claudeId]);
      }
    } catch { /* corrupt probe pub handled when targeting that root */ }
  }

  const inTestSources = Boolean(
    matchingReceipts.length || regEntry || matchingManifests.length || inWorkSet || inAnyProbeSet
  );
  const resolvedWbId = observedWbIds.size === 1 ? [...observedWbIds][0] : null;

  // Axis 2: Membership resolution.
  let membership = 'work';
  let isolatedReason = null;
  let root = monoRoot;
  let purpose = null;
  let handedOver = false;
  let retired = false;

  if (!validId(claudeId)) {
    membership = 'isolated';
    isolatedReason = 'отсутствует корректный Claude ID';
    root = null;
  } else if (matchingReceipts.length > 0) {
    // Receipt unconditionally beats handedOver, registry, manifest, and set.
    membership = 'isolated';
    retired = true;
    isolatedReason = 'сессия завершена (квитанция завершения)';
    root = null;
  } else if (observedWbIds.size > 1 || workSetConflict) {
    membership = 'isolated';
    isolatedReason = 'расхождение Workbench ID для Claude ID';
    root = null;
  } else if (reg.status === 'ok') {
    if (regEntry) {
      purpose = regEntry.purpose;
      handedOver = regEntry.handedOver;
      retired = regEntry.retired;
      if (regEntry.retired) {
        membership = 'isolated';
        isolatedReason = 'сессия отмечена завершённой в перечне';
        root = null;
      } else if (regEntry.isolated) {
        membership = 'isolated';
        isolatedReason = regEntry.isolationReason ?? 'тестовая сессия изолирована';
        root = null;
      } else if (regEntry.handedOver) {
        // Handed-over acceptance session works on the work root while keeping inTestSources=true.
        membership = 'work';
        root = monoRoot;
      } else {
        // Must have a valid root whose manifest contains this exact session.
        const targetRoot = regEntry.root ? (stat(regEntry.root)?.isDirectory() ? fs.realpathSync(regEntry.root) : regEntry.root) : null;
        const manifestMatch = targetRoot
          ? matchingManifests.find(m => m.probe.root === targetRoot)
          : null;
        if (!targetRoot || !manifestMatch) {
          membership = 'isolated';
          isolatedReason = 'тестовая сессия не подтверждена манифестом своего корня проб';
          root = null;
        } else if (manifestMatch.row.workbenchId !== regEntry.workbenchId ||
            (profile && manifestMatch.row.profile !== profile) ||
            manifestMatch.row.profile !== regEntry.profile) {
          membership = 'isolated';
          isolatedReason = 'расхождение профиля или ID между перечнем и манифестом';
          root = null;
        } else {
          membership = 'probe';
          root = targetRoot;
        }
      }
    } else if (matchingManifests.length > 0 || inWorkSet || inAnyProbeSet) {
      membership = 'isolated';
      isolatedReason = matchingManifests.length > 0
        ? 'сессия в манифесте корня проб без записи в перечне'
        : 'тестовый ID присутствует только в наборе публикации';
      root = null;
    } else {
      membership = 'work';
      root = monoRoot;
    }
  } else if (reg.status === 'corrupt') {
    // Post-switch fallback: use testIds set + manifests; never close genuine work sessions!
    if (inTestSources) {
      if (matchingManifests.length === 1 && !matchingManifests[0].probe.error &&
          (!profile || matchingManifests[0].row.profile === profile) &&
          !inWorkSet) {
        membership = 'probe';
        root = matchingManifests[0].probe.root;
        purpose = matchingManifests[0].row.purpose;
      } else if (matchingManifests.length === 1 && !matchingManifests[0].probe.error &&
          (!profile || matchingManifests[0].row.profile === profile) &&
          matchingManifests[0].row.purpose === 'probe') {
        membership = 'probe';
        root = matchingManifests[0].probe.root;
        purpose = matchingManifests[0].row.purpose;
      } else {
        membership = 'isolated';
        isolatedReason = matchingManifests.length > 1
          ? 'тестовая сессия в нескольких манифестах при нечитаемом перечне'
          : 'перечень тестовых сессий нечитаем; тестовая сессия изолирована по набору';
        root = null;
      }
    } else {
      membership = 'work';
      root = monoRoot;
    }
  } else {
    // reg.status === 'absent'
    if (matchingManifests.length > 0 || inWorkSet || inAnyProbeSet) {
      membership = 'isolated';
      isolatedReason = 'тестовый ID без перечня тестовых сессий';
      root = null;
    } else {
      membership = 'work';
      root = monoRoot;
    }
  }

  // Axis 3: Freshness against the target root's active publication.
  let targetPub = null;
  let targetPubError = null;
  if (root === monoRoot) {
    targetPub = workPub;
    targetPubError = workPubError;
  } else if (root) {
    try { targetPub = readPublication(root, { home: realHome, mode: 'probe', allowLegacyPub0: false }); }
    catch (error) { targetPub = null; targetPubError = error.message; }
  }

  const readyAtMs = targetPub?.ready && targetPub.readyAt ? Date.parse(targetPub.readyAt) : NaN;
  const selectedAtMs = selectedAt ? Date.parse(selectedAt) : (targetPub?.selectedAt ? Date.parse(targetPub.selectedAt) : NaN);
  const timeInfo = !role.inScope
    ? { freshness: 'out-of-scope', outsideSelection: false }
    : classifyFreshness({
      firstRowMs: resolvedFirstRowMs,
      regMs: regMs !== undefined ? regMs : NaN,
      readyAtMs,
      selectedAtMs,
    });

  // Special U27 rule: authentic orchestrator with unreadable journal is transitioning.
  if (authentic && role.inScope && journalInfo && !journalInfo.readable) {
    timeInfo.freshness = 'transitioning';
    timeInfo.outsideSelection = false;
  }

  const testTarget = regEntry?.target
    ?? (root ? matchingManifests.find(m => m.probe.root === root)?.probe?.manifest?.target ?? null : null);

  return {
    claudeId: validId(claudeId) ? claudeId : null,
    authentic: Boolean(authentic),
    authReason: authentic ? null : (authReason ?? 'не совпала регистрация процесса Claude'),
    role,
    membership,
    inTestSources,
    purpose,
    handedOver,
    retired,
    isolatedReason,
    root,
    target: testTarget,
    workbenchId: resolvedWbId,
    registryStatus: reg.status,
    registryError: reg.error,
    publication: targetPub,
    publicationError: targetPubError,
    freshness: timeInfo.freshness,
    outsideSelection: timeInfo.outsideSelection,
    allowTestRoleOnly: inTestSources,
    journalReadable: journalInfo ? journalInfo.readable : null,
    firstRowMs: resolvedFirstRowMs,
  };
}

// U25: Resolve which publication an acceptance session linked to candidate 2 may adopt
// when a verified work release is ready. Never transfers candidate-2 adoption/rights
// to the work release; never allows intermediate adoption on pub 0; fails closed with
// isolation (no work rollback) on link/manifest/verification error.
export function resolveSessionPublication({ home = os.homedir(), classification, workPublication = null, requestedMode = null }) {
  if (!classification.authentic) {
    return { ok: false, isolated: false, reason: classification.authReason };
  }
  if (classification.membership === 'isolated') {
    return { ok: false, isolated: true, reason: classification.isolatedReason };
  }
  const realHome = fs.realpathSync(path.resolve(home));
  const monoRoot = monoStateRoot(realHome);
  if (classification.membership === 'work') {
    if (requestedMode === 'probe') {
      return { ok: false, isolated: false, reason: 'рабочая сессия не может использовать корень проб' };
    }
    const pub = workPublication ?? readPublication(monoRoot, { home: realHome, mode: 'work', allowLegacyPub0: true });
    if (!pub) return { ok: false, isolated: false, reason: 'отсутствует запись публикации рабочего корня' };
    return { ok: true, root: monoRoot, publication: pub, u25DirectWork: false };
  }

  // classification.membership === 'probe'
  // If requestedMode is 'work' (or work release ready for U25 acceptance chat):
  if (requestedMode === 'work') {
    if (classification.purpose !== 'acceptance') {
      return { ok: false, isolated: true, reason: 'сессии корня проб закрыто рабочее принятие' };
    }
    let workPub;
    try {
      workPub = workPublication ?? readPublication(monoRoot, { home: realHome, mode: 'work', allowLegacyPub0: true });
    } catch (error) {
      return { ok: false, isolated: true, reason: 'ошибка сверки рабочей публикации: ' + error.message };
    }
    // U25: no intermediate adoption/action on legacy pub 0 (0.75.1).
    if (!workPub || !workPub.ready || workPub.legacyPub0 || workPub.number < 1) {
      return { ok: false, isolated: true, reason: 'нет готовой рабочей публикации для прямого перехода U25' };
    }
    // Verify candidate root manifest is still intact until handover (T3).
    try {
      const check = readProbeManifest(classification.root);
      if (!check || !check.manifest.sessions.some(s => s.claudeId === classification.claudeId &&
          (!classification.workbenchId || s.workbenchId === classification.workbenchId))) {
        return { ok: false, isolated: true, reason: 'нарушена связь манифеста кандидата для U25' };
      }
    } catch (error) {
      return { ok: false, isolated: true, reason: 'ошибка манифеста кандидата: ' + error.message };
    }
    return { ok: true, root: monoRoot, publication: workPub, u25DirectWork: true, candidateRoot: classification.root };
  }

  const probePub = classification.publication;
  if (!probePub) {
    return { ok: false, isolated: true, reason: classification.publicationError ?? 'нет записи публикации корня проб' };
  }
  return { ok: true, root: classification.root, publication: probePub, u25DirectWork: false };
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
  const lines = raw.split('\n');
  const trailingIncomplete = !raw.endsWith('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch (error) {
      if (trailingIncomplete && i === lines.length - 1) break;
      throw error;
    }
    const sid = row.sessionId ?? row.session_id;
    if (expectedSessionId && sid && sid !== expectedSessionId) {
      throw new Error('другая сессия в журнале главного чата');
    }
    if (row.isSidechain === true) continue;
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

// Check if an incoming PreToolUse call is the exact next U4 Read allowed before adoption.
export function isNextAllowedU4Call(u4, journalFile, claudeId, input) {
  if (!u4 || !input || input.tool_name !== 'Read') return false;
  const expected = expectedReads(u4);
  const provisional = { type: 'tool_use', id: input.tool_use_id, name: input.tool_name, input: input.tool_input };

  let events;
  try { events = readJournalToolEvents(journalFile, claudeId); }
  catch { return false; }

  // Exclude the current tool_use if Claude already flushed it to disk before PreToolUse.
  const idx = events.findIndex(e => e.type === 'tool_use' && e.id === input.tool_use_id);
  const prior = idx >= 0 ? events.slice(0, idx) : events;
  // Never allow if a tool_result already exists for this id.
  if (events.some(e => e.type === 'tool_result' && e.tool_use_id === input.tool_use_id)) return false;

  const firstIdx = prior.findIndex(e => e.type === 'tool_use' && reading(e, expected[0]));
  if (firstIdx < 0) {
    return reading(provisional, expected[0]);
  }
  let cursor = firstIdx;
  let step = 0;
  while (step < expected.length && cursor < prior.length) {
    const call = prior[cursor++];
    if (!reading(call, expected[step])) return false;
    if (cursor >= prior.length) return false; // previous read still pending!
    const res = prior[cursor++];
    if (res.type !== 'tool_result' || res.tool_use_id !== call.id || res.is_error || !fullRead(res, expected[step])) {
      return false;
    }
    step++;
  }
  if (step >= expected.length || cursor !== prior.length) return false;
  return reading(provisional, expected[step]);
}

// Read-only diagnostic for an unadopted transitioning orchestrator so U3,
// version selection, and Workbench checks all give a clear recovery path
// (including post-install orchestrators with no U4 bundle and broken U4 chains)
// without weakening U3/U4 enforcement.
export function explainMissingAdoption({
  root,
  publication,
  profile,
  claudeId,
  journalFile = null,
  activeOperation = null,
  u4 = undefined,
}) {
  let bundle = u4;
  if (bundle === undefined) {
    try { bundle = readU4Bundle(root, publication.number, profile, claudeId); }
    catch (error) {
      return {
        kind: 'u4-corrupt',
        reason: error.message,
        guidance: 'Список правил U4 повреждён: откройте новый чат оркестратора.',
      };
    }
  }
  if (!bundle) {
    return {
      kind: 'no-u4-bundle',
      noU4Bundle: true,
      reason: `сессия стала оркестратором после публикации ${publication.number} (${publication.version}) и не имеет списка правил U4; откройте новый чат, чтобы продолжить работу`,
      guidance: 'Переход в этом чате невозможен: откройте новый чат оркестратора после установки.',
    };
  }
  if (journalFile) {
    const chain = verifyU4Chain(bundle, journalFile, claudeId);
    if (chain.failed) {
      return {
        kind: 'chain-failed',
        chainFailed: true,
        chainReason: chain.reason,
        reason: `цепочка чтения U4 публикации ${publication.number} нарушена (${chain.reason}); откройте новый чат, чтобы продолжить работу`,
        guidance: 'Принятие публикации в этом чате невозможно: откройте новый чат оркестратора.',
      };
    }
    if (chain.complete) {
      const opCollecting = Boolean(
        activeOperation?.open === true &&
        activeOperation.phase === 'collecting' &&
        !activeOperation.collected &&
        activeOperation.readyAt === publication.readyAt &&
        (activeOperation.publicationNumber === publication.number || activeOperation.rollbackIntent?.publicationNumber === publication.number)
      );
      if (publication.mode === 'probe' || opCollecting) {
        return {
          kind: 'awaiting-record',
          awaitingRecord: true,
          reason: `нет подтверждённого принятия публикации ${publication.number}: чтение правил U4 завершено, ожидается запись принятия`,
          guidance: U3_REFUSAL_GUIDANCE,
        };
      }
      return {
        kind: 'collection-closed',
        collectionClosed: true,
        reason: `нет подтверждённого принятия публикации ${publication.number}: чтение правил U4 завершено, но сбор операции уже закрыт; откройте новый чат или подтвердите принятие снаружи`,
        guidance: 'Сбор этой публикации уже завершён: откройте новый чат оркестратора или подтвердите принятие снаружи.',
      };
    }
  }
  return {
    kind: 'needs-reads',
    reason: 'требуется принятие публикации ' + publication.number,
    listFile: bundle.list.file,
    guidance: U3_REFUSAL_GUIDANCE,
    installReason: `нет подтверждённого принятия публикации ${publication.number}: прочитайте список правил ${bundle.list.file}`,
  };
}

// Installer-only writer: verifies U4 chain and persists adoption record.
export function recordAdoption({ root, publication, profile, claudeId, journalFile, clock = null, autoCloseOperation = true }) {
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
  // holding session now has a valid adoption record, close collection automatically
  // (skipped when the collector itself calls recordAdoption with autoCloseOperation: false).
  if (autoCloseOperation) try {
    const opFile = operationPath(root);
    const opRaw = readRegularFile(opFile);
    if (opRaw !== null) {
      const op = JSON.parse(opRaw);
      const pubMatches = op?.open === true && op.phase === 'collecting' && !op.collected &&
        op.readyAt === publication.readyAt &&
        (op.publicationNumber === publication.number || op.rollbackIntent?.publicationNumber === publication.number);
      if (pubMatches) {
        const colSessions = op.collection?.sessions && typeof op.collection.sessions === 'object'
          ? Object.values(op.collection.sessions).filter(s =>
            s && !s.failed && !s.isolated && !s.deferredToAdapter && !s.returnedAfterCap &&
            (s.hadProcessAtReady || s.confirmedFromRestoredRegistration || s.holdUntilCapForRestore))
          : null;
        const expected = colSessions
          ? colSessions.map(s => ({ claudeId: s.claudeId, profile: s.profile }))
          : (Array.isArray(op.selected?.sessions) && op.selected.sessions.length
            ? op.selected.sessions
            : (op.selected?.sessionIds ?? []).map(id => ({ claudeId: id, profile: null })));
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

// --- U3 Settings entry, /usr/bin/jq self-test, Claude process version check ---

export function verifyJq(jqBin = JQ_DEFAULT_BIN) {
  if (typeof jqBin !== 'string' || !path.isAbsolute(jqBin)) {
    throw new Error('Workbench: нужен абсолютный путь к jq');
  }
  const info = stat(jqBin);
  if (!info || (!info.isFile() && !info.isSymbolicLink())) {
    throw new Error('Workbench: отсутствует системный разборщик ' + jqBin);
  }
  const ok = spawnSync(jqBin, ['-er', '.session_id | strings | select(length > 0)'], {
    input: JSON.stringify({ session_id: 'probe-ok', tool_input: { session_id: 'nested' } }),
    encoding: 'utf8',
    timeout: 3000,
  });
  if (ok.error || ok.status !== 0 || ok.stdout.trim() !== 'probe-ok') {
    throw new Error('Workbench: системный разборщик jq не прошёл пробу разбора');
  }
  const nestedOnly = spawnSync(jqBin, ['-er', '.session_id | strings | select(length > 0)'], {
    input: JSON.stringify({ tool_input: { session_id: 'nested-only' } }),
    encoding: 'utf8',
    timeout: 3000,
  });
  if (nestedOnly.error || nestedOnly.status === 0) {
    throw new Error('Workbench: системный разборщик jq ошибочно принял вложенный session_id');
  }
  return jqBin;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// Read Claude process version from <configDir>/sessions/<pid>.json (NOT the on-disk binary).
export function readSessionProcessRecord(configDir, claudeId, { pid = null, checkAlive = true, isPidAlive = pidAlive } = {}) {
  const dir = path.join(configDir, 'sessions');
  const dirInfo = stat(dir);
  if (!dirInfo || !dirInfo.isDirectory()) return { found: false, live: false, record: null, error: null };
  if (pid !== null) {
    const file = path.join(dir, `${pid}.json`);
    let raw;
    try { raw = readRegularFile(file, { allowMultiLink: true }); }
    catch (error) { return { found: true, pid, live: checkAlive ? isPidAlive(pid) : true, record: null, error: error.message, file }; }
    if (raw === null) return { found: false, pid: null, live: false, record: null, error: null, file };
    try {
      const record = JSON.parse(raw);
      return { found: true, pid, live: checkAlive ? isPidAlive(pid) : true, record, error: null, file };
    } catch {
      return { found: true, pid, live: checkAlive ? isPidAlive(pid) : true, record: null, error: 'повреждена запись sessions/' + pid + '.json', file };
    }
  }
  const matches = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
    const entryPid = Number(entry.name.slice(0, -5));
    const live = checkAlive ? isPidAlive(entryPid) : true;
    if (!live) continue;
    const file = path.join(dir, entry.name);
    let raw;
    try { raw = readRegularFile(file, { allowMultiLink: true }); }
    catch { continue; }
    let record;
    try { record = JSON.parse(raw); }
    catch {
      matches.push({ pid: entryPid, live: true, record: null, error: 'не читается ' + file, file });
      continue;
    }
    if (record?.sessionId === claudeId) {
      matches.push({ pid: entryPid, live: true, record, error: null, file });
    }
  }
  if (!matches.length) return { found: false, live: false, record: null, error: null };
  // Prefer most recent match with matching sessionId; if any unreadable with matching pid, fail closed.
  const exact = matches.filter(m => m.record?.sessionId === claudeId);
  if (exact.length === 1) return { found: true, ...exact[0] };
  if (exact.length > 1) {
    exact.sort((a, b) => Number(b.record?.procStart ?? 0) - Number(a.record?.procStart ?? 0));
    return { found: true, ...exact[0] };
  }
  return { found: true, ...matches[0] };
}

export function checkLiveClaudeVersions(profiles, { knownSessionIds = null, checkAlive = true, minVersion = MIN_CLAUDE_VERSION } = {}) {
  const unsupported = [];
  for (const profile of profiles) {
    const dir = path.join(profile.dir, 'sessions');
    if (!stat(dir)?.isDirectory()) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
      const pid = Number(entry.name.slice(0, -5));
      if (checkAlive && !pidAlive(pid)) continue;
      const file = path.join(dir, entry.name);
      let record = null;
      try {
        record = JSON.parse(readRegularFile(file, { allowMultiLink: true }));
      } catch {
        unsupported.push({ profile: profile.name, claudeId: null, pid, version: null, reason: 'не читается регистрация процесса ' + entry.name });
        continue;
      }
      const sid = record?.sessionId ?? null;
      if (knownSessionIds && (!sid || !knownSessionIds.has(sid))) continue;
      if (!isSupportedClaudeVersion(record?.version, minVersion)) {
        unsupported.push({
          profile: profile.name,
          claudeId: sid,
          pid,
          version: record?.version ?? null,
          reason: `версия процесса Claude (${record?.version ?? 'неизвестна'}) ниже ${minVersion}`,
        });
      }
    }
  }
  return unsupported;
}

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export function buildU3HookEntry({
  tag,
  sessionIds = [],
  root,
  monoRoot,
  profile,
  configDir,
  mode = 'work',
  boundaryScript,
  nodeBin = process.execPath,
  jqBin = JQ_DEFAULT_BIN,
}) {
  if (typeof tag !== 'string' || !/^[\w:.-]+$/u.test(tag)) {
    throw new Error('Workbench: неверная метка записи U3');
  }
  const cleanIds = [...new Set(sessionIds)].filter(validId).sort();
  const caseArms = cleanIds.length
    ? `${cleanIds.map(shellQuote).join('|')}) ;;`
    : '';
  const scriptLines = [
    `${U3_MARKER_PREFIX}${tag}`,
    'input=$(cat) || exit 2',
    '[ -n "$input" ] || exit 2',
    `sid=$(printf '%s' "$input" | ${shellQuote(jqBin)} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
    ...(cleanIds.length
      ? ['case "$sid" in', `  ${caseArms}`, '  *) exit 0 ;;', 'esac']
      : ['exit 0']),
    `printf '%s' "$input" | ${shellQuote(nodeBin)} ${shellQuote(boundaryScript)} --root ${shellQuote(root)} --mono-root ${shellQuote(monoRoot)} --profile ${shellQuote(profile)} --config-dir ${shellQuote(configDir)} --mode ${shellQuote(mode)} --expected-sid "$sid" || exit 2`,
  ];
  // Strictly non-background: NEVER set async or asyncRewake (onFailure: "block" requires foreground).
  return {
    matcher: '.*',
    hooks: [
      {
        type: 'command',
        command: `/bin/sh -c ${shellQuote(scriptLines.join('\n'))}`,
        timeout: BOUNDARY_HOOK_TIMEOUT_SEC,
        onFailure: 'block',
      },
    ],
  };
}

export function isTaggedU3Entry(entry, tag = null) {
  const cmd = entry?.hooks?.[0]?.command;
  if (typeof cmd !== 'string') return false;
  if (tag !== null) return cmd.includes(`${U3_MARKER_PREFIX}${tag}\n`) || cmd.includes(`${U3_MARKER_PREFIX}${tag}'`);
  return cmd.includes(U3_MARKER_PREFIX);
}

// --- U12 Separate delivery-ban PreToolUse entry on mcp__ ---
// Lists test session IDs and allowed read tools directly inside the command.
// Never reads manifests, has no expiry, never skips subagents (agent_id),
// non-background with onFailure: "block", removed ONLY when ALL listed IDs have completion receipts.

export function isU12DeliveryBanEntry(entry) {
  const cmd = entry?.hooks?.[0]?.command;
  return typeof cmd === 'string' && cmd.includes(U12_DELIVERY_BAN_MARKER);
}

export function readU12DeliveryBanIds(entry) {
  const cmd = entry?.hooks?.[0]?.command;
  if (typeof cmd !== 'string' || !cmd.includes(U12_DELIVERY_BAN_MARKER)) return [];
  const match = /^# ids:\s*(.*)$/mu.exec(cmd);
  if (!match) return [];
  return match[1].split(',').map(s => s.trim()).filter(validId);
}

export function buildU12DeliveryBanEntry({
  sessionIds = [],
  allowedReadTools = DEFAULT_U12_ALLOWED_READS,
  jqBin = JQ_DEFAULT_BIN,
}) {
  const cleanIds = [...new Set(sessionIds)].filter(validId).sort();
  const cleanReads = [...new Set(allowedReadTools)]
    .filter(t => typeof t === 'string' && /^mcp__[\w-]+$/u.test(t))
    .sort();
  if (!cleanReads.length) throw new Error('Workbench: для запрета доставки U12 нужен список разрешённых чтений');
  const idArms = cleanIds.map(shellQuote).join('|');
  const readArms = cleanReads.map(shellQuote).join('|');
  const scriptLines = [
    U12_DELIVERY_BAN_MARKER,
    `# ids: ${cleanIds.join(',')}`,
    'input=$(cat) || exit 2',
    '[ -n "$input" ] || exit 2',
    `sid=$(printf '%s' "$input" | ${shellQuote(jqBin)} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
    ...(cleanIds.length
      ? ['case "$sid" in', `  ${idArms}) ;;`, '  *) exit 0 ;;', 'esac']
      : ['exit 0']),
    `tool=$(printf '%s' "$input" | ${shellQuote(jqBin)} -er '.tool_name | strings | select(length > 0)' 2>/dev/null) || exit 2`,
    'case "$tool" in',
    `  ${readArms}) exit 0 ;;`,
    `  *) echo 'Workbench, U12: отправка записи запрещена для тестовой сессии.' >&2; exit 2 ;;`,
    'esac',
  ];
  return {
    matcher: '^mcp__',
    hooks: [
      {
        type: 'command',
        command: `/bin/sh -c ${shellQuote(scriptLines.join('\n'))}`,
        timeout: BOUNDARY_HOOK_TIMEOUT_SEC,
        onFailure: 'block',
      },
    ],
  };
}

// Monotonically merges test session IDs into the single U12 delivery-ban entry;
// never drops an active test ID while updating.
export function upsertU12DeliveryBanHook(settingsFile, sessionIds, {
  allowedReadTools = DEFAULT_U12_ALLOWED_READS,
  jqBin = JQ_DEFAULT_BIN,
} = {}) {
  const existed = Boolean(stat(settingsFile));
  const raw = existed ? readRegularFile(settingsFile) : null;
  const doc = raw !== null ? JSON.parse(raw) : {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Workbench: неверный формат settings.json: ' + settingsFile);
  }
  const existingList = Array.isArray(doc.hooks?.PreToolUse) ? doc.hooks.PreToolUse : [];
  const prevEntry = existingList.find(isU12DeliveryBanEntry);
  const mergedIds = [...new Set([...readU12DeliveryBanIds(prevEntry), ...sessionIds])].filter(validId).sort();
  if (!mergedIds.length) return { updated: false, sessionIds: [] };
  const entry = buildU12DeliveryBanEntry({ sessionIds: mergedIds, allowedReadTools, jqBin });
  const filtered = existingList.filter(item => !isU12DeliveryBanEntry(item));
  const nextDoc = {
    ...doc,
    hooks: {
      ...(doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? doc.hooks : {}),
      PreToolUse: [...filtered, entry],
    },
  };
  atomicJson(settingsFile, nextDoc);
  const readBack = JSON.parse(readRegularFile(settingsFile));
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждена запись запрета доставки U12 ' + settingsFile);
  }
  return { updated: true, sessionIds: mergedIds };
}

// Removes the U12 delivery-ban entry ONLY when EVERY ID listed in it has a completion receipt (U27).
export function removeU12DeliveryBanHook(settingsFile, monoRoot, { removeEmptyFile = false } = {}) {
  const raw = readRegularFile(settingsFile);
  if (raw === null) return { removed: false, pendingIds: [] };
  const doc = JSON.parse(raw);
  const list = Array.isArray(doc?.hooks?.PreToolUse) ? doc.hooks.PreToolUse : null;
  if (!list) return { removed: false, pendingIds: [] };
  const existing = list.filter(isU12DeliveryBanEntry);
  if (!existing.length) return { removed: false, pendingIds: [] };
  const listedIds = [...new Set(existing.flatMap(readU12DeliveryBanIds))].sort();
  const retiredSet = new Set(listRetiredReceipts(monoRoot).map(r => r.claudeId));
  const pendingIds = listedIds.filter(id => !retiredSet.has(id));
  if (pendingIds.length > 0) {
    return { removed: false, pendingIds };
  }
  const filtered = list.filter(item => !isU12DeliveryBanEntry(item));
  const nextDoc = structuredClone(doc);
  if (filtered.length > 0) {
    nextDoc.hooks.PreToolUse = filtered;
  } else {
    delete nextDoc.hooks.PreToolUse;
    if (!Object.keys(nextDoc.hooks).length) delete nextDoc.hooks;
  }
  if (removeEmptyFile && !Object.keys(nextDoc).length) {
    fs.unlinkSync(settingsFile);
    syncDir(path.dirname(settingsFile));
    return { removed: true, pendingIds: [] };
  }
  atomicJson(settingsFile, nextDoc);
  const readBack = JSON.parse(readRegularFile(settingsFile));
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждено снятие запрета доставки U12 ' + settingsFile);
  }
  return { removed: true, pendingIds: [] };
}

// Preserves every foreign key and hook entry untouched; atomic write + read-back check.
export function upsertSettingsHook(settingsFile, tag, entry) {
  const existed = Boolean(stat(settingsFile));
  const raw = existed ? readRegularFile(settingsFile) : null;
  const doc = raw !== null ? JSON.parse(raw) : {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Workbench: неверный формат settings.json: ' + settingsFile);
  }
  const hadHooks = Object.hasOwn(doc, 'hooks');
  const hadPreToolUse = Boolean(hadHooks && doc.hooks && Object.hasOwn(doc.hooks, 'PreToolUse'));
  const existingList = Array.isArray(doc.hooks?.PreToolUse) ? doc.hooks.PreToolUse : [];
  const filtered = existingList.filter(item => !isTaggedU3Entry(item, tag));
  const nextDoc = {
    ...doc,
    hooks: {
      ...(doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? doc.hooks : {}),
      PreToolUse: [...filtered, entry],
    },
  };
  atomicJson(settingsFile, nextDoc);
  const readBack = JSON.parse(readRegularFile(settingsFile));
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждена запись настроек ' + settingsFile);
  }
  return { existed, hadHooks, hadPreToolUse, hadEntry: existingList.some(item => isTaggedU3Entry(item, tag)) };
}

export function removeSettingsHook(settingsFile, tag, { removeEmptyFile = false, preserveHooks = false, preservePreToolUse = false } = {}) {
  const raw = readRegularFile(settingsFile);
  if (raw === null) return false;
  const doc = JSON.parse(raw);
  const list = Array.isArray(doc?.hooks?.PreToolUse) ? doc.hooks.PreToolUse : null;
  if (!list) return false;
  const filtered = list.filter(item => !isTaggedU3Entry(item, tag));
  if (filtered.length === list.length) return false;
  const nextDoc = structuredClone(doc);
  if (filtered.length > 0 || preservePreToolUse) {
    nextDoc.hooks.PreToolUse = filtered;
  } else {
    delete nextDoc.hooks.PreToolUse;
    if (!Object.keys(nextDoc.hooks).length && !preserveHooks) delete nextDoc.hooks;
  }
  if (removeEmptyFile && !Object.keys(nextDoc).length) {
    fs.unlinkSync(settingsFile);
    syncDir(path.dirname(settingsFile));
    return true;
  }
  atomicJson(settingsFile, nextDoc);
  const readBack = JSON.parse(readRegularFile(settingsFile));
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждено снятие записи настроек ' + settingsFile);
  }
  return true;
}

// --- T8 (U2, U23, U27): Out-of-pack ConfigChange (`asyncRewake`) signal entries ---
// Installed in the first settings.json edit before pause (silent until readyAt);
// pre-pause confirmation edit bumps signalNumber with kind=confirm (silent receipt, no wake);
// wake signal edits after readyAt (>=10s from first edit) bump only own signalNumber,
// verifying exact bytes before replace and preserving every foreign key/hook untouched.

export function isTaggedSignalEntry(entry, tag = null) {
  const cmd = entry?.hooks?.[0]?.command;
  if (typeof cmd !== 'string') return false;
  if (tag !== null) return cmd.includes(`${SIGNAL_MARKER_PREFIX}${tag}\n`) || cmd.includes(`${SIGNAL_MARKER_PREFIX}${tag}'`);
  return cmd.includes(SIGNAL_MARKER_PREFIX);
}

export function buildConfigChangeSignalEntry({
  tag = 'work',
  signalNumber = 0,
  signalKind = 'init', // 'init' | 'confirm' | 'wake'
  opId = null,
  sessionIds = [],
  root,
  monoRoot,
  profile,
  configDir,
  settingsFile = null,
  mode = 'work',
  signalScript,
  nodeBin = process.execPath,
  jqBin = JQ_DEFAULT_BIN,
}) {
  if (typeof tag !== 'string' || !/^[\w:.-]+$/u.test(tag)) {
    throw new Error('Workbench: неверная метка записи сигнала ConfigChange');
  }
  if (!Number.isInteger(signalNumber) || signalNumber < 0) {
    throw new Error('Workbench: неверный номер сигнала ConfigChange');
  }
  if (!['init', 'confirm', 'wake'].includes(signalKind)) {
    throw new Error('Workbench: неверный вид сигнала ConfigChange: ' + signalKind);
  }
  const cleanIds = [...new Set(sessionIds)].filter(validId).sort();
  const resolvedSettings = settingsFile ?? path.join(configDir, 'settings.json');
  const scriptLines = [
    `${SIGNAL_MARKER_PREFIX}${tag}`,
    `# signal: ${signalNumber}`,
    `# signal-kind: ${signalKind}`,
    ...(opId ? [`# op-id: ${opId}`] : []),
    ...(mode === 'probe' ? [`# probe-ids: ${cleanIds.join(',')}`] : []),
    'input=$(cat) || exit 0',
    '[ -n "$input" ] || exit 0',
    `sid=$(printf '%s' "$input" | ${shellQuote(jqBin)} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 0`,
    ...(mode === 'probe'
      ? (cleanIds.length
        ? ['case "$sid" in', `  ${cleanIds.map(shellQuote).join('|')}) ;;`, '  *) exit 0 ;;', 'esac']
        : ['exit 0'])
      : []),
    `printf '%s' "$input" | ${shellQuote(nodeBin)} ${shellQuote(signalScript)} --root ${shellQuote(root)} --mono-root ${shellQuote(monoRoot)} --profile ${shellQuote(profile)} --config-dir ${shellQuote(configDir)} --settings-file ${shellQuote(resolvedSettings)} --mode ${shellQuote(mode)} --tag ${shellQuote(tag)} --expected-sid "$sid"`,
  ];
  return {
    matcher: 'user_settings',
    hooks: [
      {
        type: 'command',
        command: `/bin/sh -c ${shellQuote(scriptLines.join('\n'))}`,
        timeout: SIGNAL_HOOK_TIMEOUT_SEC,
        asyncRewake: true,
      },
    ],
  };
}

export function readSignalEntryMeta(settingsFile, tag = 'work') {
  const raw = readRegularFile(settingsFile, { allowMultiLink: true });
  if (raw === null) return { found: false, signalNumber: null, signalKind: null, opId: null, sessionIds: [], entry: null };
  let doc;
  try { doc = JSON.parse(raw); }
  catch { return { found: false, error: 'повреждён settings.json', signalNumber: null, signalKind: null, opId: null, sessionIds: [], entry: null }; }
  const list = Array.isArray(doc?.hooks?.ConfigChange) ? doc.hooks.ConfigChange : [];
  const entry = list.find(item => isTaggedSignalEntry(item, tag)) ?? null;
  if (!entry) return { found: false, signalNumber: null, signalKind: null, opId: null, sessionIds: [], entry: null };
  const cmd = String(entry.hooks?.[0]?.command ?? '');
  const sigMatch = /^# signal:\s*(\d+)$/mu.exec(cmd);
  const kindMatch = /^# signal-kind:\s*(init|confirm|wake)$/mu.exec(cmd);
  const opMatch = /^# op-id:\s*([\w.-]+)$/mu.exec(cmd);
  const idsMatch = /^# probe-ids:\s*(.*)$/mu.exec(cmd);
  const sessionIds = idsMatch
    ? idsMatch[1].split(',').map(s => s.trim()).filter(validId)
    : [];
  return {
    found: true,
    signalNumber: sigMatch ? Number(sigMatch[1]) : null,
    signalKind: kindMatch ? kindMatch[1] : null,
    opId: opMatch ? opMatch[1] : null,
    sessionIds,
    asyncRewake: entry.hooks?.[0]?.asyncRewake === true,
    entry,
  };
}

// Compare bytes before replace; mutate ONLY own ConfigChange entry for `tag`; read back.
export function upsertSignalHook(settingsFile, tag, entry, { expectedBytes = null } = {}) {
  const existed = Boolean(stat(settingsFile));
  const beforeRaw = existed ? readRegularFile(settingsFile) : null;
  if (expectedBytes !== null && beforeRaw !== expectedBytes) {
    throw new Error('Workbench: параллельная правка settings.json перед обновлением сигнала ' + settingsFile);
  }
  const doc = beforeRaw !== null ? JSON.parse(beforeRaw) : {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Workbench: неверный формат settings.json: ' + settingsFile);
  }
  const hadHooks = Object.hasOwn(doc, 'hooks');
  const hadConfigChange = Boolean(hadHooks && doc.hooks && Object.hasOwn(doc.hooks, 'ConfigChange'));
  const existingList = Array.isArray(doc.hooks?.ConfigChange) ? doc.hooks.ConfigChange : [];
  const filtered = existingList.filter(item => !isTaggedSignalEntry(item, tag));
  const nextDoc = {
    ...doc,
    hooks: {
      ...(doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? doc.hooks : {}),
      ConfigChange: [...filtered, entry],
    },
  };
  // Compare bytes right before atomic write so concurrent edits are detected.
  const checkBefore = stat(settingsFile) ? readRegularFile(settingsFile) : null;
  if (checkBefore !== beforeRaw) {
    throw new Error('Workbench: параллельная правка settings.json во время записи сигнала ' + settingsFile);
  }
  atomicJson(settingsFile, nextDoc);
  const afterRaw = readRegularFile(settingsFile);
  const readBack = JSON.parse(afterRaw);
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждена запись сигнала ConfigChange ' + settingsFile);
  }
  return {
    existed,
    hadHooks,
    hadConfigChange,
    hadEntry: existingList.some(item => isTaggedSignalEntry(item, tag)),
    bytes: afterRaw,
  };
}

// Signal / confirmation edit: changes ONLY the signal number, kind & opId inside own ConfigChange entry.
export function bumpSignalHookNumber(settingsFile, tag, {
  signalNumber,
  signalKind = 'wake',
  opId = null,
  expectedBytes = null,
}) {
  if (!Number.isInteger(signalNumber) || signalNumber < 0) {
    throw new Error('Workbench: неверный номер сигнала ConfigChange');
  }
  if (!['init', 'confirm', 'wake'].includes(signalKind)) {
    throw new Error('Workbench: неверный вид сигнала ConfigChange');
  }
  const beforeRaw = readRegularFile(settingsFile);
  if (beforeRaw === null) {
    throw new Error('Workbench: отсутствует settings.json для правки сигнала ' + settingsFile);
  }
  if (expectedBytes !== null && beforeRaw !== expectedBytes) {
    throw new Error('Workbench: параллельная правка settings.json перед сигналом ' + settingsFile);
  }
  const doc = JSON.parse(beforeRaw);
  const list = Array.isArray(doc?.hooks?.ConfigChange) ? doc.hooks.ConfigChange : [];
  const idx = list.findIndex(item => isTaggedSignalEntry(item, tag));
  if (idx < 0) {
    throw new Error(`Workbench: в ${settingsFile} нет записи сигнала ConfigChange (${tag})`);
  }
  const nextDoc = structuredClone(doc);
  const targetEntry = nextDoc.hooks.ConfigChange[idx];
  let cmd = String(targetEntry.hooks?.[0]?.command ?? '');
  if (!/^# signal:\s*\d+$/mu.test(cmd) || !/^# signal-kind:\s*(?:init|confirm|wake)$/mu.test(cmd)) {
    throw new Error(`Workbench: повреждена запись сигнала ConfigChange (${tag}) в ${settingsFile}`);
  }
  cmd = cmd
    .replace(/^# signal:\s*\d+$/mu, `# signal: ${signalNumber}`)
    .replace(/^# signal-kind:\s*(?:init|confirm|wake)$/mu, `# signal-kind: ${signalKind}`);
  if (opId !== null) {
    if (/^# op-id:\s*[\w.-]+$/mu.test(cmd)) {
      cmd = cmd.replace(/^# op-id:\s*[\w.-]+$/mu, `# op-id: ${opId}`);
    } else {
      cmd = cmd.replace(/^(# signal-kind:\s*(?:init|confirm|wake))$/mu, `$1\n# op-id: ${opId}`);
    }
  }
  targetEntry.hooks[0].command = cmd;
  const checkBefore = readRegularFile(settingsFile);
  if (checkBefore !== beforeRaw) {
    throw new Error('Workbench: параллельная правка settings.json во время сигнала ' + settingsFile);
  }
  atomicJson(settingsFile, nextDoc);
  const afterRaw = readRegularFile(settingsFile);
  const readBack = JSON.parse(afterRaw);
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждена сигнальная правка ' + settingsFile);
  }
  const meta = readSignalEntryMeta(settingsFile, tag);
  if (!meta.found || meta.signalNumber !== signalNumber || meta.signalKind !== signalKind) {
    throw new Error('Workbench: обратное чтение номера сигнала не совпало в ' + settingsFile);
  }
  return { updated: true, signalNumber, signalKind, opId: meta.opId, bytes: afterRaw };
}

export function removeSignalHook(settingsFile, tag, { removeEmptyFile = false, preserveHooks = false, preserveConfigChange = false } = {}) {
  const raw = readRegularFile(settingsFile);
  if (raw === null) return false;
  const doc = JSON.parse(raw);
  const list = Array.isArray(doc?.hooks?.ConfigChange) ? doc.hooks.ConfigChange : null;
  if (!list) return false;
  const filtered = list.filter(item => !isTaggedSignalEntry(item, tag));
  if (filtered.length === list.length) return false;
  const nextDoc = structuredClone(doc);
  if (filtered.length > 0 || preserveConfigChange) {
    nextDoc.hooks.ConfigChange = filtered;
  } else {
    delete nextDoc.hooks.ConfigChange;
    if (!Object.keys(nextDoc.hooks).length && !preserveHooks) delete nextDoc.hooks;
  }
  if (removeEmptyFile && !Object.keys(nextDoc).length) {
    fs.unlinkSync(settingsFile);
    syncDir(path.dirname(settingsFile));
    return true;
  }
  atomicJson(settingsFile, nextDoc);
  const readBack = JSON.parse(readRegularFile(settingsFile));
  if (canonical(readBack) !== canonical(nextDoc)) {
    throw new Error('Workbench: не подтверждено снятие записи сигнала ConfigChange ' + settingsFile);
  }
  return true;
}

const BOUNDARY_FILES = [
  'workbench-boundary.mjs',
  'workbench-signal.mjs',
  'workbench-operation.mjs',
  'workbench-publication.mjs',
  'workbench-transition-proof.mjs',
];

export function installBoundaryScript(monoRoot, sourceScriptsDir = import.meta.dirname) {
  const destDir = boundaryDir(monoRoot);
  durableDir(destDir);
  // Never mix scripts from different pack versions: only install workbench-signal.mjs
  // when sourceScriptsDir itself provides it coherently alongside workbench-publication.mjs.
  const hasSignal = readRegularFile(path.join(sourceScriptsDir, 'workbench-signal.mjs'), { allowMultiLink: true }) !== null;
  const filesToInstall = hasSignal
    ? BOUNDARY_FILES
    : BOUNDARY_FILES.filter(name => name !== 'workbench-signal.mjs');
  const hashes = {};
  for (const name of filesToInstall) {
    const src = path.join(sourceScriptsDir, name);
    const bytes = readRegularFile(src, { allowMultiLink: true });
    if (bytes === null) throw new Error('Workbench: отсутствует файл обработчика границы ' + src);
    const dest = path.join(destDir, name);
    const temp = `${dest}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, dest);
    hashes[name] = sha(bytes);
  }
  if (!hasSignal) {
    const staleSig = signalScriptPath(monoRoot);
    if (stat(staleSig)) {
      try { fs.unlinkSync(staleSig); } catch { /* ignore */ }
    }
  }
  syncDir(destDir);
  const manifest = { schema: PUBLICATION_SCHEMA, files: hashes };
  atomicJson(boundaryManifestPath(monoRoot), manifest);
  for (const [name, expected] of Object.entries(hashes)) {
    const actual = readRegularFile(path.join(destDir, name));
    if (actual === null || sha(actual) !== expected) {
      throw new Error('Workbench: не совпал отпечаток установленного обработчика ' + name);
    }
  }
  return {
    script: boundaryScriptPath(monoRoot),
    signalScript: hasSignal ? signalScriptPath(monoRoot) : null,
    manifest,
  };
}

export function verifyInstalledBoundaryScript(monoRoot, { requireSignal = false } = {}) {
  const mRaw = readRegularFile(boundaryManifestPath(monoRoot));
  if (mRaw === null) return false;
  let manifest;
  try { manifest = JSON.parse(mRaw); } catch { return false; }
  if (!manifest?.files || typeof manifest.files !== 'object') return false;
  for (const name of BOUNDARY_FILES) {
    const expected = manifest.files[name];
    if (name === 'workbench-signal.mjs' && expected === undefined && !requireSignal) continue;
    if (typeof expected !== 'string') return false;
    const actual = readRegularFile(path.join(boundaryDir(monoRoot), name));
    if (actual === null || sha(actual) !== expected) return false;
  }
  return true;
}

// Discover known Claude orchestrator session IDs across profiles (including
// inactive sessions whose journals exist on disk) plus test IDs from U27 sources.
// Ordinary active chats without orchestrator role are never added to orchestrators.
export function discoverKnownSessionIds({ profiles = [], monoRoot }) {
  const ids = new Set();
  const reg = readTestRegistry(monoRoot);
  if (reg.status === 'ok') {
    for (const entry of reg.entries) ids.add(entry.claudeId);
  }
  for (const rec of listRetiredReceipts(monoRoot)) ids.add(rec.claudeId);
  let priorKnown = new Set();
  try {
    const pubRaw = readRegularFile(publicationPath(monoRoot));
    if (pubRaw) {
      const pub = JSON.parse(pubRaw);
      if (Array.isArray(pub?.knownOrchestrators)) priorKnown = new Set(pub.knownOrchestrators.filter(validId));
    }
  } catch { /* ignore unreadable prior pub */ }
  for (const profile of profiles) {
    // Active sessions in sessions/<pid>.json: include ONLY if journal proves orchestrator
    // role (U8) or the session was already a bound orchestrator with an unreadable journal.
    const sessDir = path.join(profile.dir, 'sessions');
    if (stat(sessDir)?.isDirectory()) {
      for (const entry of fs.readdirSync(sessDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
        try {
          const rec = JSON.parse(readRegularFile(path.join(sessDir, entry.name), { allowMultiLink: true }));
          if (!validId(rec?.sessionId) || ids.has(rec.sessionId)) continue;
          const jf = locateSessionJournal(profile.dir, rec.sessionId, rec.cwd ?? null);
          if (jf) {
            const info = inspectJournalIdentity(jf, rec.sessionId);
            if (info.role.inScope || (!info.readable && priorKnown.has(rec.sessionId))) {
              ids.add(rec.sessionId);
            }
          } else if (priorKnown.has(rec.sessionId)) {
            ids.add(rec.sessionId);
          }
        } catch { /* unreadable session handled by version check */ }
      }
    }
    // Historical orchestrator journals under projects/*/*.jsonl (even without live PID)
    const projDir = path.join(profile.dir, 'projects');
    if (stat(projDir)?.isDirectory()) {
      for (const sub of fs.readdirSync(projDir, { withFileTypes: true })) {
        if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
        const folder = path.join(projDir, sub.name);
        for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
          const sid = file.name.slice(0, -6);
          if (!validId(sid) || ids.has(sid)) continue;
          const info = inspectJournalIdentity(path.join(folder, file.name), sid);
          if (info.role.inScope) ids.add(sid);
        }
      }
    }
  }
  return [...ids].sort();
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

// Helper for host/installer to read process start time when checking registration.
export function readPidStartEpoch(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_TIME: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const m = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/u.exec(out);
    if (!m) return null;
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]);
    return Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  } catch {
    return null;
  }
}
