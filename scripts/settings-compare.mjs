#!/usr/bin/env node
// MONO-545 (U15): compares the effective settings two pack versions give the same product files: models and efforts
// of every role on both hosts (with fingerprints and required pairings), delivery timings, tester, review bots,
// landing and rule dates. Product files are read only; their paths are arguments, nothing is copied into the pack.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { extractReleaseTree } from './pack-tree.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTS = ['claude-code', 'codex'];
const SECTIONS = ['models', 'efforts', 'pairings', 'delivery', 'tester', 'reviewBots', 'landing', 'rules'];

const attempt = compute => { try { return compute(); } catch (error) { return { error: error.message }; } };
const load = async (pack, name) => fs.existsSync(path.join(pack, 'scripts', name)) ? import(pathToFileURL(path.join(pack, 'scripts', name)).href) : {};

// What one pack version makes of one product file. A pack with the settings reader sees the file as its stages do:
// with the sibling choices file and aliases resolved (none of the products has either today); an older pack sees
// the raw file. Then both run the same exports, so a choice or an alias shows up as a difference.
export async function effectiveSummary(pack, raw, file = null) {
  const settings = await load(pack, 'settings.mjs');
  const config = settings.readSettings && settings.resolveAliases ? settings.resolveAliases(settings.readSettings({ config: raw, file, packRoot: pack,
    choices: file ? undefined : null }).merged, pack).config : raw;
  const runtime = await load(pack, 'runtime.mjs'), idea = await load(pack, 'idea-gate.mjs');
  const recipe = await load(pack, 'qa-recipe.mjs'), gate = await load(pack, 'qa-gate.mjs');
  const models = {}, efforts = {}, pairings = {};
  for (const host of HOSTS) {
    models[host] = {}; efforts[host] = {};
    const defaults = runtime.roleDefaults(pack, host);
    for (const role of Object.keys(defaults)) {
      const route = attempt(() => runtime.resolveRole(role, config, { packRoot: pack, host }));
      if (route.error) { models[host][role] = route; efforts[host][role] = route; continue; }
      const { effort, effortByRisk, fingerprint: merged, ...rest } = route;
      // The fingerprint binds the main file as launches pin it (U9: configDigest is the main file's), not the overlay.
      const { fingerprint: ignored, ...bare } = route;
      const fingerprint = config === raw ? merged : runtime.digest({ route: bare, configDigest: runtime.digest(raw) });
      models[host][role] = { ...rest, fingerprint };
      efforts[host][role] = effortByRisk ?? effort;
    }
    pairings[host] = Object.fromEntries(['autoreview', 'code-review'].map(reviewerRole =>
      [reviewerRole, attempt(() => runtime.requiredPairings(config, { packRoot: pack, host, reviewerRole }))]));
  }
  const source = recipe.qaRecipeSource ?? gate.qaRecipeSource;
  return {
    models, efforts, pairings,
    delivery: attempt(() => runtime.deliveryConfig(config)),
    tester: {
      valid: attempt(() => { if (config.qa !== undefined) recipe.validateQaConfig(config.qa, config); return true; }),
      recipe: attempt(() => source(config)),
      recipeDigest: attempt(() => gate.qaRecipeDigest(config)),
      beforeMerge: config.qa?.beforeMerge !== false,
      // MONO-532 (R9), MONO-1135: what the merge gate of that pack does for the product. A pack before the tester
      // default has no testerMode; MONO-1135 gates only risky tasks before merge and checks ordinary ones at release.
      merge: attempt(() => {
        if (!gate.testerMode) return !source(config) ? 'not-connected' : config.qa?.beforeMerge === false ? 'on-request' : 'gate';
        const mode = gate.testerMode(config);
        return gate.TESTER_LINES?.release && ['release', 'no-risk'].includes(mode) ? 'risky-only' : mode;
      }),
    },
    reviewBots: attempt(() => runtime.shipBotChecks(config)),
    landing: attempt(() => runtime.validateLanding(config)),
    rules: {
      ideaSince: config.ideaGate?.since ?? idea.IDEA_GATE_DEFAULT_SINCE,
      researchSince: config.researchGate?.since === undefined ? idea.RESEARCH_GATE_DEFAULT_SINCE : config.researchGate.since,
    },
  };
}

function fileIdentity(file) {
  const bytes = fs.readFileSync(file);
  let commit = null;
  try { commit = execFileSync('git', ['-C', path.dirname(file), 'log', '-1', '--format=%H', '--', path.basename(file)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch {}
  return { file, commit, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

export async function compareFiles({ oldPack, newPack = OWN_ROOT, files }) {
  const rows = [];
  for (const file of files) {
    const identity = fileIdentity(file), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const before = await effectiveSummary(oldPack, config, file), after = await effectiveSummary(newPack, config, file);
    const sections = Object.fromEntries(SECTIONS.map(name => [name, JSON.stringify(before[name]) === JSON.stringify(after[name])]));
    rows.push({ ...identity, sections, same: Object.values(sections).every(Boolean), ...(Object.values(sections).every(Boolean) ? {} :
      { differences: Object.fromEntries(SECTIONS.filter(name => !sections[name]).map(name => [name, { old: before[name], new: after[name] }])) }) });
  }
  return rows;
}

export function extractRef(ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-old-'));
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-tar-'));
  try { extractReleaseTree(OWN_ROOT, ref, dir, path.join(archiveDir, 'release.tar')); }
  catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
  finally { fs.rmSync(archiveDir, { recursive: true, force: true }); }
  return dir;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2), options = { files: [] };
  try {
    while (argv.length) {
      const arg = argv.shift();
      if (['--old', '--new', '--old-ref'].includes(arg)) { if (!argv[0]) throw new Error(`${arg} needs a value`); options[arg.slice(2)] = argv.shift(); }
      else if (arg === '--json') options.json = true;
      else if (arg === '--help') { options.help = true; }
      else options.files.push(path.resolve(arg));
    }
    if (options.old && options['old-ref']) throw new Error('use --old or --old-ref, not both');
    if (options.help || (!options.old && !options['old-ref']) || !options.files.length) {
      console.log('Usage: settings-compare.mjs (--old PACK_DIR | --old-ref TAG) [--new PACK_DIR] [--json] CONFIG_FILE...');
      process.exitCode = options.help ? 0 : 2;
    } else {
      const extracted = options['old-ref'] ? extractRef(options['old-ref']) : null;
      let rows;
      try { rows = await compareFiles({ oldPack: extracted ?? path.resolve(options.old), newPack: options.new ? path.resolve(options.new) : OWN_ROOT, files: options.files }); }
      finally { if (extracted) fs.rmSync(extracted, { recursive: true, force: true }); }
      if (options.json) console.log(JSON.stringify(rows, null, 2));
      else {
        console.log(['file', 'commit', 'sha256', ...SECTIONS].join(' | '));
        for (const row of rows) console.log([row.file, row.commit ?? 'not in git', row.sha256, ...SECTIONS.map(name => row.sections[name] ? 'same' : 'DIFF')].join(' | '));
        for (const row of rows.filter(row => !row.same)) console.log(`\n${row.file}\n${JSON.stringify(row.differences, null, 2)}`);
      }
      process.exitCode = rows.every(row => row.same) ? 0 : 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
