#!/usr/bin/env node
import { helperTiming } from './timing.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { CHAT_HOSTS, packDefaults, readMergedConfig, roleRoute, roleScope } from './settings.mjs';
import { launchConfig, launchProfile, withProfile } from './model-profiles.mjs';
import { codexRollout, namedModelEffort, resolveAgyModel, resolveWebScoutRoute, sessionModel, sessionName, workerLaunch } from './model-routing.mjs';
import { buildPublicMcpConfig, cliProgramSpecs, validateQuarantineInit } from './web-scout-quarantine.mjs';
import { claudeLoginFailure } from './claude-login.mjs';
import { checkSettingsModels, isNativeRoute, modelMismatch } from './login-preflight.mjs';
import { atomicJson, BOUND_PACK_ENV, boundPackRoot, engineFamily, isMain, modelFamily, processStart, processStartEpoch, processTable, redactEnvSecrets, redactError, redactSecrets, SECRET_FORMATS, SHORT_CLAUDE_MODEL, stderrInfraCause, streamFailureCause, codexTurnFailed, wholeConfigRole } from './runtime.mjs';
import { hostGroupState, stopHostGroup } from './host-verification.mjs';
import { qaPublicationPrompt } from './qa-publication.mjs';
import { hostKind, wbName, processBudget, workbenchClient } from './workbench-host.mjs';
import { isPluginRole, PLUGIN_ROLES } from './workbench-roles.mjs';
import { checkLaunch, after } from './workbench.mjs';

const packRoot = boundPackRoot() ?? path.resolve(import.meta.dirname, '..');
const kinds = ['code', 'linear', 'web'];
// The helper built into each host's program (Antigravity has none for Mono), and the process of each program.
const NATIVE = { 'claude-code': ['claude', 'claude-agent'], codex: ['codex', 'codex-agent'], antigravity: [] };
const PROCESSES = { claude: 'claude-cli', codex: 'codex-cli', antigravity: 'agy-cli' };
const isHelper = role => ['scout', 'idea-helper'].includes(role);
export const CLI_STALL_NOTIFY_SEC = 1800;
const CLI_STALL_NOTIFY_MS = CLI_STALL_NOTIFY_SEC * 1000;

export function runCliProcess(
  command,
  args,
  {
    cwd,
    env,
    input = '',
    stallNotifyMs = CLI_STALL_NOTIFY_MS,
    stallSec = stallNotifyMs / 1000,
    maxBuffer = 16 * 1024 * 1024,
    onStall = info => console.error(`warning: ${command} silent for ${info.silentSec} s (no progress); still running`),
    onStdout = () => {},
    onSpawn = () => {},
    signal = null,
    readProcessTable = () => processTable({ commands: false }),
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  return new Promise(resolve => {
    const abortSignal = () => typeof signal?.reason === 'string' && signal.reason.startsWith('SIG') ? signal.reason : 'SIGTERM';
    if (signal?.aborted) {
      resolve({ status: null, signal: abortSignal(), stdout: '', stderr: '', error: null, interrupted: true, stallNotifications: 0 });
      return;
    }
    const spawnedEpoch = Date.now();
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const procStart = Number.isSafeInteger(child.pid) ? processStart(child.pid) : null;
    const procStartEpoch = Number.isSafeInteger(child.pid) ? processStartEpoch(child.pid) : null;
    if (procStart) onSpawn({ pid: child.pid, procStart, procStartEpoch });
    const stdout = [], stderr = [];
    let stdoutBytes = 0, stderrBytes = 0, exited = false, groupEmptied = false, interrupted = false, interruptedSignal = null, outputLimit = false;
    let stallNotifications = 0, lastProgressAt = now(), stallTimer = null, drain = null, settled = false;
    const groupDisposition = () => {
      let rows;
      try { rows = readProcessTable(); } catch { return 'unconfirmed'; }
      return hostGroupState(rows, child.pid, {
        procStart: procStart ?? null,
        procStartEpoch: Number.isFinite(procStartEpoch) ? procStartEpoch : spawnedEpoch - 1000,
        leaderExited: true,
      });
    };
    const killGroup = () => {
      if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || groupEmptied) return;
      // Before Node reaps the child ('exit'), the kernel cannot reuse child.pid as a PID/PGID.
      if (!exited) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} return; }
      const state = groupDisposition();
      if (state === 'stopped') { groupEmptied = true; return; }
      if (state !== 'live') return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    };
    const armStall = () => {
      if (stallTimer !== null) { clearTimer(stallTimer); stallTimer = null; }
      if (exited || interrupted || !Number.isFinite(stallNotifyMs) || stallNotifyMs <= 0) return;
      stallTimer = setTimer(() => {
        stallTimer = null;
        if (exited || interrupted) return;
        stallNotifications += 1;
        const silentMs = Math.max(0, now() - lastProgressAt);
        try { onStall?.({ silentMs, silentSec: stallSec, count: stallNotifications, pid: child.pid }); } catch {}
        armStall();
      }, stallNotifyMs);
    };
    const markProgress = () => { lastProgressAt = now(); armStall(); };
    const onSigInt = () => interrupt('SIGINT');
    const onSigTerm = () => interrupt('SIGTERM');
    const onSigHup = () => interrupt('SIGHUP');
    const onAbort = () => interrupt(abortSignal());
    const interrupt = sig => {
      if (interrupted) return;
      interrupted = true;
      interruptedSignal = sig;
      if (stallTimer !== null) { clearTimer(stallTimer); stallTimer = null; }
      killGroup();
    };
    const cleanup = () => {
      if (stallTimer !== null) { clearTimer(stallTimer); stallTimer = null; }
      clearTimeout(drain);
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGHUP', onSigHup);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = value => { if (settled) return; settled = true; cleanup(); resolve(value); };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    process.once('SIGHUP', onSigHup);
    signal?.addEventListener('abort', onAbort, { once: true });
    armStall();
    child.once('exit', () => {
      exited = true;
      if (stallTimer !== null) { clearTimer(stallTimer); stallTimer = null; }
      if (Number.isSafeInteger(child.pid) && child.pid > 1 && groupDisposition() === 'stopped') groupEmptied = true;
      drain = setTimeout(() => { killGroup(); child.stdout.destroy(); child.stderr.destroy(); }, 5000);
    });
    child.stdout.on('data', data => {
      if (data.length) markProgress();
      onStdout(data);
      stdoutBytes += data.length;
      if (stdoutBytes > maxBuffer) { outputLimit = true; killGroup(); }
      else stdout.push(data);
    });
    child.stderr.on('data', data => {
      if (data.length) markProgress();
      stderrBytes += data.length;
      if (stderrBytes > maxBuffer) { outputLimit = true; killGroup(); }
      else stderr.push(data);
    });
    child.stdin.on('error', () => {});
    child.once('error', error => finish({ status: null, signal: null, stdout: '', stderr: '', error, interrupted, stallNotifications }));
    child.once('close', async (code, exitSignal) => {
      cleanup();
      if (Number.isSafeInteger(child.pid) && child.pid > 1 && !groupEmptied) {
        const failure = await stopHostGroup(child.pid, procStart ?? null, {
          procStartEpoch: Number.isFinite(procStartEpoch) ? procStartEpoch : spawnedEpoch - 1000,
          leaderExited: exited,
          readProcessTable,
          waitMs: 50,
        });
        if (!failure) groupEmptied = true;
      }
      finish({
        status: interrupted || outputLimit ? null : code,
        signal: interrupted ? interruptedSignal : exitSignal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        error: outputLimit ? Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) : null,
        interrupted,
        stallNotifications,
      });
    });
    child.stdin.end(input);
  });
}

export function definitionParts(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(text);
  if (!match) throw new Error('нет шапки определения');
  const lines = match[1].split(/\r?\n/u);
  const fields = new Map();
  for (const line of lines) {
    const entry = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]+(.+)$/u.exec(line);
    if (!entry) throw new Error('неверный формат шапки определения');
    const [, key, value] = entry;
    if (fields.has(key)) throw new Error('поле повторено: ' + key);
    fields.set(key, value.trim());
  }
  return { lines, fields, body: match[2] };
}

export function renderAgentDefinition(text, route) {
  const { lines, body } = definitionParts(text);
  // Leave body alone; never inject tool lists.
  const other = lines.filter(line => !/^(model|effort):/u.test(line));
  return ['---', ...other, 'model: ' + route.model, 'effort: ' + route.effort, '---', body].join('\n');
}

// `profile` is the personal profile a started attempt recorded; without it the live one applies.
export function agentRoute({ role, host, file, profile }, settings) {
  if (wholeConfigRole(role)) {
    if (host !== undefined && !CHAT_HOSTS.includes(host)) throw new Error('укажите хост claude-code, codex или antigravity');
    const loaded = settings
      ? { raw: settings, merged: settings }
      : (file ? readMergedConfig(file) : { raw: {}, merged: {} });
    const active = settings ? { roles: {} } : (profile ?? launchProfile());
    const route = workerLaunch(loaded, role, active, packRoot).route;
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(redactError(mismatch));
    return route;
  }
  if (!CHAT_HOSTS.includes(host)) throw new Error('укажите хост claude-code, codex или antigravity');
  const defaults = packDefaults(packRoot).models;
  if (!isHelper(role) && !['second-voice', 'qa'].includes(role) && !(role?.startsWith('stage-') && Object.hasOwn(defaults.roles, role))) {
    throw new Error('неизвестная роль запуска: ' + role);
  }
  let config, route;
  try {
    const base = settings ?? (file ? readMergedConfig(file).merged : {});
    const scoped = roleScope(base, role, defaults);
    config = settings ? scoped : launchConfig(scoped, role, { host, packRoot, active: profile });
    route = roleRoute(role, config, { host, packRoot });
  } catch (error) {
    const model = config?.models?.roles?.[role]?.model ?? 'модель не разрешена';
    reject(role, { model }, error.message);
  }
  const mismatch = modelMismatch(role, route);
  if (mismatch) throw new Error(redactError(mismatch));
  return route;
}

