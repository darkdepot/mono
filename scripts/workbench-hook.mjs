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
    const config = realpathSync(dir);
    const profile = basename(config).slice(1);
    const { packRoots } = JSON.parse(readFileSync(pointer, 'utf8'));
    const packRoot = packRoots[profile];
    if (!packRoot || config !== resolve(home, '.' + profile) || !lstatSync(dir).isDirectory())
      throw new Error('Workbench, ' + name + ': профиль не подготовлен. Повторите установку Mono и откройте новый чат.');
    verifyPair(packRoot, name);
    const module = resolve(packRoot, 'scripts/workbench.mjs');
    const hash = createHash('sha256').update(readFileSync(module)).digest('hex');
    if (hash !== 'WORKBENCH_MODULE_SHA256') throw new Error();
    const { guard } = await import(pathToFileURL(module));
    await guard(name, JSON.parse(readFileSync(0, 'utf8')), pointer);
  } catch (error) {
    console.error(error.message?.startsWith('Workbench, ') ? error.message :
      `Workbench, ${name}: защита недоступна. Восстановите установку и откройте новый чат.`);
    process.exit(2);
  }
  process.exit(0);
}
