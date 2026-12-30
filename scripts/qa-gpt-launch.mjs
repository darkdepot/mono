import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { agentRoute, prepareAgentLaunch, prepareCodexQa, runCodexQa, runCodexQaPublication } from './agent-launch.mjs';
import { deliveryTiming } from './orchestrator/command-state.mjs';
import { helperTiming } from './timing.mjs';
import { atomicJson, ensureNoIndexMarker, findMonoStateRoot, mkdtempNoIndex, processTable, readJson } from './runtime.mjs';
import { CHOICES_FILE, readBaseConfig, readGateConfig, withQaChoices } from './settings.mjs';
import { qaEarlyStart, validateQaConfig } from './qa-recipe.mjs';
import { QA_HEAD, qaPassFolder, checkReportForLaunch, readQaPublicationSubmission, withGptQaPublication } from './qa-publication.mjs';
import { expectedFingerprint, openQaPass, publishPassFile, sameExpectedDigest, settlePass } from './qa-progress.mjs';
import { withTaskMutex, withTerminalRecipeMutex } from './qa-mutex.mjs';
import { QA_MARKER, reportCertificate, validateQaCertificate } from './qa-certificate.mjs';
import { qaRecipeDigest } from './qa-gate.mjs';
import { normalizeShipBinding } from './ship-certificate.mjs';
import { convertQaVideo, recordingBeside, requireVideoTools } from './qa-video.mjs';
import { hostGit, makeQaCopy, recordQaWorkspace } from './qa-workspace.mjs';

const packRoot = path.resolve(import.meta.dirname, '..');
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const requireInput = (condition, message) => { if (!condition) throw new Error(message); };
const tempEnv = temp => ({ TMPDIR: temp, TMP: temp, TEMP: temp });
const recipePollMs = 25;
const recipeStopGraceMs = 500;
// MONO-1135: no limit on the whole check. This one ends a single hung process: the recipe, then the tester.
const processLimitMs = 120 * 60 * 1000;
const hangGuard = () => {
  const deadline = Date.now() + processLimitMs;
  return () => {
    const left = deadline - Date.now();
    requireInput(left > 0, 'рецепт не завершился за 120 минут');
    return left;
  };
};

function recipeConfigAt(repo, head) {
  return withQaChoices(readBaseConfig(repo, head), readBaseConfig(repo, head, CHOICES_FILE, null));
}

function changedQaBlock(repo, head, recipe) {
  try { return !isDeepStrictEqual(recipeConfigAt(repo, head).qa, recipe); }
  catch (error) {
    if (error instanceof SyntaxError) return true;
    throw error;
  }
}

export function groupHasLiveMembers(group, readProcessTable = () => processTable({ commands: false, epochs: false })) {
  return readProcessTable().some(row => row.group === group && !row.state.startsWith('Z'));
}

