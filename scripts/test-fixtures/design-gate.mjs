import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const legacyImages = '0e66fc587d5356f31cdfea5131276c0d91a3fb207004689e65920d7c964e5b73';

export function isolatedDesignGate(scratch, home) {
  const directory = path.join(scratch, 'scripts');
  fs.mkdirSync(directory, { recursive: true });
  const script = path.join(directory, 'idea-gate.mjs');
  fs.writeFileSync(script, fs.readFileSync(new URL('../idea-gate.mjs', import.meta.url), 'utf8')
    .replace("const DESIGN_HOME = path.join(os.homedir(), '.mono-agent-workflow', 'design');", `const DESIGN_HOME = ${JSON.stringify(home)};`));
  for (const name of ['runtime.mjs', 'settings.mjs', 'settings-defaults.json', 'deploy-config.mjs', 'qa-recipe.mjs', 'design-artifacts.mjs', 'linear-readback.mjs', 'linear-estimates.mjs', 'change-size.mjs'])
    fs.copyFileSync(new URL(`../${name}`, import.meta.url), path.join(directory, name));
  return script;
}

export function compositionFixture(approved, dump, {
  pngs = ['01-settings-default.png', '02-settings-empty.png'],
  compositions = pngs,
} = {}) {
  const directory = path.join(approved, legacyImages.slice(0, 12));
  const legacyPng = path.join(directory, '01-screen.png');
  for (const name of pngs) fs.copyFileSync(legacyPng, path.join(directory, name));
  fs.unlinkSync(legacyPng);
  for (const name of compositions) {
    const data = {
      screen: 'Settings',
      state: name.includes('-empty') ? 'empty' : 'default',
      snapshot_png: name,
      children: [{ order: 1, kind: 'instance', component: 'Button', props: { label: 'Save changes' } }],
      tokens: { 'space/4': '16px' },
      source: { page: 'Settings' },
    };
    fs.writeFileSync(path.join(directory, name.replace(/\.png$/, '.json')), JSON.stringify(data) + '\n');
  }
  // Same algorithm as the approval command, independent of the gate implementation.
  const images = execFileSync('/bin/sh', ['-c',
    'printf "%s\\n" *.png *.json | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256'],
  { cwd: directory, encoding: 'utf8' }).split(' ')[0];
  const version = path.join(approved, images.slice(0, 12));
  fs.renameSync(directory, version);
  const comments = path.join(dump, 'comments-1.json');
  fs.writeFileSync(comments, fs.readFileSync(comments, 'utf8').replace(legacyImages, images));
  return { images, version };
}
