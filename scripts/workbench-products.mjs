// The operator supplies these facts outside the repos and chats. Installation
// binds them to physical checkouts. Launch only reads the published binding.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CONFIG_FILE, CHOICES_FILE, productId } from './settings.mjs';
import { isMain, readJson } from './runtime.mjs';
import { checkLinear } from './workbench-linear.mjs';

function requireProduct(ok, reason) {
  if (!ok) throw new Error('Workbench: ' + reason + '. Сверьте регистрацию продукта и повторите установку.');
}

function physical(dir) {
  requireProduct(path.isAbsolute(dir) && fs.realpathSync(dir) === dir && !/[\r\n]/.test(dir), 'нужен физический путь ' + dir);
  const stat = fs.lstatSync(dir, { bigint: true });
  requireProduct(stat.isDirectory(), 'нет каталога ' + dir);
  return { dir, dev: String(stat.dev), ino: String(stat.ino) };
}

function regular(file, optional = false) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info && optional) return;
  requireProduct(info?.isFile() && info.nlink === 1 && fs.realpathSync(file) === file, 'нужен обычный файл ' + file);
  return info;
}

// A parent can return to the checkout after visiting a subdirectory.
// Re-establish physical membership for this replay only. Never select a
// product or configuration by the historical path.
export function localHistory(root, dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(root) || !dir.startsWith(root + path.sep) ||
      path.resolve(dir) !== dir || /[\0\r\n]/.test(dir)) return false;
  try {
    physical(root);
    let parent = root;
    for (const part of path.relative(root, dir).split(path.sep)) {
      if (part.toLowerCase() === '.git') return false;
      parent = path.join(parent, part);
      if (!fs.lstatSync(parent).isDirectory() ||
          fs.lstatSync(path.join(parent, '.git'), { throwIfNoEntry: false })) return false;
    }
    return fs.realpathSync(dir) === dir && execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trimEnd() === root;
  } catch { return false; }
}

function checkout(dir, { repository, anchor }) {
  const location = physical(dir);
  const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', dir, ...args], {
    // Include the user's URL rewrites, but no environment override of the
    // physical checkout or commit graph. Never contact either endpoint.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM|COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key))),
      GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  }).trimEnd();
  try {
    const [top, gitDir, common] = git('rev-parse', '--path-format=absolute', '--show-toplevel',
      '--absolute-git-dir', '--git-common-dir').split('\n');
    const remote = git('config', '--local', '--no-includes', '--get-all', 'remote.origin.url');
    const repositoryOf = url => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url)?.[1].toLowerCase();
    const urls = [remote, git('remote', 'get-url', '--all', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin')];
    requireProduct(top === dir && urls.every(url => repositoryOf(url) === repository), 'не совпал репозиторий');
    git('merge-base', '--is-ancestor', anchor, 'HEAD');
    return { ...location, git: physical(gitDir), common: physical(common) };
  } catch {
    throw new Error('Workbench: не подтверждена копия ' + repository + ' в ' + dir + '. Сверьте путь, origin и общий коммит.');
  }
}

// Rollback can restart a retired product even when the older tag has no
// registry. Validate the actual checkout and config, not only their path.
export function checkWatcher(binding, config) {
  if (!binding) return;
  const { productRoot, repository, product, anchor, teamName } = binding;
  regular(config);
  const settings = readJson(config);
  requireProduct(config === path.join(productRoot, CONFIG_FILE) && productId(settings) === product &&
    (!teamName || settings.linearTeam === teamName), 'watcher config does not match product ' + product);
  checkout(productRoot, { repository, anchor: anchor ?? 'HEAD' });
}

export function checkSettings(binding, raw, mode) {
  checkLinear(binding, mode);
  requireProduct(productId(raw) === binding.product && !!binding.product && typeof binding.teamName === 'string' &&
    binding.teamName.trim() && binding.teamName === raw.linearTeam, 'изменён продукт или команда ' + binding.product);
}

// Restores keep the path, moves keep the physical identity. Either is enough
// to forbid fallback on a partial process read. selectProduct requires both.
function knownLocation(saved, current) {
  return saved.dir === current.dir || (saved.dev === current.dev && saved.ino === current.ino);
}

function knownCommon(copies, owner) {
  // A gitfile may point straight to the registered Git directory or
  // anywhere inside it, even when both worktree links are damaged.
  for (let current = owner; ; current = physical(path.dirname(current.dir))) {
    if (copies.some(({ common, dir }) => knownLocation(common ?? { dir: path.join(dir, '.git') }, current))) return true;
    if (current.dir === path.dirname(current.dir)) return false;
  }
}

