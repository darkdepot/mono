import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function designArtifactNames(directory) {
  const names = fs.readdirSync(directory).filter(name => name.endsWith('.png') || name.endsWith('.json')).sort();
  const pngs = names.filter(name => name.endsWith('.png'));
  const hasComposition = names.length > pngs.length;
  const pattern = hasComposition
    ? /^[0-9]{2}-(?:[A-Za-z0-9]+-)+[A-Za-z0-9]+\.(?:png|json)$/
    : /^[0-9]{2}-[A-Za-z0-9-]+\.png$/;
  if (!pngs.length || names.some(name => !pattern.test(name) || !fs.lstatSync(path.join(directory, name)).isFile()))
    throw new Error('approved design files are missing or named incorrectly');
  if (hasComposition) {
    const files = new Set(names);
    if (pngs.some(name => !files.has(name.replace(/\.png$/, '.json'))))
      throw new Error('an approved PNG is missing its composition');
  }
  return names;
}

export function designArtifactFingerprint(directory, names) {
  return sha256(names.map(name => `${sha256(fs.readFileSync(path.join(directory, name)))}  ${name}\n`).join(''));
}
