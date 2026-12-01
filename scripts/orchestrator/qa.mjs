#!/usr/bin/env node
import { readJson, isMain } from '../runtime.mjs';
import path from 'node:path';
import { commandFlags, allowedFlags, sha256File } from './command-state.mjs';
import { qaRecipeSource, qaDeliveryState, qaRecipeDigest, requireQaPassed } from '../qa-gate.mjs';
import { validateShipCertificate } from '../ship-certificate.mjs';
import { writeScreenCheck } from '../review-rounds.mjs';

// Read-only deploy preparation; the caller supplies the freshly read PR head.
export function prepareQa({ root, config, issue, head, shipReport }) {
  if (!qaRecipeSource(config)) return qaDeliveryState({ config });
  const report = readJson(shipReport);
  if (report.issue !== issue || report.head !== head) throw new Error('QA: current issue/PR head differs from ship');
  validateShipCertificate(report);
  return requireQaPassed({ root, config, issue, head, shipCertificate: report.certificate });
}

// MONO-481: the host records its screen check of one committed head for an attempt pinned with screenCheck.
export function recordScreenCheck({ pins, head, outcome, report }) {
  const file = path.resolve(pins), launch = readJson(file);
  if (launch.screenCheck !== true) throw new Error('screen check: the attempt is not pinned with screenCheck');
  return writeScreenCheck(head, outcome, report, { file, digest: sha256File(file) });
}

if (isMain(import.meta.url)) {
  try {
    const [command, ...argv] = process.argv.slice(2), args = commandFlags(argv);
    const usage = 'Usage: qa.mjs prepare --config <file> [--root <root> --issue <KEY> --head <SHA> --ship-report <file>] | digest --config <file>' +
      ' | screen-check --pins <dispatch/KEY-aN/pins.json> --head <SHA> --outcome passed|mismatches --report <link>';
    if (command === 'digest') {
      allowedFlags(args, ['config']);
      if (!args.config) throw new Error(`${usage}\nmissing --config`);
      console.log(JSON.stringify({ recipeDigest: qaRecipeDigest(readJson(args.config)) }));
    } else if (command === 'screen-check') {
      allowedFlags(args, ['pins', 'head', 'outcome', 'report']);
      for (const key of ['pins', 'head', 'outcome', 'report']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify({ file: recordScreenCheck(args) }));
    } else {
      if (command !== 'prepare') throw new Error(usage);
      allowedFlags(args, ['root', 'config', 'issue', 'head', 'ship-report']);
      if (!args.config) throw new Error(`${usage}\nmissing --config`);
      let config;
      try { config = readJson(args.config); }
      catch (error) {
        if (error.code === 'ENOENT') throw new Error(`QA: config file not found: ${args.config}`);
        throw error;
      }
      if (qaRecipeSource(config)) for (const key of ['root', 'issue', 'head', 'ship-report'])
        if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const qa = prepareQa({ ...args, config, shipReport: args['ship-report'] });
      console.log(JSON.stringify(qa));
    }
  } catch (error) {
    // MONO-520 (U7): a refusal prints the gate state with its four lists before the reason.
    if (error.qa) console.log(JSON.stringify(error.qa));
    console.error(error.message); process.exitCode = 1;
  }
}
