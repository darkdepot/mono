#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, releaseGit, codexProof, codexRef, codexEntries, verifyClaudeMarketplace, AGY_PLUGIN_NAME, AGY_INSTALL_METADATA, agyPlaceDir, agyHomeFor, agyEnv, findAgyBinary, agyProof, agyRef, agyEntries, stageRelease } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
export { verifyTree };
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicJson, canonical, readJson, withLock, withLockSync, lockTreeDead, reclaimLock, processTable, processStart, isMain, resolvedLocation } from './runtime.mjs';
import { updateBlockers, verifyQuiescence } from './verify-pack-state.mjs';
import { verify as verifyDrain, close as closeDrain } from './orchestrator/landing-drain.mjs';
import { attemptState } from './orchestrator/command-state.mjs';
import { readConfigFile, readGateConfig, settingsLockFile, SETTINGS_LOCK_OPTIONS } from './settings.mjs';
import { legacyPublicationsAtAdmission, recordLegacyQaPublications, recordTesterDefault } from './qa-setup.mjs';
import { qaBeforeMerge, qaRecipeSource } from './qa-recipe.mjs';
import { requireQaPassed, testerMode, withQaGateBasis } from './qa-gate.mjs';
import { QA_HEAD, QA_KEY } from './qa-publication.mjs';
import { profilePath } from './workbench-profiles.mjs';
import { checkWatcher } from './workbench-products.mjs';
import { installBindings, workbenchLocation, beginWorkbench, publishWorkbench, restoreWorkbench, verifyRestoredWorkbench, checkInstallPaths } from './workbench-install.mjs';
import { shipCertificateCore } from './ship-certificate.mjs';

const plugin = 'mono@mono-marketplace', marketplace = 'mono-marketplace';
const optional = (file, fallback) => fs.existsSync(file) ? readJson(file) : fallback;
const registryFile = place => path.join(place.place, 'plugins/installed_plugins.json');
const claudeEntries = place => optional(registryFile(place), { plugins: {} }).plugins?.[plugin] ?? [];
const inside = (file, dir) => file === dir || file?.startsWith(dir + path.sep);
const installerRoot = fileURLToPath(new URL('../', import.meta.url));

function release(repo, tag, env) {
  const git = (...args) => run('git', ['-C', repo, ...args], { env }).trim();
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag ?? '')) throw new Error('release tag v<VERSION> required');
  const sha = git('rev-parse', `${tag}^{commit}`), version = git('show', `${sha}:VERSION`);
  if (tag !== `v${version}`) throw new Error(`tag and VERSION differ: ${tag}`);
  const tree = new Map();
  for (const row of run('git', ['-C', repo, 'ls-tree', '-rz', sha], { env }).split('\0').filter(Boolean)) {
    const separator = row.indexOf('\t'), header = row.slice(0, separator), file = row.slice(separator + 1), [mode, type, hash] = header.split(' ');
    if (type !== 'blob') throw new Error(`unsupported release object: ${file}`);
    tree.set(file, { mode, hash });
    for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) tree.set(parent, { mode: '040000' });
  }
  return { tag, sha, version, tree, algorithm: git('rev-parse', '--show-object-format') };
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
  const settingsLock = settingsLockFile(options.config);
  if (!settingsLock) return check();
  let previous;
  try { previous = readJson(settingsLock); } catch { /* A concurrent writer may still be creating or releasing it. */ }
  if (previous?.packInstall === true && lockTreeDead(previous)) reclaimLock(settingsLock);
  return withLockSync(settingsLock, () => {
    // Preserve the installer's isolated process identity so a retry can
    // recover this lock after a crash using the existing lock protocol.
    const { procStart, processGroup } = readJson(installLock);
    atomicJson(settingsLock, { ...readJson(settingsLock), packInstall: true, procStart, processGroup });
    return check();
  }, SETTINGS_LOCK_OPTIONS);
}

function withPackAdmission(options, expected, before, inspections, installLock, action) {
  const settingsLock = settingsLockFile(options.config);
  const underSettings = check => withInstallerSettings(options, installLock, check);
  const connected = config => qaBeforeMerge(config) && qaRecipeSource(config);
  const record = underSettings(() => {
    const config = readGateConfig(options.config);
    if (connected(config)) {
      const changing = before.filter((_, index) => !inspections[index].verified);
      const downgrade = changing.length > 0 && changing.every(place => {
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
    action();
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
        state, legacyPublications: legacyPublicationsAtAdmission(options.root, issues, recipeSource) });
    }
    return action();
  }));
}

function installedEntries(place, env, wave) {
  if (place.kind === 'claude') return claudeEntries(place).filter(row => !row.projectPath);
  if (place.kind === 'agy') return agyEntries(place, env).filter(row => row.name === AGY_PLUGIN_NAME).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.path, ...agyProof(row.path, env, wave),
  }));
  return codexEntries(place, env).filter(row => row.pluginId === plugin).map(row => ({
    version: row.version, enabled: row.enabled, installPath: row.source?.path, ...codexProof(row.source?.path, env, wave),
  }));
}

