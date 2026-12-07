import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { agentRoute, prepareAgentLaunch, runCodexQa } from './agent-launch.mjs';
import { atomicJson, digest, readJson } from './runtime.mjs';
import { CHOICES_FILE, readBaseConfig, readGateConfig, withQaChoices } from './settings.mjs';
import { validateQaConfig } from './qa-recipe.mjs';
import { QA_HEAD, qaPassFolder, checkReportForLaunch } from './qa-publication.mjs';
import { openQaPass, publishPassFile, settlePass } from './qa-progress.mjs';
import { withTaskMutex, withTerminalRecipeMutex } from './qa-mutex.mjs';
import { QA_MARKER, reportCertificate, validateQaCertificate } from './qa-certificate.mjs';
import { qaRecipeDigest } from './qa-gate.mjs';
import { validateShipCertificate } from './ship-certificate.mjs';

const packRoot = path.resolve(import.meta.dirname, '..');
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const requireInput = (condition, message) => { if (!condition) throw new Error(message); };
const tempEnv = temp => ({ TMPDIR: temp, TMP: temp, TEMP: temp });

function hostGit(cwd, args, temp) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, tempEnv(temp), { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1' });
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=Mono QA', '-c', 'user.email=qa@mono.invalid', ...args],
  { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  requireInput(result.status === 0, `git ${args[0]}: ${result.error?.code ?? result.stderr.trim()}`);
  return result.stdout.trim();
}

function makeQaCopy({ repo, copy, expected, temp }) {
  const { head, base, mode } = expected;
  const git = (...args) => hostGit(copy, args, temp);
  fs.mkdirSync(copy);
  git('init', '--template=');
  git('fetch', '--no-tags', '--', repo, ...(mode === 'ship' && base !== head ? [base, head] : [head]));
  git('checkout', '--detach', mode === 'ship' ? base : head);
  if (mode === 'ship') git('merge', '--no-edit', '--', head);
  const checkedHead = git('rev-parse', 'HEAD');
  git('merge-base', '--is-ancestor', base, checkedHead);
  git('merge-base', '--is-ancestor', head, checkedHead);
  requireInput(git('remote', '-v') === '', 'QA copy has a remote');
  if (mode === 'given-version') {
    const history = (...args) => git('rev-list', ...args).split('\n').sort();
    requireInput(isDeepStrictEqual(history('--all', '--reflog'), history(head)), 'QA copy contains history beyond the given version');
  }
  return checkedHead;
}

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

function collectRecipe({ recipe, copy, temp, host, video, timeLeft }) {
  const resultsFile = path.join(host, 'recipe-results.tsv');
  const script = path.join(temp, 'recipe.sh');
  const steps = [...recipe.install.map((command, index) => [`install[${index}]`, command]),
    ['ready.command', recipe.ready.command], ['start', recipe.start]];
  fs.writeFileSync(script, [
    'run_step() {',
    '  printf "\\n=== %s ===\\n" "$1"',
    '  bash -c "$2"',
    '  status=$?',
    `  printf '%s\\t%s\\n' "$1" "$status" >> ${shellQuote(resultsFile)}`,
    '  printf "Exit %s: %s\\n" "$1" "$status"',
    '  return "$status"',
    '}',
    ...steps.map(([label, command]) => `run_step ${shellQuote(label)} ${shellQuote(command)} || exit "$?"`),
    '',
  ].join('\n'), { mode: 0o600 });
  const env = { ...process.env, ...tempEnv(temp), SHELL: '/bin/bash' };
  const run = (command, args, name) => {
    const log = fs.openSync(path.join(host, name), 'wx', 0o600);
    try {
      const result = spawnSync(command, args, { cwd: copy, env, timeout: timeLeft(), stdio: ['ignore', log, log] });
      requireInput(!result.error && result.status !== null, `${command}: ${result.error?.code ?? result.signal}`);
      return result.status;
    } finally { fs.closeSync(log); }
  };
  const record = run('asciinema', ['rec', '--headless', '--return', '-c', `bash ${shellQuote(script)}`, video], 'record.log');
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
  return { record, played, converted, steps: Object.fromEntries(steps), resultsFile, playback, transcript };
}

function testerPrompt({ launch, progress, options, copy, expectedFile, inputsFile, output, issueBody }) {
  return [
    `mono-qa launch: ${launch.id}`,
    `Задача ${launch.issue}, scope ${launch.scope}, head ${launch.head}, проход ${progress?.pass ?? 'no-behavior'}.`,
    `Модель ${launch.model}, усилие ${launch.effort}. Скилл mono:qa: ${path.join(packRoot, 'skills/qa/SKILL.md')}`,
    `До действий прочитай ожидания оркестратора: ${expectedFile}`,
    `Копия: ${copy}. Входы хоста, команды, коды и доказательства: ${inputsFile}`,
    `Конфиг выбранной роли: ${options.config}. Главное видео: ${launch.mainVideo ?? launch.videoOmissionReason}.`,
    'Судишь по входам и копии. Шаги рецепта и публикацию выполняет хост. Не повторяй запуск стенда, не проси хост выполнять команды.',
    'Читай только материал разрешённой версии. Помощники, сеть, MCP, приложения и веб недоступны.',
    'Если входы и копия не подтверждают ожидание, выставь пункту unverified с причиной. Не превращай отсутствие подтверждения в passed или failed.',
    'Сценарии qa.skills вживую ведёт оркестратор. Покрытие подтверждается только предоставленными результатами.',
    `Запиши в ${path.join(output, 'report.json')} отчёт с текстом в поле report, launchId, family: "gpt", mainVideo и certificate по шаблону mono:qa.`,
    'Для полного прохода укажи выданный pass в сертификате. Для no-behavior укажи согласованную причину пропуска видео. Верни файлы хосту.',
    'Полный текст задачи из Linear следует ниже.',
    issueBody,
  ].join('\n\n');
}

function refusedVerdict(report, reason, evidence) {
  const cert = reportCertificate(report);
  cert.verdict = 'unverified';
  if (cert.kind === 'behavior') {
    cert.items = cert.items.map(item => item.carriedFrom ? item : {
      id: item.id, source: item.source, expectation: item.expectation, outcome: 'unverified', reason, evidence: [evidence],
    });
    delete cert.bugs;
  }
  return { ...report, report: `Вердикт хоста unverified. ${reason} Доказательства: ${evidence}`,
    certificate: `${QA_MARKER}\n${JSON.stringify(cert)}` };
}

function finishQa({ identity, config, opened, expected, expectedFile, output, shipCertificate, refusal, inputsFile }) {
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
  const expectedDigest = digest(expected);
  if (opened.progress) {
    const settled = settlePass({ ...identity, config, shipCertificate, reportBytes: bytes, launchId: opened.launch.id, expectedDigest });
    requireInput(settled.action === 'closed', settled.reason);
  } else {
    withTaskMutex(root, issue, () => {
      requireInput(digest(readJson(expectedFile)) === expectedDigest, 'ожидания хоста изменились во время прохода');
      checkReportForLaunch({ ...identity, report });
      const certificate = validateQaCertificate(JSON.parse(bytes), { ...expected, shipCertificate },
        { earlyShip: config.qa?.earlyStart === true && shipCertificate === undefined });
      requireInput(certificate.reason === opened.launch.videoOmissionReason, 'сертификат не называет назначенную причину пропуска видео');
      publishPassFile({ ...identity, part: 'report', bytes });
    });
  }
  return { reportFile: path.join(qaPassFolder(root, issue, head), `${scope}-report.json`),
    verdict: reportCertificate(JSON.parse(bytes)).verdict };
}

export async function launchGptQa(identity, options) {
  const launchOptions = { role: 'qa', host: 'claude-code', delegated: true, file: options.config, expectedEngine: 'codex' };
  const route = await prepareAgentLaunch(launchOptions);
  const workspace = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'mono-qa-gpt-'));
  const started = Date.now();
  let deadline = started + 120 * 60 * 1000;
  const timeLeft = () => {
    const left = deadline - Date.now();
    requireInput(left > 0, 'исчерпан лимит полного прохода');
    return left;
  };
  try {
    const repo = fs.realpathSync(options.repo), { root, issue, head, scope } = identity;
    const dir = qaPassFolder(root, issue, head);
    const input = readJson(options.expected);
    if (input.recheck) deadline = started + 60 * 60 * 1000;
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
    const hostTemp = path.join(workspace, 'host-tmp'), temp = path.join(workspace, 'gpt-tmp');
    fs.mkdirSync(hostTemp);
    fs.mkdirSync(temp);
    const main = hostGit(repo, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], hostTemp);
    const mainConfig = recipeConfigAt(repo, main);
    requireInput(mainConfig.qa && validateQaConfig(mainConfig.qa, mainConfig).mode === 'terminal',
      'в origin/main нужен конфиг с qa.mode terminal');
    const gateConfig = readGateConfig(options.config);
    const config = { ...gateConfig, qa: { ...mainConfig.qa, earlyStart: (gateConfig.qa?.earlyStart ?? mainConfig.qa.earlyStart) === true } };
    if (input.mode === 'ship') requireInput(input.base === main, 'base прохода ship должен совпасть с текущим origin/main');
    if (input.mode === 'main-final') requireInput(head === main, 'head прохода main-final должен совпасть с текущим origin/main');
    const expectedFile = path.join(dir, `${scope}-expected.json`);
    const ship = options['ship-report'] ? readJson(options['ship-report']) : undefined;
    if (ship) {
      requireInput(ship.head === head && ship.issue === issue, 'сертификат Ship относится к другой задаче или голове');
      validateShipCertificate(ship);
    } else requireInput(input.mode !== 'ship' || config.qa.earlyStart === true, 'для прохода ship нужен read-back сертификата Ship');
    const recipeDigest = qaRecipeDigest(config);
    requireInput(input.recipeDigest === undefined || input.recipeDigest === recipeDigest, 'отпечаток ожиданий не совпадает с рецептом origin/main');
    const expectedInput = { ...input, evidenceRoot: dir, recipeDigest, hostRunner: 'gpt' };
    if (ship) expectedInput.shipCertificate = ship.certificate;
    else delete expectedInput.shipCertificate;
    return withTerminalRecipeMutex(root, () => {
      const opened = openQaPass({ ...identity, config, expectedInput, family: 'gpt', model: route.model, effort: route.effort,
        ...(short ? { videoOmissionReason: options['video-omission-reason'] } : { recordingExtension: 'cast' }) });
      const expected = readJson(expectedFile);
      const output = path.join(dir, `gpt-${opened.launch.id}`);
      const host = path.join(dir, `host-${opened.launch.id}`);
      fs.mkdirSync(output, { mode: 0o700 });
      fs.mkdirSync(host, { mode: 0o700 });
      const copy = path.join(workspace, 'copy');
      const checkedHead = makeQaCopy({ repo, copy, expected, temp: hostTemp });
      const recipeChanged = [head, checkedHead].some(sha => changedQaBlock(copy, sha, mainConfig.qa));
      const recipe = short ? null : collectRecipe({
        recipe: mainConfig.qa, copy, temp: hostTemp, host, video: opened.launch.mainVideo, timeLeft,
      });
      const inputsFile = path.join(host, 'inputs.json');
      atomicJson(inputsFile, { launchId: opened.launch.id, pass: opened.progress?.pass ?? null,
        main, copy, checkedHead, recipeChanged, recipe, mainVideo: opened.launch.mainVideo });
      const latest = agentRoute(launchOptions);
      requireInput(latest.model === route.model && latest.effort === route.effort && latest.engine === route.engine,
        'маршрут изменился до запуска Codex');
      const log = path.join(host, 'codex.jsonl');
      const session = runCodexQa(route, { workspace, output, temp, log, timeout: timeLeft(),
        prompt: testerPrompt({ ...opened, options, copy, expectedFile, inputsFile, output, issueBody }) });
      const refusal = recipeChanged ? { recipeChanged, reason: 'Блок qa проверенной версии отличается от origin/main.' }
        : recipe?.record ? { reason: 'Терминальный рецепт завершился с ненулевым кодом.' } : null;
      const finished = finishQa({ identity, config, opened, expected, expectedFile, output,
        shipCertificate: ship?.certificate, refusal, inputsFile });
      return { ...opened, ...finished, session, inputsFile };
    });
  } catch (error) {
    if (error.message.startsWith('qa (')) throw error;
    throw new Error(`qa (${route.model}): ${error.message}`, { cause: error });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}
