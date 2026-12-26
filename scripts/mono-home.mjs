// Where Mono keeps its data. New machines use ~/.mono; machines set up earlier keep ~/.mono-agent-workflow
// until it is moved, and after the move the old name stays as a link. The returned path is always the real
// folder: Codex rejects write permissions that go through a link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// The installed resolve.mjs files embed this function as text (monoHomeSource), so it relies only on fs, os and path.
export function monoHome(home = os.homedir()) {
  const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
  const linksTo = (file, target) => {
    try { return path.resolve(path.dirname(file), fs.readlinkSync(file)) === path.resolve(target); } catch { return false; }
  };
  const targetDir = dir => {
    const info = lstat(dir);
    if (!info) return null;
    if (info.isDirectory()) return dir;
    if (!info.isSymbolicLink()) return null;
    try {
      const real = fs.realpathSync(dir);
      return fs.lstatSync(real).isDirectory() ? real : null;
    } catch { return null; }
  };
  const old = path.join(home, '.mono-agent-workflow'), next = path.join(home, '.mono');
  const nextDir = !linksTo(next, old) ? targetDir(next) : null;
  if (nextDir && lstat(path.join(nextDir, 'orchestrator'))?.isDirectory()) return nextDir;
  const oldInfo = lstat(old);
  const chosen = !oldInfo || linksTo(old, next) ? next : old;
  const info = lstat(chosen);
  if (info?.isSymbolicLink()) {
    let real;
    try { real = fs.realpathSync(chosen); } catch {
      throw new Error(`Диск с папкой Mono недоступен: папка по ссылке ${chosen} не найдена`);
    }
    if (fs.lstatSync(real).isDirectory()) return real;
  }
  return chosen;
}
export const monoHomeSource = monoHome.toString();

const PAIRS = [['.mono', '.mono-agent-workflow'], ['mono', 'mono-agent-workflow']];
const PRODUCT_PARENTS = ['orchestrator', 'evidence', 'design'];
const linksTo = (file, target) => {
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)) === path.resolve(target); } catch { return false; }
};
export const isMonoHomeName = name => PAIRS[0].includes(name);

// Mono's own product is `mono`; records written earlier call it `mono-agent-workflow` and stay as they are.
export const currentProduct = product => product === PAIRS[1][1] ? PAIRS[1][0] : product;
export const sameProduct = (a, b) => currentProduct(a) === currentProduct(b);
// Two saved assignments of one product, whichever name each was written with.
export const sameBinding = (a, b) => isDeepStrictEqual(...[a, b].map(item => item && { ...item, product: currentProduct(item.product) }));

// The folder of one product inside `orchestrator`, `evidence` or `design`. Mono's own: `mono` on a new machine,
// `mono-agent-workflow` where that folder already exists; in `orchestrator` it is shared with the installer.
export function productFolder(parent, product) {
  if (!PAIRS[1].includes(product)) return path.join(parent, product);
  const [name, old] = PAIRS[1].map(item => path.join(parent, item));
  return fs.lstatSync(old, { throwIfNoEntry: false }) && !linksTo(old, name) ? old : name;
}
export const folderProduct = folder => currentProduct(path.basename(folder));
export const installerFolder = home => productFolder(path.join(monoHome(home), 'orchestrator'), PAIRS[1][1]);

