#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, releaseGit, codexProof, codexEntries, hasCodexMarketplace, verifyClaudeMarketplace, inspectCodexLocalState, AGY_PLUGIN_NAME, AGY_INSTALL_METADATA, agyPlaceDir, agyHomeFor, agyEnv, detectInstalledAgents, findAgyBinary, agyTreeDigest, readAgyMetadata, agyProof, agyEntries, stageRelease } from './pack-catalog.mjs';
import { readReleaseTree, verifyTree } from './pack-tree.mjs';
import { currentName, installerFolder, linkShortName, monoHome, productFolder, restoreOldNames, samePath, settleMonoHome } from './mono-home.mjs';
export { verifyTree };
import { readProductCatalogs, recordProductCatalog } from './decision-storage.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicJson, canonical, currentBootUuid, mkdtempNoIndex, readJson, requireWorkingGit, sanitizeUrlCredentials, withLock, withLockSync, lockTreeDead, reclaimLock, processTable, processStart, processGroupOf, isMain, isSameOrAncestorPath, resolvedLocation, withWorkingGitPath } from './runtime.mjs';
import { isBenchRoot, inspectBenchRoot, isProcessStillLive, watcherScriptIndex, updateBlockers, verifyQuiescence, readSystemArgv } from './verify-pack-state.mjs';
import { verify as verifyDrain, close as closeDrain } from './orchestrator/landing-drain.mjs';
import { isLiveRegisteredWorker, readRegistrySafe } from './legacy-workers.mjs';
import { hostGroupState, hostRunsInProgress } from './host-verification.mjs';
import { configFile, readConfigFile, readGateConfig, settingsFile, settingsLockFile, SETTINGS_LOCK_OPTIONS } from './settings.mjs';
import { qaBeforeMerge, qaRecipeSource } from './qa-recipe.mjs';
import { requireQaPassed, testerMode } from './qa-gate.mjs';
const QA_HEAD = /^[a-f0-9]{40}$/;
const QA_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
import { profilePath, readyProfiles } from './workbench-profiles.mjs';
import { checkWatcher } from './workbench-products.mjs';
import { installBindings, workbenchLocation, beginWorkbench, publishWorkbench, restoreWorkbench, retireWorkbenchPlaces, verifyRestoredWorkbench, checkInstallPaths, registerAntigravityPackRoot, finalizeWorkbenchPublication, stripTestE2eProducts, countWorkbenchAgentFiles, archiveLegacyAgentFiles } from './workbench-install.mjs';
import { claudeReadyDigest, neutralizeLegacyCompactionHook, readRegularFile, removeLegacyU3Hooks, setPublicationCodexDeferred } from './workbench-publication.mjs';
import { classifyRollbackPlaceState, closeOperation, computePlaceSnapshotSha256, createOperation, isOperationProcessDead, nextRollbackPublicationNumber, preserveRollbackOrigin, readMonotonicClock, readOperation, readOperationById, recordRollbackIntent, updateOperation } from './workbench-operation.mjs';
import {
  agentLogPath,
  appendAgentLog,
  cleanupLeftoverAgents,
  cleanupSelfOneShotLaunchAgent,
  createRedactedStderrCollector,
} from './workbench-agent.mjs';
import { currentPointerPath, defaultReleasesRoot, publishSideBySideRelease, readCurrentRelease, removeReleasePointer, rollbackRelease as rollbackSideBySideRelease, withPointerLock } from './pack-releases.mjs';
import { bindingsRootDir, codexEntryDir, installCodexStableEntry, isVerifiedCodexEntryDir } from './codex-entry.mjs';
import {
  agyEntryDir,
  claudeEntryDir,
  installAgyStableEntry,
  installClaudeStableEntry,
  isVerifiedHostEntryDir,
} from './host-entry.mjs';
import {
  assertSameGeneration,
  computeExpectedPlacesSha,
  finishPostDecisionFinalization,
  recordOperationDecision,
  sanitizeHolder,
  verifyBeforeDecision,
} from './workbench-holders.mjs';
import { parseGithubRepo, readAndValidateReleaseRecord, readCommitVerificationStatus, releaseVerificationRequired } from './pack-release.mjs';

const plugin = 'mono@mono-marketplace', marketplace = 'mono-marketplace';
const DEFAULT_PACK_SOURCE = 'https://github.com/darkdepot/mono.git';
const GITHUB_REMOTE_RE = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/;
const optional = (file, fallback) => fs.existsSync(file) ? readJson(file) : fallback;
const registryFile = place => path.join(place.place, 'plugins/installed_plugins.json');
const claudeEntries = place => optional(registryFile(place), { plugins: {} }).plugins?.[plugin] ?? [];
const inside = (file, dir) => file === dir || file?.startsWith(dir + path.sep);
const installerRoot = fileURLToPath(new URL('../', import.meta.url));
const workbenchStateRoot = home => installerFolder(resolvedLocation(path.resolve(home)));

export function buildGitFetchEnv(fetchSource, env = process.env) {
  const fetchEnv = {
    ...Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
  const runtimeToken = env?.GH_TOKEN || env?.GITHUB_TOKEN;
  if (runtimeToken && typeof fetchSource === 'string' && /^https:\/\/github\.com\//i.test(fetchSource)) {
    fetchEnv.GIT_CONFIG_COUNT = '1';
    fetchEnv.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader';
    fetchEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${runtimeToken}`).toString('base64')}`;
  }
  return fetchEnv;
}

function openReleaseRepo(options) {
  const configuredSource = options.source ?? options.env?.MONO_PACK_SOURCE ?? null;
  const tagPresentInRepo = (repoDir, tag) => {
    try {
      releaseGit(repoDir, options.env)('rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  const fetchTagInto = (repoDir, sourceUrl, tag) => {
    if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag ?? '')) throw new Error('release tag v<VERSION> required');
    if (tagPresentInRepo(repoDir, tag)) return;
    if (typeof sourceUrl !== 'string' || /[\0\r\n]/u.test(sourceUrl) || (!GITHUB_REMOTE_RE.test(sourceUrl) && !path.isAbsolute(sourceUrl))) {
      throw new Error('invalid --source: expected GitHub URL or absolute path');
    }
    const fetchSource = path.isAbsolute(sourceUrl) ? pathToFileURL(path.resolve(sourceUrl)).href : sourceUrl;
    const fetchEnv = buildGitFetchEnv(fetchSource, options.env);
    run(requireWorkingGit(fetchEnv), ['-C', repoDir, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'advice.graftFileDeprecated=false',
      'fetch', '--depth=1', '--no-tags', fetchSource, `refs/tags/${tag}:refs/tags/${tag}`], { env: fetchEnv });
  };
  if (options.repo) {
    if (!path.isAbsolute(options.repo)) throw new Error('absolute --repo required');
    const resolvedRepo = path.resolve(options.repo);
    const fetched = new Set();
    const ensureTag = tag => {
      if (fetched.has(tag)) return;
      if (options.mode === 'rollback' && configuredSource && !tagPresentInRepo(resolvedRepo, tag)) {
        fetchTagInto(resolvedRepo, configuredSource, tag);
      }
      fetched.add(tag);
    };
    return { repo: resolvedRepo, temporary: false, source: configuredSource, ensureTag, cleanup: () => {} };
  }
  if (options.config && !configuredSource) throw new Error('absolute --repo required');
  const source = configuredSource ?? DEFAULT_PACK_SOURCE;
  if (typeof source !== 'string' || /[\0\r\n]/u.test(source) || (!GITHUB_REMOTE_RE.test(source) && !path.isAbsolute(source)))
    throw new Error('invalid --source: expected GitHub URL or absolute path');
  const repo = fs.realpathSync(mkdtempNoIndex(os.tmpdir(), 'mono-pack-repo-'));
  try {
    const git = releaseGit(repo, options.env);
    git('init', '--bare', '-q');
    if (GITHUB_REMOTE_RE.test(source)) git('remote', 'add', 'origin', sanitizeUrlCredentials(source, options.env) ?? source);
  } catch (error) {
    fs.rmSync(repo, { recursive: true, force: true });
    throw error;
  }
  const fetched = new Set();
  const ensureTag = tag => {
    if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag ?? '')) throw new Error('release tag v<VERSION> required');
    if (fetched.has(tag)) return;
    fetchTagInto(repo, source, tag);
    fetched.add(tag);
  };
  return { repo, temporary: true, source, ensureTag, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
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

function checkPackReleaseVerification(options, expected, overrides = {}, { ensureTag = () => {}, requireLocalRecord = true, verifiedCache = null } = {}) {
  const cacheKey = `${expected.tag}:${expected.sha}:${requireLocalRecord ? 'local' : 'remote'}`;
  if (verifiedCache?.has(cacheKey)) return;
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
  if (!req.required) {
    verifiedCache?.add(cacheKey);
    return;
  }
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
  verifiedCache?.add(cacheKey);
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
      verifiedCache: journal.verifiedCache ?? null,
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
  return underSettings(() => {
    const config = readGateConfig(options.config), recipeSource = connected(config);
    if (recipeSource && testerMode(config, { root: options.root, issue: record.issue, head: record.head }) === 'gate') {
      const git = releaseGit(options.repo, options.env), checkout = fs.realpathSync(options.repo);
      if (fs.realpathSync(installerRoot) !== checkout || git('rev-parse', 'HEAD') !== expected.sha)
        throw new Error(`запустите установщик из проверенной копии ${expected.tag} в --repo`);
      verifyTree(checkout, expected, 'git', settingsLock && fs.realpathSync(settingsLock));
      const admission = record.qaAdmission;
      requireQaPassed({
        root: options.root, config, issue: record.issue, head: record.head, allowLegacy: true,
        ...(admission?.qa !== undefined ? { qa: admission.qa } : {}),
      });
    }
    return guardedAction();
  });
}

function installedEntries(place, env) {
  if (place.kind === 'claude') return claudeEntries(place).filter(row => !row.projectPath);
  if (place.kind === 'agy') return agyEntries(place, env).filter(row => row.name === AGY_PLUGIN_NAME).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.path, ...agyProof(row.path),
  }));
  return codexEntries(place, env, { marketplace }).filter(row => row.pluginId === plugin).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.source?.path, ...codexProof(row.source?.path),
  }));
}

export function codexInstalledFromEntries(entries) {
  return entries.filter(row => row.pluginId === plugin).map(row => {
    const { revision, enabled, tag, source, digest, ...pub } = {
      version: row.version, enabled: row.enabled, installPath: row.source?.path, ...codexProof(row.source?.path),
    };
    return pub;
  });
}