export function signalProcessGroup(group, signal, { kill = process.kill, readProcessTable = () => processTable({ commands: false, epochs: false }) } = {}) {
  try {
    return kill(-group, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
    // macOS can return EPERM for a group that has only unreaped zombies.
    if (!groupHasLiveMembers(group, readProcessTable)) return false;
    throw Object.assign(new Error(`группа процессов ${group} жива, но сигнал не доходит: EPERM`, { cause: error }),
      { code: 'EPERM' });
  }
}

async function stopRecipeGroup(group) {
  if (!group) return;
  const signal = name => signalProcessGroup(group, name);
  if (!signal('SIGTERM')) return;
  const grace = Date.now() + recipeStopGraceMs;
  while (signal(0) && Date.now() < grace) await delay(recipePollMs);
  if (!signal(0) || !signal('SIGKILL')) return;
  const reap = Date.now() + recipeStopGraceMs;
  while (signal(0)) {
    // An unreaped zombie can keep the group ID present without a live process.
    if (Date.now() >= reap && !groupHasLiveMembers(group)) return;
    await delay(recipePollMs);
  }
}

function recipeGroup(file) {
  try {
    const pid = fs.readFileSync(file, 'utf8');
    return /^\d+\n$/u.test(pid) && Number(pid) > 1 ? Number(pid) : undefined;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function recordRecipe({ script, video, copy, env, host, permit, waiting, groupFile, done, timeLeft }) {
  const log = fs.openSync(path.join(host, 'record.log'), 'wx', 0o600);
  const interruptSignals = ['SIGINT', 'SIGTERM'];
  let child, result, group, stopped, interrupted;
  const interrupt = signal => { interrupted ??= signal; };
  for (const signal of interruptSignals) process.on(signal, interrupt);
  try {
    // The recorder has its own group. Its PTY creates another group, whose leader execs the script.
    child = spawn('asciinema', ['rec', '--headless', '--return', '-c', `exec bash ${shellQuote(script)}`, video],
      { cwd: copy, env, detached: true, stdio: ['ignore', log, log] });
    child.once('error', error => { result = { error: error.code }; });
    child.once('exit', (status, signal) => { result = { status, signal }; });
    while (!result && !interrupted) {
      if (!group) {
        group = recipeGroup(groupFile);
        if (group) {
          timeLeft();
          requireInput(signalProcessGroup(group, 0), 'нет группы процессов терминального рецепта');
          // Pin the group before any recipe step can run.
          fs.writeFileSync(permit, '', { flag: 'wx', mode: 0o600 });
        }
      }
      // A leftover PTY writer can keep the recorder open after the recipe itself exits.
      if (group && !stopped && fs.existsSync(done)) {
        await stopRecipeGroup(group);
        stopped = true;
      }
      if (!result && !interrupted) await delay(Math.min(recipePollMs, timeLeft()));
    }
  } finally {
    // A shell that starts late may register, but cannot run steps after cancellation.
    try { fs.rmSync(waiting, { force: true }); }
    finally {
      try { if (!stopped) await stopRecipeGroup(group ?? recipeGroup(groupFile)); }
      finally {
        try { await stopRecipeGroup(child?.pid); }
        finally {
          for (const signal of interruptSignals) process.off(signal, interrupt);
          fs.closeSync(log);
        }
      }
    }
  }
  if (interrupted) throw Object.assign(new Error(`терминальный рецепт прерван сигналом ${interrupted}`),
    { code: 'QA_RECIPE_INTERRUPTED', signal: interrupted });
  requireInput(Number.isInteger(result.status), `asciinema: ${result.error ?? result.signal}`);
  return result.status;
}

async function reserveLoopbackPort() {
  const server = net.createServer();
  server.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  return port;
}

export async function collectRecipe({ recipe, copy, temp, host, video, timeLeft, qaPort }) {
  const resultsFile = path.join(host, 'recipe-results.tsv');
  const script = path.join(temp, 'recipe.sh');
  const permit = path.join(temp, 'recipe-permit');
  const waiting = path.join(temp, 'recipe-waiting');
  const groupFile = path.join(temp, 'recipe-group');
  const done = path.join(temp, 'recipe-done');
  const steps = [...recipe.install.map((command, index) => [`install[${index}]`, command]),
    ['ready.command', recipe.ready.command], ['start', recipe.start]];
  fs.writeFileSync(script, [
    `printf '%s\\n' "$$" > ${shellQuote(groupFile)} || exit 1`,
    `while [ ! -f ${shellQuote(permit)} ]; do [ -f ${shellQuote(waiting)} ] || exit 1; sleep 0.025; done`,
    `[ -f ${shellQuote(waiting)} ] || exit 1`,
    // Preserve the recipe's exit status if the host signals the group as the shell exits.
    `trap ${shellQuote(`trap '' TERM; : > ${shellQuote(done)}`)} EXIT`,
    'run_step() {',
    '  printf "\\n=== %s ===\\n" "$1"',
    '  bash -c "$2"',
    '  status=$?',
    `  printf '%s\\t%s\\n' "$1" "$status" >> ${shellQuote(resultsFile)}`,
    '  printf "Exit %s: %s\\n" "$1" "$status"',
    // Hold the result on screen long enough to read it in the video.
    '  sleep 3',
    '  return "$status"',
    '}',
    ...steps.map(([label, command]) => `run_step ${shellQuote(label)} ${shellQuote(command)} || exit "$?"`),
    '',
  ].join('\n'), { mode: 0o600 });
  const assignedPort = recipe.mode === 'web' || recipe.mode === 'mobile'
    ? (qaPort ?? await reserveLoopbackPort()) : undefined;
  const env = { ...process.env, ...tempEnv(temp), SHELL: '/bin/bash',
    ...(assignedPort !== undefined ? { QA_PORT: String(assignedPort) } : {}) };
  timeLeft();
  fs.writeFileSync(waiting, '', { flag: 'wx', mode: 0o600 });
  const record = await recordRecipe({ script, video, copy, env, host, permit, waiting, groupFile, done, timeLeft });
  const run = (command, args, name) => {
    const log = fs.openSync(path.join(host, name), 'wx', 0o600);
    try {
      const result = spawnSync(command, args, { cwd: copy, env, timeout: timeLeft(), stdio: ['ignore', log, log] });
      requireInput(!result.error && result.status !== null, `${command}: ${result.error?.code ?? result.signal}`);
      return result.status;
    } finally { fs.closeSync(log); }
  };
  requireInput(fs.statSync(video).size > 0 && fs.existsSync(resultsFile), 'запись рецепта или коды шагов отсутствуют');
  const playback = path.join(host, 'playback.typescript');
  const play = ['asciinema', 'play', '-i', '0.01', video];
  const playbackArgs = process.platform === 'darwin' ? ['-q', playback, ...play]
    : ['-q', '-e', '-c', play.map(shellQuote).join(' '), playback];
  const played = run('script', playbackArgs, 'play.log');
  const transcript = path.join(host, 'recording.txt');
  const converted = run('asciinema', ['convert', video, transcript], 'convert.log');
  requireInput(played === 0 && converted === 0 && fs.statSync(playback).size > 0 && fs.statSync(transcript).size > 0,
    'не удалось проиграть или прочитать запись терминального рецепта');
  return { record, played, converted, steps: Object.fromEntries(steps), resultsFile, playback, transcript,
    ...(assignedPort !== undefined ? { qaPort: assignedPort } : {}) };
}

function testerPrompt({ launch, progress, options, copy, expectedFile, inputsFile, output, issueBody, timing, refusal }) {
  return [
    `mono-qa launch: ${launch.id}`,
    timing,
    `Задача ${launch.issue}, scope ${launch.scope}, head ${launch.head}, проход ${progress?.pass ?? 'no-behavior'}.`,
    `Модель ${launch.model}, усилие ${launch.effort}. Скилл mono:qa: ${path.join(packRoot, 'skills/qa/SKILL.md')}`,
    `До действий прочитай ожидания оркестратора: ${expectedFile}`,
    `Копия: ${copy}. Входы хоста, команды, коды и доказательства: ${inputsFile}`,
    `Конфиг выбранной роли: ${options.config}. Главное видео: ${launch.mainVideo ?? launch.videoOmissionReason}.`,
    'Судишь по входам и копии. Шаги рецепта и публикацию выполняет хост. Не повторяй запуск стенда, не проси хост выполнять команды.',
    'Никаких тестовых записей на боевом: ничего не создавай, не меняй, не удаляй и не отправляй в боевых данных, аккаунтах и рабочем пространстве Linear, даже если сразу вернёшь как было. Если входы показывают боевой адрес или аккаунт либо это неясно, пишущий пункт получает unverified с причиной.',
    'Читай только материал разрешённой версии. Помощники, сеть, MCP, приложения и веб недоступны.',
    'Если входы и копия не подтверждают ожидание, выставь пункту unverified с причиной. Не превращай отсутствие подтверждения в passed или failed.',
    ...(progress && !refusal ? [`Решив пункт, сразу допиши его строкой JSON {"id","outcome","evidence":[пути],"reason"} в ${path.join(output, 'items.jsonl')}: при обрыве следующий запуск возьмёт эти результаты.`] : []),
    ...(progress?.proved ? [`Уже проверены, не повторяй: ${progress.proved.join(', ')}. Их исход и доказательства перенеси в сертификат из ${progress.file}`] : []),
    'Сценарии qa.skills вживую ведёт оркестратор. Покрытие подтверждается только предоставленными результатами.',
    `Запиши в ${path.join(output, 'report.json')} отчёт с текстом в поле report, launchId, family: "gpt", mainVideo и certificate по шаблону mono:qa.`,
    'Для прохода с поведением укажи выданный pass в сертификате. Для no-behavior укажи согласованную причину пропуска видео. Верни файлы хосту.',
    'Полный текст задачи из Linear следует ниже.',
    issueBody,
  ].join('\n\n');
}

function refusedVerdict(report, reason, evidence) {
  const cert = reportCertificate(report);
  cert.verdict = 'unverified';
  if (cert.kind === 'behavior') {
    cert.items = cert.items.map(item => ({
      id: item.id, source: item.source, expectation: item.expectation, outcome: 'unverified', reason, evidence: [evidence],
    }));
    delete cert.bugs;
  }
  return { ...report, report: `Вердикт хоста unverified. ${reason} Доказательства: ${evidence}`,
    certificate: `${QA_MARKER}\n${JSON.stringify(cert)}` };
}

function finishQa({ identity, config, opened, expected, expectedFile, output, ship, refusal, inputsFile }) {
  const { root, issue, head, scope } = identity;
  const reportFile = path.join(output, 'report.json');
  requireInput(fs.lstatSync(output).isDirectory() && fs.lstatSync(reportFile).isFile(), 'Codex report must be a regular file in the output directory');
  let bytes = fs.readFileSync(reportFile);
  const report = JSON.parse(bytes);
  requireInput(report.family === 'gpt' && report.launchId === opened.launch.id, 'отчёт не называет текущий запуск GPT');
  requireInput(typeof report.report === 'string' && report.report.trim(), 'отчёт GPT не содержит текста');
  requireInput(typeof report.certificate === 'string' && report.certificate.startsWith(QA_MARKER + '\n'), 'нет маркера сертификата');
  const rawCertificate = reportCertificate(report);
  if (refusal && (rawCertificate.verdict === 'passed' || refusal.recipeChanged)) {
    bytes = Buffer.from(JSON.stringify(refusedVerdict(report, refusal.reason, inputsFile), null, 2) + '\n');
  }
  const expectedDigest = expectedFingerprint(expected);
  if (opened.progress) {
    const settled = settlePass({ ...identity, config, ...(ship ? { ship } : {}), reportBytes: bytes, launchId: opened.launch.id, expectedDigest });
    requireInput(settled.action === 'closed', settled.reason);
  } else {
    withTaskMutex(root, issue, () => {
      requireInput(sameExpectedDigest(readJson(expectedFile), expectedDigest), 'ожидания хоста изменились во время прохода');
      checkReportForLaunch({ ...identity, report });
      const certificate = validateQaCertificate(JSON.parse(bytes), expected,
        { ...(ship ? { ship } : {}), requireShip: true, earlyShip: qaEarlyStart(config) && !ship });
      requireInput(certificate.reason === opened.launch.videoOmissionReason, 'сертификат не называет назначенную причину пропуска видео');
      publishPassFile({ ...identity, part: 'report', bytes });
    });
  }
  return { reportFile: path.join(qaPassFolder(root, issue, head), `${scope}-report.json`),
    verdict: reportCertificate(JSON.parse(bytes)).verdict };
}

export async function publishGptQa(identity) {
  try {
    return await withGptQaPublication(identity, async (turn, lockFd) => {
      const temp = mkdtempNoIndex(fs.realpathSync(os.tmpdir()), 'mono-qa-publish-');
      try {
        let executionError;
        try { await runCodexQaPublication(turn, temp, lockFd); }
        catch (error) { executionError = error; }
        return readQaPublicationSubmission(turn, executionError);
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });
  } catch (error) {
    return { launchId: identity.launchId, reason: `не опубликовано: ${error.message}` };
  }
}

export async function launchGptQa(identity, options, budget) {
  const launchOptions = { role: 'qa', host: 'claude-code', delegated: true, file: options.config, expectedEngine: 'codex', profile: options.profile };
  const route = await prepareAgentLaunch(launchOptions, {}, budget);
  const repo = fs.realpathSync(options.repo);
  let workspace = null, workspaceRecord = null;
  const stateRoot = findMonoStateRoot(identity?.root);
  const started = Date.now();
  try {
    const { root, issue, head, scope } = identity;
    const dir = qaPassFolder(root, issue, head);
    const input = readJson(options.expected);
    const issueBody = fs.readFileSync(options['issue-file'], 'utf8');
    requireInput(issueBody.trim(), 'нужно полное тело задачи');
    requireInput(input.head === head && input.scope === scope && (scope === 'project' ? input.project : input.issue === issue) &&
      QA_HEAD.test(input.base ?? '') && ['ship', 'given-version', 'main-final'].includes(input.mode) &&
      ['behavior', 'no-behavior'].includes(input.kind) && input.recipeSource === 'config' &&
      Array.isArray(input.expectedItems), 'ожидания не совпадают с задачей, версией, видом прохода или источником рецепта');
    const short = input.kind === 'no-behavior';
    requireInput(short ? scope === 'task' && options['video-omission-reason']?.trim() :
      options['video-omission-reason'] === undefined && input.expectedItems.length > 0,
    'для полного прохода нужны ожидания, для no-behavior нужна причина без видео');
    const main = hostGit(repo, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
    const mainConfig = recipeConfigAt(repo, main);
    requireInput(Boolean(mainConfig.qa && validateQaConfig(mainConfig.qa, mainConfig)),
      'в origin/main нужен конфиг qa');
    const gateConfig = readGateConfig(options.config);
    const earlyStart = gateConfig.qa?.earlyStart ?? mainConfig.qa.earlyStart;
    const config = { ...gateConfig, qa: { ...mainConfig.qa, earlyStart: qaEarlyStart({ qa: earlyStart === undefined ? {} : { earlyStart } }) } };
    if (input.mode === 'ship') requireInput(input.base === main, 'base прохода ship должен совпасть с текущим origin/main');
    if (input.mode === 'main-final') requireInput(head === main, 'head прохода main-final должен совпасть с текущим origin/main');
    const expectedFile = path.join(dir, `${scope}-expected.json`);
    const shipRaw = options['ship-report'] ? readJson(options['ship-report']) : undefined;
    let boundShip;
    if (shipRaw) {
      requireInput(shipRaw.head === head && shipRaw.issue === issue, 'отчёт Ship относится к другой задаче или голове');
      boundShip = normalizeShipBinding(shipRaw, { issue, head });
    } else requireInput(input.mode !== 'ship' || qaEarlyStart(config), 'для прохода ship нужен подтверждённый отчёт Ship');
    const recipeDigest = qaRecipeDigest(config);
    requireInput(input.recipeDigest === undefined || input.recipeDigest === recipeDigest, 'отпечаток ожиданий не совпадает с рецептом origin/main');
    const expectedInput = { ...input, evidenceRoot: dir, recipeDigest, hostRunner: 'gpt' };
    delete expectedInput.shipCertificate;
    delete expectedInput.shipReport;
    if (boundShip) expectedInput.ship = boundShip;
    else delete expectedInput.ship;
    if (!short) requireVideoTools('cast');
    const completed = await withTerminalRecipeMutex(root, async () => {
      const opened = openQaPass({ ...identity, config, expectedInput, family: 'gpt', model: route.model, effort: route.effort,
        replace: Boolean(options.replace), ...(short ? { videoOmissionReason: options['video-omission-reason'] } : { recordingExtension: 'mp4' }) });
      if (stateRoot) ensureNoIndexMarker(stateRoot);
      // Created only once the launch exists: a folder is on disk without its record for no longer than this line.
      workspace = mkdtempNoIndex(fs.realpathSync(os.tmpdir()), 'mono-qa-gpt-');
      workspaceRecord = recordQaWorkspace({ ...identity, launchId: opened.launch.id, workspace });
      const hostTemp = path.join(workspace, 'host-tmp'), temp = path.join(workspace, 'gpt-tmp');
      fs.mkdirSync(hostTemp);
      fs.mkdirSync(temp);
      const expected = readJson(expectedFile);
      const output = path.join(dir, `gpt-${opened.launch.id}`);
      const host = path.join(dir, `host-${opened.launch.id}`);
      fs.mkdirSync(output, { mode: 0o700 });
      fs.mkdirSync(host, { mode: 0o700 });
      const copy = path.join(workspace, 'copy');
      const checkedHead = makeQaCopy({ repo, copy, expected, temp: hostTemp });
      const recipeChanged = [head, checkedHead].some(sha => changedQaBlock(copy, sha, mainConfig.qa));
      const recording = short ? null : recordingBeside(opened.launch.mainVideo, 'cast');
      const recipe = short ? null : await collectRecipe({
        recipe: mainConfig.qa, copy, temp: hostTemp, host, video: recording, timeLeft: hangGuard(),
      });
      if (!short) convertQaVideo({ from: recording, to: opened.launch.mainVideo, timeout: processLimitMs });
      const inputsFile = path.join(host, 'inputs.json');
      atomicJson(inputsFile, { launchId: opened.launch.id, pass: opened.progress?.pass ?? null,
        main, copy, checkedHead, recipeChanged, recipe, recording, mainVideo: opened.launch.mainVideo });
      const latest = agentRoute(launchOptions);
      requireInput(latest.model === route.model && latest.effort === route.effort && latest.engine === route.engine,
        'маршрут изменился до запуска Codex');
      const log = path.join(host, 'codex.jsonl');
      const delivery = scope === 'task' ? deliveryTiming(root, issue) : undefined;
      const prepared = prepareCodexQa(route, { workspace, temp });
      const now = Date.now();
      const timeout = processLimitMs;
      const timing = helperTiming({ now, start: started, seconds: timeout / 1000, delivery });
      const refusal = recipeChanged ? { recipeChanged, reason: 'Блок qa проверенной версии отличается от origin/main.' }
        : recipe?.record ? { reason: 'Терминальный рецепт завершился с ненулевым кодом.' } : null;
      const session = runCodexQa(route, { ...prepared, output, temp, log, timeout,
        prompt: testerPrompt({ ...opened, options, copy, expectedFile, inputsFile, output, issueBody, timing, refusal }) });
      const finished = finishQa({ identity, config, opened, expected, expectedFile, output,
        ship: boundShip, refusal, inputsFile });
      return { ...opened, ...finished, session, inputsFile };
    });
    return { ...completed, publication: await publishGptQa({ ...identity, launchId: completed.launch.id }) };
  } catch (error) {
    if (error.message.startsWith('qa (')) throw error;
    throw new Error(`qa (${route.model}): ${error.message}`, { cause: error });
  } finally {
    // A folder that cannot be removed keeps its record for the next launch and never fails a finished check.
    try {
      if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
      if (workspaceRecord) fs.rmSync(workspaceRecord, { force: true });
    } catch {}
  }
}
