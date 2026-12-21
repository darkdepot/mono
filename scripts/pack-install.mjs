#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, releaseGit, codexProof, codexRef, codexEntries, verifyClaudeMarketplace, AGY_PLUGIN_NAME, AGY_INSTALL_METADATA, agyPlaceDir, agyHomeFor, agyEnv, findAgyBinary, agyTreeDigest, readAgyMetadata, agyProof, agyEntries, stageRelease } from './pack-catalog.mjs';
import { readReleaseTree, verifyTree } from './pack-tree.mjs';
export { verifyTree };
import { recordProductCatalog } from './decision-storage.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicJson, canonical, createLockFileAtomically, currentBootUuid, readJson, withLock, withLockSync, lockTreeDead, reclaimLock, processTable, processStart, processGroupOf, isMain, resolvedLocation } from './runtime.mjs';
import { updateBlockers, verifyQuiescence, isBenchRoot, inspectBenchRoot, cleanupAbandonedBenchRoot, readSystemArgv } from './verify-pack-state.mjs';
import { verify as verifyDrain, close as closeDrain } from './orchestrator/landing-drain.mjs';
import { attemptState } from './orchestrator/command-state.mjs';
import { readConfigFile, readGateConfig, settingsLockFile, SETTINGS_LOCK_OPTIONS } from './settings.mjs';
import { legacyPublicationsAtAdmission, recordLegacyQaPublications, recordTesterDefault } from './qa-setup.mjs';
import { qaBeforeMerge, qaRecipeSource } from './qa-recipe.mjs';
import { requireQaPassed, testerMode, withQaGateBasis } from './qa-gate.mjs';
import { QA_HEAD, QA_KEY } from './qa-publication.mjs';
import { profilePath } from './workbench-profiles.mjs';
import { checkWatcher } from './workbench-products.mjs';
import { installBindings, workbenchLocation, beginWorkbench, publishWorkbench, restoreWorkbench, retireWorkbenchPlaces, verifyRestoredWorkbench, checkInstallPaths, registerAntigravityPackRoot, finalizeWorkbenchPublication } from './workbench-install.mjs';
import { JQ_DEFAULT_BIN, buildConfigChangeSignalEntry, buildU3HookEntry, checkLiveClaudeVersions, checkRegistryBeforeSelection, classifySession, claudeReadyDigest, discoverKnownSessionIds, installBoundaryScript, locateSessionJournal, readPublication, readRegularFile, readSessionProcessRecord, removeSettingsHook, removeSignalHook, setPublicationCodexDeferred, upsertSettingsHook, upsertSignalHook, verifyJq } from './workbench-publication.mjs';
import { classifyRollbackPlaceState, closeOperation, computeAdapterHashes, computePlaceSnapshotSha256, createOperation, inspectSessionTurnBoundary, isOperationDeadReadOnly, nextRollbackPublicationNumber, readMonotonicClock, readOperation, readOperationById, recordRollbackIntent, selectTransitioningSessions, stageAdapterCopy, updateOperation, verifyPostSwitchSelection, waitForOperationBoundary } from './workbench-operation.mjs';
import { buildAgentEnv, cleanupLeftoverAgents, defaultLaunchctl, registerTemporaryAgent, stageAgentBundle, verifyAgentReadyMark } from './workbench-agent.mjs';
import {
  buildInitialCollectionState,
  discoverU25AcceptanceSessions,
  evaluateDeadAgentCollection,
  verifyClockBeforePause,
  waitForSignalConfirmations,
} from './workbench-collector.mjs';
import {
  assertSameGeneration,
  computeExpectedPlacesSha,
  findPackDirectoryHolders,
  findReviewRoundHolders,
  finishPostDecisionFinalization,
  recordOperationDecision,
  releaseBansInOrder,
  sanitizeHolder,
  verifyBeforeDecision,
} from './workbench-holders.mjs';
import { shipCertificateCore } from './ship-certificate.mjs';
import { parseGithubRepo, readAndValidateReleaseRecord, readCommitVerificationStatus, releaseVerificationRequired } from './pack-release.mjs';

const plugin = 'mono@mono-marketplace', marketplace = 'mono-marketplace';
const DEFAULT_PACK_SOURCE = 'https://github.com/darkdepot/mono.git';
const GITHUB_REMOTE_RE = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/;
const optional = (file, fallback) => fs.existsSync(file) ? readJson(file) : fallback;
const registryFile = place => path.join(place.place, 'plugins/installed_plugins.json');
const claudeEntries = place => optional(registryFile(place), { plugins: {} }).plugins?.[plugin] ?? [];
const inside = (file, dir) => file === dir || file?.startsWith(dir + path.sep);
const installerRoot = fileURLToPath(new URL('../', import.meta.url));
const workbenchStateRoot = home => path.join(resolvedLocation(path.resolve(home)), '.mono-agent-workflow/orchestrator/mono-agent-workflow');

function openReleaseRepo(options) {
  if (options.repo) {
    if (!path.isAbsolute(options.repo)) throw new Error('absolute --repo required');
    return { repo: path.resolve(options.repo), temporary: false, ensureTag: () => {}, cleanup: () => {} };
  }
  if (options.config && !options.source) throw new Error('absolute --repo required');
  const source = options.source ?? options.env.MONO_PACK_SOURCE ?? DEFAULT_PACK_SOURCE;
  if (typeof source !== 'string' || /[\0\r\n]/u.test(source) || (!GITHUB_REMOTE_RE.test(source) && !path.isAbsolute(source)))
    throw new Error('invalid --source: expected GitHub URL or absolute path');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pack-repo-')));
  const git = releaseGit(repo, options.env);
  try {
    git('init', '--bare', '-q');
    if (GITHUB_REMOTE_RE.test(source)) git('remote', 'add', 'origin', source);
  } catch (error) {
    fs.rmSync(repo, { recursive: true, force: true });
    throw error;
  }
  const fetchSource = path.isAbsolute(source) ? pathToFileURL(path.resolve(source)).href : source;
  const fetchEnv = {
    ...Object.fromEntries(Object.entries(options.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
  const fetched = new Set();
  const ensureTag = tag => {
    if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag ?? '')) throw new Error('release tag v<VERSION> required');
    if (fetched.has(tag)) return;
    run('git', ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'advice.graftFileDeprecated=false',
      'fetch', '--depth=1', '--no-tags', fetchSource, `refs/tags/${tag}:refs/tags/${tag}`], { env: fetchEnv });
    fetched.add(tag);
  };
  return { repo, temporary: true, ensureTag, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

function release(repo, tag, env) {
  const parsed = readReleaseTree(repo, tag, env);
  let workbenchCustomProfiles = false;
  if (parsed.tree.has('scripts/workbench-profiles.mjs')) {
    const source = releaseGit(repo, env)('show', `${parsed.sha}:scripts/workbench-profiles.mjs`);
    workbenchCustomProfiles = /\bexport\s+const\s+WORKBENCH_PROFILES_V2\s*=\s*true\b/u.test(source);
  }
  return { ...parsed, workbenchCustomProfiles };
}

function isOlderVersion(candidate, installed) {
  const parse = version => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version ?? '');
  const left = parse(candidate), right = parse(installed);
  if (!left || !right) return false;
  for (let i = 1; i <= 3; i++) {
    const a = BigInt(left[i]), b = BigInt(right[i]);
    if (a !== b) return a < b;
  }
  if (!left[4] || !right[4]) return Boolean(left[4]);
  const a = left[4].split('.'), b = right[4].split('.');
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const numericA = /^\d+$/.test(a[i]), numericB = /^\d+$/.test(b[i]);
    if (numericA && numericB) {
      if (BigInt(a[i]) !== BigInt(b[i])) return BigInt(a[i]) < BigInt(b[i]);
    } else if (numericA !== numericB) return numericA;
    else if (a[i] !== b[i]) return a[i] < b[i];
  }
  return a.length < b.length;
}

function releaseRun({ root, issue, repo, env }, expected) {
  if (!QA_KEY.test(issue ?? '')) throw new Error(issue ? 'неверный ключ задачи выпуска' : 'нужен ключ задачи выпуска');
  const dir = path.join(root, 'landing/deploy');
  // Deploy keeps unmerged history, including heads superseded by this release.
  const merged = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(name => name.endsWith('.json'))
    .map(name => ({ name, run: readJson(path.join(dir, name)) })).filter(({ run }) => run.issue === issue && run.merge != null);
  if (!merged.length) throw new Error(`${issue}: нужна одна запись deploy, найдено 0`);
  if (merged.some(({ name, run }) => !QA_HEAD.test(run.head ?? '') || name !== `${run.head}.json` || !QA_HEAD.test(run.merge)))
    throw new Error(`${issue}: запись deploy не подтверждает вливание`);
  const git = releaseGit(repo, env);
  if (git('rev-parse', `refs/tags/${expected.tag}^{commit}`) !== expected.sha)
    throw new Error(`${expected.tag}: проверенный тег не совпадает с версией установки`);
  const lastVersionChange = git('log', '--first-parent', '-1', '--format=%H', expected.sha, '--', 'VERSION');
  const matches = merged.filter(({ run }) => run.merge === lastVersionChange);
  if (matches.length !== merged.length || git('show', `${lastVersionChange}:VERSION`) !== expected.version)
    throw new Error(`${issue}: вливание deploy не является последним изменением VERSION в ${expected.tag}`);
  const parent = git('rev-parse', `${lastVersionChange}^1`);
  if (git('show', `${parent}:VERSION`) === expected.version)
    throw new Error(`${issue}: VERSION первого родителя вливания совпадает с ${expected.tag}`);
  if (matches.length !== 1) throw new Error(`${issue}: нужна одна запись deploy, найдено ${matches.length}`);
  return matches[0].run;
}

function withInstallerSettings(options, installLock, check) {
  const settingsLock = options.config ? settingsLockFile(options.config) : null;
  if (!settingsLock) return check();
  if (fs.existsSync(settingsLock)) {
    let previous = null;
    try { previous = readJson(settingsLock); } catch { /* empty or concurrent write */ }
    try {
      if (previous?.packInstall === true) {
        if (lockTreeDead(previous)) reclaimLock(settingsLock, { settingsLock: true });
      } else {
        // Empty settings lock or settings lock without packInstall: reclaim ONLY if lsof proves zero open descriptors.
        reclaimLock(settingsLock, { settingsLock: true });
      }
    } catch { /* live holder or unproven: let withLockSync backoff handle it */ }
  }
  return withLockSync(settingsLock, () => {
    // Preserve the installer's isolated process identity so a retry can
    // recover this lock after a crash using the existing lock protocol.
    const { procStart, processGroup } = readJson(installLock);
    atomicJson(settingsLock, { ...readJson(settingsLock), packInstall: true, procStart, processGroup });
    return check();
  }, SETTINGS_LOCK_OPTIONS);
}

function checkPackReleaseVerification(options, expected, overrides = {}, { ensureTag = () => {}, requireLocalRecord = true } = {}) {
  const checkReq = () => releaseVerificationRequired({
    repo: options.repo, tag: expected.tag, commit: expected.sha, root: options.root,
    githubRepo: options.githubRepo, gh: overrides.gh, env: options.env, allowLocalWithoutGithub: true,
  });
  let req;
  try { req = checkReq(); }
  catch (error) {
    const missing = /коммит предыдущего выпуска (v[^\s]+) не найден/u.exec(error.message ?? '');
    if (!missing) throw error;
    ensureTag(missing[1]);
    req = checkReq();
  }
  if (!req.required) return;
  if (requireLocalRecord) {
    try {
      readAndValidateReleaseRecord({ root: options.root, repo: options.repo, commit: expected.sha, env: options.env });
    } catch (error) {
      throw new Error(`${error.message} (${req.reason})`);
    }
  }
  const ghRepo = parseGithubRepo(options.repo, { env: options.env, githubRepo: options.githubRepo });
  if (!ghRepo) throw new Error(`не удалось определить GitHub-репозиторий для проверки статуса выпуска (${req.reason})`);
  const status = readCommitVerificationStatus(ghRepo, expected.sha, { gh: overrides.gh, env: options.env });
  if (!status.ok) throw new Error(`отсутствует зелёный статус mono/release-verification у коммита ${expected.sha} (${expected.tag}): ${status.state ?? 'нет статуса'} (${req.reason})`);
}

function isRecordedDowngrade(expected, before, journal = {}) {
  const { baseline = null, progress = null, history = [], wb = false } = journal;
  if (!baseline || !progress || progress.outcome || progress.phase !== 'install' || !before.length) return false;
  if (baseline.tag !== expected.tag || baseline.sha !== expected.sha) return false;
  const wasDowngraded = entry => Boolean(entry?.version && isOlderVersion(expected.version, entry.version));
  const wasSameOrDowngraded = entry => wasDowngraded(entry) ||
    Boolean(entry?.version === expected.version && entry?.sha === expected.sha);
  const validPlace = row => wasSameOrDowngraded(row?.previous) && (!row?.project || wasSameOrDowngraded(row.project));
  const downgradedPlace = row => wasDowngraded(row?.previous) || wasDowngraded(row?.project);
  if (wb) {
    const saved = progress.workbench;
    if (!saved || saved.rolesOnly || !Array.isArray(saved.places) || !saved.places.length) return false;
    if (!saved.places.every(validPlace) || !saved.places.some(downgradedPlace)) return false;
    return before.every(place => {
      const row = saved.places.find(item => item.place === place.place && item.kind === place.kind);
      return Boolean(row && (!place.workbenchProject || row.project));
    });
  }
  if (Array.isArray(progress.places)) return false;
  const hasStarted = Array.isArray(progress.startedPlaces);
  const startedAt = hasStarted && typeof progress.startedAt === 'string' ? progress.startedAt : baseline.createdAt;
  if (history.some(record => record.tag !== expected.tag && record.createdAt > startedAt)) return false;
  const savedPlaces = hasStarted ? progress.startedPlaces : baseline.places;
  if (!Array.isArray(savedPlaces) || !savedPlaces.length) return false;
  if (!savedPlaces.every(validPlace) || !savedPlaces.some(downgradedPlace)) return false;
  return before.every(place => savedPlaces.some(row => row.place === place.place && row.kind === place.kind));
}

function withPackAdmission(options, expected, before, inspections, installLock, action, overrides = {}, journal = {}) {
  const settingsLock = options.config ? settingsLockFile(options.config) : null;
  const underSettings = check => withInstallerSettings(options, installLock, check);
  const guardedAction = state => {
    checkPackReleaseVerification(options, expected, overrides, {
      ensureTag: journal.ensureTag,
      requireLocalRecord: journal.requireLocalRecord ?? true,
    });
    return action(state);
  };
  const connected = config => qaBeforeMerge(config) && qaRecipeSource(config);
  const record = underSettings(() => {
    const config = options.config ? readGateConfig(options.config) : null;
    if (config && connected(config)) {
      const changing = before.filter((_, index) => !inspections[index].verified);
      const recordedDown = isRecordedDowngrade(expected, before, journal);
      const verifiedAtTarget = place => {
        const project = place.workbenchProject ? claudeEntries(place).filter(row => row.projectPath === place.workbenchProject) : [];
        if (!place.entries.length || place.workbenchProject && project.length !== 1) return false;
        return [...place.entries, ...project].every(row => {
          if (row.version !== expected.version || row.gitCommitSha !== expected.sha) return false;
          try { verifyTree(row.installPath, expected, place.kind); return true; }
          catch { return false; }
        });
      };
      const downgrade = changing.length === 0 ? recordedDown : changing.every(place => {
        if (recordedDown && verifiedAtTarget(place)) return true;
        const project = place.workbenchProject ? claudeEntries(place).filter(row => row.projectPath === place.workbenchProject) : [];
        if (!place.entries.length || place.workbenchProject && project.length !== 1) return false;
        // During a downgrade interrupted between the two scopes, one
        // registry row may already point at the exact verified target.
        const remaining = [...place.entries, ...project].filter(row => {
          if (!project.length || row.version !== expected.version || row.gitCommitSha !== expected.sha) return true;
          try { verifyTree(row.installPath, expected, 'claude'); return false; }
          catch { return true; }
        });
        return remaining.length > 0 && remaining.every(row => isOlderVersion(expected.version, row.version));
      });
      if (!downgrade) {
        const run = releaseRun(options, expected);
        if (testerMode(config, { root: options.root, issue: run.issue, head: run.head }) === 'gate') return run;
      }
    }
    guardedAction();
    return null;
  });
  if (!record) return;
  return withQaGateBasis(options.root, record.issue, record.qaAdmission?.state, (state, issues) => underSettings(() => {
    const config = readGateConfig(options.config), recipeSource = connected(config);
    if (recipeSource && testerMode(config, { root: options.root, issue: record.issue, head: record.head }) === 'gate') {
      const git = releaseGit(options.repo, options.env), checkout = fs.realpathSync(options.repo);
      if (fs.realpathSync(installerRoot) !== checkout || git('rev-parse', 'HEAD') !== expected.sha)
        throw new Error(`запустите установщик из проверенной копии ${expected.tag} в --repo`);
      verifyTree(checkout, expected, 'git', settingsLock && fs.realpathSync(settingsLock));
      const saved = record.qaAdmission?.shipCertificate;
      const certificate = saved ?? (options.shipCertificate ? fs.readFileSync(options.shipCertificate, 'utf8') : null);
      if (typeof certificate !== 'string' || !certificate.trim()) throw new Error(`${record.issue}: нужен сертификат Ship`);
      requireQaPassed({ root: options.root, config, issue: record.issue, head: record.head, shipCertificate: shipCertificateCore(certificate),
        state, legacyPublications: legacyPublicationsAtAdmission(options.root, issues, recipeSource, state) });
    }
    return guardedAction(state);
  }));
}

function installedEntries(place, env, wave) {
  if (place.kind === 'claude') return claudeEntries(place).filter(row => !row.projectPath);
  if (place.kind === 'agy') return agyEntries(place, env).filter(row => row.name === AGY_PLUGIN_NAME).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.path, ...agyProof(row.path),
  }));
  return codexEntries(place, env, { marketplace }).filter(row => row.pluginId === plugin).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.source?.path, ...codexProof(row.source?.path, env, wave),
  }));
}