// The settings reader consumes the public inventory, without recovery metadata.
export function installed(place, env) {
  const entries = installedEntries(place, env);
  return place.kind === 'claude' ? entries : entries.map(({ revision, enabled, tag, source, digest, ...row }) => row);
}
function versionContext(place, expected, actual) {
  return `${place.place}: expected ${expected.version}, found ${actual || 'unknown'}`;
}
function inspect(place, expected, { env }, pins = true) {
  let entries = [];
  try {
    entries = installedEntries(place, env);
    if (!entries.length) throw new Error('plugin not installed');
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
function put(place, expected, env, original, pinHooks) {
  env = { ...env, CLAUDE_CONFIG_DIR: place.place };
  // Register clean profiles before the dual-file pin; registration never installs.
  if (!fs.existsSync(path.join(place.place, 'plugins/known_marketplaces.json'))) run('claude', ['plugin', 'marketplace', 'add', 'darkdepot/mono'], { env });
  pinClaude(place, expected.tag, env, original, pinHooks);
  run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
  const user = installed(place, env).length ? 'update' : 'install';
  run('claude', ['plugin', user, plugin, ...(place.workbenchProject ? ['--scope', 'user'] : [])], { env });
  if (!place.workbenchProject) return;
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
// The Claude profiles of this home that carry a plugin registry (~/.claude, ~/.claude-*).
export function claudeProfiles(home) {
  return fs.readdirSync(home).filter(name => name.startsWith('.claude')).map(name => path.join(home, name)).filter(dir => fs.existsSync(path.join(dir, 'plugins/installed_plugins.json')));
}
// Project copies of the plugin: a local mono@mono-dev or a project-scoped install, in Claude profiles and Codex homes.
export function pluginCopies(claudeDirs, codexPlaces, env, { codexCache = null, checkAbsentDev = true, timeoutMs, retries } = {}) {
  const copies = [];
  for (const dir of [...new Set(claudeDirs)]) {
    const entries = optional(registryFile({ place: dir }), { plugins: {} }).plugins ?? {};
    for (const [id, rows] of Object.entries(entries)) for (const row of rows) if (id === 'mono@mono-dev' || id === plugin && row.projectPath) copies.push({ place: dir, plugin: id, ...row });
  }
  const listOpts = { ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(retries !== undefined ? { retries } : {}) };
  for (const place of codexPlaces) {
    const cached = codexCache?.get(place.place) ?? null;
    const marketEntries = cached ? cached.entries : codexEntries(place, env, { marketplace, ...listOpts });
    for (const row of marketEntries)
      if (row.pluginId === plugin && row.projectPath) copies.push({ place: place.place, plugin: row.pluginId, ...row });
    if (cached && !cached.scoped) {
      for (const row of marketEntries)
        if (row.pluginId === 'mono@mono-dev') copies.push({ place: place.place, plugin: row.pluginId, ...row });
    } else if (checkAbsentDev || hasCodexMarketplace(place, 'mono-dev')) {
      for (const row of codexEntries(place, env, { marketplace: 'mono-dev', ...listOpts }))
        if (row.pluginId === 'mono@mono-dev') copies.push({ place: place.place, plugin: row.pluginId, ...row });
    }
  }
  return copies;
}
// A fresh session is a model call; 0.75.0 ran it under a 360 s limit, keep that margin.
const FRESH_TIMEOUT = 360_000;
function hasActiveSideBySidePointer(home, releasesRoot = null) {
  try {
    const ptr = releasesRoot
      ? currentPointerPath(path.resolve(releasesRoot))
      : currentPointerPath(defaultReleasesRoot(home ?? os.homedir()));
    return Boolean(fs.lstatSync(ptr, { throwIfNoEntry: false })?.isFile());
  } catch { return false; }
}
export function shouldSkipFreshCalls(options = {}) {
  if (options.skipFresh === true) return true;
  if (options.skipFresh === false) return false;
  return Boolean(options.sideBySide === true || hasActiveSideBySidePointer(options.home, options.releasesRoot));
}
function fresh(place, verified, env, cwd, home, { skipFresh = false } = {}) {
  if (skipFresh) return;
  // The standard profile keeps its login only when Claude finds ~/.claude by default.
  const claudeEnv = { ...env, CLAUDE_CONFIG_DIR: place.place };
  if (resolvedLocation(place.place) === resolvedLocation(path.join(home, '.claude'))) delete claudeEnv.CLAUDE_CONFIG_DIR;
  // A short prompt: a large profile overflows the context of a search task. The init event lists what loaded.
  const rows = run('claude', ['-p', 'Reply with the single word OK. Do not use tools.', '--output-format', 'stream-json', '--verbose',
    '--strict-mcp-config', '--tools', 'Read', '--permission-mode', 'dontAsk'], { cwd, env: claudeEnv, timeout: FRESH_TIMEOUT })
    .trim().split('\n').map(line => JSON.parse(line));
  const init = rows.filter(row => row.type === 'system' && row.subtype === 'init'), reply = rows.filter(row => row.type === 'result');
  const mono = init[0]?.plugins?.filter(row => row.name === 'mono') ?? [];
  const probeSkill = mono[0] && fs.statSync(path.join(mono[0].path, 'skills/delivery/SKILL.md'), { throwIfNoEntry: false })?.isFile()
    ? 'delivery' : 'ship';
  if (init.length !== 1 || mono.length !== 1 || mono[0].source !== plugin || !verified.folders.includes(mono[0].path) ||
      !init[0].skills?.includes(`mono:${probeSkill}`) || reply.length !== 1 || reply[0].is_error !== false ||
      !fs.statSync(path.join(mono[0].path, `skills/${probeSkill}/SKILL.md`), { throwIfNoEntry: false })?.isFile())
    throw new Error(`fresh session did not load mono:${probeSkill} from the verified folder at ${place.place}`);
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
      env: withWorkingGitPath(claudeEnv),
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
    } catch (error) {
      if (!(host.isLive ? host.isLive(row) : isProcessStillLive(row))) return [];
      throw Object.assign(new Error(`process cwd unavailable: ${row.pid}: ${error.message}`), { waiting: true, pid: row.pid });
    }
    return [{ pid: row.pid, command, cwd, startedAt: row.procStartEpoch, argv: row.command }];
  });
}
export function refreshInstalledEntrypoints({
  home = os.homedir(),
  env = process.env,
  places = [],
  claudeProfiles = [],
  codexHomes = [],
  includeAgy = false,
  excludePlaces = [],
} = {}) {
  const resolvedHome = path.resolve(home ?? os.homedir());
  const canon = dir => { const abs = path.resolve(dir); try { return resolvedLocation(abs); } catch { return abs; } };
  const excluded = new Set((excludePlaces ?? []).filter(d => typeof d === 'string' && d.trim()).flatMap(d => [path.resolve(d), canon(d)]));
  const pick = dirs => {
    const seen = new Set();
    return dirs.filter(d => typeof d === 'string' && d.trim()).map(d => path.resolve(d)).filter(abs => {
      const key = canon(abs);
      if (excluded.has(abs) || excluded.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const targets = [
    ...pick([...codexHomes, ...places.filter(p => p?.kind === 'codex').map(p => p.place)]).map(place => ({
      host: 'codex', place, entryDir: codexEntryDir(place),
      verify: dir => isVerifiedCodexEntryDir(dir),
      install: () => installCodexStableEntry({ home: resolvedHome, codexHome: place, env, updateEntrypoint: false }),
    })),
    ...pick([...claudeProfiles, ...places.filter(p => p?.kind === 'claude').map(p => p.place)]).map(place => ({
      host: 'claude', place, entryDir: claudeEntryDir(place),
      verify: dir => isVerifiedHostEntryDir(dir, 'claude'),
      install: () => installClaudeStableEntry({ home: resolvedHome, profileDir: place, env, updateEntrypoint: false }),
    })),
    ...(includeAgy ? pick([agyPlaceDir(resolvedHome)]).map(place => ({
      host: 'agy', place, entryDir: agyEntryDir(resolvedHome),
      verify: dir => isVerifiedHostEntryDir(dir, 'agy'),
      install: () => installAgyStableEntry({ home: resolvedHome, updateEntrypoint: false }),
    })) : []),
  ];
  const refreshed = [];
  const warnings = [];
  for (const { host, place, entryDir, verify, install } of targets) {
    try {
      if (!verify(entryDir)) continue;
      const res = install();
      if (res?.outcome === 'updated') refreshed.push({ host, place, entryDir, entryVersion: res.entryVersion });
    } catch (error) {
      warnings.push({ host, place, entryDir, reason: error?.message ?? String(error) });
    }
  }
  return { refreshed, warnings };
}

function publishToReleaseStore(options, expectedRelease, entryTargets = {}) {
  if (options?.disableReleaseStore === true) return null;
  if (!options?.repo || !expectedRelease?.tag || !expectedRelease?.sha) return null;
  const releasesRoot = options.releasesRoot
    ? path.resolve(options.releasesRoot)
    : defaultReleasesRoot(options.home ?? os.homedir());
  // The Antigravity step of a combined install reuses the pointer its Claude/Codex part has just published.
  const reused = options.releaseStore?.commit === expectedRelease.sha ? options.releaseStore : null;
  const published = reused ? null : publishSideBySideRelease({
    repo: options.repo,
    tag: expectedRelease.tag,
    commit: expectedRelease.sha,
    releasesRoot,
    env: options.env ?? process.env,
  });
  const entryRefresh = refreshInstalledEntrypoints({
    home: options.home ?? os.homedir(),
    env: options.env ?? process.env,
    excludePlaces: options.removePlaces ?? [],
    ...entryTargets,
  });
  const { entrypointWarnings, ...store } = reused ?? {
    releasesRoot: resolvedLocation(releasesRoot),
    pointerPath: currentPointerPath(releasesRoot),
    releaseDir: published.releaseDir,
    tag: published.manifest.tag,
    version: published.manifest.version,
    commit: published.manifest.commit,
    sequence: published.current?.sequence ?? published.operationSequence,
    superseded: Boolean(published.superseded),
    alreadyStaged: Boolean(published.alreadyStaged),
  };
  return {
    ...store,
    ...(entryRefresh.warnings.length ? { entrypointWarnings: entryRefresh.warnings } : {}),
  };
}

// A started task keeps reading its pack folder: a registered worker, or a Codex chat that is not archived.
function taskUsingCodexCache(place, cache, options) {
  // `mono` may be a link to a folder outside the marketplace section, so it is checked on its own.
  const folders = [path.join(cache, 'mono'), cache];
  const blocker = folders.flatMap(folder => updateBlockers(folder, options.productsRoot ?? path.dirname(options.root)).blockers)[0];
  if (blocker) return blocker.issue;
  const bindings = bindingsRootDir(options.home), sessions = path.join(place, 'sessions');
  if (!fs.existsSync(bindings) || !fs.existsSync(sessions)) return null;
  const chats = fs.readdirSync(sessions, { recursive: true });
  // mono-entry writes host and sessionId at the top level, the release store inside `key`.
  return fs.readdirSync(bindings).filter(name => name.endsWith('.json')).map(name => readJson(path.join(bindings, name)))
    .map(row => ({ ...(row?.key ?? row), packRoot: row?.packRoot }))
    .find(row => row.host === 'codex' && path.isAbsolute(row.packRoot ?? '') &&
      folders.some(folder => isSameOrAncestorPath(folder, row.packRoot)) &&
      chats.some(file => file.endsWith(`-${row.sessionId}.jsonl`)))?.sessionId ?? null;
}

// The exact name as a config.toml header or key, not a longer name, a value or a comment.
const oldPluginInToml = new RegExp(`^(?:[^#\\n]*[[.{,])?\\s*["']?(?:mono@)?${marketplace}["']?\\s*[\\].=]`, 'm');

// Runs only after mono-entry and current.json serve the release. Returns the reason the plugin stays, or null;
// never fails the update, and the next one tries again.
export function removeOldCodexPlugin(place, options) {
  try {
    const cache = path.join(place, 'plugins/cache', marketplace), config = path.join(place, 'config.toml');
    const toml = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
    // Behind a link the section may belong to another marketplace, and Codex would remove its plugin.
    const ownSection = !fs.existsSync(cache) || resolvedLocation(cache) === path.join(resolvedLocation(place), 'plugins/cache', marketplace);
    if (!ownSection) return null;
    const registered = [path.join(cache, 'mono'), path.join(place, '.tmp/marketplaces', marketplace)].some(dir => fs.existsSync(dir)) || oldPluginInToml.test(toml);
    // Codex leaves its interrupted `plugin-install-*` copies of Mono here and never removes them.
    const leftovers = fs.existsSync(cache) ? fs.readdirSync(cache).filter(name => name.startsWith('plugin-install-')) : [];
    if (!registered && !leftovers.length) return null;
    // `codex plugin remove` (0.179.0) turns an inline table into a header that Codex itself cannot read.
    if (registered && /^\s*(["']?)plugins\1\s*=\s*\{/m.test(toml))
      return `старый плагин Mono в Codex оставлен: список плагинов в config.toml записан как plugins = {…}, и Codex портит его при удалении; перепишите его разделами [plugins."имя"] без ${plugin}, остальное удалит следующее обновление`;
    const task = taskUsingCodexCache(place, cache, options);
    if (task) return `старый плагин Mono в Codex оставлен до следующего обновления: его использует задача ${task}`;
    if (registered) {
      const env = { ...options.env, CODEX_HOME: place };
      run('codex', ['plugin', 'remove', plugin], { env });
      try { run('codex', ['plugin', 'marketplace', 'remove', marketplace], { env }); }
      catch (error) { if (!/is not configured or installed/.test(error.stderr ?? '')) throw error; }
    }
    for (const name of leftovers) fs.rmSync(path.join(cache, name), { recursive: true, force: true });
    return null;
  } catch (error) {
    return `старый плагин Mono в Codex не удалён, повтор при следующем обновлении: ${String(error.stderr || error.message).trim().split('\n')[0]}`;
  }
}

function installCodexViaReleaseStore(codexPlaces, { options, expected, releaseStore }) {
  const updated = [];
  for (const cp of codexPlaces) {
    const entry = installCodexStableEntry({
      home: options.home,
      codexHome: cp.place,
      env: options.env,
      updateEntrypoint: false,
    });
    if (!entry?.ok) {
      throw new Error(entry?.reason ?? `не удалось установить точку входа Codex в ${cp.place}`);
    }
    const ptr = readCurrentRelease(releaseStore.releasesRoot, { verify: false });
    if (!ptr || ptr.commit?.toLowerCase() !== expected.sha.toLowerCase()) {
      throw new Error(`указатель ${releaseStore.pointerPath} не указывает на ${expected.tag}`);
    }
    const oldPluginKept = removeOldCodexPlugin(cp.place, options);
    updated.push({
      kind: 'codex',
      place: cp.place,
      expected: expected.version,
      actual: expected.version,
      folders: [releaseStore.releaseDir],
      verified: true,
      mode: 'side-by-side',
      entryDir: entry.entryDir,
      entryOutcome: entry.outcome,
      pointerPath: releaseStore.pointerPath,
      ...(oldPluginKept ? { oldPluginKept } : {}),
    });
  }
  return updated;
}

const ONE_SHOT_WATCHER_FLAGS = new Set(['--once', '--help', '-h', '--version', '-v']);

function parseWatcherCommandFlags(argv, command, { requireNode = true } = {}) {
  const tokens = Array.isArray(argv) && argv.length
    ? argv
    : String(command ?? '').trim().split(/\s+/).filter(Boolean);
  const scriptIdx = watcherScriptIndex(tokens, { requireNode });
  if (scriptIdx < 0) return null;
  const watcherArgs = tokens.slice(scriptIdx + 1);
  // Never treat one-shot invocations (`--once`, `--help`, etc.) as persistent watchers!
  if (watcherArgs.some(tok => ONE_SHOT_WATCHER_FLAGS.has(tok) || tok.startsWith('--once='))) {
    return null;
  }
  let watchRoot = null;
  let watchConfig = null;
  for (let i = 0; i < watcherArgs.length; i++) {
    const tok = watcherArgs[i];
    if (tok === '--root' && watcherArgs[i + 1]) { watchRoot = watcherArgs[++i]; continue; }
    if (tok.startsWith('--root=')) { watchRoot = tok.slice('--root='.length); continue; }
    if (tok === '--config' && watcherArgs[i + 1]) { watchConfig = watcherArgs[++i]; continue; }
    if (tok.startsWith('--config=')) { watchConfig = tok.slice('--config='.length); continue; }
  }
  return { watchRoot, watchConfig, watcherArgs };
}

function loadWatcherArgvMap(candidateRows, readArgv) {
  const argvByPid = new Map();
  if (typeof readArgv !== 'function' || !candidateRows.length) return argvByPid;
  const merge = loaded => {
    if (loaded instanceof Map) {
      for (const [k, v] of loaded.entries()) {
        if (Array.isArray(v) && v.length) argvByPid.set(Number(k), v);
      }
    } else if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      for (const [k, v] of Object.entries(loaded)) {
        if (Array.isArray(v) && v.length) argvByPid.set(Number(k), v);
      }
    }
  };
  try {
    merge(readArgv(candidateRows));
  } catch {
    for (const row of candidateRows) {
      try { merge(readArgv([row])); } catch { /* ignore unreadable process */ }
    }
  }
  return argvByPid;
}

// Detect ONLY long-running watchers that are actually running right now (before replacements).
// Registered products, active control.json, dead/invalid watcher.json, passed --watcher-config,
// and one-shot `watch-workers.mjs --once` invocations are NEVER a reason to start a watcher.
function detectRunningWatchers({ roots, products, root, options, host, watcherPaths, readArgv }) {
  const rows = host.processes();
  const rootByCanon = new Map(roots.map(dir => [resolvedLocation(dir), dir]));
  const productsCanon = resolvedLocation(products);
  const found = new Map();

  const candidateByPid = new Map();
  const primaryRows = [];
  for (const row of rows) {
    if (!row || row.state?.startsWith('Z')) continue;
    const rawCmd = String(row.command ?? '');
    if (!rawCmd.includes('watch-workers.mjs')) {
      if (typeof readArgv !== 'function' && !(Array.isArray(row.argv) && row.argv.length)) continue;
      if (!/(?:^|[\s/])node(?:\.exe)?(?:\s|$)/i.test(rawCmd)) continue;
    }
    primaryRows.push({ row, rawCmd });
    if (Number.isSafeInteger(row.pid) && row.pid > 0 && !candidateByPid.has(row.pid)) {
      candidateByPid.set(row.pid, row);
    }
  }

  const watcherFallbacks = [];
  for (const dir of roots) {
    let old = null;
    try { old = optional(path.join(dir, 'watcher.json'), null); } catch { continue; }
    if (!old || !Number.isSafeInteger(old.pid) || old.pid <= 0 || typeof old.procStart !== 'string' || !old.procStart.trim()) continue;
    const match = rows.find(row =>
      row && !row.state?.startsWith('Z') && row.pid === old.pid &&
      (!row.procStart || row.procStart === old.procStart),
    );
    if (!match) continue;
    watcherFallbacks.push({ dir, old, match });
    if (!candidateByPid.has(match.pid)) candidateByPid.set(match.pid, match);
  }

  const argvByPid = loadWatcherArgvMap([...candidateByPid.values()], readArgv);
  const argvFor = row => argvByPid.get(row.pid) ?? (Array.isArray(row.argv) && row.argv.length ? row.argv : null);

  for (const { row, rawCmd } of primaryRows) {
    const parsed = parseWatcherCommandFlags(argvFor(row), rawCmd, { requireNode: true });
    if (!parsed || !path.isAbsolute(parsed.watchRoot ?? '')) continue;
    const canon = resolvedLocation(path.resolve(parsed.watchRoot));
    const matchedRoot = rootByCanon.get(canon) ?? (path.dirname(canon) === productsCanon ? path.resolve(parsed.watchRoot) : null);
    if (!matchedRoot) continue;
    if (!found.has(row.pid)) {
      found.set(row.pid, {
        root: matchedRoot,
        pid: row.pid,
        procStart: row.procStart ?? null,
        argv: parsed.watcherArgs,
        argvConfig: path.isAbsolute(parsed.watchConfig ?? '') ? path.resolve(parsed.watchConfig) : null,
      });
    }
  }

  for (const { dir, old, match } of watcherFallbacks) {
    const existing = found.get(old.pid);
    if (existing) {
      if (!existing.procStart) existing.procStart = old.procStart;
      continue;
    }
    const parsed = parseWatcherCommandFlags(argvFor(match), match.command, { requireNode: false });
    if (!parsed) continue;
    if (path.isAbsolute(parsed.watchRoot ?? '') && resolvedLocation(path.resolve(parsed.watchRoot)) !== resolvedLocation(dir)) continue;
    found.set(old.pid, {
      root: dir,
      pid: old.pid,
      procStart: old.procStart,
      argv: parsed.watcherArgs,
      argvConfig: path.isAbsolute(parsed.watchConfig ?? '') ? path.resolve(parsed.watchConfig) : null,
    });
  }

  const running = [];
  for (const entry of [...found.values()].sort((a, b) => a.root.localeCompare(b.root) || a.pid - b.pid)) {
    const dir = entry.root;
    const configured = dir === root ? options.config : options.watcherConfigs?.[dir];
    const registered = watcherPaths.get(dir);
    let uniqueRecorded = null;
    try {
      const workers = optional(path.join(dir, 'workers.json'), {});
      const recorded = [...new Set(Object.values(workers ?? {}).map(r => settingsFile(r?.config)).filter(v => path.isAbsolute(v ?? '')))];
      if (recorded.length === 1) uniqueRecorded = recorded[0];
    } catch { /* ignore */ }
    const config = (entry.argvConfig && fs.existsSync(settingsFile(entry.argvConfig)) ? entry.argvConfig : null)
      ?? configured ?? registered ?? uniqueRecorded ?? entry.argvConfig ?? null;
    running.push({ ...entry, config });
  }
  return running;
}

async function stopWatcher(options) {
  const old = optional(path.join(options.root, 'watcher.json'), null);
  const targets = [];
  const livePid = options.runningWatcher?.pid;
  if (Number.isSafeInteger(livePid) && livePid > 0) {
    const liveStart = options.runningWatcher.procStart
      || (old?.pid === livePid && typeof old.procStart === 'string' && old.procStart.trim() ? old.procStart : null)
      || processStart(livePid);
    if (typeof liveStart === 'string' && liveStart.trim()) targets.push({ pid: livePid, procStart: liveStart });
  } else if (old) {
    if (!Number.isSafeInteger(old.pid) || old.pid <= 0 || typeof old.procStart !== 'string' || !old.procStart.trim()) {
      throw new Error('invalid watcher process identity');
    }
    targets.push({ pid: old.pid, procStart: old.procStart });
  }
  for (const targetProc of targets) {
    if (processStart(targetProc.pid) === targetProc.procStart) {
      process.kill(targetProc.pid, 'SIGTERM');
      const until = Date.now() + 30_000;
      while (processStart(targetProc.pid) === targetProc.procStart && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
      if (processStart(targetProc.pid) === targetProc.procStart) throw new Error('previous watcher did not stop');
    }
  }
}

export function verifyInstallQuiescence(root, roots, config, wave = false, options = {}) {
  for (const dir of roots) {
    if (dir !== root && isBenchRoot(dir) && !inspectBenchRoot(dir, options).active) continue;
    const workers = readJson(path.join(dir, 'workers.json'));
    // This wave must retain its landed/stopped provenance until close. These
    // records are history, not active attempts; an unproven/paused one still blocks.
    const active = Object.fromEntries(Object.entries(workers).filter(([, entry]) => isLiveRegisteredWorker(entry)));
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

// If the Mono folder on another disk was renamed (for example, to `.mono`), an earlier
// baseline still holds the old absolute path while the snapshot file moved with `root`.
function baselineSnapshot(root, baseline, version) {
  const saved = currentName(baseline.snapshot);
  const expectedName = `control.json.pre-update-${version}`;
  if (typeof saved === 'string' && path.isAbsolute(saved) && !fs.existsSync(saved) && path.basename(saved) === expectedName) {
    const local = path.join(root, expectedName);
    if (fs.existsSync(local)) return local;
  }
  return saved;
}

const NOTHING_TO_ROLLBACK_REASON = 'откатывать нечего: нет открытой операции с откатом или незавершённого отката';

function hasUnfinishedTagRollbackAt(root, tag) {
  if (!tag) return false;
  try {
    const pf = path.join(root, 'landing/install', `${tag}.progress.json`);
    if (!fs.existsSync(pf)) return false;
    const p = readJson(pf);
    return p?.phase === 'rollback' && p?.outcome !== 'rolled-back';
  } catch {
    return false;
  }
}

function checkRollbackNeededBeforeOpen({ root, tag = null, opSupported = true, isPidAlive = undefined, readClock = null }) {
  const existingOp = opSupported ? (() => { try { return readOperation(root); } catch { return null; } })() : null;
  const bootSamplePre = opSupported ? readMonotonicClock({ readClock }) : { ok: false };
  const bootUuidPre = bootSamplePre.ok ? bootSamplePre.reading.bootUuid : currentBootUuid();
  const openOpExists = Boolean(existingOp && existingOp.open !== false);
  const openOpDead = openOpExists && isOperationProcessDead(existingOp, { isPidAlive, currentBootUuid: bootUuidPre });
  const openOpHasRollback = openOpExists && (
    existingOp.outcome === 'rollback-incomplete' ||
    Boolean(existingOp.rollbackIntent) ||
    existingOp.phase === 'rollback' ||
    (openOpDead && !existingOp.readyAt && existingOp.startedReplacement && existingOp.tag && tag && existingOp.tag !== tag)
  );
  if (openOpExists && !openOpDead) {
    return {
      status: 'busy',
      openOperationId: existingOp.id,
      reason: `открыта операция ${existingOp.id} (фаза ${existingOp.phase}${existingOp.outcome ? ', исход ' + existingOp.outcome : ''})`,
    };
  }
  if (!openOpHasRollback && !hasUnfinishedTagRollbackAt(root, tag)) {
    return { status: 'nothing-to-rollback', reason: NOTHING_TO_ROLLBACK_REASON };
  }
  return { status: 'proceed' };
}

// Product folders of every recorded catalog, not only of the one being updated.
function recordedProducts({ home, env }) {
  let extra = [];
  try { extra = readProductCatalogs([], { home, env }).catalogs; }
  catch (error) { if (!/product catalog file missing/u.test(error?.message ?? '')) throw error; }
  const catalogs = [path.join(monoHome(home), 'orchestrator'), ...extra].filter(dir => fs.existsSync(dir));
  return [...new Set(catalogs.flatMap(dir => fs.readdirSync(dir, { withFileTypes: true }).filter(row => row.isDirectory()).map(row => path.join(dir, row.name))))];
}

// Live old workers recorded in workers.json block upgrade so active legacy sessions are not orphaned.
function findLiveLegacyWorkers(options, root, roots, benchOptions = {}) {
  const live = [];
  const seen = new Set();
  for (const dir of [...new Set([...recordedProducts(options), ...roots])].sort()) {
    const canon = resolvedLocation(dir);
    if (seen.has(canon)) continue;
    seen.add(canon);
    if (dir !== root && isBenchRoot(dir) && !inspectBenchRoot(dir, benchOptions).active) continue;
    for (const [key, entry] of Object.entries(readRegistrySafe(dir))) {
      if (isLiveRegisteredWorker(entry)) live.push({ issue: entry?.issue || key, dir });
    }
  }
  return live;
}

// Who writes to the Mono folder right now: a worker of any product in any recorded catalog or a full check on this Mac. A worker started in a
// sandbox before the move would lose its write permission.
function monoFolderUser(options, roots) {
  for (const dir of new Set([...recordedProducts(options), ...roots])) {
    const worker = Object.entries(readRegistrySafe(dir)).find(([, entry]) => isLiveRegisteredWorker(entry));
    if (worker) return `работает исполнитель ${worker[0]}`;
    for (const marker of hostRunsInProgress(dir)) {
      const run = readJson(marker);
      // The group is recorded moments after the marker; a marker left without one belongs to a check that never started.
      const live = run.group === null ? Date.now() - Date.parse(run.startedAt) < 3600_000
        : hostGroupState(processTable({ commands: false }), run.group, { procStart: run.procStart ?? null, procStartEpoch: run.procStartEpoch ?? null }) !== 'stopped';
      if (live) return 'идёт полная проверка на этом компьютере';
    }
  }
  return null;
}

// The last step of a successful installation. Never fails it: the next one tries again.
function settleHome(home, blocked) {
  let state, note;
  try {
    const settled = settleMonoHome(home, blocked);
    state = settled.state;
    note = {
      moved: 'Папка Mono теперь ~/.mono, старый путь тоже работает',
      later: `Папка Mono переедет в ~/.mono при следующем обновлении: ${settled.reason}`,
      occupied: 'Папка Mono осталась в ~/.mono-agent-workflow: имя ~/.mono занято не Mono',
      stray: 'Папка Mono в ~/.mono, а в ~/.mono-agent-workflow лежат другие файлы: Mono их не трогает',
    }[state];
  } catch (error) {
    state = 'later';
    note = `Переезд папки Mono в ~/.mono не закончен, повторит следующее обновление: ${error.message}`;
  }
  return note ? { state, note } : null;
}

// A saved request may name the installer folder as it was called before the move.
const withCurrentRoots = input => ({
  ...input,
  ...(input.root ? { root: currentName(input.root) } : {}),
  ...(input.productsRoot ? { productsRoot: currentName(input.productsRoot) } : {}),
});

const PROCESS_RETRY_DELAYS_MS = [50, 100, 150, 200];
const sleepSync = ms => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// Re-reads only processes of this user that had no command line on the first snapshot:
// a newly spawned process may finish execve, turn zombie, or exit within a few hundred ms.
// A live process that still has no command after the bounded retries fails closed as before.
function readVerifiedProcesses(processes, { uid = process.getuid(), delays = PROCESS_RETRY_DELAYS_MS, pause = sleepSync } = {}) {
  const isUnknown = row => Boolean(row) && (row.uid === undefined || row.uid === uid) && !row.state?.startsWith('Z') && !row.command?.trim();
  const sameProcess = (a, b) => Boolean(b) && b.pid === a.pid && (!a.procStart || !b.procStart || b.procStart === a.procStart);
  try {
    const initial = processes();
    if (!Array.isArray(initial)) throw new Error('process commands unavailable');
    const rows = [...initial];
    let pending = rows.filter(isUnknown);
    for (const delay of delays) {
      if (!pending.length) break;
      pause(delay);
      const current = processes();
      if (!Array.isArray(current)) throw new Error('process commands unavailable');
      const stillUnknown = [];
      for (const row of pending) {
        const next = current.find(candidate => sameProcess(row, candidate));
        const idx = rows.indexOf(row);
        if (!next) {
          if (idx >= 0) rows.splice(idx, 1);
          continue;
        }
        if (idx >= 0) rows[idx] = next;
        if (isUnknown(next)) stillUnknown.push(next);
      }
      pending = stillUnknown;
    }
    if (pending.length) throw new Error('process commands unavailable');
    return rows;
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { waiting: true });
  }
}

function samePathEntry(left, right) {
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
}

// A candidate is excluded by a retired entry only when resolving the
// candidate passes through that excluded path, never the reverse.
function excludedBy(candidate, retiredDir) {
  const a = path.resolve(candidate), b = path.resolve(retiredDir);
  if (samePathEntry(a, b)) return true;
  if (resolvedLocation(a) !== resolvedLocation(b)) return false;
  const pa = a.split(path.sep), pb = b.split(path.sep);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
  const base = pa.slice(0, i).join(path.sep) || path.sep;
  const realBase = resolvedLocation(base);
  const targets = [...new Set([b, path.join(realBase, path.relative(base, b))])];
  let cur = path.join(realBase, path.relative(base, a));
  const seen = new Set([cur]);
  const expandOneSymlink = dir => {
    const parts = dir.split(path.sep).filter(Boolean);
    let p = path.sep;
    for (let j = 0; j < parts.length; j++) {
      p = path.join(p, parts[j]);
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const target = path.resolve(path.dirname(p), fs.readlinkSync(p));
        return path.resolve(path.join(target, ...parts.slice(j + 1)));
      }
    }
    return null;
  };
  for (let step = 0; step < 40; step++) {
    if (targets.some(target => samePathEntry(cur, target))) return true;
    const next = expandOneSymlink(cur);
    if (!next || seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return targets.some(target => samePathEntry(cur, target));
}

const CODEX_OUTSIDE_PATH_NOTE = 'программа codex не найдена в PATH, Mono для Codex обновлён, не нужен Codex: исключите место через --remove-place';
const ONE_AGENT_MIN_VERSION = '0.114.0';
const OLD_VERSION_BOTH_AGENTS_REASON = 'эта версия работает только с Claude и Codex вместе';
const RESTORE_AGENT_COMMAND_REASON = 'верните команду агента и повторите установку';

function buildCodexNote(updatedCodexResults, codexFromRecordWithoutBin) {
  const kept = updatedCodexResults?.find(row => row.oldPluginKept)?.oldPluginKept ?? null;
  const notes = [kept, codexFromRecordWithoutBin ? CODEX_OUTSIDE_PATH_NOTE : null].filter(Boolean);
  return notes.length ? notes.join('; ') : null;
}

function rollbackReleaseStorePointer(rb) {
  if (!rb?.releasesRoot) return null;
  try {
    if (rb.hadPointer && rb.prevCommit) {
      if (rb.prevCommit.toLowerCase() !== String(rb.publishedCommit ?? '').toLowerCase()) {
        rollbackSideBySideRelease({ releasesRoot: rb.releasesRoot, targetCommit: rb.prevCommit });
      }
    } else if (!rb.hadPointer) {
      removeReleasePointer({
        releasesRoot: rb.releasesRoot,
        expectedCommit: rb.publishedCommit,
        expectedSequence: rb.publishedSequence ?? null,
      });
    }
    return null;
  } catch (error) {
    return `не удалось вернуть current.json: ${error?.message ?? String(error)}`;
  }
}

function readInstallJournalState(root, home, {
  removePlaces = [],
  activeTag = null,
  activeProgress = null,
  required = [],
  useProfilePath = false,
  ignoreCorrupt = false,
  skipTag = null,
} = {}) {
  const installDir = path.join(root, 'landing/install');
  const history = fs.existsSync(installDir)
    ? fs.readdirSync(installDir)
      .filter(file => /^v.*\.json$/.test(file) && !file.endsWith('.progress.json'))
      .flatMap(file => {
        try { return [installRecord(path.join(installDir, file))]; }
        catch (error) { if (ignoreCorrupt) return []; throw error; }
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    : [];
  const activeHistory = [];
  const recorded = [];
  const retired = [];
  const activeUnfinished = [];
  for (const record of history) {
    if (skipTag && record.tag === skipTag) continue;
    const prog = record.tag === activeTag && activeProgress
      ? activeProgress
      : optional(path.join(installDir, `${record.tag}.progress.json`), null);
    const failedEmptyOldInstall = Boolean(
      prog?.workbench?.repairReset && (!prog?.outcome || prog.outcome === 'superseded') &&
      !prog?.workbench?.active && !prog?.workbench?.previous &&
      record.version && isOlderVersion(record.version, ONE_AGENT_MIN_VERSION) &&
      !(record.places ?? []).some(p => p?.place && fs.existsSync(p.place)),
    );
    if (prog?.notInstalled || failedEmptyOldInstall) {
      if (Array.isArray(prog.removedPlaces)) retired.push(...prog.removedPlaces);
      continue;
    }
    activeHistory.push(record);
    for (const row of record.places ?? []) {
      if (row?.kind && row.place) recorded.push({ kind: row.kind, place: row.place });
    }
    if (!prog) continue;
    if (Array.isArray(prog.removedPlaces)) retired.push(...prog.removedPlaces);
    if (!prog.outcome || prog.outcome === 'installed') {
      for (const row of prog.places ?? []) {
        if (row?.kind && row.place) recorded.push({ kind: row.kind, place: row.place });
      }
      if (!prog.outcome && Array.isArray(prog.workbench?.places)) {
        for (const row of prog.workbench.places) {
          if (row?.kind && row.place) {
            recorded.push({ kind: row.kind, place: row.place });
            activeUnfinished.push(row.place);
          }
        }
      }
      if (prog.workbench?.codex) {
        recorded.push({ kind: 'codex', place: prog.workbench.codex });
        if (!prog.outcome) activeUnfinished.push(prog.workbench.codex);
      }
    }
  }
  const readyFile = path.join(root, 'workbench/ready.json');
  if (fs.existsSync(readyFile)) {
    try {
      const ready = readJson(readyFile);
      for (const { dir } of readyProfiles(ready, home)) recorded.push({ kind: 'claude', place: dir });
    } catch { /* validated later by workbenchLocation / beginWorkbench */ }
  }
  const exclude = removePlaces.map(useProfilePath ? profilePath : value => path.resolve(value));
  const removed = [...new Set([
    ...retired.filter(dir => !activeUnfinished.some(active => samePathEntry(active, dir))),
    ...(activeProgress?.removedPlaces ?? []),
  ].map(dir => path.resolve(dir)).filter(dir => !required.some(req => samePathEntry(req, dir))).concat(exclude))];
  const isRemoved = dir => removed.some(retiredDir => excludedBy(dir, retiredDir));
  const activeRecorded = recorded.filter(row => !isRemoved(row.place));
  return { history, activeHistory, retired, exclude, removed, isRemoved, activeRecorded };
}

export function assertOldVersionAgents({ version, root, home, env = process.env, removePlaces = [] }) {
  if (!version || !isOlderVersion(version, ONE_AGENT_MIN_VERSION)) return;
  const installed = detectInstalledAgents(env, home);
  if (installed.claude === installed.codex) return;
  if (!installed.claude) throw new Error(OLD_VERSION_BOTH_AGENTS_REASON);
  const { activeRecorded } = readInstallJournalState(root, home, { removePlaces, ignoreCorrupt: true });
  if (!activeRecorded.some(row => row.kind === 'codex' && fs.existsSync(row.place))) {
    throw new Error(OLD_VERSION_BOTH_AGENTS_REASON);
  }
}

function closeUnchangedStaleOldOperation({
  root, home, releasesRoot, installedAgents, removePlaces = [], isPidAlive, readClock,
}) {
  if (installedAgents.claude === installedAgents.codex) return;
  const existing = readOperation(root);
  if (!existing || !existing.open) return;
  if (!existing.version || !isOlderVersion(existing.version, ONE_AGENT_MIN_VERSION)) return;
  const bootSample = readMonotonicClock({ readClock });
  const bootUuid = bootSample.ok ? bootSample.reading.bootUuid : currentBootUuid();
  if (!isOperationProcessDead(existing, { isPidAlive, currentBootUuid: bootUuid })) return;
  if (installedAgents.claude) {
    const { activeRecorded } = readInstallJournalState(root, home, {
      removePlaces, ignoreCorrupt: true, skipTag: existing.tag,
    });
    if (activeRecorded.some(row => row.kind === 'codex' && fs.existsSync(row.place))) return;
  }
  if (existing.readyAt || existing.publicationNumber != null) return;
  const pubRaw = readRegularFile(path.join(root, 'workbench/publication.json'));
  if (existing.previousPublicationNumber != null && pubRaw !== null) {
    try {
      if (JSON.parse(pubRaw)?.number !== existing.previousPublicationNumber) return;
    } catch { return; }
  }
  const pf = existing.tag ? path.join(root, 'landing/install', `${existing.tag}.progress.json`) : null;
  let prog = null;
  if (pf && fs.existsSync(pf)) {
    try { prog = readJson(pf); } catch { return; }
    if (prog?.outcome) return;
    if (prog?.workbench?.target) return;
    if (prog?.workbench?.created?.length) return;
    if (prog?.workbench?.rollbackPins && Object.keys(prog.workbench.rollbackPins).length) return;
    if ((prog?.intents ?? []).some(row => row?.pinning || row?.pinnedTags?.length || row?.result || !row?.error)) return;
    if ((prog?.workbench?.places ?? []).some(p => p?.existed === false && p.place && fs.existsSync(p.place))) return;
  } else if (existing.startedReplacement) {
    return;
  }
  const readyRaw = readRegularFile(path.join(root, 'workbench/ready.json'));
  if (existing.preOpReadySha256) {
    if (readyRaw === null || claudeReadyDigest(readyRaw) !== existing.preOpReadySha256) return;
  } else if (existing.startedReplacement && readyRaw !== null && prog?.workbench?.previous !== readyRaw) {
    return;
  }
  if (existing.sha) {
    try {
      const cur = readCurrentRelease(releasesRoot, { verify: false });
      if (cur?.commit && cur.commit.toLowerCase() === existing.sha.toLowerCase()) return;
    } catch { /* ignore unreadable pointer */ }
  }
  if (prog && pf) {
    prog.outcome = 'superseded';
    prog.notInstalled = true;
    prog.pauseActive = false;
    prog.reason ??= OLD_VERSION_BOTH_AGENTS_REASON;
    atomicJson(pf, prog);
  }
  closeOperation(root, existing.id, {
    outcome: 'not-installed',
    exitKind: 'stopped',
    reason: OLD_VERSION_BOTH_AGENTS_REASON,
    removeActiveFile: true,
  });
}

function findUnrecoverableChangedPlaces({ root, installedAgents, isPidAlive, readClock }) {
  if (installedAgents.claude) return [];
  const existing = readOperation(root);
  if (!existing || !existing.open || existing.readyAt) return [];
  if (!existing.startedReplacement && !existing.rollbackIntent && existing.outcome !== 'rollback-incomplete') return [];
  const bootSample = readMonotonicClock({ readClock });
  const bootUuid = bootSample.ok ? bootSample.reading.bootUuid : currentBootUuid();
  if (!isOperationProcessDead(existing, { isPidAlive, currentBootUuid: bootUuid })) return [];
  const pf = existing.tag ? path.join(root, 'landing/install', `${existing.tag}.progress.json`) : null;
  const prog = pf ? optional(pf, null) : null;
  const changed = new Set();
  for (const row of prog?.intents ?? []) {
    if (row?.place && (row.pinning || row.pinnedTags?.length || row.result)) changed.add(row.place);
  }
  for (const dir of prog?.workbench?.created ?? []) {
    if (dir) changed.add(dir);
  }
  const claudePlaces = (prog?.workbench?.places ?? [])
    .filter(p => p?.kind === 'claude' && p.place)
    .map(p => p.place);
  if (!prog && existing.startedReplacement) {
    const bf = existing.tag ? path.join(root, 'landing/install', `${existing.tag}.json`) : null;
    const base = bf ? optional(bf, null) : null;
    for (const p of base?.places ?? []) {
      if (p?.kind === 'claude' && p.place) changed.add(p.place);
    }
  }
  return [...changed].filter(dir => !claudePlaces.length || claudePlaces.some(cp => samePathEntry(cp, dir)));
}

function resolveAgentAvailability({ root, home, installedAgents, activeCodex, removePlaces = [], profiles = [], journal = null, lockedChangedPlaces = [] }) {
  if (installedAgents.claude && installedAgents.codex) {
    return {
      hasClaude: true,
      hasCodex: true,
      codexBinFound: true,
      codexFromRecordWithoutBin: false,
      codexPlace: activeCodex,
    };
  }
  const { activeRecorded } = journal ?? readInstallJournalState(root, home, { removePlaces, ignoreCorrupt: true });
  const hasClaude = installedAgents.claude;
  if (!hasClaude) {
    const missingClaude = activeRecorded.find(row => row.kind === 'claude');
    if (missingClaude) {
      if (lockedChangedPlaces.some(dir => samePathEntry(dir, missingClaude.place))) {
        throw new Error(RESTORE_AGENT_COMMAND_REASON);
      }
      throw new Error(`программа Claude Code (claude) не найдена в PATH, хотя Claude есть в прежней записи установки (${missingClaude.place}); верните claude в PATH или исключите место через --remove-place`);
    }
    if (profiles.length) {
      throw new Error('программа Claude Code (claude) не найдена в PATH; нельзя подключить профиль Claude без claude');
    }
  }
  let hasCodex = installedAgents.codex;
  let codexFromRecordWithoutBin = false;
  let codexPlace = activeCodex;
  if (!hasCodex) {
    const existingRecordedCodex = activeRecorded.filter(row => row.kind === 'codex' && fs.existsSync(row.place));
    const matched = existingRecordedCodex.find(row =>
      samePathEntry(row.place, activeCodex) || resolvedLocation(row.place) === resolvedLocation(activeCodex))
      ?? existingRecordedCodex[0]
      ?? null;
    if (matched) {
      hasCodex = true;
      codexFromRecordWithoutBin = true;
      codexPlace = matched.place;
    }
  }
  if (!hasClaude && !hasCodex) {
    if (installedAgents.agy) {
      throw new Error('найден только Antigravity (agy): установите Claude Code (claude) или Codex (codex) в PATH, либо запустите установку с --antigravity-only');
    }
    throw new Error('не найден ни один агент: установите Claude Code (claude) или Codex (codex) в PATH и повторите установку');
  }
  return {
    hasClaude,
    hasCodex,
    codexBinFound: installedAgents.codex,
    codexFromRecordWithoutBin,
    codexPlace: hasCodex ? codexPlace : null,
  };
}

async function installMultiPlace(input, overrides = {}) {
  const options = { home: os.homedir(), env: process.env, wave: false, profiles: [], removePlaces: [], watcherConfigs: {}, ...input };
  const host = { processes: processTable, cwdOf, stopWatcher, verifyDrain, closeDrain, checkLogin: defaultCheckLogin, ...overrides };
  const processes = host.processes;
  const uid = process.getuid();
  host.processes = () => readVerifiedProcesses(processes, { uid });
  const result = { code: 1, outcome: 'stopped', places: [], holders: [], restart: [], localCopies: [], watchers: [] };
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
  const readPlaceEntries = place => {
    if (typeof options.onBeforeInspect === 'function') {
      options.onBeforeInspect({ phase: 'entries', place, activeOp });
    }
    return installedEntries(place, options.env);
  };
  const inspectPlace = (place, desired, pins = true) => {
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
    restoreOldNames(options.home);
    Object.assign(options, withCurrentRoots(options));
    options.watcherConfigs = Object.fromEntries(Object.entries(options.watcherConfigs).map(([dir, file]) => [currentName(dir), settingsFile(file)]));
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
      options.config = settingsFile(options.config);
    }
    root = options.root;
    const products = path.resolve(options.productsRoot ?? path.dirname(root));
    if (path.dirname(root) !== products) throw new Error('--root must be a product under --products-root');
    const releasesRoot = options.releasesRoot
      ? path.resolve(options.releasesRoot)
      : defaultReleasesRoot(options.home);
    const activeCodex = path.resolve(options.codexHome || options.env.CODEX_HOME || path.join(options.home, '.codex'));
    const installedAgents = detectInstalledAgents(options.env, options.home);
    if (!options.operationId && !options.checkAdmission) {
      closeUnchangedStaleOldOperation({
        root, home: options.home, releasesRoot, installedAgents,
        removePlaces: options.removePlaces, isPidAlive: options.isPidAlive, readClock: options.readClock,
      });
    }
    const lockedChangedPlaces = !options.operationId && !options.checkAdmission
      ? findUnrecoverableChangedPlaces({
        root, installedAgents, isPidAlive: options.isPidAlive, readClock: options.readClock,
      })
      : [];
    if (lockedChangedPlaces.length && options.removePlaces.some(dir => lockedChangedPlaces.some(p => excludedBy(p, path.resolve(dir))))) {
      throw new Error(RESTORE_AGENT_COMMAND_REASON);
    }
    let agentPlan = resolveAgentAvailability({
      root, home: options.home, installedAgents, activeCodex,
      removePlaces: options.removePlaces, profiles: options.profiles, lockedChangedPlaces,
    });
    releaseRepo = openReleaseRepo(options);
    options.repo = releaseRepo.repo;
    expected = target(options.tag);
    if (options.commit && expected.sha.toLowerCase() !== String(options.commit).toLowerCase()) {
      throw new Error(`тег ${expected.tag} указывает на ${expected.sha}, ожидался коммит ${options.commit}`);
    }
    result.tag = expected.tag;
    result.version = expected.version;
    result.sha = expected.sha;
    if ((!agentPlan.hasClaude || !agentPlan.hasCodex) && isOlderVersion(expected.version, ONE_AGENT_MIN_VERSION)) {
      throw new Error(OLD_VERSION_BOTH_AGENTS_REASON);
    }
    const wbOptions = { ...options, includeClaude: agentPlan.hasClaude };
    let wb = workbenchLocation(wbOptions);
    if (wb) checkInstallPaths(wb, expected, agentPlan.hasCodex ? [{ kind: 'codex', place: agentPlan.codexPlace }] : []);
    const control = path.join(root, 'control.json');
    const benchOptions = {
      processes: host.processes,
      ...(overrides.readArgv ? { readArgv: overrides.readArgv } : processes === processTable ? { readArgv: readSystemArgv } : {}),
    };
    const roots = [...new Set([root, ...(fs.existsSync(products) ? fs.readdirSync(products, { withFileTypes: true }) : [])
      .filter(row => row.isDirectory() && ['workers.json', 'control.json'].some(file => fs.existsSync(path.join(products, row.name, file))))
      .map(row => path.join(products, row.name))])].sort();
    // MONO-1090: serialize installers via pack-install.lock ONLY (no global product dispatch.lock/launch.lock).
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
    // Codex is served by current.json + mono-entry, outside the replaced plugin copies. The journal
    // and the operation keep saying so for readers of this and older releases.
    const codexOutsideWorkbench = Boolean(wb && agentPlan.hasCodex);
    let codexIncompatibleWithPrior = Boolean(options.codexIncompatibleWithPrior === true);
    let resumedIncompleteRollback = false;
    let resumedPostDecision = false;
    let resumedPostReadyAt = false;
    let switchedToPriorOp = false;
    // Persist ONLY the actually used source (never MONO_PACK_SOURCE or unused --source when `--repo` was used)
    // and always strip embedded URL credentials (userinfo and secret query params) before writing to disk.
    const actualPackSource = releaseRepo.temporary
      ? sanitizeUrlCredentials(releaseRepo.source, options.env)
      : null;
    const nothingToRollbackResult = () => ({
      ...result,
      code: 0,
      outcome: 'nothing-to-rollback',
      reason: NOTHING_TO_ROLLBACK_REASON,
    });
    if (options.mode === 'rollback' && !options.operationId) {
      const rbPreCheck = checkRollbackNeededBeforeOpen({
        root: opSupported ? wb.root : root,
        tag: expected.tag,
        opSupported,
        isPidAlive: options.isPidAlive,
        readClock: options.readClock,
      });
      if (rbPreCheck.status === 'busy') {
        return {
          ...result,
          code: 1,
          outcome: 'stopped',
          errorCode: 'EOPOPEN',
          openOperationId: rbPreCheck.openOperationId,
          reason: rbPreCheck.reason,
        };
      }
      if (rbPreCheck.status === 'nothing-to-rollback') {
        return nothingToRollbackResult();
      }
    }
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
        resumedIncompleteRollback = !resumedPostDecision && (activeOp.outcome === 'rollback-incomplete' || Boolean(activeOp.rollbackIntent) || activeOp.phase === 'rollback');
        if (options.mode === 'rollback') {
          const preHasFactualRollback = Boolean(
            hasUnfinishedTagRollbackAt(root, expected.tag) ||
            resumedIncompleteRollback ||
            activeOp.rollbackIntent ||
            activeOp.phase === 'rollback',
          );
          if (!preHasFactualRollback) {
            const nothingRes = nothingToRollbackResult();
            if (activeOp.open !== false) {
              try {
                closeOperation(wb.root, activeOp.id, {
                  outcome: 'nothing-to-rollback',
                  exitKind: 'stopped',
                  reason: nothingRes.reason,
                  removeActiveFile: true,
                });
                activeOp = null;
              } catch { /* best effort */ }
            }
            return nothingRes;
          }
        }
        if (verifiedInstallerParent && !activeOp.installerParent) {
          activeOp = updateOperation(wb.root, activeOp.id, op => { op.installerParent = verifiedInstallerParent; });
        }
      } else {
        let opened;
        try {
          opened = createOperation(wb.root, {
            tag: expected.tag,
            version: expected.version,
            sha: expected.sha,
            mode: 'work',
            productsRoot: products,
            profiles: wb.profiles.map(p => p.name),
            bootUuid,
            tempRepo: releaseRepo.temporary ? releaseRepo.repo : null,
            packSource: actualPackSource,
            installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) ?? process.pid },
            installerParent: verifiedInstallerParent,
            previousControl: {},
            packRoots: {},
            isPidAlive: options.isPidAlive,
            currentBootUuid: bootUuid,
            home: options.home,
          });
        } catch (opErr) {
          if (opErr.code === 'EOPOPEN') {
            return { ...result, code: 1, outcome: 'stopped', errorCode: 'EOPOPEN', openOperationId: opErr.operationId, reason: opErr.message };
          }
          throw opErr;
        }
        activeOp = opened.operation;
        resumedIncompleteRollback = Boolean(opened.resumedIncompleteRollback);
        resumedPostDecision = Boolean(opened.resumedPostDecision);
        resumedPostReadyAt = Boolean(opened.resumedPostReadyAt);
      }
      // Record temporary bare-repo path and actually-used sanitized source on the operation
      // so emergency rollback can reuse already-fetched tags or fall back to the original source.
      if ((releaseRepo.temporary && activeOp.tempRepo !== releaseRepo.repo) || (actualPackSource && !activeOp.packSource)) {
        try {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            if (releaseRepo.temporary) op.tempRepo = releaseRepo.repo;
            if (actualPackSource && !op.packSource) op.packSource = actualPackSource;
          });
        } catch { /* best effort */ }
      }
      // T7 (П5): Resuming via --operation-id or dead-op recovery MUST inherit the operation's П5 mode
      // even when the resuming caller (e.g. temporary launchd agent) did not repeat CLI flags.
      if (activeOp.codexIncompatibleWithPrior === true) codexIncompatibleWithPrior = true;
      if (codexOutsideWorkbench && (!activeOp.codexOutsideWorkbench || (codexIncompatibleWithPrior && !activeOp.codexIncompatibleWithPrior))) {
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.codexOutsideWorkbench = true;
          if (codexIncompatibleWithPrior) op.codexIncompatibleWithPrior = true;
        });
      }
      // Blocker #7 & T7 Probe 19: when resuming a dead prior operation of another tag (rollback or post-decision),
      // finish that prior tag FIRST before installing any new tag!
      switchedToPriorOp = Boolean(
        (resumedIncompleteRollback || resumedPostDecision || resumedPostReadyAt || activeOp.rollbackIntent) &&
        activeOp.tag && activeOp.tag !== expected.tag,
      );
      if (switchedToPriorOp) {
        expected = target(activeOp.tag);
        result.tag = expected.tag;
        result.version = expected.version;
        result.sha = expected.sha;
        result.finishedPriorOperation = activeOp.id;
      }
      result.operationId = activeOp.id;
      if ((resumedIncompleteRollback || activeOp.rollbackIntent || activeOp.phase === 'rollback') && !activeOp.rollbackOrigin) {
        try {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            preserveRollbackOrigin(op);
          });
        } catch { /* best effort */ }
      }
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

    const ensureRecoveredProgress = (pf, prog, { outcome, resolvedPlaces, resolvedWorkbench }) => {
      if (!prog) return;
      let dirty = false;
      if (prog.pauseActive) { prog.pauseActive = false; dirty = true; }
      if (prog.outcome !== outcome) { prog.outcome = outcome; dirty = true; }
      if (resolvedPlaces.length && (!Array.isArray(prog.places) || !prog.places.length)) {
        prog.places = resolvedPlaces;
        dirty = true;
      }
      if (prog.workbench && resolvedWorkbench && !prog.workbench.active) {
        prog.workbench.active = resolvedWorkbench;
        delete prog.workbench.target;
        dirty = true;
      }
      if (dirty) {
        atomicJson(pf, prog);
        const progBack = readJson(pf);
        if (
          progBack?.outcome !== outcome ||
          (resolvedPlaces.length && !Array.isArray(progBack?.places)) ||
          (prog.workbench?.active && !progBack?.workbench?.active)
        ) {
          throw new Error('не подтверждено обратное чтение outcome журнала тега');
        }
      }
    };

    const captureReleaseStoreRollback = progObj => {
      if (progObj?.releaseStoreRollback) return progObj.releaseStoreRollback;
      if (activeOp?.releaseStoreRollback) return activeOp.releaseStoreRollback;
      const prevPtr = (() => {
        try { return readCurrentRelease(releasesRoot, { verify: false }); }
        catch { return null; }
      })();
      const rb = {
        releasesRoot,
        hadPointer: Boolean(prevPtr),
        prevCommit: prevPtr?.commit ?? null,
        publishedCommit: expected.sha,
        publishedSequence: null,
      };
      if (progObj) progObj.releaseStoreRollback = rb;
      return rb;
    };

    const rollbackSoleCodexRecovery = (pf, prog, failReason) => {
      const priorReadyObj = prog?.workbench?.previous ? JSON.parse(prog.workbench.previous) : null;
      const rollbackOutcome = priorReadyObj ? 'rolled-back' : 'stopped';
      if (wb && prog?.workbench) {
        const priorSha = priorReadyObj?.version ? (() => { try { return target('v' + priorReadyObj.version).sha; } catch { return null; } })() : null;
        const rbJournal = {
          ...prog.workbench,
          target: prog.workbench.target ?? prog.workbench.active ?? (fs.existsSync(wb.file) ? readJson(wb.file) : null),
        };
        restoreWorkbench(wb, rbJournal, priorReadyObj ? {
          publishRollbackPub: true,
          forcedNumber: nextRollbackPublicationNumber(wb.root, activeOp, { home: options.home }),
          rollbackOf: prog.workbench.publicationNumber ?? activeOp?.publicationNumber ?? null,
          packSha256: priorSha,
        } : {});
        prog.workbench.active = priorReadyObj;
        delete prog.workbench.target;
      }
      const ptrErr = rollbackReleaseStorePointer(prog?.releaseStoreRollback ?? activeOp?.releaseStoreRollback);
      const reason = ptrErr ? `${failReason}; ${ptrErr}` : failReason;
      if (prog) {
        prog.phase = priorReadyObj ? 'rollback' : 'install';
        prog.outcome = rollbackOutcome;
        prog.pauseActive = false;
        prog.reason = reason;
        prog.places = [];
        delete prog.releaseStoreRollback;
        atomicJson(pf, prog);
      }
      if (wb && priorReadyObj && expected.tree.has('scripts/workbench-publication.mjs')) {
        finalizeWorkbenchPublication({ root: wb.root, home: options.home, mode: 'work' });
      }
      if (activeOp) {
        try {
          closeOperation(wb.root, activeOp.id, {
            outcome: rollbackOutcome,
            exitKind: 'stopped',
            reason,
            removeActiveFile: true,
          });
        } catch { /* ignore */ }
      }
      return { ok: false, outcome: rollbackOutcome, reason, places: [] };
    };

    const finalizeRecoveredStoreCodex = (pf, prog, resolvedPlaces, releaseStore) => {
      const existingCodex = resolvedPlaces.find(p => p.kind === 'codex');
      const codexDir = prog?.workbench ? prog.workbench.codex : (existingCodex?.place ?? agentPlan.codexPlace);
      if (!codexDir || (!codexOutsideWorkbench && !existingCodex)) {
        return { ok: true, places: resolvedPlaces, codexMeta: null };
      }
      const otherPlaces = resolvedPlaces.filter(p => p.kind !== 'codex');
      const hasOtherAgent = otherPlaces.length > 0 || Boolean(prog?.workbench?.active && readyProfiles(prog.workbench.active, options.home).length);
      const codexRemoved = [...options.removePlaces, ...(prog?.removedPlaces ?? [])]
        .some(dir => excludedBy(codexDir, path.resolve(dir)));
      const codexMissingWithoutBin = !agentPlan.codexBinFound && !fs.existsSync(codexDir);
      if (codexRemoved || codexMissingWithoutBin) {
        if (!hasOtherAgent) {
          return rollbackSoleCodexRecovery(pf, prog, codexRemoved
            ? `место Codex исключено через --remove-place (${codexDir})`
            : `программа codex не найдена в PATH и папка Codex отсутствует (${codexDir})`);
        }
        return { ok: true, places: otherPlaces, codexMeta: null };
      }
      let entryIntact = false;
      try {
        entryIntact = Boolean(existingCodex?.verified && isVerifiedCodexEntryDir(codexEntryDir(codexDir)));
      } catch { entryIntact = false; }
      if (entryIntact) {
        const codexNote = buildCodexNote([existingCodex], agentPlan.codexFromRecordWithoutBin);
        return {
          ok: true,
          places: resolvedPlaces,
          codexMeta: codexNote
            ? { codexDeferred: false, codexStatus: 'updated', codexActualVersion: expected.version, codexDeferredReason: codexNote }
            : null,
        };
      }
      try {
        if (!releaseStore?.releaseDir) {
          throw new Error('не удалось опубликовать релиз Codex в хранилище выпусков');
        }
        const added = installCodexViaReleaseStore([{ kind: 'codex', place: codexDir }], { options, expected, releaseStore });
        const nextPlaces = [...otherPlaces, ...added];
        const codexNote = buildCodexNote(added, agentPlan.codexFromRecordWithoutBin);
        if (prog) {
          prog.places = nextPlaces;
          if (prog.workbench) {
            prog.workbench.codexDeferred = false;
            if (codexNote) prog.workbench.codexDeferredReason = codexNote;
            else delete prog.workbench.codexDeferredReason;
            prog.workbench.codexActualVersion = expected.version;
          }
          delete prog.releaseStoreRollback;
          atomicJson(pf, prog);
        }
        try { setPublicationCodexDeferred(wb.root, false, { home: options.home }); } catch { /* ignore */ }
        return {
          ok: true,
          places: nextPlaces,
          codexMeta: {
            codexDeferred: false,
            codexStatus: 'updated',
            codexActualVersion: expected.version,
            ...(codexNote ? { codexDeferredReason: codexNote } : {}),
          },
        };
      } catch (error) {
        const failReason = error?.message ?? 'Codex отложен';
        if (!hasOtherAgent) {
          return rollbackSoleCodexRecovery(pf, prog, failReason);
        }
        const { activeVersion } = inspectCodexLocalState(codexDir);
        const codexMeta = {
          codexDeferred: true,
          codexStatus: 'deferred',
          codexDeferredReason: failReason,
          ...(activeVersion ? { codexActualVersion: activeVersion } : {}),
        };
        if (prog?.workbench) {
          const { codexStatus, ...journal } = codexMeta;
          Object.assign(prog.workbench, journal);
          atomicJson(pf, prog);
        }
        return { ok: true, places: otherPlaces, codexMeta };
      }
    };

    // Release pack-install.lock left behind by a previously closed, proven-dead operation.
    // Never touches a live holder (reclaimLock checks lockTreeDead) or an open operation's lock.
    const releaseDeadClosedOperationLock = (lockFile, opRoot, currentOpId = null) => {
      if (!opRoot || !fs.existsSync(lockFile)) return;
      let holder = null;
      try { holder = readJson(lockFile); } catch { return; }
      if (!holder?.operationId || holder.operationId === currentOpId) return;
      const lockOp = (() => { try { return readOperationById(opRoot, holder.operationId); } catch { return null; } })();
      if (!lockOp || lockOp.open !== false) return;
      reclaimLock(lockFile, { callerOperationId: lockOp.id, operation: lockOp });
    };
    const continueRequestedTag = async priorOpId => {
      if (!switchedToPriorOp || options.operationId || options.mode === 'rollback') return null;
      if (!wb || readOperation(wb.root)) return null;
      releaseRepo?.cleanup();
      releaseRepo = null;
      const next = await installMultiPlace(input, overrides);
      if (next && !next.finishedPriorOperation) next.finishedPriorOperation = priorOpId;
      return next;
    };
    if (!options.checkAdmission) {
      releaseDeadClosedOperationLock(installLock, wb?.root ?? root, activeOp?.id ?? null);
    }

    // T7 (Probe 19, «Фаза отката в файле» row 5): crash between readyAt and writing progress.outcome.
    // Finish writing progress.outcome, progress.workbench.active and verified places with 0 replacement commands and return cleanly.
    if (activeOp && resumedPostReadyAt) {
      const pf = path.join(root, 'landing/install', `${expected.tag}.progress.json`);
      const recovered = await withLock(installLock, async () => {
        const prog = fs.existsSync(pf) ? readJson(pf) : null;
        let resolvedPlaces = hydrateFinalPlaces(activeOp, prog);
        const resolvedWorkbench = prog?.workbench?.active ?? (fs.existsSync(wb.file) ? readJson(wb.file) : null);
        let releaseStore = null;
        let codexMeta = null;
        if (activeOp.outcome === 'installed') {
          if (!options?.disableReleaseStore && options?.repo && expected?.tag && expected?.sha) {
            captureReleaseStoreRollback(prog);
          }
          releaseStore = publishToReleaseStore(options, expected, { places: resolvedPlaces });
          const recCodex = finalizeRecoveredStoreCodex(pf, prog, resolvedPlaces, releaseStore);
          if (!recCodex.ok) {
            return { failedRecovery: recCodex };
          }
          resolvedPlaces = recCodex.places;
          codexMeta = recCodex.codexMeta;
        }
        ensureRecoveredProgress(pf, prog, { outcome: activeOp.outcome, resolvedPlaces, resolvedWorkbench });
        if (resolvedPlaces.length && (!Array.isArray(activeOp.places) || !activeOp.places.length || codexMeta)) {
          try {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.places = resolvedPlaces;
              if (resolvedWorkbench) op.workbench = resolvedWorkbench;
              if (codexMeta) Object.assign(op, codexMeta);
            });
          } catch { /* ignore */ }
        }
        return { resolvedPlaces, resolvedWorkbench, releaseStore, codexMeta };
      }, {
        reclaim: true,
        operationId: activeOp.id,
        bootUuid: activeOp.bootUuid,
        reclaimOptions: { callerOperationId: activeOp.id, operation: activeOp },
      });
      if (recovered.failedRecovery) {
        return {
          ...result,
          code: 1,
          outcome: recovered.failedRecovery.outcome,
          reason: recovered.failedRecovery.reason,
          places: recovered.failedRecovery.places,
        };
      }
      if (switchedToPriorOp && !options.operationId && options.mode !== 'rollback') {
        try {
          closeOperation(wb.root, activeOp.id, {
            outcome: activeOp.outcome,
            exitKind: 'handedOver',
            collected: true,
            removeActiveFile: true,
          });
        } catch { /* ignore */ }
        const next = await continueRequestedTag(activeOp.id);
        if (next) return next;
      }
      const recoveredWarnings = activeOp.outcome === 'installed' && Array.isArray(activeOp.workbenchWarnings) && activeOp.workbenchWarnings.length
        ? activeOp.workbenchWarnings : null;
      return {
        ...result,
        places: recovered.resolvedPlaces,
        ...(recovered.resolvedWorkbench ? { workbench: recovered.resolvedWorkbench } : {}),
        ...(recoveredWarnings ? { workbenchWarnings: recoveredWarnings } : {}),
        ...(recovered.releaseStore ? { releaseStore: recovered.releaseStore } : {}),
        ...(recovered.releaseStore?.entrypointWarnings?.length ? { entrypointWarnings: recovered.releaseStore.entrypointWarnings } : {}),
        ...(recovered.codexMeta ?? {}),
        code: activeOp.outcome === 'installed' || (options.mode === 'rollback' && activeOp.outcome === 'rolled-back') ? 0 : 1,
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
        let resolvedPlaces = hydrateFinalPlaces(latestOp ?? activeOp, prog, postRes.places);
        const resolvedWorkbench = prog?.workbench?.active ?? (fs.existsSync(wb.file) ? readJson(wb.file) : null);
        let releaseStore = null;
        let codexMeta = null;
        if (postRes.outcome === 'installed') {
          if (!options?.disableReleaseStore && options?.repo && expected?.tag && expected?.sha) {
            captureReleaseStoreRollback(prog);
          }
          releaseStore = publishToReleaseStore(options, expected, { places: resolvedPlaces });
          const recCodex = finalizeRecoveredStoreCodex(pf, prog, resolvedPlaces, releaseStore);
          if (!recCodex.ok) {
            return {
              ...result,
              code: 1,
              outcome: recCodex.outcome,
              reason: recCodex.reason,
              places: recCodex.places,
            };
          }
          resolvedPlaces = recCodex.places;
          codexMeta = recCodex.codexMeta;
        }
        ensureRecoveredProgress(pf, prog, { outcome: postRes.outcome, resolvedPlaces, resolvedWorkbench });
        if (latestOp?.open && ((resolvedPlaces.length && (!Array.isArray(latestOp.places) || !latestOp.places.length)) || (resolvedWorkbench && !latestOp.workbench) || codexMeta)) {
          try {
            updateOperation(wb.root, activeOp.id, op => {
              if (resolvedPlaces.length) op.places = resolvedPlaces;
              if (resolvedWorkbench) op.workbench = resolvedWorkbench;
              if (codexMeta) Object.assign(op, codexMeta);
            });
          } catch { /* ignore */ }
        }
        if (latestOp?.open) {
          closeOperation(wb.root, activeOp.id, {
            outcome: postRes.outcome,
            exitKind: 'handedOver',
            collected: true,
            removeActiveFile: true,
          });
        }
        const next = await continueRequestedTag(activeOp.id);
        if (next) return next;
        const opWarnings = Array.isArray(latestOp?.workbenchWarnings) && latestOp.workbenchWarnings.length
          ? latestOp.workbenchWarnings
          : (Array.isArray(activeOp.workbenchWarnings) && activeOp.workbenchWarnings.length ? activeOp.workbenchWarnings : null);
        const recoveredWarnings = postRes.outcome === 'installed' ? opWarnings : null;
        return {
          ...result,
          places: resolvedPlaces,
          ...(resolvedWorkbench ? { workbench: resolvedWorkbench } : {}),
          ...(recoveredWarnings ? { workbenchWarnings: recoveredWarnings } : {}),
          ...(releaseStore ? { releaseStore } : {}),
          ...(releaseStore?.entrypointWarnings?.length ? { entrypointWarnings: releaseStore.entrypointWarnings } : {}),
          ...(codexMeta ?? {}),
          code: postRes.outcome === 'installed' || (options.mode === 'rollback' && postRes.outcome === 'rolled-back') ? 0 : 1,
          outcome: postRes.outcome,
          readyAt: postRes.readyAt,
          publication: postRes.publication,
          finalizedWithoutReplacement: true,
        };
      }
      if (postRes.generationChanged) {
        return { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: postRes.reason };
      }
      if (postRes.mismatch) {
        if (activeOp.outcome === 'installed') {
          const rbPubNum = activeOp.rollbackIntent?.publicationNumber ?? nextRollbackPublicationNumber(wb.root, activeOp, { home: options.home });
          activeOp = recordRollbackIntent(wb.root, activeOp.id, {
            reason: postRes.reason ?? 'не сошлось после записи исхода',
            step: activeOp.stepDeadline?.step ?? activeOp.phase ?? 'final-verify',
            stepLimitSeconds: activeOp.stepDeadline?.limitSeconds ?? null,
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

    // MONO-1090 / MONO-1121: serialize concurrent installers via pack-install.lock only
    // (no temporary per-operation launchd daemon, no global product locks or installer halt).
    keepProductBansOnExit = false;
    const lockOutcome = await withLock(installLock, async installLockHolder => {
      const installLockId = installLockHolder?.lockId ?? null;
      // Only the installing product may bootstrap. Other products remain strict.
      for (const [file, empty] of [[control, { state: 'idle' }], [path.join(root, 'workers.json'), {}]]) {
        if (!fs.existsSync(file)) {
          atomicJson(file, empty);
          if (canonical(readJson(file)) !== canonical(empty)) throw new Error('bootstrap read-back differs');
        }
      }
      const installDir = path.join(root, 'landing/install'), baselineFile = path.join(installDir, `${expected.tag}.json`);
      progressFile = path.join(installDir, `${expected.tag}.progress.json`);
      baseline = fs.existsSync(baselineFile) ? installRecord(baselineFile) : null;
      progress = optional(progressFile, { phase: 'install', intents: [] });
      const persist = () => { atomicJson(progressFile, progress); if (canonical(readJson(progressFile)) !== canonical(progress)) throw new Error('intent read-back differs'); };
      if (baseline) {
        snapshot = baselineSnapshot(root, baseline, expected.version);
        if (progress.pauseActive && !options.checkAdmission) {
          progress.pauseActive = false;
          persist();
        }
        readJson(snapshot);
      }
      saved = readJson(control);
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
      const required = wb ? [...wb.dirs, ...(installedAgents.codex ? [activeCodex] : [])] : [];
      const journalState = readInstallJournalState(root, options.home, {
        removePlaces: options.removePlaces,
        activeTag: expected.tag,
        activeProgress: progress,
        required,
        useProfilePath: Boolean(wb),
      });
      const { history, activeHistory, exclude, removed, isRemoved } = journalState;
      agentPlan = resolveAgentAvailability({
        root, home: options.home, installedAgents, activeCodex,
        removePlaces: options.removePlaces, profiles: options.profiles, journal: journalState,
      });
      const profiles = agentPlan.hasClaude ? claudeProfiles(options.home) : [];
      if (exclude.some(dir => required.some(req => samePathEntry(req, dir)) || wb && agentPlan.codexBinFound && samePathEntry(profilePath(activeCodex), dir)))
        throw new Error('Workbench: нельзя исключить обязательный профиль или Codex');
      result.removedPlaces = removed;
      const discovered = agentPlan.hasClaude
        ? (wb?.dirs ?? [path.join(options.home, '.claude'), ...profiles.filter(dir => claudeEntries({ place: dir }).length), ...options.profiles]).filter(dir => !isRemoved(dir))
        : [];
      places = [...new Map(discovered.map(place => [resolvedLocation(path.resolve(place)), { kind: 'claude', place: path.resolve(place) }])).values()];
      if (agentPlan.hasCodex && agentPlan.codexPlace && !isRemoved(agentPlan.codexPlace)) {
        places.push({ kind: 'codex', place: agentPlan.codexPlace });
        if (places.some(place => resolvedLocation(place.place) === resolvedLocation(places.at(-1).place) && place.kind !== places.at(-1).kind)) throw new Error('Claude and Codex places must be separate directories');
      }
      const remembered = [...activeHistory.flatMap(record => record.places), ...(baseline?.places ?? []), ...(!progress.outcome && progress.workbench?.places ? progress.workbench.places : [])];
      for (const prior of remembered) {
        if (isRemoved(prior.place)) continue;
        if (prior.kind === 'codex' && !agentPlan.codexBinFound && !fs.existsSync(prior.place)) continue;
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
          const expanded = workbenchLocation({ ...options, includeClaude: agentPlan.hasClaude });
          for (const pinned of wb.profiles) {
            const current = expanded.profiles.find(profile => profile.dir === pinned.dir);
            if (!current || canonical(current) !== canonical(pinned))
              throw new Error('Workbench: изменилась папка агентов ' + pinned.dir);
          }
          wb = expanded;
        }
        checkInstallPaths(wb, expected, [...places, ...(agentPlan.hasCodex && agentPlan.codexPlace ? [{ kind: 'codex', place: agentPlan.codexPlace }] : [])]);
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
      if (wb && agentPlan.hasCodex && agentPlan.codexPlace && !places.some(place => place.kind === 'codex' && place.place === agentPlan.codexPlace))
        throw new Error('Workbench: active Codex directory does not match installation record');
      const deferredCodexPlaces = places.filter(p => p.kind === 'codex');
      places = places.filter(p => p.kind !== 'codex');
      if (!places.length && !deferredCodexPlaces.length) {
        throw new Error('не осталось ни одного места установки: нельзя исключить все доступные агенты');
      }
      if (!switchedToPriorOp && (!places.length || !deferredCodexPlaces.length) && isOlderVersion(expected.version, ONE_AGENT_MIN_VERSION)) {
        throw new Error(OLD_VERSION_BOTH_AGENTS_REASON);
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
          !progress.intents.some(intent => intent.place === place.place && intent.result) && !activeHistory.some(record => record.tag !== expected.tag && record.places.some(prior => prior.place === place.place));
        if (!pendingCreate) throw new Error(`remembered place disappeared: ${place.place}; requires --remove-place`);
      }
      const localCopies = () => pluginCopies([...profiles.filter(dir => !isRemoved(dir)), ...places.map(place => place.place)], [], options.env);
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
          path.join(cache, expected.version)];
      }).filter(Boolean))];
      // MONO-1090: No holder polling or launch bans during install; old copies remain intact for running sessions.
      if (activeOp) {
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.replacedPackRoots = [...new Set([...(op.replacedPackRoots ?? []), ...folders])];
          op.productLocks = [];
        });
      }
      result.places = places.map(place => inspectPlace(place, expected));
      // Already updated through Plugin Updates: no cache or marketplace writes.
      const rolesOnly = Boolean(wb && !options.breaking && !options.wave &&
        (progress.outcome || (progress.workbench ? progress.workbench.rolesOnly : !progress.intents.length)) &&
        result.places.every(place => place.verified));
      // Single factual rollback state shared by admission skipping AND execution direction.
      // `--mode rollback` alone never fabricates rollback state or bypasses forward admission.
      const hasFactualRollback = Boolean(
        (progress.phase === 'rollback' && progress.outcome !== 'rolled-back') ||
        resumedIncompleteRollback ||
        activeOp?.rollbackIntent ||
        activeOp?.phase === 'rollback',
      );
      if (options.mode === 'rollback' && !hasFactualRollback) {
        const nothingRes = nothingToRollbackResult();
        if (activeOp && activeOp.open !== false) {
          try {
            closeOperation(wb.root, activeOp.id, {
              outcome: 'nothing-to-rollback',
              exitKind: 'stopped',
              reason: nothingRes.reason,
              removeActiveFile: true,
            });
            activeOp = null;
          } catch { /* best effort */ }
        }
        return nothingRes;
      }
      const resumingRollback = hasFactualRollback;
      let removedTestProducts = [];
      if (wb && !resumingRollback && !options.checkAdmission && expected.tree.has('scripts/workbench-products.mjs')) {
        removedTestProducts = stripTestE2eProducts(wb.root);
        if (removedTestProducts.length) result.removedTestProducts = removedTestProducts;
      }
      // Reject an incomplete operator registry before any plugin replacement.
      // Recovery uses the saved set even if the new input is unavailable.
      const bindings = wb ? installBindings(wb, !resumingRollback && expected.tree.has('scripts/workbench-products.mjs'),
        resumingRollback ? progress.workbench?.previous : undefined) : [];
      const watcherOwners = new Map(bindings.map(binding => [productFolder(products, binding.product), binding]));
      const watcherPaths = new Map(bindings.map(({ product, productRoot }) =>
        [productFolder(products, product), configFile(productRoot)]));
      for (const [dir, config] of Object.entries(options.watcherConfigs)) {
        if (watcherPaths.has(dir) && !samePath(config, watcherPaths.get(dir)))
          throw new Error('Workbench: watcher config does not match product ' + dir);
      }
      const releaseVerificationCache = new Set();
      const admit = (action, inspections = result.places, current = before) =>
        resumingRollback && !options.checkAdmission ? action() : withPackAdmission(options, expected, current, inspections, installLock, action, overrides, { baseline, progress, history, wb: Boolean(wb), ensureTag: releaseRepo.ensureTag, requireLocalRecord: Boolean(options.config || !releaseRepo.temporary), verifiedCache: releaseVerificationCache });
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
          step: activeOp.stepDeadline?.step ?? activeOp.phase ?? null,
          stepLimitSeconds: activeOp.stepDeadline?.limitSeconds ?? null,
          publicationNumber: nextRollbackPubNum,
          attempt: (activeOp.rollbackIntent?.attempt ?? 0) + 1,
          priorVersion: priorObj?.version ?? null,
          priorPackRoots: priorObj?.packRoots ?? null,
        });
      };
      // Refuse before creating install intent or replaying a closed wave. The
      // final check below also covers time spent verifying the wave.
      admit(() => {});
      // MONO-1090: Mark older unfinished tag progress journals as superseded ONLY AFTER confirming
      // this run is real work (never during `--check-admission` or `nothing-to-rollback`).
      if (!options.checkAdmission && fs.existsSync(installDir)) {
        for (const file of fs.readdirSync(installDir).filter(name => name.endsWith('.progress.json') && name !== `${expected.tag}.progress.json`).sort()) {
          const unfinishedFile = path.join(installDir, file);
          let unfinished;
          try { unfinished = readJson(unfinishedFile); } catch { continue; }
          if (['installed', 'rolled-back', 'superseded'].includes(unfinished?.outcome) && !unfinished?.pauseActive) continue;
          unfinished.pauseActive = false;
          if (!['installed', 'rolled-back', 'superseded'].includes(unfinished.outcome)) {
            unfinished.outcome = 'superseded';
            unfinished.supersededBy = expected.tag;
            unfinished.supersededAt = new Date().toISOString();
          }
          atomicJson(unfinishedFile, unfinished);
        }
      }
      const drainArgs = { root, config: options.config, 'install-sha': expected.sha, worktree: options.repo };
      // close writes its archive before removing pending records. Finish that
      // committed cleanup before quiescence counts the same landing twice.
      // An archived wave covers its original places. Additional profiles are
      // reconciled below without asking an already closed wave to verify again.
      const wavePlaces = baseline ? result.places.filter(place => readJson(baselineFile).places.some(prior => prior.place === place.place)) : result.places;
      const closedWave = !resumingRollback && options.wave && await replayClosedWave(drainArgs, wavePlaces, host.closeDrain);
      const quiescence = () => verifyInstallQuiescence(root, roots, options.config, options.wave, benchOptions);
      if (options.breaking) quiescence();
      if (options.mode !== 'rollback') {
        const liveWorkers = findLiveLegacyWorkers(options, root, roots, benchOptions);
        if (liveWorkers.length) {
          const names = liveWorkers.map(({ issue, dir }) => `${issue} (${path.basename(dir)})`).join(', ');
          throw new Error(`нельзя установить Mono: работает старый исполнитель ${names}`);
        }
      }
      recordProductCatalog(products, { home: options.home, env: options.env });
      linkShortName(options.home);
      // MONO-1484: Snapshot running legacy watchers across all known product roots so install stops them without restarting.
      for (const dir of roots) {
        const configured = dir === root ? options.config : options.watcherConfigs[dir];
        const recorded = [...new Set(Object.values(readJson(path.join(dir, 'workers.json'))).map(row => settingsFile(currentName(row.config))).filter(value => path.isAbsolute(value ?? '')))];
        const registered = watcherPaths.get(dir);
        const config = configured ?? registered ?? (recorded.length === 1 ? recorded[0] : null);
        if (registered && config && (!samePath(registered, config) || (fs.existsSync(config) && fs.realpathSync(config) !== currentName(config))))
          throw new Error('Workbench: watcher config does not match product ' + dir);
        if (path.isAbsolute(config ?? '') && fs.existsSync(config)) {
          if (watcherOwners.has(dir)) checkWatcher(watcherOwners.get(dir), config);
        }
      }
      const runningWatchers = detectRunningWatchers({
        roots: [...new Set([...roots, ...recordedProducts(options)])], products, root, options, host, watcherPaths, readArgv: benchOptions.readArgv,
      });
      const watcherProcessKey = w => `${w.pid}\0${w.procStart ?? ''}`;
      const stoppedWatcherIdentities = new Set();
      const prevReleasePointer = (() => {
        try { return readCurrentRelease(releasesRoot, { verify: false }); }
        catch { return null; }
      })();
      const prevReleaseCommit = prevReleasePointer?.commit ?? null;
      let releaseStorePublished = null;
      let releaseStoreRolledBack = false;
      const rollbackReleaseStoreIfPublished = () => {
        if (releaseStoreRolledBack) return null;
        const rb = progress.releaseStoreRollback ?? activeOp?.releaseStoreRollback ?? (releaseStorePublished ? {
          releasesRoot,
          hadPointer: Boolean(prevReleasePointer),
          prevCommit: prevReleaseCommit,
          publishedCommit: expected.sha,
          publishedSequence: releaseStorePublished.sequence ?? null,
        } : null);
        if (!rb) return null;
        releaseStoreRolledBack = true;
        const ptrErr = rollbackReleaseStorePointer(rb);
        if (ptrErr) progress.reason = progress.reason ? `${progress.reason}; ${ptrErr}` : ptrErr;
        return ptrErr;
      };
      const previousState = place => {
        const versions = [...new Set(place.entries.map(row => row.version))];
        let prior = null;
        try {
          if (versions.length > 1) throw new Error('multiple previous versions');
          if (versions.length) prior = target('v' + versions[0]);
          if (prior && place.entries.some(row => row.gitCommitSha !== prior.sha))
            throw new Error(`previous commit differs from release tag: found ${place.entries.map(row => row.gitCommitSha).join(',')}, expected ${prior.sha}`);
        } catch (error) {
          throw new Error(`${versionContext(place, expected, versions.join(','))}: ${error.message}`, { cause: error });
        }
        const profileRecords = profilePins(place);
        const projectScope = place.workbenchProject ? { workbenchProject: place.workbenchProject } : {};
        if (place.workbenchProject) {
          const row = claudeEntries(place).find(entry => entry.projectPath === place.workbenchProject);
          const { tag, version, sha } = target('v' + row.version);
          if (row.gitCommitSha !== sha || !path.isAbsolute(row.installPath)) throw new Error('Workbench: неверная версия проекта');
          projectScope.project = { tag, version, sha, folder: row.installPath };
        }
        return { ...projectScope, kind: place.kind, place: place.place, existed: fs.existsSync(place.place), previous: prior ? { tag: prior.tag, version: prior.version, sha: prior.sha, folders: place.entries.map(row => row.installPath) } : null, profileRecords };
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
      const effectiveCodex = deferredCodexPlaces[0]?.place ?? null;
      if (wb && (!progress.workbench || progress.outcome)) {
        progress.workbench = {
          ...beginWorkbench(wb, priorStates ?? before.map(previousState)),
          rolesOnly,
          codex: effectiveCodex,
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
      const codexMatches = progress.workbench?.codex === effectiveCodex ||
        (switchedToPriorOp && effectiveCodex === null && progress.workbench?.codex === activeCodex);
      if (progress.workbench && (!wb || wb.productRoot !== progress.workbench.productRoot || !codexMatches))
        throw new Error('Workbench: resume the installation with the original product settings');
      progress.removedPlaces = removed;
      if (wb && !progress.outcome && progress.workbench) {
        withInstallerSettings(options, installLock, () => retireWorkbenchPlaces(wb, progress.workbench, isRemoved, persist));
      }
      const recovery = (progress.workbench?.places ?? baseline.places).filter(place => place.kind !== 'codex');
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
        activeOp = updateOperation(wb.root, activeOp.id, op => {
          op.locksTaken = false;
          op.holdU3 = false;
          op.launchesClosed = false;
          op.phase = hasFactualRollback ? 'rollback' : 'replace';
          if (!Object.keys(op.previousControl ?? {}).length) op.previousControl = prevControlMap;
          if (!op.preOpPlacesSha256 && Object.keys(preOpPlacesMap).length) op.preOpPlacesSha256 = preOpPlacesMap;
          if (!op.preOpReadySha256 && preOpReadySha) op.preOpReadySha256 = preOpReadySha;
        });
        progress.operationId = activeOp.id;
        if (hasFactualRollback) {
          progress.phase = 'rollback';
          const originReason = activeOp.rollbackOrigin?.reason ?? activeOp.rollbackIntent?.originalReason ?? activeOp.rollbackIntent?.reason;
          if (originReason) progress.reason = originReason;
          persist();
        }
      }
      // MONO-1090: No U3 hook injection, no history scans, no jq/Claude-version check,
      // and no installer halt on control.json (owner halt stays untouched).
      if (!hasFactualRollback && progress.outcome === 'rolled-back') { progress.phase = 'install'; delete progress.reason; delete progress.releaseStoreRollback; }
      if (progress.outcome === 'installed') { delete progress.releaseStoreRollback; }
      delete progress.outcome;
      progress.pauseActive = false;
      persist();
      let completed = false;
      const apply = (place, desired) => {
        if (rolesOnly) throw new Error('Workbench: plugin changed during role preparation');
        const { verified: pinOnly } = inspectPlace(place, desired, false);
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
          if (!pinOnly && progress.phase === 'rollback' && options.breaking) quiescence();
          if (activeOp && !activeOp.startedReplacement) {
            activeOp = updateOperation(wb.root, activeOp.id, op => {
              op.startedReplacement = true;
              op.phase = progress.phase === 'rollback' ? 'rollback' : 'replace';
            });
          }
          if (!pinOnly) put(place, desired, options.env, original, pinHooks);
          else {
            const env = { ...options.env, CLAUDE_CONFIG_DIR: place.place };
            pinClaude(place, desired.tag, env, original, pinHooks);
            run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
          }
        }
        catch (error) { intent.error = error.message; persist(); throw error; }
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
              const intent = apply(place, desired);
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
          } catch (error) { if (!rollback || error.waiting || error.rollbackIncomplete) throw error; errors.push(`${place.place}: ${error.message}`); }
        }
        result.places = plan.map(({ place, desired, inspected }) => desired ? observe(place, desired) : inspected);
        if (errors.length) throw new Error(errors.join('; '));
        const failed = result.places.find(place => !place.verified && place.expected !== null);
        if (failed) throw new Error('final all-place verification differs: ' + failed.error);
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
              retainedChecks.push({ place: retPlace, inspected: retObs });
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
        const skipFresh = shouldSkipFreshCalls(options);
        if (!skipFresh) {
          const cwd = mkdtempNoIndex(os.tmpdir(), 'mono-fresh-');
          try {
            for (const place of result.places) {
              if (place.verified) {
                if (typeof options.onBeforeFresh === 'function') {
                  options.onBeforeFresh({ place, activeOp });
                }
                fresh(place, place, options.env, cwd, options.home, { skipFresh });
              }
            }
            for (const { place: retPlace, inspected: retInspected } of retainedChecks) {
              if (typeof options.onBeforeFresh === 'function') {
                options.onBeforeFresh({ place: retInspected, activeOp, retained: true });
              }
              try {
                fresh(retPlace, retInspected, options.env, cwd, options.home, { skipFresh });
              } catch (err) {
                const incReason = `возврат не завершён: свежая сессия сохранённого профиля ${retPlace.place}: ${err.message}`;
                if (activeOp) markRollbackIncomplete(incReason);
                throw Object.assign(new Error(incReason), { rollbackIncomplete: Boolean(activeOp) });
              }
            }
          }
          finally { fs.rmSync(cwd, { recursive: true, force: true }); }
        }
      }
      // MONO-1090: Final integrity verification of files/records before atomic decision
      // (no installer halt, no product locks, no holder polling).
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

        if (typeof options.onBeforeFinalCheck === 'function') {
          await options.onBeforeFinalCheck({
            outcome: targetOutcome,
            op: activeOp,
            places: result.places,
            control,
            locks: [],
            installLock,
            pass: 0,
          });
        }
        const ver = verifyBeforeDecision({
          root: wb.root,
          opId: activeOp.id,
          expectedPubNumber,
          expectedAttempt,
          expectedPlacesSha256: expectedSnap.placesSha256,
          expectedReadySha256,
          hasPublication,
          progressFile,
          expectedProgressPhase: isRollback ? 'rollback' : 'install',
          installLock,
          expectedInstallLockId: installLockId,
          verifyPlace: options.verifyFinalPlace ?? null,
        });
        if (ver.generationChanged) {
          return { aborted: true, result: { ...result, code: 1, outcome: 'stopped', generationChanged: true, reason: ver.reason } };
        }
        if (ver.mismatch || !ver.ok) {
          if (!isRollback) throw new Error(ver.reason);
          return { aborted: true, result: markRollbackIncomplete('возврат не завершён: ' + ver.reason) };
        }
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
          bans: { monoControl: null, locks: [] },
          installLock,
          expectedInstallLockId: installLockId,
        });
        if (typeof options.onAfterDecision === 'function') {
          await options.onAfterDecision({ op: activeOp, outcome: targetOutcome });
        }
        decidedFinalMeta = { expectedPubNumber, expectedAttempt };
        return { aborted: false, decided: true, expectedPubNumber, expectedAttempt };
      }

      try {
        if (progress.phase !== 'rollback' && options.wave && !closedWave) {
          if ((await host.verifyDrain(drainArgs, { underInstallLocks: true })).code !== 0) throw new Error('landing-drain verify refused installation');
        }
        let wbHasFileRoles = false;
        let soleCodexInstalled = false;
        if (progress.phase !== 'rollback') {
          let admitted = false, verifyWorkbench;
          try {
            const current = places.map(place => ({ ...place, entries: readPlaceEntries(place) }));
            const inspections = places.map(place => inspectPlace(place, expected));
            admit(() => {
              if (canonical(workbenchLocation({ ...options, includeClaude: agentPlan.hasClaude })) !== canonical(wb))
                throw new Error('Workbench: product changed during installation');
              if (wb) checkInstallPaths(wb, expected, [...places, ...deferredCodexPlaces]);
              admitted = true;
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
                verifyWorkbench = publishWorkbench(wb, progress.workbench, persist, result.places, expected, {
                  knownOrchestrators: knownSessionIds,
                  selectedAt,
                  codexIncompatibleWithPrior,
                  codexDeferred: codexOutsideWorkbench,
                });
                wbHasFileRoles = Boolean(verifyWorkbench.hasFileRoles);
                if (verifyWorkbench.warnings?.length) result.workbenchWarnings = verifyWorkbench.warnings;
              }
              if (activeOp) {
                activeOp = updateOperation(wb.root, activeOp.id, op => {
                  op.phase = 'pointer';
                  op.publicationNumber = progress.workbench.publicationNumber ?? op.publicationNumber;
                  op.packRoots = progress.workbench.target?.packRoots ?? op.packRoots;
                  if (progress.workbench.pub0Reserve) op.pub0Reserve = progress.workbench.pub0Reserve;
                  if (result.workbenchWarnings?.length) op.workbenchWarnings = result.workbenchWarnings;
                  else delete op.workbenchWarnings;
                });
              }
            }, inspections, current);
            // Persist previous current.json BEFORE switching it so any failure (including
            // inside publishToReleaseStore or sole-Codex installation) rolls back all pointers.
            if (!options?.disableReleaseStore && options?.repo && expected?.tag && expected?.sha) {
              const rb = captureReleaseStoreRollback(progress);
              persist();
              if (activeOp) {
                try { activeOp = updateOperation(wb.root, activeOp.id, op => { op.releaseStoreRollback = rb; }); } catch { /* ignore */ }
              }
            }
            // Publish installed release into side-by-side store (~/.mono/releases/current.json)
            // so #735/#737 task entries resolve new tasks to the new version while keeping running tasks pinned.
            releaseStorePublished = publishToReleaseStore(options, expected, {
              places: [...places, ...deferredCodexPlaces],
              excludePlaces: removed,
            });
            if (releaseStorePublished) {
              result.releaseStore = releaseStorePublished;
              if (releaseStorePublished.entrypointWarnings?.length) {
                result.entrypointWarnings = releaseStorePublished.entrypointWarnings;
              }
              if (progress.releaseStoreRollback) {
                progress.releaseStoreRollback.publishedSequence = releaseStorePublished.sequence ?? null;
                persist();
                if (activeOp) {
                  try {
                    activeOp = updateOperation(wb.root, activeOp.id, op => {
                      op.releaseStoreRollback = progress.releaseStoreRollback;
                    });
                  } catch { /* ignore */ }
                }
              }
            }
            // When Codex is the only agent, installing its entrypoint is part of the main
            // transaction: any failure throws here and triggers the normal full rollback.
            if (!places.length && deferredCodexPlaces.length) {
              if (!releaseStorePublished?.releaseDir) {
                throw new Error('не удалось опубликовать релиз Codex в хранилище выпусков');
              }
              const updatedCodexResults = installCodexViaReleaseStore(deferredCodexPlaces, {
                options, expected, releaseStore: releaseStorePublished,
              });
              const codexNote = buildCodexNote(updatedCodexResults, agentPlan.codexFromRecordWithoutBin);
              result.places = updatedCodexResults;
              result.codexDeferred = false;
              result.codexStatus = 'updated';
              result.codexActualVersion = expected.version;
              if (codexNote) result.codexDeferredReason = codexNote;
              if (progress.workbench) {
                progress.workbench.codexDeferred = false;
                if (codexNote) progress.workbench.codexDeferredReason = codexNote;
                else delete progress.workbench.codexDeferredReason;
                progress.workbench.codexActualVersion = expected.version;
              }
              persist();
              if (wb) try { setPublicationCodexDeferred(wb.root, false, { home: options.home }); } catch { /* ignore */ }
              soleCodexInstalled = true;
            }
            // MONO-1484: Stop any running legacy watchers without starting a new one.
            if (runningWatchers.length) {
              const stoppedWatchers = [];
              for (const w of runningWatchers) {
                const watcherArgs = Array.isArray(w.argv) && w.argv.length
                  ? [...w.argv]
                  : ['--root', w.root, ...(w.config ? ['--config', w.config] : [])];
                await host.stopWatcher({
                  ...options, root: w.root, config: w.config, argv: watcherArgs, runningWatcher: w,
                });
                stoppedWatcherIdentities.add(watcherProcessKey(w));
                stoppedWatchers.push({ root: w.root, config: w.config, argv: watcherArgs, stopped: true, restarted: false });
              }
              result.watchers = stoppedWatchers;
            }
            if (typeof options.onAfterSwitch === 'function') {
              await options.onAfterSwitch({ expected, progress, result });
            }
            if (wb) {
              result.workbench = withInstallerSettings(options, installLock, verifyWorkbench);
              if (result.workbench) result.agentRoles = countWorkbenchAgentFiles(wb, result.workbench);
            }
          }
          catch (error) {
            if (!admitted) {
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
          if (wb) withInstallerSettings(options, installLock, () => {
            if (hasWorkbenchPrevious) {
              reconcile(true);
              const priorObj = progress.workbench?.previous ? JSON.parse(progress.workbench.previous) : null;
              const priorSha = priorObj?.version ? (() => { try { return target('v' + priorObj.version).sha; } catch { return null; } })() : null;
              restoreWorkbench(wb, progress.workbench, {
                publishRollbackPub: true,
                forcedNumber: activeOp?.rollbackIntent?.publicationNumber ?? null,
                knownOrchestrators: knownSessionIds,
                rollbackOf: progress.workbench.publicationNumber ?? null,
                packSha256: priorSha,
              });
            } else {
              restoreWorkbench(wb, progress.workbench);
              reconcile(true);
            }
          });
          else reconcile(true);
          if (wb) try {
            if (recovery.some(place => !place.previous)) throw new Error('нет прежней версии для части профилей');
            withInstallerSettings(options, installLock, () => {
              const { retained = [], active } = progress.workbench;
              if (active) for (const place of retained)
                result.places.push(inspectPlace(place, target('v' + active.version)));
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
            const ptrErr = rollbackReleaseStoreIfPublished();
            if (activeOp) {
              try {
                closeOperation(wb.root, activeOp.id, { outcome: 'not-installed', exitKind: 'stopped', reason: error.message, removeActiveFile: true });
              } catch { /* best effort */ }
            }
            throw new Error(reason + '. Workbench: ' + error.message + (ptrErr ? '; ' + ptrErr : '') + '. Повторите полную установку.');
          }
          rollbackReleaseStoreIfPublished();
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
        const rollbackCode = options.mode === 'rollback' ? 0 : 1;
        if (progress.phase === 'rollback') delete result.workbenchWarnings;
        Object.assign(result, { code: progress.phase === 'rollback' ? rollbackCode : 0, outcome: progress.phase === 'rollback' ? 'rolled-back' : 'installed', ...(progress.reason ? { reason: progress.reason } : {}) });
        delete progress.startedPlaces;
        delete progress.startedAt;
        // MONO-1090: No installer halt or product locks to release; control.json stays untouched.
        progress.pauseActive = false;
        persist();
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
          const readyClk = readMonotonicClock({ readClock: options.readClock, retries: 2 });
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.readyAt = readyAtIso;
            op.readyClock = readyClk.ok ? readyClk.reading : null;
            if (readyClk.ok && readyClk.reading?.bootUuid && !op.bootUuid) op.bootUuid = readyClk.reading.bootUuid;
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
        if (result.outcome === 'installed' && wb && result.workbench && !wbHasFileRoles) {
          try {
            const archived = archiveLegacyAgentFiles({
              location: wb, ready: result.workbench, productRoots: roots,
              ...(options.now !== undefined ? { now: options.now } : {}),
            });
            if (archived.archivedCount > 0 || archived.keptCount > 0 || archived.errors?.length) result.agentFilesArchived = archived;
            result.agentRoles = countWorkbenchAgentFiles(wb, result.workbench);
          } catch (error) {
            result.agentFilesArchived = { archiveDir: null, archivedCount: 0, keptCount: 0, errors: [error?.message ?? String(error)] };
          }
        }
        if (activeOp && typeof options.onAfterBanStep === 'function') {
          await options.onAfterBanStep({ step: 'write-progress-outcome' });
        }
        // MONO-1090: Codex reads the release store (`current.json` + stable `mono-entry`), so running
        // ChatGPT/Codex processes never hold it back. Sole-Codex installs already ran inside the
        // main transaction above; here another agent (Claude) is installed so Codex may defer on error.
        let codexUpdateMeta = {};
        if (deferredCodexPlaces.length && !soleCodexInstalled) {
          if (result.outcome === 'installed' && releaseStorePublished?.releaseDir) {
            try {
              const updatedCodexResults = installCodexViaReleaseStore(deferredCodexPlaces, {
                options, expected, releaseStore: releaseStorePublished,
              });
              const codexNote = buildCodexNote(updatedCodexResults, agentPlan.codexFromRecordWithoutBin);
              result.places = [...result.places, ...updatedCodexResults];
              result.codexDeferred = false;
              result.codexStatus = 'updated';
              result.codexActualVersion = expected.version;
              if (codexNote) result.codexDeferredReason = codexNote;
              progress.places = result.places;
              if (progress.workbench) {
                progress.workbench.codexDeferred = false;
                if (codexNote) progress.workbench.codexDeferredReason = codexNote;
                else delete progress.workbench.codexDeferredReason;
                progress.workbench.codexActualVersion = expected.version;
              }
              persist();
              if (wb) try { setPublicationCodexDeferred(wb.root, false, { home: options.home }); } catch { /* ignore */ }
              codexUpdateMeta = {
                codexOutsideWorkbench: Boolean(codexOutsideWorkbench),
                codexDeferred: false,
                codexStatus: 'updated',
                codexActualVersion: expected.version,
                ...(codexNote ? { codexDeferredReason: codexNote } : {}),
                places: result.places,
              };
            } catch (err) {
              const codexLocal = inspectCodexLocalState(effectiveCodex ?? activeCodex);
              result.codexDeferred = true;
              result.codexStatus = 'deferred';
              result.codexDeferredReason = err?.message ?? 'Codex отложен';
              if (codexLocal.activeVersion) result.codexActualVersion = codexLocal.activeVersion;
              if (progress.workbench) {
                progress.workbench.codexDeferred = true;
                progress.workbench.codexDeferredReason = result.codexDeferredReason;
                if (codexLocal.activeVersion) progress.workbench.codexActualVersion = codexLocal.activeVersion;
              }
              persist();
              codexUpdateMeta = {
                codexOutsideWorkbench: Boolean(codexOutsideWorkbench),
                codexDeferred: true,
                codexStatus: 'deferred',
                codexDeferredReason: result.codexDeferredReason,
                ...(codexLocal.activeVersion ? { codexActualVersion: codexLocal.activeVersion } : {}),
                places: result.places,
              };
            }
          } else if (codexOutsideWorkbench && activeOp) {
            const codexLocal = inspectCodexLocalState(effectiveCodex ?? activeCodex);
            result.codexDeferred = true;
            result.codexStatus = 'deferred';
            result.codexDeferredReason = 'Codex отложен';
            if (codexLocal.activeVersion) result.codexActualVersion = codexLocal.activeVersion;
            progress.workbench.codexDeferred = true;
            progress.workbench.codexDeferredReason = 'Codex отложен';
            if (codexLocal.activeVersion) progress.workbench.codexActualVersion = codexLocal.activeVersion;
            persist();
            codexUpdateMeta = { codexOutsideWorkbench: true, codexDeferred: true, codexStatus: 'deferred', codexDeferredReason: 'Codex отложен', ...(codexLocal.activeVersion ? { codexActualVersion: codexLocal.activeVersion } : {}), places: result.places };
          }
        } else if (soleCodexInstalled) {
          codexUpdateMeta = {
            codexOutsideWorkbench: Boolean(codexOutsideWorkbench),
            codexDeferred: false,
            codexStatus: 'updated',
            codexActualVersion: expected.version,
            ...(result.codexDeferredReason ? { codexDeferredReason: result.codexDeferredReason } : {}),
            places: result.places,
          };
        }
        if (progress.releaseStoreRollback) {
          delete progress.releaseStoreRollback;
          persist();
        }
        if (activeOp) {
          activeOp = updateOperation(wb.root, activeOp.id, op => {
            op.places = result.places;
            if (result.workbench) op.workbench = result.workbench;
            if (result.outcome !== 'installed') delete op.workbenchWarnings;
            if (Object.keys(codexUpdateMeta).length) Object.assign(op, codexUpdateMeta);
          });
          closeOperation(wb.root, activeOp.id, {
            outcome: result.outcome,
            exitKind: 'handedOver',
            collected: true,
            removeActiveFile: true,
          });
        }
        completed = true;
        if (result.outcome === 'installed') {
          const knowsNewHome = () => {
            const before = baseline.places.map(place => place.previous?.tag).filter(Boolean);
            // On a repeat of the same tag only the installation record tells what was here before it.
            return prevReleaseCommit && (prevReleaseCommit !== expected.sha || before.length > 0) && fs.existsSync(path.join(releasesRoot, prevReleaseCommit, 'scripts/mono-home.mjs')) &&
              [expected, ...before.map(target)].every(({ tree }) => tree.has('scripts/mono-home.mjs'));
          };
          const moveWatchersPath = () => path.join(currentName(root), 'landing/install/move-watchers.json');
          // Stop any remaining legacy watcher before renaming ~/.mono-agent-workflow -> ~/.mono, and never restart it.
          let asked = false, stopped = false, moveFailure = 'сторож Mono не остановился';
          const blocked = () => (knowsNewHome() ? monoFolderUser(options, roots) : 'прежняя версия Mono ещё не знает новую папку') ??
            (stopped ? null : (asked = true, moveFailure));
          let settled = settleHome(options.home, blocked);
          if (asked) {
            let stopping = false;
            try {
              const inside = resolvedLocation(monoHome(options.home)) + path.sep;
              const remaining = detectRunningWatchers({ roots: recordedProducts(options), products, root, options, host, watcherPaths, readArgv: benchOptions.readArgv })
                .filter(w => resolvedLocation(w.root).startsWith(inside) && !stoppedWatcherIdentities.has(watcherProcessKey(w)));
              stopping = true;
              const extraStopped = [];
              for (const w of remaining) {
                await host.stopWatcher({ root: w.root, config: w.config, argv: w.argv, runningWatcher: w });
                stoppedWatcherIdentities.add(watcherProcessKey(w));
                extraStopped.push({ root: w.root, config: w.config, argv: w.argv, stopped: true, restarted: false });
              }
              if (extraStopped.length) result.watchers = [...(result.watchers ?? []), ...extraStopped];
              stopped = true;
            } catch (error) {
              moveFailure = stopping
                ? 'сторож Mono не остановился'
                : error?.waiting
                  ? 'не удалось прочитать список процессов'
                  : `не удалось проверить сторожей: ${error?.message || String(error)}`;
            }
            settled = settleHome(options.home, blocked);
          }
          fs.rmSync(moveWatchersPath(), { force: true });
          if (settled) result.monoHome = settled;
        }
        return result;
      } finally {
        if (!completed && activeOp && progress.phase === 'rollback' && hasWorkbenchPrevious && activeOp.open !== false) {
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
        if (!completed && activeOp) {
          settleOpenOp('stopped');
        }
      }
    }, {
      reclaim: true,
      operationId: activeOp?.id ?? null,
      bootUuid: activeOp?.bootUuid,
      reclaimOptions: activeOp ? { callerOperationId: activeOp.id, operation: activeOp } : null,
    });
    if (lockOutcome?.outcome === 'rolled-back' || lockOutcome?.outcome === 'installed') {
      const next = await continueRequestedTag(activeOp?.id ?? result.finishedPriorOperation);
      if (next) return next;
    }
    return lockOutcome;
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

function freshAgy(bin, place, pluginDir, desired, env, home, expectedDigest, { skipFresh = false } = {}) {
  if (skipFresh) return;
  const resolvedHome = agyHomeFor(place, home);
  checkAgyLogin(bin, place, env, resolvedHome, desired);
  const probeSkill = fs.statSync(path.join(pluginDir, 'skills/delivery/SKILL.md'), { throwIfNoEntry: false })?.isFile()
    ? 'delivery' : 'ship';
  const prompt = `Find the installed Mono ${probeSkill} skill in your available skills list in this fresh session. Do not invoke it, do not read files, and do not use tools. Return only JSON {"skill":"${probeSkill}","path":"absolute path to its SKILL.md"}. If unavailable return {"skill":null,"path":null}.`;
  const schema = JSON.stringify({
    type: 'object',
    properties: {
      skill: { type: ['string', 'null'] },
      path: { type: ['string', 'null'] },
    },
    required: ['skill', 'path'],
  });
  const cwd = mkdtempNoIndex(os.tmpdir(), 'mono-fresh-agy-');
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
    const expectedSkillPath = path.join(pluginDir, `skills/${probeSkill}/SKILL.md`);
    const validSkill = loadedSkill === probeSkill || loadedSkill === `mono:${probeSkill}`;
    const pathMatches = Boolean(path.isAbsolute(loadedPath ?? '') && resolvedLocation(loadedPath) === resolvedLocation(expectedSkillPath));
    const loadedFolder = path.isAbsolute(loadedPath ?? '') && loadedPath.endsWith(`${path.sep}skills${path.sep}${probeSkill}${path.sep}SKILL.md`)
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
  const rows = readVerifiedProcesses(host.processes);
  const sessions = [];
  for (const row of rows) {
    const command = /(?:^|[\s/])(agy)(?:\.(?:js|mjs))?(?:\s|$)/.exec(row.command ?? '')?.[1];
    if (!command || row.state?.startsWith('Z')) continue;
    let cwd = null;
    try {
      cwd = host.cwdOf(row.pid);
      if (!path.isAbsolute(cwd ?? '')) throw new Error('absolute process cwd unavailable');
    } catch (error) {
      if (!(host.isLive ? host.isLive(row) : isProcessStillLive(row))) continue;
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

// Cheap local check for callers that wait to retry the Antigravity step: true while a live session may use the plugin.
export function antigravityBusy(home, overrides = {}) {
  const pluginDir = path.join(agyPlaceDir(home), 'plugins', AGY_PLUGIN_NAME);
  try { return agyProcessHolders({ processes: processTable, cwdOf, ...overrides }, pluginDir).holders.length > 0; }
  catch { return true; }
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
  const options = { home: os.homedir(), env: process.env, removePlaces: [], ...withCurrentRoots(input) };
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
  // A delayed step compares the selected version and writes the plugin under the lock of every pointer
  // publication, so it never replaces a version selected meanwhile.
  const whileSelected = action => (options.onlyIfSelected && options.releaseStore
    ? withPointerLock(options.releaseStore.releasesRoot, () => {
      if (readCurrentRelease(options.releaseStore.releasesRoot, { verify: false })?.commit !== expected.sha)
        throw new Error('уже выбрана другая версия Mono');
      return action();
    })
    : action());
  try {
    monoHome(options.home);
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
      // MONO-1090: Supersede an old unfinished Antigravity install intent from a different tag instead of refusing.
      let activeIntent = savedState?.status === 'in-progress' &&
        path.isAbsolute(savedState.place ?? '') &&
        resolvedLocation(savedState.place) === resolvedLocation(placeDir) &&
        savedState.intent?.action === 'install' &&
        typeof savedState.intent.tag === 'string' &&
        typeof savedState.intent.sha === 'string'
        ? savedState.intent : null;
      if (activeIntent && (activeIntent.tag !== expected.tag || activeIntent.sha !== expected.sha)) {
        activeIntent = null;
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
          freshAgy(bin, place, pluginDir, expected, options.env, options.home, ownership.current.digest, { skipFresh: shouldSkipFreshCalls(options) });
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
      linkShortName(options.home);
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
        const releaseStore = publishToReleaseStore(options, expected, { includeAgy: true });
        return base({ code: 0, outcome: 'installed', expected: expected.version, actual: expected.version, folders: [pluginDir], verified: true, ...(releaseStore ? { releaseStore } : {}), ...(releaseStore?.entrypointWarnings?.length ? { entrypointWarnings: releaseStore.entrypointWarnings } : {}) });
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
      linkShortName(options.home);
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
          written = whileSelected(() => installAndPinAgy(bin, place, pluginDir, expected, options.repo, options.env, options.home, {
            skipInstall: ownership.kind === 'interrupted',
            onWrite: () => { wrote = true; },
          }));
          persistState(inProgressState({ written }));
        }
        freshAgy(bin, place, pluginDir, expected, options.env, options.home, written.digest, { skipFresh: shouldSkipFreshCalls(options) });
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
            freshAgy(bin, place, pluginDir, priorRelease, options.env, options.home, restored.digest, { skipFresh: shouldSkipFreshCalls(options) });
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
      const releaseStore = publishToReleaseStore(options, expected, { includeAgy: true });
      return base({ code: 0, outcome: 'installed', expected: expected.version, actual: expected.version, folders: [pluginDir], verified: true, ...(releaseStore ? { releaseStore } : {}), ...(releaseStore?.entrypointWarnings?.length ? { entrypointWarnings: releaseStore.entrypointWarnings } : {}) });
    }, { reclaim: true });
  } catch (error) {
    if (error.waiting || error.code === 'ELOCKED') { // another Antigravity step is writing right now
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

// Canonicalize parent directory aliases (e.g. /var -> /private/var) without resolving a final symlink
// on the profile entry itself, so an excluded symlink pointing to an active profile never excludes it.
const profileEntryLocation = dir => {
  const resolved = path.resolve(dir);
  return path.join(resolvedLocation(path.dirname(resolved)), path.basename(resolved));
};

const isRegularFile = file => {
  try { return Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()); }
  catch { return false; }
};

const isRealDirectory = dir => {
  try { return Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()); }
  catch { return false; }
};

// Removes legacy Mono-generated `# mono-workbench-u3:` PreToolUse and `PreCompact` entries
// ONLY from direct home Claude profiles (`~/.claude` and `~/.claude-*`, with byte-exact backup
// and concurrent-write retry), and neutralizes exact released copies of `defer-auto-compaction.sh`
// under orchestrator roots (`~/.mono/orchestrator/*/hooks/`) without modifying
// product repositories or custom profiles outside `~/.claude*`.
export function cleanupLegacyClaudeU3Hooks({
  home = os.homedir(),
  profileDirs = [],
  orchestratorRoots = [],
  productsRoot = null,
  excludePlaces = [],
  exclude = null,
} = {}) {
  const canonicalHome = home ? resolvedLocation(path.resolve(home)) : null;
  const excludedSet = new Set(excludePlaces.filter(Boolean).map(profileEntryLocation));
  const isExcluded = dir => excludedSet.has(profileEntryLocation(dir)) || Boolean(exclude?.(dir));
  const isDirectHomeClaudeProfile = dir => {
    if (!canonicalHome || !dir || typeof dir !== 'string') return false;
    const resolved = path.resolve(dir);
    const parent = resolvedLocation(path.dirname(resolved));
    const name = path.basename(resolved);
    if (parent !== canonicalHome) return false;
    if (name !== '.claude' && !name.startsWith('.claude-')) return false;
    return isRealDirectory(resolved);
  };
  const settingsTargets = [];
  const seenSettings = new Set();
  const addSettingsFile = file => {
    if (!file || typeof file !== 'string') return;
    const resolved = path.resolve(file);
    // Only regular files enter deduplication so a symlink never shadows its regular target
    // and symlinks themselves are never modified.
    if (!isRegularFile(resolved)) return;
    const key = resolvedLocation(resolved);
    if (seenSettings.has(key)) return;
    seenSettings.add(key);
    settingsTargets.push(resolved);
  };
  const addProfileDir = dir => {
    if (!isDirectHomeClaudeProfile(dir)) return;
    const resolved = path.resolve(dir);
    if (isExcluded(resolved)) return;
    addSettingsFile(path.join(resolved, 'settings.json'));
  };
  for (const dir of profileDirs) addProfileDir(dir);
  if (home && fs.existsSync(home)) {
    try {
      for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
        if (entry.name !== '.claude' && !entry.name.startsWith('.claude-')) continue;
        if (!entry.isDirectory()) continue;
        addProfileDir(path.join(home, entry.name));
      }
    } catch { /* missing or unreadable home is never fatal */ }
  }

  const cleaned = [];
  const warnings = [];
  const errors = [];
  for (const settingsFile of settingsTargets) {
    try {
      const res = removeLegacyU3Hooks(settingsFile, { tag: null, includePreCompact: true, backup: true });
      if (res.error) errors.push({ file: settingsFile, error: res.error });
      else if (res.warning) warnings.push({ file: settingsFile, warning: res.warning });
      else if (res.changed) cleaned.push(res);
    } catch (error) {
      errors.push({ file: settingsFile, error: error.message });
    }
  }

  const hookFiles = [];
  const seenHooks = new Set();
  const addOrchRoot = dir => {
    if (!dir || typeof dir !== 'string') return;
    const hookFile = path.join(path.resolve(dir), 'hooks/defer-auto-compaction.sh');
    if (!isRegularFile(hookFile)) return;
    const key = resolvedLocation(hookFile);
    if (seenHooks.has(key)) return;
    seenHooks.add(key);
    hookFiles.push(hookFile);
  };
  for (const dir of orchestratorRoots) addOrchRoot(dir);
  const orchBase = productsRoot
    ? path.resolve(productsRoot)
    : (home ? path.join(monoHome(path.resolve(home)), 'orchestrator') : null);
  if (orchBase && fs.existsSync(orchBase)) {
    try {
      for (const entry of fs.readdirSync(orchBase, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        addOrchRoot(path.join(orchBase, entry.name));
      }
    } catch { /* missing or unreadable orchestrator base is never fatal */ }
  }

  const neutralizedCompactionHooks = [];
  for (const hookFile of hookFiles) {
    try {
      const res = neutralizeLegacyCompactionHook(hookFile);
      if (res.warning) warnings.push({ file: hookFile, warning: res.warning });
      else if (res.changed) neutralizedCompactionHooks.push(res);
    } catch (error) {
      errors.push({ file: hookFile, error: error.message });
    }
  }
  return { cleaned, neutralizedCompactionHooks, warnings, errors };
}

export async function installPack(input, overrides = {}) {
  const outcomeResult = await installMultiPlace(input, overrides);
  if (!input?.checkAdmission && outcomeResult.outcome === 'installed') {
    const home = input?.home ?? input?.env?.HOME ?? os.homedir();
    const u3Cleanup = cleanupLegacyClaudeU3Hooks({
      home,
      orchestratorRoots: input?.root ? [input.root] : [],
      productsRoot: input?.productsRoot ?? null,
      excludePlaces: [...(outcomeResult.removedPlaces ?? []), ...(input?.removePlaces ?? [])],
    });
    if (u3Cleanup.cleaned.length) outcomeResult.removedLegacyU3Hooks = u3Cleanup.cleaned;
    if (u3Cleanup.neutralizedCompactionHooks.length) outcomeResult.neutralizedCompactionHooks = u3Cleanup.neutralizedCompactionHooks;
    if (u3Cleanup.warnings.length) outcomeResult.legacyHookCleanupWarnings = u3Cleanup.warnings;
    if (u3Cleanup.errors.length) outcomeResult.removedLegacyU3HookErrors = u3Cleanup.errors;
  }
  if (input?.antigravity && !input?.checkAdmission) {
    if (outcomeResult.outcome === 'installed') {
      let agy;
      try {
        agy = await installAntigravity({ ...input, releaseStore: outcomeResult.releaseStore }, overrides);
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
      if (agy.entrypointWarnings?.length) {
        outcomeResult.entrypointWarnings = [...(outcomeResult.entrypointWarnings ?? []), ...agy.entrypointWarnings];
      }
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
  if (!input?.checkAdmission && !input?._fromPackUpdate && !outcomeResult.openOperationId && input?.mode !== 'rollback') {
    try {
      const drainRoot = input?.root
        ? resolvedLocation(path.resolve(input.root))
        : workbenchStateRoot(input?.home ?? os.homedir());
      if (fs.existsSync(path.join(drainRoot, 'workbench/updates/requests'))) {
        const { drainPendingBackgroundUpdates } = await import('./pack-update.mjs');
        const drained = await drainPendingBackgroundUpdates(drainRoot, {
          home: input?.home ?? os.homedir(),
          env: input?.env ?? process.env,
          ...(Object.keys(overrides ?? {}).length ? { installOverrides: overrides } : {}),
          waitForHosts: false,
          ...(input?._drainOverrides ?? {}),
        });
        if (drained.length) outcomeResult.drainedUpdates = drained;
      }
    } catch { /* best effort: direct install outcome stands */ }
  }
  return outcomeResult;
}

export function startDetachedInstall(argv, { root, productsRoot = null, tag = null, version = null, sha = null, mode = null, profiles = [], codexOutsideWorkbench = false, codexIncompatibleWithPrior = false, env = process.env, scriptPath = fileURLToPath(import.meta.url), isPidAlive = undefined, readClock = null } = {}) {
  const realRoot = resolvedLocation(path.resolve(root));
  const readFlagValue = flag => {
    if (!Array.isArray(argv)) return null;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && argv[i + 1]) return argv[i + 1];
      if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
    }
    return null;
  };
  const effectiveMode = mode ?? readFlagValue('--mode');
  const effectiveTag = tag ?? readFlagValue('--tag');
  if (effectiveMode === 'rollback') {
    const rbCheck = checkRollbackNeededBeforeOpen({
      root: realRoot,
      tag: effectiveTag,
      opSupported: true,
      isPidAlive,
      readClock,
    });
    if (rbCheck.status === 'busy') {
      return { code: 1, started: false, outcome: 'stopped', errorCode: 'EOPOPEN', openOperationId: rbCheck.openOperationId, reason: rbCheck.reason };
    }
    if (rbCheck.status === 'nothing-to-rollback') {
      return { code: 0, started: false, outcome: 'nothing-to-rollback', reason: rbCheck.reason };
    }
  }
  const bootSample = readMonotonicClock({ readClock });
  const bootUuid = bootSample.ok ? bootSample.reading.bootUuid : currentBootUuid();
  let opened;
  try {
    opened = createOperation(realRoot, {
      tag,
      version,
      sha,
      mode: 'work',
      productsRoot: productsRoot ? path.resolve(productsRoot) : path.dirname(realRoot),
      profiles,
      bootUuid,
      installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: process.pid },
      currentBootUuid: bootUuid,
      home: env.HOME || os.homedir(),
    });
  } catch (error) {
    if (error.code === 'EOPOPEN') {
      return { code: 1, started: false, outcome: 'stopped', errorCode: 'EOPOPEN', openOperationId: error.operationId, reason: error.message };
    }
    throw error;
  }
  const op = opened.operation;
  if (codexOutsideWorkbench || codexIncompatibleWithPrior) {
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

// Resolve operation root & ID for logging isolated child stderr without throwing.
function resolveIsolatedLogTarget(argv, parsedResult, startedAtMs) {
  let argRoot = null;
  let argOpId = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) { argRoot = argv[++i]; continue; }
    if (argv[i] === '--operation-id' && argv[i + 1]) { argOpId = argv[++i]; continue; }
  }
  let opRoot;
  try {
    opRoot = argRoot
      ? path.resolve(argRoot)
      : workbenchStateRoot(process.env.HOME || os.homedir());
  } catch {
    return null;
  }
  let opId = parsedResult?.operationId ?? argOpId ?? null;
  if (!opId) {
    try { opId = readOperation(opRoot)?.id ?? null; } catch { opId = null; }
  }
  if (!opId) {
    try {
      const opsDir = path.join(opRoot, 'workbench/operations');
      if (fs.existsSync(opsDir)) {
        let best = null;
        for (const name of fs.readdirSync(opsDir)) {
          if (!name.endsWith('.json')) continue;
          const st = fs.lstatSync(path.join(opsDir, name), { throwIfNoEntry: false });
          if (!st?.isFile() || st.mtimeMs < startedAtMs - 1000) continue;
          if (!best || st.mtimeMs > best.mtimeMs) best = { id: name.slice(0, -5), mtimeMs: st.mtimeMs };
        }
        if (best) opId = best.id;
      }
    } catch { /* ignore */ }
  }
  if (!opId || typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) return null;
  return { opRoot, opId };
}

// Lock recovery must not mistake the still-running caller's process group for
// installer descendants. The public CLI always waits on its own isolated group.
async function isolated(argv) {
  const startedAtMs = Date.now();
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
    const stderrCollector = createRedactedStderrCollector({ env: process.env, maxOutputBytes: 256 * 1024 });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { stderrCollector.push(chunk); });
    const logChildStderr = (parsedResult, statusLabel) => {
      const safeStderr = stderrCollector.finish().trim();
      if (!safeStderr && parsedResult) return;
      const targetLog = resolveIsolatedLogTarget(argv, parsedResult, startedAtMs);
      if (!targetLog) return;
      const logFile = agentLogPath(targetLog.opRoot, targetLog.opId);
      const header = `installer child (pid ${child.pid ?? 'unknown'}, exit ${statusLabel})`;
      if (safeStderr) {
        appendAgentLog(logFile, `${header} stderr:\n${safeStderr}`, { env: process.env });
      } else {
        appendAgentLog(logFile, `${header} exited without JSON result`, { env: process.env });
      }
    };
    const forward = signal => { if (Number.isSafeInteger(child.pid) && child.pid > 0) { try { process.kill(-child.pid, signal); } catch { /* child already stopped */ } } };
    const interrupt = () => forward('SIGINT'), terminate = () => forward('SIGTERM');
    const detachSignals = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    child.on('error', error => {
      detachSignals();
      logChildStderr(null, `error: ${error.message}`);
      resolve({ code: 1, outcome: 'stopped', reason: error.message, places: [], holders: [], restart: [], localCopies: [] });
    });
    child.on('close', (code, signal) => {
      detachSignals();
      try {
        const result = JSON.parse(output);
        if (signal || code !== result.code) throw new Error('incomplete installer result');
        logChildStderr(result, signal ?? code);
        resolve(result);
      } catch {
        logChildStderr(null, signal ?? code);
        resolve({ code: 1, outcome: 'stopped', reason: `installer interrupted (${signal ?? code}); open operation remains recorded for recovery by the agent or next Deploy`, places: [], holders: [], restart: [], localCopies: [] });
      }
    });
  });
}

const PACK_BOOL_FLAGS = new Map([
  ['--breaking', 'breaking'],
  ['--wave', 'wave'],
  ['--check-admission', 'checkAdmission'],
  ['--antigravity', 'antigravity'],
  ['--antigravity-only', 'antigravityOnly'],
  ['--background', 'background'],
  ['--detach', 'detach'],
  ['--detached', 'detached'],
  ['--codex-outside-workbench', 'codexOutsideWorkbench'],
  ['--codex-incompatible-with-prior', 'codexIncompatibleWithPrior'],
  ['--skip-fresh', 'skipFresh'],
  ['--side-by-side', 'sideBySide'],
]);
const PACK_VALUE_FLAGS = new Map([
  ['--root', 'root'], ['--repo', 'repo'], ['--source', 'source'], ['--tag', 'tag'], ['--commit', 'commit'],
  ['--config', 'config'], ['--issue', 'issue'],
  ['--operation-id', 'operationId'], ['--operation-status', 'operationStatus'],
  ['--mode', 'mode'], ['--products-root', 'productsRoot'],
  ['--codex-home', 'codexHome'], ['--request-id', 'requestId'],
]);

export function parsePackCliArgs(args) {
  const options = { profiles: [], removePlaces: [], watcherConfigs: {} };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--no-skip-fresh') { options.skipFresh = false; continue; }
    if (PACK_BOOL_FLAGS.has(flag)) { options[PACK_BOOL_FLAGS.get(flag)] = true; continue; }
    if ((flag !== '--profile' && flag !== '--remove-place' && flag !== '--watcher-config' && !PACK_VALUE_FLAGS.has(flag)) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`invalid argument ${flag}`);
    }
    const value = args[++i];
    if (flag === '--profile') options.profiles.push(value);
    else if (flag === '--remove-place') options.removePlaces.push(value);
    else if (flag === '--watcher-config') {
      const separator = value.indexOf('='), wRoot = value.slice(0, separator), cfg = value.slice(separator + 1);
      if (separator < 0 || !path.isAbsolute(wRoot) || !path.isAbsolute(cfg)) throw new Error('--watcher-config requires absolute ROOT=FILE');
      options.watcherConfigs[path.resolve(wRoot)] = cfg;
    } else options[PACK_VALUE_FLAGS.get(flag)] = value;
  }
  return options;
}

