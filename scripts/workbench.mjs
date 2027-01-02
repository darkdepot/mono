// Workbench host detection and product discovery from git checkout + product config.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hostKind } from './workbench-host.mjs';
import { configFile, productId } from './settings.mjs';
import { isMain, readJson, resolvedLocation } from './runtime.mjs';
import { requireWorkingGit, withWorkingGitPath } from './os-tools.mjs';
import { currentName, monoHome, productFolder } from './mono-home.mjs';

const GITHUB_ORIGIN_RE = /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function gitOutput(gitBin, cwd, args) {
  return execFileSync(gitBin, ['-C', cwd, ...args], {
    env: withWorkingGitPath(process.env, { cwd }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  }).trimEnd();
}

function originRepository(gitBin, productRoot) {
  let url;
  try {
    url = gitOutput(gitBin, productRoot, ['remote', 'get-url', 'origin']).trim();
  } catch {
    return null;
  }
  const match = GITHUB_ORIGIN_RE.exec(url);
  return match ? match[1].toLowerCase() : null;
}

export function productInfo(cwd = process.cwd()) {
  const realCwd = fs.realpathSync(cwd);
  const gitBin = requireWorkingGit(process.env, { cwd: realCwd });
  let top;
  try {
    top = gitOutput(gitBin, realCwd, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error('текущая папка не находится внутри git-репозитория продукта');
  }
  const productRoot = fs.realpathSync(top);
  const config = configFile(productRoot);
  if (!fs.existsSync(config)) {
    throw new Error(`не найден файл настроек продукта: ${config}`);
  }
  const raw = readJson(config);
  const product = productId(raw);
  if (!product) {
    throw new Error(`в настройках продукта (${config}) не задано имя продукта`);
  }
  const userHome = resolvedLocation(path.resolve(os.homedir()));
  const root = productFolder(path.join(monoHome(userHome), 'orchestrator'), product);
  const repository = originRepository(gitBin, productRoot);
  const linearTeam = typeof raw.linearTeam === 'string' && raw.linearTeam.trim() ? raw.linearTeam.trim() : undefined;
  return {
    product,
    config,
    root,
    ...(linearTeam ? { linearTeam } : {}),
    workbench: { product, repository },
  };
}

// Temporary compatibility shim for scripts/orchestrator/qa.mjs (MONO-1534); removed with the installer.
export function checkWorkbenchState(args) {
  if (typeof args?.root === 'string' && args.root) {
    args.root = currentName(args.root).replace(/\/+$/, '') || '/';
  }
}

export function runWorkbenchCli(argv = process.argv.slice(2)) {
  const [action, ...args] = argv;
  const { values } = parseArgs({ args, options: { role: { type: 'string' }, session: { type: 'string' } } });
  try {
    if (action === 'host') console.log(hostKind(values.role));
    else if (action === 'product') console.log(JSON.stringify(productInfo()));
    else throw new Error('укажите host или product');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) runWorkbenchCli();
