#!/usr/bin/env node
import { helperTiming } from './timing.mjs';
import { deliveryTiming } from './orchestrator/command-state.mjs';
import fs from 'node:fs';
import { decisionRoots, decisionScratch, protectedInput, protectedLocation, workerGrants } from './decision-storage.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { CONFIG_FILE, CHOICES_FILE, packDefaults, readSettings, roleRoute } from './settings.mjs';
import { launchConfig, launchProfile, withProfile } from './model-profiles.mjs';
import { sessionModel, sessionName, workerLaunch, workerTransports } from './worker-transport.mjs';
import { checkSettingsModels, isNativeRoute, modelMismatch } from './login-preflight.mjs';
import { atomicJson, BOUND_PACK_ENV, boundPackRoot, engineFamily, isMain, processStart, processStartEpoch, processTable, redactEnvSecrets, redactSecrets, SECRET_FORMATS, stderrInfraCause, streamFailureCause, codexTurnFailed } from './runtime.mjs';
import { hostGroupState, stopHostGroup } from './review-rounds.mjs';
import { qaPublicationPrompt } from './qa-publication.mjs';
import { hostKind, wbName, processBudget } from './workbench-host.mjs';
import { isPluginRole, PLUGIN_ROLES } from './workbench-roles.mjs';
import { checkLaunch, after } from './workbench.mjs';

const packRoot = boundPackRoot() ?? path.resolve(import.meta.dirname, '..');
const kinds = ['code', 'linear', 'web'];
const hosts = ['claude-code', 'codex'];
const shortClaudeModel = /^(sonnet|opus|haiku)$/u;
export const SECOND_VOICE_STALL_NOTIFY_SEC = 1800;
const SECOND_VOICE_STALL_NOTIFY_MS = SECOND_VOICE_STALL_NOTIFY_SEC * 1000;

export function runSecondVoiceProcess(
  command,
  args,
  {
    cwd,
    env,
    input = '',
    stallNotifyMs = SECOND_VOICE_STALL_NOTIFY_MS,
    stallSec = stallNotifyMs / 1000,
    maxBuffer = 16 * 1024 * 1024,
    onStall = info => console.error(`warning: second-voice silent for ${info.silentSec} s (no progress); still running`),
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
    if (signal?.aborted) {
      resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: null, interrupted: true, stallNotifications: 0 });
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
    const onAbort = () => interrupt('SIGTERM');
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
  if (!hosts.includes(host)) throw new Error('укажите хост claude-code или codex');
  const defaults = packDefaults(packRoot).models;
  if (!['scout', 'second-voice', 'qa'].includes(role) && !(role?.startsWith('stage-') && Object.hasOwn(defaults.roles, role))) {
    throw new Error('неизвестная роль запуска: ' + role);
  }
  let config, route;
  try {
    config = settings ?? launchConfig(file ? readSettings({ file }).merged : {}, role, { host, packRoot, active: profile });
    route = roleRoute(role, config, { host, packRoot });
  } catch (error) {
    const model = config?.models?.roles?.[role]?.model ?? 'модель не разрешена';
    reject(role, { model }, error.message);
  }
  // `gemini-4-neon-low` without its own effort field means low, not the role's default.
  const named = isStage(role) && route.engine === 'antigravity' && config.models?.roles?.[role]?.effort === undefined
    ? sessionModel(route.engine, route.model).effort : null;
  return named ? { ...route, effort: named } : route;
}

const reject = (role, route, reason) => { throw new Error(`${role} (${route.model}): ${reason}`); };

const isStage = role => /^stage-/u.test(role);

