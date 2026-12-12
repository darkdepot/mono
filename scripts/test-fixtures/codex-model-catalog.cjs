const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A silent fallback is a successful live command with bundled rows.
// Only a real refresh replaces the cache in the CLI's own profile.
module.exports = function emitCatalog(args, spec) {
  if (args[0] !== 'debug' || args[1] !== 'models') return false;
  const bundled = args[2] === '--bundled';
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || os.homedir(), '.codex');
  const cache = path.join(home, 'models_cache.json');
  if (!bundled && spec.offline) {
    try {
      const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
      console.log(JSON.stringify({ models: cached.models }));
      return true;
    } catch {}
  }
  const response = bundled || spec.offline ? spec.bundled : spec.live;
  if (!response) process.exit(2);
  if (!bundled && spec.cache !== undefined) {
    fs.mkdirSync(home, { recursive: true });
    const content = typeof spec.cache === 'string' ? spec.cache : JSON.stringify({
      fetched_at: '2026-12-11T20:00:00Z', etag: 'fixture', client_version: '0.177.1',
      identity: 'fixture', models: spec.cache.models,
    });
    fs.writeFileSync(cache, content);
  }
  console.log(JSON.stringify(response));
  return true;
};
