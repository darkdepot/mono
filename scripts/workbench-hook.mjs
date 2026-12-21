// Preamble for the immutable copy in hooks/<fingerprint>/. The original
// Agent|Task allowlist follows it and runs separately for those two tools.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.argv[2] === '--workbench') {
  const name = process.argv[3];
  try {
    const pointer = resolve(import.meta.dirname, '../../workbench/ready.json');
    const missing = 'MISSING_READY';
    if (missing && !lstatSync(pointer, { throwIfNoEntry: false })) throw new Error('Workbench, ' + name + ': ' + missing);
    const home = realpathSync(homedir());
    const dir = resolve(process.env.CLAUDE_CONFIG_DIR || resolve(home, '.claude'));
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('Workbench, ' + name + ': профиль не подготовлен. Повторите установку Mono и откройте новый чат.');
    const config = realpathSync(dir);
    const { packRoots, profileDirs } = JSON.parse(readFileSync(pointer, 'utf8'));
    const customMatches = profileDirs && typeof profileDirs === 'object' && !Array.isArray(profileDirs)
      ? Object.entries(profileDirs).filter(([, saved]) => saved === config).map(([key]) => key) : [];
    const base = basename(config);
    const isStandard = /^\.claude(?:-[^/\0\r\n]+)?$/u.test(base) && config === resolve(home, base);
    const custom = customMatches.length === 1 && !isStandard ? customMatches[0] : null;
    const standard = customMatches.length === 0 && isStandard ? base.slice(1) : null;
    const profile = custom || standard;
    const packRoot = profile && profile !== 'antigravity' && Object.hasOwn(packRoots ?? {}, profile) ? packRoots[profile] : null;
    if (!packRoot)
      throw new Error('Workbench, ' + name + ': профиль не подготовлен. Повторите установку Mono и откройте новый чат.');
    verifyPair(packRoot, name);
    const module = resolve(packRoot, 'scripts/workbench.mjs');
    const hash = createHash('sha256').update(readFileSync(module)).digest('hex');
    if (hash !== 'WORKBENCH_MODULE_SHA256') throw new Error();
    const { guard } = await import(pathToFileURL(module));
    await guard(name, JSON.parse(readFileSync(0, 'utf8')), pointer);
  } catch (error) {
    console.error(error.message?.startsWith('Workbench, ') ? error.message :
      `Workbench, ${name}: защита недоступна. Восстановите установку и повторите проверку.`);
    process.exit(2);
  }
  process.exit(0);
}
