// Installs a Mono release on the user's other machines over ssh. The list lives outside the pack in
// ~/.mono-agent-workflow/machines.json; without it nothing here runs. Each machine updates itself with
// its own background job, so an unreachable machine never affects the local update.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseGithubRepo, readAndValidateReleaseRecord, releaseVerificationFile, resolveCommit, resolveTree } from './pack-release.mjs';

const SSH_TIMEOUT_MS = 15 * 60_000;
// Set for the remote command, so machines that list each other do not start an endless exchange.
const LOCAL_ONLY_ENV = 'MONO_UPDATE_THIS_MACHINE_ONLY';
// The checkout made here for one update; that update removes it once the version is installed.
export const OWN_COPY_ENV = 'MONO_UPDATE_OWN_COPY';

const quote = value => `'${String(value).replaceAll("'", `'\\''`)}'`;
export const machinesFile = home => path.join(home, '.mono-agent-workflow/machines.json');

export function readMachines(home, env = process.env) {
  const file = machinesFile(home);
  if (env[LOCAL_ONLY_ENV] || !fs.existsSync(file)) return [];
  const machines = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(machines) || machines.some(m => typeof m?.ssh !== 'string' || !m.ssh)) {
    throw new Error(`${file}: нужен список вида [{"ssh": "имя хоста", "args": [], "path": ""}]`);
  }
  return machines;
}

// Runs a POSIX sh script in the login environment of the remote user and returns its last line as JSON.
function runRemote(machine, script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=30', '--', machine.ssh, `exec "$SHELL" -lc 'exec /bin/sh -s'`],
      { env, stdio: ['pipe', 'pipe', 'pipe'], timeout: SSH_TIMEOUT_MS });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      try { resolve(JSON.parse(stdout.trim().split('\n').at(-1))); }
      catch { reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `ssh завершился без ответа (${signal ?? code})`)); }
    });
    child.stdin.on('error', () => { /* reported by close */ });
    child.stdin.end([
      'set -eu',
      `export ${LOCAL_ONLY_ENV}=1`,
      ...(machine.path ? [`export PATH=${quote(machine.path)}:"$PATH"`] : []),
      script, '',
    ].join('\n'));
  });
}

const remoteRoot = machine => {
  const at = (machine.args ?? []).indexOf('--root');
  return at >= 0 ? quote(machine.args[at + 1]) : '"$HOME/.mono-agent-workflow/orchestrator/mono-agent-workflow"';
};

function deliveryScript(machine, request, { commit, tree, url, record }) {
  const file = record && path.basename(releaseVerificationFile('/', tree));
  const args = [
    '--tag', request.tag, '--commit', commit,
    ...(request.issue ? ['--issue', request.issue] : []),
    ...['antigravity', 'breaking', 'wave'].filter(name => request[name]).map(name => `--${name}`),
    ...(request.codexOutsideWorkbench === false ? ['--include-codex'] : []),
    ...(machine.args ?? []),
  ];
  return `
copies="$HOME/.mono-agent-workflow/release-copies"
copy="$copies/${commit}"
if [ "$(git -C "$copy" rev-parse HEAD 2>/dev/null || true)" != ${commit} ]; then
  rm -rf "$copy"
  mkdir -p "$copies"
  git clone -q --branch ${quote(request.tag)} ${quote(url)} "$copy" >&2
fi
[ "$(git -C "$copy" rev-parse HEAD)" = ${commit} ] || { echo ${quote(`${request.tag} на GitHub указывает на другой коммит`)} >&2; exit 1; }
${record ? `records=${remoteRoot(machine)}/landing/release-verification
mkdir -p "$records"
(umask 077; printf '%s\\n' ${quote(record)} > "$records/.${file}.$$")
mv "$records/.${file}.$$" "$records/${file}"` : ''}
${OWN_COPY_ENV}="$copy" node "$copy/scripts/pack-update.mjs" enqueue --repo "$copy" ${args.map(quote).join(' ')}`;
}

// Sends the release to every listed machine at once: a checkout of the tag, the release verification
// record of this machine, and the same background update request.
export async function updateMachines(request, { home, env = process.env }) {
  let machines;
  try { machines = readMachines(home, env); }
  catch (error) { return [{ machine: null, ok: false, reason: error.message }]; }
  if (!machines.length) return [];
  let release;
  try {
    if (!request.repo) throw new Error('для других машин нужен --repo с тегом выпуска');
    const repo = path.resolve(request.repo);
    const commit = resolveCommit(repo, request.commit || `refs/tags/${request.tag}`, env);
    const tree = resolveTree(repo, commit, env);
    const slug = parseGithubRepo(repo, { env });
    if (!slug) throw new Error('не удалось определить GitHub-репозиторий выпуска');
    const record = fs.existsSync(releaseVerificationFile(request.root, tree))
      ? JSON.stringify(readAndValidateReleaseRecord({ root: request.root, repo, commit, env }).record) : null;
    release = { commit, tree, record, url: `https://github.com/${slug}.git` };
  } catch (error) {
    return machines.map(({ ssh }) => ({ machine: ssh, ok: false, reason: error.message }));
  }
  return Promise.all(machines.map(async machine => {
    try {
      const queued = await runRemote(machine, deliveryScript(machine, request, release), env);
      return { machine: machine.ssh, ok: queued.code === 0, commit: release.commit, requestId: queued.requestId ?? null, reason: queued.reason ?? null };
    } catch (error) {
      return { machine: machine.ssh, ok: false, reason: error.message };
    }
  }));
}

// Current state of the requests that updateMachines started.
export async function machineStatuses(sent, { home, env = process.env }) {
  let machines = [];
  try { machines = readMachines(home, env); } catch { /* the rows below say which machine is unknown */ }
  return Promise.all(sent.map(async row => {
    const machine = machines.find(({ ssh }) => ssh === row.machine);
    if (!row.ok || !machine) return { machine: row.machine, state: null, summary: `не обновлена: ${row.reason ?? 'машины нет в списке'}` };
    try {
      const status = await runRemote(machine, `
pack="$HOME/.mono-agent-workflow/release-copies/${row.commit}"
[ -f "$pack/.git/HEAD" ] || pack=$(node -p 'require(process.env.HOME + "/.mono-agent-workflow/releases/current.json").packRoot')
node "$pack/scripts/pack-update.mjs" status --root ${remoteRoot(machine)} --request-id ${quote(row.requestId)} || true`, env);
      return { machine: row.machine, requestId: row.requestId, state: status.state, selected: status.selected ?? null, summary: status.summary ?? status.reason };
    } catch (error) {
      return { machine: row.machine, requestId: row.requestId, state: null, summary: `состояние неизвестно: ${error.message}` };
    }
  }));
}