// Rewrites a path that goes through Mono's own link or the user's symlinked Mono folder to the real folder path.
// Any link inside the folder stays as written.
export function currentName(file) {
  if (typeof file !== 'string' || !file.includes('.mono')) return file;
  const parts = file.split(path.sep);
  let homeEnd = -1;
  for (let i = 0; i < parts.length; i++) {
    if (!isMonoHomeName(parts[i])) continue;
    const at = name => [...parts.slice(0, i), name].join(path.sep);
    const other = PAIRS[0].find(name => name !== parts[i]);
    if (linksTo(at(parts[i]), at(other))) parts[i] = other;
    const entry = at(parts[i]);
    if (i > 0 && fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      try {
        const parent = parts.slice(0, i).join(path.sep) || path.sep;
        const real = fs.realpathSync(entry);
        if (fs.lstatSync(real).isDirectory() && monoHome(parent) === real) {
          const replacement = real.split(path.sep);
          parts.splice(0, i + 1, ...replacement);
          homeEnd = replacement.length - 1;
          break;
        }
      } catch { /* broken link: leave as written, monoHome reports it */ }
    }
    homeEnd = i;
    break;
  }
  const prodIdx = homeEnd >= 0 ? homeEnd + 2 : -1;
  if (prodIdx > 0 && prodIdx < parts.length && PRODUCT_PARENTS.includes(parts[homeEnd + 1]) && PAIRS[1].includes(parts[prodIdx])) {
    const at = name => [...parts.slice(0, prodIdx), name].join(path.sep);
    const other = PAIRS[1].find(name => name !== parts[prodIdx]);
    if (linksTo(at(parts[prodIdx]), at(other))) parts[prodIdx] = other;
  }
  return parts.join(path.sep);
}

// The name the same path had before the move: digests computed over the path were taken with it.
export function formerName(file) {
  const parts = file.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const pair = parts[i] === PAIRS[0][0] ? PAIRS[0] : parts[i] === PAIRS[1][0] && PRODUCT_PARENTS.includes(parts[i - 1]) ? PAIRS[1] : null;
    const at = name => [...parts.slice(0, i), name].join(path.sep);
    if (pair && linksTo(at(pair[1]), at(pair[0]))) parts[i] = pair[1];
  }
  return parts.join(path.sep);
}

// Every name a product folder could have when a digest was taken over it: now, before the move, halfway by the update
// that finished an interrupted move, or the short name inside a home that still had the old one.
export function pastNames(folder, home = os.homedir()) {
  const former = formerName(folder);
  const names = new Set([folder, former, path.join(path.dirname(folder), path.basename(former)), path.join(path.dirname(former), path.basename(folder))]);
  if (home) {
    for (const name of PAIRS[0]) {
      const link = path.join(home, name);
      let real;
      try { if (fs.lstatSync(link).isSymbolicLink()) real = fs.realpathSync(link); } catch { continue; }
      if (!real || !folder.startsWith(real + path.sep)) continue;
      const aliased = link + folder.slice(real.length);
      const aliasedFormer = formerName(aliased);
      names.add(aliased);
      names.add(aliasedFormer);
      names.add(path.join(path.dirname(aliased), path.basename(aliasedFormer)));
    }
  }
  return [...names];
}

// The same for every path inside a saved record. Records keep the names they were written with, so compare copies.
const renamed = (value, rename) => {
  if (Array.isArray(value)) return value.map(item => renamed(item, rename));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renamed(item, rename)]));
  return typeof value === 'string' ? rename(value) : value;
};
export const currentNames = value => renamed(value, currentName);
export const formerNames = value => renamed(value, formerName);
export const samePath = (a, b) => currentName(a) === currentName(b);
export const sameRecord = (a, b) => isDeepStrictEqual(currentNames(a ?? null), currentNames(b ?? null));

// Lets a machine with the old folder open it as ~/.mono too. Mono works without the link, so a failure is not an error.
export function linkShortName(home) {
  const [name, old] = PAIRS[0].map(item => path.join(home, item));
  try {
    if (fs.lstatSync(old).isDirectory() && !fs.lstatSync(name, { throwIfNoEntry: false })) fs.symlinkSync(PAIRS[0][1], name);
  } catch { /* the old name keeps working */ }
}

