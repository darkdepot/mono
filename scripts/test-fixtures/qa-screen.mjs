import fs from 'node:fs';
import path from 'node:path';
import { designArtifactFingerprint } from '../design-artifacts.mjs';

const image = '01-settings-default.png';
const json = image.replace(/\.png$/, '.json');
const write = (file, value) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));

export function screenDesignFixture(snapshot, issue, { legacy = false, tool = 'wonder' } = {}) {
  const dir = path.join(snapshot, 'design');
  fs.mkdirSync(dir, { recursive: true });
  const approved = {
    screen: 'Settings', state: 'default', snapshot_png: image,
    source: { page: 'Settings', artboard_id: 'settings' },
    layout: { direction: 'column', padding: 'space/4' },
    children: [
      { order: 1, kind: 'text', text: 'Account settings' },
      { order: 2, kind: 'instance', component: 'Button', props: { label: 'Save changes', tone: 'brand (= primary)' },
        layout: { padding_inline: '16px' } },
    ],
    tokens: { 'space/4': '16px' },
  };
  if (['paper', 'page'].includes(tool)) approved.children[1] = { order: 2, kind: 'text', text: 'Save changes' };
  if (!legacy) write(path.join(dir, json), approved);
  write(path.join(dir, image), 'approved screenshot fixture');
  const files = fs.readdirSync(dir).sort();
  const images = designArtifactFingerprint(dir, files), manifest = path.join(snapshot, 'design.json');
  write(manifest, { issue, recordId: 'design-record', images, directory: 'design', tool, files });
  return {
    manifest, images, approved,
    capture(root, head, change = () => {}, differences = []) {
      const evidence = path.join(root, 'qa', issue, head);
      fs.mkdirSync(evidence, { recursive: true });
      const screenshot = path.join(evidence, 'build.png'), composition = path.join(evidence, 'build.json');
      const actual = structuredClone(approved);
      if (!['paper', 'page'].includes(tool)) actual.children[1].props.tone = 'primary';
      change(actual);
      write(screenshot, 'build screenshot fixture');
      if (!legacy) write(composition, actual);
      return { head, images, screens: [{ image, screen: approved.screen, state: approved.state, screenshot,
        ...(!legacy ? { composition } : {}), environment: { platform: 'browser', engine: 'Chromium', theme: 'light',
          fonts: ['Inter'], frozenTime: '2026-12-05T12:00:00Z', width: 375, height: 812 },
        differences }] };
    },
  };
}