export function roleRouteSummary({ role, host = 'claude-code', file, profile }) {
  if (wholeConfigRole(role)) {
    const loaded = file ? readMergedConfig(file) : { raw: {}, merged: {} };
    const { config, route } = workerLaunch(loaded, role, profile ?? launchProfile(), packRoot);
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(redactError(mismatch));
    const entry = config.models?.roles?.[role] ?? (role === 'worker-default' ? config.models?.roles?.['worker-claude'] : undefined) ?? {};
    const chosen = ['engine', 'transport', 'model'].some(field => entry[field] !== undefined);
    const explicitEffort = entry.effort;
    const effortSource = explicitEffort !== undefined || (chosen && namedModelEffort(route, explicitEffort) !== null) ? 'explicit' : 'default';
    return {
      role,
      engine: route.engine,
      family: modelFamily(route, packRoot) ?? engineFamily(route.engine),
      model: route.model,
      effort: route.effort,
      effortSource,
      session: sessionModel(route.engine, route.model, route.effort),
    };
  }
  const defaults = packDefaults(packRoot).models;
  const base = file ? readMergedConfig(file).merged : {};
  const scoped = roleScope(base, role, defaults);
  const config = launchConfig(scoped, role, { host, packRoot, active: profile });
  const route = agentRoute({ role, host, file, profile });
  const entry = config.models?.roles?.[role] ?? {};
  const chosen = ['engine', 'transport', 'model'].some(field => entry[field] !== undefined);
  const explicitEffort = entry.effort;
  const effortSource = explicitEffort !== undefined || (chosen && namedModelEffort(route, explicitEffort) !== null) ? 'explicit' : 'default';
  return {
    role,
    engine: route.engine,
    family: modelFamily(route, packRoot) ?? engineFamily(route.engine),
    model: route.model,
    effort: route.effort,
    effortSource,
    session: sessionModel(route.engine, route.model, route.effort),
  };
}

const reject = (role, route, reason) => { throw new Error(redactError(`${role} (${route.model}): ${reason}`)); };

const isStage = role => /^stage-/u.test(role);
const isQuarantinedWebScout = ({ role, kind } = {}) => role === 'scout' && kind === 'web';

function webScoutRoute(options) {
  if (!CHAT_HOSTS.includes(options.host)) throw new Error('укажите хост claude-code, codex или antigravity');
  const defaults = packDefaults(packRoot).models;
  let config, sources;
  try {
    const base = options.file ? readMergedConfig(options.file).merged : {};
    const scoped = roleScope(base, 'scout', defaults);
    ({ config, sources } = withProfile(scoped, 'scout', {
      host: 'claude-code',
      packRoot,
      active: options.profile ?? launchProfile(),
    }));
    const { route, modelFallback } = resolveWebScoutRoute(config, sources, { packRoot });
    return { route, modelFallback };
  } catch (error) {
    const model = config?.models?.roles?.scout?.model ?? 'модель не разрешена';
    reject('scout', { model }, error.message);
  }
}

function launchMode({ role, kind, host, delegated, definition, name }, route, workbench, otherChat) {
  const [engine, agent] = NATIVE[host];
  if (role === 'second-voice') return 'workbench-session';
  if (isQuarantinedWebScout({ role, kind })) return 'claude-cli';
  if (role === 'qa') {
    if (route.engine !== 'claude') return PROCESSES[route.engine];
    if (host !== 'claude-code') return 'claude-cli';
    if (!workbench && !SHORT_CLAUDE_MODEL.test(route.model) && !definition) return 'claude-cli';
    return 'claude-agent';
  }
  if (isHelper(role)) {
    if (role === 'scout' && !kinds.includes(kind)) reject(role, route, 'укажите вид разведчика: code, linear или web');
    // The Agent call takes only a short Claude name: an exact version needs a definition that names it, or a process.
    if (agent === 'claude-agent' && !SHORT_CLAUDE_MODEL.test(route.model) && !(delegated && definition)) return PROCESSES[route.engine];
  } else if (workbench && (route.engine !== 'claude' || otherChat)) {
    return 'workbench-session';
  } else if (!workbench && route.engine === 'claude' && agent === 'claude-agent' && !SHORT_CLAUDE_MODEL.test(route.model) && !definition) {
    return 'claude-cli';
  }
  return route.engine === engine ? agent : PROCESSES[route.engine];
}

function checkDefinition(options, route, workbench) {
  if (!options.definition || !options.name) {
    reject(options.role, route, 'не передан файл определения: добавьте --definition <файл агента, загруженного в этой сессии> ' +
      '--name <его имя>');
  }
  try {
    const { fields } = definitionParts(fs.readFileSync(options.definition, 'utf8'));
    if (!fields.has('model') || !fields.has('effort')) {
      throw new Error('в файле нет модели и усилия: это шаблон пака, нужен собранный агент продукта с моделью и усилием из настроек');
    }
    if (fields.get('name') !== options.name || fields.get('model') !== route.model || fields.get('effort') !== route.effort) {
      throw new Error('имя, модель или усилие разошлись с настройками');
    }
  } catch (error) {
    const recovery = workbench
      ? 'Примите актуальную публикацию и повторите проверку'
      : 'Пересоберите определение и начните новую сессию';
    reject(options.role, route, 'определение устарело (' + error.message + '). ' + recovery);
  }
}

function pluginRoleDefaults(pluginRole) {
  const { fields } = definitionParts(fs.readFileSync(path.join(packRoot, pluginRole.file), 'utf8'));
  return { model: fields.get('model') ?? null, effort: fields.get('effort') ?? null };
}

function pluginRoleOverrides(pluginRole, route) {
  const defaults = pluginRoleDefaults(pluginRole);
  const params = {};
  if (defaults.model !== route.model) params.model = route.model;
  if (defaults.effort !== route.effort) params.effort = route.effort;
  return params;
}

function pluginRoleModelProblem(params) {
  return !params.model || SHORT_CLAUDE_MODEL.test(params.model) ? null
    : `${params.model}: Claude Code принимает для этой роли только короткое имя (opus, sonnet, haiku, fable)`;
}

// A worker or review role as a new attempt resolves it, from the settings file here.
function workerRoute(role, file) {
  const settings = file ? readMergedConfig(file) : { raw: {}, merged: {} };
  return workerLaunch(settings, role, launchProfile(), packRoot).route;
}

// The role's route here and, for the personal profile's answer, why it cannot run; `problem` is null when it can.
export async function launchView({ role, host, file, workbench }) {
  let route;
  const problem = await (async () => {
    const worker = wholeConfigRole(role);
    route = worker ? workerRoute(role, file) : agentRoute({ role, host, file });
    const { errors } = await checkSettingsModels([[role, route]]);
    if (errors.length || worker) return errors[0] ?? null;
    if (role === 'second-voice') return null;
    if (isStage(role)) return !workbench || isNativeRoute(route) ? null : `${route.model}: Workbench открывает этап только по подписке`;
    if (workbench && !isNativeRoute(route)) return `${route.model}: Workbench запускает эту роль только по подписке`;
    // QA has its own session there: only its helper outside is bound to short names.
    if (workbench && role === 'qa') return null;
    if (launchMode({ role, host, kind: 'code', delegated: workbench }, route) !== 'claude-agent' || role === 'idea-helper') return null;
    return pluginRoleModelProblem(pluginRoleOverrides(Object.values(PLUGIN_ROLES).find(entry => entry.role === role), route));
  })().catch(error => error.message);
  return { route, problem };
}

export async function prepareAgentLaunch(options, _probes = {}, budget = processBudget()) {
  let workbench = wbName(options.name) || options.session !== undefined;
  if (!workbench) workbench = hostKind(options.role, budget) === 'workbench';
  const otherChat = workbench && ['codex', 'antigravity'].includes(workbenchClient(options.role, budget));
  const voice = options.role === 'second-voice' && (options.host === 'claude-code' || otherChat);
  if (workbench && voice) checkLaunch(options, undefined, budget);
  const quarantine = isQuarantinedWebScout(options);
  const { route, modelFallback } = quarantine ? webScoutRoute(options) : { route: agentRoute(options), modelFallback: null };
  if (options.expectedEngine && route.engine !== options.expectedEngine)
    reject(options.role, route, `этот запуск требует модель ${options.expectedEngine === 'codex' ? 'GPT' : 'Claude'}`);
  const mode = launchMode(options, route, workbench, otherChat);
  const started = mode === 'claude-agent' ||
    (mode === 'workbench-session' && (options.role !== 'second-voice' || voice)) ||
    isHelper(options.role) && (mode.endsWith('-cli') || otherChat);
  if (workbench && !voice && !started) reject(options.role, route, 'Workbench требует установленную роль Claude');
  let agentParams;
  // The idea helper has no definition of its own: the task goes to an ordinary helper of the host.
  if (mode === 'claude-agent' && options.role === 'idea-helper' && !options.definition) agentParams = { model: route.model, effort: route.effort };
  else if (mode === 'claude-agent') {
    const pluginRole = isPluginRole(options.name) ? PLUGIN_ROLES[options.name] : null;
    if (pluginRole && (pluginRole.role !== options.role || (options.kind && pluginRole.kind !== options.kind))) {
      reject(options.role, route, `имя плагинной роли ${options.name} не совпадает с ролью запуска`);
    }
    if (workbench) checkLaunch(options, route, budget);
    if (pluginRole) {
      agentParams = pluginRoleOverrides(pluginRole, route);
      const problem = !workbench && pluginRoleModelProblem(agentParams);
      if (problem) throw new Error(redactError(problem));
    }
    else checkDefinition(options, route, workbench);
  } else if (mode === 'codex-agent') {
    const { model, effort } = sessionModel(route.engine, route.model, route.effort);
    agentParams = { ...(model ? { model } : {}), effort };
  }
  return { role: options.role, ...route, mode, ...(quarantine ? { quarantine: true } : {}), ...(modelFallback ? { modelFallback } : {}), ...(agentParams ? { agentParams } : {}) };
}