function launchMode({ role, kind, host, delegated, name }, route, workbench) {
  if (role === 'second-voice') return route.engine + '-cli';
  if (role === 'qa') {
    if (route.engine === 'codex') return 'codex-cli';
    return host === 'claude-code' ? 'claude-agent' : 'claude-cli';
  }
  if (role !== 'scout') {
    if (workbench && route.engine !== 'claude') {
      // A standalone issue borrows the handoff role but is no project stage.
      if (name === 'mono:issue') reject(role, route, 'Workbench требует установленную роль Claude');
      return 'workbench-session';
    }
    if (route.engine === 'antigravity') {
      if (name === 'mono:issue') reject(role, route, 'mono:issue на Antigravity не запускается');
      return 'agy-cli';
    }
    if (route.engine === 'codex') return host === 'codex' ? 'codex-agent' : 'codex-cli';
    return host === 'claude-code' ? 'claude-agent' : 'claude-cli';
  }
  if (!kinds.includes(kind)) reject(role, route, 'укажите вид разведчика: code, linear или web');
  if (route.engine === 'claude') {
    return host === 'claude-code' && (delegated || shortClaudeModel.test(route.model)) ? 'claude-agent' : 'claude-cli';
  }
  return host === 'codex' ? 'codex-agent' : 'codex-cli';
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

// A worker or review role as a new attempt resolves it, from the settings file here.
function workerRoute(role, file) {
  const settings = file ? readSettings({ file }) : { raw: {}, merged: {} };
  return role.startsWith('worker-') ? workerLaunch(settings, role, launchProfile(), packRoot).route
    : roleRoute(role, launchConfig(settings.merged, role, { packRoot }), { packRoot });
}

// The role's route here and, for the personal profile's answer, why it cannot run; `problem` is null when it can.
export async function launchView({ role, host, file, workbench }) {
  let route;
  const problem = await (async () => {
    const worker = /^(worker|code-review)/u.test(role);
    route = worker ? workerRoute(role, file) : agentRoute({ role, host, file });
    const { errors } = await checkSettingsModels([[role, route]]);
    if (errors.length || worker) return errors[0] ?? null;
    if (role === 'second-voice') return null;
    if (isStage(role)) return !workbench || isNativeRoute(route) ? null : `${route.model}: Workbench открывает этап только по подписке`;
    if (workbench && !(isNativeRoute(route) && ['claude', role === 'qa' && 'codex'].includes(route.engine)))
      return `${route.model}: Workbench запускает эту роль только на Claude${role === 'qa' ? ' или Codex' : ''} по подписке`;
    if (launchMode({ role, host, kind: 'code', delegated: workbench }, route) !== 'claude-agent') return null;
    const { model } = pluginRoleOverrides(Object.values(PLUGIN_ROLES).find(entry => entry.role === role), route);
    return !model || /^(opus|sonnet|haiku|fable)$/u.test(model) ? null
      : `${model}: Claude Code принимает для этой роли только короткое имя (opus, sonnet, haiku, fable)`;
  })().catch(error => error.message);
  return { route, problem };
}

export async function prepareAgentLaunch(options, _probes = {}, budget = processBudget()) {
  let workbench = wbName(options.name) || options.session !== undefined;
  if (!workbench) workbench = hostKind(options.role, budget) === 'workbench';
  const voice = options.role === 'second-voice' && options.host === 'claude-code';
  if (workbench && voice) checkLaunch(options, undefined, budget);
  const route = agentRoute(options);
  if (options.expectedEngine && route.engine !== options.expectedEngine)
    reject(options.role, route, `этот запуск требует модель ${options.expectedEngine === 'codex' ? 'GPT' : 'Claude'}`);
  const mode = launchMode(options, route, workbench);
  if (workbench && !voice && !['claude-agent', 'workbench-session'].includes(mode)) reject(options.role, route, 'Workbench требует установленную роль Claude');
  let agentParams;
  if (mode === 'claude-agent') {
    const pluginRole = isPluginRole(options.name) ? PLUGIN_ROLES[options.name] : null;
    if (pluginRole && (pluginRole.role !== options.role || (options.kind && pluginRole.kind !== options.kind))) {
      reject(options.role, route, `имя плагинной роли ${options.name} не совпадает с ролью запуска`);
    }
    if (workbench) checkLaunch(options, route, budget);
    if (pluginRole) agentParams = pluginRoleOverrides(pluginRole, route);
    else checkDefinition(options, route, workbench);
  }
  return { role: options.role, ...route, mode, ...(agentParams ? { agentParams } : {}) };
}

const STAGE_LABELS = { 'stage-idea': 'Идея', 'stage-research': 'Исследование', 'stage-discovery': 'Требования',
  'stage-design': 'Дизайн', 'stage-tech-evaluation': 'Техрешение', 'stage-handoff': 'Нарезка' };
const LEADS = { owner: 'Ведёт владелец.', orchestrator: 'Ведёт оркестратор.' };

// MONO-1220: whether a stage stays in the open Workbench session or needs its own, with the ready spawn_agent
// parameters. The orchestrator opens the session; this only answers. Another effort alone never splits a chat.
// `task` is a file with the owner's own words; a new idea has no project or lead yet and cannot go without it.
// With `log` the stage runs outside the Workbench: the answer carries the route and task for runStage.
export function stageSession({ role, file, project, title, lead, task, openTarget, openModel, log, resume, running, pack = packRoot }) {
  if (!Object.hasOwn(STAGE_LABELS, role)) throw new Error('укажите роль этапа: ' + Object.keys(STAGE_LABELS).join(', '));
  const newIdea = role === 'stage-idea' && !project;
  if (![file, project || (newIdea && task), title, openTarget, openModel].every(Boolean) || !(Object.hasOwn(LEADS, lead) || (role === 'stage-idea' && !lead)))
    throw new Error('stage: нужны --config, --project, --title, --lead owner|orchestrator, --open-target и --open-model; ' +
      'для новой идеи вместо --project и --lead файл со словами владельца в --task');
  const host = 'claude-code';
  let config, route, sources;
  try {
    ({ config, sources } = withProfile(readSettings({ file }).merged, role, { host, packRoot, active: launchProfile() }));
    route = agentRoute({ role, host }, config);
    const mismatch = modelMismatch(role, route);
    if (mismatch) throw new Error(mismatch);
    if (!log && !isNativeRoute(route)) reject(role, route, 'Workbench открывает этап только по подписке');
  } catch (error) {
    throw new Error(`${error.message}. Можно взять ${packDefaults(packRoot).models.roles[role].claude.model} в Claude`);
  }
  const { engine, model, effort } = route;
  const chosen = ['engine', 'transport', 'model'].some(field => config.models?.roles?.[role]?.[field] !== undefined);
  const session = sessionModel(engine, model, effort);
  // `claude-depot` is another Claude account of the same program.
  const sameProgram = openTarget === engine || openTarget.startsWith(engine + '-');
  // The owner's personal choice is exact; a product's `opus` and any exact Opus are one model.
  const sameModel = openModel === session.model || (!sources.model &&
    [[openModel, session.model], [session.model, openModel]].some(([full, short]) => /^(opus|sonnet|haiku|fable)$/u.test(short) && full.startsWith(`claude-${short}-`)));
  const answer = { role, engine, model, effort, chosen };
  if (!chosen || (sameProgram && sameModel)) return { ...answer, spawnAgent: null };
  // A resumed session keeps its model and effort.
  const kept = running ? sessionModel(running.engine, running.model, running.effort) : session;
  if (kept.target !== session.target || kept.model !== session.model)
    reject(role, route, `сессия ${resume} идёт на ${kept.model}, откройте этап без --resume`);
  const label = STAGE_LABELS[role], name = sessionName(`${label}: ${title}`);
  const picked = `${session.model} в ${engine}, усилие ${kept.effort}`;
  // An Antigravity session cannot see its own model; outside the Workbench the command reads it from the init event.
  const modelLine = engine !== 'antigravity' ? `Модель: выбрано ${picked}; работало <модель и усилие из журнала сессии или «неизвестно»>`
    : `Модель: выбрано ${picked}${log ? '' : ', не подтверждено'}`;
  const text = [...(log ? [] : [`Владелец просит: назови эту сессию «${name}» инструментом \`rename_session\`.`]),
      newIdea ? `Ты ведёшь этап «${label}» новой идеи: проекта в Linear ещё нет, его создаёт этот этап.${lead ? ' ' + LEADS[lead] : ''}`
        : `Ты ведёшь этап «${label}» проекта ${project}.${lead ? ' ' + LEADS[lead] : ''}`,
      ...(task ? [`Слова владельца:\n${fs.readFileSync(task, 'utf8').trim()}`] : []),
      `Прочитай целиком и выполни скилл этапа: ${path.join(pack, 'skills', role.slice('stage-'.length), 'SKILL.md')}. Корень Mono: ${pack}, файлы Mono бери только оттуда.`,
      `Настройки продукта: ${path.resolve(file)}`,
      (newIdea ? '' : 'Документы, решения и согласия прошлых этапов читай в Linear по ссылке проекта. ') + 'Делай только этот этап: следующий откроет оркестратор.',
      'Верни ссылку на записанный в Linear результат этапа или вопрос владельцу.',
      `Последней строкой в ответе и в комментарии проекта о результате этапа напиши: «${modelLine}».` +
        (log && engine === 'antigravity' ? '' : ` Как узнать: ${path.join(pack, 'references/workbench.md')}, раздел «Модель этапа».`),
    ].join('\n\n');
  if (log) return { route: { ...(running ?? route), role }, task: text };
  return { ...answer, spawnAgent: { relation: 'child', worktree: 'new', name, ...session, ...(sameProgram ? { target: openTarget } : {}), task: text } };
}

function observedClaudeModel(observed, requested) {
  return observed === requested || (shortClaudeModel.test(requested) && typeof observed === 'string' &&
    observed.startsWith(`claude-${requested}-`));
}

export function checkOwnerQaSession({ file, family, model, effort, launch, profile }) {
  if (launch) {
    // An open pass answers to its own record: the settings and the personal profile may have changed since.
    if (launch.agent) reject('qa', launch, 'возобновите помощника исходного запуска через оркестратора');
    if (launch.family !== family || launch.model !== model || launch.effort !== effort)
      reject('qa', launch, `исходный запуск записан на ${launch.model} с усилием ${launch.effort}. ` +
        'Начните новый проход или вернитесь в сессию на этой модели и усилии');
    return;
  }
  const host = family === 'gpt' ? 'codex' : 'claude-code';
  const route = agentRoute({ role: 'qa', host, file, profile });
  const routeFamily = engineFamily(route.engine);
  const matches = routeFamily === 'claude' ? observedClaudeModel(model, route.model) : model === route.model;
  const stop = reason => {
    throw new Error(`qa (${route.model}, ${route.effort}): ${reason}. ` +
      'Откройте сессию на выбранной модели и усилии или измените роль qa в настройках продукта или личном профиле');
  };
  if (family !== routeFamily) stop(`семья сессии не совпадает (прочитано ${family || 'неизвестно'})`);
  if (!model) stop('модель текущей сессии прочитать не удалось');
  if (!matches) stop(`модель сессии не совпадает (прочитано ${model})`);
  if (!effort) stop('усилие текущей сессии прочитать не удалось');
  if (effort !== route.effort) stop(`усилие сессии не совпадает (прочитано ${effort})`);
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

// A running session may still be writing its last line. That line is skipped, but one that opens a new turn still ends
// the reply before it.
function liveLog(text) {
  const end = text.lastIndexOf('\n') + 1, last = text.slice(end);
  if (!last.trim() || parseJson(last)) return parseLog(text);
  const events = parseLog(text.slice(0, end));
  if (/"type":\s*"task_started"/u.test(last)) events.push({ type: 'event_msg', payload: { type: 'task_started' } });
  else if (/"type":\s*"user"/u.test(last) && !/"tool_use_id"|"role":\s*"assistant"|"isSidechain":\s*true/u.test(last)) events.push({ type: 'user' });
  return events;
}

// What a session's journal records for its current reply, for the «работало» line; null is unknown. Compares nothing.
export function recordedModel(events) {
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

export function verifyAgentModel(events, route, { turn, native = false, transcript = [], agentId } = {}) {
  if (route.engine === 'codex') {
    const start = events.findIndex(event => codexTaskStart(event) && event.payload.turn_id === turn);
    const end = events.findIndex((event, index) => index > start && codexTaskStart(event));
    const scoped = start === -1 ? [] : events.slice(start, end === -1 ? events.length : end);
    const contexts = scoped.filter(event => event.type === 'turn_context' && event.payload?.turn_id === turn);
    const context = contexts[0]?.payload;
    if (!turn || contexts.length !== 1 || context.model !== route.model || context.effort !== route.effort) {
      reject(route.role, route, 'журнал хода Codex не подтвердил модель и усилие' +
        (context ? ` (записано ${context.model}, ${context.effort})` : ''));
    }
    return { model: context.model, effort: context.effort, turn };
  }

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
  if (invalidInit || mixedSessions || !observedClaudeModel(model, route.model) || !models.length || models.some(value => value !== model)) {
    reject(route.role, route, 'запись сессии Claude не подтвердила модель' + (model ? ` (записано ${model})` : ''));
  }
  const effort = observedClaudeEffort(events, responses, transcript, route);
  return { model, effort, session, evidence: init ? 'init + assistant' : 'assistant' };
}

export async function runScout(options) {
  if (options.role !== 'scout') throw new Error('scout: для запуска нужна роль разведчика');
  const route = await prepareAgentLaunch(options);
  const { kind } = options;
  if (!['claude-cli', 'codex-cli'].includes(route.mode)) reject(route.role, route, 'для этой роли используйте ' + route.mode);
  const source = definitionParts(fs.readFileSync(path.join(packRoot, 'agents', kind + '-scout.md'), 'utf8'));
  const task = options.task ? fs.readFileSync(options.task, 'utf8') : '';
  if (options.task && !task.trim()) reject(route.role, route, 'файл задания разведчика пуст');
  const prefix = [source.body, task].filter(Boolean).join('\n\n') + '\n\n';
  if (route.mode === 'codex-cli') return runCodexPrint(route, options, prefix);
  const args = ['--model', route.model, ...(options['mcp-config'] ? ['--mcp-config', options['mcp-config']] : [])];
  return runClaudePrint(route, options, args, prefix);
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
  network: `ошибка сети при запуске ${name}`,
});
const claudeErrors = programErrors('Claude', 'Claude Code');
const codexErrors = programErrors('Codex');

function claudePrintFailure(result, launchArgs) {
  const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
  if (cause) return claudeErrors[cause];
  // Only report an option we passed. Other stderr can contain private paths,
  // tool output or authentication details.
  const option = /^(?:error:\s*)?(?:unknown|unrecognized) (?:option|flag) ['"]?(--[a-z-]+)\b/imu.exec(result.stderr ?? '')?.[1];
  if (launchArgs.includes(option)) return `Claude Code не поддерживает параметр ${option}`;
  if (result.error) return `ошибка запуска Claude Code (${result.error.code ?? 'неизвестная причина'})`;
  if (result.signal) return `Claude Code остановлен сигналом ${result.signal}`;
  return result.status !== 0 ? `Claude Code вернул код ${result.status}` : 'Claude Code не вернул итог запуска';
}

async function runClaudePrint(route, options, args, prefix = '') {
  const env = { ...process.env, [BOUND_PACK_ENV]: boundPackRoot() ?? packRoot };
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const log = fs.openSync(options.log, 'wx', 0o600);
  const id = randomUUID();
  const printArgs = ['-p', '--verbose', '--output-format', 'stream-json', '--session-id', id, '--effort', route.effort, ...args];
  let result;
  try {
    if (route.role === 'second-voice') {
      const input = launchTiming(options, { stallSeconds: SECOND_VOICE_STALL_NOTIFY_SEC }) + prefix + prompt;
      result = await runSecondVoiceProcess('claude', printArgs, {
        cwd: options.cwd, env, input, stallNotifyMs: SECOND_VOICE_STALL_NOTIFY_MS, stallSec: SECOND_VOICE_STALL_NOTIFY_SEC,
        maxBuffer: 16 * 1024 * 1024,
      });
    } else {
      const timeout = 300_000;
      result = spawnSync('claude', printArgs, { cwd: options.cwd, env, input: launchTiming(options, timeout) + prefix + prompt, encoding: 'utf8',
        timeout, maxBuffer: 16 * 1024 * 1024 });
    }
    fs.writeFileSync(log, redactJournal(result.stdout ?? '', env, route));
  } finally {
    fs.closeSync(log);
  }
  if (result.status !== 0) reject(route.role, route, claudePrintFailure(result, printArgs));
  const events = parseLog(result.stdout);
  const end = events.at(-1);
  const structured = args.includes('--json-schema');
  if (end?.type !== 'result' || end.is_error !== false || (!structured && !end.result?.trim())) {
    reject(route.role, route, claudePrintFailure(result, printArgs));
  }
  const init = events.find(event => event.type === 'system' && event.subtype === 'init');
  if (init?.session_id !== id) reject(route.role, route, 'запись запуска Claude не подтвердила идентификатор сессии');
  let transcriptPath;
  let transcript;
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR;
    transcriptPath = sessionTranscript(id, init.cwd ?? options.cwd ?? process.cwd(), { CLAUDE_CONFIG_DIR: configDir });
    if (transcriptPath) transcript = parseLog(fs.readFileSync(transcriptPath, 'utf8'));
  } catch (error) {
    reject(route.role, route, `усилие не подтверждено: запись сессии Claude недоступна (${error.code ?? 'неверный формат'})`);
  }
  const proof = verifyAgentModel(events, route, { transcript });
  return { ...proof, transcript: transcriptPath, result: structured ? end.structured_output : end.result };
}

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

const conclusionSchema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'conclusion'],
  properties: { verdict: { enum: ['approve', 'block'], type: 'string' }, conclusion: { type: 'string' } },
};
const conclusionInstructions = [
  'Ты проверяешь черновик в отдельной сессии.',
  'Дай заключение по заданию. Вердикт block при любом оставшемся блокере, approve при их отсутствии.',
  'Код выхода 1 у diff означает «есть различия» (обычный результат, не ошибка инструмента); ошибкой сравнения считай только код больше 1 или сбой запуска.',
  'В conclusion запиши вывод, возражения и их основания. Если проверку завершить нельзя, укажи причину и verdict block.',
].join('\n') + '\n\n';

