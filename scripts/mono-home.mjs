// Where Mono keeps its data. New machines use ~/.mono; machines set up earlier keep ~/.mono-agent-workflow
// until it is moved, and after the move the old name stays as a link. The returned path is always the real
// folder: Codex rejects write permissions that go through a link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// The installed resolve.mjs files embed this function as text (monoHomeSource), so it relies only on fs, os and path.
export function monoHome(home = os.homedir()) {
  const real = dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const old = path.join(home, '.mono-agent-workflow'), next = path.join(home, '.mono');
  if (real(next) && real(path.join(next, 'orchestrator'))) return next;
  const found = fs.lstatSync(old, { throwIfNoEntry: false });
  if (!found || (found.isSymbolicLink() && path.resolve(home, fs.readlinkSync(old)) === path.resolve(next))) return next;
  return old;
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

// Rewrites a path that goes through Mono's own link to the real folder name. Any other link stays as written.
export function currentName(file) {
  if (typeof file !== 'string' || !file.includes('.mono')) return file;
  const parts = file.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const pair = isMonoHomeName(parts[i]) ? PAIRS[0]
      : PAIRS[1].includes(parts[i]) && PRODUCT_PARENTS.includes(parts[i - 1]) && isMonoHomeName(parts[i - 2]) ? PAIRS[1] : null;
    if (!pair) continue;
    const at = name => [...parts.slice(0, i), name].join(path.sep), other = pair.find(name => name !== parts[i]);
    if (linksTo(at(parts[i]), at(other))) parts[i] = other;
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

// The same for every path inside a saved record. Records keep the names they were written with, so compare copies.
export function currentNames(value) {
  if (Array.isArray(value)) return value.map(currentNames);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, currentNames(item)]));
  return currentName(value);
}
export const samePath = (a, b) => currentName(a) === currentName(b);
export const sameRecord = (a, b) => isDeepStrictEqual(currentNames(a ?? null), currentNames(b ?? null));

// Lets a machine with the old folder open it as ~/.mono too. Mono works without the link, so a failure is not an error.
export function linkShortName(home) {
  const [name, old] = PAIRS[0].map(item => path.join(home, item));
  try {
    if (fs.lstatSync(old).isDirectory() && !fs.lstatSync(name, { throwIfNoEntry: false })) fs.symlinkSync(PAIRS[0][1], name);
  } catch { /* the old name keeps working */ }
}

// The same rule for a shell on another machine: sets $mono and $installer, creates nothing, works under `set -eu`.
export const monoHomeShell = `mono="$HOME/.mono" old="$HOME/.mono-agent-workflow"
if [ ! -d "$mono/orchestrator" ] || [ -L "$mono" ] || [ -L "$mono/orchestrator" ]; then
  if [ -e "$old" ] || [ -L "$old" ]; then
    case "$(readlink "$old" || :)" in .mono|"$mono") ;; *) mono="$old" ;; esac
  fi
fi
installer="$mono/orchestrator/mono" old="$mono/orchestrator/mono-agent-workflow"
if [ -e "$old" ] || [ -L "$old" ]; then
  case "$(readlink "$old" || :)" in mono|"$installer") ;; *) installer="$old" ;; esac
fi`;

// `node scripts/mono-home.mjs` prints the Mono folder of this machine, with `installer` the installer folder in it.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  console.log((process.argv[2] === 'installer' ? installerFolder : monoHome)(fs.realpathSync(os.homedir())));
}