// The settings reader consumes the public inventory, without recovery metadata.
export function installed(place, env) {
  const entries = installedEntries(place, env, true);
  return place.kind === 'claude' ? entries : entries.map(({ revision, enabled, tag, source, digest, ...row }) => row);
}
function versionContext(place, expected, actual) {
  return `${place.place}: expected ${expected.version}, found ${actual || 'unknown'}`;
}
function inspect(place, expected, { env, wave }, pins = true) {
  let entries = [];
  try {
    entries = installedEntries(place, env, wave);
    if (!entries.length) throw new Error('plugin not installed');
    if (place.kind === 'codex' && entries.some(row => row.enabled === false)) throw new Error('Codex plugin disabled');
    if (pins && place.kind === 'codex' && codexRef(place) !== expected.tag) throw new Error('Codex config ref differs');
    if (pins && place.kind === 'claude') {
      const settings = readJson(path.join(place.place, 'settings.json')), known = readJson(path.join(place.place, 'plugins/known_marketplaces.json'));
      verifyClaudeMarketplace(settings, known, expected.tag, place.workbench);
    }
    for (const row of entries) {
      if (row.version !== expected.version || row.gitCommitSha !== expected.sha)
        throw new Error(`installed version/commit differs: found ${row.version}@${row.gitCommitSha}, expected ${expected.version}@${expected.sha}`);
      if (!path.isAbsolute(row.installPath ?? '')) throw new Error('installed folder unavailable');
      verifyTree(row.installPath, expected, place.kind);
    }
    if (place.workbenchProject) {
      const project = claudeEntries(place).filter(row => row.projectPath === place.workbenchProject);
      const desired = expected.project ?? expected;
      if (project.length !== 1 || project[0].scope !== 'project' || project[0].version !== desired.version ||
          project[0].gitCommitSha !== desired.sha || project[0].installPath !== (desired.folder ?? entries[0].installPath))
        throw new Error('Workbench: Claude project installation differs at ' + place.place);
      if (desired !== expected) verifyTree(project[0].installPath, desired, 'claude');
    }
    return { ...place, expected: expected.version, actual: [...new Set(entries.map(row => row.version))].join(','), folders: entries.map(row => row.installPath), verified: true };
  } catch (error) {
    const actual = entries.map(row => row.version).join(',') || null;
    return { ...place, expected: expected.version, actual,
      folders: entries.map(row => row.installPath).filter(folder => path.isAbsolute(folder ?? '')), verified: false,
      error: `${versionContext(place, expected, actual)}: ${error.message}` };
  }
}
function profilePins(place) {
  return ['settings.json', 'plugins/known_marketplaces.json'].map(name => {
    const file = path.join(place.place, name), document = optional(file, {}), settings = name === 'settings.json';
    const container = settings ? document.extraKnownMarketplaces ?? {} : document;
    return { file, exists: fs.existsSync(file), settings, hadContainer: settings && Object.hasOwn(document, 'extraKnownMarketplaces'),
      hadEntry: Object.hasOwn(container, marketplace), entry: container[marketplace] ?? null };
  });
}
function restorePins(records) {
  for (const prior of records) {
    const document = optional(prior.file, {});
    const container = prior.settings ? document.extraKnownMarketplaces ??= {} : document;
    if (prior.hadEntry) container[marketplace] = prior.entry; else delete container[marketplace];
    if (prior.settings && !prior.hadContainer && !Object.keys(container).length) delete document.extraKnownMarketplaces;
    if (!prior.exists && !Object.keys(document).length) fs.rmSync(prior.file, { force: true });
    else atomicJson(prior.file, document);
  }
}
function installerMarketplaceEntry(row, allowedTags) {
  const entry = row.entry;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  const allowedKeys = row.settings ? ['source', 'autoUpdate'] : ['source', 'autoUpdate', 'installLocation', 'lastUpdated'];
  if (!keys.includes('source') || !keys.includes('autoUpdate') || entry.autoUpdate !== false ||
      keys.some(key => !allowedKeys.includes(key))) return false;
  if (!row.settings && Object.hasOwn(entry, 'installLocation')) {
    const expectedLocation = path.join(path.dirname(row.file), 'marketplaces', marketplace);
    if (typeof entry.installLocation !== 'string' || !path.isAbsolute(entry.installLocation) ||
        resolvedLocation(path.resolve(entry.installLocation)) !== resolvedLocation(expectedLocation)) return false;
  }
  if (!row.settings && Object.hasOwn(entry, 'lastUpdated')) {
    if (typeof entry.lastUpdated !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.lastUpdated) ||
        Number.isNaN(Date.parse(entry.lastUpdated))) return false;
  }
  const source = entry.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const sourceKeys = Object.keys(source);
  return sourceKeys.length === 3 && sourceKeys.every(key => ['source', 'repo', 'ref'].includes(key)) &&
    source.source === 'github' && source.repo === 'darkdepot/mono' && allowedTags.includes(source.ref);
}
function checkUpdateOptions(records, current, allowedTags) {
  const conflict = (file, detail) => new Error(
    `Workbench: ${detail} для записи ${marketplace} в ${file}; проверьте файл вручную, сверьте его с исходными настройками и повторите команду с тем же тегом`);
  for (const [index, row] of current.entries()) {
    const prior = records[index];
    if (!prior.hadEntry) {
      if (row.hadEntry && !installerMarketplaceEntry(row, allowedTags))
        throw conflict(row.file, 'обнаружены ручные изменения созданной записи каталога');
      continue;
    }
    const saved = prior.entry;
    if (!saved?.source) {
      if (!row.hadEntry || canonical(row.entry) !== canonical(saved))
        throw conflict(row.file, 'изменена исходная запись каталога');
      continue;
    }
    if (!row.hadEntry || !row.entry?.source || typeof row.entry.source !== 'object' || Array.isArray(row.entry.source))
      throw conflict(row.file, 'удалена или повреждена запись каталога');
    const source = row.entry.source;
    if (source.source !== saved.source.source || source.repo !== saved.source.repo)
      throw conflict(row.file, 'изменён источник каталога');
    if (source.ref !== saved.source.ref && !allowedTags.includes(source.ref))
      throw conflict(row.file, 'изменён тег каталога');
  }
}
function ownerAutoEdit(saved, live) {
  if (!saved?.source || !live?.hadEntry || !live.entry || typeof live.entry !== 'object') return null;
  const savedHas = Object.hasOwn(saved, 'autoUpdate');
  const liveHas = Object.hasOwn(live.entry, 'autoUpdate');
  if (liveHas ? live.entry.autoUpdate !== false && (!savedHas || live.entry.autoUpdate !== saved.autoUpdate) : savedHas) {
    return { has: liveHas, value: liveHas ? live.entry.autoUpdate : undefined };
  }
  return null;
}
function restoreUpdateOptions(place, records, allowedTags, preRollback = null) {
  const before = profilePins(place);
  checkUpdateOptions(records, before, allowedTags);
  const current = structuredClone(before);
  for (const [index, row] of current.entries()) {
    const prior = records[index];
    if (!prior.hadEntry) {
      if (!row.hadEntry) continue;
      const doc = optional(row.file, {});
      const otherMarkets = row.settings
        ? Object.keys(doc.extraKnownMarketplaces ?? {}).filter(key => key !== marketplace)
        : Object.keys(doc).filter(key => key !== marketplace);
      const keepContainer = row.settings && (prior.hadContainer || otherMarkets.length > 0);
      const otherTopKeys = Object.keys(doc).filter(key => key !== (row.settings ? 'extraKnownMarketplaces' : marketplace));
      row.hadEntry = false;
      row.entry = null;
      row.hadContainer = keepContainer;
      row.exists = prior.exists || keepContainer || otherTopKeys.length > 0;
      continue;
    }
    const saved = prior.entry;
    if (!saved?.source || !row.entry?.source) continue;
    const source = row.entry.source;
    if (source.ref !== saved.source.ref) {
      if (Object.hasOwn(saved.source, 'ref')) source.ref = saved.source.ref;
      else delete source.ref;
    }
    const ownerAuto = ownerAutoEdit(saved, preRollback?.[index]);
    if (ownerAuto) {
      if (ownerAuto.has) row.entry.autoUpdate = ownerAuto.value;
      else delete row.entry.autoUpdate;
    } else if (row.entry.autoUpdate === false) {
      if (Object.hasOwn(saved, 'autoUpdate')) row.entry.autoUpdate = saved.autoUpdate;
      else delete row.entry.autoUpdate;
    }
  }
  const changed = current.filter((row, index) => canonical(row) !== canonical(before[index]));
  if (changed.length) restorePins(changed);
  if (canonical(profilePins(place)) !== canonical(current))
    throw new Error(`Workbench: профиль не восстановлен в ${place.place}; проверьте settings.json и plugins/known_marketplaces.json вручную и повторите команду с тем же тегом`);
}
function pinClaude(place, tag, env, original, hooks) {
  const settingsFile = path.join(place.place, 'settings.json'), knownFile = path.join(place.place, 'plugins/known_marketplaces.json');
  const settings = optional(settingsFile, {}), known = optional(knownFile, {});
  const old = original ?? profilePins(place);
  settings.extraKnownMarketplaces ??= {};
  settings.extraKnownMarketplaces[marketplace] ??= { source: { source: 'github', repo: 'darkdepot/mono' } };
  known[marketplace] ??= { source: { source: 'github', repo: 'darkdepot/mono' } };
  for (const entry of [settings.extraKnownMarketplaces[marketplace], known[marketplace]]) {
    if (entry.source?.source !== 'github' || entry.source.repo !== 'darkdepot/mono') throw new Error(`unexpected Claude marketplace source at ${place.place}`);
    entry.source.ref = tag;
    entry.autoUpdate = false;
  }
  const added = hooks?.onPin?.(tag);
  try {
    atomicJson(settingsFile, settings); atomicJson(knownFile, known);
    for (const [file, value] of [[settingsFile, settings], [knownFile, known]]) if (canonical(readJson(file)) !== canonical(value)) throw new Error('profile pin read-back differs');
    const output = run('claude', ['plugin', 'list', '--json'], { env });
    JSON.parse(output);
    if (/failed to load|source doesn't match|"errors"\s*:\s*\[[^\]]*\S[^\]]*\]/i.test(output)) throw new Error('Claude catalog cannot be read');
  } catch (error) {
    restorePins(old);
    if (added && canonical(profilePins(place)) === canonical(old)) hooks?.onRevert?.(tag);
    throw new Error(`Claude pin/catalog refused at ${place.place}: ${error.message}`);
  }
}
function pinCodex(place, tag, env) {
  const options = { env: { ...env, CODEX_HOME: place.place } };
  // Codex resolves all equivalent TOML forms. Only its explicit absence
  // response is safe to ignore when bootstrapping a profile.
  try { run('codex', ['plugin', 'marketplace', 'remove', marketplace], options); }
  catch (error) {
    if (error.status !== 1 || error.stderr?.trim() !== 'Error: marketplace `mono-marketplace` is not configured or installed') throw error;
  }
  run('codex', ['plugin', 'marketplace', 'add', 'darkdepot/mono', '--ref', tag], options);
}
function put(place, expected, env, original, pinHooks) {
  if (place.kind === 'claude') {
    env = { ...env, CLAUDE_CONFIG_DIR: place.place };
    // Register clean profiles before the dual-file pin; registration never installs.
    if (!fs.existsSync(path.join(place.place, 'plugins/known_marketplaces.json'))) run('claude', ['plugin', 'marketplace', 'add', 'darkdepot/mono'], { env });
    pinClaude(place, expected.tag, env, original, pinHooks);
    run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
    const user = installed(place, env).length ? 'update' : 'install';
    run('claude', ['plugin', user, plugin, ...(place.workbenchProject ? ['--scope', 'user'] : [])], { env });
    if (place.workbenchProject) {
      // A previous project copy can be older than the user copy. Use
      // the registry command for each scope and restore the user pin last.
      const split = expected.project && expected.project.tag !== expected.tag;
      const select = tag => {
        pinClaude(place, tag, env, original, pinHooks);
        run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
      };
      if (split) select(expected.project.tag);
      run('claude', ['plugin', 'update', plugin, '--scope', 'project'], { env, cwd: place.workbenchProject });
      if (split) select(expected.tag);
    }
  } else {
    pinCodex(place, expected.tag, env);
    run('codex', ['plugin', 'add', plugin, '--json'], { env: { ...env, CODEX_HOME: place.place } });
  }
}
// The Claude profiles of this home that carry a plugin registry (~/.claude, ~/.claude-*).
export function claudeProfiles(home) {
  return fs.readdirSync(home).filter(name => name.startsWith('.claude')).map(name => path.join(home, name)).filter(dir => fs.existsSync(path.join(dir, 'plugins/installed_plugins.json')));
}
// Project copies of the plugin: a local mono@mono-dev or a project-scoped install, in Claude profiles and Codex homes.
export function pluginCopies(claudeDirs, codexPlaces, env) {
  const copies = [];
  for (const dir of [...new Set(claudeDirs)]) {
    const entries = optional(registryFile({ place: dir }), { plugins: {} }).plugins ?? {};
    for (const [id, rows] of Object.entries(entries)) for (const row of rows) if (id === 'mono@mono-dev' || id === plugin && row.projectPath) copies.push({ place: dir, plugin: id, ...row });
  }
  for (const place of codexPlaces) {
    for (const row of codexEntries(place, env, { marketplace }))
      if (row.pluginId === plugin && row.projectPath) copies.push({ place: place.place, plugin: row.pluginId, ...row });
    for (const row of codexEntries(place, env, { marketplace: 'mono-dev' }))
      if (row.pluginId === 'mono@mono-dev') copies.push({ place: place.place, plugin: row.pluginId, ...row });
  }
  return copies;
}
// A fresh session is a model call; 0.75.0 ran it under a 360 s limit, keep that margin.
const FRESH_TIMEOUT = 360_000;
// desired: the release this place must hold now (the previous one during rollback).
function fresh(place, verified, env, cwd, home, desired) {
  if (place.kind === 'claude') {
    // The standard profile keeps its login only when Claude finds ~/.claude by default.
    const claudeEnv = { ...env, CLAUDE_CONFIG_DIR: place.place };
    if (resolvedLocation(place.place) === resolvedLocation(path.join(home, '.claude'))) delete claudeEnv.CLAUDE_CONFIG_DIR;
    // A short prompt: a large profile overflows the context of a search task. The init event lists what loaded.
    const rows = run('claude', ['-p', 'Reply with the single word OK. Do not use tools.', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', '--tools', 'Read', '--permission-mode', 'dontAsk'], { cwd, env: claudeEnv, timeout: FRESH_TIMEOUT })
      .trim().split('\n').map(line => JSON.parse(line));
    const init = rows.filter(row => row.type === 'system' && row.subtype === 'init'), reply = rows.filter(row => row.type === 'result');
    const mono = init[0]?.plugins?.filter(row => row.name === 'mono') ?? [];
    if (init.length !== 1 || mono.length !== 1 || mono[0].source !== plugin || !verified.folders.includes(mono[0].path) ||
        !init[0].skills?.includes('mono:ship') || reply.length !== 1 || reply[0].is_error !== false ||
        !fs.statSync(path.join(mono[0].path, 'skills/ship/SKILL.md'), { throwIfNoEntry: false })?.isFile())
      throw new Error(`fresh session did not load mono:ship from the verified folder at ${place.place}`);
    return;
  }
  const prompt = 'Find the installed mono:ship skill in this fresh session. Do not invoke it or change files. Return only JSON {"skill":"mono:ship","path":"absolute path to its SKILL.md"}. If unavailable return {"skill":null,"path":null}.';
  const rows = run('codex', ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--cd', cwd, prompt], { cwd, env: { ...env, CODEX_HOME: place.place }, timeout: FRESH_TIMEOUT })
    .trim().split('\n').map(line => JSON.parse(line));
  const result = JSON.parse(rows.filter(row => row.type === 'item.completed' && row.item?.type === 'agent_message').at(-1)?.item.text);
  // Codex loads skills from its version cache, not from the marketplace clone it lists.
  const cache = desired?.version ? path.join(place.place, 'plugins/cache/mono-marketplace/mono', desired.version) : null;
  if (cache && result.skill === 'mono:ship' && result.path === path.join(cache, 'skills/ship/SKILL.md')) { verifyTree(cache, desired, 'codex'); return; }
  if (result.skill !== 'mono:ship' || !verified.folders.some(folder => result.path === path.join(folder, 'skills/ship/SKILL.md'))) throw new Error(`fresh session cannot find mono:ship at ${place.place}`);
}
// T7 (Stand Row 8 & Probe 22): Default CLI login check run after place reconciliation and BEFORE fresh().
// Skips under `node --test` or MONO_CLAUDE_LOGIN_CHECK=off (matching scripts/claude-login.mjs), unless overridden.
export function defaultCheckLogin({ place, kind, env = process.env, home = os.homedir() } = {}) {
  if (env?.MONO_CLAUDE_LOGIN_CHECK === 'off' || Boolean(env?.NODE_TEST_CONTEXT)) {
    return { ok: true, skipped: true };
  }
  const targetKind = kind ?? place?.kind;
  const targetPlace = place?.place ?? '';
  if (targetKind === 'claude') {
    const claudeEnv = { ...env, CLAUDE_CONFIG_DIR: targetPlace };
    if (targetPlace && resolvedLocation(targetPlace) === resolvedLocation(path.join(home, '.claude'))) {
      delete claudeEnv.CLAUDE_CONFIG_DIR;
    }
    const res = spawnSync('claude', ['--safe-mode', '--setting-sources', '', 'auth', 'status', '--json'], {
      env: claudeEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (res.error) {
      return { ok: false, reason: `нужен вход Claude (${targetPlace}): ${res.error.message}` };
    }
    const stdout = String(res.stdout ?? '').trim();
    const stderr = String(res.stderr ?? '').trim();
    let parsed = null;
    try { parsed = stdout ? JSON.parse(stdout) : null; } catch { parsed = null; }
    if (parsed?.loggedIn === false) {
      return { ok: false, reason: `нужен вход Claude (${targetPlace})` };
    }
    if (res.status === 0 && parsed?.loggedIn === true) {
      return { ok: true };
    }
    const detail = stderr || stdout || `exit ${res.status ?? 'timeout'}`;
    return { ok: false, reason: `нужен вход Claude (${targetPlace}): ${detail}` };
  }
  if (targetKind === 'codex') {
    const res = spawnSync('codex', ['login', 'status'], {
      env: { ...env, CODEX_HOME: targetPlace },
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (res.error) {
      return { ok: false, reason: `нужен вход Codex (${targetPlace}): ${res.error.message}` };
    }
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    if (/not logged in/i.test(combined) || res.status !== 0) {
      return { ok: false, reason: `нужен вход Codex (${targetPlace})${combined ? ': ' + combined : ''}` };
    }
    return { ok: true };
  }
  return { ok: true };
}
export function cwdOf(pid) {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/${pid}/cwd`);
  const value = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find(line => line.startsWith('n'));
  if (!value) throw new Error(`process cwd unavailable: ${pid}`);
  return value.slice(1);
}
export function processPlaces(host) {
  return host.processes().flatMap(row => {
    const command = /(?:^|[\s/])(claude|codex)(?:\.(?:js|mjs))?(?:\s|$)/.exec(row.command)?.[1];
    if (!command || row.state?.startsWith('Z')) return [];
    let cwd = null;
    try {
      cwd = host.cwdOf(row.pid);
      if (!path.isAbsolute(cwd ?? '')) throw new Error('absolute process cwd unavailable');
    } catch (error) { throw Object.assign(new Error(`process cwd unavailable: ${row.pid}: ${error.message}`), { waiting: true, pid: row.pid }); }
    return [{ pid: row.pid, command, cwd, startedAt: row.procStartEpoch, argv: row.command }];
  });
}
async function restartWatcher(folder, options, expected) {
  const pulseFile = path.join(options.root, 'watcher.json'), old = optional(pulseFile, null);
  if (old && (!Number.isSafeInteger(old.pid) || old.pid <= 0 || typeof old.procStart !== 'string' || !old.procStart.trim())) throw new Error('invalid watcher process identity');
  if (old && processStart(old.pid) === old.procStart) {
    process.kill(old.pid, 'SIGTERM');
    const until = Date.now() + 10_000;
    while (processStart(old.pid) === old.procStart && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    if (processStart(old.pid) === old.procStart) throw new Error('previous watcher did not stop');
  }
  const log = fs.openSync(path.join(options.root, 'watcher-install.log'), 'a', 0o600), started = Date.now();
  const child = spawn(process.execPath, [path.join(folder, 'scripts/watch-workers.mjs'), '--root', options.root, '--config', options.config],
    { detached: true, env: options.env, stdio: ['ignore', log, log] });
  child.on('error', () => {}); child.unref(); fs.closeSync(log);
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
    const pulse = optional(pulseFile, null);
    if (pulse?.pid === child.pid && pulse.packVersion === expected.version && Date.parse(pulse.startedAt) >= started - 1000 &&
        Date.parse(pulse.beatAt) >= started - 1000 && Date.parse(pulse.beatAt) <= Date.now() + 1000 && pulse.intervalSec > 0 &&
        Date.now() - Date.parse(pulse.beatAt) <= pulse.intervalSec * 3000 && pulse.procStart && processStart(pulse.pid) === pulse.procStart) return;
    if (child.exitCode !== null || child.signalCode) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (child.pid && processStart(child.pid)) process.kill(child.pid, 'SIGTERM');
  throw new Error('fresh new-version watcher pulse unavailable');
}
async function locks(files, action, lockOpts = {}, index = 0) {
  if (index === files.length) return action();
  const file = files[index];
  if (lockOpts.adoptOperationLocks && lockOpts.operationId && fs.existsSync(file)) {
    let held = null;
    try { held = readJson(file); } catch { held = null; }
    const selfStart = processStart(process.pid);
    // Only adopt directly if THIS exact live process already owns the lock (e.g. in-process rollback resume);
    // dead previous-process locks of this op are atomically replaced IN PLACE by withLock below.
    if (held?.operationId === lockOpts.operationId && held?.pid === process.pid &&
        (!selfStart || !held.procStart || held.procStart === selfStart) && held?.lockId) {
      lockOpts.onAcquired?.(file, held);
      try {
        return await locks(files, action, lockOpts, index + 1);
      } finally {
        if (!(typeof lockOpts.keepOnExit === 'function' && lockOpts.keepOnExit())) {
          try {
            const cur = fs.existsSync(file) ? readJson(file) : null;
            if (cur?.lockId === held.lockId) fs.unlinkSync(file);
          } catch { /* ignore */ }
        }
      }
    }
  }
  return withLock(file, holder => {
    lockOpts.onAcquired?.(file, holder);
    return locks(files, action, lockOpts, index + 1);
  }, {
    reclaim: true,
    operationId: lockOpts.operationId ?? null,
    bootUuid: lockOpts.bootUuid,
    reclaimOptions: lockOpts.reclaimOptions ?? (lockOpts.operationId ? { callerOperationId: lockOpts.operationId } : null),
    keepOnExit: lockOpts.keepOnExit ?? null,
  });
}

// MONO-532 (U7, R9): the release that turns the tester on before merge by default (its tree carries qa-setup.mjs)
// records, once per product state root, when it was installed (qa-setup.mjs recordTesterDefault).
export const TESTER_DEFAULT_MARKER = 'scripts/qa-setup.mjs';

export function verifyInstallQuiescence(root, roots, config, wave = false, options = {}) {
  for (const dir of roots) {
    if (dir !== root && isBenchRoot(dir) && !inspectBenchRoot(dir, options).active) continue;
    const workers = readJson(path.join(dir, 'workers.json'));
    // This wave must retain its landed/stopped provenance until close. These
    // records are history, not active attempts; an unproven/paused one still blocks.
    const active = dir === root && wave ? Object.fromEntries(Object.entries(workers).filter(([, entry]) => attemptState(dir, entry, readConfigFile(config)).state !== 'landed')) : workers;
    verifyQuiescence(readJson(path.join(dir, 'control.json')), active);
  }
}

export async function recoverInstallWave(root, sha) {
  for (const file of [path.join(root, 'landing/pending-install.json.lock'), path.join(root, 'landing/guard', `${sha}.json.lock`)]) {
    await withLock(file, () => {}, { reclaim: true });
  }
}

export async function replayClosedWave(args, places, close = closeDrain) {
  const file = path.join(args.root, 'landing/installed', `${args['install-sha']}.json`);
  if (!fs.existsSync(file)) return false;
  const failed = places.find(place => !place.verified);
  if (failed) throw new Error('closed wave differs from installed places; use standalone repair: ' + failed.error);
  const archive = readJson(file);
  const result = await close({ ...args, evidence: archive.evidence ?? JSON.stringify(places) }, { underInstallLocks: true });
  if (result.code !== 0) throw new Error('landing-drain close replay refused installation');
  return true;
}

// The first release record and control snapshot never change. Later completed
// runs may append first-seen recovery records for additional places.
export function installRecord(file) {
  const record = readJson(file), directory = file.replace(/\.json$/, '.places');
  const places = [...record.places];
  if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory).sort()) {
    if (!/^\d{6}\.json$/.test(name)) throw new Error(`unexpected place recovery record: ${name}`);
    const extension = readJson(path.join(directory, name));
    if (extension.tag !== record.tag || extension.sha !== record.sha || !Array.isArray(extension.places)) throw new Error('place recovery record differs from release');
    for (const place of extension.places) {
      if (places.some(prior => prior.place === place.place)) throw new Error('duplicate place recovery record');
      places.push(place);
    }
  }
  return { ...record, places };
}

async function installMultiPlace(input, overrides = {}) {
  const options = { home: os.homedir(), env: process.env, wave: false, profiles: [], removePlaces: [], watcherConfigs: {}, ...input };
  const host = { processes: processTable, cwdOf, restartWatcher, verifyDrain, closeDrain, checkLogin: defaultCheckLogin, ...overrides };
  const processes = host.processes;
  const uid = process.getuid();
  host.processes = () => {
    try {
      const rows = processes();
      if (!Array.isArray(rows)) throw new Error('process commands unavailable');
      const unknown = rows.filter(row => (row.uid === undefined || row.uid === uid) && !row.state?.startsWith('Z') && !row.command?.trim());
      if (unknown.length) {
        const current = processes();
        if (!Array.isArray(current) || unknown.some(row => current.some(next =>
          next.pid === row.pid && (!row.procStart || !next.procStart || next.procStart === row.procStart)))) {
          throw new Error('process commands unavailable');
        }
      }
      return rows;
    } catch (error) { throw Object.assign(error, { waiting: true }); }
  };
  const result = { code: 1, outcome: 'stopped', places: [], holders: [], restart: [], localCopies: [] };
  let saved, snapshot, baseline, places = [], expected, paused = false, root, progressFile, progress, releaseRepo = null;
  let activeOp = null, activeOpRoot = null, keepProductBansOnExit = false;
  const settleOpenOp = (exitKind, reason = null) => {
    if (!activeOp || !activeOpRoot) return;
    try {
      const curOp = readOperation(activeOpRoot);
      if (!curOp || curOp.id !== activeOp.id || !curOp.open) return;
      if (curOp.outcome === 'rollback-incomplete') {
        updateOperation(activeOpRoot, activeOp.id, op => {
          op.exitKind = exitKind;
          if (reason && !op.reason) op.reason = reason;
        });
        return;
      }
      if (!curOp.startedReplacement && !curOp.rollbackIntent) {
        closeOperation(activeOpRoot, activeOp.id, {
          outcome: 'not-installed',
          exitKind,
          reason,
          removeActiveFile: true,
        });
      } else {
        updateOperation(activeOpRoot, activeOp.id, op => {
          op.exitKind = exitKind;
          if (reason) op.reason = reason;
        });
      }
    } catch { /* best effort */ }
  };
  const setOpStepDeadline = (step, limitSeconds) => {
    if (!activeOp || !activeOpRoot || activeOp.open === false) return;
    try {
      const sample = readMonotonicClock({ readClock: options.readClock });
      activeOp = updateOperation(activeOpRoot, activeOp.id, op => {
        op.stepDeadline = sample.ok
          ? { step, startedClock: sample.reading, limitSeconds }
          : { step, startedClock: null, limitSeconds };
      });
    } catch { /* best effort */ }
  };
  const inspectDeadlineSeconds = place => (place.kind === 'codex' ? 300 : 120);
  const readPlaceEntries = place => {
    setOpStepDeadline('inspect-entries:' + place.place, inspectDeadlineSeconds(place));
    if (typeof options.onBeforeInspect === 'function') {
      options.onBeforeInspect({ phase: 'entries', place, activeOp });
    }
    return installedEntries(place, options.env, options.wave);
  };
  const inspectPlace = (place, desired, pins = true) => {
    setOpStepDeadline('inspect:' + place.place, inspectDeadlineSeconds(place));
    if (typeof options.onBeforeInspect === 'function') {
      options.onBeforeInspect({ phase: 'inspect', place, activeOp });
    }
    return inspect(place, desired, options, pins);
  };
  const releases = new Map();
  const target = tag => {
    if (!releases.has(tag)) {
      releaseRepo.ensureTag(tag);
      releases.set(tag, release(options.repo, tag, options.env));
    }
    return releases.get(tag);
  };
  try {
    // Bind pre-opened detached operation BEFORE any tag/repo/config check so early failures
    // record their reason and close the operation instead of leaving it stuck in `waiting`.
    if (options.operationId) {
      const earlyRoot = options.root
        ? resolvedLocation(path.resolve(options.root))
        : workbenchStateRoot(options.home);
      const earlyOp = readOperation(earlyRoot);
      if (earlyOp && earlyOp.id === options.operationId) {
        activeOp = earlyOp;
        activeOpRoot = earlyRoot;
        result.operationId = activeOp.id;
      }
    }
    if (!options.config) {
      options.home = resolvedLocation(path.resolve(options.home));
      const wbRoot = workbenchStateRoot(options.home);
      if (options.root) {
        if (!path.isAbsolute(options.root)) throw new Error('absolute --root required');
        options.root = profilePath(options.root);
      } else {
        options.root = wbRoot;
      }
      if (options.root !== wbRoot) throw new Error('absolute --config required');
      if (options.wave) throw new Error('--wave requires --config');
    } else {
      for (const field of ['root', 'config']) {
        if (!path.isAbsolute(options[field] ?? '')) throw new Error(`absolute --${field} required`);
        options[field] = path.resolve(options[field]);
      }
    }
    releaseRepo = openReleaseRepo(options);
    options.repo = releaseRepo.repo;
    root = options.root;
    const products = path.resolve(options.productsRoot ?? path.dirname(root));
    expected = target(options.tag);
    if (path.dirname(root) !== products) throw new Error('--root must be a product under --products-root');
    const activeCodex = path.resolve(options.env.CODEX_HOME || path.join(options.home, '.codex'));
    let wb = workbenchLocation(options);
    if (wb) checkInstallPaths(wb, expected, [{ kind: 'codex', place: activeCodex }]);
    const control = path.join(root, 'control.json');
    const benchOptions = {
      processes: host.processes,
      ...(overrides.readArgv ? { readArgv: overrides.readArgv } : processes === processTable ? { readArgv: readSystemArgv } : {}),
    };
    const candidateRoots = [...new Set([root, ...(fs.existsSync(products) ? fs.readdirSync(products, { withFileTypes: true }) : [])
      .filter(row => row.isDirectory() && ['workers.json', 'control.json'].some(file => fs.existsSync(path.join(products, row.name, file))))
      .map(row => path.join(products, row.name))])].sort();
    const abandonedBenchRoots = [];
    const roots = candidateRoots.filter(dir => {
      if (dir === root || !isBenchRoot(dir)) return true;
      if (!inspectBenchRoot(dir, benchOptions).active) {
        abandonedBenchRoots.push(dir);
        return false;
      }
      return true;
    });
    // Dispatch always precedes launch, matching orchestrator publication order.
    const lockFiles = ['dispatch.lock', 'launch.lock'].flatMap(name => roots.map(dir => path.join(dir, name)));
    const installLock = path.join(products, 'pack-install.lock');

    // T4 (U5, item 9): Open operation record via linkSync and wait for U5 turn boundary
    // BEFORE acquiring any lock, pause, or U3 hold.
    const opSupported = Boolean(wb && !options.checkAdmission && expected.tree.has('scripts/workbench-publication.mjs'));
    const parentPidEnv = Number(options.env?.MONO_PACK_INSTALL_PARENT ?? process.env.MONO_PACK_INSTALL_PARENT);
    const parentStartEnv = String(options.env?.MONO_PACK_INSTALL_PARENT_START ?? process.env.MONO_PACK_INSTALL_PARENT_START ?? '');
    const actualParentStart = Number.isSafeInteger(parentPidEnv) && parentPidEnv > 0 && parentPidEnv === process.ppid
      ? processStart(parentPidEnv)
      : null;
    const verifiedInstallerParent = actualParentStart && (!parentStartEnv || actualParentStart === parentStartEnv)
      ? { pid: parentPidEnv, procStart: actualParentStart }
      : null;
    let codexOutsideWorkbench = Boolean(wb && (options.codexOutsideWorkbench === true || options.env?.MONO_WB_CODEX_OUTSIDE === '1'));
    let codexIncompatibleWithPrior = Boolean(options.codexIncompatibleWithPrior === true);
    let resumedIncompleteRollback = false;
    let resumedPostDecision = false;
    let resumedPostReadyAt = false;
    let u5Selection = null;
    if (opSupported) {
      activeOpRoot = wb.root;
      // Clean any leftover agent registrations from a prior failed bootout before preparing a new op.
      try { cleanupLeftoverAgents(wb.root, options.agentCleanupOptions); } catch { /* best effort */ }
      const bootSample = readMonotonicClock({ readClock: options.readClock });
      const bootUuid = bootSample.ok ? bootSample.reading.bootUuid : currentBootUuid();
      if (options.operationId) {
        activeOp = readOperation(wb.root);
        if (!activeOp || activeOp.id !== options.operationId) {
          throw new Error('не найдена открытая операция ' + options.operationId);
        }
        resumedPostDecision = Boolean(!activeOp.readyAt && (activeOp.outcome === 'installed' || activeOp.outcome === 'rolled-back'));
        resumedIncompleteRollback = !resumedPostDecision && (activeOp.outcome === 'rollback-incomplete' || Boolean(activeOp.rollbackIntent) || options.mode === 'rollback');
        if (verifiedInstallerParent && !activeOp.installerParent) {
          activeOp = updateOperation(wb.root, activeOp.id, op => { op.installerParent = verifiedInstallerParent; });
        }
      } else {
        const openRes = openOperationOrCloseDeadCollection(wb.root, {
          tag: expected.tag,
          version: expected.version,
          sha: expected.sha,
          mode: 'work',
          productsRoot: products,
          profiles: wb.profiles.map(p => p.name),
          bootUuid,
          installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) ?? process.pid },
          installerParent: verifiedInstallerParent,
          previousControl: {},
          packRoots: {},
          isPidAlive: options.isPidAlive,
          currentBootUuid: bootUuid,
          home: options.home,
        }, {
          home: options.home,
          profiles: wb.profiles,
          bootUuid,
          readClock: options.readClock,
          checkAlive: options.checkLiveClaudeAlive ?? true,
          isPidAlive: options.isPidAlive,
          isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
          checkLaunchdJob: options.checkLaunchdJob,
          launchctl: options.launchctl,
          uid: options.uid,
        });
        if (openRes.blocked) {
          return { ...result, ...openRes.response };
        }
        const opened = openRes.opened;
        activeOp = opened.operation;
        resumedIncompleteRollback = Boolean(opened.resumedIncompleteRollback);
        resumedPostDecision = Boolean(opened.resumedPostDecision);
        resumedPostReadyAt = Boolean(opened.resumedPostReadyAt);
      }
      // T7 (П4/П5): Resuming via --operation-id or dead-op recovery MUST inherit the operation's П4/П5 mode
      // even when the resuming caller (e.g. temporary launchd agent) did not repeat CLI flags.
      if (activeOp.codexOutsideWorkbench === true) codexOutsideWorkbench = true;
      if (activeOp.codexIncompatibleWithPrior === true) codexIncompatibleWithPrior = true;
      if (codexOutsideWorkbench && (!activeOp.codexOutsideWorkbench || (codexIncompatibleWithPrior && !activeOp.codexIncompatibleWithPrior))) {
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.codexOutsideWorkbench = true;
          if (codexIncompatibleWithPrior) op.codexIncompatibleWithPrior = true;
        });
      }
      // Blocker #7 & T7 Probe 19: when resuming a dead prior operation of another tag (rollback or post-decision),
      // finish that prior tag FIRST before installing any new tag!
      if ((resumedIncompleteRollback || resumedPostDecision || resumedPostReadyAt || activeOp.rollbackIntent) && activeOp.tag && activeOp.tag !== expected.tag) {
        expected = target(activeOp.tag);
        result.finishedPriorOperation = activeOp.id;
      }
      result.operationId = activeOp.id;
    }

    const hydrateFinalPlaces = (opObj, progObj, explicitPlaces = null) => {
      if (Array.isArray(explicitPlaces) && explicitPlaces.length) return explicitPlaces;
      if (Array.isArray(opObj?.places) && opObj.places.length) return opObj.places;
      if (Array.isArray(progObj?.places) && progObj.places.length) return progObj.places;
      if (Array.isArray(progObj?.workbench?.places) && progObj.workbench.places.length) {
        const inspectTarget = opObj?.outcome === 'rolled-back' && progObj?.workbench?.previous
          ? (() => { try { return target('v' + JSON.parse(progObj.workbench.previous).version); } catch { return expected; } })()
          : expected;
        return progObj.workbench.places.map(p => inspectPlace(p, inspectTarget, false));
      }
      return [];
    };

    // T7 (Probe 19, «Фаза отката в файле» row 5): crash between readyAt and writing progress.outcome.
    // Finish writing progress.outcome and verified places with 0 replacement commands and return cleanly.
    if (activeOp && resumedPostReadyAt) {
      const pf = path.join(root, 'landing/install', `${expected.tag}.progress.json`);
      let prog = fs.existsSync(pf) ? readJson(pf) : null;
      const resolvedPlaces = hydrateFinalPlaces(activeOp, prog);
      if (prog && (!prog.outcome || (resolvedPlaces.length && (!Array.isArray(prog.places) || !prog.places.length)))) {
        prog.pauseActive = false;
        prog.outcome = activeOp.outcome;
        if (resolvedPlaces.length && (!Array.isArray(prog.places) || !prog.places.length)) {
          prog.places = resolvedPlaces;
        }
        atomicJson(pf, prog);
        const progBack = readJson(pf);
        if (progBack?.outcome !== activeOp.outcome || (resolvedPlaces.length && !Array.isArray(progBack?.places))) {
          throw new Error('не подтверждено обратное чтение outcome журнала тега');
        }
      }
      const resolvedWorkbench = prog?.workbench?.active ?? (fs.existsSync(wb.file) ? readJson(wb.file) : null);
      if (resolvedPlaces.length && (!Array.isArray(activeOp.places) || !activeOp.places.length)) {
        try { activeOp = updateOperation(wb.root, activeOp.id, op => { op.places = resolvedPlaces; if (resolvedWorkbench) op.workbench = resolvedWorkbench; }); } catch { /* ignore */ }
      }
      return {
        ...result,
        places: resolvedPlaces,
        ...(resolvedWorkbench ? { workbench: resolvedWorkbench } : {}),
        code: activeOp.outcome === 'installed' ? 0 : 1,
        outcome: activeOp.outcome,
        readyAt: activeOp.readyAt,
        finalizedWithoutReplacement: true,
      };
    }

    // T7 (Probe 19, «Фаза отката в файле» row 4): crash between decision (`installed`|`rolled-back`) and `readyAt`.
    // Finish finalization with 0 replacement commands; on mismatch restore released bans first, then rollback or rollback-incomplete!
    if (activeOp && resumedPostDecision) {
      const pf = path.join(root, 'landing/install', `${expected.tag}.progress.json`);
      const postRes = await withLock(installLock, async lockHolder => {
        const fin = await finishPostDecisionFinalization({
          root: wb.root,
          opId: activeOp.id,
          home: options.home,
          installLock,
          expectedInstallLockId: lockHolder?.lockId ?? null,
          progressFile: pf,
          isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
          readClock: options.readClock,
          verifyPlace: options.verifyFinalPlace ?? null,
          onBeforeStep: options.onBeforeBanStep ?? null,
          onAfterStep: options.onAfterBanStep ?? null,
        });
        return fin;
      }, {
        reclaim: true,
        operationId: activeOp.id,
        bootUuid: activeOp.bootUuid,
        reclaimOptions: { callerOperationId: activeOp.id, operation: activeOp },
      });
      if (postRes.ok) {
        const latestOp = (() => { try { return readOperation(wb.root); } catch { return null; } })();
        const prog = fs.existsSync(pf) ? readJson(pf) : null;
        const resolvedPlaces = hydrateFinalPlaces(latestOp ?? activeOp, prog, postRes.places);
        if (prog && resolvedPlaces.length && (!Array.isArray(prog.places) || !prog.places.length)) {
          prog.places = resolvedPlaces;
          atomicJson(pf, prog);
          if (!Array.isArray(readJson(pf)?.places)) {
            throw new Error('не подтверждено обратное чтение places журнала тега');
          }
        }
        const resolvedWorkbench = prog?.workbench?.active ?? (fs.existsSync(wb.file) ? readJson(wb.file) : null);
        if (latestOp?.open && ((resolvedPlaces.length && (!Array.isArray(latestOp.places) || !latestOp.places.length)) || (resolvedWorkbench && !latestOp.workbench))) {
          try { updateOperation(wb.root, activeOp.id, op => { if (resolvedPlaces.length) op.places = resolvedPlaces; if (resolvedWorkbench) op.workbench = resolvedWorkbench; }); } catch { /* ignore */ }
        }
        const hasPending = Boolean(latestOp?.selected?.sessionIds?.length) || Boolean(options.keepOpenForCollection);
        if (latestOp?.open && !hasPending) {
          closeOperation(wb.root, activeOp.id, {
            outcome: postRes.outcome,
            exitKind: 'handedOver',
            collected: true,
            removeActiveFile: true,
          });
        }
        return {
          ...result,
          places: resolvedPlaces,
          ...(resolvedWorkbench ? { workbench: resolvedWorkbench } : {}),
          code: postRes.outcome === 'installed' ? 0 : 1,
          outcome: postRes.outcome,
          readyAt: postRes.readyAt,
          publication: postRes.publication,
          finalizedWithoutReplacement: true,
        };
      }
      if (postRes.generationChanged) {
        return { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: postRes.reason };
      }
      if (postRes.pauseRestoreFailed) {
        keepProductBansOnExit = true;
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.outcome = 'pause-restore-failed';
          op.exitKind = 'stopped';
          op.reason = postRes.reason;
        });
        return { ...result, code: 1, outcome: 'pause-restore-failed', reason: postRes.reason };
      }
      if (postRes.mismatch) {
        if (activeOp.outcome === 'installed') {
          const rbPubNum = activeOp.rollbackIntent?.publicationNumber ?? nextRollbackPublicationNumber(wb.root, activeOp, { home: options.home });
          activeOp = recordRollbackIntent(wb.root, activeOp.id, {
            reason: postRes.reason ?? 'не сошлось после записи исхода',
            publicationNumber: rbPubNum,
            attempt: (activeOp.rollbackIntent?.attempt ?? 0) + 1,
          });
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.outcome = null;
            op.phase = 'rollback';
          });
          if (fs.existsSync(pf)) {
            const prog = readJson(pf);
            prog.phase = 'rollback';
            prog.reason = postRes.reason ?? 'не сошлось после записи исхода';
            delete prog.outcome;
            atomicJson(pf, prog);
          }
          resumedPostDecision = false;
          resumedIncompleteRollback = true;
          // Fall through into normal rollback pipeline with bans already restored & standing!
        } else {
          keepProductBansOnExit = true;
          const incReason = 'возврат не завершён: ' + (postRes.reason ?? 'не сошлось после записи исхода');
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.outcome = 'rollback-incomplete';
            op.exitKind = 'stopped';
            op.reason = incReason;
            if (postRes.holders) op.holders = postRes.holders;
          });
          return { ...result, code: 1, outcome: 'rollback-incomplete', ...(postRes.holders ? { holders: postRes.holders } : {}), reason: incReason };
        }
      } else {
        return { ...result, code: 1, outcome: 'stopped', reason: postRes.reason ?? 'не удалось завершить фиксацию операции' };
      }
    }

    let u5PendingTargets = null;
    let lastSubagentStats = {};
    const maxU5WaitRounds = options.u5MaxRounds ?? 20;
    for (let u5Round = 0; ; u5Round++) {
      // Forward U5 operation-boundary wait BEFORE locks, pause, holdU3, or agent registration.
      if (opSupported && !resumedIncompleteRollback && !activeOp.rollbackIntent) {
        const preSel = selectTransitioningSessions({
          home: options.home,
          monoRoot: wb.root,
          root: wb.root,
          mode: 'work',
          profiles: wb.profiles,
          checkAlive: options.checkLiveClaudeAlive ?? true,
          isPidAlive: options.isPidAlive,
          readClock: options.readClock,
        });
        const mergedTargets = u5PendingTargets
          ? [...new Map([...u5PendingTargets, ...preSel.sessions].map(s => [s.claudeId, s])).values()]
          : (Array.isArray(options.u5Sessions) ? options.u5Sessions : preSel.sessions);
        u5PendingTargets = null;
        if (mergedTargets.length > 0) {
          const waitRes = await waitForOperationBoundary({
            root: wb.root,
            opId: activeOp.id,
            sessions: mergedTargets,
            readClock: options.readClock,
            pollIntervalMs: options.u5PollIntervalMs ?? 50,
            reportAfterSeconds: options.u5ReportAfterSeconds,
            maxPolls: options.u5MaxPolls ?? Infinity,
            isPidAlive: options.isPidAlive,
            onReport: options.onU5Report,
            checkAlive: options.checkLiveClaudeAlive ?? true,
          });
          if (!waitRes.ready) {
            settleOpenOp('waiting', 'ожидание границы операции U5');
            return {
              ...result,
              code: 2,
              outcome: 'waiting',
              operationId: activeOp.id,
              holders: waitRes.holders,
              reported: waitRes.reported,
              reason: 'ожидание границы операции U5',
            };
          }
          lastSubagentStats = waitRes.subagentStatsBySession ?? {};
        } else {
          lastSubagentStats = {};
        }
      }

      // T5 «Подготовка до первого замка» (Blocker #1/#2 fix): register temporary launchd agent
      // AFTER U5 wait (П2) and BEFORE taking the first lock. Enabled by default for real macOS runs
      // (CLI, --detach, or real non-overridden installPack) unless explicitly disabled (temporaryAgent: false).
      const enableTempAgent = Boolean(
        opSupported &&
        activeOp &&
        !activeOp.agent &&
        options.temporaryAgent !== false &&
        !options.adoptedLockId &&
        !options.adoptedLock &&
        options.env?.MONO_DISABLE_TEMP_AGENT !== '1' &&
        (Boolean(options.temporaryAgent) || options.useTemporaryAgent === true || (process.platform === 'darwin' && Object.keys(overrides).length === 0))
      );
      if (enableTempAgent) {
        const tempOpts = (options.temporaryAgent && typeof options.temporaryAgent === 'object') ? options.temporaryAgent : {};
        const binDirs = (options.env?.PATH ?? process.env.PATH ?? '')
          .split(path.delimiter)
          .filter(d => d && ['node', 'claude', 'codex'].some(bin => fs.existsSync(path.join(d, bin))));
        const staged = stageAgentBundle({
          root: wb.root,
          opId: activeOp.id,
          sourcePackRoot: tempOpts.sourcePackRoot ?? installerRoot,
          context: {
            root: wb.root,
            productsRoot: products,
            repo: options.repo ?? null,
            config: options.config ?? null,
            profiles: wb.profiles.map(p => ({ name: p.name, dir: p.dir })),
            codexHome: activeCodex,
            binDirs,
            tag: expected.tag,
            home: options.home,
            codexOutsideWorkbench,
            codexIncompatibleWithPrior,
          },
        });
        const pubForAgent = activeOp.publicationNumber ?? ((activeOp.previousPublicationNumber ?? 0) + 1);
        const reg = await registerTemporaryAgent({
          root: wb.root,
          opId: activeOp.id,
          pubNumber: pubForAgent,
          opDir: staged.opDir,
          manifestFile: staged.manifestFile,
          agentScript: staged.agentScript,
          bundleSha256: staged.bundleSha256,
          expectedBootUuid: activeOp.bootUuid,
          env: tempOpts.env ?? buildAgentEnv({ home: options.home, binDirs }),
          ...tempOpts,
        });
        if (!reg.ok) {
          closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: reg.reason, removeActiveFile: true });
          activeOp = null;
          return { ...result, code: 1, outcome: 'stopped', reason: reg.reason };
        }
        const markFresh = verifyAgentReadyMark(staged.opDir, {
          opId: activeOp.id,
          pubNumber: pubForAgent,
          expectedBundleSha256: staged.bundleSha256,
          expectedBootUuid: activeOp.bootUuid,
          now: tempOpts.now ?? Date.now,
          throttleIntervalMs: tempOpts.throttleIntervalMs,
        });
        if (!markFresh.ok) {
          try {
            const lc = tempOpts.launchctl ?? defaultLaunchctl;
            const uid = tempOpts.uid ?? process.getuid?.() ?? 0;
            lc(['bootout', `gui/${uid}/${reg.label}`]);
          } catch { /* best effort */ }
          try { fs.rmSync(staged.opDir, { recursive: true, force: true }); } catch { /* ignore */ }
          closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: markFresh.reason, removeActiveFile: true });
          activeOp = null;
          return { ...result, code: 1, outcome: 'stopped', reason: markFresh.reason };
        }
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.agentBundleSha256 = staged.bundleSha256;
          op.agent = {
            label: reg.label,
            opDir: staged.opDir,
            plistPath: reg.plistPath,
            pid: markFresh.mark.pid,
            procStart: markFresh.mark.procStart,
            processGroup: markFresh.mark.processGroup,
            bootUuid: markFresh.mark.bootUuid,
          };
        });
      }
      setOpStepDeadline('locks', 10);

      // T6 (M1): Write `launchesClosed: true` BEFORE searching pre-lock holders & taking the first lock!
      // A direct launcher either becomes visible before reading operation.json, or reads launchesClosed and refuses.
      // Only include Mono's own plugin cache paths (never entire profile dirs, so unrelated plugin servers don't hold Mono).
      const usingRealHost = processes === processTable && !overrides.readArgv;
      const dirCwdOf = (usingRealHost || Boolean(overrides.cwdOf)) ? host.cwdOf : null;
      if (activeOp) {
        const preLockFolders = [...new Set([
          ...wb.profiles.flatMap(p => [
            path.join(p.dir, 'plugins/cache/mono-marketplace/mono'),
            ...claudeEntries({ place: p.dir }).map(row => row.installPath),
          ]),
          ...(codexOutsideWorkbench ? [] : [path.join(activeCodex, 'plugins/cache/mono-marketplace/mono')]),
        ].filter(Boolean))];
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.launchesClosed = true;
          op.bansRestored = false;
          op.productRoots = roots;
          op.replacedPackRoots = [...new Set([...(op.replacedPackRoots ?? []), ...preLockFolders])];
        });
        if (!resumedIncompleteRollback && !activeOp.rollbackIntent) {
          let preProcs, hasPreProcs = false;
          const readPreProcsOnce = () => {
            if (!hasPreProcs) { preProcs = host.processes(); hasPreProcs = true; }
            return preProcs;
          };
          const preBenchOptions = { ...benchOptions, processes: readPreProcsOnce };
          const preReviewHolders = findReviewRoundHolders({
            productsRoot: products,
            replacedFolders: preLockFolders,
            benchOptions: preBenchOptions,
            isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
            readProcessTable: readPreProcsOnce,
          });
          const preDirHolders = findPackDirectoryHolders({
            replacedFolders: preLockFolders,
            productsRoot: products,
            monoRoot: wb.root,
            op: activeOp,
            installLock,
            preLock: true,
            processes: readPreProcsOnce,
            usingRealHost,
            readArgv: benchOptions.readArgv,
            cwdOf: dirCwdOf,
            isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
            benchOptions: preBenchOptions,
          });
          const preHolders = [...preReviewHolders, ...preDirHolders].filter(h => h && h.state !== 'dead');
          if (preHolders.length > 0) {
            result.holders = [...new Map(preHolders.map(row => [canonical(row), row])).values()];
            activeOp = updateOperation(wb.root, activeOp.id, op => { op.launchesClosed = false; });
            settleOpenOp('waiting', 'holders active');
            return { ...result, code: 2, outcome: 'waiting' };
          }
        }
      }

      // If spawned by the temporary agent with --adopted-lock-id, wait briefly for transferLock to land.
      let adoptedLockSpec = options.adoptedLock ?? null;
      if (!adoptedLockSpec && options.adoptedLockId) {
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
          try {
            const curLock = readJson(installLock);
            if (curLock?.lockId === options.adoptedLockId && curLock?.pid === process.pid) break;
          } catch { /* wait for transfer */ }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        adoptedLockSpec = {
          lockId: options.adoptedLockId,
          operationId: activeOp?.id ?? options.operationId ?? null,
          returnTo: options.agentPid && options.returnLockId ? {
            pid: Number(options.agentPid),
            procStart: options.agentStart ?? null,
            processGroup: Number(options.agentGroup ?? options.agentPid),
            lockId: options.returnLockId,
            operationId: activeOp?.id ?? options.operationId ?? null,
          } : null,
        };
      }
      keepProductBansOnExit = false;
      const acquiredProductLocks = new Map();
      const opLockOpts = {
        operationId: activeOp?.id ?? null,
        bootUuid: activeOp?.bootUuid,
        adoptOperationLocks: Boolean(adoptedLockSpec || resumedIncompleteRollback),
        reclaimOptions: activeOp ? { callerOperationId: activeOp.id, operation: activeOp } : null,
        onAcquired: (file, holder) => {
          acquiredProductLocks.set(file, {
            file,
            kind: path.basename(file),
            product: path.basename(path.dirname(file)),
            lockId: holder.lockId,
          });
        },
        keepOnExit: () => keepProductBansOnExit,
      };
      const lockOutcome = await withLock(installLock, installLockHolder => locks(lockFiles, async () => {
      const installLockId = installLockHolder?.lockId ?? null;
      // Only the installing product may bootstrap. Other products remain strict.
      for (const [file, empty] of [[control, { state: 'idle' }], [path.join(root, 'workers.json'), {}]]) {
        if (!fs.existsSync(file)) {
          atomicJson(file, empty);
          if (canonical(readJson(file)) !== canonical(empty)) throw new Error('bootstrap read-back differs');
        }
      }
      const installDir = path.join(root, 'landing/install'), baselineFile = path.join(installDir, `${expected.tag}.json`);
      for (const file of fs.existsSync(installDir) ? fs.readdirSync(installDir).filter(name => name.endsWith('.progress.json') && name !== `${expected.tag}.progress.json`).sort() : []) {
        const unfinishedFile = path.join(installDir, file), unfinished = readJson(unfinishedFile), tag = file.slice(0, -'.progress.json'.length);
        if (['installed', 'rolled-back'].includes(unfinished.outcome) && !unfinished.pauseActive) continue;
        const recordFile = path.join(installDir, `${tag}.json`);
        if (!fs.existsSync(recordFile)) continue;
        const record = readJson(recordFile);
        if (unfinished.pauseActive && !options.checkAdmission) {
          // T7 («Живой Codex»): never unconditionally clear pause when resuming or blocking on an incomplete rollback!
          const keepUnfinishedPause = Boolean(
            activeOp && (resumedIncompleteRollback || activeOp.outcome === 'rollback-incomplete' || activeOp.rollbackIntent || unfinished.phase === 'rollback'),
          );
          if (!keepUnfinishedPause) {
            saved = unfinished.pauseControl ?? readJson(record.snapshot);
            atomicJson(control, saved);
            unfinished.pauseActive = false;
            atomicJson(unfinishedFile, unfinished);
            if (canonical(readJson(unfinishedFile)) !== canonical(unfinished)) throw new Error('pause recovery read-back differs');
          } else {
            keepProductBansOnExit = true;
          }
        }
        places = installRecord(recordFile).places.filter(place => !unfinished.removedPlaces?.includes(place.place))
          .map(({ kind, place }) => ({ kind, place }));
        result.places = places.map(place => ({ ...inspectPlace(place, expected), expected: record.version,
          verified: false, error: `unfinished installation ${tag}` }));
        throw new Error(`unfinished installation ${tag}; resume that tag before installing ${expected.tag}`);
      }
      progressFile = path.join(installDir, `${expected.tag}.progress.json`);
      baseline = fs.existsSync(baselineFile) ? installRecord(baselineFile) : null;
      progress = optional(progressFile, { phase: 'install', intents: [] });
      const persist = () => { atomicJson(progressFile, progress); if (canonical(readJson(progressFile)) !== canonical(progress)) throw new Error('intent read-back differs'); };
      if (baseline) {
        snapshot = baseline.snapshot;
        if (progress.pauseActive && !options.checkAdmission) {
          saved = progress.pauseControl ?? readJson(snapshot);
          if (!(activeOp && resumedIncompleteRollback)) {
            atomicJson(control, saved); progress.pauseActive = false; persist();
          }
        }
        readJson(snapshot);
      }
      if (!(activeOp && resumedIncompleteRollback && progress.pauseActive && saved)) {
        saved = readJson(control);
      }
      if (baseline && baseline.sha !== expected.sha) throw new Error('installation tag changed since the immutable record');
      if (options.wave) await recoverInstallWave(root, expected.sha);
      for (const dir of roots) {
        const workers = readJson(path.join(dir, 'workers.json'));
        if (!workers || typeof workers !== 'object' || Array.isArray(workers)) throw new Error(`invalid product registry: ${dir}`);
        let value;
        try { value = readJson(path.join(dir, 'control.json')); }
        catch (error) {
          if (error.code !== 'ENOENT' || dir === root) throw error;
          throw new Error(`missing control.json in ${dir}: remove the directory if it was only a trial, or restore control.json for the product`);
        }
        if (!value || typeof value !== 'object' || Array.isArray(value) || !['active', 'draining', 'idle'].includes(value.state) ||
            value.halt !== undefined && typeof value.halt !== 'boolean') throw new Error(`invalid product control: ${dir}`);
      }
      const history = fs.existsSync(installDir) ? fs.readdirSync(installDir).filter(file => /^v.*\.json$/.test(file) && !file.endsWith('.progress.json')).map(file => installRecord(path.join(installDir, file))).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
      const profiles = claudeProfiles(options.home);
      const samePathEntry = (left, right) => {
        const a = path.resolve(left), b = path.resolve(right);
        if (a === b) return true;
        const pa = a.split(path.sep).filter(Boolean), pb = b.split(path.sep).filter(Boolean);
        if (pa.length !== pb.length) return false;
        let ca = path.sep, cb = path.sep;
        for (let i = 0; i < pa.length; i++) {
          ca = path.join(ca, pa[i]);
          cb = path.join(cb, pb[i]);
          if (pa[i] === pb[i]) continue;
          const sa = fs.lstatSync(ca, { throwIfNoEntry: false });
          const sb = fs.lstatSync(cb, { throwIfNoEntry: false });
          if (!sa || !sb || sa.dev !== sb.dev || sa.ino !== sb.ino) return false;
        }
        return true;
      };
      const retired = history.flatMap(record => optional(path.join(installDir, `${record.tag}.progress.json`), {}).removedPlaces ?? []);
      const activeWorkbench = wb && !progress.outcome && progress.workbench ? progress.workbench.places.map(row => row.place) : [];
      const required = wb ? [...wb.dirs, activeCodex] : [];
      const exclude = options.removePlaces.map(wb ? profilePath : value => path.resolve(value));
      if (exclude.some(dir => required.some(req => samePathEntry(req, dir)) || wb && samePathEntry(profilePath(activeCodex), dir)))
        throw new Error('Workbench: нельзя исключить обязательный профиль или Codex');
      const removed = [...new Set([
        ...retired.filter(dir => !activeWorkbench.some(active => samePathEntry(active, dir))),
        ...(progress.removedPlaces ?? []),
      ].map(dir => path.resolve(dir)).filter(dir => !required.some(req => samePathEntry(req, dir))).concat(exclude))];
      const commonPrefix = (left, right) => {
        const a = left.split(path.sep), b = right.split(path.sep);
        let i = 0;
        while (i < a.length && i < b.length && a[i] === b[i]) i++;
        return a.slice(0, i).join(path.sep) || path.sep;
      };
      const expandOneSymlink = dir => {
        const parts = dir.split(path.sep).filter(Boolean);
        let cur = path.sep;
        for (let i = 0; i < parts.length; i++) {
          cur = path.join(cur, parts[i]);
          if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
            const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
            return path.resolve(path.join(target, ...parts.slice(i + 1)));
          }
        }
        return null;
      };
      // A candidate is excluded by a retired entry only when resolving the
      // candidate passes through that excluded path, never the reverse.
      const excludedBy = (candidate, retiredDir) => {
        const a = path.resolve(candidate), b = path.resolve(retiredDir);
        if (samePathEntry(a, b)) return true;
        if (resolvedLocation(a) !== resolvedLocation(b)) return false;
        const base = commonPrefix(a, b);
        const realBase = resolvedLocation(base);
        const targets = [...new Set([b, path.join(realBase, path.relative(base, b))])];
        let cur = path.join(realBase, path.relative(base, a));
        const seen = new Set([cur]);
        for (let step = 0; step < 40; step++) {
          if (targets.some(target => samePathEntry(cur, target))) return true;
          const next = expandOneSymlink(cur);
          if (!next || seen.has(next)) break;
          seen.add(next);
          cur = next;
        }
        return targets.some(target => samePathEntry(cur, target));
      };
      const isRemoved = dir => removed.some(retiredDir => excludedBy(dir, retiredDir));
      result.removedPlaces = removed;
      const discovered = (wb?.dirs ?? [path.join(options.home, '.claude'), ...profiles.filter(dir => claudeEntries({ place: dir }).length), ...options.profiles])
        .filter(dir => !isRemoved(dir));
      places = [...new Map(discovered.map(place => [resolvedLocation(path.resolve(place)), { kind: 'claude', place: path.resolve(place) }])).values()];
      if (!isRemoved(activeCodex)) {
        places.push({ kind: 'codex', place: activeCodex });
        if (places.some(place => resolvedLocation(place.place) === resolvedLocation(places.at(-1).place) && place.kind !== places.at(-1).kind)) throw new Error('Claude and Codex places must be separate directories');
      }
      const remembered = [...history.flatMap(record => record.places), ...(baseline?.places ?? []), ...(!progress.outcome && progress.workbench?.places ? progress.workbench.places : [])];
      for (const prior of remembered) {
        if (isRemoved(prior.place)) continue;
        const current = places.find(place => resolvedLocation(place.place) === resolvedLocation(prior.place) || samePathEntry(place.place, prior.place));
        if (current && current.kind !== prior.kind) throw new Error('Claude and Codex places must be separate directories');
        if (current) current.place = prior.place;
        if (!current) places.push({ kind: prior.kind, place: prior.place });
      }
      places = places.filter(place => !isRemoved(place.place));
      if (wb) {
        const rememberedProfiles = places.filter(p => p.kind === 'claude' && !wb.dirs.includes(p.place));
        if (rememberedProfiles.length) {
          options.profiles = [...options.profiles, ...rememberedProfiles.map(p => p.place)];
          const expanded = workbenchLocation(options);
          for (const pinned of wb.profiles) {
            const current = expanded.profiles.find(profile => profile.dir === pinned.dir);
            if (!current || canonical(current) !== canonical(pinned))
              throw new Error('Workbench: изменилась папка агентов ' + pinned.dir);
          }
          wb = expanded;
        }
        checkInstallPaths(wb, expected, [...places, { kind: 'codex', place: activeCodex }]);
        if (!progress.outcome && progress.workbench?.agents) {
          const pinned = progress.workbench.agents.filter(row => !isRemoved(row.dir));
          if (pinned.length !== wb.profiles.length || pinned.some(({ dir, agents, identity }, i) =>
              dir !== wb.profiles[i].dir || agents !== wb.profiles[i].agents ||
              identity && canonical(identity) !== canonical(wb.profiles[i].identity)))
            throw new Error('Workbench: изменилась папка агентов. Верните исходные папки и ссылки и повторите установку.');
        }
      }
      if (wb && wb.dirs.some(dir => !places.some(place => place.kind === 'claude' && place.place === dir)))
        throw new Error('Workbench: every Claude profile of this machine is required');
      if (wb && !places.some(place => place.kind === 'codex' && place.place === activeCodex))
        throw new Error('Workbench: active Codex directory does not match installation record');
      // T7 (П4 = «да»): keep Codex completely outside the Workbench update and rollback set.
      // Codex is only updated after collection closes (`collected === true`) when zero Codex processes run.
      const deferredCodexPlaces = codexOutsideWorkbench ? places.filter(p => p.kind === 'codex') : [];
      if (codexOutsideWorkbench) {
        places = places.filter(p => p.kind !== 'codex');
      }
      if (wb) for (const place of places.filter(p => wb.dirs.includes(p.place))) {
        place.workbench = true;
        const project = wb.productRoot ? claudeEntries(place).filter(row => row.projectPath === wb.productRoot) : [];
        const previous = !progress.outcome && progress.workbench?.places.find(p => p.place === place.place);
        if (project.length > 1 || project.some(row => row.scope !== 'project') ||
            previous && Boolean(previous.workbenchProject) !== Boolean(project.length))
          throw new Error('Workbench: ambiguous Claude project installation at ' + place.place);
        if (project.length) place.workbenchProject = wb.productRoot;
      }
      const additions = baseline ? places.filter(place => !baseline.places.some(prior => prior.place === place.place)) : [];
      if (additions.length && (!['installed', 'rolled-back'].includes(progress.outcome) ||
          baseline.places.some(prior => !isRemoved(prior.place) && !progress.places?.some(place => place.place === prior.place))))
        throw new Error('finish the incomplete installation before adding places');
      for (const place of places) if (!fs.existsSync(place.place) && remembered.some(prior => prior.place === place.place)) {
        const pendingCreate = baseline?.places.some(prior => prior.place === place.place && prior.existed === false) &&
          !progress.places?.some(prior => prior.place === place.place) &&
          !progress.intents.some(intent => intent.place === place.place && intent.result) && !history.some(record => record.tag !== expected.tag && record.places.some(prior => prior.place === place.place));
        if (!pendingCreate) throw new Error(`remembered place disappeared: ${place.place}; requires --remove-place`);
      }
      const localCopies = () => {
        setOpStepDeadline('inspect:local-copies', 300);
        return pluginCopies([...profiles.filter(dir => !isRemoved(dir)), ...places.filter(place => place.kind === 'claude').map(place => place.place)],
          places.filter(place => place.kind === 'codex'), options.env);
      };
      result.localCopies = localCopies();
      const before = places.map(place => ({ ...place, entries: readPlaceEntries(place) }));
      // Protect the rollback targets too, including after a partial installation
      // has already moved the current registry to the new version.
      const folders = [...new Set(before.flatMap(place => {
        const savedPlace = (progress.workbench?.places ?? baseline?.places)?.find(row => row.place === place.place);
        const prior = savedPlace?.previous;
        const cache = path.join(place.place, 'plugins/cache/mono-marketplace/mono');
        const project = place.workbenchProject ? claudeEntries(place).filter(row => row.projectPath === place.workbenchProject) : [];
        return [...place.entries.map(row => row.installPath), ...project.map(row => row.installPath), savedPlace?.project?.folder, ...(prior?.folders ?? []), ...(prior ? [path.join(cache, prior.version)] : []),
          place.kind === 'codex' ? cache : path.join(cache, expected.version)];
      }).filter(Boolean))];
      function refreshHolders({ skipCodexHeuristic = false, captureWaitingAsHolder = false } = {}) {
        result.holders = [];
        let cachedProcs, hasCachedProcs = false;
        const readProcsOnce = () => {
          if (!hasCachedProcs) { cachedProcs = host.processes(); hasCachedProcs = true; }
          return cachedProcs;
        };
        const cachedHost = { ...host, processes: readProcsOnce };
        const cachedBenchOptions = { ...benchOptions, processes: readProcsOnce };
        try {
          for (const folder of folders) {
            const found = updateBlockers(folder, products, cachedBenchOptions);
            for (const blocker of found.blockers) {
              const workers = readJson(path.join(products, blocker.product, 'workers.json'));
              const entry = Object.values(workers).find(row => row.issue === blocker.issue && row.attempt === blocker.attempt);
              const pid = entry?.pid;
              const live = Number.isSafeInteger(pid) && pid > 0 ? readProcsOnce().some(row => !row.state?.startsWith('Z') && (row.pid === pid && (!entry.procStart || row.procStart === entry.procStart) || row.ppid === pid || entry.processGroup && row.group === entry.processGroup && row.pid !== pid)) : null;
              result.holders.push({ ...blocker, state: live === true ? 'live' : live === false ? 'dead' : 'unknown' });
            }
            result.holders.push(...found.unknown.map(row => ({ ...row, issue: row.key, state: 'unknown' })));
          }
          const sessions = processPlaces(cachedHost), codexFolders = before.filter(place => place.kind === 'codex').flatMap(place => place.entries.map(row => row.installPath));
          if (wb) result.holders.push(...sessions.filter(row => row.command === 'claude' &&
            folders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder)))
            .map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'live' })));
          result.holders.push(...sessions.filter(row => codexFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'live' })));
          if (!skipCodexHeuristic && before.some(place => place.kind === 'codex')) result.holders.push(...sessions.filter(row => row.command === 'codex' && !codexFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'unknown', reason: 'live Codex session may use the installed cache' })));
          // T6 (M3): In-flight review rounds (collection-running.json + collections/*.json), regardless of worker liveness.
          result.holders.push(...findReviewRoundHolders({
            productsRoot: products,
            replacedFolders: folders,
            benchOptions: cachedBenchOptions,
            isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
            readProcessTable: readProcsOnce,
          }));
          // T6 (M2): Live node/claude/codex processes referencing replaced pack folders (cwd/relative/symlink/-e/--mcp-config)
          // plus strict PID+start exemptions and descendant/group model anti-hiding check.
          result.holders.push(...findPackDirectoryHolders({
            replacedFolders: folders,
            productsRoot: products,
            monoRoot: wb?.root ?? root,
            op: activeOp,
            installLock,
            expectedInstallLockId: installLockId,
            processes: readProcsOnce,
            usingRealHost,
            readArgv: benchOptions.readArgv,
            cwdOf: dirCwdOf,
            isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
            benchOptions: cachedBenchOptions,
          }));
          result.restart = sessions.map(({ argv, ...row }) => row);
          result.holders = [...new Map(result.holders.map(row => [canonical(row), row])).values()];
        } catch (error) {
          if (captureWaitingAsHolder && error?.waiting) {
            result.holders.push(sanitizeHolder({
              pid: error.pid ?? null,
              procStart: null,
              program: 'unknown',
              product: null,
              source: 'pack-dir:unknown-telemetry',
              state: 'unknown',
              reason: error.message,
            }));
            result.holders = [...new Map(result.holders.map(row => [canonical(row), row])).values()];
            return;
          }
          throw error;
        }
      }
      if (activeOp) {
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.replacedPackRoots = [...new Set([...(op.replacedPackRoots ?? []), ...folders])];
          op.productLocks = [...acquiredProductLocks.values()];
        });
      }
      result.places = places.map(place => inspectPlace(place, expected));
      // Already updated through Plugin Updates: no cache or marketplace
      // writes, no cross-product watcher changes. Never promote a resumed
      // replacement into this path just because it passed the last copy.
      const forcingOpRollback = Boolean(activeOp && (resumedIncompleteRollback || activeOp.rollbackIntent) && progress.outcome !== 'rolled-back');
      const rolesOnly = Boolean(!forcingOpRollback && wb && !options.breaking && !options.wave &&
        (progress.outcome || (progress.workbench ? progress.workbench.rolesOnly : !progress.intents.length)) &&
        result.places.every(place => place.verified));
      // An interrupted rollback resumes directly. Retrying a completed
      // rollback starts a new forward installation and checks admission again.
      const resumingRollback = forcingOpRollback || (progress.phase === 'rollback' && progress.outcome !== 'rolled-back');
      if (!rolesOnly) refreshHolders({ captureWaitingAsHolder: Boolean(resumingRollback && activeOp) });
      // Reject an incomplete operator registry before any plugin replacement.
      // Recovery uses the saved set even if the new input is unavailable.
      const bindings = wb ? installBindings(wb, !resumingRollback && expected.tree.has('scripts/workbench-products.mjs'),
        resumingRollback ? progress.workbench?.previous : undefined) : [];
      const watcherOwners = new Map(bindings.map(binding => [path.join(products, binding.product), binding]));
      const watcherPaths = new Map(bindings.map(({ product, productRoot }) =>
        [path.join(products, product), path.join(productRoot, '.agents/mono-workflow.config.json')]));
      for (const [dir, config] of Object.entries(options.watcherConfigs)) {
        if (watcherPaths.has(dir) && config !== watcherPaths.get(dir))
          throw new Error('Workbench: watcher config does not match product ' + dir);
      }
      const admit = (action, inspections = result.places, current = before) =>
        resumingRollback && !options.checkAdmission ? action() : withPackAdmission(options, expected, current, inspections, installLock, action, overrides, { baseline, progress, history, wb: Boolean(wb), ensureTag: releaseRepo.ensureTag, requireLocalRecord: Boolean(options.config || !releaseRepo.temporary) });
      if (options.checkAdmission) {
        admit(() => {});
        return { ...result, code: 0, outcome: 'admitted' };
      }
      const classifyCurrentPlaces = () => {
        const states = [];
        for (const place of places) {
          let priorDesired = null;
          try { priorDesired = rollbackRelease(place); } catch { priorDesired = null; }
          const priorVerified = priorDesired ? inspectPlace(place, priorDesired, false).verified : false;
          const expectedObs = inspectPlace(place, expected, false);
          const sameVersion = Boolean(priorDesired && priorDesired.version === expected.version);
          const state = classifyRollbackPlaceState({
            priorVerified,
            expectedVerified: expectedObs.verified,
            sameVersion,
          });
          states.push({ place: place.place, kind: place.kind, state, actual: expectedObs.actual ?? null });
        }
        return states;
      };
      const markRollbackIncomplete = (incReason, holders = null) => {
        keepProductBansOnExit = true;
        let placeStates = null;
        try { placeStates = classifyCurrentPlaces(); } catch { placeStates = null; }
        if (placeStates) result.placeStates = placeStates;
        if (activeOp) {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.outcome = 'rollback-incomplete';
            op.exitKind = 'stopped';
            if (holders !== null) op.holders = holders;
            if (placeStates) op.placeStates = placeStates;
            op.reason = incReason;
          });
        }
        return {
          ...result,
          code: 1,
          outcome: 'rollback-incomplete',
          ...(holders !== null ? { holders } : {}),
          ...(placeStates ? { placeStates } : {}),
          reason: incReason,
        };
      };
      const recordOpRollbackIntent = intentReason => {
        if (!activeOp) return;
        const priorObj = progress.workbench?.previous ? JSON.parse(progress.workbench.previous) : null;
        const nextRollbackPubNum = activeOp.rollbackIntent?.publicationNumber
          ?? Math.max(
            nextRollbackPublicationNumber(wb.root, activeOp, { home: options.home }),
            (progress.workbench?.publicationNumber ?? 0) + 1,
          );
        activeOp = recordRollbackIntent(wb.root, activeOp.id, {
          reason: intentReason,
          publicationNumber: nextRollbackPubNum,
          attempt: (activeOp.rollbackIntent?.attempt ?? 0) + 1,
          priorVersion: priorObj?.version ?? null,
          priorPackRoots: priorObj?.packRoots ?? null,
        });
      };
      if (result.holders.some(row => row.state !== 'dead')) {
        if (resumingRollback && activeOp) {
          const sanitized = result.holders.filter(r => r.state !== 'dead').map(sanitizeHolder);
          return markRollbackIncomplete('возврат не завершён: активный держатель', sanitized);
        }
        if (activeOp) {
          activeOp = updateOperation(wb.root, activeOp.id, op => { op.launchesClosed = false; });
        }
        settleOpenOp('waiting', 'holders active');
        return { ...result, code: 2, outcome: 'waiting' };
      }
      // Refuse before creating install intent or replaying a closed wave. The
      // final check below also covers time spent verifying the wave.
      admit(() => {});
      const drainArgs = { root, config: options.config, 'install-sha': expected.sha, worktree: options.repo };
      // close writes its archive before removing pending records. Finish that
      // committed cleanup before quiescence counts the same landing twice.
      // An archived wave covers its original places. Additional profiles are
      // reconciled below without asking an already closed wave to verify again.
      const wavePlaces = baseline ? result.places.filter(place => readJson(baselineFile).places.some(prior => prior.place === place.place)) : result.places;
      const closedWave = !resumingRollback && options.wave && await replayClosedWave(drainArgs, wavePlaces, host.closeDrain);
      const quiescence = () => verifyInstallQuiescence(root, roots, options.config, options.wave, benchOptions);
      if (options.breaking) quiescence();
      recordProductCatalog(products, { home: options.home, env: options.env });
      // MONO-717: re-verify and remove abandoned mono-bench-* roots under installLock after admission and quiescence.
      if (abandonedBenchRoots.length) {
        let reactivated = false;
        for (const benchDir of abandonedBenchRoots) {
          const cleaned = await cleanupAbandonedBenchRoot(benchDir, benchOptions);
          if (cleaned.cleaned) {
            result.cleanedBenchRoots ??= [];
            result.cleanedBenchRoots.push(benchDir);
          } else if (cleaned.active) {
            roots.push(benchDir);
            roots.sort();
            reactivated = true;
          }
        }
        if (reactivated) {
          if (!rolesOnly) {
            refreshHolders();
            if (result.holders.some(row => row.state !== 'dead')) {
              settleOpenOp('waiting', 'holders active');
              return { ...result, code: 2, outcome: 'waiting' };
            }
          }
          if (options.breaking) quiescence();
        }
      }
      const standaloneRoot = Boolean(wb && !wb.productRoot && !options.config && !watcherPaths.has(root) &&
        !options.watcherConfigs[root] && !Object.keys(readJson(path.join(root, 'workers.json'))).length &&
        !fs.existsSync(path.join(root, 'watcher.json')));
      const watcherTargets = (rolesOnly ? [root] : roots).filter(dir => !(standaloneRoot && dir === root));
      const watcherConfigs = watcherTargets.map(dir => {
        const configured = dir === root ? options.config : options.watcherConfigs[dir];
        const recorded = [...new Set(Object.values(readJson(path.join(dir, 'workers.json'))).map(row => row.config).filter(value => path.isAbsolute(value ?? '')))];
        const registered = watcherPaths.get(dir);
        const config = configured ?? registered ?? (recorded.length === 1 ? recorded[0] : null);
        if (registered && (registered !== config || fs.realpathSync(config) !== config))
          throw new Error('Workbench: watcher config does not match product ' + dir);
        if (!path.isAbsolute(config ?? '') || !fs.existsSync(config)) throw new Error(`watcher config unavailable: ${dir}; requires --watcher-config ROOT=FILE`);
        checkWatcher(watcherOwners.get(dir), config);
        return { root: dir, config };
      });
      async function watchers(folder, desired, recovery = false) {
        const errors = []; result.watchers = [];
        for (const watcher of watcherConfigs) {
          try {
            checkWatcher(watcherOwners.get(watcher.root), watcher.config);
            await host.restartWatcher(folder, { ...options, ...watcher }, desired);
            result.watchers.push({ ...watcher, version: desired.version, verified: true });
          } catch (error) {
            if (!recovery) throw error;
            errors.push(`${watcher.root}: ${error.message}`);
          }
        }
        if (errors.length) throw new Error(errors.join('; '));
      }
      const previousState = place => {
        const versions = [...new Set(place.entries.map(row => row.version))];
        let prior = null;
        try {
          if (versions.length > 1) throw new Error('multiple previous versions');
          if (versions.length) prior = target('v' + versions[0]);
          if (prior && place.entries.some(row => row.gitCommitSha !== prior.sha)) {
            // Only a previously verified Workbench cache can recover a lost proof.
            // A fallback Git HEAD is not a recorded Codex revision.
            const known = progress.places?.find(p => p.verified === true && p.place === place.place && p.actual === prior.version);
            if (!wb || place.kind !== 'codex' || !Array.isArray(known?.folders) ||
                place.entries.some(row => !known.folders.includes(row.installPath)) ||
                prior.sha !== expected.sha || place.entries.some(row => row.revision !== null))
              throw new Error(`previous commit differs from release tag: found ${place.entries.map(row => row.gitCommitSha).join(',')}, expected ${prior.sha}`);
            for (const row of place.entries) verifyTree(row.installPath, prior, place.kind);
          }
        } catch (error) {
          throw new Error(`${versionContext(place, expected, versions.join(','))}: ${error.message}`, { cause: error });
        }
        const profileRecords = place.kind === 'claude' ? profilePins(place) : undefined;
        const projectScope = place.workbenchProject ? { workbenchProject: place.workbenchProject } : {};
        if (place.workbenchProject) {
          const row = claudeEntries(place).find(entry => entry.projectPath === place.workbenchProject);
          const { tag, version, sha } = target('v' + row.version);
          if (row.gitCommitSha !== sha || !path.isAbsolute(row.installPath)) throw new Error('Workbench: неверная версия проекта');
          projectScope.project = { tag, version, sha, folder: row.installPath };
        }
        return { ...projectScope, kind: place.kind, place: place.place, existed: fs.existsSync(place.place), previous: prior ? { tag: prior.tag, version: prior.version, sha: prior.sha, folders: place.entries.map(row => row.installPath) } : null, ...(profileRecords ? { profileRecords } : {}) };
      };
      let priorStates = null;
      if (!baseline) {
        snapshot = path.join(root, `control.json.pre-update-${expected.version}`);
        const existed = fs.existsSync(snapshot);
        if (!existed) atomicJson(snapshot, saved);
        const snapshotControl = readJson(snapshot);
        if (!existed && canonical(snapshotControl) !== canonical(saved)) throw new Error('control snapshot read-back differs');
        priorStates = before.map(previousState);
        baseline = { tag: expected.tag, sha: expected.sha, version: expected.version, createdAt: new Date().toISOString(), snapshot, places: priorStates };
        atomicJson(baselineFile, baseline);
        if (canonical(readJson(baselineFile)) !== canonical(baseline)) throw new Error('installation record read-back differs');
      }
      if (additions.length) {
        const directory = baselineFile.replace(/\.json$/, '.places');
        const number = fs.existsSync(directory) ? fs.readdirSync(directory).length + 1 : 1;
        const file = path.join(directory, `${String(number).padStart(6, '0')}.json`);
        const extension = { tag: expected.tag, sha: expected.sha, createdAt: new Date().toISOString(), places: before.filter(place => additions.some(row => row.place === place.place)).map(previousState) };
        if (fs.existsSync(file)) throw new Error('place recovery record already exists');
        atomicJson(file, extension);
        if (canonical(readJson(file)) !== canonical(extension)) throw new Error('place recovery read-back differs');
        baseline = installRecord(baselineFile);
      }
      if (wb && (!progress.workbench || (progress.outcome && !resumingRollback))) {
        progress.workbench = {
          ...beginWorkbench(wb, priorStates ?? before.map(previousState)),
          rolesOnly,
          codex: activeCodex,
          ...(codexOutsideWorkbench ? { codexOutsideWorkbench: true, codexDeferred: true } : {}),
          intentOffset: progress.intents.length,
        };
      }
      if (wb && progress.workbench && codexOutsideWorkbench) {
        progress.workbench.codexOutsideWorkbench = true;
      }
      if (!wb && (priorStates || progress.outcome || progress.phase === 'install' && Array.isArray(progress.places))) {
        delete progress.places;
        const started = priorStates ?? before.map(place => {
          try { return previousState(place); }
          catch { return { kind: place.kind, place: place.place, previous: null }; }
        });
        progress.startedPlaces = started.map(({ kind, place, previous }) => ({ kind, place, previous }));
        progress.startedAt = new Date().toISOString();
      }
      if (progress.workbench && (!wb || wb.productRoot !== progress.workbench.productRoot || progress.workbench.codex !== activeCodex))
        throw new Error('Workbench: resume the installation with the original product settings');
      progress.removedPlaces = removed;
      if (wb && !progress.outcome && progress.workbench) {
        withInstallerSettings(options, installLock, () => retireWorkbenchPlaces(wb, progress.workbench, isRemoved, persist));
      }
      const recovery = progress.workbench?.places ?? baseline.places;
      const rollbackRelease = place => {
        const { previous: prior, project } = recovery.find(row => row.place === place.place);
        // A new user copy may share the project's cache. Keep it at the
        // original project version until a full retry, never uninstall it.
        if (!prior && (!project || !readPlaceEntries(place).length)) return null;
        const original = prior ?? project;
        const desired = target(original.tag);
        if (desired.sha !== original.sha) throw new Error(`previous release commit changed: ${place.place}`);
        if (!project) return desired;
        const scoped = target(project.tag);
        if (scoped.sha !== project.sha) throw new Error('Workbench: изменился тег проекта');
        return { ...desired, project: { ...scoped, folder: project.folder } };
      };
      const pubSupported = Boolean(wb && expected.tree.has('scripts/workbench-publication.mjs'));
      const hasWorkbenchPrevious = Boolean(wb && progress.workbench?.previous !== null && pubSupported);
      let knownSessionIds = [];
      let selectedAt = null;
      if (activeOp) {
        const prevControlMap = {};
        for (const dir of roots) {
          try { prevControlMap[dir] = readJson(path.join(dir, 'control.json')); } catch { /* ignore */ }
        }
        const preOpPlacesMap = {};
        for (const place of before) {
          const snap = computePlaceSnapshotSha256(place.place, { kind: place.kind, workbenchProject: place.workbenchProject ?? null });
          if (snap.ok) {
            preOpPlacesMap[place.place] = {
              kind: place.kind,
              sha256: snap.sha256,
              ...(place.workbenchProject ? { workbenchProject: place.workbenchProject } : {}),
            };
          }
        }
        const existingReadyRaw = readRegularFile(path.join(wb.root, 'workbench/ready.json'));
        const preOpReadySha = existingReadyRaw !== null ? claudeReadyDigest(existingReadyRaw) : null;
        let stagedAdapter = null;
        try { stagedAdapter = stageAdapterCopy(wb.root, activeOp.id, installerRoot); } catch { /* partial mock tree */ }
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.locksTaken = true;
          op.holdU3 = true;
          op.phase = resumedIncompleteRollback || op.rollbackIntent ? 'rollback' : 'locks';
          if (!Object.keys(op.previousControl ?? {}).length) op.previousControl = prevControlMap;
          if (!op.preOpPlacesSha256 && Object.keys(preOpPlacesMap).length) op.preOpPlacesSha256 = preOpPlacesMap;
          if (!op.preOpReadySha256 && preOpReadySha) op.preOpReadySha256 = preOpReadySha;
          if (stagedAdapter) {
            op.adapterPackRoot = stagedAdapter.adapterPackRoot;
            op.adapterFiles = stagedAdapter.adapterFiles;
          }
        });
        progress.operationId = activeOp.id;
        if (resumedIncompleteRollback || activeOp.rollbackIntent) {
          progress.phase = 'rollback';
          delete progress.outcome;
          if (activeOp.rollbackIntent?.reason) progress.reason = activeOp.rollbackIntent.reason;
          persist();
        }
      }
      const cleanupNewU3Settings = (onlyPlace = null) => {
        if (!Array.isArray(progress.workbench?.u3Settings)) return;
        const remaining = [];
        for (const item of progress.workbench.u3Settings) {
          if (onlyPlace && item.place !== onlyPlace) {
            remaining.push(item);
            continue;
          }
          try {
            if (!item.hadEntry) {
              removeSettingsHook(path.join(item.place, 'settings.json'), 'work', {
                removeEmptyFile: !item.existed && !item.hadSignalEntry,
                preserveHooks: Boolean(item.hadHooks),
                preservePreToolUse: Boolean(item.hadPreToolUse),
              });
            }
            if (item.installedSignal && !item.hadSignalEntry) {
              removeSignalHook(path.join(item.place, 'settings.json'), 'work', {
                removeEmptyFile: !item.existed && !item.hadEntry,
                preserveHooks: Boolean(item.hadHooks),
                preserveConfigChange: Boolean(item.hadConfigChange),
              });
            }
          } catch { /* rollback continues to other places */ }
        }
        if (remaining.length) progress.workbench.u3Settings = remaining;
        else delete progress.workbench.u3Settings;
        persist();
      };
      const u25AcceptanceSessions = pubSupported
        ? discoverU25AcceptanceSessions({ home: options.home, monoRoot: wb.root })
        : [];
      const u25AcceptanceIds = u25AcceptanceSessions.map(s => s.claudeId);
      if (pubSupported && (resumingRollback || resumedIncompleteRollback)) {
        knownSessionIds = [...new Set([
          ...discoverKnownSessionIds({ profiles: wb.profiles, monoRoot: wb.root }),
          ...(activeOp?.selected?.sessionIds ?? []),
          ...u25AcceptanceIds,
        ])].sort();
        if (activeOp?.selected?.sessions?.length) {
          u5Selection = {
            selectedAt: activeOp.selected.selectedAt ?? new Date().toISOString(),
            selectedAtMs: activeOp.selected.selectedAtMs ?? Date.now(),
            selectedClock: activeOp.selected.selectedClock ?? null,
            sessions: activeOp.selected.sessions.map(s => {
              const prof = wb.profiles.find(p => p.name === s.profile);
              return { ...s, configDir: prof?.dir ?? null };
            }),
            sessionIds: activeOp.selected.sessionIds ?? [],
            testIds: activeOp.selected.testIds ?? [],
          };
        }
      }
      if (pubSupported && !resumingRollback && !resumedIncompleteRollback) {
        verifyJq(options.jqBin ?? JQ_DEFAULT_BIN);
        checkRegistryBeforeSelection(wb.root, options.home);
        u5Selection = selectTransitioningSessions({
          home: options.home,
          monoRoot: wb.root,
          root: wb.root,
          mode: 'work',
          profiles: wb.profiles,
          checkAlive: options.checkLiveClaudeAlive ?? true,
          isPidAlive: options.isPidAlive,
          readClock: options.readClock,
        });
        // U5 re-check under locks (T4 item 3): if any selected chat (including one that acquired
        // an orchestrator role during U5 wait!) is currently busy, release locks/holdU3 and return
        // to U5 waiting before touching pause or files!
        if (activeOp && u5Selection.sessions.length > 0) {
          const busyNow = u5Selection.sessions.filter(s => {
            const hasPrior = Object.hasOwn(lastSubagentStats, s.claudeId);
            const chk = inspectSessionTurnBoundary({
              configDir: s.configDir,
              claudeId: s.claudeId,
              journalFile: s.journalFile ?? null,
              checkAlive: options.checkLiveClaudeAlive ?? true,
              isPidAlive: options.isPidAlive,
              pidOverride: s.pid ?? null,
              previousSubagentStats: hasPrior ? lastSubagentStats[s.claudeId] : null,
            });
            return chk.holding;
          });
          if (busyNow.length > 0) {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.locksTaken = false;
              op.holdU3 = false;
              op.phase = 'waiting';
            });
            return { __u5RetryWait: true, sessions: u5Selection.sessions, busy: busyNow };
          }
        }
        knownSessionIds = [...new Set([
          ...discoverKnownSessionIds({ profiles: wb.profiles, monoRoot: wb.root }),
          ...u5Selection.sessionIds,
          ...u25AcceptanceIds,
        ])].sort();
        const unsupportedClaude = checkLiveClaudeVersions(wb.profiles, {
          knownSessionIds: new Set(knownSessionIds),
          checkAlive: options.checkLiveClaudeAlive ?? true,
        });
        if (unsupportedClaude.length) {
          const desc = unsupportedClaude.map(u => `${u.profile}/${u.claudeId ?? 'pid:' + u.pid} (${u.reason})`).join('; ');
          throw new Error('Workbench: неподдерживаемая версия процесса Claude: ' + desc);
        }
        selectedAt = u5Selection.selectedAt;
        if (activeOp) {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.selected = {
              selectedAt: u5Selection.selectedAt,
              selectedAtMs: u5Selection.selectedAtMs,
              selectedClock: u5Selection.selectedClock,
              sessions: u5Selection.sessions.map(s => ({ claudeId: s.claudeId, profile: s.profile })),
              sessionIds: u5Selection.sessionIds,
              testIds: u5Selection.testIds,
              mode: 'work',
              root: wb.root,
            };
          });
        }
        const { script: boundaryScript, signalScript } = installBoundaryScript(wb.root, path.dirname(fileURLToPath(import.meta.url)));
        const existingU3Meta = Array.isArray(progress.workbench.u3Settings) ? progress.workbench.u3Settings : null;
        const u3Settings = [];
        for (const prof of wb.profiles) {
          const sf = path.join(prof.dir, 'settings.json');
          const entry = buildU3HookEntry({
            tag: 'work',
            sessionIds: knownSessionIds,
            root: wb.root,
            monoRoot: wb.root,
            profile: prof.name,
            configDir: prof.dir,
            mode: 'work',
            boundaryScript,
            nodeBin: options.boundaryNodeBin ?? process.execPath,
            jqBin: options.jqBin ?? JQ_DEFAULT_BIN,
          });
          const meta = upsertSettingsHook(sf, 'work', entry);
          let sigMeta = { installedSignal: false, hadSignalEntry: false, hadConfigChange: false };
          if (signalScript) {
            const sigEntry = buildConfigChangeSignalEntry({
              tag: 'work',
              sessionIds: knownSessionIds,
              root: wb.root,
              monoRoot: wb.root,
              profile: prof.name,
              configDir: prof.dir,
              mode: 'work',
              signalScript,
              signalNumber: 0,
              signalKind: 'init',
              opId: activeOp?.id ?? null,
              nodeBin: options.boundaryNodeBin ?? process.execPath,
              jqBin: options.jqBin ?? JQ_DEFAULT_BIN,
            });
            const upSig = upsertSignalHook(sf, 'work', sigEntry);
            sigMeta = { installedSignal: true, hadSignalEntry: upSig.hadEntry, hadConfigChange: upSig.hadConfigChange };
          }
          const priorMeta = existingU3Meta?.find(item => item.place === prof.dir);
          u3Settings.push(priorMeta ?? { place: prof.dir, profile: prof.name, ...meta, ...sigMeta });
        }
        progress.workbench.u3Settings = u3Settings;
        persist();
        if (activeOp && !activeOp.firstEditAt) {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.firstEditAt = new Date().toISOString();
          });
        }
        // T8 item 4: pre-pause U2 clock sanity check against Node monotonic clock.
        const shouldVerifyClock = options.verifyClockSanity === true || (!process.env.NODE_TEST_CONTEXT && process.platform === 'darwin');
        if (shouldVerifyClock) {
          const clkSanity = verifyClockBeforePause({
            readClock: options.readClock,
            waitMs: options.clockSanityWaitMs ?? 60,
            ...(options.clockNowMs ? { nowMs: options.clockNowMs } : {}),
          });
          if (!clkSanity.ok) {
            cleanupNewU3Settings();
            if (activeOp) {
              try { closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: clkSanity.reason, removeActiveFile: true }); }
              catch { /* best effort */ }
            }
            throw new Error(clkSanity.reason);
          }
        }
        // T8 item 2: pre-pause confirmation edit (`signalKind='confirm'`, NOT a wake signal).
        // Waits up to 30 s for every live affected chat to confirm «запись подхвачена» before taking pause.
        const shouldConfirmSignals = activeOp && options.confirmSignals !== false &&
          (!process.env.NODE_TEST_CONTEXT || options.confirmSignals === true || typeof options.onConfirmSignalEdit === 'function');
        if (shouldConfirmSignals) {
          const confirmTargets = [...(u5Selection?.sessions ?? [])];
          const seenConfirm = new Set(confirmTargets.map(s => s.claudeId));
          let currentWorkPub = null;
          try { currentWorkPub = readPublication(wb.root, { home: options.home, mode: 'work', allowLegacyPub0: true }); } catch { currentWorkPub = null; }
          for (const acc of u25AcceptanceSessions) {
            if (seenConfirm.has(acc.claudeId)) continue;
            const prof = wb.profiles.find(p => p.name === acc.profile);
            if (!prof) continue;
            const proc = readSessionProcessRecord(prof.dir, acc.claudeId, {
              checkAlive: options.checkLiveClaudeAlive ?? true,
              isPidAlive: options.isPidAlive,
            });
            if (!proc.found || proc.error || !proc.record) continue;
            const jf = locateSessionJournal(prof.dir, acc.claudeId, proc.record.cwd ?? null);
            const cls = classifySession({
              home: options.home,
              claudeId: acc.claudeId,
              profile: acc.profile,
              authentic: true,
              journalFile: jf,
              workPublication: currentWorkPub,
            });
            if (!cls.authentic || cls.membership !== 'probe' || cls.purpose !== 'acceptance' || cls.handedOver || cls.retired || !cls.role.inScope) {
              continue;
            }
            confirmTargets.push({ claudeId: acc.claudeId, profile: acc.profile, configDir: prof.dir });
            seenConfirm.add(acc.claudeId);
          }
          if (confirmTargets.length > 0) {
            const conf = await waitForSignalConfirmations({
              root: wb.root,
              opId: activeOp.id,
              profiles: wb.profiles,
              sessions: confirmTargets,
              tag: 'work',
              signalNumber: 1,
              ...(options.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: options.confirmTimeoutMs } : {}),
              ...(options.confirmPollMs !== undefined ? { confirmPollMs: options.confirmPollMs } : {}),
              onConfirmEdit: options.onConfirmSignalEdit ?? null,
            });
            if (conf.handlerErrors?.length) {
              activeOp = updateOperation(wb.root, activeOp.id, op => {
                op.handlerErrors = conf.handlerErrors;
              });
            }
            if (!conf.ok) {
              cleanupNewU3Settings();
              try {
                closeOperation(wb.root, activeOp.id, {
                  outcome: 'not-installed',
                  exitKind: 'stopped',
                  reason: conf.reason,
                  removeActiveFile: true,
                });
              } catch { /* best effort */ }
              throw new Error(conf.reason);
            }
          }
        }
      }
      if (progress.outcome === 'rolled-back') { progress.phase = 'install'; delete progress.reason; }
      delete progress.outcome;
      if (typeof options.onBeforePause === 'function') {
        await options.onBeforePause({ activeOp, u5Selection, control, root });
      }
      setOpStepDeadline('pause', 5);
      progress.pauseControl = saved; progress.pauseActive = true; persist();
      if (readJson(progressFile)?.pauseActive !== true) throw new Error('pauseActive read-back mismatch');
      // Tag installer halt with operationId ONLY when setting halt ourselves; preserve owner's existing halt without operationId.
      const pausedControl = saved.halt === true
        ? saved
        : { ...saved, halt: true, ...(activeOp ? { operationId: activeOp.id } : {}) };
      atomicJson(control, pausedControl); paused = true;
      if (readJson(control)?.halt !== true) throw new Error('control halt read-back mismatch');
      // Probe 28 (first transition from 0.75.1): 0.75.1 code does not read operation.json, so a chat
      // may acquire the orchestrator role between first lock and pause. Re-check selection under pause;
      // if any new transitioning chat appeared, restore pause/locks and return to preparation with the new selection.
      if (pubSupported && !resumingRollback && !resumedIncompleteRollback && activeOp && u5Selection) {
        const postPauseSel = selectTransitioningSessions({
          home: options.home,
          monoRoot: wb.root,
          root: wb.root,
          mode: 'work',
          profiles: wb.profiles,
          checkAlive: options.checkLiveClaudeAlive ?? true,
          isPidAlive: options.isPidAlive,
          readClock: options.readClock,
        });
        const prevSet = new Set(u5Selection.sessionIds);
        const newlyEntered = postPauseSel.sessions.filter(s => !prevSet.has(s.claudeId));
        if (newlyEntered.length > 0) {
          atomicJson(control, saved); paused = false;
          progress.pauseActive = false; persist();
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.locksTaken = false;
            op.holdU3 = false;
            op.phase = 'waiting';
          });
          return { __u5RetryWait: true, sessions: postPauseSel.sessions, busy: newlyEntered, prePauseEntryDetected: true };
        }
      }
      let completed = false, admissionRefused = false;
      const apply = (place, desired, firstReplacement) => {
        if (rolesOnly) throw new Error('Workbench: plugin changed during role preparation');
        const { verified: pinOnly, actual } = inspectPlace(place, desired, false);
        if (firstReplacement && place.kind === 'codex') {
          // Earlier profiles may have taken time. A changed proof stops
          // before either installation or rollback can overwrite this copy.
          try { previousState({ ...place, entries: readPlaceEntries(place) }); }
          catch (error) { admissionRefused = true; throw error; }
        }
        const intent = { place: place.place, action: pinOnly ? 'pin' : progress.phase, phase: progress.phase, tag: desired.tag, pinning: false, pinnedTags: [], at: new Date().toISOString() };
        progress.intents.push(intent); persist();
        const pinHooks = {
          onPin: tag => {
            intent.pinning = true;
            const added = !intent.pinnedTags.includes(tag);
            if (added) intent.pinnedTags.push(tag);
            if (progress.workbench?.restoredPins?.[place.place]) {
              delete progress.workbench.restoredPins[place.place];
              if (!Object.keys(progress.workbench.restoredPins).length) delete progress.workbench.restoredPins;
            }
            if (progress.workbench?.repairReset) delete progress.workbench.repairReset;
            persist();
            return added;
          },
          onRevert: tag => {
            intent.pinnedTags = intent.pinnedTags.filter(item => item !== tag);
            persist();
          },
        };
        try {
          const original = recovery.find(row => row.place === place.place).profileRecords;
          // T6: check holders before EVERY replacement AND pin-only step (forward and rollback).
          // After first replacement or during rollback, unknown process/cwd telemetry is treated as a holder
          // (never throws `waiting` and releases bans under mixed versions).
          const keepBansOnHolder = Boolean(activeOp && (progress.phase === 'rollback' || activeOp.startedReplacement));
          refreshHolders({ captureWaitingAsHolder: keepBansOnHolder });
          if (result.holders.some(row => row.state !== 'dead')) {
            if (keepBansOnHolder) {
              const sanitized = result.holders.filter(r => r.state !== 'dead').map(sanitizeHolder);
              const incReason = 'возврат не завершён: активный держатель';
              if (progress.phase !== 'rollback') {
                recordOpRollbackIntent(incReason);
                progress.phase = 'rollback';
                progress.reason = incReason;
                persist();
              }
              markRollbackIncomplete(incReason, sanitized);
              throw Object.assign(new Error(incReason), { rollbackIncomplete: true, holders: sanitized });
            }
            throw Object.assign(new Error('holders appeared before replacement'), { waiting: true });
          }
          if (!pinOnly) {
            if (progress.phase === 'rollback' && options.breaking) quiescence();
            if (activeOp && !activeOp.startedReplacement) {
              activeOp = updateOperation(wb.root, activeOp.id, op => {
                op.startedReplacement = true;
                op.phase = progress.phase === 'rollback' ? 'rollback' : 'replace';
              });
            }
            setOpStepDeadline('replace:' + place.place, 120);
            put(place, desired, options.env, original, pinHooks);
          }
          else if (place.kind === 'claude') {
            if (activeOp && !activeOp.startedReplacement) {
              activeOp = updateOperation(wb.root, activeOp.id, op => {
                op.startedReplacement = true;
                op.phase = progress.phase === 'rollback' ? 'rollback' : 'replace';
              });
            }
            setOpStepDeadline('replace:' + place.place, 120);
            const env = { ...options.env, CLAUDE_CONFIG_DIR: place.place };
            pinClaude(place, desired.tag, env, original, pinHooks);
            run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
          } else {
            if (activeOp && !activeOp.startedReplacement) {
              activeOp = updateOperation(wb.root, activeOp.id, op => {
                op.startedReplacement = true;
                op.phase = progress.phase === 'rollback' ? 'rollback' : 'replace';
              });
            }
            setOpStepDeadline('replace:' + place.place, 120);
            pinCodex(place, desired.tag, options.env);
          }
        }
        catch (error) {
          const failure = place.kind === 'codex' && !error.waiting && !error.rollbackIncomplete
            ? new Error(`${versionContext(place, desired, actual)}: ${error.message}`, { cause: error }) : error;
          intent.error = failure.message; persist(); throw failure;
        }
        return intent;
      };
      function reconcile(rollback) {
        // U8: machine-wide quiescence applies to breaking rollback. Every
        // compatible replacement still rechecks its live/unknown holders.
        if (rollback && options.breaking) quiescence();
        // Restoring the installed copy and the user's update preference
        // are separate checks: a saved ref can point to a future release.
        const observe = (place, desired) => inspectPlace(place, desired, !(rollback && wb && place.kind === 'claude'));
        const plan = places.map(place => {
          const desired = rollback ? rollbackRelease(place) : expected;
          return { place, desired, inspected: desired ? observe(place, desired) : { ...inspectPlace(place, expected), expected: null, verified: false, error: 'no previous release to restore' } };
        });
        const errors = [];
        for (const item of plan) {
          const { place, desired } = item;
          try {
            const trackClaudeRollback = Boolean(wb && rollback && place.kind === 'claude');
            const records = trackClaudeRollback ? recovery.find(row => row.place === place.place).profileRecords : null;
            const cycleIntents = () => progress.intents.slice(progress.workbench.intentOffset ?? 0)
              .filter(row => row.place === place.place && (row.pinning === true || (row.pinning === undefined && row.error !== 'holders appeared before replacement')));
            const writtenTags = () => [...new Set(
              cycleIntents()
                .flatMap(row => Array.isArray(row.pinnedTags)
                  ? row.pinnedTags
                  : (desired && row.tag === desired.tag && desired.project?.tag ? [row.tag, desired.project.tag] : [row.tag]))
                .filter(Boolean)
            )];
            if (!desired && wb && rollback) {
              if (trackClaudeRollback && !progress.workbench.restoredPins?.[place.place]) {
                const tags = writtenTags();
                if (tags.length) {
                  restoreUpdateOptions(place, records, tags, profilePins(place));
                  progress.workbench.restoredPins ??= {};
                  progress.workbench.restoredPins[place.place] = true;
                  persist();
                }
              }
              if (place.kind === 'claude') cleanupNewU3Settings(place.place);
              continue;
            }
            if (!desired) throw new Error(`no previous release to restore at ${place.place}`);
            const pinsAlreadyRestored = trackClaudeRollback && item.inspected.verified && Boolean(progress.workbench.restoredPins?.[place.place]);
            let preRollback = null;
            if (trackClaudeRollback && !pinsAlreadyRestored) {
              const liveBefore = profilePins(place);
              checkUpdateOptions(records, liveBefore, writtenTags());
              progress.workbench.rollbackPins ??= {};
              const savedPre = progress.workbench.rollbackPins[place.place];
              const hasRollbackPinning = cycleIntents().some(row => (row.phase ?? row.action) === 'rollback');
              if (!savedPre || !hasRollbackPinning) {
                progress.workbench.rollbackPins[place.place] = liveBefore;
                persist();
              } else {
                let updated = false;
                for (const [index, liveRow] of liveBefore.entries()) {
                  if (records[index].hadEntry && ownerAutoEdit(records[index].entry, liveRow)) {
                    savedPre[index] = liveRow;
                    updated = true;
                  }
                }
                if (updated) persist();
              }
              preRollback = progress.workbench.rollbackPins[place.place];
            }
            for (let attempt = 0; !item.inspected.verified && attempt < 2; attempt++) {
              const intent = apply(place, desired, !rollback && attempt === 0);
              item.inspected = observe(place, desired);
              intent.result = item.inspected; persist();
            }
            if (!item.inspected.verified) throw new Error(item.inspected.error);
            if (trackClaudeRollback && !pinsAlreadyRestored) {
              restoreUpdateOptions(place, records, writtenTags(), preRollback);
              delete progress.workbench.rollbackPins[place.place];
              if (!Object.keys(progress.workbench.rollbackPins).length) delete progress.workbench.rollbackPins;
              progress.workbench.restoredPins ??= {};
              progress.workbench.restoredPins[place.place] = true;
              persist();
            }
            if (rollback && place.kind === 'claude' && !hasWorkbenchPrevious) cleanupNewU3Settings(place.place);
          } catch (error) { if (!rollback || error.waiting || error.rollbackIncomplete) throw error; errors.push(`${place.place}: ${error.message}`); }
        }
        result.places = plan.map(({ place, desired, inspected }) => desired ? observe(place, desired) : inspected);
        if (errors.length) throw new Error(errors.join('; '));
        const failed = result.places.find(place => !place.verified && place.expected !== null);
        if (failed) throw new Error('final all-place verification differs: ' + failed.error);
        // A Workbench pointer must select exactly one active Codex cache, as in checkReady (unless П4 = «да»).
        if (wb && !rollback && !codexOutsideWorkbench && expected.tree.has('scripts/workbench-install.mjs')) {
          const active = result.places.find(place => place.place === activeCodex);
          if (active.folders.length !== 1)
            throw new Error(`${versionContext(active, expected, active.actual)}: expected one active Codex copy`);
        }
        // T7 (Stand Row 9 & Probe 23): on rollback, every retained profile (in prior ready.json but absent
        // from this install's active set) MUST exist, match the prior release, and pass fresh-session check BEFORE unhalt!
        const retainedChecks = [];
        if (rollback && wb && Array.isArray(progress.workbench?.retained) && progress.workbench.retained.length) {
          const priorReadyObj = progress.workbench?.previous ? JSON.parse(progress.workbench.previous) : null;
          if (priorReadyObj?.version) {
            const priorTarget = target('v' + priorReadyObj.version);
            for (const retPlace of progress.workbench.retained) {
              if (!fs.existsSync(retPlace.place)) {
                const incReason = `возврат не завершён: отсутствует сохранённый профиль ${retPlace.place}`;
                if (activeOp) markRollbackIncomplete(incReason);
                throw Object.assign(new Error(incReason), { rollbackIncomplete: Boolean(activeOp) });
              }
              const retObs = inspectPlace(retPlace, priorTarget, false);
              if (!retObs.verified) {
                const incReason = `возврат не завершён: сохранённый профиль ${retPlace.place} не подтверждён (${retObs.error})`;
                if (activeOp) markRollbackIncomplete(incReason);
                throw Object.assign(new Error(incReason), { rollbackIncomplete: Boolean(activeOp) });
              }
              retainedChecks.push({ place: retPlace, inspected: retObs, desired: priorTarget });
            }
          }
        }
        // T7 (Stand Row 8 & Probe 22): check login AFTER all places are reconciled on disk and BEFORE running
        // any fresh-session model call! If login is revoked, 0 fresh calls run, reconciled places remain intact,
        // and pause/locks stay standing with reason «нужен вход».
        const loginChecker = options.checkLogin === false ? null : (options.checkLogin ?? host.checkLogin);
        if (typeof loginChecker === 'function') {
          const loginTargets = [
            ...result.places.filter(p => p.verified),
            ...retainedChecks.map(r => r.inspected),
          ];
          for (const targetPlace of loginTargets) {
            let checkRes;
            try {
              checkRes = loginChecker({ place: targetPlace, kind: targetPlace.kind, env: options.env, home: options.home });
            } catch (err) {
              checkRes = { ok: false, reason: err?.message ?? 'нужен вход' };
            }
            if (checkRes && checkRes.ok === false) {
              const reasonText = checkRes.reason && /нужен вход/i.test(checkRes.reason)
                ? checkRes.reason
                : `нужен вход (${targetPlace.place}${checkRes.reason ? ': ' + checkRes.reason : ''})`;
              if (activeOp && rollback) {
                const incReason = `возврат не завершён: ${reasonText}`;
                markRollbackIncomplete(incReason);
                throw Object.assign(new Error(incReason), { rollbackIncomplete: true, loginRevoked: true });
              }
              throw Object.assign(new Error(reasonText), { loginRevoked: true });
            }
          }
        }
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fresh-'));
        try {
          for (const place of result.places) {
            if (place.verified) {
              // T5 «Сроки»: each fresh-session verification step gets its own 120 s deadline (never inherits pause's 5 s).
              setOpStepDeadline('fresh:' + place.place, 120);
              if (typeof options.onBeforeFresh === 'function') {
                options.onBeforeFresh({ place, activeOp });
              }
              fresh(place, place, options.env, cwd, options.home, plan.find(row => row.place.place === place.place)?.desired);
            }
          }
          for (const { place: retPlace, inspected: retInspected, desired: retDesired } of retainedChecks) {
            setOpStepDeadline('fresh:' + retPlace.place, 120);
            if (typeof options.onBeforeFresh === 'function') {
              options.onBeforeFresh({ place: retInspected, activeOp, retained: true });
            }
            try {
              fresh(retPlace, retInspected, options.env, cwd, options.home, retDesired);
            } catch (err) {
              const incReason = `возврат не завершён: свежая сессия сохранённого профиля ${retPlace.place}: ${err.message}`;
              if (activeOp) markRollbackIncomplete(incReason);
              throw Object.assign(new Error(incReason), { rollbackIncomplete: Boolean(activeOp) });
            }
          }
        }
        finally { fs.rmSync(cwd, { recursive: true, force: true }); }
      }
      async function installedWatchers(rollback) {
        // T7 (П4 = «да»): watchers & workers launch from an explicit verified Mono tree (Claude profile),
        // never from a Codex clone. Record watcherPackRoot in operation.json & progress.workbench.
        const place = codexOutsideWorkbench
          ? result.places.find(p => p.kind === 'claude' && p.verified)
          : (result.places.find(p => p.kind === 'codex' && p.verified) ?? result.places.find(p => p.verified));
        if (!place) return;
        setOpStepDeadline('watchers', Math.max(25, watcherConfigs.length * 25));
        const desired = rollback ? rollbackRelease(place) : expected;
        if (activeOp && place.folders?.[0]) {
          activeOp = updateOperation(wb.root, activeOp.id, op => { op.watcherPackRoot = place.folders[0]; });
        }
        if (progress.workbench && place.folders?.[0]) {
          progress.workbench.watcherPackRoot = place.folders[0];
        }
        await watchers(place.folders[0], desired);
      }

      // T6 helper: Final verification under locks (files/records FIRST, locks by lockId, holders LAST)
      // followed by atomic decision in operation.json (still NOT readyAt).
      let decidedFinalMeta = null;
      async function runFinalCheckAndDecide(targetOutcome) {
        if (!activeOp) return { aborted: false, decided: false };
        const isRollback = targetOutcome === 'rolled-back';
        const verifiedTargets = places.filter(p => result.places.some(r => r.place === p.place && r.verified));
        const expectedSnap = computeExpectedPlacesSha(verifiedTargets.length ? verifiedTargets : places);
        if (!expectedSnap.ok) {
          if (!isRollback) throw new Error(expectedSnap.reason);
          return { aborted: true, result: markRollbackIncomplete('возврат не завершён: ' + expectedSnap.reason) };
        }
        const readyFile = path.join(wb.root, 'workbench/ready.json');
        const readyRaw = readRegularFile(readyFile);
        const expectedReadySha256 = readyRaw !== null ? claudeReadyDigest(readyRaw) : null;
        const hasPublication = Boolean(pubSupported && (!isRollback || hasWorkbenchPrevious));
        const expectedPubNumber = isRollback
          ? (activeOp.rollbackIntent?.publicationNumber ?? progress.workbench?.publicationNumber ?? activeOp.publicationNumber ?? null)
          : (progress.workbench?.publicationNumber ?? activeOp.publicationNumber ?? null);
        const expectedAttempt = activeOp.rollbackIntent?.attempt ?? 0;

        let lostLockRetries = 0;
        const maxLostLockRetries = options.maxLostLockRetries ?? 5;
        for (let finalPass = 0; ; finalPass++) {
          if (typeof options.onBeforeFinalCheck === 'function') {
            await options.onBeforeFinalCheck({
              outcome: targetOutcome,
              op: activeOp,
              places: result.places,
              control,
              locks: [...acquiredProductLocks.values()],
              installLock,
              pass: finalPass,
            });
          }
          setOpStepDeadline('final-verify', 60);
          const ver = verifyBeforeDecision({
            root: wb.root,
            opId: activeOp.id,
            home: options.home,
            expectedPubNumber,
            expectedAttempt,
            expectedPlacesSha256: expectedSnap.placesSha256,
            expectedReadySha256,
            hasPublication,
            progressFile,
            expectedProgressPhase: isRollback ? 'rollback' : 'install',
            controlFile: control,
            expectedControl: pausedControl,
            expectedLocks: [...acquiredProductLocks.values()],
            installLock,
            expectedInstallLockId: installLockId,
            checkHolders: () => { refreshHolders({ skipCodexHeuristic: Boolean(rolesOnly && !isRollback), captureWaitingAsHolder: true }); return result.holders; },
            verifyPlace: options.verifyFinalPlace ?? null,
          });
          if (ver.generationChanged) {
            keepProductBansOnExit = true;
            return { aborted: true, result: { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: ver.reason } };
          }
          if (ver.lostLocks?.length) {
            refreshHolders({ skipCodexHeuristic: Boolean(rolesOnly && !isRollback), captureWaitingAsHolder: true });
            const liveAfterLoss = result.holders.filter(h => h && h.state !== 'dead').map(sanitizeHolder);
            if (!liveAfterLoss.length && lostLockRetries < maxLostLockRetries) {
              lostLockRetries++;
              let reacquiredAll = true;
              for (const lost of ver.lostLocks) {
                const newHolder = {
                  pid: process.pid,
                  procStart: processStart(process.pid),
                  processGroup: processGroupOf(process.pid),
                  lockId: crypto.randomUUID(),
                  operationId: activeOp.id,
                  bootUuid: activeOp.bootUuid,
                  createdAt: new Date().toISOString(),
                };
                try {
                  if (fs.existsSync(lost.file)) {
                    const taken = reclaimLock(lost.file, {
                      callerOperationId: activeOp.id,
                      operation: activeOp,
                      isLockTreeDead: options.isLockTreeDead ?? lockTreeDead,
                      replaceWith: newHolder,
                    });
                    if (taken?.fd !== undefined) { try { fs.closeSync(taken.fd); } catch {} }
                    if (!taken?.replaced) {
                      const created = createLockFileAtomically(lost.file, newHolder);
                      try { fs.closeSync(created.fd); } catch {}
                    }
                  } else {
                    const created = createLockFileAtomically(lost.file, newHolder);
                    try { fs.closeSync(created.fd); } catch {}
                  }
                  acquiredProductLocks.set(lost.file, {
                    file: lost.file,
                    kind: lost.kind ?? path.basename(lost.file),
                    product: lost.product ?? path.basename(path.dirname(lost.file)),
                    lockId: newHolder.lockId,
                  });
                } catch {
                  reacquiredAll = false;
                  break;
                }
              }
              if (reacquiredAll) {
                activeOp = updateOperation(wb.root, activeOp.id, op => {
                  op.productLocks = [...acquiredProductLocks.values()];
                });
                continue;
              }
            }
            if (!isRollback) {
              throw new Error(ver.reason);
            }
            return { aborted: true, result: markRollbackIncomplete('возврат не завершён: ' + ver.reason, liveAfterLoss) };
          }
          if (ver.holderBlocked) {
            if (isRollback) {
              return { aborted: true, result: markRollbackIncomplete('возврат не завершён: держатель на последней сверке', ver.holders) };
            }
            // Forward: DO NOT record outcome, DO NOT start rollback, DO NOT release any ban!
            // Mark waitingForHolder with sanitized list & clear stepDeadline so agent does not roll back.
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.waitingForHolder = true;
              op.holderWaitReason = 'ждёт держателя';
              op.holders = ver.holders;
              op.stepDeadline = null;
            });
            const pollMs = options.holderWaitPollMs ?? 150;
            const maxPolls = options.holderWaitMaxPolls ?? Infinity;
            let polls = 0;
            while (polls < maxPolls) {
              if (typeof options.onWaitingForHolder === 'function') {
                await options.onWaitingForHolder({ op: activeOp, holders: ver.holders, poll: polls });
              }
              await new Promise(resolve => setTimeout(resolve, pollMs));
              polls++;
              refreshHolders({ skipCodexHeuristic: Boolean(rolesOnly && !isRollback), captureWaitingAsHolder: true });
              const stillActive = result.holders.filter(h => h && h.state !== 'dead').map(sanitizeHolder);
              if (stillActive.length === 0) break;
              activeOp = updateOperation(wb.root, activeOp.id, op => { op.holders = stillActive; });
            }
            refreshHolders({ skipCodexHeuristic: Boolean(rolesOnly && !isRollback), captureWaitingAsHolder: true });
            const remaining = result.holders.filter(h => h && h.state !== 'dead').map(sanitizeHolder);
            if (remaining.length > 0) {
              keepProductBansOnExit = true;
              return { aborted: true, result: { ...result, code: 2, outcome: 'waiting', waitingForHolder: true, holders: remaining, reason: 'ждёт держателя' } };
            }
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.waitingForHolder = false;
              op.holderWaitReason = null;
              op.holders = [];
            });
            continue;
          }
          if (ver.mismatch) {
            if (!isRollback) throw new Error(ver.reason);
            return { aborted: true, result: markRollbackIncomplete('возврат не завершён: ' + ver.reason) };
          }
          // Final verification passed (files/records + locks + 0 holders) -> write atomic decision!
          setOpStepDeadline('readiness', 10);
          activeOp = recordOperationDecision({
            root: wb.root,
            opId: activeOp.id,
            outcome: targetOutcome,
            publicationNumber: expectedPubNumber,
            attempt: expectedAttempt,
            verifiedPlacesSha256: ver.verifiedPlacesSha256,
            verifiedReadySha256: ver.verifiedReadySha256,
            publicationSha256: ver.publicationSha256,
            progressSha256: ver.progressSha256,
            places: result.places,
            bans: {
              monoControl: { file: control, operationId: activeOp.id, setByInstaller: saved.halt !== true },
              locks: [...acquiredProductLocks.values()],
            },
            installLock,
            expectedInstallLockId: installLockId,
          });
          if (typeof options.onAfterDecision === 'function') {
            await options.onAfterDecision({ op: activeOp, outcome: targetOutcome });
          }
          decidedFinalMeta = { expectedPubNumber, expectedAttempt };
          return { aborted: false, decided: true, expectedPubNumber, expectedAttempt };
        }
      }

      try {
        if (progress.phase !== 'rollback' && options.wave && !closedWave) {
          setOpStepDeadline('verify-drain', 60);
          if ((await host.verifyDrain(drainArgs, { underInstallLocks: true })).code !== 0) throw new Error('landing-drain verify refused installation');
        }
        if (progress.phase !== 'rollback') {
          let admitted = false, admittedState, verifyWorkbench;
          try {
            const current = places.map(place => ({ ...place, entries: readPlaceEntries(place) }));
            const inspections = places.map(place => inspectPlace(place, expected));
            admit(state => {
              if (canonical(workbenchLocation(options)) !== canonical(wb))
                throw new Error('Workbench: product changed during installation');
              if (wb) checkInstallPaths(wb, expected, [...places, { kind: 'codex', place: activeCodex }]);
              // Neither the saved rollback plan nor a pre-drain snapshot
              // proves the copies that we are about to replace.
              for (const place of current) if (place.kind === 'codex') previousState(place);
              admitted = true;
              admittedState = state;
              if (wb && progress.workbench.repairReset) {
                for (const row of progress.workbench.places) {
                  if (row.kind === 'claude') row.profileRecords = profilePins(row);
                }
                persist();
              }
              // Synchronous replacements hold Deploy's QA and settings locks
              // until the final place has been verified.
              reconcile(false);
              if (wb) {
                if (activeOp && !activeOp.startedReplacement) {
                  activeOp = updateOperation(wb.root, activeOp.id, op => {
                    op.startedReplacement = true;
                    op.phase = 'replace';
                  });
                }
                setOpStepDeadline('pointer', 10);
                verifyWorkbench = publishWorkbench(wb, progress.workbench, persist, result.places, expected, {
                  knownOrchestrators: knownSessionIds,
                  selectedAt,
                  codexIncompatibleWithPrior,
                  codexDeferred: codexOutsideWorkbench,
                });
              }
              if (activeOp) {
                activeOp = updateOperation(wb.root, activeOp.id, op => {
                  op.phase = 'pointer';
                  op.publicationNumber = progress.workbench.publicationNumber ?? op.publicationNumber;
                  op.packRoots = progress.workbench.target?.packRoots ?? op.packRoots;
                  if (progress.workbench.pub0Reserve) op.pub0Reserve = progress.workbench.pub0Reserve;
                });
              }
              // U11 post-switch selection verification: mismatch triggers automatic rollback.
              if (pubSupported && u5Selection) {
                const postPub = readPublication(wb.root, { home: options.home, mode: 'work', allowLegacyPub0: true });
                const postCheck = verifyPostSwitchSelection({
                  home: options.home,
                  monoRoot: wb.root,
                  root: wb.root,
                  mode: 'work',
                  profiles: wb.profiles,
                  selection: u5Selection,
                  publication: postPub,
                  checkAlive: options.checkLiveClaudeAlive ?? true,
                  isPidAlive: options.isPidAlive,
                });
                if (!postCheck.ok) {
                  throw new Error(postCheck.reason);
                }
              }
            }, inspections, current);
            if (expected.tree.has('scripts/qa-publication.mjs')) {
              const recorded = recordLegacyQaPublications(watcherConfigs.map(entry =>
                entry.root === root && admittedState ? { ...entry, state: admittedState } : entry));
              result.legacyQaPublications = recorded.written;
              if (recorded.errors.length) throw new Error(`legacy QA snapshot: ${recorded.errors.join('; ')}`);
            }
            await installedWatchers(false);
            if (wb) {
              setOpStepDeadline('profile-verify', 60);
              result.workbench = withInstallerSettings(options, installLock, verifyWorkbench);
            }
          }
          catch (error) {
            if (!admitted || admissionRefused) {
              admissionRefused = true;
              cleanupNewU3Settings();
              if (activeOp) {
                try { closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: error.message, removeActiveFile: true }); }
                catch { /* best effort on pre-admission refusal */ }
              }
              throw error;
            }
            if (error.rollbackIncomplete) throw error;
            if (error.waiting) {
              if (activeOp && activeOp.startedReplacement) {
                const unknownHolder = sanitizeHolder({
                  pid: error.pid ?? null,
                  procStart: null,
                  program: 'unknown',
                  product: null,
                  source: 'pack-dir:unknown-telemetry',
                  state: 'unknown',
                  reason: error.message,
                });
                const incReason = 'возврат не завершён: ' + error.message;
                recordOpRollbackIntent(incReason);
                progress.phase = 'rollback'; progress.reason = incReason; persist();
                markRollbackIncomplete(incReason, [unknownHolder]);
                throw Object.assign(new Error(incReason), { rollbackIncomplete: true, holders: [unknownHolder] });
              }
              throw error;
            }
            // Record rollback intent in operation.json FIRST (sets holdU3=true & locks N+1),
            // THEN write phase='rollback' to <tag>.progress.json.
            recordOpRollbackIntent(error.message);
            progress.phase = 'rollback'; progress.reason = error.message; persist();
          }
          // Close the outgoing landing wave outside the rollback catch (an interrupted close stops
          // without rolling back), and then run T6 final verification & atomic decision before rollback branch.
          if (progress.phase !== 'rollback' && options.wave && !closedWave) {
            setOpStepDeadline('close-drain', 60);
            if ((await host.closeDrain({ ...drainArgs, evidence: JSON.stringify(result.places) }, { underInstallLocks: true })).code !== 0) throw new Error('landing-drain close refused installation');
          }
          if (progress.phase !== 'rollback' && activeOp) {
            try {
              const fwdDecision = await runFinalCheckAndDecide('installed');
              if (fwdDecision.aborted) {
                completed = true;
                return fwdDecision.result;
              }
            } catch (error) {
              recordOpRollbackIntent(error.message);
              progress.phase = 'rollback'; progress.reason = error.message; persist();
            }
          }
        }
        if (progress.phase === 'rollback') {
          if (activeOp && u5Selection?.sessions?.length) {
            // U5 reverse order: holdU3 is already active; wait only for already in-flight calls.
            setOpStepDeadline('u5-rollback-wait', 300);
            await waitForOperationBoundary({
              root: wb.root,
              opId: activeOp.id,
              sessions: u5Selection.sessions,
              readClock: options.readClock,
              pollIntervalMs: options.u5PollIntervalMs ?? 50,
              maxPolls: options.u5RollbackMaxPolls ?? 100,
              isPidAlive: options.isPidAlive,
              checkAlive: options.checkLiveClaudeAlive ?? true,
            });
          }
          if (wb) withInstallerSettings(options, installLock, () => {
            if (hasWorkbenchPrevious) {
              // T4 U6 rollback order: restore & fresh-verify all places FIRST,
              // then switch ready.json LAST and publish rollback publication N+1!
              reconcile(true);
              const priorObj = progress.workbench?.previous ? JSON.parse(progress.workbench.previous) : null;
              const priorSha = priorObj?.version ? (() => { try { return target('v' + priorObj.version).sha; } catch { return null; } })() : null;
              setOpStepDeadline('pointer', 10);
              restoreWorkbench(wb, progress.workbench, {
                publishRollbackPub: true,
                forcedNumber: activeOp?.rollbackIntent?.publicationNumber ?? null,
                knownOrchestrators: knownSessionIds,
                rollbackOf: progress.workbench.publicationNumber ?? null,
                packSha256: priorSha,
              });
            } else {
              setOpStepDeadline('pointer', 10);
              restoreWorkbench(wb, progress.workbench);
              reconcile(true);
              cleanupNewU3Settings();
            }
          });
          else reconcile(true);
          await installedWatchers(true);
          if (wb) try {
            if (recovery.some(place => !place.previous)) throw new Error('нет прежней версии для части профилей');
            withInstallerSettings(options, installLock, () => {
              const { retained = [], active } = progress.workbench;
              if (active) for (const place of retained)
                result.places.push(inspectPlace(place, target('v' + active.version)));
              setOpStepDeadline('profile-verify', 60);
              verifyRestoredWorkbench(wb, progress.workbench, result.places, target, progressFile);
            });
          } catch (error) {
            const priorReadyObj = progress.workbench?.previous ? JSON.parse(progress.workbench.previous) : null;
            const canRollbackToMatchingPrior = Boolean(
              hasWorkbenchPrevious &&
              priorReadyObj &&
              priorReadyObj.version !== expected.version &&
              recovery.every(place => place.previous?.version === priorReadyObj.version),
            );
            if (canRollbackToMatchingPrior && activeOp) {
              const incReason = `${progress.reason ? progress.reason + '. ' : ''}возврат не завершён: ${error.message}`;
              markRollbackIncomplete(incReason);
              throw new Error(incReason);
            }
            // The pre-install state itself was incomplete (e.g. Plugin
            // Updates or same-tag repair). Keep launches blocked and allow a full repair.
            const reason = progress.reason;
            progress.phase = 'install';
            delete progress.reason;
            delete progress.workbench.target;
            // All owned files were handled. Restore each profile's initial agents
            // target (and pre-install identity, or null if created during run 1)
            // so a full repair can recreate a newly empty dir without losing
            // where each profile's roles folder originally pointed.
            if (Array.isArray(progress.workbench.initialAgents)) {
              progress.workbench.agents = progress.workbench.initialAgents.map(({ name, dir, agents, identity }) =>
                ({ name, dir, agents, identity }));
            } else if (Array.isArray(progress.workbench.agents)) {
              progress.workbench.agents = progress.workbench.agents.map(({ name, dir, agents }) =>
                ({ name, dir, agents, identity: null }));
            }
            delete progress.workbench.rollbackPins;
            delete progress.workbench.restoredPins;
            progress.workbench.intentOffset = progress.intents.length;
            progress.workbench.repairReset = true;
            progress.workbench.created = [];
            persist();
            if (activeOp) {
              try {
                closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: error.message, removeActiveFile: true });
              } catch { /* best effort */ }
            }
            throw new Error(reason + '. Workbench: ' + error.message + '. Повторите полную установку.');
          }
          if (activeOp && !decidedFinalMeta) {
            const rbDecision = await runFinalCheckAndDecide('rolled-back');
            if (rbDecision.aborted) {
              completed = true;
              return rbDecision.result;
            }
          }
        }
        if (!decidedFinalMeta) {
          result.restart = rolesOnly ? [] : processPlaces(host).map(({ argv, ...row }) => row);
        } else if (rolesOnly) {
          result.restart = [];
        }
        result.localCopies = localCopies();
        Object.assign(result, { code: progress.phase === 'rollback' ? 1 : 0, outcome: progress.phase === 'rollback' ? 'rolled-back' : 'installed', ...(progress.reason ? { reason: progress.reason } : {}) });
        // A record that cannot be written never undoes the installation: the next install writes it.
        if (result.outcome === 'installed' && expected.tree.has(TESTER_DEFAULT_MARKER)) {
          // The moment is the installation record's (the first run of this tag), so a retry never moves it.
          const recorded = recordTesterDefault(watcherConfigs, { version: expected.version, at: baseline.createdAt });
          result.testerDefault = recorded.written;
          if (recorded.errors.length) result.testerDefaultErrors = recorded.errors;
        }
        delete progress.startedPlaces;
        delete progress.startedAt;
        // Finalization order (T6 «Запреты запуска и решение» + «Вход при коде 0.75.1»):
        // 1) decision already recorded atomically in operation.json (keeping progress.outcome empty until after readyAt)
        // 2) release bans in strict order with generation checks: Mono halt FIRST -> launch.lock -> dispatch.lock per product
        // 3) write readyAt & clear holdU3/locksTaken/launchesClosed (and finalize publication U4 bundles)
        // 4) write progress.outcome to <tag>.progress.json and read back.
        if (activeOp) {
          const relRes = await releaseBansInOrder({
            root: wb.root,
            opId: activeOp.id,
            expectedPubNumber: decidedFinalMeta?.expectedPubNumber ?? activeOp.publicationNumber ?? null,
            expectedAttempt: decidedFinalMeta?.expectedAttempt ?? activeOp.rollbackIntent?.attempt ?? 0,
            installLock,
            expectedInstallLockId: installLockId,
            controlFile: control,
            savedControl: saved,
            expectedPausedControl: pausedControl,
            locksToRelease: [...acquiredProductLocks.values()],
            onBeforeStep: options.onBeforeBanStep ?? null,
            onAfterStep: options.onAfterBanStep ?? null,
          });
          if (!relRes.ok) {
            keepProductBansOnExit = true;
            if (relRes.generationChanged) {
              completed = true;
              return { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: relRes.reason };
            }
            if (relRes.controlModified) {
              activeOp = updateOperation(wb.root, activeOp.id, op => {
                op.reason = relRes.reason;
                op.exitKind = 'stopped';
              });
              completed = true;
              return { ...result, code: 1, outcome: 'stopped', controlModified: true, reason: relRes.reason };
            }
            throw new Error(relRes.reason);
          }
          paused = false; progress.pauseActive = false; persist();
        } else {
          atomicJson(control, saved); paused = false; progress.pauseActive = false; persist();
          if (canonical(readJson(control)) !== canonical(saved)) {
            throw new Error('не подтверждено снятие паузы control.json');
          }
        }
        if (activeOp) {
          const genBeforeReady = assertSameGeneration({
            root: wb.root,
            opId: activeOp.id,
            expectedPubNumber: decidedFinalMeta?.expectedPubNumber ?? activeOp.publicationNumber ?? null,
            expectedAttempt: decidedFinalMeta?.expectedAttempt ?? activeOp.rollbackIntent?.attempt ?? 0,
            installLock,
            expectedInstallLockId: installLockId,
          });
          if (!genBeforeReady.ok) {
            keepProductBansOnExit = true;
            completed = true;
            return { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: genBeforeReady.reason };
          }
          if (typeof options.onBeforeBanStep === 'function') {
            await options.onBeforeBanStep({ step: 'write-readyAt' });
          }
        }
        const shouldFinalizePub = pubSupported && (result.outcome === 'installed' || (result.outcome === 'rolled-back' && hasWorkbenchPrevious));
        let readyAtIso = new Date().toISOString();
        if (shouldFinalizePub) {
          const finalized = finalizeWorkbenchPublication({
            root: wb.root,
            home: options.home,
            mode: 'work',
            sessionIds: knownSessionIds,
          });
          result.publication = finalized.publication;
          readyAtIso = finalized.publication.readyAt;
        }
        if (activeOp) {
          const readyClk = readMonotonicClock({ readClock: options.readClock });
          const initialCollection = buildInitialCollectionState({
            root: wb.root,
            home: options.home,
            mode: 'work',
            profiles: wb.profiles,
            publication: result.publication ?? null,
            selectedSessions: u5Selection?.sessions ?? [],
            readyClock: readyClk.ok ? readyClk.reading : null,
            firstEditAt: activeOp.firstEditAt ?? null,
            checkAlive: options.checkLiveClaudeAlive ?? true,
            isPidAlive: options.isPidAlive,
          });
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.readyAt = readyAtIso;
            op.readyClock = readyClk.ok ? readyClk.reading : null;
            if (readyClk.ok && readyClk.reading?.bootUuid) op.bootUuid = readyClk.reading.bootUuid;
            op.collection = initialCollection;
            if (result.publication?.number !== undefined) op.publicationNumber = result.publication.number;
            op.holdU3 = false;
            op.locksTaken = false;
            op.launchesClosed = false;
            op.bansRestored = false;
            op.stepDeadline = null;
            op.phase = 'collecting';
            op.exitKind = 'handedOver';
          });
          if (typeof options.onAfterBanStep === 'function') {
            await options.onAfterBanStep({ step: 'write-readyAt' });
          }
          const genBeforeOutcome = assertSameGeneration({
            root: wb.root,
            opId: activeOp.id,
            expectedPubNumber: decidedFinalMeta?.expectedPubNumber ?? activeOp.publicationNumber ?? null,
            expectedAttempt: decidedFinalMeta?.expectedAttempt ?? activeOp.rollbackIntent?.attempt ?? 0,
            installLock,
            expectedInstallLockId: installLockId,
          });
          if (!genBeforeOutcome.ok) {
            completed = true;
            return { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: genBeforeOutcome.reason };
          }
          if (typeof options.onBeforeBanStep === 'function') {
            await options.onBeforeBanStep({ step: 'write-progress-outcome' });
          }
        }
        Object.assign(progress, { outcome: result.outcome, places: result.places, wave: Boolean(options.wave) });
        persist();
        if (activeOp && typeof options.onAfterBanStep === 'function') {
          await options.onAfterBanStep({ step: 'write-progress-outcome' });
        }
        if (activeOp) {
          const hasPendingSessions = Boolean(
            Object.values(activeOp.collection?.sessions ?? {}).some(s => s.hadProcessAtReady || s.confirmedFromRestoredRegistration),
          ) || Boolean(u5Selection?.sessions?.length) || Boolean(options.keepOpenForCollection);
          // T7 (П4 = «да»): upgrade deferred Codex ONLY AFTER collection closes (`collected === true`)
          // and ONLY when zero Codex processes are running; otherwise record «Codex отложен».
          let codexUpdateMeta = {};
          let codexBrokenReason = null;
          if (codexOutsideWorkbench) {
            const liveCodexRunning = () => {
              try {
                const rows = host.processes();
                return Array.isArray(rows) && rows.some(r =>
                  r && !r.state?.startsWith('Z') && /(?:^|[\s/])codex(?:\.(?:js|mjs))?(?:\s|$)/.test(String(r.command ?? '')),
                );
              } catch {
                return true; // fail closed: do not touch Codex if process table unreadable
              }
            };
            const deferredLoginChecker = options.checkLogin === false ? null : (options.checkLogin ?? host.checkLogin);
            if (!hasPendingSessions && result.outcome === 'installed' && deferredCodexPlaces.length && !liveCodexRunning()) {
              let allCodexUpdated = true;
              const updatedCodexResults = [];
              const cwdCodex = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-fresh-'));
              try {
                for (const cp of deferredCodexPlaces) {
                  const priorTag = (() => { try { return codexRef(cp); } catch { return null; } })();
                  const priorTarget = priorTag ? (() => { try { return target(priorTag); } catch { return null; } })() : null;
                  const configPath = path.join(cp.place, 'config.toml');
                  const priorConfigRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
                  const hadPriorRegistration = Boolean(priorTag || priorConfigRaw !== null);
                  let obs = inspectPlace(cp, expected, true);
                  let touched = false;
                  let failErr = null;
                  try {
                    if (typeof deferredLoginChecker === 'function') {
                      const lRes = deferredLoginChecker({ place: cp, kind: 'codex', env: options.env, home: options.home });
                      if (lRes && lRes.ok === false) {
                        throw new Error(lRes.reason || 'нужен вход Codex');
                      }
                    }
                    if (!obs.verified) {
                      touched = true;
                      put(cp, expected, options.env, null);
                      obs = inspectPlace(cp, expected, true);
                    }
                    if (!obs.verified) throw new Error(obs.error ?? 'Codex verification failed');
                    fresh(cp, obs, options.env, cwdCodex, options.home, expected);
                    updatedCodexResults.push(obs);
                  } catch (err) {
                    failErr = err;
                    allCodexUpdated = false;
                    // Restore prior Codex registration/version whenever we mutated an existing Codex setup,
                    // even if an earlier `plugin list` check failed transiently, and verify restoration!
                    if (touched && hadPriorRegistration) {
                      let restored = false;
                      if (priorTarget) {
                        try {
                          put(cp, priorTarget, options.env, null);
                          restored = inspectPlace(cp, priorTarget, true).verified;
                        } catch { restored = false; }
                      }
                      if (!restored && priorConfigRaw !== null) {
                        try {
                          const tmpCfg = `${configPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
                          fs.writeFileSync(tmpCfg, priorConfigRaw, 'utf8');
                          fs.renameSync(tmpCfg, configPath);
                          restored = priorTarget
                            ? inspectPlace(cp, priorTarget, true).verified
                            : (fs.existsSync(configPath) && fs.readFileSync(configPath, 'utf8') === priorConfigRaw);
                        } catch { restored = false; }
                      }
                      if (!restored) {
                        codexBrokenReason = `обновление Codex не завершено, прежняя регистрация ${cp.place} не восстановлена: ${failErr?.message ?? 'ошибка'}`;
                      }
                    }
                    break;
                  }
                }
              } finally {
                fs.rmSync(cwdCodex, { recursive: true, force: true });
              }
              if (allCodexUpdated && updatedCodexResults.length === deferredCodexPlaces.length) {
                result.places = [...result.places, ...updatedCodexResults];
                result.codexDeferred = false;
                result.codexStatus = 'updated';
                progress.places = result.places;
                progress.workbench.codexDeferred = false;
                delete progress.workbench.codexDeferredReason;
                persist();
                try { setPublicationCodexDeferred(wb.root, false, { home: options.home }); } catch { /* ignore */ }
                codexUpdateMeta = { codexOutsideWorkbench: true, codexDeferred: false, codexStatus: 'updated', places: result.places };
              } else if (codexBrokenReason) {
                result.code = 1;
                result.outcome = 'stopped';
                result.reason = codexBrokenReason;
                result.codexDeferred = true;
                result.codexStatus = 'broken';
                result.codexRestoreFailed = true;
                result.codexDeferredReason = codexBrokenReason;
                progress.workbench.codexDeferred = true;
                progress.workbench.codexStatus = 'broken';
                progress.workbench.codexDeferredReason = codexBrokenReason;
                persist();
                codexUpdateMeta = {
                  codexOutsideWorkbench: true,
                  codexDeferred: true,
                  codexStatus: 'broken',
                  codexRestoreFailed: true,
                  codexDeferredReason: codexBrokenReason,
                  places: result.places,
                };
              } else {
                result.codexDeferred = true;
                result.codexStatus = 'deferred';
                result.codexDeferredReason = 'Codex отложен';
                progress.workbench.codexDeferred = true;
                progress.workbench.codexDeferredReason = 'Codex отложен';
                persist();
                codexUpdateMeta = { codexOutsideWorkbench: true, codexDeferred: true, codexStatus: 'deferred', codexDeferredReason: 'Codex отложен', places: result.places };
              }
            } else {
              result.codexDeferred = true;
              result.codexStatus = 'deferred';
              result.codexDeferredReason = 'Codex отложен';
              progress.workbench.codexDeferred = true;
              progress.workbench.codexDeferredReason = 'Codex отложен';
              persist();
              codexUpdateMeta = { codexOutsideWorkbench: true, codexDeferred: true, codexStatus: 'deferred', codexDeferredReason: 'Codex отложен', places: result.places };
            }
          }
          if (!hasPendingSessions) {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.places = result.places;
              if (result.workbench) op.workbench = result.workbench;
              if (Object.keys(codexUpdateMeta).length) Object.assign(op, codexUpdateMeta);
            });
            closeOperation(wb.root, activeOp.id, {
              outcome: codexBrokenReason ? 'stopped' : result.outcome,
              exitKind: 'handedOver',
              collected: true,
              ...(codexBrokenReason ? { reason: codexBrokenReason } : {}),
              removeActiveFile: true,
            });
          } else {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.places = result.places;
              if (result.workbench) op.workbench = result.workbench;
              if (Object.keys(codexUpdateMeta).length) Object.assign(op, codexUpdateMeta);
            });
          }
        }
        completed = true;
        return result;
      } finally {
        // T7 («Живой Codex»): `finally` NEVER clears pause or locks on an incomplete rollback!
        if (!completed && activeOp && (activeOp.outcome === 'rollback-incomplete' || activeOp.outcome === 'pause-restore-failed')) {
          keepProductBansOnExit = true;
        }
        if (!completed && activeOp && progress.phase === 'rollback' && hasWorkbenchPrevious && activeOp.open !== false && !keepProductBansOnExit) {
          keepProductBansOnExit = true;
          let placeStates = null;
          try { placeStates = classifyCurrentPlaces(); } catch { placeStates = null; }
          if (placeStates) result.placeStates = placeStates;
          try {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              if (!op.outcome) op.outcome = 'rollback-incomplete';
              op.exitKind = 'stopped';
              if (placeStates) op.placeStates = placeStates;
            });
          } catch { /* ignore */ }
        }
        if (!completed && !admissionRefused && !keepProductBansOnExit) {
          const candidates = before.filter(place => place.entries.length).sort((a, b) => Number(b.kind === 'codex') - Number(a.kind === 'codex'));
          for (const place of candidates) {
            const prior = recovery.find(row => row.place === place.place).previous;
            if (!prior) continue;
            let desired;
            try { desired = rollbackRelease(place); } catch { desired = expected; }
            let check = inspectPlace(place, desired);
            if (!check.verified) { desired = expected; check = inspectPlace(place, desired); }
            if (!check.verified) continue;
            setOpStepDeadline('watchers', Math.max(25, watcherConfigs.length * 25));
            try { await watchers(check.folders[0], desired, true); }
            catch (error) { result.watcherError = error.message; }
            break;
          }
        }
        if (!keepProductBansOnExit && (paused || progress.pauseActive)) {
          atomicJson(control, saved); paused = false; progress.pauseActive = false; persist();
        }
        if (!completed && activeOp && !keepProductBansOnExit) {
          if (!activeOp.startedReplacement) {
            try { activeOp = updateOperation(wb.root, activeOp.id, op => { op.launchesClosed = false; }); } catch { /* ignore */ }
          }
          settleOpenOp('stopped');
        }
      }
      }, opLockOpts), {
        reclaim: true,
        operationId: activeOp?.id ?? null,
        bootUuid: activeOp?.bootUuid,
        adoptedLock: adoptedLockSpec,
        reclaimOptions: activeOp ? { callerOperationId: activeOp.id, operation: activeOp } : null,
      });
      if (lockOutcome?.__u5RetryWait) {
        if (u5Round >= maxU5WaitRounds) {
          settleOpenOp('waiting', 'ожидание границы операции U5');
          return {
            ...result,
            code: 2,
            outcome: 'waiting',
            operationId: activeOp?.id ?? null,
            holders: lockOutcome.busy.map(s => ({ claudeId: s.claudeId, profile: s.profile, pid: s.pid, reason: 'чат занят на перепроверке под замками' })),
            reason: 'ожидание границы операции U5',
          };
        }
        u5PendingTargets = lockOutcome.sessions;
        continue;
      }
      return lockOutcome;
    }
  } catch (error) {
    let restoreError;
    if (!keepProductBansOnExit && paused && saved) {
      try { atomicJson(path.join(root, 'control.json'), saved); paused = false; }
      catch (cause) { restoreError = cause.message; }
    }
    if (expected) result.places = places.map(place => {
      const previous = result.places.find(row => row.place === place.place);
      const observed = inspectPlace(place, releases.get('v' + previous?.expected) ?? expected);
      return previous ? { ...previous, actual: observed.actual, folders: observed.folders,
        ...(!observed.verified && { error: observed.error }),
        verified: previous.verified && observed.verified && previous.expected === observed.actual } : observed;
    });
    if (error.waiting) result.holders.push({ product: null, issue: null, ...(error.pid ? { pid: error.pid } : {}), state: 'unknown', reason: error.message });
    if (typeof settleOpenOp === 'function') settleOpenOp(error.waiting ? 'waiting' : 'stopped', error.message);
    if (error.rollbackIncomplete) {
      return { ...result, code: 1, outcome: 'rollback-incomplete', ...(error.holders ? { holders: error.holders } : {}), reason: error.message, ...(restoreError ? { restoreError } : {}) };
    }
    return { ...result, code: error.waiting ? 2 : 1, outcome: error.waiting ? 'waiting' : 'stopped', reason: error.message, ...(restoreError ? { restoreError } : {}) };
  } finally {
    releaseRepo?.cleanup();
  }
}

