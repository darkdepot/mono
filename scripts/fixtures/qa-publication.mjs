#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, isMain } from '../runtime.mjs';
import { QA_HEAD, QA_KEY, qaPassFolder } from '../qa-publication.mjs';
import { openQaPass, publishPassFile, recordStep, settlePass } from '../qa-progress.mjs';

// CI has no ffmpeg or ffprobe: tests that confirm a fixture video use stand-ins, also in the processes they start.
export const HOST_PATH = process.env.PATH;
if (!isMain(import.meta.url)) process.env.PATH = path.join(import.meta.dirname, '../test-fixtures/video-bin') + path.delimiter + HOST_PATH;

export function writeQaFixtureInputs({ root, issue, head, base, kind = 'behavior', mode = 'ship', kinded = kind === 'behavior' }) {
  const dir = qaPassFolder(root, issue, head);
  const config = { projectName: 'QA Publication Fixture', qa: { mode: 'terminal', install: [], start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'copy SHA' },
    data: { source: 'synthetic', description: 'local fixture' }, forbiddenActions: ['external writes'] } };
  const item = { id: 'C1', source: 'task', expectation: kind === 'behavior' ? 'The fixture command prints ready' : 'Comments only',
    ...(kinded ? { kind: 'action', artboard: 'terminal', mode: 'default' } : {}) };
  const shipCertificate = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`;
  const scope = 'task';
  const expected = { issue, head, base, scope, mode, kind, recipeSource: 'config', evidenceRoot: dir,
    expectedItems: [item], taskCriteria: ['C1'], shipCertificate, ...(mode === 'main-final' ? { polish: true, screenNoiseOnly: true } : {}) };
  const mainVideo = path.join(dir, 'fixture.mp4');
  const configFile = path.join(root, 'fixture-config.json'), shipReport = path.join(root, 'fixture-ship.json');
  atomicJson(configFile, config);
  atomicJson(shipReport, { issue, head, certificate: shipCertificate });
  const input = { root, issue, head, scope, config };
  publishPassFile({ ...input, part: 'expected', value: expected });
  atomicJson(path.join(root, 'qa/state.json'), { tasks: { [issue]: { head, project: null, ...(mode === 'main-final' ? { polish: true } : {}) } } });
  const workersFile = path.join(root, 'workers.json');
  let workers = {};
  try { workers = JSON.parse(fs.readFileSync(workersFile, 'utf8')); } catch {}
  if (!workers || typeof workers !== 'object' || Array.isArray(workers)) workers = {};
  if (!workers[issue]) { workers[issue] = { issue, risk: 'risky' }; atomicJson(workersFile, workers); }
  return { ...input, expected, dir, mainVideo, configFile, shipReport, shipCertificate, item };
}

export function writeFixtureVideo(file, output = 'ready') {
  fs.writeFileSync(file, [
    JSON.stringify({ version: 2, width: 80, height: 24, title: 'Mono publication fixture' }),
    JSON.stringify([0.1, 'o', output + '\r\n']),
    JSON.stringify([0.2, 'x', '0']), '',
  ].join('\n'));
}

// Stand-ins for agg and ffmpeg: CI has neither. Each logs its arguments and copies the input to the output.
export function writeVideoTools(dir, tools = ['agg', 'ffmpeg']) {
  fs.mkdirSync(dir, { recursive: true });
  for (const tool of tools) fs.writeFileSync(path.join(dir, tool), `#!${process.execPath}
    const fs = require('node:fs'), args = process.argv.slice(2);
    if (/^--?version$/.test(args[0]) || args.at(-1) === '-') process.exit(0);
    fs.appendFileSync(${JSON.stringify(path.join(dir, 'video-calls.jsonl'))}, JSON.stringify(['${tool}', ...args]) + '\\n');
    fs.copyFileSync('${tool}' === 'agg' ? args.at(-2) : args[args.indexOf('-i') + 1], args.at(-1));
  `, { mode: 0o700 });
  return dir;
}

export function fixtureReport(fixture, { verdict = 'passed', launch, progress } = {}) {
  const { issue, head, expected, item, mainVideo } = fixture;
  const certificate = { issue, head, base: expected.base, scope: 'task', kind: expected.kind, mode: expected.mode,
    recipeSource: 'config', verdict, gateEligible: true, ...(progress ? { pass: progress.pass } : {}),
    ...(expected.kind === 'no-behavior' ? { reason: 'Comments only' } : {
      items: [{ ...item, outcome: verdict, evidence: [mainVideo], ...(verdict === 'passed' ? {} : { reason: 'Synthetic outcome' }) }],
    }) };
  return { certificate: 'mono-qa certificate\n' + JSON.stringify(certificate, null, 2),
    summary: 'Fixture report with ```` characters and trailing space. ', ...(launch ? {
      launchId: launch.id, family: launch.family, mainVideo: launch.mainVideo,
    } : {}) };
}

if (isMain(import.meta.url)) {
  try {
    const [root, issue, head, base, verdict, extra] = process.argv.slice(2);
    if (!root || !path.isAbsolute(root) || !QA_KEY.test(issue ?? '') || !QA_HEAD.test(head ?? '') || !QA_HEAD.test(base ?? '')
      || !['passed', 'failed', 'manual'].includes(verdict) || extra || fs.readdirSync(root).length)
      throw new Error('usage: qa-publication.mjs <empty scratch root> <issue> <head> <base> passed|failed|manual');
    const fixture = writeQaFixtureInputs({ root, issue, head, base });
    const { configFile, shipReport, mainVideo, dir } = fixture;
    if (verdict === 'manual') console.log(JSON.stringify({ configFile, shipReport, mainVideo, dir }));
    else {
      const opened = openQaPass({ ...fixture, family: 'claude', model: 'fixture-model', effort: 'high', mainVideo });
      writeFixtureVideo(mainVideo, verdict === 'failed' ? 'unexpected output' : 'ready');
      recordStep({ ...fixture, pass: opened.progress.pass, item: fixture.item.id, result: verdict, evidence: [mainVideo] });
      const report = publishPassFile({ ...fixture, part: 'report',
        bytes: Buffer.from(JSON.stringify(fixtureReport(fixture, { ...opened, verdict }), null, 2) + '\n') });
      const settled = settlePass(fixture);
      if (settled.action !== 'closed') throw new Error(settled.reason);
      console.log(JSON.stringify({ configFile, shipReport, mainVideo, dir, launchId: opened.launch.id, pass: opened.progress.pass, report: report.file }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