// The settings reader consumes the public inventory, without recovery metadata.
export function installed(place, env) {
  const entries = installedEntries(place, env, true);
  return place.kind === 'claude' ? entries : entries.map(({ revision, enabled, tag, source, ...row }) => row);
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
    if (place.kind === 'agy' && entries.some(row => row.enabled === false)) throw new Error('Antigravity plugin disabled');
    if (pins && place.kind === 'codex' && codexRef(place) !== expected.tag) throw new Error('Codex config ref differs');
    if (pins && place.kind === 'agy' && entries.some(row => agyRef(row.installPath) !== expected.tag)) throw new Error('Antigravity install ref differs');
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
function restoreUpdateOptions(place, records, allowedTags) {
  const current = profilePins(place);
  for (const [index, row] of current.entries()) {
    const saved = records[index].entry;
    if (!saved?.source || !row.entry?.source) continue;
    const source = row.entry.source;
    if (source.ref !== saved.source.ref) {
      if (!allowedTags.includes(source.ref)) throw new Error('Workbench: изменены настройки обновления ' + place.place);
      if (Object.hasOwn(saved.source, 'ref')) source.ref = saved.source.ref;
      else delete source.ref;
    }
    if (row.entry.autoUpdate === false) {
      if (Object.hasOwn(saved, 'autoUpdate')) row.entry.autoUpdate = saved.autoUpdate;
      else delete row.entry.autoUpdate;
    }
  }
  if (canonical(current) !== canonical(profilePins(place))) restorePins(current);
  if (canonical(profilePins(place)) !== canonical(current)) throw new Error('Workbench: профиль не восстановлен');
}
function pinClaude(place, tag, env, original) {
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
  try {
    atomicJson(settingsFile, settings); atomicJson(knownFile, known);
    for (const [file, value] of [[settingsFile, settings], [knownFile, known]]) if (canonical(readJson(file)) !== canonical(value)) throw new Error('profile pin read-back differs');
    const output = run('claude', ['plugin', 'list', '--json'], { env });
    JSON.parse(output);
    if (/failed to load|source doesn't match|"errors"\s*:\s*\[[^\]]*\S[^\]]*\]/i.test(output)) throw new Error('Claude catalog cannot be read');
  } catch (error) {
    restorePins(old);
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
function pinAgy(place, expected, env, home) {
  const resolvedHome = agyHomeFor(place, home);
  const installedRow = agyEntries(place, env, resolvedHome).find(row => row.name === AGY_PLUGIN_NAME);
  if (!installedRow || !path.isAbsolute(installedRow.path ?? ''))
    throw new Error(`Antigravity plugin path unavailable at ${place.place}`);
  if (resolvedLocation(installedRow.path) !== resolvedLocation(path.join(place.place, 'plugins', AGY_PLUGIN_NAME)))
    throw new Error(`unexpected Antigravity install path: ${installedRow.path}`);
  const metadataFile = path.join(installedRow.path, AGY_INSTALL_METADATA);
  const metadata = { source: 'darkdepot/mono', tag: expected.tag, version: expected.version, revision: expected.sha, installedAt: new Date().toISOString() };
  atomicJson(metadataFile, metadata);
  if (canonical(readJson(metadataFile)) !== canonical(metadata)) throw new Error('Antigravity install metadata read-back differs');
}
function uninstallAgy(place, env, home) {
  const resolvedHome = agyHomeFor(place, home);
  const bin = findAgyBinary(env, resolvedHome);
  if (!bin) throw Object.assign(new Error(`Antigravity CLI (agy) not found for ${place.place}`), { code: 'ENOENT' });
  run(bin, ['plugin', 'uninstall', AGY_PLUGIN_NAME], { env: agyEnv(place, env, resolvedHome) });
  const pluginDir = path.join(place.place, 'plugins', AGY_PLUGIN_NAME);
  if (fs.existsSync(pluginDir) || agyEntries(place, env, resolvedHome, bin).some(row => row.name === AGY_PLUGIN_NAME))
    throw new Error(`Antigravity plugin still present after uninstall at ${place.place}`);
}
function put(place, expected, env, original, repo, home) {
  if (place.kind === 'claude') {
    env = { ...env, CLAUDE_CONFIG_DIR: place.place };
    // Register clean profiles before the dual-file pin; registration never installs.
    if (!fs.existsSync(path.join(place.place, 'plugins/known_marketplaces.json'))) run('claude', ['plugin', 'marketplace', 'add', 'darkdepot/mono'], { env });
    pinClaude(place, expected.tag, env, original);
    run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
    const user = installed(place, env).length ? 'update' : 'install';
    run('claude', ['plugin', user, plugin, ...(place.workbenchProject ? ['--scope', 'user'] : [])], { env });
    if (place.workbenchProject) {
      // A previous project copy can be older than the user copy. Use
      // the registry command for each scope and restore the user pin last.
      const split = expected.project && expected.project.tag !== expected.tag;
      const select = tag => {
        pinClaude(place, tag, env, original);
        run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
      };
      if (split) select(expected.project.tag);
      run('claude', ['plugin', 'update', plugin, '--scope', 'project'], { env, cwd: place.workbenchProject });
      if (split) select(expected.tag);
    }
  } else if (place.kind === 'agy') {
    const stage = stageRelease(repo, expected.sha, env);
    try {
      const resolvedHome = agyHomeFor(place, home);
      const bin = findAgyBinary(env, resolvedHome);
      if (!bin) throw Object.assign(new Error(`Antigravity CLI (agy) not found for ${place.place}`), { code: 'ENOENT' });
      run(bin, ['plugin', 'install', stage], { env: agyEnv(place, env, resolvedHome) });
      pinAgy(place, expected, env, resolvedHome);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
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
  for (const place of codexPlaces) for (const row of codexEntries(place, env)) if (row.pluginId === 'mono@mono-dev' || row.pluginId === plugin && row.projectPath) copies.push({ place: place.place, plugin: row.pluginId, ...row });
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
  if (place.kind === 'agy') {
    const resolvedHome = agyHomeFor(place, home);
    const bin = findAgyBinary(env, resolvedHome);
    if (!bin) throw Object.assign(new Error(`Antigravity CLI (agy) not found for ${place.place}`), { code: 'ENOENT' });
    const prompt = 'Find the installed Mono ship skill in your available skills list in this fresh session. Do not invoke it, do not read files, and do not use tools. Return only JSON {"skill":"ship","path":"absolute path to its SKILL.md"}. If unavailable return {"skill":null,"path":null}.';
    const schema = JSON.stringify({
      type: 'object',
      properties: {
        skill: { type: ['string', 'null'] },
        path: { type: ['string', 'null'] },
      },
      required: ['skill', 'path'],
    });
    const expectedVersion = desired?.version ?? verified.expected ?? 'unknown';
    const expectedSha = desired?.sha ?? 'unknown';
    try {
      run(bin, ['login', '--status'], { cwd, env: agyEnv(place, env, resolvedHome), timeout: 30_000 });
    } catch (error) {
      throw new Error(`Antigravity CLI (agy) is not signed in at ${place.place} (expected ${expectedVersion}@${expectedSha}); run 'agy login' before installing: ${error.stderr?.trim() || error.message}`);
    }
    const raw = run(bin, ['-p', prompt, '--no-server', '--output-format', 'json', '--json-schema', schema], {
      cwd, env: agyEnv(place, env, resolvedHome), timeout: FRESH_TIMEOUT,
    }).trim();
    const envelope = JSON.parse(raw);
    if (envelope.status && envelope.status !== 'SUCCESS') {
      throw new Error(`fresh session failed at ${place.place} (expected ${expectedVersion}@${expectedSha}): ${envelope.error || envelope.status}`);
    }
    const parsed = envelope.structured_output ?? (typeof envelope.response === 'string' ? JSON.parse(envelope.response) : null);
    const loadedPath = parsed?.path ?? null;
    const loadedSkill = parsed?.skill ?? null;
    const expectedFolder = verified.folders[0];
    const expectedSkillPath = expectedFolder ? path.join(expectedFolder, 'skills/ship/SKILL.md') : null;
    const validSkill = loadedSkill === 'ship' || loadedSkill === 'mono:ship';
    const pathMatches = Boolean(expectedSkillPath && path.isAbsolute(loadedPath ?? '') &&
      resolvedLocation(loadedPath) === resolvedLocation(expectedSkillPath));
    const loadedFolder = path.isAbsolute(loadedPath ?? '') && loadedPath.endsWith(`${path.sep}skills${path.sep}ship${path.sep}SKILL.md`)
      ? path.dirname(path.dirname(path.dirname(loadedPath))) : null;
    const readObserved = folder => {
      if (!folder || !fs.existsSync(folder)) return { version: null, sha: null };
      let version = null;
      try { version = fs.readFileSync(path.join(folder, 'VERSION'), 'utf8').trim() || null; } catch { /* absent */ }
      return { version, sha: agyProof(folder, env, false).gitCommitSha };
    };
    const observed = readObserved(pathMatches ? expectedFolder : loadedFolder);
    const observedVersion = parsed?.version ?? observed.version ?? 'unknown';
    const observedSha = parsed?.commit ?? observed.sha ?? 'unknown';
    if (!validSkill || !pathMatches || !expectedSkillPath || !fs.statSync(expectedSkillPath, { throwIfNoEntry: false })?.isFile() ||
        (desired && (observedVersion !== desired.version || observedSha !== desired.sha))) {
      throw new Error(
        `fresh session version/path mismatch at ${place.place}: expected ${expectedVersion}@${expectedSha} (${expectedSkillPath}), ` +
        `found ${observedVersion}@${observedSha} (${loadedPath ?? 'null'})`,
      );
    }
    if (desired) verifyTree(expectedFolder, desired, 'agy');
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
export function cwdOf(pid) {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/${pid}/cwd`);
  const value = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find(line => line.startsWith('n'));
  if (!value) throw new Error(`process cwd unavailable: ${pid}`);
  return value.slice(1);
}
export function processPlaces(host) {
  return host.processes().flatMap(row => {
    const command = /(?:^|[\s/])(claude|codex|agy)(?:\.(?:js|mjs))?(?:\s|$)/.exec(row.command)?.[1];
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
async function locks(files, action, index = 0) {
  return index === files.length ? action() : withLock(files[index], () => locks(files, action, index + 1), { reclaim: true });
}

// MONO-532 (U7, R9): the release that turns the tester on before merge by default (its tree carries qa-setup.mjs)
// records, once per product state root, when it was installed (qa-setup.mjs recordTesterDefault).
export const TESTER_DEFAULT_MARKER = 'scripts/qa-setup.mjs';

export function verifyInstallQuiescence(root, roots, config, wave = false) {
  for (const dir of roots) {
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

export async function installPack(input, overrides = {}) {
  const options = { home: os.homedir(), env: process.env, wave: false, profiles: [], removePlaces: [], watcherConfigs: {}, ...input };
  const host = { processes: processTable, cwdOf, restartWatcher, verifyDrain, closeDrain, ...overrides };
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
  const result = { code: 1, outcome: 'stopped', places: [], skipped: [], holders: [], restart: [], localCopies: [] };
  let saved, snapshot, baseline, places = [], expected, paused = false, root, progressFile, progress;
  const releases = new Map();
  const target = tag => { if (!releases.has(tag)) releases.set(tag, release(options.repo, tag, options.env)); return releases.get(tag); };
  try {
    for (const field of ['root', 'repo', 'config']) {
      if (!path.isAbsolute(options[field] ?? '')) throw new Error(`absolute --${field} required`);
      options[field] = path.resolve(options[field]);
    }
    root = options.root;
    const products = path.resolve(options.productsRoot ?? path.dirname(root));
    expected = target(options.tag);
    if (path.dirname(root) !== products) throw new Error('--root must be a product under --products-root');
    let wb = workbenchLocation(options);
    if (wb) checkInstallPaths(wb, expected);
    const control = path.join(root, 'control.json');
    const roots = [...new Set([root, ...(fs.existsSync(products) ? fs.readdirSync(products, { withFileTypes: true }) : [])
      .filter(row => row.isDirectory() && ['workers.json', 'control.json'].some(file => fs.existsSync(path.join(products, row.name, file))))
      .map(row => path.join(products, row.name))])].sort();
    // Dispatch always precedes launch, matching orchestrator publication order.
    const lockFiles = ['dispatch.lock', 'launch.lock'].flatMap(name => roots.map(dir => path.join(dir, name)));
    const installLock = path.join(products, 'pack-install.lock');
    return await withLock(installLock, () => locks(lockFiles, async () => {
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
          saved = unfinished.pauseControl ?? readJson(record.snapshot);
          atomicJson(control, saved);
          unfinished.pauseActive = false;
          atomicJson(unfinishedFile, unfinished);
          if (canonical(readJson(unfinishedFile)) !== canonical(unfinished)) throw new Error('pause recovery read-back differs');
        }
        places = installRecord(recordFile).places.filter(place => !unfinished.removedPlaces?.includes(place.place))
          .map(({ kind, place }) => ({ kind, place }));
        result.places = places.map(place => ({ ...inspect(place, expected, options), expected: record.version,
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
          atomicJson(control, saved); progress.pauseActive = false; persist();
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
      const history = fs.existsSync(installDir) ? fs.readdirSync(installDir).filter(file => /^v.*\.json$/.test(file) && !file.endsWith('.progress.json')).map(file => installRecord(path.join(installDir, file))).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
      const profiles = claudeProfiles(options.home);
      const discovered = wb?.dirs ?? [path.join(options.home, '.claude'), ...profiles.filter(dir => claudeEntries({ place: dir }).length), ...options.profiles];
      places = [...new Map(discovered.map(place => [resolvedLocation(path.resolve(place)), { kind: 'claude', place: path.resolve(place) }])).values()];
      places.push({ kind: 'codex', place: path.resolve(options.env.CODEX_HOME || path.join(options.home, '.codex')) });
      if (places.some(place => resolvedLocation(place.place) === resolvedLocation(places.at(-1).place) && place.kind !== places.at(-1).kind)) throw new Error('Claude, Codex and Antigravity places must be separate directories');
      const activeCodex = places.at(-1).place;
      const agyBin = findAgyBinary(options.env, options.home);
      const activeAgy = wb ? profilePath(agyPlaceDir(options.home)) : agyPlaceDir(options.home);
      if (agyBin) {
        places.push({ kind: 'agy', place: activeAgy });
        if (places.some(place => resolvedLocation(place.place) === resolvedLocation(activeAgy) && place.kind !== 'agy')) throw new Error('Claude, Codex and Antigravity places must be separate directories');
      }
      const remembered = [...history.flatMap(record => record.places), ...(baseline?.places ?? [])];
      for (const prior of remembered) {
        const current = places.find(place => resolvedLocation(place.place) === resolvedLocation(prior.place));
        if (current && current.kind !== prior.kind) throw new Error('Claude, Codex and Antigravity places must be separate directories');
        if (current) current.place = prior.place;
        if (!current) places.push({ kind: prior.kind, place: prior.place });
      }
      const retired = history.flatMap(record => optional(path.join(installDir, `${record.tag}.progress.json`), {}).removedPlaces ?? []);
      const required = wb ? [...wb.dirs, activeCodex] : [];
      const exclude = options.removePlaces.map(wb ? profilePath : value => path.resolve(value));
      if (exclude.some(dir => required.includes(dir))) throw new Error('Workbench: нельзя исключить обязательный профиль или Codex');
      // In Workbench, omitting --remove-place brings an active Antigravity place back in,
      // mirroring how discovered Claude profiles re-enter when no longer excluded.
      const activeWorkbench = wb && agyBin && !exclude.includes(activeAgy) ? [...required, activeAgy] : required;
      const removed = [...new Set([...retired, ...(progress.removedPlaces ?? [])].filter(dir => !activeWorkbench.includes(dir)).concat(exclude))];
      result.removedPlaces = removed;
      places = places.filter(place => !removed.includes(place.place));
      if (!agyBin && !places.some(place => place.kind === 'agy') && !removed.includes(activeAgy)) {
        result.skipped.push({ kind: 'agy', place: activeAgy, reason: 'Antigravity CLI (agy) not found; skipping Antigravity place' });
      }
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
        checkInstallPaths(wb, expected, places);
        if (!progress.outcome && progress.workbench?.agents) {
          const pinned = progress.workbench.agents;
          if (pinned.length !== wb.profiles.length || pinned.some(({ dir, agents, identity }, i) =>
              dir !== wb.profiles[i].dir || agents !== wb.profiles[i].agents ||
              identity && canonical(identity) !== canonical(wb.profiles[i].identity)))
            throw new Error('Workbench: изменилась папка агентов. Верните исходные папки и ссылки и повторите установку.');
        }
      }
      if (wb && wb.dirs.some(dir => !places.some(place => place.kind === 'claude' && place.place === dir)))
        throw new Error('Workbench: every Claude profile of this machine is required');
      if (wb) for (const place of places.filter(p => wb.dirs.includes(p.place))) {
        place.workbench = true;
        const project = claudeEntries(place).filter(row => row.projectPath === wb.productRoot);
        const previous = !progress.outcome && progress.workbench?.places.find(p => p.place === place.place);
        if (project.length > 1 || project.some(row => row.scope !== 'project') ||
            previous && Boolean(previous.workbenchProject) !== Boolean(project.length))
          throw new Error('Workbench: ambiguous Claude project installation at ' + place.place);
        if (project.length) place.workbenchProject = wb.productRoot;
      }
      const additions = baseline ? places.filter(place => !baseline.places.some(prior => prior.place === place.place)) : [];
      if (additions.length && (!['installed', 'rolled-back'].includes(progress.outcome) ||
          baseline.places.some(prior => !removed.includes(prior.place) && !progress.places?.some(place => place.place === prior.place))))
        throw new Error('finish the incomplete installation before adding places');
      for (const place of places) if (!fs.existsSync(place.place) && remembered.some(prior => prior.place === place.place)) {
        const pendingCreate = baseline?.places.some(prior => prior.place === place.place && prior.existed === false) &&
          !progress.places?.some(prior => prior.place === place.place) &&
          !progress.intents.some(intent => intent.place === place.place && intent.result) && !history.some(record => record.tag !== expected.tag && record.places.some(prior => prior.place === place.place));
        if (!pendingCreate) throw new Error(`remembered place disappeared: ${place.place}; requires --remove-place`);
      }
      const localCopies = () => pluginCopies([...profiles.filter(dir => !removed.includes(dir)), ...places.filter(place => place.kind === 'claude').map(place => place.place)],
        places.filter(place => place.kind === 'codex'), options.env);
      result.localCopies = localCopies();
      const before = places.map(place => ({ ...place, entries: installedEntries(place, options.env, options.wave) }));
      // Protect the rollback targets too, including after a partial installation
      // has already moved the current registry to the new version.
      const folders = [...new Set(before.flatMap(place => {
        const savedPlace = (progress.workbench?.places ?? baseline?.places)?.find(row => row.place === place.place);
        const prior = savedPlace?.previous;
        if (place.kind === 'agy') return [...place.entries.map(row => row.installPath), ...(prior?.folders ?? []), path.join(place.place, 'plugins', AGY_PLUGIN_NAME)];
        const cache = path.join(place.place, 'plugins/cache/mono-marketplace/mono');
        const project = place.workbenchProject ? claudeEntries(place).filter(row => row.projectPath === place.workbenchProject) : [];
        return [...place.entries.map(row => row.installPath), ...project.map(row => row.installPath), savedPlace?.project?.folder, ...(prior?.folders ?? []), ...(prior ? [path.join(cache, prior.version)] : []),
          place.kind === 'codex' ? cache : path.join(cache, expected.version)];
      }).filter(Boolean))];
      function refreshHolders() {
        result.holders = [];
        for (const folder of folders) {
          const found = updateBlockers(folder, products);
          for (const blocker of found.blockers) {
            const workers = readJson(path.join(products, blocker.product, 'workers.json'));
            const entry = Object.values(workers).find(row => row.issue === blocker.issue && row.attempt === blocker.attempt);
            const pid = entry?.pid;
            const live = Number.isSafeInteger(pid) && pid > 0 ? host.processes().some(row => !row.state?.startsWith('Z') && (row.pid === pid && (!entry.procStart || row.procStart === entry.procStart) || row.ppid === pid || entry.processGroup && row.group === entry.processGroup && row.pid !== pid)) : null;
            result.holders.push({ ...blocker, state: live === true ? 'live' : live === false ? 'dead' : 'unknown' });
          }
          result.holders.push(...found.unknown.map(row => ({ ...row, issue: row.key, state: 'unknown' })));
        }
        const sessions = processPlaces(host), codexFolders = before.filter(place => place.kind === 'codex').flatMap(place => place.entries.map(row => row.installPath));
        const agyFolders = before.filter(place => place.kind === 'agy').flatMap(place => place.entries.map(row => row.installPath));
        if (wb) result.holders.push(...sessions.filter(row => row.command === 'claude' &&
          folders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder)))
          .map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'live' })));
        result.holders.push(...sessions.filter(row => codexFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'live' })));
        if (before.some(place => place.kind === 'codex')) result.holders.push(...sessions.filter(row => row.command === 'codex' && !codexFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'unknown', reason: 'live Codex session may use the installed cache' })));
        result.holders.push(...sessions.filter(row => agyFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'live' })));
        if (before.some(place => place.kind === 'agy')) result.holders.push(...sessions.filter(row => row.command === 'agy' && !agyFolders.some(folder => inside(row.cwd, folder) || row.argv.includes(folder))).map(row => ({ product: row.cwd, issue: null, pid: row.pid, state: 'unknown', reason: 'live Antigravity session may use the installed plugin' })));
        result.restart = sessions.map(({ argv, ...row }) => row);
        result.holders = [...new Map(result.holders.map(row => [canonical(row), row])).values()];
      }
      result.places = places.map(place => inspect(place, expected, options));
      // Already updated through Plugin Updates: no cache or marketplace
      // writes, no cross-product watcher changes. Never promote a resumed
      // replacement into this path just because it passed the last copy.
      const rolesOnly = Boolean(wb && !options.breaking && !options.wave &&
        (progress.outcome || (progress.workbench ? progress.workbench.rolesOnly : !progress.intents.length)) &&
        result.places.every(place => place.verified));
      if (!rolesOnly) refreshHolders();
      // An interrupted rollback resumes directly. Retrying a completed
      // rollback starts a new forward installation and checks admission again.
      const resumingRollback = progress.phase === 'rollback' && progress.outcome !== 'rolled-back';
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
        resumingRollback && !options.checkAdmission ? action() : withPackAdmission(options, expected, current, inspections, installLock, action);
      if (options.checkAdmission) {
        admit(() => {});
        return { ...result, code: 0, outcome: 'admitted' };
      }
      if (result.holders.some(row => row.state !== 'dead')) return { ...result, code: 2, outcome: 'waiting' };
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
      const quiescence = () => verifyInstallQuiescence(root, roots, options.config, options.wave);
      if (options.breaking) quiescence();
      const watcherConfigs = (rolesOnly ? [root] : roots).map(dir => {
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
            // Only a previously verified Workbench cache, or this run's own
            // interrupted Antigravity install whose tree matches the target
            // release, can recover a missing install proof.
            const known = progress.places?.find(p => p.verified === true && p.place === place.place && p.actual === prior.version);
            const interruptedAgy = place.kind === 'agy' && prior.sha === expected.sha &&
              progress.intents.some(intent => intent.place === place.place && intent.tag === prior.tag) &&
              place.entries.every(row => row.revision === null);
            if (!interruptedAgy && (!wb || !['codex', 'agy'].includes(place.kind) || !Array.isArray(known?.folders) ||
                place.entries.some(row => !known.folders.includes(row.installPath)) ||
                prior.sha !== expected.sha || place.entries.some(row => row.revision !== null)))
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
      if (!baseline) {
        snapshot = path.join(root, `control.json.pre-update-${expected.version}`);
        const existed = fs.existsSync(snapshot);
        if (!existed) atomicJson(snapshot, saved);
        const snapshotControl = readJson(snapshot);
        if (!existed && canonical(snapshotControl) !== canonical(saved)) throw new Error('control snapshot read-back differs');
        const previous = before.map(previousState);
        baseline = { tag: expected.tag, sha: expected.sha, version: expected.version, createdAt: new Date().toISOString(), snapshot, places: previous };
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
      const activeAgyPlace = places.find(place => place.kind === 'agy' && place.place === activeAgy)?.place ?? null;
      if (wb && (!progress.workbench || progress.outcome)) {
        progress.workbench = { ...beginWorkbench(wb, before.map(previousState)), rolesOnly, codex: activeCodex, ...(activeAgyPlace ? { agy: activeAgyPlace } : {}) };
      }
      if (progress.workbench?.agy && !activeAgyPlace && removed.includes(progress.workbench.agy)) {
        const excludedAgy = progress.workbench.agy;
        delete progress.workbench.agy;
        if (Array.isArray(progress.workbench.places))
          progress.workbench.places = progress.workbench.places.filter(row => row.place !== excludedAgy);
      }
      if (progress.workbench && (!wb || wb.productRoot !== progress.workbench.productRoot || progress.workbench.codex !== activeCodex || (progress.workbench.agy ?? null) !== activeAgyPlace))
        throw new Error('Workbench: resume the installation with the original product settings');
      const recovery = progress.workbench?.places ?? baseline.places;
      const rollbackRelease = place => {
        const { previous: prior, project } = recovery.find(row => row.place === place.place);
        // A new user copy may share the project's cache. Keep it at the
        // original project version until a full retry, never uninstall it.
        if (!prior && (!project || !installedEntries(place, options.env, options.wave).length)) return null;
        const original = prior ?? project;
        const desired = target(original.tag);
        if (desired.sha !== original.sha) throw new Error(`previous release commit changed: ${place.place}`);
        if (!project) return desired;
        const scoped = target(project.tag);
        if (scoped.sha !== project.sha) throw new Error('Workbench: изменился тег проекта');
        return { ...desired, project: { ...scoped, folder: project.folder } };
      };
      progress.removedPlaces = removed;
      if (progress.outcome === 'rolled-back') { progress.phase = 'install'; delete progress.reason; }
      delete progress.outcome;
      progress.pauseControl = saved; progress.pauseActive = true; persist();
      atomicJson(control, { ...saved, halt: true }); paused = true;
      let completed = false, admissionRefused = false;
      const apply = (place, desired, firstReplacement) => {
        if (rolesOnly) throw new Error('Workbench: plugin changed during role preparation');
        const { verified: pinOnly, actual } = inspect(place, desired, options, false);
        if (firstReplacement && (place.kind === 'codex' || place.kind === 'agy')) {
          // Earlier profiles may have taken time. A changed proof stops
          // before either installation or rollback can overwrite this copy.
          try { previousState({ ...place, entries: installedEntries(place, options.env, options.wave) }); }
          catch (error) { admissionRefused = true; throw error; }
        }
        const intent = { place: place.place, action: pinOnly ? 'pin' : progress.phase, tag: desired.tag, at: new Date().toISOString() };
        progress.intents.push(intent); persist();
        try {
          const original = recovery.find(row => row.place === place.place).profileRecords;
          if (!pinOnly) {
            refreshHolders();
            if (result.holders.some(row => row.state !== 'dead')) throw Object.assign(new Error('holders appeared before replacement'), { waiting: true });
            if (progress.phase === 'rollback' && options.breaking) quiescence();
            put(place, desired, options.env, original, options.repo, options.home);
          }
          else if (place.kind === 'claude') {
            const env = { ...options.env, CLAUDE_CONFIG_DIR: place.place };
            pinClaude(place, desired.tag, env, original);
            run('claude', ['plugin', 'marketplace', 'update', marketplace], { env });
          } else if (place.kind === 'agy') pinAgy(place, desired, options.env, options.home);
          else pinCodex(place, desired.tag, options.env);
        }
        catch (error) {
          const failure = (place.kind === 'codex' || place.kind === 'agy') && !error.waiting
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
        const observe = (place, desired) => inspect(place, desired, options, !(rollback && wb && place.kind === 'claude'));
        const plan = places.map(place => {
          const desired = rollback ? rollbackRelease(place) : expected;
          if (desired) return { place, desired, inspected: observe(place, desired) };
          if (rollback && place.kind === 'agy') {
            const current = installedEntries(place, options.env, options.wave);
            return {
              place, desired: null, uninstall: true,
              inspected: {
                ...place, expected: null, actual: current.map(row => row.version).join(',') || null,
                folders: current.map(row => row.installPath).filter(folder => path.isAbsolute(folder ?? '')),
                verified: current.length === 0 && !fs.existsSync(path.join(place.place, 'plugins', AGY_PLUGIN_NAME)),
              },
            };
          }
          return { place, desired: null, inspected: { ...inspect(place, expected, options), expected: null, verified: false, error: 'no previous release to restore' } };
        });
        const errors = [];
        for (const item of plan) {
          const { place, desired } = item;
          try {
            if (item.uninstall) {
              if (!item.inspected.verified) {
                const intent = { place: place.place, action: 'uninstall', tag: null, at: new Date().toISOString() };
                progress.intents.push(intent); persist();
                try {
                  refreshHolders();
                  if (result.holders.some(row => row.state !== 'dead')) throw Object.assign(new Error('holders appeared before replacement'), { waiting: true });
                  if (options.breaking) quiescence();
                  uninstallAgy(place, options.env, options.home);
                  item.inspected = { ...place, expected: null, actual: null, folders: [], verified: true };
                  intent.result = item.inspected; persist();
                } catch (error) {
                  intent.error = error.message; persist(); throw error;
                }
              }
              continue;
            }
            if (!desired && wb && rollback) continue;
            if (!desired) throw new Error(`no previous release to restore at ${place.place}`);
            for (let attempt = 0; !item.inspected.verified && attempt < 2; attempt++) {
              const intent = apply(place, desired, !rollback && attempt === 0);
              item.inspected = observe(place, desired);
              intent.result = item.inspected; persist();
            }
            if (!item.inspected.verified) throw new Error(item.inspected.error);
            if (wb && rollback && place.kind === 'claude') {
              const records = recovery.find(row => row.place === place.place).profileRecords;
              restoreUpdateOptions(place, records, [expected.tag, desired.tag, desired.project?.tag].filter(Boolean));
            }
          } catch (error) { if (!rollback || error.waiting) throw error; errors.push(`${place.place}: ${error.message}`); }
        }
        result.places = plan.map(({ place, desired, inspected, uninstall }) => {
          if (desired) return observe(place, desired);
          if (uninstall) {
            const current = installedEntries(place, options.env, options.wave);
            const clean = current.length === 0 && !fs.existsSync(path.join(place.place, 'plugins', AGY_PLUGIN_NAME));
            return {
              ...place, expected: null, actual: current.map(row => row.version).join(',') || null,
              folders: current.map(row => row.installPath).filter(folder => path.isAbsolute(folder ?? '')),
              verified: clean, ...(!clean ? { error: 'Antigravity plugin still present after rollback uninstall' } : {}),
            };
          }
          return inspected;
        });
        if (errors.length) throw new Error(errors.join('; '));
        const failed = result.places.find(place => !place.verified && (place.expected !== null || plan.find(row => row.place.place === place.place)?.uninstall));
        if (failed) throw new Error('final all-place verification differs: ' + failed.error);
        // A Workbench pointer must select exactly one active Codex (and Antigravity, if present) copy, as in checkReady.
        if (wb && !rollback && expected.tree.has('scripts/workbench-install.mjs')) {
          const active = result.places.find(place => place.place === activeCodex);
          if (active.folders.length !== 1)
            throw new Error(`${versionContext(active, expected, active.actual)}: expected one active Codex copy`);
          if (activeAgyPlace) {
            const activeAgyResult = result.places.find(place => place.kind === 'agy' && place.place === activeAgyPlace);
            if (!activeAgyResult || activeAgyResult.folders.length !== 1)
              throw new Error(`${versionContext(activeAgyResult ?? { place: activeAgyPlace }, expected, activeAgyResult?.actual)}: expected one active Antigravity copy`);
          }
        }
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fresh-'));
        try {
          for (const place of result.places) {
            const desired = plan.find(row => row.place.place === place.place)?.desired;
            if (place.verified && desired) fresh(place, place, options.env, cwd, options.home, desired);
          }
        }
        finally { fs.rmSync(cwd, { recursive: true, force: true }); }
      }
      async function installedWatchers(rollback) {
        const place = result.places.find(place => place.kind === 'codex' && place.verified && place.folders.length)
          ?? result.places.find(place => place.verified && place.folders.length);
        if (!place) return;
        const desired = rollback ? rollbackRelease(place) : expected;
        await watchers(place.folders[0], desired);
      }
      try {
        if (progress.phase !== 'rollback' && options.wave && !closedWave && (await host.verifyDrain(drainArgs, { underInstallLocks: true })).code !== 0) throw new Error('landing-drain verify refused installation');
        if (progress.phase !== 'rollback') {
          let admitted = false, verifyWorkbench;
          try {
            const current = places.map(place => ({ ...place, entries: installedEntries(place, options.env, options.wave) }));
            const inspections = places.map(place => inspect(place, expected, options));
            admit(() => {
              if (canonical(workbenchLocation(options)) !== canonical(wb))
                throw new Error('Workbench: product changed during installation');
              // Neither the saved rollback plan nor a pre-drain snapshot
              // proves the copies that we are about to replace.
              for (const place of current) if (place.kind === 'codex' || place.kind === 'agy') previousState(place);
              admitted = true;
              // Synchronous replacements hold Deploy's QA and settings locks
              // until the final place has been verified.
              reconcile(false);
              if (wb) verifyWorkbench = publishWorkbench(wb, progress.workbench, persist, result.places, expected);
            }, inspections, current);
            if (expected.tree.has('scripts/qa-publication.mjs')) {
              const recorded = recordLegacyQaPublications(watcherConfigs);
              result.legacyQaPublications = recorded.written;
              if (recorded.errors.length) throw new Error(`legacy QA snapshot: ${recorded.errors.join('; ')}`);
            }
            await installedWatchers(false);
            if (wb) result.workbench = withInstallerSettings(options, installLock, verifyWorkbench);
          }
          catch (error) {
            if (!admitted || admissionRefused) { admissionRefused = true; throw error; }
            if (error.waiting) throw error;
            progress.phase = 'rollback'; progress.reason = error.message; persist();
          }
        }
        if (progress.phase === 'rollback') {
          if (wb) withInstallerSettings(options, installLock, () => {
            restoreWorkbench(wb, progress.workbench);
            reconcile(true);
          });
          else reconcile(true);
          await installedWatchers(true);
          if (wb) try {
            if (recovery.some(place => !place.previous && place.kind !== 'agy')) throw new Error('нет прежней версии для части профилей');
            withInstallerSettings(options, installLock, () => {
              const { retained = [], active } = progress.workbench;
              if (active) for (const place of retained)
                result.places.push(inspect(place, target('v' + active.version), options));
              verifyRestoredWorkbench(wb, progress.workbench, result.places, target, progressFile);
            });
          } catch (error) {
            // The pre-install state itself was incomplete (e.g. Plugin
            // Updates). Keep launches blocked and allow a full repair.
            const reason = progress.reason;
            progress.phase = 'install';
            delete progress.reason;
            delete progress.workbench.target;
            // All owned files were handled. A full repair may have to
            // recreate a now empty directory, unlike an interrupted write.
            delete progress.workbench.agents;
            progress.workbench.created = [];
            persist();
            throw new Error(reason + '. Workbench: ' + error.message + '. Повторите полную установку.');
          }
        }
        if (options.wave && !closedWave && progress.phase !== 'rollback' && (await host.closeDrain({ ...drainArgs, evidence: JSON.stringify(result.places) }, { underInstallLocks: true })).code !== 0) throw new Error('landing-drain close refused installation');
        result.restart = rolesOnly ? [] : processPlaces(host).map(({ argv, ...row }) => row);
        result.localCopies = localCopies();
        Object.assign(result, { code: progress.phase === 'rollback' ? 1 : 0, outcome: progress.phase === 'rollback' ? 'rolled-back' : 'installed', ...(progress.reason ? { reason: progress.reason } : {}) });
        // A record that cannot be written never undoes the installation: the next install writes it.
        if (result.outcome === 'installed' && expected.tree.has(TESTER_DEFAULT_MARKER)) {
          // The moment is the installation record's (the first run of this tag), so a retry never moves it.
          const recorded = recordTesterDefault(watcherConfigs, { version: expected.version, at: baseline.createdAt });
          result.testerDefault = recorded.written;
          if (recorded.errors.length) result.testerDefaultErrors = recorded.errors;
        }
        Object.assign(progress, { outcome: result.outcome, places: result.places, wave: Boolean(options.wave) });
        persist();
        completed = true;
        return result;
      } finally {
        if (!completed && !admissionRefused) {
          const candidates = before.filter(place => place.entries.length).sort((a, b) => Number(b.kind === 'codex') - Number(a.kind === 'codex'));
          for (const place of candidates) {
            const prior = recovery.find(row => row.place === place.place).previous;
            if (!prior) continue;
            let desired;
            try { desired = rollbackRelease(place); } catch { desired = expected; }
            let check = inspect(place, desired, options);
            if (!check.verified) { desired = expected; check = inspect(place, desired, options); }
            if (!check.verified) continue;
            try { await watchers(check.folders[0], desired, true); }
            catch (error) { result.watcherError = error.message; }
            break;
          }
        }
        atomicJson(control, saved); paused = false; progress.pauseActive = false; persist();
      }
    }), { reclaim: true });
  } catch (error) {
    let restoreError;
    if (paused && saved) {
      try { atomicJson(path.join(root, 'control.json'), saved); paused = false; }
      catch (cause) { restoreError = cause.message; }
    }
    if (expected) result.places = places.map(place => {
      const previous = result.places.find(row => row.place === place.place);
      const observed = inspect(place, releases.get('v' + previous?.expected) ?? expected, options);
      return previous ? { ...previous, actual: observed.actual, folders: observed.folders,
        ...(!observed.verified && { error: observed.error }),
        verified: previous.verified && observed.verified && previous.expected === observed.actual } : observed;
    });
    if (error.waiting) result.holders.push({ product: null, issue: null, ...(error.pid ? { pid: error.pid } : {}), state: 'unknown', reason: error.message });
    return { ...result, code: error.waiting ? 2 : 1, outcome: error.waiting ? 'waiting' : 'stopped', reason: error.message, ...(restoreError ? { restoreError } : {}) };
  }
}

// Lock recovery must not mistake the still-running caller's process group for
// installer descendants. The public CLI always waits on its own isolated group.
async function isolated(argv) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve(process.argv[1]), ...argv], {
      detached: true, env: { ...process.env, MONO_PACK_INSTALL_PARENT: String(process.pid) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    const forward = signal => { if (Number.isSafeInteger(child.pid) && child.pid > 0) { try { process.kill(-child.pid, signal); } catch { /* child already stopped */ } } };
    const interrupt = () => forward('SIGINT'), terminate = () => forward('SIGTERM');
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    child.on('error', error => resolve({ code: 1, outcome: 'stopped', reason: error.message, places: [], skipped: [], holders: [], restart: [], localCopies: [] }));
    child.on('close', (code, signal) => {
      process.off('SIGINT', interrupt); process.off('SIGTERM', terminate);
      try {
        const result = JSON.parse(output);
        if (signal || code !== result.code) throw new Error('incomplete installer result');
        resolve(result);
      } catch { resolve({ code: 1, outcome: 'stopped', reason: `installer interrupted (${signal ?? code}); rerun to recover its recorded pause`, places: [], skipped: [], holders: [], restart: [], localCopies: [] }); }
    });
  });
}

if (isMain(import.meta.url) && !process.argv.includes('--help') && Number(process.env.MONO_PACK_INSTALL_PARENT) !== process.ppid) {
  const result = await isolated(process.argv.slice(2)); console.log(JSON.stringify(result)); process.exitCode = result.code;
} else if (isMain(import.meta.url)) {
  const args = process.argv.slice(2), options = { profiles: [], removePlaces: [], watcherConfigs: {} };
  try {
    if (args.includes('--help')) console.log('pack-install.mjs --root STATE --repo CHECKOUT --tag v<VERSION> --config FILE [--issue KEY] [--ship-certificate FILE] [--check-admission] [--profile DIR] [--remove-place DIR] [--products-root DIR] [--watcher-config ROOT=FILE] [--breaking] [--wave]');
    else {
      for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (flag === '--breaking' || flag === '--wave' || flag === '--check-admission') {
          options[flag === '--check-admission' ? 'checkAdmission' : flag.slice(2)] = true; continue;
        }
        if (!['--root', '--repo', '--tag', '--config', '--issue', '--ship-certificate', '--profile', '--remove-place', '--products-root', '--watcher-config'].includes(flag) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`invalid argument ${flag}`);
        const value = args[++i];
        if (flag === '--profile') options.profiles.push(value);
        else if (flag === '--remove-place') options.removePlaces.push(value);
        else if (flag === '--watcher-config') {
          const separator = value.indexOf('='), root = value.slice(0, separator), config = value.slice(separator + 1);
          if (separator < 0 || !path.isAbsolute(root) || !path.isAbsolute(config)) throw new Error('--watcher-config requires absolute ROOT=FILE');
          options.watcherConfigs[path.resolve(root)] = config;
        }
        else options[{ '--products-root': 'productsRoot', '--ship-certificate': 'shipCertificate' }[flag] ?? flag.slice(2)] = value;
      }
      const result = await installPack(options); console.log(JSON.stringify(result)); process.exitCode = result.code;
    }
  } catch (error) { console.log(JSON.stringify({ code: 1, outcome: 'stopped', reason: error.message, places: [], skipped: [], holders: [], restart: [], localCopies: [] })); process.exitCode = 1; }
}
