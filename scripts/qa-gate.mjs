import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateQaCertificate, qaLists } from './qa-certificate.mjs';
import { validateQaConfig } from './qa-recipe.mjs';
import { openPassReason } from './qa-progress.mjs';

const registry = fileURLToPath(new URL('../references/qa-recipes.md', import.meta.url));
const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const need = (ok, message) => { if (!ok) throw new Error(`QA: ${message}`); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function qaRecipeSource(config) {
  if (Object.hasOwn(config, 'qa')) { validateQaConfig(config.qa, config); return 'config'; }
  const name = config.projectName;
  return typeof name === 'string' && name.trim() && !/[\r\n<>]/.test(name)
    && fs.readFileSync(registry, 'utf8').split('\n').includes(`<!-- mono-qa product: ${name} -->`) ? 'registry' : null;
}

const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value !== null && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

// MONO-484: carried QA items are bound to the effective recipe, not only to its source category.
// Gate switches (beforeMerge, earlyStart, screenCheck) are not part of the recipe.
export function qaRecipeDigest(config) {
  const source = qaRecipeSource(config);
  if (!source) throw new Error('QA: no recipe to fingerprint');
  let recipe;
  if (source === 'config') {
    const { beforeMerge, earlyStart, screenCheck, ...rest } = config.qa;
    recipe = canonical(rest);
  } else {
    const lines = fs.readFileSync(registry, 'utf8').split('\n');
    const start = lines.indexOf(`<!-- mono-qa product: ${config.projectName} -->`);
    let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
    recipe = lines.slice(start, end === -1 ? undefined : end).join('\n');
  }
  return crypto.createHash('sha256').update(`${source}\n${recipe}`).digest('hex');
}

// This host-owned state is refreshed from Linear/GitHub before merge and install.
// Expectations are saved before QA; certificates cannot choose their own inputs.
export function qaDeliveryState({ root, config, issue, head, shipCertificate }) {
  let connected = false;
  // MONO-520 (U7): the four lists are read before the verdict and returned in every connected state.
  const lists = { passed: [], holding: [], polish: [], standGap: [], separate: [] };
  try {
    const recipeSource = qaRecipeSource(config);
    if (!recipeSource) return { state: 'not-connected', reason: 'тестировщик не подключён' };
    // The product turned the merge gate off: QA still runs on request and before a release.
    if (config.qa?.beforeMerge === false) return { state: 'not-connected', reason: 'тестировщик по запросу' };
    connected = true;
    const state = read(path.join(root, 'qa/state.json')), task = state.tasks?.[issue];
    need(task && task.head === head && sha(head), 'current task/head missing from host state');
    need(task.project === null || (typeof task.project === 'string' && task.project.trim()), 'task project must be explicit');
    let project, build, final;
    if (task.project !== null) {
      project = state.projects?.[task.project];
      need(Array.isArray(project?.issues) && project.issues.length > 0, 'current project issues required');
      need(project.issues.every(row => typeof row.issue === 'string' && row.issue.trim()
        && typeof row.statusType === 'string' && Array.isArray(row.labels)
        && row.labels.every(label => typeof label === 'string')), 'project issue status/labels required');
      need(new Set(project.issues.map(row => row.issue)).size === project.issues.length, 'duplicate project issue');
      const implementation = project.issues.filter(row => !row.labels.includes('Этап'));
      const current = implementation.find(row => row.issue === issue);
      need(current?.head === head, 'current project task/head mismatch');
      const eligible = implementation.filter(row => !['canceled', 'duplicate'].includes(row.statusType));
      need(eligible.some(row => row.issue === issue), 'current implementation is canceled or duplicate');
      need(eligible.every(row => row.mergedAt === null || (typeof row.mergedAt === 'string'
        && Number.isFinite(Date.parse(row.mergedAt)))), 'current project merge progress required');
      build = eligible.map(({ issue, head }) => ({ issue, head }));
      const unmerged = eligible.filter(row => row.mergedAt === null);
      const held = project.heldIssues ?? [];
      need(Array.isArray(held) && new Set(held).size === held.length && held.every(key => eligible.some(row => row.issue === key)), 'invalid held issues');
      if (unmerged.length === 1) final = unmerged[0].issue;
      else if (unmerged.length > 1) {
        need(!held.length || unmerged.every(row => held.includes(row.issue)), 'held chain conflicts with unmerged work');
        final = held.at(-1) ?? null;
      } else {
        const latest = Math.max(...eligible.map(row => Date.parse(row.mergedAt)));
        const last = eligible.filter(row => Date.parse(row.mergedAt) === latest);
        need(last.length === 1 || (!held.includes(issue) && !last.some(row => row.issue === issue)), 'latest project landing is ambiguous');
        final = last.length === 1 ? last[0].issue : null;
      }
      if (held.includes(issue) || final === issue) {
        need(typeof final === 'string', 'final issue required');
        need(eligible.every(row => sha(row.head) || (row.mergedAt === null && row.head == null)), 'project build head missing');
        const missingPr = eligible.find(row => row.head == null);
        if (missingPr) return { state: 'waiting', reason: `QA: waiting for PR of ${missingPr.issue}`, connected, lists };
        const target = implementation.find(row => row.issue === final);
        need(target && sha(target.head), 'final issue/head missing');
        need(state.tasks?.[final]?.head === target.head && state.tasks[final].project === task.project, 'final task state mismatch');
        final = target;
      } else final = null;
    }
    const check = (scope, target, overrides) => {
      const dir = path.join(root, 'qa', target.issue, target.head);
      // MONO-521 (U6): an open progress file holds the gate, even over an older report on this build.
      const open = openPassReason(root, target.issue, target.head, scope);
      if (open) throw Object.assign(new Error(`QA: ${open}`), { code: 'QA_PASS_OPEN' });
      const expected = { ...read(path.join(dir, `${scope}-expected.json`)), ...overrides,
        issue: target.issue, head: target.head, scope, mode: 'ship', recipeSource };
      // The saved fingerprint is verified against the live recipe, never replaced by it;
      // the certificate check then compares it with the prior pass.
      if (expected.recheck !== undefined || expected.recipeDigest !== undefined)
        need(expected.recipeDigest === qaRecipeDigest(config), 'recipe changed since the expectations were saved');
      // A scoped recheck (MONO-484) reads its prior pass only from this task's qa/<KEY>/ folder.
      // One read of the report: the bytes a closed pass is bound to are the bytes validated.
      const reportBytes = fs.readFileSync(path.join(dir, `${scope}-report.json`));
      const closed = openPassReason(root, target.issue, target.head, scope, reportBytes);
      if (closed) throw Object.assign(new Error(`QA: ${closed}`), { code: 'QA_PASS_OPEN' });
      const cert = validateQaCertificate(JSON.parse(reportBytes), expected,
        { taskDir: path.join(root, 'qa', target.issue) });
      for (const [name, rows] of Object.entries(qaLists(cert))) lists[name].push(...rows.map(row => ({ ...row, scope })));
      need(cert.gateEligible, `${scope} certificate cannot open gates`);
      need(cert.verdict === 'passed', `${scope} QA ${cert.verdict}`);
      successors.push(...cert.successors.map(bug => ({ ...bug, scope })));
    };
    // MONO-503: successor bugs never hold merge; the orchestrator files each one as a new issue.
    const successors = [];
    check('task', { issue, head }, { shipCertificate });
    if (final) {
      check('project', final, { project: task.project, build,
        ...(final.issue === issue ? { shipCertificate } : {}) });
    }
    return { state: 'passed', reason: final ? 'task and project QA passed' : 'task QA passed',
      ...(successors.length ? { successors } : {}), lists };
  } catch (error) {
    return { state: ['ENOENT', 'QA_PASS_OPEN'].includes(error.code) ? 'waiting' : 'failed',
      reason: error.message.startsWith('QA: ') ? error.message : `QA: ${error.message}`, connected, ...(connected ? { lists } : {}) };
  }
}

export function requireQaPassed(input) {
  const qa = qaDeliveryState(input);
  if (!['passed', 'not-connected'].includes(qa.state))
    throw Object.assign(new Error(`QA: ${qa.state}: ${qa.reason.replace(/^QA: /, '')}`), { qa, lists: qa.lists });
  return qa;
}
