#!/usr/bin/env node
import { helperTiming } from './timing.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { CHAT_HOSTS, packDefaults, readMergedConfig, roleRoute, roleScope } from './settings.mjs';
import { launchConfig, launchProfile, withProfile } from './model-profiles.mjs';
import { adaptRouteForAvailable, codexRollout, namedModelEffort, oneAgentNotice, parseAvailable, resolveAgyModel, resolveWebScoutRoute, sessionModel, sessionName, unknownAvailableWarning, workerLaunch } from './model-routing.mjs';
import { buildPublicMcpConfig, cliProgramSpecs, validateQuarantineInit } from './web-scout-quarantine.mjs';
import { claudeLoginFailure } from './claude-login.mjs';
import { checkSettingsModels, isNativeRoute, modelMismatch } from './login-preflight.mjs';
import { BOUND_PACK_ENV, boundPackRoot, engineFamily, isMain, modelFamily, processStart, processStartEpoch, processTable, redactError, redactSecrets, SECRET_FORMATS, SHORT_CLAUDE_MODEL, stderrInfraCause, streamFailureCause, codexTurnFailed, wholeConfigRole, withWorkingGitPath } from './runtime.mjs';
import { hostGroupState, stopHostGroup } from './host-verification.mjs';

const PLUGIN_SCOUT_KINDS = Object.freeze({ 'mono:linear-scout': 'linear', 'mono:code-scout': 'code', 'mono:web-scout': 'web' });
const PLUGIN_WORKBENCH_ROLES = Object.freeze({
  idea: 'stage-idea',
  research: 'stage-research',
  discovery: 'stage-discovery',
  design: 'stage-design',
  'tech-evaluation': 'stage-tech-evaluation',
  handoff: 'stage-handoff',
  qa: 'qa',
});
export const PLUGIN_ROLES = Object.freeze({
  ...Object.fromEntries(Object.entries(PLUGIN_WORKBENCH_ROLES).map(([id, role]) => ['mono:' + id, { id, role, file: `agents/${id}.md` }])),
  ...Object.fromEntries(Object.entries(PLUGIN_SCOUT_KINDS).map(([name, kind]) => [name, { id: kind + '-scout', role: 'scout', kind, file: `agents/${kind}-scout.md` }])),
});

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
    const child = spawn(command, args, { cwd, env: withWorkingGitPath(env ?? process.env, { cwd: cwd ?? process.cwd() }), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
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

// `profile` is the personal profile a started attempt recorded; without it the live one applies.
export function agentRoute({ role, host, file, profile, available }, settings) {
  const parsed = parseAvailable(available);
  if (wholeConfigRole(role)) {
    if (host !== undefined && !CHAT_HOSTS.includes(host)) throw new Error('укажите хост claude-code, codex или antigravity');
    const loaded = settings
      ? { raw: settings, merged: settings }
      : (file ? readMergedConfig(file) : { raw: {}, merged: {} });
    const active = settings ? { roles: {} } : (profile ?? launchProfile());
    const route = workerLaunch(loaded, role, active, packRoot).route;
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(redactError(mismatch));
    return adaptRouteForAvailable(route, { role, host: host ?? 'claude-code', config: loaded.merged, profile: active, available: parsed, packRoot }).route;
  }
  if (!CHAT_HOSTS.includes(host)) throw new Error('укажите хост claude-code, codex или antigravity');
  const defaults = packDefaults(packRoot).models;
  if (!isHelper(role) && !['second-voice', 'qa'].includes(role) && !(role?.startsWith('stage-') && Object.hasOwn(defaults.roles, role))) {
    throw new Error('неизвестная роль запуска: ' + role);
  }
  let config, route;
  const base = settings ?? (file ? readMergedConfig(file).merged : {});
  const active = settings ? { roles: {} } : (profile ?? launchProfile());
  try {
    const scoped = roleScope(base, role, defaults);
    config = settings ? scoped : launchConfig(scoped, role, { host, packRoot, active });
    route = roleRoute(role, config, { host, packRoot });
  } catch (error) {
    const model = config?.models?.roles?.[role]?.model ?? 'модель не разрешена';
    reject(role, { model }, error.message);
  }
  const mismatch = modelMismatch(role, route);
  if (mismatch) throw new Error(redactError(mismatch));
  return adaptRouteForAvailable(route, { role, host, config: base, profile: active, available: parsed, packRoot }).route;
}

export function roleRouteSummary({ role, host = 'claude-code', file, profile, available }) {
  const parsed = parseAvailable(available);
  const active = profile ?? launchProfile();
  let base, config, baseRoute, entry;
  if (wholeConfigRole(role)) {
    const loaded = file ? readMergedConfig(file) : { raw: {}, merged: {} };
    base = loaded.merged;
    ({ config, route: baseRoute } = workerLaunch(loaded, role, active, packRoot));
    const mismatch = modelMismatch(role, baseRoute);
    if (mismatch) throw new Error(redactError(mismatch));
    entry = config.models?.roles?.[role] ?? (role === 'worker-default' ? config.models?.roles?.['worker-claude'] : undefined) ?? {};
  } else {
    const defaults = packDefaults(packRoot).models;
    base = file ? readMergedConfig(file).merged : {};
    config = launchConfig(roleScope(base, role, defaults), role, { host, packRoot, active });
    baseRoute = agentRoute({ role, host, file, profile: active });
    entry = config.models?.roles?.[role] ?? {};
  }
  const { route, adapted, target, explicitEffort: adaptedEffort } = adaptRouteForAvailable(baseRoute, {
    role, host, config: base, profile: active, available: parsed, packRoot,
  });
  const chosen = ['engine', 'transport', 'model'].some(field => entry[field] !== undefined);
  const explicitEffort = adapted ? adaptedEffort : entry.effort;
  const effortSource = explicitEffort !== undefined || (!adapted && chosen && namedModelEffort(route, explicitEffort) !== null) ? 'explicit' : 'default';
  const notice = oneAgentNotice(parsed);
  const warning = unknownAvailableWarning(parsed);
  return {
    role,
    engine: route.engine,
    family: modelFamily(route, packRoot) ?? engineFamily(route.engine),
    model: route.model,
    effort: route.effort,
    effortSource,
    session: { ...sessionModel(route.engine, route.model, route.effort), target },
    ...(notice ? { notice } : {}),
    ...(warning ? { warning } : {}),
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

function launchMode({ role, kind, host }, route) {
  const [engine, agent] = NATIVE[host];
  if (role === 'second-voice') return 'workbench-session';
  if (isQuarantinedWebScout({ role, kind })) return 'claude-cli';
  if (role === 'qa') {
    if (route.engine !== 'claude') return PROCESSES[route.engine];
    if (host !== 'claude-code') return 'claude-cli';
    if (!SHORT_CLAUDE_MODEL.test(route.model)) return 'claude-cli';
    return 'claude-agent';
  }
  if (isHelper(role)) {
    if (role === 'scout' && !kinds.includes(kind)) reject(role, route, 'укажите вид разведчика: code, linear или web');
    // The Agent call takes only a short Claude name: an exact version needs a process.
    if (agent === 'claude-agent' && !SHORT_CLAUDE_MODEL.test(route.model)) return PROCESSES[route.engine];
  } else if (route.engine === 'claude' && agent === 'claude-agent' && !SHORT_CLAUDE_MODEL.test(route.model)) {
    return 'claude-cli';
  }
  return route.engine === engine ? agent : PROCESSES[route.engine];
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
    if (launchMode({ role, host, kind: 'code' }, route) !== 'claude-agent' || role === 'idea-helper') return null;
    return pluginRoleModelProblem(pluginRoleOverrides(Object.values(PLUGIN_ROLES).find(entry => entry.role === role), route));
  })().catch(error => error.message);
  return { route, problem };
}

export function helperLaunch(options) {
  if (!isHelper(options.role)) throw new Error('scout: для запуска нужна роль scout или idea-helper');
  const quarantine = isQuarantinedWebScout(options);
  const { route, modelFallback } = quarantine ? webScoutRoute(options) : { route: agentRoute(options), modelFallback: null };
  const mode = launchMode(options, route);
  return { role: options.role, ...route, mode, ...(quarantine ? { quarantine: true } : {}), ...(modelFallback ? { modelFallback } : {}) };
}

const STAGE_LABELS = { 'stage-idea': 'Идея', 'stage-research': 'Исследование', 'stage-discovery': 'Требования',
  'stage-design': 'Дизайн', 'stage-tech-evaluation': 'Техрешение', 'stage-handoff': 'Пакет задач' };
const LEADS = { owner: 'Ведёт владелец.', orchestrator: 'Ведёт сессия проекта.', project: 'Ведёт сессия проекта.' };

// MONO-1220 / MONO-1494: whether a stage stays in the open Workbench session or needs its own, with the ready spawn_agent
// parameters. A new idea opens as a top-level (`sibling`) session; stages of a project open as its `child` sessions.
// `task` is a file with the owner's own words; a new idea has no project or lead yet and cannot go without it.
export function stageSession({ role, file, project, title, lead, task, openTarget, openModel, orchestratorId, available, pack = packRoot }) {
  if (!Object.hasOwn(STAGE_LABELS, role)) throw new Error('укажите роль этапа: ' + Object.keys(STAGE_LABELS).join(', '));
  const newIdea = role === 'stage-idea' && !project;
  if (![file, project || (newIdea && task), project || title, openTarget, openModel].every(Boolean) || !(Object.hasOwn(LEADS, lead) || (role === 'stage-idea' && !lead)))
    throw new Error('stage: нужны --config, --project, --lead owner|project|orchestrator, --open-target и --open-model; ' +
      'для новой идеи вместо --project и --lead нужны --title и файл со словами владельца в --task');
  const parsed = parseAvailable(available);
  const openEngine = ['claude', 'codex', 'antigravity'].find(name => openTarget === name || openTarget.startsWith(name + '-')) ?? openTarget;
  const host = parsed
    ? (openEngine === 'codex' ? 'codex' : openEngine === 'antigravity' ? 'antigravity' : 'claude-code')
    : 'claude-code';
  const defaults = packDefaults(packRoot).models;
  let config, route, target, sources, merged;
  try {
    merged = readMergedConfig(file).merged;
    const active = launchProfile();
    const scoped = roleScope(merged, role, defaults);
    ({ config, sources } = withProfile(scoped, role, { host, packRoot, active }));
    const baseRoute = agentRoute({ role, host }, config);
    ({ route, target } = adaptRouteForAvailable(baseRoute, { role, host, config: merged, profile: active, available: parsed, packRoot }));
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(mismatch);
    if (!isNativeRoute(route)) reject(role, route, 'Workbench открывает этап только по подписке');
  } catch (error) {
    if (parsed && !parsed.engines.includes('claude')) throw error;
    throw new Error(`${error.message}. Можно взять ${defaults.roles[role].claude.model} в Claude`);
  }
  const { engine, model, effort } = route;
  const chosen = ['engine', 'transport', 'model'].some(field => config.models?.roles?.[role]?.[field] !== undefined);
  const explicitEffort = config.models?.roles?.[role]?.effort;
  const effortSource = explicitEffort !== undefined || (chosen && namedModelEffort(route, explicitEffort) !== null) ? 'explicit' : 'default';
  const session = { ...sessionModel(engine, model, effort), target };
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
  const warning = unknownAvailableWarning(parsed);
  const answer = { role, engine, model, effort, chosen, effortSource, ...(warning ? { warning } : {}) };
  // A new idea in Workbench always gets its own top-level (sibling) session; existing project stages keep model splitting.
  // Next initiative projects and repair sessions without an existing session open directly via spawn_agent (relation: "sibling").
  if (!newIdea && (!chosen || (sameProgram && sameModel))) return { ...answer, spawnAgent: null };
  const openFamily = Object.keys(defaults.families).find(name => defaults.families[name] === openEngine);
  const openDefaultEffort = openFamily ? (defaults.roles[role]?.[openFamily]?.effort ?? null) : null;
  const openSession = !chosen ? sessionModel(openEngine, resolvedOpenModel, explicitEffort ?? openDefaultEffort) : null;
  const spawnFields = chosen
    ? { ...session, ...(sameProgram ? { target: openTarget } : {}) }
    : { target: openTarget, ...(openSession.model ? { model: openSession.model } : {}), ...(openSession.effort ? { effort: openSession.effort } : {}) };
  const label = STAGE_LABELS[role], name = sessionName(newIdea ? title : label);
  const relation = newIdea ? 'sibling' : 'child';
  const effectiveEngine = chosen ? engine : openEngine;
  const openBaseForPicked = openEngine === 'antigravity' ? agyExpected(resolvedOpenModel).model : resolvedOpenModel;
  const effectiveModel = chosen ? (session.model ?? stageModelName) : (spawnFields.model ?? openBaseForPicked);
  const effectiveEffort = chosen ? session.effort : spawnFields.effort;
  const picked = `${effectiveModel} в ${effectiveEngine}${effectiveEffort ? `, усилие ${effectiveEffort}` : ''}`;
  const modelLine = `Модель: ${picked}`;
  const productBits = [
    merged.projectName && `продукт: ${merged.projectName}`,
    merged.linearTeam && `команда Linear: ${merged.linearTeam}`,
  ].filter(Boolean);
  const configLine = `Настройки продукта: ${path.resolve(file)}${productBits.length ? ` (${productBits.join(', ')})` : ''}`;
  const orchRef = orchestratorId
    ? `сессии оркестратора (${orchestratorId})`
    : 'сессии оркестратора (найди её через `list_agents` со `scope: "workbench"`)';
  const text = [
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
    `Только в итоговом возврате ${newIdea ? 'сессии оркестратора' : 'сессии проекта'} (не в репликах владельцу и не в комментарии проекта) добавь последней строкой: «${modelLine}».`,
  ].join('\n\n');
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

const sessionId = event => event?.session_id ?? event?.sessionId;

// Every effort the journal records for one response.
function recordedClaudeEfforts(events, response) {
  const sameAgent = row => sessionId(row) === sessionId(response) && row.agentId === response.agentId;
  const effort = [response.effort];
  const refs = new Set([response.requestRef].filter(Boolean));
  for (const row of events) {
    if (row.type === 'api-request' && refs.has(row.id) && sameAgent(row)) effort.push(row.params?.output_config?.effort);
  }
  return effort.filter(value => value != null);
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

// What a helper's journal records for its reply; null is unknown.
function recordedModel(events, { env = process.env } = {}) {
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

function sessionTranscript(id, cwd, env) {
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
          : result.error ? (quarantine
            ? (result.error.code === 'ENOENT'
              ? 'карантин web-scout недоступен: для веб-разведки нужен Claude Code, но он не установлен на этом компьютере; откат в обычную сессию запрещён'
              : `карантин web-scout недоступен: не удалось запустить Claude Code (${result.error.code}); откат в обычную сессию запрещён`)
            : `ошибка запуска ${program.name} (${result.error.code})`)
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

// One task to a fresh session of the chosen program, one answer: a scout or the idea helper.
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
  const { mode, quarantine: isQuarantine, modelFallback, ...route } = helperLaunch(options);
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
  const flags = ['role', 'host', 'kind', 'config', 'log', 'prompt', 'task', 'personal-roles', 'available',
    'work-started', 'round', 'round-limit', 'project', 'title', 'lead', 'open-target', 'open-model', 'orchestrator-id'];
  const { values } = parseArgs({ args, options: Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])) });
  const options = { ...values, file: values.config };
  if (options.available !== undefined && !['route', 'stage'].includes(command)) {
    throw new Error(`${command ?? 'agent-launch'}: --available поддерживается только для route и stage`);
  }
  switch (command) {
    case 'route': {
      let profile;
      if (values['personal-roles'] !== undefined) {
        const raw = values['personal-roles'].trim();
        const parsed = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('route: --personal-roles must be a JSON object or file');
        profile = { roles: parsed };
      }
      console.log(JSON.stringify(roleRouteSummary({ role: options.role, host: options.host ?? 'claude-code', file: options.file, profile, available: options.available })));
      break;
    }
    case 'stage': {
      if (options.log !== undefined) throw new Error('stage: запуск через --log удалён');
      const stage = { ...options, openTarget: options['open-target'], openModel: options['open-model'], orchestratorId: options['orchestrator-id'] };
      console.log(JSON.stringify(stageSession(stage)));
      break;
    }
    case 'scout':
      console.log(JSON.stringify(await runHelper(options)));
      break;
    default:
      throw new Error('Usage: agent-launch.mjs route|stage|scout --host <host>');
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