// Renames the old folder to the short name in one step, never a copy, and leaves a link under the old name. Without
// that link running programs would create the old folder again, so the rename is undone when the link cannot be made.
function takeShortName(dir, [name, old]) {
  const next = path.join(dir, name), from = path.join(dir, old), linked = linksTo(next, from);
  if (linked) fs.unlinkSync(next);
  try { fs.renameSync(from, next); } catch (error) {
    if (linked) fs.symlinkSync(old, next);
    if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
  try { fs.symlinkSync(name, from); } catch (error) {
    fs.renameSync(next, from);
    if (linked) fs.symlinkSync(old, next);
    throw error;
  }
  return true;
}

// Brings the data folder to its short name and finishes a move that was interrupted at any point. `blocked` is asked
// right before the first rename and returns the reason to leave the folder where it is this time, or null.
// Returns { state }: moved, done, later (with `reason`), occupied, stray, or custom for the user's own link.
export function settleMonoHome(home, blocked) {
  if (!path.isAbsolute(home ?? '')) throw new Error('absolute home required');
  const exists = file => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
  const real = dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const [next, old] = PAIRS[0].map(name => path.join(home, name));
  const occupied = () => {
    const info = fs.lstatSync(next, { throwIfNoEntry: false });
    if (!info || linksTo(next, old)) return false;
    return !info.isDirectory() || fs.readdirSync(next).length > 0;
  };
  const active = monoHome(home);
  if (active !== next && active !== old) return { state: 'custom' };
  let reason, moved = false;
  if (active === old) {
    if (!real(old)) return { state: 'custom' };
    if (occupied()) return { state: 'occupied' };
    reason = blocked();
    if (reason) { linkShortName(home); return { state: 'later', reason }; }
    if (!takeShortName(home, PAIRS[0])) return { state: 'occupied' };
    moved = true;
  }
  const products = PRODUCT_PARENTS.map(parent => path.join(next, parent));
  if (real(old)) {
    try { fs.rmdirSync(old); } catch { return { state: 'stray' }; }
    fs.symlinkSync(PAIRS[0][0], old);
  } else if (!exists(old) && real(next) && products.some(dir => exists(path.join(dir, PAIRS[1][1])))) {
    fs.symlinkSync(PAIRS[0][0], old); // interrupted after the rename; a clean home has no old names inside and gets no link
  }
  if (!linksTo(old, next)) return { state: 'done' };
  for (const dir of products) {
    const [name, from] = PAIRS[1].map(item => path.join(dir, item));
    if (real(from) && (!exists(name) || linksTo(name, from))) {
      if (!moved && (reason = blocked())) return { state: 'later', reason };
      moved = takeShortName(dir, PAIRS[1]) || moved;
    } else if (!exists(from) && real(name)) fs.symlinkSync(PAIRS[1][0], from);
  }
  return { state: moved ? 'moved' : 'done' };
}

// After an interrupted move saved records still name the old folder, so an update restores the links before reading them.
export function restoreOldNames(home) {
  if (monoHome(home) !== path.join(home, PAIRS[0][0])) return;
  try { settleMonoHome(home, () => 'later'); } catch { /* the update itself reports what it cannot read */ }
}

// The same rule for a shell on another machine: sets $mono and $installer, creates nothing, works under `set -eu`.
export const monoHomeShell = `mono="$HOME/.mono" old="$HOME/.mono-agent-workflow"
mono_to_old=0
case "$(readlink "$mono" 2>/dev/null || :)" in .mono-agent-workflow|"$old") mono_to_old=1 ;; esac
if [ "$mono_to_old" = 1 ] || [ ! -d "$mono/orchestrator" ] || [ -L "$mono/orchestrator" ]; then
  if [ -e "$old" ] || [ -L "$old" ]; then
    case "$(readlink "$old" 2>/dev/null || :)" in .mono|"$mono") ;; *) mono="$old" ;; esac
  fi
fi
if [ -L "$mono" ]; then
  if [ -d "$mono" ]; then
    mono="$(cd -P -- "$mono" && pwd -P)"
  elif [ ! -e "$mono" ]; then
    printf '%s\\n' "Диск с папкой Mono недоступен: папка по ссылке $mono не найдена" >&2; exit 1
  fi
fi
installer="$mono/orchestrator/mono" old="$mono/orchestrator/mono-agent-workflow"
if [ -e "$old" ] || [ -L "$old" ]; then
  case "$(readlink "$old" 2>/dev/null || :)" in mono|"$installer") ;; *) installer="$old" ;; esac
fi`;

// `node scripts/mono-home.mjs` prints the Mono folder of this machine, with `installer` the installer folder in it.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  console.log((process.argv[2] === 'installer' ? installerFolder : monoHome)(fs.realpathSync(os.homedir())));
}