function redactJournal(text, env = process.env, route = null) {
  return redactEnvSecrets(text, env, route);
}

function hostCodexEnvironment(temp) {
  const env = { ...process.env, [BOUND_PACK_ENV]: boundPackRoot() ?? packRoot };
  if (temp) Object.assign(env, { TMPDIR: temp, TMP: temp, TEMP: temp });
  return env;
}

function codexArguments(route, resume) {
  return ['exec', ...(resume ? ['resume', resume] : []), '--json', '--skip-git-repo-check',
    '--model', route.model, '-c', `model_reasoning_effort=${JSON.stringify(route.effort)}`];
}

function launchTiming(options, timing) {
  const { 'work-started': start, 'delivery-root': root, 'delivery-issue': issue } = options;
  const delivery = root && issue ? deliveryTiming(root, issue) : undefined;
  const budget = typeof timing === 'object' && timing !== null ? timing : { seconds: timing / 1000 };
  return helperTiming({ start, delivery, ...budget, round: Number(options.round), limit: Number(options['round-limit']) }) + '\n\n';
}

function runCodexPrint(route, options, prefix = '') {
  const env = hostCodexEnvironment();
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const timeout = 300_000;
  const args = [...codexArguments(route), '-'];
  const fd = fs.openSync(options.log, 'wx', 0o600);
  let result;
  try {
    result = spawnSync('codex', args, {
      cwd: options.cwd, env, input: launchTiming(options, timeout) + prefix + prompt,
      encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024,
    });
    fs.writeFileSync(fd, redactJournal(result.stdout ?? '', env, route));
  } finally { fs.closeSync(fd); }
  const { events, ...proof } = verifyCodexExecution(result, route, options.log, env);
  const final = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message').at(-1);
  if (!final || !String(final.item.text ?? '').trim()) reject(route.role, route, 'Codex не вернул итог запуска');
  return { ...proof, result: final.item.text };
}