const STAGE_LABELS = { 'stage-idea': 'Идея', 'stage-research': 'Исследование', 'stage-discovery': 'Требования',
  'stage-design': 'Дизайн', 'stage-tech-evaluation': 'Техрешение', 'stage-handoff': 'Пакет задач' };
const LEADS = { owner: 'Ведёт владелец.', orchestrator: 'Ведёт сессия проекта.', project: 'Ведёт сессия проекта.' };

// MONO-1220 / MONO-1494: whether a stage stays in the open Workbench session or needs its own, with the ready spawn_agent
// parameters. A new idea opens as a top-level (`sibling`) session; stages of a project open as its `child` sessions.
// `task` is a file with the owner's own words; a new idea has no project or lead yet and cannot go without it.
// With `log` the stage runs outside the Workbench: the answer carries the route and task for runStage.
export function stageSession({ role, file, project, title, lead, task, openTarget, openModel, orchestratorId, log, resume, running, pack = packRoot }) {
  if (!Object.hasOwn(STAGE_LABELS, role)) throw new Error('укажите роль этапа: ' + Object.keys(STAGE_LABELS).join(', '));
  const newIdea = role === 'stage-idea' && !project;
  if (![file, project || (newIdea && task), project || title, openTarget, openModel].every(Boolean) || !(Object.hasOwn(LEADS, lead) || (role === 'stage-idea' && !lead)))
    throw new Error('stage: нужны --config, --project, --lead owner|project|orchestrator, --open-target и --open-model; ' +
      'для новой идеи вместо --project и --lead нужны --title и файл со словами владельца в --task');
  const host = 'claude-code';
  const defaults = packDefaults(packRoot).models;
  let config, route, sources, merged;
  try {
    merged = readMergedConfig(file).merged;
    const scoped = roleScope(merged, role, defaults);
    ({ config, sources } = withProfile(scoped, role, { host, packRoot, active: launchProfile() }));
    route = agentRoute({ role, host }, config);
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(mismatch);
    if (!log && !isNativeRoute(route)) reject(role, route, 'Workbench открывает этап только по подписке');
  } catch (error) {
    throw new Error(`${error.message}. Можно взять ${defaults.roles[role].claude.model} в Claude`);
  }
  const { engine, model, effort } = route;
  const chosen = ['engine', 'transport', 'model'].some(field => config.models?.roles?.[role]?.[field] !== undefined);
  const explicitEffort = config.models?.roles?.[role]?.effort;
  const effortSource = explicitEffort !== undefined || (chosen && namedModelEffort(route, explicitEffort) !== null) ? 'explicit' : 'default';
  const session = sessionModel(engine, model, effort);
  const stageModelName = engine === 'antigravity' ? agyExpected(model, effort).model : model;
  const resolvedOpenModel = openModel === 'claude-latest'
    ? (defaults.roles[role]?.claude?.model ?? openModel)
    : openModel;
  // `claude-second` is another Claude account of the same program.
  const sameProgram = openTarget === engine || openTarget.startsWith(engine + '-');
  const openBase = engine === 'antigravity' && sameProgram ? agyExpected(resolvedOpenModel).model : resolvedOpenModel;
  // A latest alias matches only an open model of its own family (not Claude inside Antigravity);
  // a product's live short Claude name matches an open concrete model of that line,
  // while an explicit manual pin (or any personal model choice) requires an exact match.
  const latest = session.model === undefined || stageModelName === 'claude-latest';
  const sameModel = latest
    ? modelMatchesLatestOrLive(openBase, stageModelName)
    : openBase === session.model || (!sources.model && modelMatchesLatestOrLive(openBase, session.model));
  const answer = { role, engine, model, effort, chosen, effortSource };
  // A new idea in Workbench always gets its own top-level (sibling) session; existing project stages and CLI --log keep model splitting.
  // Next initiative projects and repair sessions without an existing session open directly via spawn_agent (relation: "sibling").
  const alwaysSplit = newIdea && !log;
  if (!alwaysSplit && !running && (!chosen || (sameProgram && sameModel))) return { ...answer, spawnAgent: null };
  // A resumed session keeps its model and effort; a latest/live next role may continue a pre-upgrade session of the same family/line.
  const kept = running ? sessionModel(running.engine, running.model, running.effort) : session;
  const keptModel = running
    ? (running.engine === 'antigravity' ? agyExpected(running.model, running.effort).model : (kept.model ?? running.model))
    : (kept.model ?? stageModelName);
  if (running) {
    const nextModel = session.model ?? stageModelName;
    const sameResumedModel = keptModel === nextModel || modelMatchesLatestOrLive(keptModel, nextModel);
    if (kept.target !== session.target || !sameResumedModel)
      reject(role, route, `сессия ${resume} идёт на ${keptModel}, откройте этап без --resume`);
  }
  const openEngine = ['claude', 'codex', 'antigravity'].find(name => openTarget === name || openTarget.startsWith(name + '-')) ?? openTarget;
  const openFamily = Object.keys(defaults.families).find(name => defaults.families[name] === openEngine);
  const openDefaultEffort = openFamily ? (defaults.roles[role]?.[openFamily]?.effort ?? null) : null;
  const openSession = !chosen ? sessionModel(openEngine, resolvedOpenModel, explicitEffort ?? openDefaultEffort) : null;
  const spawnFields = running
    ? { ...kept, ...(openEngine === running.engine ? { target: openTarget } : {}) }
    : chosen
      ? { ...session, ...(sameProgram ? { target: openTarget } : {}) }
      : { target: openTarget, ...(openSession.model ? { model: openSession.model } : {}), ...(openSession.effort ? { effort: openSession.effort } : {}) };
  const label = STAGE_LABELS[role], name = sessionName(newIdea ? title : label);
  const relation = newIdea ? 'sibling' : 'child';
  const effectiveEngine = running ? running.engine : (chosen ? engine : openEngine);
  const openBaseForPicked = openEngine === 'antigravity' ? agyExpected(resolvedOpenModel).model : resolvedOpenModel;
  const effectiveModel = running
    ? keptModel
    : (chosen ? (session.model ?? stageModelName) : (spawnFields.model ?? openBaseForPicked));
  const effectiveEffort = running ? kept.effort : (chosen ? kept.effort : spawnFields.effort);
  const picked = `${effectiveModel} в ${effectiveEngine}${effectiveEffort ? `, усилие ${effectiveEffort}` : ''}`;
  const modelLine = `Модель: выбрано ${picked}; работало <модель и усилие из \`agent-launch.mjs recorded\`>`;
  const productBits = [
    merged.projectName && `продукт: ${merged.projectName}`,
    merged.linearTeam && `команда Linear: ${merged.linearTeam}`,
  ].filter(Boolean);
  const configLine = `Настройки продукта: ${path.resolve(file)}${productBits.length ? ` (${productBits.join(', ')})` : ''}`;
  const orchRef = orchestratorId
    ? `сессии оркестратора (${orchestratorId})`
    : 'сессии оркестратора (найди её через `list_agents` со `scope: "workbench"`)';
  const text = log
    ? [
      newIdea
        ? `Ты ведёшь этап «${label}» новой идеи (продуктовый код на этом этапе не правь): масштаб определится в разговоре (отказ, задача, проект или инициатива).${lead ? ' ' + LEADS[lead] : ''}`
        : `Ты ведёшь этап «${label}» проекта ${project}.${lead ? ' ' + LEADS[lead] : ''}`,
      ...(task ? [`Слова владельца:\n${fs.readFileSync(task, 'utf8').trim()}`] : []),
      `Прочитай целиком и выполни скилл этапа: ${path.join(pack, 'skills', role.slice('stage-'.length), 'SKILL.md')}. Корень Mono: ${pack}, файлы Mono бери только оттуда.`,
      configLine,
      (newIdea ? '' : 'Документы, решения и согласия прошлых этапов читай в Linear по ссылке проекта. ') + 'Делай только этот этап.',
      newIdea
        ? 'Верни открывшей сессии итог одним из четырёх исходов (отказ с причиной и условием смены мнения; задача — ключ, ссылка, UUID, подтверждённое согласие и стартовать ли сразу; проект — ссылка, кто ведёт и бриф при наличии; инициатива — ссылка, кто ведёт и готовый к старту первый проект) либо вопрос владельцу.'
        : 'Верни открывшей сессии ссылку на записанный в Linear результат этапа или вопрос владельцу.',
      `Только в итоговом возврате открывшей сессии (не в репликах владельцу и не в комментарии проекта) добавь последней строкой: «${modelLine}». Как узнать: ${path.join(pack, 'references/workbench.md')}, раздел «Модель этапа».`,
    ].join('\n\n')
    : [
      `Владелец просит: назови эту сессию «${name}» инструментом \`rename_session\`.`,
      newIdea
        ? `Ты ведёшь новую работу от мысли до готового пакета задач и записи старта в отдельной сессии верхнего уровня (до выбора масштаба это сессия идеи, после — сессия проекта, задачи или инициативы; вторую сессию после согласия не открывай; исполнителей кода не запускай — это делает только сессия оркестратора; продуктовый код здесь не правь).${lead ? ' ' + LEADS[lead] : ''}`
        : `Ты ведёшь этап «${label}» проекта ${project}.${lead ? ' ' + LEADS[lead] : ''}`,
      ...(task ? [`Слова владельца:\n${fs.readFileSync(task, 'utf8').trim()}`] : []),
      `Прочитай целиком и выполни скилл этапа: ${path.join(pack, 'skills', role.slice('stage-'.length), 'SKILL.md')}. Корень Mono: ${pack}, файлы Mono бери только оттуда.`,
      configLine,
      newIdea
        ? `С владельцем говоришь только ты: дочерние этапы открывай через \`spawn_agent\` (\`relation: "child"\`), их результат и вопросы показывай владельцу сама, а после итога архивируй (сессию по просьбе владельца или где он общается напрямую не архивируй, пока он не закроет тему). Перед нарезкой задач сверь пересечения: прочитай начатые и ближайшие задачи продукта в Linear, одним сообщением спроси у ${orchRef} (молчание не блокирует) и передай итог сверки дочернему Handoff, если он вынесен отдельно.`
        : 'Документы, решения и согласия прошлых этапов читай в Linear по ссылке проекта (для Handoff опирайся на итог сверки пересечений от сессии проекта). Делай только этот этап: с владельцем напрямую не пиши (если он сам написал сюда, ответь как обычно), в сессию оркестратора не пиши, дочерние сессии и второе мнение не открывай — верни результат, вопросы владельцу или запрос на второе мнение сессии проекта.',
      newIdea
        ? `Готовый пакет и запись старта (а если итог — одна задача, то ссылку на неё и запись согласия; либо отказ / инициативу с первым проектом) передай ${orchRef} через \`message_agent\`.`
        : 'Верни сессии проекта ссылку на записанный в Linear результат этапа (для Handoff — пакет и запись старта) или вопросы владельцу.',
      `Только в итоговом возврате ${newIdea ? 'сессии оркестратора' : 'сессии проекта'} (не в репликах владельцу и не в комментарии проекта) добавь последней строкой: «${modelLine}». Как узнать: ${path.join(pack, 'references/workbench.md')}, раздел «Модель этапа».`,
    ].join('\n\n');
  if (log) return { route: { ...(running ?? route), role }, task: text };
  return { ...answer, spawnAgent: { relation, worktree: 'new', name, ...spawnFields, task: text } };
}

