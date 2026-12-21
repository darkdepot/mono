import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicFixtureJson as atomicJson } from './shard.mjs';

// Transport older tests to the post-install gate so they can keep exercising
// certificate, progress and build behavior with their existing synthetic reports.
export function pinLegacyQaFixtureReports(root) {
  if (!root || !fs.existsSync(path.join(root, 'qa'))) return;
  const passes = {};
  const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  for (const name of fs.globSync('qa/*/*/*-report.json', { cwd: root })) {
    const match = /^qa\/([A-Z][A-Z0-9]*-\d+)\/([a-f0-9]{40})\/(task|project)-report\.json$/.exec(name);
    if (!match) continue;
    try {
      const bytes = fs.readFileSync(path.join(root, name)), report = JSON.parse(bytes);
      if (typeof report.certificate === 'string') passes[match.slice(1).join('/')] = {
        report: sha256(bytes), certificate: sha256(report.certificate),
      };
    } catch { /* Cases without a readable report do not get a fixture pair. */ }
  }
  if (Object.keys(passes).length) atomicJson(path.join(root, 'qa/legacy-publications.json'), { version: 1, passes });
}