function checkAgyLogin(bin, place, env, home, expected) {
  const resolvedHome = agyHomeFor(place, home);
  const expectedVersion = expected?.version ?? 'unknown';
  const expectedSha = expected?.sha ?? 'unknown';
  try {
    run(bin, ['login', '--status'], { env: agyEnv(place, env, resolvedHome), timeout: 30_000 });
  } catch (error) {
    throw new Error(
      `Antigravity CLI (agy) is not signed in at ${place.place} (expected ${expectedVersion}@${expectedSha}); run 'agy login' before installing: ${error.stderr?.trim() || error.message}`,
    );
  }
}

function verifyOwnedAgyCopy(pluginDir, expectedCopy) {
  const dirStat = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) throw new Error(`Antigravity directory missing at ${pluginDir}`);
  const meta = readAgyMetadata(pluginDir);
  if (!meta.ok) throw new Error(`Antigravity ownership check failed at ${pluginDir} (${meta.reason}); refusing to overwrite or uninstall`);
  if (meta.data.tag !== expectedCopy.tag || meta.data.revision !== expectedCopy.sha || meta.data.digest !== expectedCopy.digest) {
    throw new Error(
      `Antigravity ownership metadata mismatch at ${pluginDir}: expected ${expectedCopy.tag}@${expectedCopy.sha} (${expectedCopy.digest}), ` +
      `found ${meta.data.tag}@${meta.data.revision} (${meta.data.digest}); refusing to overwrite or uninstall`,
    );
  }
  const actualDigest = agyTreeDigest(pluginDir);
  if (actualDigest !== expectedCopy.digest) {
    throw new Error(
      `Antigravity copy at ${pluginDir} was modified (expected digest ${expectedCopy.digest}, found ${actualDigest}); refusing to overwrite or uninstall`,
    );
  }
  return meta.data;
}

