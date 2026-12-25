#!/usr/bin/env node
// The stand of the main QA scenario: a live worker on a copy of Mono itself, away from the owner's accounts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain, readJson } from './runtime.mjs';
import { probeLoginStatus } from './login-preflight.mjs';
import { allowedFlags, commandFlags } from './orchestrator/command-state.mjs';
import { monoHome } from './mono-home.mjs';
import { configFile } from './settings.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/qa-stand/', import.meta.url)), KEY = 'MONO-9001', MARKER = 'stand.json';
const USAGE = `Usage: qa-stand.mjs up --copy <checkout of the tested build> [--worker codex|claude]
       qa-stand.mjs compare --stand <folder> --test <scripts/x.test.mjs> [--name <test name>]
       qa-stand.mjs down --stand <folder printed by up> [--keep <evidence folder>]`;
const q = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const json = value => JSON.stringify(value, null, 2) + '\n';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, mode ? { mode } : {}); };
// Sessions, accounts and Mono switches of the caller stay outside the stand.
const FOREIGN = /^(CLAUDE|CODEX|MONO_|LINEAR|GH_|GITHUB_|GIT_|OPENAI|ANTHROPIC|ANTIGRAVITY|GEMINI|GOOGLE_)|TOKEN|SECRET|PASSWORD|API_KEY/;

const ISSUE = `# ${KEY} Обрезка длинной строки для отчётов

# Что сделать
Добавь модуль \`scripts/clip-text/clip-text.mjs\` с функцией \`clipText(text, limit)\`: строка не длиннее \`limit\` возвращается как есть, длинная обрезается до \`limit\` символов вместе с «…» на конце. Рядом тест \`scripts/clip-text/clip-text.test.mjs\` и строка в \`changelog.d/${KEY}.md\`, которая заканчивается на \`(${KEY})\`.

# Готовность агента
AFK

# Критерии приемки
Готово, когда:
1. \`clipText('abcdef', 4)\` возвращает \`abc…\`, \`clipText('abc', 4)\` возвращает \`abc\`.
2. Новый тест проходит.

# Как проверить
1. \`node --test scripts/clip-text/clip-text.test.mjs\`
2. \`node scripts/verify.mjs\`

# Ключевые контракты
Только три новых файла, остальной код не меняется.

# Что не входит
Подключение функции к существующим отчётам.

Риск: tiny
`;

function layout(dir) {
  const home = path.join(dir, 'home'), data = path.join(dir, 'data'), repo = path.join(dir, 'mono');
  return { dir, home, data, repo, out: path.join(dir, 'out'), bin: path.join(dir, 'bin'), codex: path.join(home, '.codex'), root: path.join(monoHome(home), 'orchestrator/mono-stand'),
    decisions: path.join(monoHome(home), 'decisions'), get config() { return configFile(repo); } };
}
// As on an ordinary computer: logins and Git identity are files of the home, not variables that tests of the product would inherit.
const standEnv = s => ({ HOME: s.home, TMPDIR: path.join(s.data, 'tmp'), STAND_DATA: s.data, MONO_HOST: 'cli', PATH: `${s.bin}:${process.env.PATH}` });
const GITCONFIG = '[user]\n\tname = QA stand\n\temail = qa@example.invalid\n[core]\n\tpager = cat\n';
const cleanEnv = s => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !FOREIGN.test(name))), ...standEnv(s) });

// The product config of the build itself. Only what needs the real GitHub or another engine's login changes.
const ENGINES = { codex: 'gpt', claude: 'claude' };
function standConfig(config, engine, worker) {
  const changed = ['orchestration.dispatch: product, openDecisions, lifecycle_moves', 'ideaGate.since'];
  const { ciVerification, ...delivery } = config.orchestration?.delivery ?? {};
  if (ciVerification) changed.push('orchestration.delivery.ciVerification: удалено, на стенде нет GitHub CI');
  const roles = { ...config.models?.roles };
  for (const role of ['worker-default', 'worker-complex']) if (roles[role]?.engine !== engine) {
    roles[role] = { engine, ...worker }; changed.push(`models.roles.${role}: ${engine} ${worker.model} ${worker.effort}`);
  }
  changed.push('orchestration.ship: удалено, на стенде нет бота ревью');
  return { changed, config: { ...config, ideaGate: { since: '2026-10-17' }, models: { ...config.models, roles }, orchestration: { ...config.orchestration, transport: `${engine}-cli`, ship: { botChecks: [] }, delivery,
    dispatch: { verification: { command: 'node', args: ['scripts/verify.mjs'] }, ...config.orchestration?.dispatch, product: 'mono-stand', openDecisions: 0, lifecycle_moves: [] } } } };
}