function modelMatchesLatestOrLive(actual, requested) {
  if (typeof actual !== 'string' || !actual) return false;
  if (requested === 'gpt-latest') return /^gpt-/u.test(actual);
  if (requested === 'gemini-latest') return /^gemini-/u.test(actual);
  if (requested === 'claude-latest') return /^claude-/u.test(actual) || SHORT_CLAUDE_MODEL.test(actual);
  return SHORT_CLAUDE_MODEL.test(requested) && actual.startsWith(`claude-${requested}-`);
}

function observedModelMatches(observed, requested) {
  if (typeof observed !== 'string' || !observed) return false;
  if (requested === 'gpt-latest') return /^gpt-/u.test(observed) && observed !== 'gpt-latest';
  if (requested === 'gemini-latest') return /^gemini-/u.test(observed) && observed !== 'gemini-latest';
  if (observed === requested) return true;
  return SHORT_CLAUDE_MODEL.test(requested) && observed.startsWith(`claude-${requested}-`);
}

function agyExpected(model, effort) {
  const { baseModel, effort: resolvedEffort } = resolveAgyModel(model, effort);
  return { model: baseModel, effort: resolvedEffort };
}

function checkAntigravityQa({ model, effort, expectedModel, expectedEffort, onModelMismatch, onEffortMismatch, onContradiction }) {
  const parsed = model ? resolveAgyModel(model) : null;
  const seenModel = parsed ? parsed.baseModel : null;
  const embeddedEffort = parsed?.effort ?? null;
  const explicitEffort = effort || null;
  if (embeddedEffort && explicitEffort && embeddedEffort !== explicitEffort) onContradiction(embeddedEffort, explicitEffort);
  const seenEffort = embeddedEffort ?? explicitEffort ?? null;
  if (seenModel && !observedModelMatches(seenModel, expectedModel)) onModelMismatch(model);
  if (seenEffort && seenEffort !== expectedEffort) onEffortMismatch(seenEffort);
  return { seenModel, confirmed: Boolean(seenModel && seenEffort) };
}

export function checkOwnerQaSession({ file, family, model, effort, launch, profile }) {
  const antigravity = family === 'antigravity';
  if (launch) {
    // An open pass answers to its own record: the settings and the personal profile may have changed since.
    if (launch.agent) reject('qa', launch, 'возобновите помощника исходного запуска через оркестратора');
    const bad = () => reject('qa', launch, `исходный запуск записан на ${launch.model} с усилием ${launch.effort}. ` +
      'Начните новый проход или вернитесь в сессию на этой модели и усилии');
    if (launch.family !== family) bad();
    if (antigravity) {
      const saved = agyExpected(launch.model, launch.effort);
      const { confirmed } = checkAntigravityQa({
        model, effort, expectedModel: saved.model, expectedEffort: saved.effort,
        onModelMismatch: bad, onEffortMismatch: bad, onContradiction: bad,
      });
      return { model: launch.model, effort: launch.effort, ...(!confirmed || launch.modelConfirmed === false ? { modelConfirmed: false } : {}) };
    }
    if (!observedModelMatches(model, launch.model) || launch.effort !== effort) bad();
    return { model: launch.model, effort: launch.effort };
  }
  const host = family === 'gpt' ? 'codex' : antigravity ? 'antigravity' : 'claude-code';
  const route = agentRoute({ role: 'qa', host, file, profile });
  const routeFamily = engineFamily(route.engine);
  const stop = reason => {
    throw new Error(`qa (${route.model}, ${route.effort}): ${reason}. ` +
      'Откройте сессию на выбранной модели и усилии или измените роль qa в настройках продукта или личном профиле');
  };
  if (family !== routeFamily) stop(`семья сессии не совпадает (прочитано ${family || 'неизвестно'})`);
  if (antigravity) {
    const expected = agyExpected(route.model, route.effort);
    const { seenModel, confirmed } = checkAntigravityQa({
      model, effort, expectedModel: expected.model, expectedEffort: expected.effort,
      onModelMismatch: value => stop(`модель сессии не совпадает (прочитано ${value})`),
      onEffortMismatch: value => stop(`усилие сессии не совпадает (прочитано ${value})`),
      onContradiction: (embedded, explicit) => stop(`усилие сессии противоречит имени модели (${embedded} и ${explicit})`),
    });
    return { model: seenModel ?? expected.model, effort: expected.effort, ...(confirmed ? {} : { modelConfirmed: false }) };
  }
  const matches = observedModelMatches(model, route.model);
  if (!model) stop('модель текущей сессии прочитать не удалось');
  if (!matches) stop(`модель сессии не совпадает (прочитано ${model})`);
  if (!effort) stop('усилие текущей сессии прочитать не удалось');
  if (effort !== route.effort) stop(`усилие сессии не совпадает (прочитано ${effort})`);
  return { model, effort };
}

const sessionId = event => event?.session_id ?? event?.sessionId;

// Every effort the journal records for one response.
function recordedClaudeEfforts(events, response, transcript = []) {
  const sameAgent = row => sessionId(row) === sessionId(response) && row.agentId === response.agentId;
  // stream-json can omit effort. Only the transcript's copy of this response
  // and its linked API request can attest what Claude recorded for it.
  const copies = response.uuid ? transcript.filter(row =>
    row.type === 'assistant' && row.uuid === response.uuid && sameAgent(row) &&
    row.message?.model === response.message?.model) : [];
  const rows = [response, ...copies];
  const effort = rows.map(row => row.effort);
  const refs = new Set(rows.map(row => row.requestRef).filter(Boolean));
  for (const row of [...events, ...transcript]) {
    if (row.type === 'api-request' && refs.has(row.id) && sameAgent(row)) effort.push(row.params?.output_config?.effort);
  }
  return effort.filter(value => value != null);
}

function observedClaudeEffort(events, responses, transcript, route) {
  let observed = route.effort;
  for (const response of responses) {
    const recorded = recordedClaudeEfforts(events, response, transcript);
    if (!recorded.length) observed = null;
    const mismatch = recorded.find(value => value !== route.effort);
    if (mismatch !== undefined) reject(route.role, route, `усилие не совпадает (записано ${mismatch}, ожидалось ${route.effort})`);
  }
  return observed;
}

const codexTaskStart = event => event.type === 'event_msg' && event.payload?.type === 'task_started';

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