async function runPackInstallCli() {
  if (!process.argv.includes('--help') && !process.argv.includes('--detach') && !process.argv.includes('--background') && !process.argv.includes('--operation-status') && !process.argv.includes('--operation-id') && Number(process.env.MONO_PACK_INSTALL_PARENT) !== process.ppid) {
    const result = await isolated(process.argv.slice(2));
    console.log(JSON.stringify(result));
    process.exitCode = result.code;
    return;
  }
  const args = process.argv.slice(2);
  let options = { profiles: [], removePlaces: [], watcherConfigs: {} };
  let resolvedRoot = null;
  let shouldCleanOneShot = false;
  try {
    if (args.includes('--help')) console.log('pack-install.mjs [--root STATE] [--repo CHECKOUT | --source URL_OR_DIR] --tag v<VERSION> [--commit SHA] [--config FILE] [--issue KEY] [--check-admission] [--background] [--detach] [--operation-id ID] [--operation-status ID] [--mode rollback] [--codex-outside-workbench] [--codex-incompatible-with-prior] [--skip-fresh] [--no-skip-fresh] [--side-by-side] [--profile DIR] [--remove-place DIR] [--products-root DIR] [--watcher-config ROOT=FILE] [--breaking] [--wave] [--antigravity] [--antigravity-only]');
    else {
      options = parsePackCliArgs(args);
      resolvedRoot = options.root ? path.resolve(options.root) : workbenchStateRoot(os.homedir());
      if (options.operationStatus && !options.background) {
        const opRoot = resolvedRoot;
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
            ...(op.outcome === 'installed' && Array.isArray(op.workbenchWarnings) && op.workbenchWarnings.length ? { workbenchWarnings: op.workbenchWarnings } : {}),
            ...(op.codexOutsideWorkbench ? { codexOutsideWorkbench: true } : {}),
            ...(op.codexDeferred !== undefined ? { codexDeferred: op.codexDeferred } : {}),
            ...(op.codexStatus ? { codexStatus: op.codexStatus } : {}),
            ...(op.codexDeferredReason ? { codexDeferredReason: op.codexDeferredReason } : {}),
            ...(op.codexActualVersion ? { codexActualVersion: op.codexActualVersion } : {}),
            holders: op.holders ?? [],
            ...(op.rollbackOrigin ? { rollbackOrigin: op.rollbackOrigin } : {}),
            reason: op.reason ?? null,
          }));
        }
      } else if (options.background) {
        shouldCleanOneShot = true;
        const { enqueueUpdateEverywhere } = await import('./pack-update.mjs');
        const opRoot = resolvedRoot;
        const queued = await enqueueUpdateEverywhere({
          ...options,
          root: opRoot,
        });
        console.log(JSON.stringify(queued));
        process.exitCode = queued.code;
      } else if (options.detach) {
        shouldCleanOneShot = true;
        const opRoot = resolvedRoot;
        const started = startDetachedInstall(args, {
          root: opRoot,
          productsRoot: options.productsRoot ?? null,
          tag: options.tag ?? null,
          mode: options.mode ?? null,
          profiles: options.profiles,
          codexOutsideWorkbench: Boolean(options.codexOutsideWorkbench || process.env.MONO_WB_CODEX_OUTSIDE === '1'),
          codexIncompatibleWithPrior: Boolean(options.codexIncompatibleWithPrior),
        });
        console.log(JSON.stringify(started));
        process.exitCode = started.code;
      } else {
        shouldCleanOneShot = true;
        const result = options.antigravityOnly ? await installAntigravity(options) : await installPack(options);
        console.log(JSON.stringify(result));
        process.exitCode = result.code;
      }
    }
  } catch (error) {
    shouldCleanOneShot = !args.includes('--help') && !options.operationStatus;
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
  } finally {
    if (shouldCleanOneShot && resolvedRoot && options.operationId && Number(process.env.MONO_PACK_INSTALL_PARENT) !== process.ppid) {
      try { cleanupSelfOneShotLaunchAgent({ env: process.env, root: resolvedRoot, operationId: options.operationId }); } catch { /* best effort */ }
    }
  }
}

if (isMain(import.meta.url)) {
  // Run after synchronous ESM evaluation finishes so dynamic imports of modules
  // that import pack-install.mjs (e.g. pack-update.mjs) never deadlock on an
  // unsettled top-level await (exit code 13).
  Promise.resolve().then(() => runPackInstallCli()).catch(error => {
    console.log(JSON.stringify({ code: 1, outcome: 'stopped', reason: error?.message ?? String(error), places: [], holders: [], restart: [], localCopies: [] }));
    process.exitCode = 1;
  });
}