const gitText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function gitLine(name) {
  const before = regular(name);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireProduct(stat.isFile() && stat.nlink === 1 && stat.dev === before.dev && stat.ino === before.ino &&
      stat.size > 0 && stat.size <= 65536, 'неверный файл ссылки Git');
    const bytes = Buffer.alloc(stat.size + 1);
    requireProduct(fs.readSync(fd, bytes) === stat.size, 'изменилась ссылка Git');
    const value = gitText.decode(bytes.subarray(0, stat.size)).replace(/\r?\n$/, '');
    requireProduct(value && !/[\0\r\n]/.test(value), 'неоднозначная ссылка Git');
    return value;
  } finally { fs.closeSync(fd); }
}

// Linear creates the worktree after the first message. Discover it through
// Git's own forward and reverse links, never by matching directory prefixes.
// A clone with the same history and origin has a different common directory.
function worktreeOwner(cwd, allowStandalone = false) {
  physical(cwd);
  const file = path.join(cwd, '.git');
  const link = gitLine(file);
  requireProduct(link.startsWith('gitdir: '), 'нет ссылки на рабочее дерево');
  const gitDir = path.resolve(cwd, link.slice(8));
  const location = physical(gitDir);
  const commonFile = path.join(gitDir, 'commondir');
  // Only the refusal check may examine a standalone Git directory.
  if (allowStandalone && !fs.lstatSync(commonFile, { throwIfNoEntry: false })) {
    requireProduct(!fs.lstatSync(path.join(gitDir, 'gitdir'), { throwIfNoEntry: false }), 'нет commondir рабочего дерева');
    return location;
  }
  const common = path.resolve(gitDir, gitLine(commonFile));
  requireProduct(path.dirname(gitDir) === path.join(common, 'worktrees') &&
    path.resolve(gitDir, gitLine(path.join(gitDir, 'gitdir'))) === file, 'не совпала обратная ссылка Git');
  return physical(common);
}

function checkProductConfig(binding, mode) {
  const config = path.join(binding.productRoot, CONFIG_FILE);
  regular(config);
  regular(path.join(binding.productRoot, CHOICES_FILE), true);
  checkSettings(binding, readJson(config), mode);
}

export function checkProduct(binding, cwd, mode, common) {
  const { productRoot, checkouts } = binding;
  const pinned = checkouts.find(item => item.dir === cwd);
  const owner = pinned ?? checkouts.find(item => isDeepStrictEqual(item.common, common));
  requireProduct(owner, 'чужое рабочее дерево ' + cwd);
  for (const dir of new Set([productRoot, owner.dir])) {
    requireProduct(isDeepStrictEqual(checkout(dir, binding), checkouts.find(item => item.dir === dir)), 'заменена копия ' + dir);
  }
  if (!pinned) requireProduct(isDeepStrictEqual(checkout(cwd, binding).common, owner.common), 'изменён источник Git');
  checkProductConfig(binding, mode);
}

// Keep the restriction if the other product was retired. Only a trusted
// operator can assign existing Linear objects to one of the products.
export function checkTeamTargets(entries, owners = entries) {
  const seen = new Map();
  for (const { product, teamId, targets, probe } of entries) {
    requireProduct(targets || !owners.some(owner => owner.teamId === teamId && owner.product !== product),
      'общая команда Linear. Укажите targets для ' + product);
    for (const id of [...Object.values(targets ?? {}).flat(), ...(probe ? [probe.projectId, teamId + '/' + probe.project] : [])]) {
      requireProduct(!seen.has(id) || seen.get(id) === product, 'цель Linear занята другим продуктом ' + product);
      seen.set(id, product);
    }
  }
}