const AGY_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export function antigravityTranscript(conversationId, env = process.env) {
  if (typeof conversationId !== 'string' || !AGY_CONVERSATION_ID.test(conversationId)) return null;
  const appData = env?.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(env?.HOME || os.homedir(), '.gemini', 'antigravity-cli');
  const file = path.join(appData, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    const rootReal = fs.realpathSync(appData);
    const fileReal = fs.realpathSync(file);
    return fileReal === path.join(rootReal, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl') ? fileReal : null;
  } catch { return null; }
}

function parseSafeLog(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    .map(parseJson).filter(event => event && typeof event === 'object' && !Array.isArray(event));
}

function plannerResponseModel(events) {
  const planner = events.findLast(event => event?.type === 'PLANNER_RESPONSE' && typeof event.model === 'string' && event.model.trim());
  if (!planner) return null;
  const seen = sessionModel('antigravity', planner.model.trim());
  return { model: seen.model ?? null, effort: seen.effort ?? null };
}

function readAntigravityTranscriptModel(conversationId, { env = process.env } = {}) {
  const file = antigravityTranscript(conversationId, env);
  if (!file) return null;
  try { return plannerResponseModel(parseSafeLog(fs.readFileSync(file, 'utf8'))); }
  catch { return null; }
}

// A running session may still be writing its last line. That line is skipped, but one that opens a new turn still ends
// the reply before it.
function liveLog(text) {
  const end = text.lastIndexOf('\n') + 1, last = text.slice(end);
  if (!last.trim() || parseJson(last)) return parseSafeLog(text);
  const events = parseSafeLog(text.slice(0, end));
  if (/"type":\s*"task_started"/u.test(last)) events.push({ type: 'event_msg', payload: { type: 'task_started' } });
  else if (/"type":\s*"user"/u.test(last) && !/"tool_use_id"|"role":\s*"assistant"|"isSidechain":\s*true/u.test(last)) events.push({ type: 'user' });
  return events;
}

// What a session's journal records for its current reply, for the «работало» line; null is unknown. Compares nothing.
export function recordedModel(events, { env = process.env } = {}) {
  const agy = events.findLast(event => event?.event === 'init' && typeof event.conversation_id === 'string' && event.conversation_id);
  if (agy) {
    const fromTranscript = readAntigravityTranscriptModel(agy.conversation_id, { env });
    if (fromTranscript?.model) return { model: fromTranscript.model, effort: fromTranscript.effort ?? null, session: agy.conversation_id };
    const initModel = typeof agy.init?.model === 'string' && agy.init.model.trim() ? agy.init.model.trim() : null;
    const seen = initModel ? sessionModel('antigravity', initModel) : {};
    return { model: seen.model ?? null, effort: seen.effort ?? null, session: agy.conversation_id };
  }
  const planner = plannerResponseModel(events);
  if (planner) return planner;
  const codex = events.findLastIndex(codexTaskStart);
  if (codex !== -1) {
    const { model = null, effort = null } = events.slice(codex).findLast(event => event.type === 'turn_context')?.payload ?? {};
    return { model, effort };
  }
  const own = events.filter(event => !event.isSidechain);
  const asked = own.findLastIndex(event => event.type === 'user' && !event.isMeta &&
    !(Array.isArray(event.message?.content) && event.message.content.some(part => part.type === 'tool_result')));
  const reply = own.slice(asked + 1).findLast(event => event.type === 'assistant' && event.message?.model !== '<synthetic>');
  return { model: reply?.message?.model ?? null, effort: (reply && recordedClaudeEfforts(events, reply)[0]) ?? null };
}

function verifyAntigravityModel(events, route, { session, env = process.env } = {}) {
  const inits = events.filter(event => event?.event === 'init');
  const cids = new Set();
  for (const event of events) {
    if (event?.event === 'init' && (typeof event.conversation_id !== 'string' || !event.conversation_id)) {
      reject(route.role, route, 'журнал Antigravity не содержит идентификатор сессии');
    }
    const cid = typeof event?.conversation_id === 'string' && event.conversation_id ? event.conversation_id
      : typeof event?.result?.conversation_id === 'string' && event.result.conversation_id ? event.result.conversation_id
        : typeof event?.step_update?.conversation_id === 'string' && event.step_update.conversation_id ? event.step_update.conversation_id : null;
    if (cid) cids.add(cid);
  }
  if (cids.size > 1) reject(route.role, route, 'журнал Antigravity содержит несколько сессий');
  const cid = cids.size === 1 ? [...cids][0] : null;
  if (session !== undefined && (!cid || cid !== session)) {
    reject(route.role, route, 'журнал Antigravity принадлежит другой сессии');
  }
  let seen = {};
  if (inits.length) {
    const fromTranscript = readAntigravityTranscriptModel(cid, { env });
    if (fromTranscript?.model) seen = fromTranscript;
    else {
      const initModel = typeof inits.at(-1).init?.model === 'string' && inits.at(-1).init.model.trim()
        ? inits.at(-1).init.model.trim() : null;
      if (initModel) seen = sessionModel('antigravity', initModel);
    }
  } else {
    seen = plannerResponseModel(events) ?? {};
  }
  const expected = agyExpected(route.model, route.effort);
  if (!seen.model || !observedModelMatches(seen.model, expected.model)) {
    reject(route.role, route, 'журнал Antigravity не подтвердил модель' + (seen.model ? ` (записано ${seen.model})` : ''));
  }
  if (expected.effort && seen.effort !== expected.effort) {
    reject(route.role, route, `усилие не совпадает (записано ${seen.effort ?? 'неизвестно'}, ожидалось ${expected.effort})`);
  }
  return { model: seen.model, effort: seen.effort, ...(cid ? { session: cid } : {}) };
}

export function verifyAgentModel(events, route, { turn, native = false, transcript = [], agentId, session: expectedSession, env = process.env } = {}) {
  if (route.engine === 'codex') {
    const start = events.findIndex(event => codexTaskStart(event) && event.payload.turn_id === turn);
    const end = events.findIndex((event, index) => index > start && codexTaskStart(event));
    const scoped = start === -1 ? [] : events.slice(start, end === -1 ? events.length : end);
    const contexts = scoped.filter(event => event.type === 'turn_context' && event.payload?.turn_id === turn);
    const context = contexts[0]?.payload;
    if (!turn || contexts.length !== 1 || !observedModelMatches(context.model, route.model) || context.effort !== route.effort) {
      reject(route.role, route, 'журнал хода Codex не подтвердил модель и усилие' +
        (context ? ` (записано ${context.model}, ${context.effort})` : ''));
    }
    return { model: context.model, effort: context.effort, turn };
  }
  if (route.engine === 'antigravity') return verifyAntigravityModel(events, route, { session: expectedSession, env });

  const inits = events.filter(event => event.type === 'system' && event.subtype === 'init');
  const init = inits[0];
  const responses = events.filter(event => event.type === 'assistant' && event.message?.model !== '<synthetic>');
  if (agentId !== undefined && responses.some(event => event.agentId !== agentId)) {
    reject(route.role, route, 'запись сессии принадлежит другому помощнику Claude');
  }
  const models = responses.map(event => event.message?.model);
  // Interactive Agent transcripts can have assistant records without a print-mode init.
  const model = init?.model ?? models[0];
  const session = sessionId(init ?? responses[0]);
  const invalidInit = (!native || inits.length > 0) && inits.length !== 1;
  const mixedSessions = !session || responses.some(event => sessionId(event) !== session || event.agentId !== responses[0].agentId);
  if (invalidInit || mixedSessions || !observedModelMatches(model, route.model) || !models.length || models.some(value => value !== model)) {
    reject(route.role, route, 'запись сессии Claude не подтвердила модель' + (model ? ` (записано ${model})` : ''));
  }
  const effort = observedClaudeEffort(events, responses, transcript, route);
  return { model, effort, session, evidence: init ? 'init + assistant' : 'assistant' };
}

export function sessionTranscript(id, cwd, env) {
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const slug = cwd.replace(/[^a-zA-Z0-9]/gu, '-');
  const direct = path.join(projects, slug, id + '.jsonl');
  if (fs.existsSync(direct)) return direct;
  // Long project names are truncated and hashed by Claude Code. Match only
  // the known prefix and our fresh session ID, without reading other logs.
  if (slug.length <= 200 || !fs.existsSync(projects)) return undefined;
  for (const dir of fs.readdirSync(projects, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.startsWith(slug.slice(0, 200))) continue;
    const candidate = path.join(projects, dir.name, id + '.jsonl');
    if (fs.existsSync(candidate)) return candidate;
  }
}

const programErrors = (name, program = name) => ({
  model: `выбранная модель недоступна в ${program}`,
  capacity: `модель ${name} временно перегружена`,
  'rate-limit': `достигнут лимит запросов ${name}`,
  'usage-limit': `кончился лимит подписки ${name}`,
  network: `ошибка сети при запуске ${name}`,
});
const claudeErrors = programErrors('Claude', 'Claude Code');
const codexErrors = programErrors('Codex');

const parseLog = text => text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));

export function verifyClaudeQaLog(log, agentId, launch, reconcile = false, budget) {
  const route = { role: 'qa', engine: 'claude', model: launch.model, effort: launch.effort };
  if (!agentId) reject(route.role, route, 'нет id запущенного помощника Claude');
  let events;
  try {
    events = parseLog(fs.readFileSync(log, 'utf8'));
    if (events.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('invalid session event');
  } catch { reject(route.role, route, 'журнал запущенного помощника Claude прочитать не удалось'); }
  const verified = verifyAgentModel(events, route, { native: true, agentId });
  if (launch.workbench || wbName(launch.agent)) {
    const workbench = after({ name: launch.agent, session: verified.session, agent: agentId, log, launch, reconcile }, budget);
    if (workbench.summaries) verified.summaries = workbench.summaries;
  }
  const marker = `mono-qa launch: ${launch.id}`;
  const launched = events.some(row => {
    if (row.type !== 'user' || row.agentId !== agentId || sessionId(row) !== verified.session) return false;
    const content = row.message?.content;
    const texts = Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text) : [content];
    return texts.some(text => typeof text === 'string' && text.split(/\r?\n/u, 1)[0] === marker);
  });
  if (!launched) reject(route.role, route, 'в задании помощника нет id текущего запуска');
  const pluginRole = isPluginRole(launch.agent) ? PLUGIN_ROLES[launch.agent] : null;
  const pinnedEffort = pluginRole ? pluginRoleDefaults(pluginRole).effort : launch.effort;
  const effort = verified.effort ?? (pinnedEffort === launch.effort ? launch.effort : null);
  return { ...verified, effort };
}