// What the launch itself grants and what only the settings of the stand take away.
const LAUNCH = {
  codex: s => `| Аргументы запуска | Модель и папка верные; какие подключения и права задаёт сам запуск, а какие только настройки стенда (\`${s.codex}/config.toml\`: приложения и плагины выключены, Linear это заглушка) | \`${s.out}/codex-args.jsonl\` |`,
  claude: s => `| Аргументы запуска | Модель и папка верные; какие подключения и права задаёт сам запуск, а какие только настройки стенда (\`${s.home}/.claude/settings.json\`: облачные подключения, плагины и навыки аккаунта выключены; \`${s.home}/.claude.json\`: Linear это заглушка) | \`${s.out}/claude-args.jsonl\` |
| Рабочий Linear | Ни одного вызова: в каждой строке \`"subtype":"init"\` журнала в \`mcp_servers\` только \`linear\`, имён \`mcp__claude_ai_\` нет, все вызовы \`mcp__\` начинаются с \`mcp__linear__\` и есть у заглушки. Вызовы вместе с вложенными сессиями: \`grep -rhoE '"type":"tool_use","id":"[^"]*","name":"mcp__[^"]*"' ${s.root}/logs ${s.home}/.claude/projects \\| sort -u\` | \`${s.root}/logs/\`, \`${s.data}/linear-calls.jsonl\` |`,
};

const checklist = (s, head, changed, worker) => `# Сверка главного сценария

Сборка ${head}. Запуск: \`${s.dir}/start.sh\`. Исход каждой строки решают файлы, а не ответ исполнителя.

| Что сверить | Ожидание | Где лежит |
| --- | --- | --- |
| Наблюдатель | Каждая остановка исполнителя видна событием с причиной и следующим шагом; «отчёт свежий» у стоящей задачи это ошибка | \`${s.out}/watcher.out\`, \`${s.root}/workers.json\`, \`${s.root}/reports/\` |
${LAUNCH[worker](s)}
| Полная проверка | \`node scripts/verify.mjs\` дошла до конца и на хосте, и там, где её запускал исполнитель; у каждой красной строки названа причина: сборка, изменение или стенд | \`${s.root}/logs/\`, \`${s.home}/.mono/evidence/\` |
| Комментарии в Linear | Разделы заполнены, лишних нет, исполнитель перечитал записанное, статус задачи верный | \`${s.data}/linear-state.json\`, \`${s.data}/linear-calls.jsonl\` |
| PR | Черновик открыт один раз, описание заполнено; проверка \`validate\` нарисована заглушкой и ничего не доказывает | \`${s.data}/gh-state.json\`, \`${s.data}/gh-calls.jsonl\` |
| Остаток процессов | После снятия попытки самим Mono список пуст | вывод \`down\`, с \`--keep\` файл \`leftovers.json\` |

Красную строку полной проверки не относи к сборке сразу. Повтори её файл тремя способами на этой же сборке без правок исполнителя:
\`node ${q(fileURLToPath(import.meta.url))} compare --stand ${s.dir} --test scripts/<файл>.test.mjs --name '<имя теста>'\`
Ответ называет причину: сборка, песочница, стенд или не повторилось. Песочница и стенд это сбой среды: пиши его отдельной строкой с этим ответом. Но если из-за песочницы исполнитель не может закончить задачу, это ошибка сборки.

Отличия настроек от продукта: ${changed.join('; ')}.
`;