async function runCodexVoice(route, options) {
  const { cwd, log, grants = [] } = options;
  if (path.dirname(log) !== decisionRoots(grants).service)
    throw new Error('second-voice --log: use a new file in ~/.mono-agent-workflow/decisions');
  protectedLocation(log, 'second-voice --log', grants);
  const env = hostCodexEnvironment();
  const schema = path.join(cwd, 'conclusion.json');
  fs.writeFileSync(schema, JSON.stringify(conclusionSchema));
  const args = [...codexArguments(route), '--output-schema', schema, '-'];
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const fd = fs.openSync(log, 'wx', 0o600);
  let result;
  try {
    const input = launchTiming(options, { stallSeconds: SECOND_VOICE_STALL_NOTIFY_SEC }) + conclusionInstructions + prompt;
    result = await runSecondVoiceProcess('codex', args, {
      cwd, env, input, stallNotifyMs: SECOND_VOICE_STALL_NOTIFY_MS, stallSec: SECOND_VOICE_STALL_NOTIFY_SEC,
      maxBuffer: 16 * 1024 * 1024,
    });
    fs.writeFileSync(fd, redactJournal(result.stdout ?? '', env, route));
  } finally { fs.closeSync(fd); }
  const { events, ...proof } = verifyCodexExecution(result, route, log, env);
  const final = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message').at(-1);
  if (!final) reject(route.role, route, 'Codex не вернул заключение');
  return { ...proof, result: parseJson(final.item.text) };
}