function redactJournal(text, env = process.env, route = null) {
  return redactEnvSecrets(text, env, route);
}

function hostCodexEnvironment(temp) {
  const env = { ...process.env, [BOUND_PACK_ENV]: boundPackRoot() ?? packRoot };
  if (temp) Object.assign(env, { TMPDIR: temp, TMP: temp, TEMP: temp });
  return env;
}

export function codexArguments(route, resume) {
  return ['exec', ...(resume ? ['resume', resume] : []), '--json', '--skip-git-repo-check',
    ...(route.model && route.model !== 'gpt-latest' ? ['--model', route.model] : []),
    '-c', `model_reasoning_effort=${JSON.stringify(route.effort)}`];
}

function launchTiming(options, budget) {
  const { 'work-started': start } = options;
  return helperTiming({ start, ...budget, round: Number(options.round), limit: Number(options['round-limit']) }) + '\n\n';
}

const UNCONFIRMED = 'не подтверждено';

function verifyCodexExecution(result, route, log, env = process.env) {
  const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
  if (cause) reject(route.role, route, codexErrors[cause]);
  if (result.status !== 0) {
    if (result.error) reject(route.role, route, `ошибка запуска Codex (${result.error.code})`);
    if (result.signal) reject(route.role, route, `Codex остановлен сигналом ${result.signal}`);
    reject(route.role, route, `Codex вернул код ${result.status}`);
  }
  const events = parseLog(result.stdout);
  const threads = events.filter(event => event.type === 'thread.started');
  const session = threads[0]?.thread_id;
  if (threads.length !== 1 || !/^[a-f0-9-]{36}$/iu.test(session ?? '')) {
    reject(route.role, route, 'не подтверждена свежая сессия Codex');
  }
  if (!events.some(event => event.type === 'turn.completed') ||
      codexTurnFailed(events)) {
    reject(route.role, route, 'Codex не завершил ход');
  }
  const rollout = codexRollout(session);
  if (rollout) {
    const bytes = fs.readFileSync(rollout, 'utf8');
    const transcript = log + '.rollout.jsonl';
    fs.writeFileSync(transcript, redactJournal(bytes, env, route), { flag: 'wx', mode: 0o600 });
    const records = parseLog(bytes);
    // The journal of a continued session keeps earlier turns; this launch is the last one.
    const turn = records.findLast(codexTaskStart)?.payload.turn_id;
    if (records[0]?.type !== 'session_meta' || records[0]?.payload?.id !== session || !turn ||
        !records.some(event => event.type === 'event_msg' && event.payload?.type === 'task_complete' && event.payload.turn_id === turn)) {
      reject(route.role, route, 'журнал Codex не подтвердил завершённый ход');
    }
    const proof = verifyAgentModel(records, route, { turn, codexStream: events });
    return { ...proof, session, transcript, events };
  }
  return { model: UNCONFIRMED, effort: UNCONFIRMED, session, events };
}

export function prepareCodexQa(_route, { temp } = {}) {
  return { env: hostCodexEnvironment(temp) };
}

export function runCodexQa(route, { env, output, log, prompt, timeout }) {
  const runEnv = env ?? hostCodexEnvironment();
  const args = [...codexArguments(route), '--cd', output, '-'];
  const result = spawnSync('codex', args, { cwd: output, env: runEnv, input: prompt, encoding: 'utf8',
    timeout, maxBuffer: 16 * 1024 * 1024 });
  fs.writeFileSync(log, redactJournal(result.stdout ?? '', runEnv, route), { flag: 'wx', mode: 0o600 });
  const { events, ...proof } = verifyCodexExecution(result, route, log, runEnv);
  return proof;
}

export async function runCodexQaPublication(turn, temp, lockFd) {
  const { dir, launch } = turn;
  const env = hostCodexEnvironment(temp);
  const command = ['codex', ...codexArguments({ model: launch.model, effort: launch.effort }), '-'];
  // The native Codex entry point can close extra descriptors during execve.
  const script = fileURLToPath(new URL('./qa-publication-supervisor.mjs', import.meta.url));
  const supervisor = spawn(process.execPath, [script, ...command], {
    cwd: dir, env, detached: true, stdio: ['pipe', 'pipe', 'ignore', lockFd],
  });
  let cause = '';
  supervisor.stdout.setEncoding('utf8').on('data', chunk => { cause += chunk; });
  supervisor.stdin.on('error', () => {});
  const closed = once(supervisor, 'close');
  supervisor.stdin.end(qaPublicationPrompt(turn, { codex: true }));
  const [code, signal] = await closed;
  if (code !== 0) {
    const reasons = { ...codexErrors, auth: 'Codex не авторизован', config: 'Codex не принял конфигурацию публикации',
      spawn: 'не удалось запустить Codex', timeout: 'истёк срок хода публикации Codex' };
    const reason = Object.hasOwn(reasons, cause) ? reasons[cause] : `ход публикации Codex завершился с ошибкой (${signal ?? code})`;
    throw new Error(reason);
  }
}

// `answer` is the last message of the turn, `structured` the same by a schema, `failed` is the program's own verdict on it.
const claudeResult = turn => turn.findLast(event => event.type === 'result');
const codexAnswer = turn => turn.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text;
const agyResult = turn => turn.findLast(event => event.event === 'result')?.result;
const PROGRAMS = {
  claude: { ...cliProgramSpecs.claude, name: 'Claude Code', errors: claudeErrors,
    answer: turn => claudeResult(turn)?.result, structured: turn => claudeResult(turn)?.structured_output,
    failed: turn => claudeResult(turn)?.is_error !== false },
  codex: { ...cliProgramSpecs.codex, name: 'Codex', errors: codexErrors,
    answer: codexAnswer, structured: turn => parseJson(codexAnswer(turn)),
    failed: turn => codexTurnFailed(turn) || !turn.some(event => event.type === 'turn.completed') },
  // Antigravity may put words around the JSON in `response`: only the schema output is the answer.
  antigravity: { ...cliProgramSpecs.antigravity, name: 'Antigravity', errors: programErrors('Antigravity'),
    answer: turn => agyResult(turn)?.response, structured: turn => agyResult(turn)?.structured_output,
    failed: turn => agyResult(turn)?.status !== 'SUCCESS' },
};
const SIGNED_OUT = /not (?:logged|signed) in(?! to\b)|please (?:sign in|run \/login)|(?<!proxy )authentication (?:required|expired)|\bUNAUTHENTICATED\b|\b401 Unauthorized\b/iu;
// The program's own journal of a session, including Antigravity's on-disk transcript.
function stageJournal({ route, session, cwd }) {
  const file = route.engine === 'codex' ? codexRollout(session)
    : route.engine === 'claude' ? sessionTranscript(session, cwd, process.env)
      : route.engine === 'antigravity' ? antigravityTranscript(session, process.env)
        : null;
  return file ? fs.readFileSync(file) : Buffer.alloc(0);
}
// The model of this launch: only what it added to the journal counts, earlier turns may have run on another one.
function stageModel(saved, start, earlier) {
  let seen = {};
  try {
    seen = recordedModel(liveLog(stageJournal(saved).subarray(earlier).toString('utf8')));
  } catch {}
  if (saved.route.engine === 'antigravity' && !seen.model) {
    const initModel = typeof start?.init?.model === 'string' && start.init.model.trim() ? start.init.model.trim() : null;
    if (initModel) seen = sessionModel('antigravity', initModel);
  }
  return { model: seen.model ?? UNCONFIRMED, effort: seen.effort ?? UNCONFIRMED };
}
// One turn of the chosen program, for a stage and a one-shot helper alike. `reason` says why there is no answer to use.
async function runTurn({ route, cwd, packRoot: pack }, { prompt, resume, schema, log, fd, quarantine, onSession = () => {}, ...watch }) {
  const program = PROGRAMS[route.engine];
  const env = quarantine
    ? program.quarantineEnvironment(route, quarantine.sourceEnv, { tmpDir: quarantine.tmpDir })
    : { ...program.environment(route), [BOUND_PACK_ENV]: pack };
  const redactionEnv = quarantine ? { ...quarantine.sourceEnv, ...env } : env;
  const { command, args, stdin } = route.engine === 'codex' ? { command: 'codex', args: codexArguments(route, resume), stdin: prompt }
    : program.invocation({ thread_id: resume ?? (route.engine === 'claude' ? randomUUID() : null), packRoot: quarantine ? null : pack,
      model_launch: { model_parameter: route.model, effort_parameter: route.effort } }, { prompt, resume, quarantine });
  if (schema && route.engine !== 'codex') args.push('--json-schema', JSON.stringify(schema));
  else if (schema) {
    const file = path.join(cwd, 'schema.json');
    fs.writeFileSync(file, JSON.stringify(schema));
    args.push('--output-schema', file);
  }
  if (route.engine === 'codex') args.push('-');
  const redact = value => typeof value === 'string' ? redactSecrets(value, redactionEnv, route, SECRET_FORMATS) : value;
  // Redacting the values, not the line, keeps the journal readable as JSON.
  const clean = value => JSON.stringify(value, (_, entry) => redact(entry));
  const decoder = new StringDecoder('utf8'), events = [];
  const controller = quarantine ? new AbortController() : null;
  const onParentAbort = () => controller?.abort(quarantine?.signal?.reason);
  if (quarantine?.signal) {
    if (quarantine.signal.aborted) onParentAbort();
    else quarantine.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let rest = '', start = {}, session = null, quarantineViolation = null, quarantineInit = null, timedOut = false;
  const timeout = quarantine && Number.isFinite(quarantine.timeoutMs) && quarantine.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, quarantine.timeoutMs) : null;
  const take = line => {
    if (!line.trim() || quarantineViolation) return;
    const event = parseJson(line);
    fs.appendFileSync(fd, (event === undefined ? redact(line) : clean(event)) + '\n');
    if (!event || typeof event !== 'object') return;
    events.push(event);
    if (quarantine && event.type === 'system' && event.subtype === 'init') {
      const checked = validateQuarantineInit(event, quarantine.allowedServers);
      if (!checked.ok) {
        quarantineViolation = redact(checked.reason);
        controller.abort();
        return;
      }
      quarantineInit = checked;
    }
    const id = program.startIdentity(event)?.thread_id;
    if (!id) return;
    start = event;
    session = id;
    onSession(id);
  };
  let result;
  try {
    if (quarantine) await flushPendingSignals();
    quarantine?.onChildState?.(true);
    result = await runCliProcess(command, args, { ...watch, ...(controller ? { signal: controller.signal } : {}), cwd, env, input: stdin, maxBuffer: Infinity,
      onStdout: data => {
        const lines = (rest + decoder.write(data)).split('\n');
        rest = lines.pop();
        lines.forEach(take);
      } });
  } finally {
    quarantine?.onChildState?.(false);
    clearTimeout(timeout);
    quarantine?.signal?.removeEventListener('abort', onParentAbort);
  }
  take(rest);
  const turn = events.slice(Math.max(0, events.findLastIndex(event => event.type === 'turn.started')));
  const answer = schema ? program.structured(turn) : program.answer(turn), failed = program.failed(turn);
  const answered = !quarantineViolation && !timedOut && (schema ? answer !== null && typeof answer === 'object' : typeof answer === 'string' && answer.trim() !== '');
  let reason = null;
  if (quarantineViolation || timedOut || result.status !== 0 || !answered || !(session ?? resume) || failed || (quarantine && !quarantineInit)) {
    fs.writeFileSync(log + '.stderr.log', redact(result.stderr), { mode: 0o600 });
    const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
    // A line about an MCP server is that server's login, not the program's.
    const nonMcpStderr = result.stderr.split('\n').filter(line => !/\bmcp\b/iu.test(line)).join('\n');
    const errors = [...nonMcpStderr.split('\n'), failed ? JSON.stringify([claudeResult(turn), turn.at(-1)]) : ''];
    const signedOut = errors.some(line => SIGNED_OUT.test(line)) || (Boolean(quarantine) && claudeLoginFailure({ stdout: result.stdout, stderr: nonMcpStderr }));
    reason = quarantineViolation
      ?? (timedOut ? `карантин web-scout остановлен по таймауту (${Math.round(quarantine.timeoutMs / 1000)} с)`
        : cause ? program.errors[cause]
          : result.error ? (quarantine ? `карантин web-scout недоступен: не найден Claude CLI (${result.error.code}); откат в обычную сессию запрещён` : `ошибка запуска ${program.name} (${result.error.code})`)
            : result.signal ? `${program.name} остановлен сигналом ${result.signal}`
              : signedOut ? (quarantine ? 'карантин web-scout недоступен: нет входа в Claude Code; откат в обычную сессию запрещён' : `нет входа в ${program.name}`)
                : result.status ? `${program.name} вернул код ${result.status}`
                  : quarantine && !quarantineInit ? 'карантин web-scout не подтверждён: отсутствует событие system.init'
                    : failed && events.length ? `${program.name} завершил ход с ошибкой`
                      : !answered ? `${program.name} не вернул ${schema ? 'заключение по схеме' : 'ответ'}` : `${program.name} не назвал сессию`);
  }
  return { reason, answered, start, session: session ?? resume, events, quarantineInit, answer: !reason && answered ? JSON.parse(clean(answer)) : null };
}

