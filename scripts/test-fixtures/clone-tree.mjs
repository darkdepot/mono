// Copies a directory tree for test fixtures as an APFS clone where possible.
//
// On macOS, Node's fs.cpSync and fs.copyFileSync (even with COPYFILE_FICLONE)
// write every byte again. `cp -c` asks APFS for clonefile(2): the copy shares
// the source blocks until one side changes, so a 5 MB pack copy costs almost no
// disk writes. Elsewhere, or if cloning is refused, fall back to fs.cpSync.
// Same merge semantics as fs.cpSync(src, dest, { recursive: true,
// verbatimSymlinks: true }): dest is created when missing, merged otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

let cloneWorks = process.platform === 'darwin' && fs.existsSync('/bin/cp');

// `skip` names top-level entries of src to leave out (for example '.git').
export function cloneTree(src, dest, { skip = [] } = {}) {
  src = String(src instanceof URL ? src.pathname : src); dest = String(dest);
  if (skip.length) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) if (!skip.includes(name)) cloneEntry(path.join(src, name), path.join(dest, name));
    return;
  }
  cloneEntry(src, dest);
}

function cloneEntry(src, dest) {
  const dir = fs.lstatSync(src).isDirectory();
  if (cloneWorks) {
    const run = spawnSync('/bin/cp', ['-c', '-R', ...(dir ? [src + '/.', dest] : [src, dest])], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (run.status === 0) return;
    // A volume without clone support (not APFS) or a sandbox without /bin/cp.
    cloneWorks = false;
  }
  fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
}