function installAndPinAgy(bin, place, pluginDir, desired, repo, env, home, { skipInstall = false, onWrite = null } = {}) {
  const resolvedHome = agyHomeFor(place, home);
  if (!skipInstall) {
    const stage = stageRelease(repo, desired.sha, env);
    try {
      onWrite?.();
      run(bin, ['plugin', 'install', stage], { env: agyEnv(place, env, resolvedHome) });
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  const rows = agyEntries(place, env, resolvedHome, bin).filter(row => row.name === AGY_PLUGIN_NAME);
  if (rows.length !== 1) throw new Error(`expected one Antigravity plugin entry at ${place.place}, found ${rows.length}`);
  if (rows[0].enabled === false) throw new Error(`Antigravity plugin disabled at ${place.place}`);
  if (!path.isAbsolute(rows[0].path ?? '') || resolvedLocation(rows[0].path) !== resolvedLocation(pluginDir))
    throw new Error(`unexpected Antigravity install path at ${place.place}: ${rows[0].path ?? 'null'}`);
  if (rows[0].version !== desired.version)
    throw new Error(`Antigravity installed version differs at ${place.place}: expected ${desired.version}, found ${rows[0].version}`);
  verifyTree(pluginDir, desired, 'agy');
  const digest = agyTreeDigest(pluginDir);
  const metadata = {
    source: 'darkdepot/mono',
    tag: desired.tag,
    version: desired.version,
    revision: desired.sha,
    digest,
    installedAt: new Date().toISOString(),
  };
  const metaFile = path.join(pluginDir, AGY_INSTALL_METADATA);
  atomicJson(metaFile, metadata);
  if (canonical(readJson(metaFile)) !== canonical(metadata)) throw new Error('Antigravity install metadata read-back differs');
  return { tag: desired.tag, version: desired.version, sha: desired.sha, digest };
}

function uninstallOwnedAgy(place, pluginDir, expectedWritten, env, home, bin) {
  verifyOwnedAgyCopy(pluginDir, expectedWritten);
  const resolvedHome = agyHomeFor(place, home);
  run(bin, ['plugin', 'uninstall', AGY_PLUGIN_NAME], { env: agyEnv(place, env, resolvedHome) });
  if (fs.lstatSync(pluginDir, { throwIfNoEntry: false }) ||
      agyEntries(place, env, resolvedHome, bin).some(row => row.name === AGY_PLUGIN_NAME)) {
    throw new Error(`Antigravity plugin still present after uninstall at ${place.place}`);
  }
}

function freshAgy(bin, place, pluginDir, desired, env, home, expectedDigest) {
  const resolvedHome = agyHomeFor(place, home);
  checkAgyLogin(bin, place, env, resolvedHome, desired);
  const prompt = 'Find the installed Mono ship skill in your available skills list in this fresh session. Do not invoke it, do not read files, and do not use tools. Return only JSON {"skill":"ship","path":"absolute path to its SKILL.md"}. If unavailable return {"skill":null,"path":null}.';
  const schema = JSON.stringify({
    type: 'object',
    properties: {
      skill: { type: ['string', 'null'] },
      path: { type: ['string', 'null'] },
    },
    required: ['skill', 'path'],
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fresh-agy-'));
  try {
    const raw = run(bin, ['-p', prompt, '--no-server', '--output-format', 'json', '--json-schema', schema], {
      cwd, env: agyEnv(place, env, resolvedHome), timeout: FRESH_TIMEOUT,
    }).trim();
    const envelope = JSON.parse(raw);
    if (envelope.status && envelope.status !== 'SUCCESS') {
      throw new Error(`fresh session failed at ${place.place} (expected ${desired.version}@${desired.sha}): ${envelope.error || envelope.status}`);
    }
    const parsed = envelope.structured_output ?? (typeof envelope.response === 'string' ? JSON.parse(envelope.response) : null);
    const loadedPath = parsed?.path ?? null;
    const loadedSkill = parsed?.skill ?? null;
    const expectedSkillPath = path.join(pluginDir, 'skills/ship/SKILL.md');
    const validSkill = loadedSkill === 'ship' || loadedSkill === 'mono:ship';
    const pathMatches = Boolean(path.isAbsolute(loadedPath ?? '') && resolvedLocation(loadedPath) === resolvedLocation(expectedSkillPath));
    const loadedFolder = path.isAbsolute(loadedPath ?? '') && loadedPath.endsWith(`${path.sep}skills${path.sep}ship${path.sep}SKILL.md`)
      ? path.dirname(path.dirname(path.dirname(loadedPath))) : null;
    const readObserved = folder => {
      if (!folder || !fs.existsSync(folder)) return { version: null, sha: null };
      let version = null;
      try { version = fs.readFileSync(path.join(folder, 'VERSION'), 'utf8').trim() || null; } catch { /* absent */ }
      return { version, sha: agyProof(folder).gitCommitSha };
    };
    const observed = readObserved(pathMatches ? pluginDir : loadedFolder);
    const observedVersion = parsed?.version ?? observed.version ?? 'unknown';
    const observedSha = parsed?.commit ?? observed.sha ?? 'unknown';
    if (!validSkill || !pathMatches || !fs.statSync(expectedSkillPath, { throwIfNoEntry: false })?.isFile() ||
        observedVersion !== desired.version || observedSha !== desired.sha) {
      throw new Error(
        `fresh session version/path mismatch at ${place.place}: expected ${desired.version}@${desired.sha} (${expectedSkillPath}), ` +
        `found ${observedVersion}@${observedSha} (${loadedPath ?? 'null'})`,
      );
    }
    verifyTree(pluginDir, desired, 'agy');
    if (expectedDigest && agyTreeDigest(pluginDir) !== expectedDigest) {
      throw new Error(`Antigravity plugin changed during fresh-session verification at ${pluginDir}`);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function agyProcessHolders(host, pluginDir) {
  const processes = host.processes;
  const uid = process.getuid();
  let rows;
  try {
    rows = processes();
    if (!Array.isArray(rows)) throw new Error('process commands unavailable');
    const unknown = rows.filter(row => (row.uid === undefined || row.uid === uid) && !row.state?.startsWith('Z') && !row.command?.trim());
    if (unknown.length) {
      const current = processes();
      if (!Array.isArray(current) || unknown.some(row => current.some(next =>
        next.pid === row.pid && (!row.procStart || !next.procStart || next.procStart === row.procStart)))) {
        throw new Error('process commands unavailable');
      }
    }
  } catch (error) {
    throw Object.assign(error, { waiting: true });
  }
  const sessions = [];
  for (const row of rows) {
    const command = /(?:^|[\s/])(agy)(?:\.(?:js|mjs))?(?:\s|$)/.exec(row.command ?? '')?.[1];
    if (!command || row.state?.startsWith('Z')) continue;
    let cwd = null;
    try {
      cwd = host.cwdOf(row.pid);
      if (!path.isAbsolute(cwd ?? '')) throw new Error('absolute process cwd unavailable');
    } catch (error) {
      throw Object.assign(new Error(`process cwd unavailable: ${row.pid}: ${error.message}`), { waiting: true, pid: row.pid });
    }
    sessions.push({ pid: row.pid, command, cwd, startedAt: row.procStartEpoch, argv: row.command });
  }
  const holders = sessions.map(row => inside(row.cwd, pluginDir) || row.argv.includes(pluginDir)
    ? { product: row.cwd, issue: null, pid: row.pid, state: 'live' }
    : { product: row.cwd, issue: null, pid: row.pid, state: 'unknown', reason: 'live Antigravity session may use the installed plugin' });
  const restart = sessions.map(({ argv, ...row }) => row);
  return { holders, restart };
}

function inspectAgyOwnership(placeDir, pluginDir, dirStat, entries, expected, target, activeIntent, savedState) {
  if (!dirStat && entries.length === 0) return { ok: true, kind: 'absent', previous: null, current: null, enabled: false };
  if (!dirStat && entries.length > 0) {
    return { ok: false, reason: `Antigravity plugin is registered outside ${pluginDir} (${entries.map(r => r.path ?? 'null').join(', ')}); refusing to overwrite or uninstall` };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, reason: `Antigravity plugin path ${pluginDir} is not a directory; refusing to overwrite or uninstall` };
  }
  const metaStat = fs.lstatSync(path.join(pluginDir, AGY_INSTALL_METADATA), { throwIfNoEntry: false });
  if (!metaStat) {
    // Only a matching in-progress install intent whose directory still matches the
    // exact unmodified target release tree can recover an interrupted metadata write.
    if (activeIntent && activeIntent.tag === expected.tag && activeIntent.sha === expected.sha) {
      try {
        if (entries.length !== 1 || entries[0].enabled === false || entries[0].version !== expected.version ||
            !path.isAbsolute(entries[0].path ?? '') || resolvedLocation(entries[0].path) !== resolvedLocation(pluginDir)) {
          throw new Error('Antigravity registration does not match interrupted target release');
        }
        verifyTree(pluginDir, expected, 'agy');
        let previous = null;
        if (savedState?.previous) {
          const prior = target(savedState.previous.tag);
          if (prior.sha !== savedState.previous.sha || prior.version !== savedState.previous.version)
            throw new Error('saved previous release commit changed');
          previous = savedState.previous;
        }
        return { ok: true, kind: 'interrupted', previous, current: null, enabled: true };
      } catch (error) {
        return { ok: false, reason: `Antigravity copy at ${pluginDir} cannot recover interrupted install (${error.message}); refusing to overwrite or uninstall` };
      }
    }
    return { ok: false, reason: `Antigravity copy at ${pluginDir} has no ${AGY_INSTALL_METADATA} ownership metadata; refusing to overwrite or uninstall user files` };
  }
  const meta = readAgyMetadata(pluginDir);
  if (!meta.ok) {
    return { ok: false, reason: `Antigravity copy at ${pluginDir} failed ownership check (${meta.reason}); refusing to overwrite or uninstall` };
  }
  let prior;
  try { prior = target(meta.data.tag); }
  catch (error) {
    return { ok: false, reason: `Antigravity metadata tag ${meta.data.tag} at ${pluginDir} is unavailable (${error.message}); refusing to overwrite or uninstall` };
  }
  if (prior.sha !== meta.data.revision || prior.version !== meta.data.version) {
    return {
      ok: false,
      reason: `Antigravity metadata commit at ${pluginDir} differs from release tag ${meta.data.tag}: found ${meta.data.revision}, expected ${prior.sha}; refusing to overwrite or uninstall`,
    };
  }
  let actualDigest;
  try { actualDigest = agyTreeDigest(pluginDir); }
  catch (error) {
    return { ok: false, reason: `Antigravity copy at ${pluginDir} cannot be hashed (${error.message}); refusing to overwrite or uninstall` };
  }
  if (actualDigest !== meta.data.digest) {
    return {
      ok: false,
      reason: `Antigravity copy at ${pluginDir} was modified after installation (recorded digest ${meta.data.digest}, actual ${actualDigest}); refusing to overwrite or uninstall`,
    };
  }
  try { verifyTree(pluginDir, prior, 'agy'); }
  catch (error) {
    return { ok: false, reason: `Antigravity copy at ${pluginDir} failed tree check (${error.message}); refusing to overwrite or uninstall` };
  }
  if (entries.length !== 1 || !path.isAbsolute(entries[0].path ?? '') ||
      resolvedLocation(entries[0].path) !== resolvedLocation(pluginDir) || entries[0].version !== prior.version) {
    return { ok: false, reason: `Antigravity registration at ${placeDir} does not match owned copy at ${pluginDir}; refusing to overwrite or uninstall` };
  }
  const current = { tag: prior.tag, version: prior.version, sha: prior.sha, digest: meta.data.digest, folder: pluginDir };
  const resumingFresh = Boolean(
    activeIntent && savedState?.written &&
    savedState.written.tag === expected.tag && savedState.written.sha === expected.sha &&
    savedState.written.digest === meta.data.digest &&
    prior.tag === expected.tag && prior.sha === expected.sha,
  );
  if (resumingFresh) {
    let previous = null;
    if (savedState.previous) {
      try {
        const savedPrior = target(savedState.previous.tag);
        if (savedPrior.sha !== savedState.previous.sha || savedPrior.version !== savedState.previous.version)
          return { ok: false, reason: `saved previous Antigravity release ${savedState.previous.tag} changed; refusing to overwrite or uninstall` };
        previous = savedState.previous;
      } catch (error) {
        return { ok: false, reason: `saved previous Antigravity release unavailable (${error.message}); refusing to overwrite or uninstall` };
      }
    }
    return { ok: true, kind: 'resuming-fresh', previous, current, written: savedState.written, enabled: entries[0].enabled !== false };
  }
  return { ok: true, kind: 'owned', previous: current, current, enabled: entries[0].enabled !== false };
}

// Separate opt-in Antigravity step outside the Claude/Codex multi-place
// transaction, rollback journals and Workbench launch check.
export async function installAntigravity(input, overrides = {}) {
  const options = { home: os.homedir(), env: process.env, removePlaces: [], ...input };
  const host = { processes: processTable, cwdOf, ...overrides };
  const placeDir = agyPlaceDir(options.home);
  const place = { kind: 'agy', place: placeDir };
  const pluginDir = path.join(placeDir, 'plugins', AGY_PLUGIN_NAME);
  const base = fields => ({ kind: 'agy', place: placeDir, code: 1, outcome: 'stopped', expected: null, actual: null, folders: [], verified: false, ...fields });
  const releases = new Map();
  let releaseRepo = null;
  const target = tag => {
    if (!releases.has(tag)) {
      releaseRepo.ensureTag(tag);
      releases.set(tag, release(options.repo, tag, options.env));
    }
    return releases.get(tag);
  };
  let expected = null;
  try {
    if (!options.config) {
      options.home = resolvedLocation(path.resolve(options.home));
      if (options.root) {
        if (!path.isAbsolute(options.root)) throw new Error('absolute --root required');
        options.root = profilePath(options.root);
      } else {
        options.root = workbenchStateRoot(options.home);
      }
    } else {
      if (!path.isAbsolute(options.root ?? '')) throw new Error('absolute --root required');
      options.root = path.resolve(options.root);
    }
    if (options.productsRoot !== undefined && !path.isAbsolute(options.productsRoot))
      throw new Error('absolute --products-root required');
    const products = path.resolve(options.productsRoot ?? path.dirname(options.root));
    if (path.dirname(options.root) !== products) throw new Error('--root must be a product under --products-root');
    releaseRepo = openReleaseRepo(options);
    options.repo = releaseRepo.repo;
    expected = target(options.tag);
    const excluded = (options.removePlaces ?? []).some(dir => resolvedLocation(path.resolve(dir)) === resolvedLocation(placeDir));
    if (excluded) {
      return base({ code: 0, outcome: 'skipped', expected: expected.version, reason: `excluded by --remove-place ${placeDir}` });
    }
    const bin = findAgyBinary(options.env, options.home);
    if (!bin) {
      return base({ code: 0, outcome: 'skipped', expected: expected.version, reason: 'Antigravity CLI (agy) not found; skipping Antigravity step' });
    }
    const installDir = path.join(options.root, 'landing/install');
    const lockFile = path.join(installDir, 'antigravity.lock');
    const stateFile = path.join(installDir, 'antigravity.state.json');
    const persistState = next => {
      atomicJson(stateFile, next);
      if (canonical(readJson(stateFile)) !== canonical(next)) throw new Error('Antigravity state read-back differs');
    };
    return await withLock(lockFile, async () => {
      const savedState = optional(stateFile, null);
      // An intent is valid only while status === 'in-progress'. Any intent on a
      // completed, rolled-back, failed, or unknown state is ignored and never acted on.
      const activeIntent = savedState?.status === 'in-progress' &&
        path.isAbsolute(savedState.place ?? '') &&
        resolvedLocation(savedState.place) === resolvedLocation(placeDir) &&
        savedState.intent?.action === 'install' &&
        typeof savedState.intent.tag === 'string' &&
        typeof savedState.intent.sha === 'string'
        ? savedState.intent : null;
      if (activeIntent && (activeIntent.tag !== expected.tag || activeIntent.sha !== expected.sha)) {
        return base({
          outcome: 'refused', expected: expected.version,
          reason: `unfinished Antigravity installation ${activeIntent.tag} at ${placeDir}; resume ${activeIntent.tag} before installing ${expected.tag}`,
        });
      }
      const dirStat = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
      const entries = agyEntries(place, options.env, options.home, bin).filter(row => row.name === AGY_PLUGIN_NAME);
      const ownership = inspectAgyOwnership(placeDir, pluginDir, dirStat, entries, expected, target, activeIntent, savedState);
      if (!ownership.ok) {
        return base({
          outcome: 'refused',
          expected: expected.version,
          actual: entries.map(row => row.version).join(',') || null,
          folders: dirStat ? [pluginDir] : [],
          reason: ownership.reason,
        });
      }
      checkPackReleaseVerification(options, expected, overrides, {
        ensureTag: releaseRepo.ensureTag,
        requireLocalRecord: Boolean(options.config || !releaseRepo.temporary),
      });
      try {
        checkAgyLogin(bin, place, options.env, options.home, expected);
      } catch (error) {
        return base({
          outcome: 'stopped',
          expected: expected.version,
          actual: ownership.current?.version ?? null,
          folders: ownership.current ? [pluginDir] : [],
          reason: error.message,
        });
      }
      if (options.checkAdmission) {
        return base({
          code: 0,
          outcome: 'admitted',
          expected: expected.version,
          actual: ownership.current?.version ?? null,
          folders: ownership.current ? [pluginDir] : [],
        });
      }
      if (ownership.kind === 'owned' && ownership.current.tag === expected.tag && ownership.current.sha === expected.sha && ownership.enabled) {
        try {
          freshAgy(bin, place, pluginDir, expected, options.env, options.home, ownership.current.digest);
        } catch (error) {
          return base({
            outcome: 'stopped',
            expected: expected.version,
            actual: expected.version,
            folders: [pluginDir],
            reason: error.message,
          });
        }
        recordProductCatalog(products, { home: options.home, env: options.env });
        persistState({
          status: 'completed',
          place: placeDir,
          installed: { tag: expected.tag, version: expected.version, sha: expected.sha, digest: ownership.current.digest },
          completedAt: new Date().toISOString(),
        });
        try {
          await registerAntigravityPackRoot({ root: options.root, home: options.home, expected, pluginDir });
        } catch (error) {
          return base({
            outcome: 'stopped',
            expected: expected.version,
            actual: expected.version,
            folders: [pluginDir],
            reason: error.message,
          });
        }
        return base({ code: 0, outcome: 'installed', expected: expected.version, actual: expected.version, folders: [pluginDir], verified: true });
      }
      const { holders, restart } = agyProcessHolders(host, pluginDir);
      if (holders.some(row => row.state !== 'dead')) {
        return base({
          code: 2,
          outcome: 'waiting',
          expected: expected.version,
          actual: ownership.current?.version ?? null,
          folders: ownership.current ? [pluginDir] : [],
          holders,
          restart,
          reason: 'live Antigravity session may use the installed plugin',
        });
      }
      recordProductCatalog(products, { home: options.home, env: options.env });
      const previous = ownership.previous;
      let wrote = ownership.kind === 'interrupted' || ownership.kind === 'resuming-fresh';
      let written = ownership.kind === 'resuming-fresh' ? ownership.written : null;
      const inProgressState = extra => ({
        status: 'in-progress',
        place: placeDir,
        target: { tag: expected.tag, version: expected.version, sha: expected.sha },
        previous,
        intent: { action: 'install', tag: expected.tag, sha: expected.sha, at: activeIntent?.at ?? new Date().toISOString() },
        ...extra,
      });
      if (ownership.kind !== 'resuming-fresh') {
        persistState(inProgressState({}));
      }
      try {
        if (ownership.kind !== 'resuming-fresh') {
          written = installAndPinAgy(bin, place, pluginDir, expected, options.repo, options.env, options.home, {
            skipInstall: ownership.kind === 'interrupted',
            onWrite: () => { wrote = true; },
          });
          persistState(inProgressState({ written }));
        }
        freshAgy(bin, place, pluginDir, expected, options.env, options.home, written.digest);
        persistState({
          status: 'completed',
          place: placeDir,
          installed: written,
          completedAt: new Date().toISOString(),
        });
      } catch (installError) {
        if (!wrote) {
          persistState({ status: 'failed', place: placeDir, reason: installError.message, failedAt: new Date().toISOString() });
          return base({
            outcome: 'stopped',
            expected: expected.version,
            actual: previous?.version ?? null,
            folders: previous ? [pluginDir] : [],
            reason: installError.message,
          });
        }
        try {
          if (previous) {
            const priorRelease = target(previous.tag);
            if (priorRelease.sha !== previous.sha) throw new Error(`previous release commit changed: ${placeDir}`);
            let restored = null;
            try {
              verifyOwnedAgyCopy(pluginDir, previous);
              const rows = agyEntries(place, options.env, options.home, bin).filter(row => row.name === AGY_PLUGIN_NAME);
              if (rows.length === 1 && rows[0].enabled !== false && rows[0].version === priorRelease.version &&
                  path.isAbsolute(rows[0].path ?? '') && resolvedLocation(rows[0].path) === resolvedLocation(pluginDir)) {
                restored = { tag: previous.tag, version: previous.version, sha: previous.sha, digest: previous.digest };
              }
            } catch { /* Reinstall our previously owned release below. */ }
            if (!restored) {
              if (written) verifyOwnedAgyCopy(pluginDir, written);
              restored = installAndPinAgy(bin, place, pluginDir, priorRelease, options.repo, options.env, options.home);
            }
            freshAgy(bin, place, pluginDir, priorRelease, options.env, options.home, restored.digest);
            persistState({
              status: 'rolled-back',
              place: placeDir,
              restored,
              reason: installError.message,
              rolledBackAt: new Date().toISOString(),
            });
            return base({
              code: 1,
              outcome: 'rolled-back',
              expected: priorRelease.version,
              actual: priorRelease.version,
              folders: [pluginDir],
              verified: true,
              reason: installError.message,
            });
          }
          if (!written) {
            // If agy plugin install failed before creating pluginDir, nothing was left behind.
            const present = Boolean(fs.lstatSync(pluginDir, { throwIfNoEntry: false })) ||
              agyEntries(place, options.env, options.home, bin).some(row => row.name === AGY_PLUGIN_NAME);
            if (!present) {
              persistState({ status: 'rolled-back', place: placeDir, restored: null, reason: installError.message, rolledBackAt: new Date().toISOString() });
              return base({ code: 1, outcome: 'rolled-back', expected: null, actual: null, folders: [], verified: true, reason: installError.message });
            }
            throw new Error(`cannot uninstall Antigravity directory at ${pluginDir} without matching installer metadata`);
          }
          uninstallOwnedAgy(place, pluginDir, written, options.env, options.home, bin);
          persistState({
            status: 'rolled-back',
            place: placeDir,
            restored: null,
            reason: installError.message,
            rolledBackAt: new Date().toISOString(),
          });
          return base({ code: 1, outcome: 'rolled-back', expected: null, actual: null, folders: [], verified: true, reason: installError.message });
        } catch (rollbackError) {
          persistState({
            status: 'rollback-failed',
            place: placeDir,
            target: { tag: expected.tag, sha: expected.sha },
            previous,
            reason: installError.message,
            rollbackError: rollbackError.message,
            failedAt: new Date().toISOString(),
          });
          return base({
            code: 1,
            outcome: 'stopped',
            expected: previous?.version ?? null,
            actual: null,
            folders: fs.existsSync(pluginDir) ? [pluginDir] : [],
            verified: false,
            reason: installError.message,
            rollbackError: rollbackError.message,
          });
        }
      }
      try {
        await registerAntigravityPackRoot({ root: options.root, home: options.home, expected, pluginDir });
      } catch (error) {
        return base({
          outcome: 'stopped',
          expected: expected.version,
          actual: expected.version,
          folders: [pluginDir],
          reason: error.message,
        });
      }
      return base({ code: 0, outcome: 'installed', expected: expected.version, actual: expected.version, folders: [pluginDir], verified: true });
    }, { reclaim: true });
  } catch (error) {
    if (error.waiting) {
      return base({
        code: 2,
        outcome: 'waiting',
        expected: expected?.version ?? null,
        holders: [{ product: null, issue: null, ...(error.pid ? { pid: error.pid } : {}), state: 'unknown', reason: error.message }],
        reason: error.message,
      });
    }
    return base({ expected: expected?.version ?? null, reason: error.message });
  } finally {
    releaseRepo?.cleanup();
  }
}

export async function installPack(input, overrides = {}) {
  const outcomeResult = await installMultiPlace(input, overrides);
  if (input?.antigravity && !input?.checkAdmission) {
    if (outcomeResult.outcome === 'installed') {
      let agy;
      try {
        agy = await installAntigravity(input, overrides);
      } catch (error) {
        agy = {
          kind: 'agy',
          place: agyPlaceDir(input.home ?? os.homedir()),
          code: 1,
          outcome: 'stopped',
          expected: null,
          actual: null,
          folders: [],
          verified: false,
          reason: error.message,
        };
      }
      outcomeResult.antigravity = agy;
      if (agy.outcome === 'installed' && outcomeResult.workbench) {
        const readyRoot = input.root ? path.resolve(input.root) : workbenchStateRoot(input.home ?? os.homedir());
        const readyFile = path.join(readyRoot, 'workbench/ready.json');
        if (fs.existsSync(readyFile)) outcomeResult.workbench = readJson(readyFile);
      }
      if (agy.outcome === 'skipped') {
        outcomeResult.skipped = [...(outcomeResult.skipped ?? []), { kind: 'agy', place: agy.place, reason: agy.reason }];
      }
    } else {
      outcomeResult.antigravity = {
        kind: 'agy',
        place: agyPlaceDir(input.home ?? os.homedir()),
        code: 0,
        outcome: 'skipped',
        expected: null,
        actual: null,
        folders: [],
        verified: false,
        reason: `skipped because Claude/Codex installation ended with ${outcomeResult.outcome}`,
      };
    }
  }
  return outcomeResult;
}

function buildLaunchdJobChecker(checkLaunchdJob, launchctl, uid) {
  if (typeof checkLaunchdJob === 'function') return checkLaunchdJob;
  if (typeof launchctl !== 'function') return null;
  const resolvedUid = uid ?? process.getuid?.() ?? 0;
  return label => {
    const res = launchctl(['print', `gui/${resolvedUid}/${label}`]);
    if (res?.ok || res?.status === 0) return { ok: true, registered: true };
    const combined = `${res?.stdout ?? ''}\n${res?.stderr ?? ''}`;
    if (/Could not find service|service not found/i.test(combined) || res?.status === 113) {
      return { ok: true, registered: false };
    }
    return { ok: false, registered: true, reason: combined.trim() || `launchctl exit ${res?.status}` };
  };
}

// Shared by both direct installPack and --detach (startDetachedInstall):
// opens a new operation or closes/rolls back a provably dead collecting operation by U2 rules.
function openOperationOrCloseDeadCollection(realRoot, payload, {
  home = os.homedir(),
  profiles = [],
  bootUuid = null,
  readClock = null,
  checkAlive = true,
  isPidAlive = undefined,
  isLockTreeDead = lockTreeDead,
  checkLaunchdJob = null,
  launchctl = null,
  uid = undefined,
} = {}) {
  for (let opAttempt = 0; opAttempt < 2; opAttempt++) {
    try {
      const opened = createOperation(realRoot, payload);
      return { blocked: false, opened };
    } catch (opErr) {
      if (opErr.code !== 'EOPOPEN') throw opErr;
      if (opAttempt === 0 && opErr.operation?.phase === 'collecting' && !opErr.operation?.collected) {
        const deadStatus = isOperationDeadReadOnly(realRoot, {
          isLockTreeDead,
          currentBootUuid: bootUuid,
          uid,
          checkLaunchdJob: buildLaunchdJobChecker(checkLaunchdJob, launchctl, uid),
        });
        if (deadStatus.dead) {
          const evalRes = evaluateDeadAgentCollection({
            root: realRoot,
            op: opErr.operation,
            home,
            profiles,
            readClock,
            checkAlive,
            ...(isPidAlive ? { isPidAlive } : {}),
          });
          if (evalRes.action === 'collected' || evalRes.action === 'rollback') {
            continue;
          }
          if (evalRes.action === 'wait') {
            return {
              blocked: true,
              response: {
                code: 2,
                outcome: 'waiting',
                openOperationId: opErr.operationId,
                remainingSeconds: evalRes.remainingSeconds,
                pendingSessions: evalRes.pendingSessions,
                reason: evalRes.reason,
              },
            };
          }
          return {
            blocked: true,
            response: {
              code: 1,
              outcome: 'stopped',
              openOperationId: opErr.operationId,
              reason: evalRes.reason,
            },
          };
        }
      }
      return {
        blocked: true,
        response: {
          code: 1,
          outcome: 'stopped',
          openOperationId: opErr.operationId,
          reason: opErr.message,
        },
      };
    }
  }
  return {
    blocked: true,
    response: { code: 1, outcome: 'stopped', reason: 'не удалось открыть операцию' },
  };
}

export function startDetachedInstall(argv, {
  root,
  productsRoot = null,
  tag = null,
  version = null,
  sha = null,
  profiles = [],
  codexOutsideWorkbench = false,
  codexIncompatibleWithPrior = false,
  env = process.env,
  scriptPath = fileURLToPath(import.meta.url),
  readClock = null,
  checkAlive = true,
  isPidAlive = undefined,
  isLockTreeDead = lockTreeDead,
  checkLaunchdJob = null,
  launchctl = null,
  uid = undefined,
} = {}) {
  const realRoot = resolvedLocation(path.resolve(root));
  const resolvedHome = env.HOME || os.homedir();
  const bootSample = readMonotonicClock({ readClock });
  const bootUuid = bootSample.ok ? bootSample.reading.bootUuid : currentBootUuid();
  const openRes = openOperationOrCloseDeadCollection(realRoot, {
    tag,
    version,
    sha,
    mode: 'work',
    productsRoot: productsRoot ? path.resolve(productsRoot) : path.dirname(realRoot),
    profiles,
    bootUuid,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: process.pid },
    currentBootUuid: bootUuid,
    home: resolvedHome,
    ...(isPidAlive ? { isPidAlive } : {}),
  }, {
    home: resolvedHome,
    profiles: Array.isArray(profiles) ? profiles.filter(p => p && typeof p === 'object' && p.name && p.dir) : [],
    bootUuid,
    readClock,
    checkAlive,
    isPidAlive,
    isLockTreeDead,
    checkLaunchdJob,
    launchctl,
    uid,
  });
  if (openRes.blocked) {
    return { started: false, ...openRes.response };
  }
  const opened = openRes.opened;
  const op = opened.operation;
  if (!opened.resumedIncompleteRollback && (codexOutsideWorkbench || codexIncompatibleWithPrior)) {
    try {
      updateOperation(realRoot, op.id, draft => {
        if (codexOutsideWorkbench) draft.codexOutsideWorkbench = true;
        if (codexIncompatibleWithPrior) draft.codexIncompatibleWithPrior = true;
      });
    } catch { /* ignore */ }
  }
  const childArgs = [
    scriptPath,
    ...argv.filter(arg => arg !== '--detach'),
    '--operation-id',
    op.id,
  ];
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    env: { ...env, MONO_PACK_INSTALL_PARENT: String(process.pid) },
    stdio: 'ignore',
  });
  child.on('error', () => {});
  const childPid = child.pid;
  child.unref();
  if (Number.isSafeInteger(childPid) && childPid > 0) {
    try {
      const cur = readOperation(realRoot);
      if (cur?.id === op.id && cur.open) {
        updateOperation(realRoot, op.id, draft => {
          draft.installer = { pid: childPid, procStart: processStart(childPid), processGroup: childPid };
        });
      }
    } catch { /* child already settled and archived */ }
  }
  return {
    code: 0,
    started: true,
    outcome: 'started',
    operationId: op.id,
    resumedIncompleteRollback: opened.resumedIncompleteRollback,
    pid: childPid,
  };
}

// Lock recovery must not mistake the still-running caller's process group for
// installer descendants. The public CLI always waits on its own isolated group.
async function isolated(argv) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve(process.argv[1]), ...argv], {
      detached: true,
      env: {
        ...process.env,
        MONO_PACK_INSTALL_PARENT: String(process.pid),
        MONO_PACK_INSTALL_PARENT_START: String(processStart(process.pid) ?? ''),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    const forward = signal => { if (Number.isSafeInteger(child.pid) && child.pid > 0) { try { process.kill(-child.pid, signal); } catch { /* child already stopped */ } } };
    const interrupt = () => forward('SIGINT'), terminate = () => forward('SIGTERM');
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    child.on('error', error => resolve({ code: 1, outcome: 'stopped', reason: error.message, places: [], holders: [], restart: [], localCopies: [] }));
    child.on('close', (code, signal) => {
      process.off('SIGINT', interrupt); process.off('SIGTERM', terminate);
      try {
        const result = JSON.parse(output);
        if (signal || code !== result.code) throw new Error('incomplete installer result');
        resolve(result);
      } catch { resolve({ code: 1, outcome: 'stopped', reason: `installer interrupted (${signal ?? code}); open operation remains recorded for recovery by the agent or next Deploy`, places: [], holders: [], restart: [], localCopies: [] }); }
    });
  });
}

if (isMain(import.meta.url) && !process.argv.includes('--help') && !process.argv.includes('--detach') && !process.argv.includes('--operation-status') && !process.argv.includes('--operation-id') && !process.argv.includes('--adopted-lock-id') && Number(process.env.MONO_PACK_INSTALL_PARENT) !== process.ppid) {
  const result = await isolated(process.argv.slice(2)); console.log(JSON.stringify(result)); process.exitCode = result.code;
} else if (isMain(import.meta.url)) {
  const args = process.argv.slice(2), options = { profiles: [], removePlaces: [], watcherConfigs: {} };
  try {
    if (args.includes('--help')) console.log('pack-install.mjs [--root STATE] [--repo CHECKOUT | --source URL_OR_DIR] --tag v<VERSION> [--config FILE] [--issue KEY] [--ship-certificate FILE] [--check-admission] [--detach] [--operation-id ID] [--operation-status ID] [--adopted-lock-id ID] [--mode rollback] [--codex-outside-workbench] [--codex-incompatible-with-prior] [--profile DIR] [--remove-place DIR] [--products-root DIR] [--watcher-config ROOT=FILE] [--breaking] [--wave] [--antigravity] [--antigravity-only]');
    else {
      for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (flag === '--breaking' || flag === '--wave' || flag === '--check-admission' || flag === '--antigravity' || flag === '--antigravity-only' || flag === '--detach' || flag === '--codex-outside-workbench' || flag === '--codex-incompatible-with-prior') {
          options[flag === '--check-admission' ? 'checkAdmission'
            : flag === '--antigravity-only' ? 'antigravityOnly'
              : flag === '--codex-outside-workbench' ? 'codexOutsideWorkbench'
                : flag === '--codex-incompatible-with-prior' ? 'codexIncompatibleWithPrior'
                  : flag.slice(2)] = true; continue;
        }
        if (!['--root', '--repo', '--source', '--tag', '--config', '--issue', '--ship-certificate', '--operation-id', '--operation-status', '--adopted-lock-id', '--agent-pid', '--agent-start', '--agent-group', '--return-lock-id', '--mode', '--profile', '--remove-place', '--products-root', '--watcher-config'].includes(flag) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`invalid argument ${flag}`);
        const value = args[++i];
        if (flag === '--profile') options.profiles.push(value);
        else if (flag === '--remove-place') options.removePlaces.push(value);
        else if (flag === '--watcher-config') {
          const separator = value.indexOf('='), root = value.slice(0, separator), config = value.slice(separator + 1);
          if (separator < 0 || !path.isAbsolute(root) || !path.isAbsolute(config)) throw new Error('--watcher-config requires absolute ROOT=FILE');
          options.watcherConfigs[path.resolve(root)] = config;
        }
        else options[{
          '--products-root': 'productsRoot',
          '--ship-certificate': 'shipCertificate',
          '--operation-id': 'operationId',
          '--operation-status': 'operationStatus',
          '--adopted-lock-id': 'adoptedLockId',
          '--agent-pid': 'agentPid',
          '--agent-start': 'agentStart',
          '--agent-group': 'agentGroup',
          '--return-lock-id': 'returnLockId',
        }[flag] ?? flag.slice(2)] = value;
      }
      if (options.operationStatus) {
        const opRoot = options.root ? path.resolve(options.root) : workbenchStateRoot(os.homedir());
        const op = readOperationById(opRoot, options.operationStatus);
        if (!op) {
          console.log(JSON.stringify({ code: 1, found: false, outcome: 'stopped', reason: 'операция не найдена: ' + options.operationStatus }));
          process.exitCode = 1;
        } else {
          console.log(JSON.stringify({
            code: 0,
            found: true,
            operationId: op.id,
            open: op.open,
            phase: op.phase,
            outcome: op.outcome,
            readyAt: op.readyAt,
            collected: op.collected,
            places: op.places ?? [],
            ...(op.workbench ? { workbench: op.workbench } : {}),
            ...(op.codexOutsideWorkbench ? { codexOutsideWorkbench: true } : {}),
            ...(op.codexDeferred !== undefined ? { codexDeferred: op.codexDeferred } : {}),
            ...(op.codexStatus ? { codexStatus: op.codexStatus } : {}),
            ...(op.codexDeferredReason ? { codexDeferredReason: op.codexDeferredReason } : {}),
            holders: op.holders ?? [],
            reason: op.reason ?? null,
          }));
        }
      } else if (options.detach) {
        const opRoot = options.root ? path.resolve(options.root) : workbenchStateRoot(os.homedir());
        const started = startDetachedInstall(args, {
          root: opRoot,
          productsRoot: options.productsRoot ?? null,
          tag: options.tag ?? null,
          profiles: options.profiles,
          codexOutsideWorkbench: Boolean(options.codexOutsideWorkbench || process.env.MONO_WB_CODEX_OUTSIDE === '1'),
          codexIncompatibleWithPrior: Boolean(options.codexIncompatibleWithPrior),
        });
        console.log(JSON.stringify(started));
        process.exitCode = started.code;
      } else {
        if (process.platform === 'darwin' && process.env.MONO_DISABLE_TEMP_AGENT !== '1' && !options.adoptedLockId) {
          options.useTemporaryAgent = true;
        }
        const result = options.antigravityOnly ? await installAntigravity(options) : await installPack(options); console.log(JSON.stringify(result)); process.exitCode = result.code;
      }
    }
  } catch (error) {
    if (options.operationId) {
      try {
        const opRoot = options.root ? path.resolve(options.root) : workbenchStateRoot(os.homedir());
        const cur = readOperation(opRoot);
        if (cur?.id === options.operationId && cur.open && !cur.startedReplacement && !cur.rollbackIntent) {
          closeOperation(opRoot, options.operationId, { outcome: 'not-installed', exitKind: 'stopped', reason: error.message, removeActiveFile: true });
        }
      } catch { /* best effort */ }
    }
    console.log(JSON.stringify({ code: 1, outcome: 'stopped', reason: error.message, places: [], holders: [], restart: [], localCopies: [] }));
    process.exitCode = 1;
  }
}