function checkObservedStageModel(route, { model, effort }, log) {
  // Unknown is said as unknown; an answer of another model is not passed off as the chosen one's.
  const asked = route.engine === 'antigravity'
    ? agyExpected(route.model, route.effort)
    : sessionModel(route.engine, route.model, route.effort);
  const expectedModel = asked.model ?? route.model;
  if (model !== UNCONFIRMED && !observedModelMatches(model, expectedModel)) {
    reject(route.role, route, `ответила другая модель: ${model}. Журнал: ${log}`);
  }
  if (effort !== UNCONFIRMED && effort !== asked.effort) {
    reject(route.role, route, `усилие не совпадает (записано ${effort}, ожидалось ${asked.effort}). Журнал: ${log}`);
  }
}

async function runStage(options) {
  const { resume } = options, log = path.resolve(options.log), file = log + '.session.json';
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (resume && old?.session !== resume) throw new Error(`stage: в ${file} другая сессия: ${old?.session ?? 'нет'}`);
  if (!resume && old?.session) throw new Error(`stage: этап в этом журнале уже начат, продолжение: --resume ${old.session}`);
  const saved = resume ? old : { packRoot, cwd: process.cwd() }, text = [];
  if (options.role || !resume) {
    const stage = stageSession({ ...options, running: saved.route, pack: saved.packRoot });
    if (!stage.task) return stage;
    saved.route = stage.route;
    text.push(stage.task);
  }
  if (options.prompt) text.push(fs.readFileSync(options.prompt, 'utf8'));
  const { route } = saved, prompt = text.join('\n\n');
  if (!prompt.trim()) throw new Error('stage: передайте ответ владельца файлом в --prompt');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'a', 0o600), save = change => atomicJson(file, Object.assign(saved, change));
  let turn, earlier = 0;
  try {
    if (old?.process) {
      // Every refusal is behind. A killed command leaves its program running; two of them must not share a session.
      const { pid, procStart, procStartEpoch } = old.process;
      const failure = await stopHostGroup(pid, procStart, { procStartEpoch });
      if (failure && processStart(pid)) throw new Error(`stage: не удалось остановить прошлый процесс этапа (pid ${pid}): ${failure}`);
    }
    // An unreadable journal leaves the model unconfirmed, it does not stop the stage.
    if (resume) try { earlier = stageJournal(saved).length; } catch { earlier = Infinity; }
    turn = await runTurn(saved, { prompt, resume, log, fd, stallNotifyMs: 0,
      onSpawn: started => save({ process: started }), onSession: session => { if (!saved.session) save({ session }); } });
  } finally { fs.closeSync(fd); }
  const { reason, answered, start, session, answer } = turn;
  if (reason) reject(route.role, route, `${reason}. ${answered ? 'Ответ этапа сохранён в журнале' : 'Журнал'}: ${log}` +
    (saved.session ? `. Продолжить: --resume ${saved.session}` : ''));
  // A failed turn leaves the session it was resumed from.
  if (session !== saved.session) save({ session });
  const observed = stageModel(saved, start, session === resume ? earlier : 0);
  checkObservedStageModel(route, observed, log);
  return { role: route.role, engine: route.engine, requestedModel: route.model, requestedEffort: route.effort,
    session, ...observed, log, result: answer };
}

// One task to a fresh session of the chosen program, one answer: a scout, the idea helper or the second voice.
async function askOnce(route, options, { cwd = process.cwd(), schema, prefix = '', budget, quarantine }) {
  if (!options.log || !options.prompt) reject(route.role, route, 'укажите новый файл журнала в --log и файл задания в --prompt');
  const prompt = fs.readFileSync(options.prompt, 'utf8'), log = path.resolve(options.log), job = { route, cwd, packRoot };
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const fd = fs.openSync(log, 'wx', 0o600);
  let turn;
  try { turn = await runTurn(job, { prompt: launchTiming(options, budget) + prefix + prompt, schema, log, fd, quarantine }); }
  finally { fs.closeSync(fd); }
  if (turn.reason) reject(route.role, route, `${turn.reason}. Журнал: ${log}`);
  const { session, start, answer, events, quarantineInit } = turn;
  const observed = quarantine
    ? (() => {
      const seen = recordedModel(events);
      return { model: seen.model ?? start?.model ?? UNCONFIRMED, effort: seen.effort ?? UNCONFIRMED };
    })()
    : stageModel({ ...job, session }, start, 0);
  checkObservedStageModel(route, observed, log);
  return {
    role: route.role, engine: route.engine, requestedModel: route.model, requestedEffort: route.effort,
    session, ...observed, log, result: answer,
    ...(quarantineInit ? { quarantine: true, unavailableMcp: quarantineInit.unavailableMcp } : {}),
  };
}

const QUARANTINE_MCP_NOTE = 'Если часть публичных MCP-серверов недоступна, продолжай работу с оставшимися и явно укажи в итоге, каких инструментов не было.';
const QUARANTINE_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const WEB_SCOUT_TEMP_PREFIX = 'mono-web-scout-';
const WEB_SCOUT_TEMP_RE = /^mono-web-scout-[A-Za-z0-9]{6}$/;
const WEB_SCOUT_OWNER_FILE = 'owner.json';
const WEB_SCOUT_UNKNOWN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const flushPendingSignals = () => new Promise(resolve => setTimeout(() => setImmediate(resolve), 0));

