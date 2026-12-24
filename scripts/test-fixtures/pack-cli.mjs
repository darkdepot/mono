// Response handler for fake claude/codex binaries in scripts/pack-install.test.mjs.
// Invoked either in-process via cli-worker.mjs (Perl Unix-socket client) or standalone via Node.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cloneTree } from './clone-tree.mjs';

export function packReply(meta, args) {
  const { tmp, cwd, tool, ppid, claudeConfigDir, home, codexHome } = meta;
  const out = [];
  const err = [];
  const finish = status => ({ status, out: out.join(''), err: err.join('') });
  const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
  const write = (p, v) => {
    fs.mkdirSync(path.dirname(p), { recursive: true, verbatimSymlinks: true });
    fs.writeFileSync(p, JSON.stringify(v));
  };
  const profile = tool === 'claude' ? claudeConfigDir || path.join(home, '.claude') : codexHome;
  const releases = read(path.join(tmp, 'releases.json'));
  const fault = read(path.join(tmp, 'fault.json'));
  fs.appendFileSync(path.join(tmp, 'calls.jsonl'), JSON.stringify({ tool, args, profile }) + '\n');
  const installed = () => read(path.join(profile, 'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath;
  if (args[0] === '-p' && tool === 'claude') {
    const folder = fault.skill && installed().endsWith('1.1.0') ? 'wrong' : installed();
    out.push(JSON.stringify({ type: 'system', subtype: 'init', plugins: [{ name: 'mono', path: folder, source: 'mono@mono-marketplace' }], skills: ['mono:ship'] }) + '\n');
    out.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }) + '\n');
    return finish(0);
  }
  if (args[0] !== 'plugin') return finish(11);
  if (tool === 'claude') {
    if (args[1] === 'marketplace' && args[2] === 'add') {
      const sf = path.join(profile, 'settings.json');
      const prev = fs.existsSync(sf) ? read(sf) : {};
      write(sf, { ...prev, extraKnownMarketplaces: { ...prev.extraKnownMarketplaces, 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' } } } });
      write(path.join(profile, 'plugins/known_marketplaces.json'), {
        'mono-marketplace': {
          source: { source: 'github', repo: 'darkdepot/mono' },
          ...(fault.claudeMetadata ? { installLocation: path.join(profile, 'plugins/marketplaces/mono-marketplace'), lastUpdated: '2026-12-21T04:00:00.000Z' } : {}),
        },
      });
      return finish(0);
    }
    const settings = read(path.join(profile, 'settings.json'));
    const known = read(path.join(profile, 'plugins/known_marketplaces.json'));
    const a = settings.extraKnownMarketplaces['mono-marketplace'].source.ref;
    const b = known['mono-marketplace'].source.ref;
    if (a !== b || (fault.catalog && a === 'v1.1.0')) {
      err.push("source doesn't match its extraKnownMarketplaces entry\n");
      return finish(1);
    }
    if (args[1] === 'list') { out.push('{}\n'); return finish(0); }
    if (args[1] === 'marketplace') {
      if (fault.marketplaceUpdate && a === fault.marketplaceUpdate && (!fault.marketplaceProfile || profile === fault.marketplaceProfile)) return finish(16);
      return finish(0);
    }
    if (!['update', 'install'].includes(args[1])) return finish(12);
    if (fault.installUser && args[1] === 'install' && (!fault.installProfile || profile === fault.installProfile)) return finish(21);
    const priorPlugins = fs.existsSync(path.join(profile, 'plugins/installed_plugins.json'))
      ? read(path.join(profile, 'plugins/installed_plugins.json')).plugins : {};
    if (args[1] === 'update' && !(priorPlugins['mono@mono-marketplace'] || []).some(row => !row.projectPath)) return finish(18);
    const r = releases[a];
    const dest = path.join(profile, 'plugins/cache/mono-marketplace/mono', r.version);
    if (args.includes('--scope') && args.at(-1) === 'project') {
      const rows = priorPlugins['mono@mono-marketplace'];
      const project = rows.find(row => row.projectPath === cwd);
      if (!project) return finish(20);
      if (!fault.ignoreProject) Object.assign(project, { version: r.version, installPath: dest, gitCommitSha: r.sha });
      write(path.join(profile, 'plugins/installed_plugins.json'), { version: 2, plugins: priorPlugins });
      return finish(0);
    }
    if (args[1] === 'update' && (priorPlugins['mono@mono-marketplace'] || []).some(row => !row.projectPath && row.version === r.version)) {
      out.push('Already at version ' + r.version + '\n');
      return finish(0);
    }
    if (fault.revokeScript && !fs.existsSync(path.join(tmp, 'revocation-started'))) {
      const child = spawn(process.execPath, [fault.revokeScript], { stdio: 'ignore' });
      child.unref();
      const until = Date.now() + 60_000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(path.join(tmp, 'revocation-started')) && Date.now() < until) Atomics.wait(wait, 0, 0, 10);
      Atomics.wait(wait, 0, 0, 200);
      write(path.join(tmp, 'replacement-observed.json'), {
        started: fs.existsSync(path.join(tmp, 'revocation-started')),
        settled: fs.existsSync(path.join(tmp, 'revocation-result.json')),
        settingsLocked: fs.existsSync(fault.settingsLock),
      });
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true, verbatimSymlinks: true });
    cloneTree(r.folder, dest);
    if (fault.tree && a === 'v1.1.0' && profile.endsWith('.claude-second')) fs.writeFileSync(path.join(dest, 'VERSION'), 'broken');
    const old = fs.existsSync(path.join(profile, 'plugins/installed_plugins.json'))
      ? read(path.join(profile, 'plugins/installed_plugins.json')).plugins : {};
    write(path.join(profile, 'plugins/installed_plugins.json'), {
      version: 2,
      plugins: {
        ...old,
        'mono@mono-marketplace': [
          { scope: 'user', installPath: dest, version: r.version, gitCommitSha: fault.commit && a === 'v1.1.0' ? '0'.repeat(40) : r.sha },
          ...(old['mono@mono-marketplace'] || []).filter(row => row.projectPath),
        ],
        ...(fault.local ? { 'mono@mono-dev': [{ installPath: '/local/mono', projectPath: '/product' }] } : {}),
      },
    });
    if (fault.crash) {
      write(path.join(tmp, 'fault.json'), {});
      process.kill(Number(ppid), 'SIGKILL');
    }
    if (fault.replace && a === 'v1.1.0') return finish(17);
    return finish(0);
  }
  // Mono only asks codex to remove the old plugin, and no fixture here has one.
  return finish(13);
}
