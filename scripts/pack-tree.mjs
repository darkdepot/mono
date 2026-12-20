import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Only a previous full install can supply a hit. Include the expected
// Git hash and the OS change time, so restoring mtime cannot restore proof.
// Symlinks, multiply linked files and coarse timestamps always use bytes.
function stamp(stat, hash) {
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ctimeNs || stat.ctimeNs % 1000000n === 0n) return null;
  return [hash, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function verifyTree(folder, expected, kind, settingsLock, { capture, verified } = {}) {
  const precise = capture || verified;
  const seen = new Set(), errors = [];
  function walk(dir, prefix = '') {
    for (const name of fs.readdirSync(dir)) {
      const file = prefix + name, absolute = path.join(dir, name), stat = fs.lstatSync(absolute, precise ? { bigint: true } : undefined), wanted = expected.tree.get(file);
      if (kind === 'git' && !wanted && !prefix && name === '.git' && (stat.isFile() || stat.isDirectory())) continue;
      if (kind === 'git' && !wanted && absolute === settingsLock && stat.isFile()) continue;
      if (!wanted && !prefix && (((kind === 'codex' || kind === 'agy') && name === '.git' || kind === 'claude' && name === '.in_use') && stat.isDirectory() ||
          (kind === 'codex' && name === '.codex-marketplace-install.json' ||
            kind === 'agy' && (name === 'plugin.json' || name === '.mono-agy-install.json')) && stat.isFile())) continue;
      seen.add(file);
      const mode = stat.isSymbolicLink() ? '120000' : stat.isDirectory() ? '040000' : stat.isFile() ? Number(stat.mode) & 0o100 ? '100755' : '100644' : 'unsupported';
      if (!wanted || mode !== wanted.mode) errors.push(`${file}: type/mode or extra object`);
      if (mode === '040000') walk(absolute, file + '/');
      else if (wanted && ['100644', '100755', '120000'].includes(mode)) {
        const proof = precise && stamp(stat, wanted.hash);
        if (proof && !capture && verified[file] === proof) continue;
        const bytes = mode === '120000' ? Buffer.from(fs.readlinkSync(absolute)) : fs.readFileSync(absolute);
        const hash = crypto.createHash(expected.algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (hash !== wanted.hash) errors.push(`${file}: content differs`);
        else if (capture && proof) {
          if (stamp(fs.lstatSync(absolute, { bigint: true }), hash) !== proof) errors.push(`${file}: changed during verification`);
          else capture[file] = proof;
        }
      }
    }
  }
  walk(folder);
  for (const file of expected.tree.keys()) if (!seen.has(file)) errors.push(`${file}: missing`);
  if (errors.length) throw new Error(`tree differs at ${folder}: ${errors.join('; ')}`);
}