function webScoutOwnerDead(owner, {
  selfPid = process.pid,
  signalPid = pid => process.kill(pid, 0),
  readStart = processStart,
  readStartEpoch = processStartEpoch,
} = {}) {
  const pid = owner?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === selfPid) return false;
  try {
    signalPid(pid);
  } catch (error) {
    if (error?.code === 'ESRCH') return true;
    if (error?.code !== 'EPERM') return false;
  }
  const hasStart = typeof owner?.procStart === 'string' && owner.procStart.trim().length > 0;
  const hasEpoch = Number.isFinite(owner?.procStartEpoch);
  if (!hasStart && !hasEpoch) return null;
  if (hasEpoch) {
    const liveEpoch = readStartEpoch(pid);
    if (Number.isFinite(liveEpoch)) return liveEpoch !== owner.procStartEpoch;
  }
  if (hasStart) {
    const liveStart = readStart(pid);
    if (typeof liveStart === 'string' && liveStart.trim()) {
      const norm = value => value.replace(/\s+/g, ' ').trim();
      return norm(liveStart) !== norm(owner.procStart);
    }
  }
  try { signalPid(pid); return false; }
  catch (error) { return error?.code === 'ESRCH'; }
}

export function cleanupStaleWebScoutDirs(baseDir, {
  now = () => Date.now(),
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  maxUnknownAgeMs = WEB_SCOUT_UNKNOWN_MAX_AGE_MS,
  selfPid = process.pid,
  signalPid = pid => process.kill(pid, 0),
  readStart = processStart,
  readStartEpoch = processStartEpoch,
} = {}) {
  try {
    if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir)) return [];
    const baseStat = fs.lstatSync(baseDir, { throwIfNoEntry: false });
    if (!baseStat) return [];
    const resolvedBase = fs.realpathSync(baseDir);
    if (!fs.statSync(resolvedBase).isDirectory()) return [];
    const removed = [];
    for (const name of fs.readdirSync(resolvedBase)) {
      if (!WEB_SCOUT_TEMP_RE.test(name)) continue;
      try {
        const entry = path.join(resolvedBase, name);
        const st = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        if (typeof uid === 'number' && typeof st.uid === 'bigint' && Number(st.uid) !== uid) continue;
        const resolvedEntry = fs.realpathSync(entry);
        if (!path.isAbsolute(resolvedEntry) || path.dirname(resolvedEntry) !== resolvedBase ||
            !WEB_SCOUT_TEMP_RE.test(path.basename(resolvedEntry))) continue;
        let ownerDead = null;
        const ownerPath = path.join(resolvedEntry, WEB_SCOUT_OWNER_FILE);
        const ownerStat = fs.lstatSync(ownerPath, { throwIfNoEntry: false });
        if (ownerStat && !ownerStat.isSymbolicLink() && ownerStat.isFile() &&
            (typeof uid !== 'number' || typeof ownerStat.uid !== 'number' || ownerStat.uid === uid)) {
          try {
            const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
            ownerDead = webScoutOwnerDead(owner, { selfPid, signalPid, readStart, readStartEpoch });
          } catch { ownerDead = null; }
        }
        if (ownerDead === false) continue;
        if (ownerDead === null) {
          let newestMtime = Number(st.mtimeMs);
          const mcpStat = fs.lstatSync(path.join(resolvedEntry, 'public-mcp.json'), { throwIfNoEntry: false });
          if (mcpStat && !mcpStat.isSymbolicLink()) newestMtime = Math.max(newestMtime, mcpStat.mtimeMs);
          if (now() - newestMtime < maxUnknownAgeMs) continue;
        }
        const fresh = fs.lstatSync(resolvedEntry, { bigint: true, throwIfNoEntry: false });
        if (!fresh || fresh.isSymbolicLink() || !fresh.isDirectory() ||
            fresh.dev !== st.dev || fresh.ino !== st.ino) continue;
        fs.rmSync(resolvedEntry, { recursive: true, force: true });
        removed.push(resolvedEntry);
      } catch {}
    }
    return removed;
  } catch { return []; }
}

export async function runHelper(options, { timeoutMs, sourceEnv = process.env } = {}) {
  if (!isHelper(options.role)) throw new Error('scout: для запуска нужна роль scout или idea-helper');
  const { mode, quarantine: isQuarantine, modelFallback, ...route } = await prepareAgentLaunch(options);
  if (!mode.endsWith('-cli')) reject(route.role, route, 'для этой роли используйте ' + mode);
  const task = options.task ? fs.readFileSync(options.task, 'utf8') : '';
  if (options.task && !task.trim()) reject(route.role, route, 'файл задания разведчика пуст');
  const body = route.role === 'scout' ? definitionParts(fs.readFileSync(path.join(packRoot, 'agents', options.kind + '-scout.md'), 'utf8')).body
    : 'Собери факты по заданию. Только чтение: ничего не меняй и не записывай.';
  const prefix = [body, isQuarantine ? QUARANTINE_MCP_NOTE : '', task].filter(Boolean).join('\n\n') + '\n\n';
  if (!isQuarantine) return askOnce(route, options, { prefix, budget: { seconds: 300 } });
  const tmpBase = fs.realpathSync(os.tmpdir());
  cleanupStaleWebScoutDirs(tmpBase);
  const abort = new AbortController();
  let tempRoot = null, signalSeen = null, childActive = false;
  const removeTemp = () => {
    if (tempRoot && path.isAbsolute(tempRoot) && path.dirname(tempRoot) === tmpBase &&
        path.basename(tempRoot).startsWith(WEB_SCOUT_TEMP_PREFIX)) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  };
  const onSignal = sig => {
    if (signalSeen) return;
    signalSeen = sig;
    abort.abort(sig);
    if (!childActive) removeTemp();
  };
  const handlers = QUARANTINE_SIGNALS.map(sig => [sig, () => onSignal(sig)]);
  for (const [sig, fn] of handlers) process.on(sig, fn);
  process.once('exit', removeTemp);
  try {
    tempRoot = fs.mkdtempSync(path.join(tmpBase, WEB_SCOUT_TEMP_PREFIX));
    const ownerProcStart = processStart(process.pid);
    const ownerProcStartEpoch = processStartEpoch(process.pid);
    fs.writeFileSync(path.join(tempRoot, WEB_SCOUT_OWNER_FILE), JSON.stringify({
      pid: process.pid,
      ...(ownerProcStart ? { procStart: ownerProcStart } : {}),
      ...(Number.isFinite(ownerProcStartEpoch) ? { procStartEpoch: ownerProcStartEpoch } : {}),
    }), { flag: 'wx', mode: 0o600 });
    const cwd = path.join(tempRoot, 'cwd');
    const tmpDir = path.join(tempRoot, 'tmp');
    fs.mkdirSync(cwd, { mode: 0o700 });
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    const mcpConfig = buildPublicMcpConfig(sourceEnv);
    const mcpConfigPath = path.join(tempRoot, 'public-mcp.json');
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), { flag: 'wx', mode: 0o600 });
    const defaultTimeoutMs = (packDefaults(packRoot).waits?.helperSec ?? 2100) * 1000;
    const result = await askOnce(route, options, {
      cwd, prefix, budget: { seconds: 300 },
      quarantine: {
        mcpConfigPath, tmpDir, sourceEnv, signal: abort.signal,
        onChildState: active => { childActive = active; },
        allowedServers: new Set(Object.keys(mcpConfig.mcpServers)),
        timeoutMs: timeoutMs ?? defaultTimeoutMs,
      },
    });
    await flushPendingSignals();
    if (signalSeen) reject(route.role, route, `Claude Code остановлен сигналом ${signalSeen}`);
    return { ...result, ...(modelFallback ? { modelFallback } : {}) };
  } finally {
    removeTemp();
    process.removeListener('exit', removeTemp);
    for (const [sig, fn] of handlers) process.removeListener(sig, fn);
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  const flags = ['role', 'host', 'kind', 'config', 'definition', 'name', 'session-started', 'log', 'transcript', 'turn', 'prompt', 'task', 'personal-roles'];
  flags.push('session', 'target', 'read', 'caller', 'work-started', 'round', 'round-limit', 'delivery-root', 'delivery-issue',
    'project', 'title', 'lead', 'open-target', 'open-model', 'orchestrator-id', 'resume');
  const { values } = parseArgs({ args, options: { ...Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])),
    delegated: { type: 'boolean' }, native: { type: 'boolean' } } });
  const options = { ...values, file: values.config };
  switch (command) {
    case 'route': {
      let profile;
      if (values['personal-roles'] !== undefined) {
        const raw = values['personal-roles'].trim();
        const parsed = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('route: --personal-roles must be a JSON object or file');
        profile = { roles: parsed };
      }
      console.log(JSON.stringify(roleRouteSummary({ role: options.role, host: options.host ?? 'claude-code', file: options.file, profile })));
      break;
    }
    case 'render': {
      const route = agentRoute(options);
      const source = fs.readFileSync(options.definition, 'utf8');
      process.stdout.write(renderAgentDefinition(source, route));
      break;
    }
    case 'check':
      console.log(JSON.stringify(await prepareAgentLaunch(options)));
      break;
    case 'stage': {
      const stage = { ...options, openTarget: options['open-target'], openModel: options['open-model'], orchestratorId: options['orchestrator-id'] };
      if (stage.resume && !stage.log) throw new Error('stage --resume: укажите в --log журнал начатого этапа');
      console.log(JSON.stringify(stage.log ? await runStage(stage) : stageSession(stage)));
      break;
    }
    case 'recorded':
      console.log(JSON.stringify(recordedModel(liveLog(fs.readFileSync(options.log, 'utf8')))));
      break;
    case 'scout':
      console.log(JSON.stringify(await runHelper(options)));
      break;
    case 'verify': {
      const route = { role: options.role, ...agentRoute(options) };
      const transcript = options.transcript ? parseLog(fs.readFileSync(options.transcript, 'utf8')) : undefined;
      const events = parseLog(fs.readFileSync(options.log, 'utf8'));
      console.log(JSON.stringify(verifyAgentModel(events, route, { ...options, transcript })));
      break;
    }
    default:
      throw new Error('Usage: agent-launch.mjs route|render|check|stage|recorded|scout|verify --host <host>');
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
