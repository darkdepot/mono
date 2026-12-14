import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function fixtureProduct(productRoot, product, index = 0, teamName = 'Cloud House', teamKey = 'Q') {
  const repository = 'sample-' + index + '/app';
  const git = (...args) => execFileSync('git', ['-C', productRoot, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(productRoot, { recursive: true });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'anchor ' + index);
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  return { productRoot, product, repository, anchor: git('rev-parse', 'HEAD'), copies: [],
    teamName, teamKey, teamId: '00000000-0000-4000-a000-' + String(10 + index).padStart(12, '0'),
    workspace: 'test-space' + (index || ''), probe: { project: 'P-' + teamKey + '-23',
      projectId: '00000000-0000-4000-b000-' + String(1 + index).padStart(12, '0') } };
}

export const registryPath = root => path.join(root, 'workbench/products.json');
