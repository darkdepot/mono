import { spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

export const codeScoutServer = 'mono_code_scout';
const historyTool = 'git_history';
const searchTool = 'pull_requests';
export const codeScoutReads = [historyTool, searchTool].map(name => `mcp__${codeScoutServer}__${name}`);

const limitSchema = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
const tools = [
  {
    name: historyTool,
    description: 'Read recent Git commits in this repository, optionally limited to literal paths relative to the working directory.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { paths: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 1024 } }, limit: limitSchema },
    },
  },
  {
    name: searchTool,
    description: 'Find pull requests in this GitHub repository, including closed and merged requests.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', maxLength: 1024 }, limit: limitSchema },
    },
  },
];

const result = (text, failed = false) => ({
  content: [{ type: 'text', text }],
  ...(failed ? { isError: true } : {}),
});
const validText = value => typeof value === 'string' && value.length <= 1024 && !value.includes('\0');

function readRepository(name, input = {}) {
  const tool = tools.find(item => item.name === name);
  if (!tool || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
    return result('Доступны только параметры инструментов чтения истории Git и поиска PR.', true);
  }
  const { limit = 20, paths = [], query = '' } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Array.isArray(paths) || paths.length > 20 || !paths.every(value => validText(value) && value.length > 0) ||
      !validText(query)) return result('Неверный параметр поиска истории Git или PR.', true);

  const git = name === historyTool;
  const args = git
    ? ['--no-pager', '--no-optional-locks', '--literal-pathspecs', 'log', '--no-ext-diff', '--no-textconv',
      '--no-notes', '--no-show-signature', '--format=%h %as %s', `--max-count=${limit}`, '--', ...paths]
    : ['pr', 'list', '--state=all', `--limit=${limit}`, `--search=${query}`, '--json=number,title,state,url'];
  const passEnv = ['PATH', 'HOME', 'SystemRoot', 'PATHEXT', 'GH_CONFIG_DIR'];
  const env = Object.fromEntries(passEnv.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const read = spawnSync(git ? 'git' : 'gh', args, {
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
      GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0',
      GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', GH_TELEMETRY: 'false', GH_PAGER: 'cat' },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 512 * 1024,
  });
  if (read.status !== 0 || read.error) return result(git ? 'Не удалось прочитать историю Git.' : 'Не удалось прочитать PR через GitHub CLI.', true);
  return result(read.stdout.trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reply = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
  for await (const line of readline.createInterface({ input: process.stdin })) {
    let message;
    try { message = JSON.parse(line); }
    catch { reply(null, { error: { code: -32700, message: 'Parse error' } }); continue; }
    if (message?.id === undefined) continue;
    const { id, method, params } = message;
    switch (method) {
      case 'initialize':
        reply(id, { result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: codeScoutServer, version: '1.0.0' } } });
        break;
      case 'ping': reply(id, { result: {} }); break;
      case 'tools/list': reply(id, { result: { tools } }); break;
      case 'tools/call': reply(id, { result: readRepository(params?.name, params?.arguments) }); break;
      default: reply(id, { error: { code: -32601, message: 'Method not found' } });
    }
  }
}