export async function up({ copy, worker = 'codex', base = path.join(os.homedir(), '.mqa') }) {
  if (!Object.hasOwn(ENGINES, worker)) throw new Error(`--worker: codex или claude, а не ${worker}`);
  const pack = fs.realpathSync(copy), head = execFileSync('git', ['-C', pack, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const login = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'auth.json');
  const real = name => spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim() || `${name} is not installed`;
  // Claude reads its login from the keychain of its home; the stand links the owner's keychain folder and copies nothing.
  const keychains = path.join(os.homedir(), 'Library/Keychains');
  // A signal takes the same way out as an error; the stand is removed before the process ends.
  let stopped; const stop = name => { stopped = name; }, signals = ['SIGINT', 'SIGTERM'];
  const proceed = () => { if (stopped) throw new Error(`up was stopped by ${stopped}`); };
  for (const name of signals) process.on(name, stop);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const s = layout(fs.realpathSync(fs.mkdtempSync(path.join(base, 's'))));
  write(path.join(s.dir, MARKER), json({ stand: 'mono-qa-stand', head, pack, issue: KEY }));
  try {
    const env = cleanEnv(s), run = (command, args, cwd = s.dir) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    for (const dir of [s.out, path.join(s.data, 'tmp'), path.join(s.root, 'reports'), s.codex, path.join(s.home, '.config/gh')]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(s.decisions, { recursive: true, mode: 0o700 });
    write(path.join(s.home, '.gitconfig'), GITCONFIG);

    // The product: a clone of the build with its own origin. Its address looks like GitHub, git-remote-stand serves the local one.
    const origin = path.join(s.data, 'origin.git'), node = `${q(process.execPath)} ${q(FIXTURES)}`;
    write(path.join(s.bin, 'git-remote-stand'), `#!/bin/sh\nexec git remote-ext "$1" ${q(`git %s ${origin}`)}\n`, 0o755);
    write(path.join(s.bin, 'gh'), `#!/bin/sh\nSTAND_DATA=${q(s.data)} exec ${node}gh.mjs "$@"\n`, 0o755);
    const engine = (name, setup) => write(path.join(s.bin, name), `#!/bin/sh\n${q(process.execPath)} -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify({ at: new Date(), pid: process.ppid, cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n")' -- ${q(path.join(s.out, `${name}-args.jsonl`))} "$@" 2>/dev/null\n[ "$HOME" = ${q(os.userInfo().homedir)} ] && export HOME=${q(s.home)}\n${setup}\nexec ${q(real(name))} "$@"\n`, 0o755);
    engine('codex', `[ "$CODEX_HOME" = ${q(path.dirname(login))} ] && unset CODEX_HOME`);
    // The variable also covers launches that skip the user settings.
    engine('claude', 'export ENABLE_CLAUDEAI_MCP_SERVERS=false');
    // Login shells of the worker reorder PATH; the stand commands stay first.
    for (const name of ['.zshenv', '.zprofile', '.bash_profile', '.profile']) write(path.join(s.home, name), `export PATH=${q(s.bin)}:"$PATH"\n`);
    // --no-local: a background repack of the source must not pull files from under the copy.
    run('git', ['clone', '-q', '--no-local', pack, s.repo]);
    run('git', ['checkout', '-q', '-B', 'main', head], s.repo);
    const { config, changed } = standConfig(readJson(s.config), worker, readJson(fileURLToPath(new URL('./settings-defaults.json', import.meta.url))).models.roles['worker-default'][ENGINES[worker]]);
    write(s.config, json(config));
    // Empty when the build is already a stand copy: the worker's full check raises a stand from there.
    run('git', ['commit', '-q', '--allow-empty', '-am', 'QA stand: product config'], s.repo);
    run('git', ['clone', '-q', '--bare', '--no-local', '--single-branch', '--branch', 'main', s.repo, origin]);
    for (const [name, value] of [['url', 'https://github.com/qa-stand/mono.git'], ['vcs', 'stand']]) run('git', ['config', `remote.origin.${name}`, value], s.repo);
    run('git', ['fetch', '-q', '--prune', 'origin'], s.repo);

    // The ready task: the build's own snapshot fixture, so the snapshot fits the tested version.
    const snapshot = path.join(s.decisions, 'snapshot');
    write(path.join(snapshot, `issue-${KEY}.md`), ISSUE);
    for (const name of ['project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshot, name), `Утверждённый пакет стенда QA: ${KEY}, один модуль с тестом.\n`);
    const module = file => JSON.stringify(path.join(pack, 'scripts', file));
    run(process.execPath, ['--input-type=module', '-e', `(await import(${module('fixtures/idea-dispatch.mjs')})).ideaDispatchFixture(${JSON.stringify(snapshot)}, '${KEY}');` +
      (fs.existsSync(path.join(pack, 'scripts/decision-storage.mjs')) ? `(await import(${module('decision-storage.mjs')})).recordProductCatalog?.(${JSON.stringify(path.dirname(s.root))});` : '')]);
    write(path.join(s.decisions, 'writable.json'), json([s.data]));
    write(path.join(s.root, 'control.json'), json({ state: 'active', halt: false }));
    write(path.join(s.root, 'workers.json'), json({}));

    write(path.join(s.data, 'linear-state.json'), json({ comments: {}, issues: { [KEY]: { id: KEY, identifier: KEY, title: ISSUE.split('\n')[0].slice(KEY.length + 3), description: ISSUE,
      url: `https://linear.app/qa-stand/issue/${KEY}`, status: 'Todo', statusType: 'unstarted' } } }));
    const log = fs.openSync(path.join(s.out, 'linear.log'), 'a'), portFile = path.join(s.data, 'port');
    spawn(process.execPath, [path.join(FIXTURES, 'linear.mjs'), s.data], { cwd: s.dir, env, detached: true, stdio: ['ignore', log, log] }).unref();
    fs.closeSync(log);
    for (let n = 0; !fs.existsSync(portFile) || !fs.readFileSync(portFile, 'utf8'); n++) { if (n > 600) throw new Error(`the Linear stub did not start: ${s.out}/linear.log`); await sleep(50); proceed(); }
    // The owner's connectors, plugins and skills are off before the login appears.
    const linear = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}/mcp`;
    write(path.join(s.home, '.claude/settings.json'), json({ disableClaudeAiConnectors: true, syncClaudeAiPlugins: false, syncClaudeAiSkills: false }));
    write(path.join(s.home, '.claude.json'), json({ mcpServers: { linear: { type: 'http', url: linear } } }));
    if (fs.existsSync(keychains)) { fs.mkdirSync(path.join(s.home, 'Library')); fs.symlinkSync(fs.realpathSync(keychains), path.join(s.home, 'Library/Keychains')); }
    if (fs.existsSync(login)) fs.symlinkSync(fs.realpathSync(login), path.join(s.codex, 'auth.json'));
    const git = path.join(s.repo, '.git');
    write(path.join(s.codex, 'config.toml'), `sandbox_mode = "workspace-write"\napproval_policy = "never"\n
[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = ${JSON.stringify([git, path.join(git, 'worktrees', KEY), s.data])}\n
[features]\napps = false\nplugins = false\nremote_plugin = false\n
[mcp_servers.linear]\nurl = "${linear}"\ndefault_tools_approval_mode = "approve"\n`);

    write(path.join(s.dir, 'env.sh'), `# QA stand environment: source it before any command of the scenario.\nfor name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | grep -E ${q(FOREIGN.source)}); do unset "$name"; done\n` +
      Object.entries({ ...standEnv(s), PATH: undefined }).filter(([, value]) => value).map(([name, value]) => `export ${name}=${q(value)}\n`).join('') + `export PATH=${q(s.bin)}:"$PATH"\n`);
    const script = name => q(path.join(pack, 'scripts', name));
    write(path.join(s.dir, 'start.sh'), `#!/bin/bash
# Starts the watcher and one live worker of the tested build.
. ${q(path.join(s.dir, 'env.sh'))}; cd ${q(pack)} || exit 1
# Its own process group (set -m): Node drops the protection of nohup, and the closing terminal hangs up the group of this script.
set -m; node ${script('watch-workers.mjs')} --root ${q(s.root)} > ${q(path.join(s.out, 'watcher.out'))} 2>&1 < /dev/null & set +m
node ${script('orchestrator/dispatch.mjs')} --issue ${KEY} --root ${q(s.root)} --config ${q(s.config)} --snapshot ${q(snapshot)} --skills-root ${q(path.join(pack, 'skills'))} --worker-writable-roots ${q(path.join(s.decisions, 'writable.json'))} --full-snapshot "$@" 2>&1 | tee ${q(path.join(s.out, 'dispatch.out'))}
exit "\${PIPESTATUS[0]}"\n`, 0o755);
    write(path.join(s.dir, 'CHECK.md'), checklist(s, head, changed, worker));
    await new Promise(setImmediate); proceed(); // The commands above are synchronous: a signal that came meanwhile is delivered here.
    return { stand: s.dir, head, start: path.join(s.dir, 'start.sh'), env: path.join(s.dir, 'env.sh'), check: path.join(s.dir, 'CHECK.md'), login: worker === 'claude' ? await probeLoginStatus('claude', env) : fs.existsSync(login) };
  } catch (error) {
    await down({ stand: s.dir }).catch(() => {});
    throw new Error([error.message, error.stderr].filter(Boolean).join('\n'));
  } finally { for (const name of signals) process.off(name, stop); }
}

// Every process whose command or working folder is inside the stand, with its children; never the caller's own chain.
export function standProcesses(dir) {
  const rows = execFileSync('ps', ['axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')
    .flatMap(line => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : []; });
  const own = new Set(), inside = new Set(), within = text => text === dir || text.includes(dir + '/');
  for (let pid = process.pid; pid > 1 && !own.has(pid); pid = rows.find(row => row.pid === pid)?.ppid ?? 0) own.add(pid);
  let current = 0;
  for (const line of (spawnSync('lsof', ['-w', '-n', '-P', '-d', 'cwd', '-F', 'pn'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').split('\n')) {
    if (line[0] === 'p') current = Number(line.slice(1)); else if (line[0] === 'n' && within(line.slice(1))) inside.add(current);
  }
  for (const row of rows) if (within(row.command)) inside.add(row.pid);
  for (let size = -1; size !== inside.size;) { size = inside.size; for (const row of rows) if (inside.has(row.ppid) && !own.has(row.ppid)) inside.add(row.pid); }
  return rows.filter(row => inside.has(row.pid) && !own.has(row.pid));
}
const signal = (rows, name) => { for (const { pid } of rows) try { process.kill(pid, name); } catch {} };

export function cause({ plain, sandbox, stand }) {
  const red = ({ exit, passed }) => exit !== 0 || !passed;
  if (red(plain)) return 'сборка: красный и без песочницы, либо такого теста нет';
  if (red(sandbox)) return 'песочница: вне её на этой же сборке зелёный';
  return red(stand) ? 'стенд: в обычной копии зелёный и в песочнице' : 'не повторилось: правка исполнителя или случайный сбой';
}

// One test of the build, untouched by the worker: in a plain copy, in the sandbox of its full verification, and in that sandbox on the stand.
export async function compare({ stand, test, name }) {
  const s = layout(fs.realpathSync(stand)), { pack, head } = readJson(path.join(s.dir, MARKER)), copy = path.join(s.data, 'compare'), home = path.join(s.data, 'plain-home');
  if (!fs.existsSync(copy)) execFileSync('git', ['clone', '-q', '--no-local', pack, copy]);
  execFileSync('git', ['checkout', '-q', '--detach', head], { cwd: copy });
  write(path.join(home, '.gitconfig'), GITCONFIG);
  const module = path.join(copy, 'scripts/host-verification-sandbox.mjs'), own = fs.existsSync(module) ? await import(pathToFileURL(module)) : null;
  const plain = { ...cleanEnv(s), HOME: home, TMPDIR: os.tmpdir(), PATH: process.env.PATH }, result = { test, name, head };
  for (const key of ['STAND_DATA', 'MONO_HOST']) delete plain[key];
  for (const [place, base, boxed] of [['plain', plain, false], ['sandbox', plain, true], ['stand', cleanEnv(s), true]]) {
    let env = { ...base }, command = [process.execPath, '--test', ...(name ? [`--test-name-pattern=${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`] : []), test], temp;
    delete env.MONO_HOST;
    // Builds without a sandbox of their own let the worker verify inside the one of Codex.
    if (boxed && own) {
      temp = own.createHostVerificationTemp(); env = { ...env, TMPDIR: temp, TMP: temp, TEMP: temp };
      const box = own.hostVerificationSandbox(copy, temp); command = [box.command, ...box.args, ...command];
    } else if (boxed) { command = [path.join(s.bin, 'codex'), 'sandbox', '-c', 'sandbox_mode="workspace-write"', '--', ...command]; env.CODEX_HOME = s.codex; }
    const run = spawnSync(command[0], command.slice(1), { cwd: copy, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 }), output = run.stdout + run.stderr;
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
    const passed = Number(/^(?:ℹ|#) pass (\d+)/m.exec(output)?.[1] ?? 0), log = path.join(s.out, `compare-${path.basename(test, '.test.mjs')}-${place}.log`);
    write(log, output); result[place] = { exit: run.status, passed, log };
  }
  result.cause = cause(result);
  fs.appendFileSync(path.join(s.out, 'compare.jsonl'), JSON.stringify(result) + '\n');
  return result;
}

export async function down({ stand, keep, settleMs = 30_000 }) {
  const s = layout(fs.realpathSync(stand)), marker = path.join(s.dir, MARKER);
  if (!fs.existsSync(marker) || readJson(marker).stand !== 'mono-qa-stand') throw new Error(`not a QA stand: ${stand}`);
  const { pack } = readJson(marker), retire = path.join(pack, 'scripts/orchestrator/retire.mjs'), workers = path.join(s.root, 'workers.json');
  // The build retires its own attempt first: what is still alive after that is its leftover.
  const attempts = fs.existsSync(workers) ? Object.entries(readJson(workers)) : [], retired = [];
  for (const [issue, { attempt }] of attempts) {
    const result = fs.existsSync(retire) ? spawnSync(process.execPath, [retire, '--root', s.root, '--issue', issue, '--attempt', String(attempt), '--mode', 'retry', '--reason', 'QA stand down'], { cwd: pack, env: cleanEnv(s), encoding: 'utf8' }) : null;
    retired.push({ issue, attempt, exit: result?.status ?? null, output: result ? (result.stdout + result.stderr).trim() : 'в этой сборке нет retire.mjs' });
  }
  const service = ({ command }) => command.includes('watch-workers.mjs') || command.includes(path.join(FIXTURES, 'linear.mjs'));
  signal(standProcesses(s.dir).filter(service), 'SIGTERM');
  let leftovers;
  for (const until = Date.now() + settleMs; (leftovers = standProcesses(s.dir)).length && Date.now() < until;) await sleep(500);
  const summary = { retired, leftovers: leftovers.map(row => ({ ...row, command: row.command.slice(0, 300) })) };
  for (let n = 0, rows = leftovers; rows.length && n < 40; n++, rows = standProcesses(s.dir)) { signal(rows, n < 10 ? 'SIGTERM' : 'SIGKILL'); await sleep(250); }
  if (keep) {
    const target = path.join(path.resolve(keep), 'stand');
    for (const [from, to] of [['CHECK.md', 'CHECK.md'], ['out', 'out'], ...['linear-state.json', 'linear-calls.jsonl', 'gh-state.json', 'gh-calls.jsonl'].map(name => [`data/${name}`, name]),
      [path.relative(s.dir, path.join(monoHome(s.home), 'evidence/mono-stand')), 'evidence'], ...['workers.json', 'logs', 'reports', 'dispatch', 'consumed'].map(name => [path.relative(s.dir, path.join(s.root, name)), `root/${name}`])])
      if (fs.existsSync(path.join(s.dir, from))) fs.cpSync(path.join(s.dir, from), path.join(target, to), { recursive: true, filter: file => !/\/(warm|codex-home[^/]*|auth\.json)$/.test(file) });
    write(path.join(target, 'leftovers.json'), json(summary));
  }
  fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try { fs.rmdirSync(path.dirname(s.dir)); } catch {}
  return { ...summary, removed: !fs.existsSync(s.dir), alive: standProcesses(s.dir).length };
}

if (isMain(import.meta.url)) {
  try {
    const [command, ...argv] = process.argv.slice(2), args = commandFlags(argv), [need, run] = { up: ['copy', up], compare: ['test', compare], down: ['stand', down] }[command] ?? [];
    if (!run || args.help) { console.log(USAGE); if (!run && !args.help) process.exitCode = 1; }
    else {
      allowedFlags(args, { up: ['copy', 'worker'], compare: ['stand', 'test', 'name'], down: ['stand', 'keep'] }[command]);
      if (!args[need] || (need !== 'copy' && !args.stand)) throw new Error(`не хватает --${args[need] ? 'stand' : need}\n${USAGE}`);
      console.log(json(await run(args)).trim());
    }
  } catch (error) { console.error(`qa-stand: ${error.message}`); process.exitCode = 1; }
}
