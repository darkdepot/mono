import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function verifyTree(folder, expected, kind, settingsLock) {
  const seen = new Set(), errors = [];
  function walk(dir, prefix = '') {
    for (const name of fs.readdirSync(dir)) {
      const file = prefix + name, absolute = path.join(dir, name), stat = fs.lstatSync(absolute), wanted = expected.tree.get(file);
      if (kind === 'git' && !wanted && !prefix && name === '.git' && (stat.isFile() || stat.isDirectory())) continue;
      if (kind === 'git' && !wanted && absolute === settingsLock && stat.isFile()) continue;
      if (!wanted && !prefix && ((kind === 'codex' && name === '.git' || kind === 'claude' && name === '.in_use') && stat.isDirectory() ||
          kind === 'codex' && name === '.codex-marketplace-install.json' && stat.isFile())) continue;
      seen.add(file);
      const mode = stat.isSymbolicLink() ? '120000' : stat.isDirectory() ? '040000' : stat.isFile() ? stat.mode & 0o100 ? '100755' : '100644' : 'unsupported';
      if (!wanted || mode !== wanted.mode) errors.push(`${file}: type/mode or extra object`);
      if (mode === '040000') walk(absolute, file + '/');
      else if (wanted && ['100644', '100755', '120000'].includes(mode)) {
        const bytes = mode === '120000' ? Buffer.from(fs.readlinkSync(absolute)) : fs.readFileSync(absolute);
        const hash = crypto.createHash(expected.algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (hash !== wanted.hash) errors.push(`${file}: content differs`);
      }
    }
  }
  walk(folder);
  for (const file of expected.tree.keys()) if (!seen.has(file)) errors.push(`${file}: missing`);
  if (errors.length) throw new Error(`tree differs at ${folder}: ${errors.join('; ')}`);
}
