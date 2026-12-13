// Preamble for the immutable copy in hooks/<fingerprint>/. The original
// Agent|Task allowlist follows it and runs separately for those two tools.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.argv[2] === '--workbench') {
  const name = process.argv[3];
  try {
    const pointer = resolve(import.meta.dirname, '../../workbench/ready.json');
    const ready = JSON.parse(readFileSync(pointer, 'utf8'));
    const profile = process.env.CLAUDE_CONFIG_DIR && resolve(process.env.CLAUDE_CONFIG_DIR) ===
      resolve(homedir(), '.claude-depot') ? 'claude-depot' : 'claude';
    const packRoot = ready.packRoots ? ready.packRoots[profile] : ready.packRoot;
    const module = resolve(packRoot, 'scripts/workbench.mjs');
    const hash = createHash('sha256').update(readFileSync(module)).digest('hex');
    if (hash !== 'WORKBENCH_MODULE_SHA256') throw new Error();
    const { guard } = await import(pathToFileURL(module));
    await guard(name, JSON.parse(readFileSync(0, 'utf8')));
  } catch (error) {
    console.error(error.message?.startsWith('Workbench, ') ? error.message :
      `Workbench, ${name}: защита недоступна. Восстановите установку и откройте новый чат.`);
    process.exit(2);
  }
  process.exit(0);
}