const UNCONFIRMED = 'не подтверждено';

function codexRollout(session) {
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry =>
    entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${session}.jsonl`)) : [];
  return files.length === 1 ? path.join(files[0].parentPath, files[0].name) : null;
}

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

// `answer` is the last message of the turn, `failed` is the program's own verdict on it.
const STAGE_PROGRAMS = {
  claude: { ...workerTransports['claude-cli'], name: 'Claude Code', errors: claudeErrors,
    answer: turn => turn.findLast(event => event.type === 'result')?.result,
    failed: turn => turn.findLast(event => event.type === 'result')?.is_error !== false },
  codex: { ...workerTransports['codex-cli'], name: 'Codex', errors: codexErrors,
    answer: turn => turn.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text,
    failed: turn => codexTurnFailed(turn) || !turn.some(event => event.type === 'turn.completed') },
  antigravity: { ...workerTransports['agy-cli'], name: 'Antigravity', errors: programErrors('Antigravity'),
    answer: turn => turn.findLast(event => event.event === 'result')?.result?.response,
    failed: turn => turn.findLast(event => event.event === 'result')?.result?.status !== 'SUCCESS' },
};
// The program's own journal of a session: Antigravity has none with the model in it.
function stageJournal({ route, session, cwd }) {
  const file = route.engine === 'codex' ? codexRollout(session) : route.engine === 'claude' ? sessionTranscript(session, cwd, process.env) : null;
  return file ? fs.readFileSync(file) : Buffer.alloc(0);
}
// The model of this launch: only what it added to the journal counts, earlier turns may have run on another one.
function stageModel(saved, start, earlier) {
  let seen = {};
  try {
    seen = saved.route.engine === 'antigravity' ? sessionModel('antigravity', start.init.model)
      : recordedModel(liveLog(stageJournal(saved).subarray(earlier).toString('utf8')));
  } catch {}
  return { model: seen.model ?? UNCONFIRMED, effort: seen.effort ?? UNCONFIRMED };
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
  const { route, cwd } = saved, prompt = text.join('\n\n'), program = STAGE_PROGRAMS[route.engine];
  if (!prompt.trim()) throw new Error('stage: передайте ответ владельца файлом в --prompt');
  const env = { ...program.environment(route), [BOUND_PACK_ENV]: saved.packRoot };
  const { command, args, stdin } = route.engine === 'codex' ? { command: 'codex', args: [...codexArguments(route, resume), '-'], stdin: prompt }
    : program.invocation({ thread_id: resume ?? (route.engine === 'claude' ? randomUUID() : null), packRoot: saved.packRoot,
      model_launch: { model_parameter: route.model, effort_parameter: route.effort } }, { prompt, resume });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'a', 0o600);
  const redact = value => typeof value === 'string' ? redactSecrets(value, env, route, SECRET_FORMATS) : value;
  const decoder = new StringDecoder('utf8'), events = [];
  let rest = '', start = {}, session = saved.session, earlier = 0;
  const save = change => atomicJson(file, Object.assign(saved, change));
  const take = line => {
    if (!line.trim()) return;
    const event = parseJson(line);
    // Redacting the values, not the line, keeps the journal readable as JSON.
    fs.appendFileSync(fd, (event === undefined ? redact(line) : JSON.stringify(event, (_, value) => redact(value))) + '\n');
    if (!event || typeof event !== 'object') return;
    events.push(event);
    const id = program.startIdentity(event)?.thread_id;
    if (!id) return;
    start = event;
    session = id;
    if (!saved.session) save({ session });
  };
  let result;
  try {
    if (old?.process) {
      // Every refusal is behind. A killed command leaves its program running; two of them must not share a session.
      const { pid, procStart, procStartEpoch } = old.process;
      const failure = await stopHostGroup(pid, procStart, { procStartEpoch });
      if (failure && processStart(pid)) throw new Error(`stage: не удалось остановить прошлый процесс этапа (pid ${pid}): ${failure}`);
    }
    // An unreadable journal leaves the model unconfirmed, it does not stop the stage.
    if (resume) try { earlier = stageJournal(saved).length; } catch { earlier = Infinity; }
    result = await runSecondVoiceProcess(command, args, { cwd, env, input: stdin, stallNotifyMs: 0, maxBuffer: Infinity,
      onSpawn: started => save({ process: started }),
      onStdout: data => {
        const lines = (rest + decoder.write(data)).split('\n');
        rest = lines.pop();
        lines.forEach(take);
      } });
    take(rest);
  } finally { fs.closeSync(fd); }
  const turn = events.slice(Math.max(0, events.findLastIndex(event => event.type === 'turn.started')));
  const answer = program.answer(turn), answered = typeof answer === 'string' && answer.trim() !== '';
  if (result.status !== 0 || !answered || !saved.session || program.failed(turn)) {
    fs.writeFileSync(log + '.stderr.log', redact(result.stderr), { mode: 0o600 });
    const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
    const reason = cause ? program.errors[cause] : result.error ? `ошибка запуска ${program.name} (${result.error.code})`
      : result.signal ? `${program.name} остановлен сигналом ${result.signal}`
        : result.status ? `${program.name} вернул код ${result.status}`
          : !answered ? `${program.name} не вернул ответ`
            : !saved.session ? `${program.name} не назвал сессию` : `${program.name} завершил ход с ошибкой`;
    reject(route.role, route, `${reason}. ${answered ? 'Ответ этапа сохранён в журнале' : 'Журнал'}: ${log}` + (saved.session ? `. Продолжить: --resume ${saved.session}` : ''));
  }
  // A failed turn leaves the session it was resumed from.
  if (session !== saved.session) save({ session });
  return { role: route.role, engine: route.engine, requestedModel: route.model, requestedEffort: route.effort,
    session, ...stageModel(saved, start, session === resume ? earlier : 0), log, result: redact(answer) };
}

async function runSecondVoice(options) {
  if (!options.file) throw new Error('second-voice: укажите конфиг продукта через --config');
  const grants = workerGrants(options.root, { productsRoot: options['products-root'], deliveryRoot: options['delivery-root'] });
  const verifySettings = () => {
    const file = protectedInput(path.resolve(options.file), 'second-voice --config', grants);
    if (path.basename(file) === path.basename(CONFIG_FILE)) {
      const choices = path.join(path.dirname(file), path.basename(CHOICES_FILE));
      if (fs.lstatSync(choices, { throwIfNoEntry: false })) protectedInput(choices, 'second-voice choices', grants);
    }
  };
  verifySettings();
  const launch = { ...options, role: 'second-voice' };
  const { role, mode, ...selected } = await prepareAgentLaunch(launch);
  const route = { role, ...selected };
  const authorFamily = options['author-family'];
  if (!['gpt', 'claude'].includes(authorFamily)) reject(route.role, route, 'укажите семью автора содержания: gpt или claude');
  if (!options.log || !options.prompt) reject(route.role, route, 'укажите новый файл журнала и файл задания');
  const log = path.resolve(options.log), prompt = path.resolve(options.prompt);
  const { service } = decisionRoots(grants);
  if (path.dirname(log) !== service) throw new Error('second-voice --log: use a new file in ~/.mono-agent-workflow/decisions');
  protectedLocation(log, 'second-voice --log', grants);
  if (path.dirname(prompt) !== service || fs.realpathSync(prompt) !== prompt)
    throw new Error('second-voice --prompt: save the draft in ~/.mono-agent-workflow/decisions');
  protectedInput(prompt, 'second-voice --prompt', grants);
  const invocation = { ...options, grants, cwd: decisionScratch('mono-second-voice-', grants), log, prompt };
  try {
    const { result, ...proof } = mode === 'codex-cli' ? await runCodexVoice(route, invocation)
      : await runClaudePrint(route, invocation, ['--model', route.model,
        '--json-schema', JSON.stringify(conclusionSchema)], conclusionInstructions);
    if (!['approve', 'block'].includes(result?.verdict) || typeof result.conclusion !== 'string' || !result.conclusion.trim()) {
      reject(route.role, route, 'заключение отсутствует или не содержит вердикт и вывод');
    }
    verifySettings();
    if (!isDeepStrictEqual(agentRoute(launch), selected)) reject(role, route, 'маршрут изменился во время проверки. Проверьте заново');
    return { role, engine: route.engine, requestedModel: route.model, ...proof,
      verdict: result.verdict, conclusion: result.conclusion.trim(), log: invocation.log,
      ...(authorFamily === engineFamily(route.engine) ? { recordNote: 'противовес той же семьи' } : {}) };
  } catch (error) {
    if (error.message.startsWith(route.role + ' (')) throw error;
    reject(route.role, route, error.message);
  } finally { fs.rmSync(invocation.cwd, { recursive: true, force: true }); }
}

async function main(argv) {
  const [command, ...args] = argv;
  const flags = ['role', 'host', 'kind', 'config', 'definition', 'name', 'session-started', 'log', 'transcript', 'turn', 'prompt', 'task', 'mcp-config', 'author-family'];
  flags.push('session', 'target', 'read', 'caller', 'work-started', 'round', 'round-limit', 'delivery-root', 'delivery-issue',
    'project', 'title', 'lead', 'open-target', 'open-model', 'resume');
  if (command === 'second-voice') flags.push('root', 'products-root');
  const { values } = parseArgs({ args, options: { ...Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])),
    delegated: { type: 'boolean' }, native: { type: 'boolean' } } });
  const options = { ...values, file: values.config };
  switch (command) {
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
      const stage = { ...options, openTarget: options['open-target'], openModel: options['open-model'] };
      if (stage.resume && !stage.log) throw new Error('stage --resume: укажите в --log журнал начатого этапа');
      console.log(JSON.stringify(stage.log ? await runStage(stage) : stageSession(stage)));
      break;
    }
    case 'recorded':
      console.log(JSON.stringify(recordedModel(liveLog(fs.readFileSync(options.log, 'utf8')))));
      break;
    case 'scout':
      console.log(JSON.stringify(await runScout(options)));
      break;
    case 'second-voice': {
      const result = await runSecondVoice(options);
      console.log(JSON.stringify(result));
      if (result.verdict === 'block') {
        console.error(`${result.role} (${result.requestedModel}): блокер: ${result.conclusion}`);
        process.exitCode = 1;
      }
      break;
    }
    case 'verify': {
      const route = { role: options.role, ...agentRoute(options) };
      const transcript = options.transcript ? parseLog(fs.readFileSync(options.transcript, 'utf8')) : undefined;
      const events = parseLog(fs.readFileSync(options.log, 'utf8'));
      console.log(JSON.stringify(verifyAgentModel(events, route, { ...options, transcript })));
      break;
    }
    default:
      throw new Error('Usage: agent-launch.mjs render|check|stage|recorded|scout|second-voice|verify --host <host>');
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