export function registrations(file, mode = 'work') {
  regular(file);
  const source = readJson(file);
  requireProduct(Array.isArray(source) && source.length, 'пустой список продуктов');
  const products = new Set(), paths = new Set(), repos = new Set();
  const teamKeys = new Map(), teamIds = new Map();
  const entries = source.map(row => {
    const { product, productRoot, repository, anchor, copies, teamName, teamId, teamKey, workspace, probe } = row;
    requireProduct(typeof repository === 'string' && /^[\w-]+\/[\w.-]+$/.test(repository) &&
      typeof anchor === 'string' && /^[a-f\d]{40}$/.test(anchor) && Array.isArray(copies), 'неполная регистрация ' + product);
    const binding = { product, productRoot, repository: repository.toLowerCase(), anchor, teamName, teamId, teamKey, workspace,
      ...(probe !== undefined && { probe }), ...(row.targets !== undefined && { targets: row.targets }) };
    // The team is a target constraint, not a product selector. Multiple
    // repositories can use one verified pair, never conflicting aliases.
    const key = workspace + '/' + teamKey;
    requireProduct(!products.has(product) && !repos.has(binding.repository) &&
      (!teamKeys.has(teamId) || teamKeys.get(teamId) === key) &&
      (!teamIds.has(key) || teamIds.get(key) === teamId), 'неоднозначное подключение ' + product);
    products.add(product);
    repos.add(binding.repository);
    teamKeys.set(teamId, key);
    teamIds.set(key, teamId);
    binding.checkouts = [productRoot, ...copies].map(dir => {
      requireProduct(!paths.has(dir), 'повтор пути ' + dir);
      paths.add(dir);
      return checkout(dir, binding);
    });
    checkProductConfig(binding, mode);
    if (mode === 'probe') binding.targets = { projectIds: [probe.projectId], standaloneIssueIds: [], initiativeIds: [] };
    return binding;
  });
  checkTeamTargets(entries);
  return entries;
}

// Git keeps the reverse link even if the worktree loses its .git file.
// Only the parent of that file has to exist; stale entries whose parent
// directory is gone cannot match an existing cwd. Relative links start at
// the worktree's administrative directory, not at the caller's cwd.
function linkedCheckout(copies, locations) {
  const seen = new Set();
  for (const copy of copies) {
    const gitDir = copy.common?.dir ?? path.join(copy.dir, '.git');
    const current = copy.common || !fs.lstatSync(gitDir).isFile() ? physical(gitDir) : worktreeOwner(copy.dir, true);
    if (copy.common && !isDeepStrictEqual(current, copy.common)) return true;
    if (seen.has(current.dir)) continue;
    seen.add(current.dir);
    const trees = path.join(current.dir, 'worktrees');
    if (!fs.lstatSync(trees, { throwIfNoEntry: false })) continue;
    physical(trees);
    for (const name of fs.readdirSync(trees, { encoding: 'buffer' })) {
      const admin = path.join(trees, gitText.decode(name));
      physical(admin);
      const link = gitLine(path.join(admin, 'gitdir'));
      if (!link.endsWith('/.git')) return true;
      const target = path.isAbsolute(link) ? link : admin + '/' + link;
      let parent;
      try { parent = physical(fs.realpathSync.native(path.dirname(target))); }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
      if (locations.some(location => knownLocation(location, parent))) return true;
    }
  }
  return false;
}

// A partial process table must not enable fallback from a registered checkout
// or any directory below it. Membership here can only refuse, never grant access.
export function registeredCheckout(ready, cwd) {
  const copies = ready.products ? ready.products.flatMap(row => row.binding.checkouts) : ready.productRoot ? [{ dir: ready.productRoot }] : [];
  const locations = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const location = physical(dir);
    locations.push(location);
    if (copies.some(copy => knownLocation(copy, location))) return true;
    const gitDir = path.join(dir, '.git');
    const entry = fs.lstatSync(gitDir, { throwIfNoEntry: false });
    if (entry) {
      // Never follow a symlink or read a special file to justify fallback.
      if (!entry.isDirectory() && !entry.isFile()) return true;
      const owner = entry.isDirectory() ? physical(gitDir) : worktreeOwner(dir, true);
      if (knownCommon(copies, owner)) return true;
    }
    if (dir === path.dirname(dir)) break;
  }
  try { return linkedCheckout(copies, locations); }
  catch { return true; } // An unreadable registration cannot justify fallback.
}

export function selectProduct(ready, cwd) {
  let common;
  let matches = ready.products.filter(row => row.binding.checkouts.some(copy => copy.dir === cwd));
  if (!matches.length) {
    try { common = worktreeOwner(cwd); }
    catch { throw new Error('Workbench: нет регистрации или обратной ссылки Git для ' + cwd); }
    matches = ready.products.filter(row => row.binding.checkouts.some(copy => isDeepStrictEqual(copy.common, common)));
  }
  requireProduct(matches.length === 1, 'нет единственной регистрации рабочей папки ' + cwd);
  const selected = matches[0];
  checkProduct(selected.binding, cwd, ready.mode, common);
  return selected;
}

if (isMain(import.meta.url)) {
  const products = registrations(process.argv[2]);
  console.log(JSON.stringify(products.map(({ product, checkouts }) => ({ product, copies: checkouts.length }))));
}
