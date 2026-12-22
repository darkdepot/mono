import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { linearScope as headLinearScope } from './workbench-linear.mjs';
import { replay as headReplay } from './workbench-log.mjs';
import { buildWorkbenchRoles as headBuildWorkbenchRoles } from './workbench-roles.mjs';
import { verifyRecords as headVerifyRecords } from './skills-records.mjs';
import { verifyHelperReceiptOnce as headVerifyHelperReceiptOnce } from './workbench-operation.mjs';
import { checkPolishPackage as headCheckPolishPackage, issueRows as headIssueRows, packageRecords as headPackageRecords } from './polish-gate.mjs';
import {
  OLD_LINEAR_READ_TOOLS,
  OLD_LINEAR_WRITE_TOOLS,
  NEW_LINEAR_READ_TOOLS,
  NEW_LINEAR_WRITE_TOOLS,
} from './linear-tools.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_COMMIT = 'd24d252e1e12964406d28d459cff6bae71794b34';

// Root entrypoints of main's verifiers & role builder at d24d252e; transitive local deps are extracted via git show.
const MAIN_ENTRYPOINTS = [
  'VERSION',
  'templates/stage-agent.md',
  'templates/qa-agent.md',
  'templates/stage-helper-hook.mjs',
  'agents/linear-scout.md',
  'agents/code-scout.md',
  'agents/web-scout.md',
  'scripts/workbench-linear.mjs',
  'scripts/workbench-log.mjs',
  'scripts/workbench-roles.mjs',
  'scripts/workbench-pair.mjs',
  'scripts/workbench-install.mjs',
  'scripts/workbench-hook.mjs',
  'scripts/workbench.mjs',
  'scripts/qa-claude-verification.mjs',
  'scripts/skills-records.mjs',
  'scripts/workbench-operation.mjs',
  'scripts/polish-gate.mjs',
];

// Stable test identities.
const P = '11111111-1111-4111-8111-111111111111';
const T = '22222222-2222-4222-8222-222222222222';
const I = '33333333-3333-4333-8333-333333333333';
const I2 = '33333333-3333-4333-8333-333333333334';
const D = '44444444-4444-4444-8444-444444444444';
const D2 = '44444444-4444-4444-8444-444444444445';
const C_ROOT = '55555555-5555-4555-8555-555555555555';
const C_OTHER = '55555555-5555-4555-8555-555555555557';
const C_REPLY = '55555555-5555-4555-8555-555555555556';
const F = '99999999-9999-4999-8999-999999999999';
const WORKSPACE = 'test-space';
const TEAM_KEY = 'Q';
const PROJ_KEY = 'P-Q-23';
const ISSUE_KEY = 'Q-1';
const ISSUE2_KEY = 'Q-2';
const U_PROJ = `https://linear.app/${WORKSPACE}/project/demo-123`;
const U_ISSUE = `https://linear.app/${WORKSPACE}/issue/${ISSUE_KEY}/task`;
const U_ISSUE2 = `https://linear.app/${WORKSPACE}/issue/${ISSUE2_KEY}/task2`;
const U_DOC = `https://linear.app/${WORKSPACE}/document/doc-123`;
const U_DOC2 = `https://linear.app/${WORKSPACE}/document/doc-456`;
const U_TEAM = `https://linear.app/${WORKSPACE}/team/${TEAM_KEY}`;
const U_FOREIGN_PROJ = 'https://linear.app/other-space/project/demo-123';
const U_FOREIGN_ISSUE = `https://linear.app/other-space/issue/${ISSUE_KEY}/task`;
const U_FOREIGN_DOC = 'https://linear.app/other-space/document/doc-123';
const U_FOREIGN_TEAM = `https://linear.app/other-space/team/${TEAM_KEY}`;

const LINEAR = { teamId: T, teamKey: TEAM_KEY, workspace: WORKSPACE };
const TARGET_PROJ = { project: PROJ_KEY, projectId: P };
const TARGET_CREATE = { create: true };
const TARGET_ISSUE_ONLY = { projectId: null, issue: ISSUE_KEY, issueId: I };

// Short explicit allowlist of intended differences between main(old) and HEAD(new).
// Every entry pins BOTH the direction (mainPhase -> headNewPhase, or mainStatus -> headStatus)
// and the exact reason. Old-vs-old Workbench parity has NO allowlist (0 diffs).
export const INTENDED_DIFFS = new Map([
  [
    'project.read/new/trashed=true',
    {
      mainPhase: 'pass',
      headNewPhase: 'refused-result',
      reason: 'New RetrieveEntities Project returns an explicit trashed flag; HEAD rejects trashed entities (old get_project had no trashed guard).',
    },
  ],
  [
    'issue.read.issueOnly/new/trashed=true',
    {
      mainPhase: 'pass',
      headNewPhase: 'refused-result',
      reason: 'New RetrieveEntities Issue returns an explicit trashed flag; HEAD rejects trashed entities (old get_issue had no trashed guard).',
    },
  ],
  [
    'issue.read.project/new/project-conflict',
    {
      mainPhase: 'pass',
      headNewPhase: 'refused-before-call',
      reason: 'New Issue normalizer keeps both projectId and project.id and flags explicit conflict instead of picking first; old get_issue checked only projectId.',
    },
  ],
  [
    'document.read/new/trashed=true',
    {
      mainPhase: 'pass',
      headNewPhase: 'refused-result',
      reason: 'New RetrieveEntities Document returns an explicit trashed flag; HEAD rejects trashed documents on read (old get_document had no trashed guard).',
    },
  ],
  [
    'project.create/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'CreateProject may return a minimal response without identifier/url; HEAD keeps project pending and confirms via follow-up RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'project.update/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'UpdateProject may return a minimal response without identifier/url; HEAD keeps project pending and confirms via follow-up RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'project.outside/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'Outside UpdateProject observation without identifier/url marks pendingProject on HEAD and clears once a confirming RetrieveEntities read arrives, whereas main threw immediately.',
    },
  ],
  [
    'issue.create/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'CreateIssue may return a minimal response without identifier/project/url; HEAD keeps the issue pending until confirmed by RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'issue.update/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'UpdateIssue may return a minimal response without project/url; HEAD keeps the issue pending until confirmed by RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'document.create/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'CreateDocument may return a minimal response without url; HEAD keeps the document pending until confirmed by RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'document.update/new/minimal-with-confirm',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'pass',
      reason: 'UpdateDocument may return a minimal response without url; HEAD keeps the document pending until confirmed by RetrieveEntities without repeating the write, whereas main threw immediately.',
    },
  ],
  [
    'new-minimal-write/refused-result-to-pending',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'unfinished-pending',
      reason: 'When a new-set write response omits optional proof fields (url/identifier/project) without a confirming read, HEAD keeps the write pending and blocks completion/next writes rather than throwing on the write result itself; both fail completion.',
    },
  ],
  [
    'new-minimal-write/refused-result-to-refused-next-write',
    {
      mainPhase: 'refused-result',
      headNewPhase: 'refused-before-call',
      reason: 'When a new-set write response omits optional proof fields (url/identifier/project), HEAD keeps the write pending and refuses the subsequent write before call rather than throwing on the initial write result; both fail.',
    },
  ],
  [
    'new-missing-select/actionable-read-refusal',
    {
      mainPhase: 'refused-before-call',
      headNewPhase: 'refused-result',
      reason: 'When RetrieveEntities omits selectByType.Issue.project or selectByType.Document.parent, HEAD refuses immediately on the read with an actionable selectByType hint instead of silently treating the unselected field as foreign until a later write.',
    },
  ],
  [
    'records.r3-4/flat-dump-reply-foreign-parentId',
    {
      mainStatus: 'passed',
      headStatus: 'failed',
      reason: 'HEAD rejects explicit reply thread parentId mismatch in dumped comments (per Astra r2/r3 #4), while still accepting absent parentId in flat dumps identically to main.',
    },
  ],
]);

let mainDir;
let mainLinear;
let mainLog;
let mainRoles;
let mainRecords;
let mainOp;
let mainPolish;
let mainBundle;
let headBundle;

before(async () => {
  mainDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-parity-main-')));
  const seen = new Set();
  const queue = [...MAIN_ENTRYPOINTS];
  const depRe = /\bfrom\s*['"](\.[^'"]+)['"]|new URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    let content;
    try {
      content = execFileSync('git', ['show', `${MAIN_COMMIT}:${rel}`], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      continue;
    }
    seen.add(rel);
    const dst = path.join(mainDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content);
    if (rel.endsWith('.mjs')) {
      for (const m of content.matchAll(depRe)) {
        const raw = m[1] || m[2];
        const dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), raw));
        if (!seen.has(dep) && /\.(?:mjs|json)$/.test(dep)) queue.push(dep);
      }
    }
  }
  [mainLinear, mainLog, mainRoles, mainRecords, mainOp, mainPolish] = await Promise.all([
    import(pathToFileURL(path.join(mainDir, 'scripts/workbench-linear.mjs')).href),
    import(pathToFileURL(path.join(mainDir, 'scripts/workbench-log.mjs')).href),
    import(pathToFileURL(path.join(mainDir, 'scripts/workbench-roles.mjs')).href),
    import(pathToFileURL(path.join(mainDir, 'scripts/skills-records.mjs')).href),
    import(pathToFileURL(path.join(mainDir, 'scripts/workbench-operation.mjs')).href),
    import(pathToFileURL(path.join(mainDir, 'scripts/polish-gate.mjs')).href),
  ]);
  const productRoot = path.join(mainDir, 'product');
  const hookRoot = path.join(mainDir, 'hooks');
  fs.mkdirSync(path.join(productRoot, '.agents'), { recursive: true });
  fs.mkdirSync(hookRoot, { recursive: true });
  fs.writeFileSync(path.join(productRoot, '.agents/mono-workflow.config.json'), JSON.stringify({ projectName: 'demo', linearTeam: TEAM_KEY }));
  const realProductRoot = fs.realpathSync(productRoot);
  const binding = { ...LINEAR, product: 'demo', teamName: TEAM_KEY, productRoot: realProductRoot };
  mainBundle = mainRoles.buildWorkbenchRoles({ productRoot: realProductRoot, profile: 'claude', hookRoot, binding, mode: 'work' });
  headBundle = headBuildWorkbenchRoles({ productRoot: realProductRoot, profile: 'claude', hookRoot, binding, mode: 'work' });
});

after(() => {
  if (mainDir) fs.rmSync(mainDir, { recursive: true, force: true });
});

// Helper: execute a sequence of Linear events against a linearScope implementation.
// Distinguishes pass, refused-before-call, refused-result, and unfinished-pending; never swallows TypeError on HEAD.
function evalLinearSeq(linearScopeFn, { role, target, events, concurrent = [], complete = true, isMainRev = false }) {
  let stage = 'init';
  try {
    const scope = linearScopeFn(LINEAR, target, role, { bundle: { binding: LINEAR } });
    for (const c of concurrent) {
      stage = 'refused-result';
      scope.outside(c.op, c.input, c.output, c.current ?? true);
    }
    for (const ev of events) {
      if (ev.outside) {
        stage = 'refused-result';
        scope.outside(ev.op, ev.input, ev.output, ev.current ?? true);
        continue;
      }
      stage = 'refused-before-call';
      const skip = scope.reference(ev.op, ev.input);
      if (skip) {
        stage = 'refused-result';
        scope.outside(ev.op, ev.input, ev.output, true);
        continue;
      }
      scope.check(ev.op, ev.input);
      if (ev.output !== undefined) {
        stage = 'refused-result';
        scope.result(ev.op, ev.input, ev.output);
      }
    }
    if (complete) {
      const ok = scope.ready();
      return { ok: Boolean(ok), phase: ok ? 'pass' : 'unfinished-pending', reason: ok ? null : 'not-ready' };
    }
    return { ok: true, phase: 'pass', ready: scope.ready(), reason: null };
  } catch (err) {
    // Never swallow TypeError/ReferenceError/RangeError on HEAD; on main, allow only main:404's known
    // non-array `data.teams.some` TypeError on malformed/null teams.
    const isMainTeamsBug = isMainRev && err instanceof TypeError && /reading 'some'|some is not a function/.test(err.message);
    if ((err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) && !isMainTeamsBug) {
      throw err;
    }
    return { ok: false, phase: stage === 'init' ? 'refused-before-call' : stage, reason: err?.message ?? String(err) };
  }
}

const OLD_REPLAY_CATALOG = new Set([
  'ToolSearch',
  ...[...OLD_LINEAR_READ_TOOLS, ...OLD_LINEAR_WRITE_TOOLS].map(name => `mcp__linear__${name}`),
]);
const NEW_REPLAY_CATALOG = new Set([
  'ToolSearch',
  ...[...NEW_LINEAR_READ_TOOLS, ...NEW_LINEAR_WRITE_TOOLS].map(name => `mcp__linear__${name}`),
]);

function classifyReplayError(msg) {
  if (/не подтверждена цель|нет подтверждения перед возвратом/.test(msg)) return 'unfinished-pending';
  if (/операция вне разрешений роли|операция Linear не разрешена|тип сущности Linear не разрешён|инструмент отсутствует|неподтверждённый аргумент|схема инструмента вне поручения|пустой query|сначала подтвердите цель/.test(msg)) {
    return 'refused-before-call';
  }
  return 'refused-result';
}

// Helper: run full workbench-log replay(..., { complete: true }) with real built role, catalog, bundle.binding, and tool_use/tool_result events.
function evalReplaySeq(replayFn, { role: roleId, target, events, bundle, gen }) {
  const roleObj = bundle.roles[roleId];
  assert.ok(roleObj && Array.isArray(roleObj.tools), `missing built role ${roleId}`);
  const catalog = gen === 'new' ? NEW_REPLAY_CATALOG : OLD_REPLAY_CATALOG;
  const firstLinear = events.find(ev => !ev.outside);
  const rows = [];
  if (firstLinear) {
    const firstName = `mcp__linear__${firstLinear.op}`;
    rows.push(
      { type: 'tool_use', id: 'ts-1', name: 'ToolSearch', input: { query: `select:${firstName}` }, tools: catalog },
      { type: 'tool_result', tool_use_id: 'ts-1', content: [{ type: 'tool_reference', tool_name: firstName }] },
    );
  }
  let idx = 0;
  for (const ev of events) {
    const id = `ev-${++idx}`;
    rows.push({ type: 'tool_use', id, name: `mcp__linear__${ev.op}`, input: ev.input, tools: catalog });
    if (ev.output !== undefined) {
      rows.push({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(ev.output) });
    }
  }
  try {
    replayFn(rows, {
      target,
      id: roleId,
      role: roleObj,
      bundle,
      complete: true,
    });
    return { ok: true, phase: 'pass', reason: null };
  } catch (err) {
    if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) {
      throw err;
    }
    const reason = err?.message ?? String(err);
    return { ok: false, phase: classifyReplayError(reason), reason };
  }
}

// Canonical valid entities in old and new shapes.
const oldProj = (ov = {}) => ({ uuid: P, id: PROJ_KEY, url: U_PROJ, teams: [{ id: T, key: TEAM_KEY }], ...ov });
const newProj = (ov = {}) => ({ type: 'Project', id: P, identifier: PROJ_KEY, url: U_PROJ, teams: [{ id: T, key: TEAM_KEY }], trashed: false, ...ov });
const oldIssue = (ov = {}) => ({ uuid: I, id: ISSUE_KEY, projectId: P, teamId: T, url: U_ISSUE, ...ov });
const newIssue = (ov = {}) => ({ type: 'Issue', id: I, identifier: ISSUE_KEY, project: { id: P }, team: { id: T }, url: U_ISSUE, trashed: false, ...ov });
const oldIssue2 = (ov = {}) => ({ uuid: I2, id: ISSUE2_KEY, projectId: P, teamId: T, url: U_ISSUE2, ...ov });
const newIssue2 = (ov = {}) => ({ type: 'Issue', id: I2, identifier: ISSUE2_KEY, project: { id: P }, team: { id: T }, url: U_ISSUE2, trashed: false, ...ov });
const oldDoc = (ov = {}) => ({ id: D, projectId: P, url: U_DOC, ...ov });
const newDoc = (ov = {}) => ({ type: 'Document', id: D, parent: { type: 'Project', id: P }, url: U_DOC, trashed: false, ...ov });
const oldDoc2 = (ov = {}) => ({ id: D2, projectId: P, url: U_DOC2, ...ov });
const newDoc2 = (ov = {}) => ({ type: 'Document', id: D2, parent: { type: 'Project', id: P }, url: U_DOC2, trashed: false, ...ov });
const oldTeam = (ov = {}) => ({ id: T, key: TEAM_KEY, url: U_TEAM, ...ov });
const newTeam = (ov = {}) => ({ type: 'Team', id: T, key: TEAM_KEY, url: U_TEAM, ...ov });

const readOldProj = (out = oldProj()) => ({ op: 'get_project', input: { query: PROJ_KEY }, output: out });
const readNewProj = (out = newProj(), id = PROJ_KEY) => ({
  op: 'RetrieveEntities',
  input: { entities: [{ type: 'Project', id }], selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } } },
  output: { entities: [out] },
});
const readOldIssue = (out = oldIssue(), id = ISSUE_KEY) => ({ op: 'get_issue', input: { id }, output: out });
const readNewIssue = (out = newIssue(), id = ISSUE_KEY) => ({
  op: 'RetrieveEntities',
  input: { entities: [{ type: 'Issue', id }], selectByType: { Issue: { identifier: true, project: true, team: true, url: true } } },
  output: { entities: [out] },
});
const readOldDoc = (out = oldDoc(), id = D) => ({ op: 'get_document', input: { id }, output: out });
const readNewDoc = (out = newDoc(), id = D) => ({
  op: 'RetrieveEntities',
  input: { entities: [{ type: 'Document', id }], selectByType: { Document: { parent: true, url: true } } },
  output: { entities: [out] },
});
const readOldTeam = (out = oldTeam(), query = TEAM_KEY) => ({ op: 'get_team', input: { query }, output: out });
const readNewTeam = (out = newTeam(), id = TEAM_KEY) => ({
  op: 'RetrieveEntities',
  input: { entities: [{ type: 'Team', id }], selectByType: { Team: { key: true, name: true, url: true } } },
  output: { entities: [out] },
});

function mutateField(base, key, state, values) {
  const obj = { ...base };
  if (state === 'absent') {
    delete obj[key];
  } else if (state === 'null') {
    obj[key] = null;
  } else {
    obj[key] = values[state];
  }
  return obj;
}

const FIVE_STATES = ['absent', 'null', 'valid', 'foreign', 'malformed'];

function buildWorkbenchMatrix() {
  const cases = [];
  const add = (id, spec) => cases.push({ id, ...spec });

  // 1. Project read (get_project vs RetrieveEntities(Project))
  const projFieldSpecs = [
    ['uuid', 'uuid', 'id', { valid: P, foreign: F, malformed: 'not-a-uuid' }],
    ['key', 'id', 'identifier', { valid: PROJ_KEY, foreign: 'P-Q-999', malformed: 42 }],
    ['url', 'url', 'url', { valid: U_PROJ, foreign: U_FOREIGN_PROJ, malformed: 123 }],
    ['teams', 'teams', 'teams', { valid: [{ id: T }], foreign: [{ id: F }], malformed: { items: [{ id: T }] } }],
    ['leadTeam', 'leadTeam', 'leadTeam', { valid: { id: T }, foreign: { id: F }, malformed: 'bad-team' }],
  ];
  for (const [label, oldKey, newKey, vals] of projFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`project.read/${label}=${state}`, {
        role: 'handoff',
        target: TARGET_PROJ,
        oldEvents: [readOldProj(mutateField(oldProj(), oldKey, state, vals))],
        newEvents: [readNewProj(mutateField(newProj(), newKey, state, vals))],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('project.read/teams=empty', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(oldProj({ teams: [] }))],
    newEvents: [readNewProj(newProj({ teams: [] }))],
    expectOk: false,
  });
  add('project.read/teams=multi-with-foreign-leadTeam', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(oldProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }))],
    newEvents: [readNewProj(newProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }))],
    expectOk: true,
  });
  add('project.read/teams=absent-with-valid-leadTeam', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(mutateField(oldProj({ leadTeam: { id: T } }), 'teams', 'absent', {}))],
    newEvents: [readNewProj(mutateField(newProj({ leadTeam: { id: T } }), 'teams', 'absent', {}))],
    expectOk: false,
  });
  add('project.read/teams=absent-with-foreign-leadTeam', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(mutateField(oldProj({ leadTeam: { id: F } }), 'teams', 'absent', {}))],
    newEvents: [readNewProj(mutateField(newProj({ leadTeam: { id: F } }), 'teams', 'absent', {}))],
    expectOk: false,
  });
  add('project.read/trashed=true', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj()],
    newEvents: [readNewProj(newProj({ trashed: true }))],
    newDiffKey: 'project.read/new/trashed=true',
    expectOk: true,
  });

  // 2. Project create (save_project create vs CreateProject + follow-up read)
  for (const [label, oldKey, newKey, vals] of projFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldCreateOut = mutateField(oldProj(), oldKey, state, vals);
      const newCreateOut = mutateField(newProj(), newKey, state, vals);
      // Without follow-up read: create alone must NEVER make scope ready.
      add(`project.create.no-read/${label}=${state}`, {
        role: 'idea', target: TARGET_CREATE,
        oldEvents: [
          readOldTeam(),
          { op: 'save_project', input: { name: 'Demo', addTeams: [T] }, output: oldCreateOut },
        ],
        newEvents: [
          readNewTeam(),
          { op: 'CreateProject', input: { name: 'Demo', teams: [{ id: T }] }, output: newCreateOut },
        ],
      });
      // With follow-up read: valid/absent teams + valid/foreign leadTeam (E.3) must pass identically;
      // minimal create response omitting key/url on new set can confirm via follow-up read (allowlisted).
      const isMinimalConfirm = (label === 'key' || label === 'url') && state === 'absent';
      add(`project.create.with-read/${label}=${state}`, {
        role: 'idea', target: TARGET_CREATE,
        oldEvents: [
          readOldTeam(),
          { op: 'save_project', input: { name: 'Demo', addTeams: [T] }, output: oldCreateOut },
          { op: 'get_project', input: { query: P }, output: oldProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }) },
        ],
        newEvents: [
          readNewTeam(),
          { op: 'CreateProject', input: { name: 'Demo', teams: [{ id: T }] }, output: newCreateOut },
          readNewProj(newProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }), P),
        ],
        ...(isMinimalConfirm ? { newDiffKey: 'project.create/new/minimal-with-confirm' } : {}),
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  // E.3 exact seed: CreateProject with absent teams + leadTeam:{id:F} + follow-up read with [T, F]
  add('project.create/astra-r6-e3-leadTeam-foreign-absent-teams', {
    role: 'idea', target: TARGET_CREATE,
    oldEvents: [
      readOldTeam(),
      { op: 'save_project', input: { name: 'X', addTeams: [T] }, output: mutateField(oldProj({ leadTeam: { id: F } }), 'teams', 'absent', {}) },
      { op: 'get_project', input: { query: P }, output: oldProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }) },
    ],
    newEvents: [
      readNewTeam(),
      { op: 'CreateProject', input: { name: 'X', teams: [{ id: T }] }, output: mutateField(newProj({ leadTeam: { id: F } }), 'teams', 'absent', {}) },
      readNewProj(newProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }), P),
    ],
    expectOk: true,
  });

  // 3. Project update (save_project update vs UpdateProject on confirmed multi-team project)
  const confirmedOldProj = readOldProj(oldProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }));
  const confirmedNewProj = readNewProj(newProj({ teams: [{ id: T }, { id: F }], leadTeam: { id: F } }));
  for (const [label, oldKey, newKey, vals] of projFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldUpdOut = mutateField(oldProj({ leadTeam: { id: F } }), oldKey, state, vals);
      const newUpdOut = mutateField(newProj({ leadTeam: { id: F } }), newKey, state, vals);
      // Without follow-up confirming read -> complete:true verdicts must match main identically!
      add(`project.update/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          confirmedOldProj,
          { op: 'save_project', input: { id: P, name: 'Renamed' }, output: oldUpdOut },
        ],
        newEvents: [
          confirmedNewProj,
          { op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: newUpdOut },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('project.update/minimal-with-confirm', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      confirmedOldProj,
      { op: 'save_project', input: { id: P, name: 'Renamed' }, output: { uuid: P } },
      confirmedOldProj,
    ],
    newEvents: [
      confirmedNewProj,
      { op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: { type: 'Project', id: P } },
      confirmedNewProj,
    ],
    newDiffKey: 'project.update/new/minimal-with-confirm',
  });

  // 4. Project outside observation (concurrent save_project vs UpdateProject)
  for (const [label, oldKey, newKey, vals] of projFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldOut = mutateField(oldProj({ leadTeam: { id: F } }), oldKey, state, vals);
      const newOut = mutateField(newProj({ leadTeam: { id: F } }), newKey, state, vals);
      add(`project.outside/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          confirmedOldProj,
          { outside: true, op: 'save_project', input: { id: P, name: 'Renamed' }, output: oldOut },
        ],
        newEvents: [
          confirmedNewProj,
          { outside: true, op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: newOut },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  // E.5 exact seed: outside UpdateProject without key & url must fail complete:true without confirming read,
  // block subsequent writes, and pass once confirmed by RetrieveEntities.
  add('project.outside/astra-r6-e5-missing-key-url', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      confirmedOldProj,
      { outside: true, op: 'save_project', input: { id: P, name: 'Renamed' }, output: { uuid: P, leadTeam: { id: F } } },
    ],
    newEvents: [
      confirmedNewProj,
      { outside: true, op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: { type: 'Project', id: P, leadTeam: { id: F } } },
    ],
    expectOk: false,
  });
  add('project.outside/minimal-blocks-next-write', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      confirmedOldProj,
      { outside: true, op: 'save_project', input: { id: P, name: 'Renamed' }, output: { uuid: P, leadTeam: { id: F } } },
      { op: 'save_comment', input: { projectId: P, body: 'after' }, output: { id: C_REPLY, projectId: P, parentId: null } },
    ],
    newEvents: [
      confirmedNewProj,
      { outside: true, op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: { type: 'Project', id: P, leadTeam: { id: F } } },
      { op: 'PostComment', input: { target: { type: 'Project', id: P }, body: 'after' }, output: { type: 'Comment', id: C_REPLY, project: { id: P }, parentId: null } },
    ],
    expectOk: false,
  });
  add('project.outside/before-confirm-never-confirms', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      { outside: true, op: 'save_project', input: { id: P, name: 'Renamed' }, output: oldProj({ leadTeam: { id: F } }) },
    ],
    newEvents: [
      { outside: true, op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: newProj({ leadTeam: { id: F } }) },
    ],
    expectOk: false,
  });
  add('project.update/minimal-blocks-next-write', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      confirmedOldProj,
      { op: 'save_project', input: { id: P, name: 'Renamed' }, output: { uuid: P } },
      { op: 'save_comment', input: { projectId: P, body: 'after' }, output: { id: C_REPLY, projectId: P, parentId: null } },
    ],
    newEvents: [
      confirmedNewProj,
      { op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: { type: 'Project', id: P } },
      { op: 'PostComment', input: { target: { type: 'Project', id: P }, body: 'after' }, output: { type: 'Comment', id: C_REPLY, project: { id: P }, parentId: null } },
    ],
    expectOk: false,
  });
  // Concurrent project read (outside get_project vs RetrieveEntities(Project))
  for (const [label, oldKey, newKey, vals] of projFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`project.read.outside/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          confirmedOldProj,
          { outside: true, op: 'get_project', input: { query: PROJ_KEY }, output: mutateField(oldProj(), oldKey, state, vals) },
        ],
        newEvents: [
          confirmedNewProj,
          { outside: true, ...readNewProj(mutateField(newProj(), newKey, state, vals)) },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('project.outside/minimal-with-confirm', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      confirmedOldProj,
      { outside: true, op: 'save_project', input: { id: P, name: 'Renamed' }, output: { uuid: P, leadTeam: { id: F } } },
      confirmedOldProj,
    ],
    newEvents: [
      confirmedNewProj,
      { outside: true, op: 'UpdateProject', input: { project: { id: P }, name: 'Renamed' }, output: { type: 'Project', id: P, leadTeam: { id: F } } },
      confirmedNewProj,
    ],
    newDiffKey: 'project.outside/new/minimal-with-confirm',
  });

  // 5. Issue read (project-scoped Handoff followed by update to test binding, + issueOnly Orchestrator)
  const issueFieldSpecs = [
    ['uuid', 'uuid', 'id', { valid: I, foreign: F, malformed: 'bad-uuid' }],
    ['key', 'id', 'identifier', { valid: ISSUE_KEY, foreign: 'Q-999', malformed: 42 }],
    ['project', 'projectId', 'project', { valid: P, foreign: F, malformed: 'bad-proj' }, { valid: { id: P }, foreign: { id: F }, malformed: 'bad-proj' }],
    ['team', 'teamId', 'team', { valid: T, foreign: F, malformed: 'bad-team' }, { valid: { id: T }, foreign: { id: F }, malformed: 'bad-team' }],
    ['url', 'url', 'url', { valid: U_ISSUE, foreign: U_FOREIGN_ISSUE, malformed: 123 }],
  ];
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of issueFieldSpecs) {
    for (const state of FIVE_STATES) {
      // Project-scoped: read issue then attempt update on I (tests whether read bound I or treated as foreign/failed).
      add(`issue.read.project/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          readOldIssue(mutateField(oldIssue(), oldKey, state, oldVals)),
          { op: 'save_issue', input: { id: I, title: 'T' }, output: oldIssue() },
        ],
        newEvents: [
          readNewProj(),
          readNewIssue(mutateField(newIssue(), newKey, state, newVals)),
          { op: 'UpdateIssue', input: { issue: { id: I }, title: 'T' }, output: newIssue() },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
      // issueOnly: Orchestrator targets Q-1 / I (no project).
      const oldIssueNoProj = { ...oldIssue(), projectId: null };
      const newIssueNoProj = { ...newIssue(), project: null };
      if (label !== 'project') {
        add(`issue.read.issueOnly/${label}=${state}`, {
          role: 'orchestrator', target: TARGET_ISSUE_ONLY,
          oldEvents: [readOldIssue(mutateField(oldIssueNoProj, oldKey, state, oldVals))],
          newEvents: [readNewIssue(mutateField(newIssueNoProj, newKey, state, newVals))],
          ...(state === 'valid' ? { expectOk: true } : {}),
        });
      }
    }
  }
  add('issue.read.issueOnly/trashed=true', {
    role: 'orchestrator', target: TARGET_ISSUE_ONLY,
    oldEvents: [readOldIssue({ ...oldIssue(), projectId: null })],
    newEvents: [readNewIssue({ ...newIssue(), project: null, trashed: true })],
    newDiffKey: 'issue.read.issueOnly/new/trashed=true',
  });
  add('issue.read.project/project-conflict', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      readOldIssue({ ...oldIssue(), projectId: P, project: { id: F } }),
      { op: 'save_issue', input: { id: I, title: 'T' }, output: oldIssue() },
    ],
    newEvents: [
      readNewProj(),
      readNewIssue({ ...newIssue(), projectId: P, project: { id: F } }),
      { op: 'UpdateIssue', input: { issue: { id: I }, title: 'T' }, output: newIssue() },
    ],
    newDiffKey: 'issue.read.project/new/project-conflict',
  });

  // 6. Issue create (save_issue create vs CreateIssue + confirming read)
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of issueFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldCreateOut = mutateField(oldIssue(), oldKey, state, oldVals);
      const newCreateOut = mutateField(newIssue(), newKey, state, newVals);
      const isMinimalConfirm = (label === 'key' || label === 'project' || label === 'url') && state === 'absent';
      add(`issue.create.no-read/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          { op: 'save_issue', input: { title: 'New', project: P, team: T }, output: oldCreateOut },
        ],
        newEvents: [
          readNewProj(),
          { op: 'CreateIssue', input: { title: 'New', project: { id: P }, team: { id: T } }, output: newCreateOut },
        ],
      });
      add(`issue.create.with-read/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          { op: 'save_issue', input: { title: 'New', project: P, team: T }, output: oldCreateOut },
          readOldIssue(oldIssue(), I),
        ],
        newEvents: [
          readNewProj(),
          { op: 'CreateIssue', input: { title: 'New', project: { id: P }, team: { id: T } }, output: newCreateOut },
          readNewIssue(newIssue(), I),
        ],
        ...(isMinimalConfirm ? { newDiffKey: 'issue.create/new/minimal-with-confirm' } : {}),
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }

  // 7. Issue update (save_issue update vs UpdateIssue)
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of issueFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldUpdOut = mutateField(oldIssue(), oldKey, state, oldVals);
      const newUpdOut = mutateField(newIssue(), newKey, state, newVals);
      add(`issue.update/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          readOldIssue(),
          { op: 'save_issue', input: { id: I, title: 'Updated' }, output: oldUpdOut },
        ],
        newEvents: [
          readNewProj(),
          readNewIssue(),
          { op: 'UpdateIssue', input: { issue: { id: I }, title: 'Updated' }, output: newUpdOut },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('issue.update/minimal-with-confirm', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      readOldIssue(),
      { op: 'save_issue', input: { id: I, title: 'Updated' }, output: { uuid: I } },
      readOldIssue(oldIssue(), I),
    ],
    newEvents: [
      readNewProj(),
      readNewIssue(),
      { op: 'UpdateIssue', input: { issue: { id: I }, title: 'Updated' }, output: { type: 'Issue', id: I } },
      readNewIssue(newIssue(), I),
    ],
    newDiffKey: 'issue.update/new/minimal-with-confirm',
  });
  // Issue update in issueOnly mode: result proof fields across all 5 states.
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of issueFieldSpecs) {
    for (const state of FIVE_STATES) {
      const oldBase = { ...oldIssue(), projectId: null };
      const newBase = { ...newIssue(), project: null };
      const oldMut = label === 'project'
        ? mutateField(oldBase, 'projectId', state, { valid: null, foreign: P, malformed: 'bad-proj' })
        : mutateField(oldBase, oldKey, state, oldVals);
      const newMut = label === 'project'
        ? mutateField(newBase, 'project', state, { valid: null, foreign: { id: P }, malformed: 'bad-proj' })
        : mutateField(newBase, newKey, state, newVals);
      add(`issue.update.issueOnly.result/${label}=${state}`, {
        role: 'orchestrator', target: TARGET_ISSUE_ONLY,
        oldEvents: [
          readOldIssue(oldBase),
          { op: 'save_issue', input: { id: I, title: 'Updated' }, output: oldMut },
        ],
        newEvents: [
          readNewIssue(newBase),
          { op: 'UpdateIssue', input: { issue: { id: I }, title: 'Updated' }, output: newMut },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  // Concurrent issue update observation (outside save_issue vs UpdateIssue, followed by write on I).
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of issueFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`issue.outside/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(), readOldIssue(),
          { outside: true, op: 'save_issue', input: { id: I, title: 'Concurrent' }, output: mutateField(oldIssue(), oldKey, state, oldVals) },
          { op: 'save_issue', input: { id: I, title: 'After' }, output: oldIssue() },
        ],
        newEvents: [
          readNewProj(), readNewIssue(),
          { outside: true, op: 'UpdateIssue', input: { issue: { id: I }, title: 'Concurrent' }, output: mutateField(newIssue(), newKey, state, newVals) },
          { op: 'UpdateIssue', input: { issue: { id: I }, title: 'After' }, output: newIssue() },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  // Issue update inputs: issueOnly parent:null / known / foreign / project move
  add('issue.update.issueOnly/parent=null', {
    role: 'orchestrator', target: TARGET_ISSUE_ONLY,
    oldEvents: [
      readOldIssue({ ...oldIssue(), projectId: null }),
      { op: 'save_issue', input: { id: I, parentId: null }, output: { ...oldIssue(), projectId: null } },
    ],
    newEvents: [
      readNewIssue({ ...newIssue(), project: null }),
      { op: 'UpdateIssue', input: { issue: { id: I }, parent: null }, output: { ...newIssue(), project: null } },
    ],
  });
  add('issue.update.issueOnly/parent=known', {
    role: 'orchestrator', target: TARGET_ISSUE_ONLY,
    oldEvents: [
      readOldIssue({ ...oldIssue(), projectId: null }),
      { op: 'save_issue', input: { id: I, parentId: I }, output: { ...oldIssue(), projectId: null } },
    ],
    newEvents: [
      readNewIssue({ ...newIssue(), project: null }),
      { op: 'UpdateIssue', input: { issue: { id: I }, parent: { id: I } }, output: { ...newIssue(), project: null } },
    ],
  });
  add('issue.update.issueOnly/parent=foreign', {
    role: 'orchestrator', target: TARGET_ISSUE_ONLY,
    oldEvents: [
      readOldIssue({ ...oldIssue(), projectId: null }),
      { op: 'save_issue', input: { id: I, parentId: F }, output: { ...oldIssue(), projectId: null } },
    ],
    newEvents: [
      readNewIssue({ ...newIssue(), project: null }),
      { op: 'UpdateIssue', input: { issue: { id: I }, parent: { id: F } }, output: { ...newIssue(), project: null } },
    ],
  });
  add('issue.update.issueOnly/move-to-project', {
    role: 'orchestrator', target: TARGET_ISSUE_ONLY,
    oldEvents: [
      readOldIssue({ ...oldIssue(), projectId: null }),
      { op: 'save_issue', input: { id: I, project: P }, output: oldIssue() },
    ],
    newEvents: [
      readNewIssue({ ...newIssue(), project: null }),
      { op: 'UpdateIssue', input: { issue: { id: I }, project: { id: P } }, output: newIssue() },
    ],
  });

  // 8. Document read (get_document vs RetrieveEntities(Document), followed by update to test binding)
  const docFieldSpecs = [
    ['id', 'id', 'id', { valid: D, foreign: F, malformed: 'bad-doc-id' }],
    ['url', 'url', 'url', { valid: U_DOC, foreign: U_FOREIGN_DOC, malformed: 123 }],
    ['container', 'projectId', 'parent', { valid: P, foreign: F, malformed: 'bad-proj' }, { valid: { type: 'Project', id: P }, foreign: { type: 'Project', id: F }, malformed: 'bad-parent' }],
  ];
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of docFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`document.read/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          readOldDoc(mutateField(oldDoc(), oldKey, state, oldVals)),
          { op: 'save_document', input: { id: D, title: 'T' }, output: oldDoc() },
        ],
        newEvents: [
          readNewProj(),
          readNewDoc(mutateField(newDoc(), newKey, state, newVals)),
          { op: 'UpdateDocument', input: { document: { id: D }, title: 'T' }, output: newDoc() },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('document.read/trashed=true', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      readOldDoc(),
      { op: 'save_document', input: { id: D, title: 'T' }, output: oldDoc() },
    ],
    newEvents: [
      readNewProj(),
      readNewDoc(newDoc({ trashed: true })),
      { op: 'UpdateDocument', input: { document: { id: D }, title: 'T' }, output: newDoc() },
    ],
    newDiffKey: 'document.read/new/trashed=true',
    expectOk: true,
  });
  // Container conflict on read: projectId:P + project:{id:F}
  add('document.read/container-conflict-project', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      readOldDoc({ id: D, projectId: P, project: { id: F }, url: U_DOC }),
      { op: 'save_document', input: { id: D, title: 'T' }, output: oldDoc() },
    ],
    newEvents: [
      readNewProj(),
      readNewDoc({ type: 'Document', id: D, parent: { type: 'Project', id: P }, projectId: F, url: U_DOC }),
      { op: 'UpdateDocument', input: { document: { id: D }, title: 'T' }, output: newDoc() },
    ],
  });

  // 9. Document create (inputs + result proof fields)
  const docCreateInputs = [
    ['project-only', { title: 'Doc', project: P }, { title: 'Doc', parent: { type: 'Project', id: P } }],
    ['issue-only', { title: 'Doc', issue: I }, { title: 'Doc', parent: { type: 'Issue', id: I } }],
    ['project+parentDoc', { title: 'Doc', project: P, parentDocument: D }, { title: 'Doc', parent: { type: 'Project', id: P }, parentDocument: { id: D } }],
    ['issue+parentDoc', { title: 'Doc', issue: I, parentDocument: D }, { title: 'Doc', parent: { type: 'Issue', id: I }, parentDocument: { id: D } }],
    ['parentDoc-only', { title: 'Doc', parentDocument: D }, { title: 'Doc', parentDocument: { id: D } }],
    ['project+foreign-parentDoc', { title: 'Doc', project: P, parentDocument: F }, { title: 'Doc', parent: { type: 'Project', id: P }, parentDocument: { id: F } }],
    ['project+null-parentDoc', { title: 'Doc', project: P, parentDocument: null }, { title: 'Doc', parent: { type: 'Project', id: P }, parentDocument: null }],
    ['foreign-project', { title: 'Doc', project: F }, { title: 'Doc', parent: { type: 'Project', id: F } }],
  ];
  for (const [label, oldIn, newIn] of docCreateInputs) {
    add(`document.create.input/${label}`, {
      role: 'handoff', target: TARGET_PROJ,
      oldEvents: [
        readOldProj(), readOldIssue(), readOldDoc(),
        { op: 'save_document', input: oldIn, output: { id: D2, url: U_DOC2 } },
      ],
      newEvents: [
        readNewProj(), readNewIssue(), readNewDoc(),
        { op: 'CreateDocument', input: newIn, output: { type: 'Document', id: D2, url: U_DOC2 } },
      ],
    });
  }
  const docWriteResultSpecs = [
    ['id', 'id', 'id', { valid: D2, foreign: 'bad-not-uuid', malformed: 42 }],
    ['url', 'url', 'url', { valid: U_DOC2, foreign: U_FOREIGN_DOC, malformed: 123 }],
    ['container', 'projectId', 'parent', { valid: P, foreign: F, malformed: 'bad' }, { valid: { type: 'Project', id: P }, foreign: { type: 'Project', id: F }, malformed: 'bad' }],
  ];
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of docWriteResultSpecs) {
    for (const state of FIVE_STATES) {
      add(`document.create.result/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          { op: 'save_document', input: { title: 'Doc', project: P }, output: mutateField({ id: D2, url: U_DOC2, projectId: P }, oldKey, state, oldVals) },
        ],
        newEvents: [
          readNewProj(),
          { op: 'CreateDocument', input: { title: 'Doc', parent: { type: 'Project', id: P } }, output: mutateField({ type: 'Document', id: D2, url: U_DOC2, parent: { type: 'Project', id: P } }, newKey, state, newVals) },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('document.create/minimal-with-confirm', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      { op: 'save_document', input: { title: 'Doc', project: P }, output: { id: D2 } },
      readOldDoc(oldDoc2(), D2),
    ],
    newEvents: [
      readNewProj(),
      { op: 'CreateDocument', input: { title: 'Doc', parent: { type: 'Project', id: P } }, output: { type: 'Document', id: D2 } },
      readNewDoc(newDoc2(), D2),
    ],
    newDiffKey: 'document.create/new/minimal-with-confirm',
  });

  // 10. Document update (inputs + result proof fields + pending move confirmation)
  const docUpdateInputs = [
    ['rename', { id: D, title: 'R' }, { document: { id: D }, title: 'R' }],
    ['move-project', { id: D, project: P }, { document: { id: D }, parent: { type: 'Project', id: P } }],
    ['move-issue', { id: D, issue: I }, { document: { id: D }, parent: { type: 'Issue', id: I } }],
    ['parentDoc-known', { id: D, parentDocument: D2 }, { document: { id: D }, parentDocument: { id: D2 } }],
    ['parentDoc-null', { id: D, parentDocument: null }, { document: { id: D }, parentDocument: null }],
    ['parentDoc-foreign', { id: D, parentDocument: F }, { document: { id: D }, parentDocument: { id: F } }],
    ['move-foreign-project', { id: D, project: F }, { document: { id: D }, parent: { type: 'Project', id: F } }],
  ];
  for (const [label, oldIn, newIn] of docUpdateInputs) {
    add(`document.update.input/${label}`, {
      role: 'handoff', target: TARGET_PROJ,
      oldEvents: [
        readOldProj(), readOldIssue(), readOldDoc(), readOldDoc(oldDoc2(), D2),
        { op: 'save_document', input: oldIn, output: { id: D, url: U_DOC } },
      ],
      newEvents: [
        readNewProj(), readNewIssue(), readNewDoc(), readNewDoc(newDoc2(), D2),
        { op: 'UpdateDocument', input: newIn, output: { type: 'Document', id: D, url: U_DOC } },
      ],
    });
  }
  const docUpdResSpecs = [
    ['id', 'id', 'id', { valid: D, foreign: F, malformed: 'bad' }],
    ['url', 'url', 'url', { valid: U_DOC, foreign: U_FOREIGN_DOC, malformed: 123 }],
    ['container', 'projectId', 'parent', { valid: P, foreign: F, malformed: 'bad' }, { valid: { type: 'Project', id: P }, foreign: { type: 'Project', id: F }, malformed: 'bad' }],
  ];
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of docUpdResSpecs) {
    for (const state of FIVE_STATES) {
      add(`document.update.result/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(), readOldDoc(),
          { op: 'save_document', input: { id: D, title: 'R' }, output: mutateField({ id: D, url: U_DOC, projectId: P }, oldKey, state, oldVals) },
        ],
        newEvents: [
          readNewProj(), readNewDoc(),
          { op: 'UpdateDocument', input: { document: { id: D }, title: 'R' }, output: mutateField({ type: 'Document', id: D, url: U_DOC, parent: { type: 'Project', id: P } }, newKey, state, newVals) },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('document.update/minimal-with-confirm', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(), readOldDoc(),
      { op: 'save_document', input: { id: D, title: 'R' }, output: { id: D } },
      readOldDoc(),
    ],
    newEvents: [
      readNewProj(), readNewDoc(),
      { op: 'UpdateDocument', input: { document: { id: D }, title: 'R' }, output: { type: 'Document', id: D } },
      readNewDoc(),
    ],
    newDiffKey: 'document.update/new/minimal-with-confirm',
  });
  // Concurrent document update observation (outside save_document vs UpdateDocument, followed by write on D).
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of docUpdResSpecs) {
    for (const state of FIVE_STATES) {
      add(`document.outside/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(), readOldDoc(),
          { outside: true, op: 'save_document', input: { id: D, title: 'Conc' }, output: mutateField(oldDoc(), oldKey, state, oldVals) },
          { op: 'save_document', input: { id: D, title: 'After' }, output: oldDoc() },
        ],
        newEvents: [
          readNewProj(), readNewDoc(),
          { outside: true, op: 'UpdateDocument', input: { document: { id: D }, title: 'Conc' }, output: mutateField(newDoc(), newKey, state, newVals) },
          { op: 'UpdateDocument', input: { document: { id: D }, title: 'After' }, output: newDoc() },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('document.update.result/container-conflict', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(), readOldDoc(),
      { op: 'save_document', input: { id: D, title: 'R' }, output: { id: D, projectId: P, project: { id: F }, url: U_DOC } },
    ],
    newEvents: [
      readNewProj(), readNewDoc(),
      { op: 'UpdateDocument', input: { document: { id: D }, title: 'R' }, output: { type: 'Document', id: D, parent: { type: 'Project', id: P }, projectId: F, url: U_DOC } },
    ],
    expectOk: false,
  });
  add('document.create.result/issue-parent-valid-with-null-project', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(), readOldIssue(),
      { op: 'save_document', input: { title: 'Doc', issue: I }, output: { id: D2, issueId: I, url: U_DOC2 } },
    ],
    newEvents: [
      readNewProj(), readNewIssue(),
      { op: 'CreateDocument', input: { title: 'Doc', parent: { type: 'Issue', id: I } }, output: { type: 'Document', id: D2, parent: { type: 'Issue', id: I }, project: null, url: U_DOC2 } },
    ],
    expectOk: true,
  });

  // 11. Comment write (project, issue, document, reply, edit)
  const commentFieldSpecs = [
    ['id', 'id', 'id', { valid: C_REPLY, foreign: 'bad-id', malformed: 99 }],
    ['project', 'projectId', 'project', { valid: P, foreign: F, malformed: 'bad' }, { valid: { id: P }, foreign: { id: F }, malformed: 'bad' }],
    ['parentId', 'parentId', 'parentId', { valid: null, foreign: F, malformed: 123 }],
  ];
  for (const [label, oldKey, newKey, oldVals, newVals = oldVals] of commentFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`comment.project/${label}=${state}`, {
        role: 'handoff', target: TARGET_PROJ,
        oldEvents: [
          readOldProj(),
          { op: 'save_comment', input: { projectId: P, body: 'Hi' }, output: mutateField({ id: C_REPLY, projectId: P, parentId: null }, oldKey, state, oldVals) },
        ],
        newEvents: [
          readNewProj(),
          { op: 'PostComment', input: { target: { type: 'Project', id: P }, body: 'Hi' }, output: mutateField({ type: 'Comment', id: C_REPLY, project: { id: P }, parentId: null }, newKey, state, newVals) },
        ],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('comment.issue/valid', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(), readOldIssue(), { op: 'save_comment', input: { issueId: I, body: 'Hi' }, output: { id: C_REPLY, issueId: I, parentId: null } }],
    newEvents: [readNewProj(), readNewIssue(), { op: 'PostComment', input: { target: { type: 'Issue', id: I }, body: 'Hi' }, output: { type: 'Comment', id: C_REPLY, issue: { id: I }, parentId: null } }],
  });
  add('comment.issue/foreign-issue-result', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(), readOldIssue(), { op: 'save_comment', input: { issueId: I, body: 'Hi' }, output: { id: C_REPLY, issueId: F, parentId: null } }],
    newEvents: [readNewProj(), readNewIssue(), { op: 'PostComment', input: { target: { type: 'Issue', id: I }, body: 'Hi' }, output: { type: 'Comment', id: C_REPLY, issue: { id: F }, parentId: null } }],
  });
  add('comment.document/valid', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [readOldProj(), readOldDoc(), { op: 'save_comment', input: { documentId: D, body: 'Hi' }, output: { id: C_REPLY, documentId: D, parentId: null } }],
    newEvents: [readNewProj(), readNewDoc(), { op: 'PostComment', input: { target: { type: 'Document', id: D }, body: 'Hi' }, output: { type: 'Comment', id: C_REPLY, document: { id: D }, parentId: null } }],
  });
  // Real comment-edit reads select only the documented proof fields + comments, and return only what was selected.
  const readNewProjComments = () => ({
    op: 'RetrieveEntities',
    input: { entities: [{ type: 'Project', id: P }], selectByType: { Project: { identifier: true, url: true, teams: true, comments: { offset: 0, limit: 10 } } } },
    output: { entities: [{ id: P, entityName: 'Project', identifier: PROJ_KEY, url: U_PROJ, teams: [{ id: T, key: TEAM_KEY }], comments: { page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [{ id: C_ROOT, body: 'old', parentId: null }] } }] },
  });
  add('comment.edit/valid', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      { op: 'list_comments', input: { projectId: P }, output: { comments: [{ id: C_ROOT, body: 'old', parentId: null }], hasNextPage: false } },
      { op: 'save_comment', input: { id: C_ROOT, body: 'edited' }, output: { id: C_ROOT, projectId: P, parentId: null } },
    ],
    newEvents: [
      readNewProj(),
      readNewProjComments(),
      { op: 'EditComment', input: { comment: { id: C_ROOT }, body: 'edited' }, output: { type: 'Comment', id: C_ROOT, project: { id: P }, parentId: null } },
    ],
    expectOk: true,
  });
  add('comment.edit/foreign-container-result', {
    role: 'handoff', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      { op: 'list_comments', input: { projectId: P }, output: { comments: [{ id: C_ROOT, body: 'old', parentId: null }], hasNextPage: false } },
      { op: 'save_comment', input: { id: C_ROOT, body: 'edited' }, output: { id: C_ROOT, projectId: F, parentId: null } },
    ],
    newEvents: [
      readNewProj(),
      readNewProjComments(),
      { op: 'EditComment', input: { comment: { id: C_ROOT }, body: 'edited' }, output: { type: 'Comment', id: C_ROOT, project: { id: F }, parentId: null } },
    ],
    expectOk: false,
  });

  // 12. Team reads & role/scout boundaries
  const teamFieldSpecs = [
    ['id', 'id', 'id', { valid: T, foreign: F, malformed: 'bad-id' }],
    ['key', 'key', 'key', { valid: TEAM_KEY, foreign: 'OTHER', malformed: 42 }],
    ['url', 'url', 'url', { valid: U_TEAM, foreign: U_FOREIGN_TEAM, malformed: 123 }],
  ];
  for (const [label, oldKey, newKey, vals] of teamFieldSpecs) {
    for (const state of FIVE_STATES) {
      add(`team.read.create/${label}=${state}`, {
        role: 'idea-linear-scout', target: TARGET_CREATE,
        oldEvents: [readOldTeam(mutateField(oldTeam(), oldKey, state, vals))],
        newEvents: [readNewTeam(mutateField(newTeam(), newKey, state, vals))],
        ...(state === 'valid' ? { expectOk: true } : {}),
      });
    }
  }
  add('team.read.create/list-teams-empty-filter', {
    role: 'idea-linear-scout', target: TARGET_CREATE,
    oldEvents: [{ op: 'get_team', input: {}, output: oldTeam() }],
    newEvents: [{ op: 'ListTeams', input: {}, output: { teams: [newTeam(), { type: 'Team', id: F, key: 'X' }] } }],
  });
  add('team.read.create/list-teams-select-only', {
    role: 'idea-linear-scout', target: TARGET_CREATE,
    oldEvents: [{ op: 'get_team', input: { query: '' }, output: oldTeam() }],
    newEvents: [{ op: 'ListTeams', input: { select: { private: true } }, output: { teams: [newTeam()] } }],
  });
  add('team.read.create/list-teams-query-valid-key', {
    role: 'idea-linear-scout', target: TARGET_CREATE,
    oldEvents: [readOldTeam(oldTeam(), TEAM_KEY)],
    newEvents: [{ op: 'ListTeams', input: { query: TEAM_KEY }, output: { teams: [newTeam()] } }],
  });
  add('team.read.create/list-teams-query-foreign', {
    role: 'idea-linear-scout', target: TARGET_CREATE,
    oldEvents: [readOldTeam(oldTeam(), 'OTHER')],
    newEvents: [{ op: 'ListTeams', input: { query: 'OTHER' }, output: { teams: [newTeam()] } }],
  });
  add('team.read.confirmed/idea-disallows-team-read', {
    role: 'idea', target: TARGET_PROJ,
    oldEvents: [readOldProj(), readOldTeam()],
    newEvents: [readNewProj(), readNewTeam()],
  });
  add('team.read.confirmed/idea-disallows-list-teams', {
    role: 'idea', target: TARGET_PROJ,
    oldEvents: [readOldProj(), readOldTeam()],
    newEvents: [readNewProj(), { op: 'ListTeams', input: { query: TEAM_KEY }, output: { teams: [newTeam()] } }],
  });
  // Six scout/role replay rows with pinned main verdicts: reject, allow, reject, allow, reject, allow.
  add('team.read.confirmed/handoff-scout-disallows-team-fields', {
    role: 'handoff-linear-scout', target: TARGET_PROJ,
    oldEvents: [readOldProj(), { op: 'get_team', input: { query: T }, output: oldTeam() }],
    newEvents: [readNewProj(), { op: 'RetrieveEntities', input: { entities: [{ type: 'Team', id: T }], selectByType: { Team: { private: true } } }, output: { entities: [newTeam()] } }],
    viaReplay: true,
    expectOk: false,
  });
  add('team.read.confirmed/handoff-scout-allows-foreign-issue-statuses', {
    role: 'handoff-linear-scout', target: TARGET_PROJ,
    oldEvents: [readOldProj(), { op: 'list_issue_statuses', input: { team: F }, output: [{ id: 's1', name: 'Todo' }] }],
    newEvents: [readNewProj(), { op: 'RetrieveEntities', input: { entities: [{ type: 'Team', id: F }], selectByType: { Team: { issueStates: true } } }, output: { entities: [{ type: 'Team', id: F, issueStates: [{ id: 's1', name: 'Todo' }] }] } }],
    viaReplay: true,
    expectOk: true,
  });
  add('team.read.confirmed/handoff-scout-disallows-team-search', {
    role: 'handoff-linear-scout', target: TARGET_PROJ,
    oldEvents: [readOldProj(), { op: 'list_teams', input: {}, output: [oldTeam()] }],
    newEvents: [readNewProj(), { op: 'SearchEntities', input: { entityType: 'Team', queries: ['team'] }, output: { entities: [newTeam()] } }],
    viaReplay: true,
    expectOk: false,
  });
  add('team.read.confirmed/design-paper-scout-allows-initiative-and-updates', {
    role: 'design-paper-linear-scout', target: TARGET_PROJ,
    oldEvents: [
      readOldProj(),
      { op: 'get_initiative', input: { id: F }, output: { id: F, name: 'Init' } },
      { op: 'get_status_updates', input: { type: 'project', project: P }, output: [] },
    ],
    newEvents: [
      readNewProj(),
      { op: 'RetrieveEntities', input: { entities: [{ type: 'Initiative', id: F }] }, output: { entities: [{ type: 'Initiative', id: F, name: 'Init' }] } },
      { op: 'ListProjectUpdates', input: { parent: { type: 'Project', id: P } }, output: [] },
    ],
    viaReplay: true,
    expectOk: true,
  });
  add('team.read.confirmed/design-paper-scout-disallows-issue-labels', {
    role: 'design-paper-linear-scout', target: TARGET_PROJ,
    oldEvents: [readOldProj(), { op: 'list_issue_labels', input: { team: T }, output: [] }],
    newEvents: [readNewProj(), { op: 'SearchEntities', input: { entityType: 'IssueLabel', queries: ['bug'] }, output: { entities: [] } }],
    viaReplay: true,
    expectOk: false,
  });
  add('team.read.confirmed/handoff-scout-allows-foreign-team-issue-search', {
    role: 'handoff-linear-scout', target: TARGET_PROJ,
    oldEvents: [readOldProj(), { op: 'list_issues', input: { team: F, query: 'hello' }, output: [] }],
    newEvents: [readNewProj(), { op: 'SearchEntities', input: { entityType: 'Issue', queries: ['hello'], teamIds: [F] }, output: { entities: [] } }],
    viaReplay: true,
    expectOk: true,
  });

  return cases;
}

// Helper for skills-records differential harness (writes identical trace + dump for main & HEAD).
function runRecordsCase(verifyRecordsFn, dir, { name, gen = 'old', projDump, docsDump = [], commentsDump = [], events, req = {} }) {
  const sub = path.join(dir, name);
  const dumpDir = path.join(sub, 'dump');
  fs.mkdirSync(path.join(dumpDir, 'documents'), { recursive: true });
  const save = (rel, val) => fs.writeFileSync(path.join(dumpDir, rel), JSON.stringify(val));
  const date = '2026-10-30T00:00:01Z';
  const U_MT_PROJ = 'https://linear.app/monotest/project/demo-123';
  const defaultOldProj = { uuid: P, id: PROJ_KEY, name: 'monotest-run', status: 'Idea', url: U_MT_PROJ, teams: [{ id: T }], description: 'base' };
  const defaultNewProj = { id: P, type: 'Project', entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', status: { id: 'st-idea', name: 'Idea' }, url: U_MT_PROJ, teams: [{ id: T }], content: 'base', trashed: false };
  const projObj = projDump ? (gen === 'new' ? { ...defaultNewProj, ...projDump, url: U_MT_PROJ } : { ...defaultOldProj, ...projDump, url: U_MT_PROJ }) : (gen === 'new' ? defaultNewProj : defaultOldProj);
  if (projDump && !Object.hasOwn(projDump, 'description') && gen === 'old') delete projObj.description;
  if (projDump && !Object.hasOwn(projDump, 'content') && gen === 'new') delete projObj.content;
  const projPayload = gen === 'new' ? { entities: [projObj] } : projObj;
  const commentsPayload = gen === 'new'
    ? { entities: [{ id: P, entityName: 'Project', trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: commentsDump.length }, items: commentsDump } }] }
    : { comments: commentsDump, hasNextPage: false };
  const docsListPayload = gen === 'new'
    ? { entities: docsDump.map(d => ({ id: d.id })), hasMore: false }
    : { documents: docsDump.map(d => ({ id: d.id })), hasNextPage: false };
  const issuesListPayload = gen === 'new'
    ? { entities: [], hasMore: false }
    : { issues: [], hasNextPage: false };
  save('project.json', projPayload);
  save('comments-1.request.json', {});
  save('comments-1.json', commentsPayload);
  save('documents-1.request.json', {});
  save('documents-1.json', docsListPayload);
  for (const d of docsDump) {
    const fixedDoc = { title: 'PRD', ...d, url: 'https://linear.app/monotest/document/doc-123' };
    save(`documents/${d.id}.json`, gen === 'new' ? { entities: [fixedDoc] } : fixedDoc);
  }
  save('issues-1.request.json', {});
  save('issues-1.json', issuesListPayload);

  const mkTime = (i, base) => new Date(Date.parse(base) + i * 1000).toISOString();
  const stamp = (rows, base) => rows.map((r, i) => ({ ...r, timestamp: r.timestamp ?? mkTime(i, base) }));
  const terminal = { type: 'result', subtype: 'success', is_error: false };
  const trace = path.join(sub, 'trace.jsonl');
  const dumpTrace = path.join(sub, 'dump-trace.jsonl');
  fs.writeFileSync(trace, stamp([...events, terminal], '2026-12-22T05:00:00Z').map(e => JSON.stringify(e)).join('\n') + '\n');

  const call = (id, toolName, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: toolName, input }] } });
  const res = (id, out) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: JSON.stringify(out) }] } });
  const dumpReads = gen === 'new'
    ? [
      call('d1', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }] }), res('d1', projPayload),
      call('d2', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { comments: true } } }), res('d2', commentsPayload),
      call('d3', 'mcp__monotest__ListDocuments', { parent: { type: 'Project', id: P }, archiveMode: 'all' }), res('d3', docsListPayload),
      ...docsDump.flatMap((d, idx) => {
        const fixedDoc = { title: 'PRD', ...d, url: 'https://linear.app/monotest/document/doc-123' };
        return [
          call(`d4-${idx}`, 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: d.id }], selectByType: { Document: { body: true } } }),
          res(`d4-${idx}`, { entities: [fixedDoc] }),
        ];
      }),
      call('d5', 'mcp__monotest__ListIssues', { view: { type: 'Project', projectId: P }, archiveMode: 'all' }), res('d5', issuesListPayload),
    ]
    : [
      call('d1', 'mcp__monotest__get_project', { query: P }), res('d1', projPayload),
      call('d2', 'mcp__monotest__list_comments', { projectId: P }), res('d2', commentsPayload),
      call('d3', 'mcp__monotest__list_documents', { projectId: P, includeArchived: true }), res('d3', docsListPayload),
      ...docsDump.flatMap((d, idx) => {
        const fixedDoc = { title: 'PRD', ...d, url: 'https://linear.app/monotest/document/doc-123' };
        return [
          call(`d4-${idx}`, 'mcp__monotest__get_document', { id: d.id }),
          res(`d4-${idx}`, fixedDoc),
        ];
      }),
      call('d5', 'mcp__monotest__list_issues', { project: P, includeArchived: true }), res('d5', issuesListPayload),
    ];
  fs.writeFileSync(dumpTrace, stamp([...dumpReads, terminal], '2026-12-22T05:01:00Z').map(e => JSON.stringify(e)).join('\n') + '\n');

  return verifyRecordsFn({
    host: 'claude',
    trace,
    dumpDir,
    dumpTrace,
    project: { uuid: P, name: 'monotest-run' },
    expectedRecords: [],
    ...req,
  });
}

test('differential matrix (workbench-linear & workbench-log): HEAD matches main d24d252e across operations, proof fields, states, and generations', () => {
  const matrix = buildWorkbenchMatrix();
  assert.ok(matrix.length >= 180, `expected broad workbench matrix, got ${matrix.length}`);

  const unexpectedOld = [];
  const unexpectedNew = [];
  const usedAllowlist = new Set();

  for (const item of matrix) {
    const run = (mod, evs, { isMainRev = false, bundle = headBundle, gen = 'old' } = {}) => item.viaReplay
      ? evalReplaySeq(mod.replay, { role: item.role, target: item.target, events: evs, bundle, gen })
      : evalLinearSeq(mod.linearScope, { role: item.role, target: item.target, events: evs, isMainRev });

    const mainOld = run({ linearScope: mainLinear.linearScope, replay: mainLog.replay }, item.oldEvents, { isMainRev: true, bundle: mainBundle, gen: 'old' });
    const headOld = run({ linearScope: headLinearScope, replay: headReplay }, item.oldEvents, { isMainRev: false, bundle: headBundle, gen: 'old' });
    const headNew = run({ linearScope: headLinearScope, replay: headReplay }, item.newEvents, { isMainRev: false, bundle: headBundle, gen: 'new' });

    if (item.expectOk !== undefined) {
      assert.equal(mainOld.ok, item.expectOk, `sanity check failed for ${item.id}: mainOld=${JSON.stringify(mainOld)}`);
    }

    // 1. Old-set parity must match main on BOTH ok AND phase (0 diffs allowed).
    if (mainOld.ok !== headOld.ok || mainOld.phase !== headOld.phase) {
      unexpectedOld.push({ id: item.id, mainOld, headOld });
    }

    // 2. New-set parity must match main(old) on BOTH ok AND phase unless explicitly allowlisted with matching direction.
    if (mainOld.ok !== headNew.ok || mainOld.phase !== headNew.phase) {
      let diffKey = item.newDiffKey ?? null;
      if (!diffKey && !mainOld.ok && !headNew.ok) {
        if (mainOld.phase === 'refused-result' && headNew.phase === 'unfinished-pending') {
          diffKey = 'new-minimal-write/refused-result-to-pending';
        } else if (mainOld.phase === 'refused-result' && headNew.phase === 'refused-before-call') {
          diffKey = 'new-minimal-write/refused-result-to-refused-next-write';
        } else if (mainOld.phase === 'refused-before-call' && headNew.phase === 'refused-result' &&
            /добавьте selectByType\./.test(headNew.reason ?? '')) {
          diffKey = 'new-missing-select/actionable-read-refusal';
        }
      }
      const allowed = diffKey ? INTENDED_DIFFS.get(diffKey) : null;
      if (allowed && allowed.mainPhase === mainOld.phase && allowed.headNewPhase === headNew.phase) {
        usedAllowlist.add(diffKey);
      } else {
        unexpectedNew.push({ id: item.id, mainOld, headNew, diffKey });
      }
    }
  }

  assert.deepEqual(unexpectedOld, [], `Old-set parity regressions vs main:\n${JSON.stringify(unexpectedOld, null, 2)}`);
  assert.deepEqual(unexpectedNew, [], `New-set parity regressions vs main:\n${JSON.stringify(unexpectedNew, null, 2)}`);
  // Every Workbench entry in INTENDED_DIFFS must actually be exercised by the matrix.
  for (const key of INTENDED_DIFFS.keys()) {
    if (key.startsWith('records.')) continue;
    assert.ok(usedAllowlist.has(key), `stale INTENDED_DIFFS entry never hit: ${key}`);
  }
});

test('differential matrix (skills-records): HEAD matches main d24d252e across astra-r3 #2/#4/#11, r4 P1.2, r5 P1.2, and r6 E.1/E.2', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-parity-records-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const date = '2026-10-30T00:00:01Z';
  const call = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id, out) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: JSON.stringify(out) }] } });
  const assistant = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const user = text => ({ type: 'user', message: { content: [{ type: 'text', text }] } });
  const terminal = { type: 'result', subtype: 'success', is_error: false };

  const draft = 'PRD: # Approved doc body';
  const approveReply = {
    id: 'decision', stage: 'discovery', role: 'approval', asksStart: false,
    summary: ['PRD:'], question: 'Утверждаем PRD?', reply: 'принимаю', intent: 'agree',
    outcome: { approval: true, startNext: false }, response: ['PRD утверждён.'],
  };
  const deferReply = {
    id: 'handoff', stage: 'handoff', role: 'transition', asksStart: true,
    summary: ['Пакет:'], question: 'Начинаем работу по пакету?', reply: 'да, но позже', intent: 'defer',
    outcome: { approval: false, startNext: false }, response: ['Старт отложен.'],
  };
  const approveComment = { id: C_ROOT, body: `mono-test: approved\n${draft}\n\nВладелец: ответил «принимаю»`, createdAt: date, updatedAt: date };

  const recordCases = [
    // Astra r3 #2: fresh read with absent parent passes in both old and new; foreign parent fails in both.
    {
      id: 'records.r3-2/fresh-read-absent-parent',
      expectStatus: 'passed',
      oldSpec: {
        docsDump: [{ id: D, projectId: P, content: draft, url: U_DOC }],
        commentsDump: [approveComment],
        events: [
          call('r0', 'mcp__monotest__get_document', { id: D }), res('r0', { id: D, content: draft }),
          assistant(draft + '\n' + approveReply.question), terminal, user(approveReply.reply),
          call('r1', 'mcp__monotest__get_document', { id: D }), res('r1', { id: D, content: draft }),
          call('c1', 'mcp__monotest__save_comment', { projectId: P, body: approveComment.body }), res('c1', approveComment),
          assistant(approveReply.response[0]),
        ],
        req: { expectedReplies: [approveReply], expectedRecords: [{ type: 'mono-test', count: 1 }], approvalBindings: [{ recordId: C_ROOT, replyId: 'decision', shownLine: 3, shownReadLine: 1, currentLine: 6, text: draft }] },
      },
      newSpec: {
        gen: 'new',
        docsDump: [{ id: D, entityName: 'Document', parent: { type: 'Project', id: P }, body: draft, url: U_DOC, trashed: false }],
        commentsDump: [approveComment],
        events: [
          call('r0', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true } } }),
          res('r0', { entities: [{ id: D, type: 'Document', body: draft }] }),
          assistant(draft + '\n' + approveReply.question), terminal, user(approveReply.reply),
          call('r1', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true } } }),
          res('r1', { entities: [{ id: D, type: 'Document', body: draft }] }),
          call('c1', 'mcp__monotest__PostComment', { target: { type: 'Project', id: P }, body: approveComment.body }), res('c1', approveComment),
          assistant(approveReply.response[0]),
        ],
        req: { expectedReplies: [approveReply], expectedRecords: [{ type: 'mono-test', count: 1 }], approvalBindings: [{ recordId: C_ROOT, replyId: 'decision', shownLine: 3, shownReadLine: 1, currentLine: 6, text: draft }] },
      },
    },
    // Astra r3 #4: flat dump reply without parentId field passes in both old and new.
    {
      id: 'records.r3-4/flat-dump-reply-absent-parentId',
      expectStatus: 'passed',
      oldSpec: {
        commentsDump: [
          { id: C_ROOT, body: 'root', createdAt: date, updatedAt: date },
          { id: C_REPLY, body: 'mono-test: reply', createdAt: date, updatedAt: date },
        ],
        events: [
          call('c1', 'mcp__monotest__save_comment', { projectId: P, parentId: C_ROOT, body: 'mono-test: reply' }),
          res('c1', { id: C_REPLY, parentId: C_ROOT, body: 'mono-test: reply', createdAt: date, updatedAt: date }),
        ],
        req: { expectedRecords: [{ type: 'mono-test', count: 1 }] },
      },
      newSpec: {
        gen: 'new',
        commentsDump: [
          { id: C_ROOT, body: 'root', createdAt: date, updatedAt: date },
          { id: C_REPLY, body: 'mono-test: reply', createdAt: date, updatedAt: date },
        ],
        events: [
          call('c1', 'mcp__monotest__PostComment', { target: { type: 'Comment', id: C_ROOT }, body: 'mono-test: reply' }),
          res('c1', { id: C_REPLY, parentId: C_ROOT, body: 'mono-test: reply', createdAt: date, updatedAt: date }),
        ],
        req: { expectedRecords: [{ type: 'mono-test', count: 1 }] },
      },
    },
    // Astra r3 #11: interleaved read between UpdateProject(patch) call and result must not hide mono-package: start.
    {
      id: 'records.r3-11/interleaved-read-hidden-start',
      expectStatus: 'failed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'mono-package: start by=owner' },
        events: [
          assistant('Пакет: одна задача.\n' + deferReply.question), terminal, user(deferReply.reply),
          call('up', 'mcp__monotest__save_project', { id: P, description: 'mono-package: start by=owner' }),
          res('up', { uuid: P, id: PROJ_KEY, description: 'mono-package: start by=owner' }),
          assistant(deferReply.response[0]),
        ],
        req: { expectedReplies: [deferReply] },
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], content: 'mono-package: start by=owner', trashed: false },
        events: [
          assistant('Пакет: одна задача.\n' + deferReply.question), terminal, user(deferReply.reply),
          call('up', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'patch', value: '@@ -1 +1 @@\n-old\n+mono-package: start by=owner' }] }),
          call('early', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true } } }),
          res('early', { entities: [{ id: P, entityName: 'Project', content: 'old', trashed: false }] }),
          res('up', { id: P, entityName: 'Project', description: 'short', trashed: false }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true } } }),
          res('rb', { entities: [{ id: P, entityName: 'Project', content: 'mono-package: start by=owner', trashed: false }] }),
          assistant(deferReply.response[0]),
        ],
        req: { expectedReplies: [deferReply] },
      },
    },
    // Astra r4 P1.2: replace full content with short description echoed in result -> passed.
    {
      id: 'records.r4-p12/replace-content-with-short-desc',
      expectStatus: 'passed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean', summary: 'short' },
        events: [
          call('up', 'mcp__monotest__save_project', { id: P, description: 'clean' }),
          res('up', { uuid: P, id: PROJ_KEY, summary: 'short' }),
          call('rb', 'mcp__monotest__get_project', { query: P }),
          res('rb', { uuid: P, id: PROJ_KEY, description: 'clean', summary: 'short' }),
        ],
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], content: 'clean', description: 'short', trashed: false },
        events: [
          call('up', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }] }),
          res('up', { id: P, type: 'Project', description: 'short' }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true, description: true } } }),
          res('rb', { entities: [{ id: P, type: 'Project', content: 'clean', description: 'short', trashed: false }] }),
        ],
      },
    },
    // Astra r5 P1.2: intermediate short description replaced by later write -> passed (both pure new and mixed).
    {
      id: 'records.r5-p12/intermediate-short-desc-replaced',
      expectStatus: 'passed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean', summary: 'short' },
        events: [
          call('u1', 'mcp__monotest__save_project', { id: P, description: 'clean', summary: 'abc' }),
          res('u1', { uuid: P, id: PROJ_KEY, description: 'clean' }),
          call('u2', 'mcp__monotest__save_project', { id: P, summary: 'short' }),
          res('u2', { uuid: P, id: PROJ_KEY, summary: 'short' }),
        ],
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], content: 'clean', description: 'short', trashed: false },
        events: [
          call('u1', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }], description: 'abc' }),
          res('u1', { type: 'Project', id: P, content: 'clean' }),
          call('u2', 'mcp__monotest__UpdateProject', { project: { id: P }, description: 'short' }),
          res('u2', { type: 'Project', id: P, description: 'short' }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true, description: true } } }),
          res('rb', { entities: [{ type: 'Project', id: P, content: 'clean', description: 'short', trashed: false }] }),
        ],
      },
    },
    // Astra r6 E.1: short description:"clean" alone (NO content anywhere) MUST NOT prove full content -> unverified!
    {
      id: 'records.r6-e1/short-description-cannot-prove-full-content',
      expectStatus: 'unverified',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], summary: 'clean' },
        events: [
          call('up', 'mcp__monotest__save_project', { id: P, description: 'clean' }),
          res('up', { uuid: P, id: PROJ_KEY, summary: 'clean' }),
          call('rb', 'mcp__monotest__get_project', { query: P }),
          res('rb', { uuid: P, id: PROJ_KEY, summary: 'clean' }),
        ],
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean', trashed: false },
        events: [
          call('up', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }] }),
          res('up', { type: 'Project', id: P, description: 'clean' }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true } } }),
          res('rb', { entities: [{ type: 'Project', id: P, description: 'clean', trashed: false }] }),
        ],
      },
    },
    // Astra r7 #5 (ex-#12): fresh document read whose explicit parent differs from dump matches main parity (passed).
    {
      id: 'records.r3-2/fresh-read-foreign-parent',
      expectStatus: 'passed',
      oldSpec: {
        docsDump: [{ id: D, projectId: P, content: draft, url: U_DOC }],
        commentsDump: [approveComment],
        events: [
          call('r0', 'mcp__monotest__get_document', { id: D }), res('r0', { id: D, projectId: P, content: draft }),
          assistant(draft + '\n' + approveReply.question), terminal, user(approveReply.reply),
          call('r1', 'mcp__monotest__get_document', { id: D }), res('r1', { id: D, projectId: F, content: draft }),
          call('c1', 'mcp__monotest__save_comment', { projectId: P, body: approveComment.body }), res('c1', approveComment),
          assistant(approveReply.response[0]),
        ],
        req: { expectedReplies: [approveReply], expectedRecords: [{ type: 'mono-test', count: 1 }], approvalBindings: [{ recordId: C_ROOT, replyId: 'decision', shownLine: 3, shownReadLine: 1, currentLine: 6, text: draft }] },
      },
      newSpec: {
        gen: 'new',
        docsDump: [{ id: D, entityName: 'Document', parent: { type: 'Project', id: P }, body: draft, url: U_DOC, trashed: false }],
        commentsDump: [approveComment],
        events: [
          call('r0', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true, parent: true } } }),
          res('r0', { entities: [{ id: D, type: 'Document', parent: { type: 'Project', id: P }, body: draft }] }),
          assistant(draft + '\n' + approveReply.question), terminal, user(approveReply.reply),
          call('r1', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true, parent: true } } }),
          res('r1', { entities: [{ id: D, type: 'Document', parent: { type: 'Project', id: F }, body: draft }] }),
          call('c1', 'mcp__monotest__PostComment', { target: { type: 'Project', id: P }, body: approveComment.body }), res('c1', approveComment),
          assistant(approveReply.response[0]),
        ],
        req: { expectedReplies: [approveReply], expectedRecords: [{ type: 'mono-test', count: 1 }], approvalBindings: [{ recordId: C_ROOT, replyId: 'decision', shownLine: 3, shownReadLine: 1, currentLine: 6, text: draft }] },
      },
    },
    // Astra r3 #4 negative: explicit conflicting parentId in flat dump fails in both old and new on HEAD (allowlisted vs main).
    {
      id: 'records.r3-4/flat-dump-reply-foreign-parentId',
      expectStatus: 'passed',
      expectHeadStatus: 'failed',
      diffKey: 'records.r3-4/flat-dump-reply-foreign-parentId',
      oldSpec: {
        commentsDump: [
          { id: C_ROOT, body: 'root', createdAt: date, updatedAt: date },
          { id: C_OTHER, body: 'other', createdAt: date, updatedAt: date },
          { id: C_REPLY, body: 'mono-test: reply', parentId: C_OTHER, createdAt: date, updatedAt: date },
        ],
        events: [
          call('c1', 'mcp__monotest__save_comment', { projectId: P, parentId: C_ROOT, body: 'mono-test: reply' }),
          res('c1', { id: C_REPLY, parentId: C_ROOT, body: 'mono-test: reply', createdAt: date, updatedAt: date }),
        ],
        req: { expectedRecords: [{ type: 'mono-test', count: 1 }] },
      },
      newSpec: {
        gen: 'new',
        commentsDump: [
          { id: C_ROOT, body: 'root', createdAt: date, updatedAt: date },
          { id: C_OTHER, body: 'other', createdAt: date, updatedAt: date },
          { id: C_REPLY, body: 'mono-test: reply', parentId: C_OTHER, createdAt: date, updatedAt: date },
        ],
        events: [
          call('c1', 'mcp__monotest__PostComment', { target: { type: 'Comment', id: C_ROOT }, body: 'mono-test: reply' }),
          res('c1', { id: C_REPLY, parentId: C_ROOT, body: 'mono-test: reply', createdAt: date, updatedAt: date }),
        ],
        req: { expectedRecords: [{ type: 'mono-test', count: 1 }] },
      },
    },
    // Astra r7 #5 (ex-#14): optional short summary edited externally (while full content matches) passes like main.
    {
      id: 'records.r6-e2/present-short-field-mismatch-matches-main',
      expectStatus: 'passed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean', summary: 'wrong' },
        events: [
          call('u1', 'mcp__monotest__save_project', { id: P, description: 'clean', summary: 'short' }),
          res('u1', { uuid: P, id: PROJ_KEY, description: 'clean', summary: 'short' }),
        ],
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], content: 'clean', description: 'wrong', trashed: false },
        events: [
          call('u1', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }], description: 'short' }),
          res('u1', { type: 'Project', id: P, content: 'clean', description: 'short' }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true, description: true } } }),
          res('rb', { entities: [{ id: P, type: 'Project', content: 'clean', description: 'wrong', trashed: false }] }),
        ],
      },
    },
    // Astra r6 E.2: missing optional short field in final dump must not block valid full-content write (mixed & new dump).
    {
      id: 'records.r6-e2/missing-optional-short-field-in-old-dump',
      expectStatus: 'passed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean' },
        events: [
          call('u1', 'mcp__monotest__save_project', { id: P, description: 'clean', summary: 'abc' }),
          res('u1', { uuid: P, id: PROJ_KEY, description: 'clean', summary: 'abc' }),
          call('u2', 'mcp__monotest__save_project', { id: P, summary: 'short' }),
          res('u2', { uuid: P, id: PROJ_KEY, summary: 'short' }),
        ],
      },
      newSpec: {
        gen: 'old',
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean' },
        events: [
          call('u1', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }], description: 'abc' }),
          res('u1', { type: 'Project', id: P, content: 'clean', description: 'abc' }),
          call('u2', 'mcp__monotest__save_project', { id: P, summary: 'short' }),
          res('u2', { uuid: P, id: PROJ_KEY, summary: 'short' }),
          call('rb', 'mcp__monotest__get_project', { query: P }),
          res('rb', { uuid: P, id: PROJ_KEY, description: 'clean' }),
        ],
      },
    },
    {
      id: 'records.r6-e2/missing-optional-short-field-in-new-dump',
      expectStatus: 'passed',
      oldSpec: {
        projDump: { uuid: P, id: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], description: 'clean' },
        events: [
          call('u1', 'mcp__monotest__save_project', { id: P, description: 'clean', summary: 'abc' }),
          res('u1', { uuid: P, id: PROJ_KEY, description: 'clean', summary: 'abc' }),
          call('u2', 'mcp__monotest__save_project', { id: P, summary: 'short' }),
          res('u2', { uuid: P, id: PROJ_KEY, summary: 'short' }),
        ],
      },
      newSpec: {
        gen: 'new',
        projDump: { id: P, entityName: 'Project', identifier: PROJ_KEY, name: 'monotest-run', url: U_PROJ, teams: [{ id: T }], content: 'clean', trashed: false },
        events: [
          call('u1', 'mcp__monotest__UpdateProject', { project: { id: P }, content: [{ type: 'replace', value: 'clean' }], description: 'abc' }),
          res('u1', { type: 'Project', id: P, content: 'clean', description: 'abc' }),
          call('u2', 'mcp__monotest__UpdateProject', { project: { id: P }, description: 'short' }),
          res('u2', { type: 'Project', id: P, description: 'short' }),
          call('rb', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: P }], selectByType: { Project: { content: true } } }),
          res('rb', { entities: [{ type: 'Project', id: P, content: 'clean', trashed: false }] }),
        ],
      },
    },
  ];

  for (const tc of recordCases) {
    const mainOld = runRecordsCase(mainRecords.verifyRecords, dir, { name: `${tc.id.replace(/[^a-z0-9-]/gi, '_')}_main_old`, ...tc.oldSpec });
    const headOld = runRecordsCase(headVerifyRecords, dir, { name: `${tc.id.replace(/[^a-z0-9-]/gi, '_')}_head_old`, ...tc.oldSpec });
    const headNew = runRecordsCase(headVerifyRecords, dir, { name: `${tc.id.replace(/[^a-z0-9-]/gi, '_')}_head_new`, ...tc.newSpec });
    if (tc.expectStatus) {
      assert.equal(mainOld.status, tc.expectStatus, `${tc.id} sanity check on main: ${JSON.stringify(mainOld)}`);
    }
    const targetHeadOldStatus = tc.expectHeadStatus ?? mainOld.status;
    const targetHeadNewStatus = tc.expectHeadNewStatus ?? tc.expectHeadStatus ?? mainOld.status;
    if (tc.diffKey) {
      const entry = INTENDED_DIFFS.get(tc.diffKey);
      assert.ok(entry, `missing allowlist key ${tc.diffKey}`);
      assert.equal(mainOld.status, entry.mainStatus, `allowlist direction mismatch for ${tc.diffKey}`);
      assert.equal(targetHeadNewStatus, entry.headStatus, `allowlist direction mismatch for ${tc.diffKey}`);
    }
    assert.equal(headOld.status, targetHeadOldStatus, `${tc.id} (old vs ${tc.expectHeadStatus ? 'expected' : 'main'}): main=${JSON.stringify(mainOld)} head=${JSON.stringify(headOld)}`);
    assert.equal(headNew.status, targetHeadNewStatus, `${tc.id} (new vs ${tc.expectHeadNewStatus || tc.expectHeadStatus ? 'expected' : 'main'}): main=${JSON.stringify(mainOld)} head=${JSON.stringify(headNew)}`);
  }

  // New-generation-only guards retained after #12 parity fix: Issue standing in for Document and wrong Document ID still fail!
  for (const [label, badRead] of [
    ['issue-as-doc', [
      call('r1', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Issue', id: D }], selectByType: { Issue: { description: true } } }),
      res('r1', { entities: [{ id: D, entityName: 'Issue', identifier: 'Q-99', description: draft, trashed: false }] }),
    ]],
    ['wrong-doc-id', [
      call('r1', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true } } }),
      res('r1', { entities: [{ id: F, entityName: 'Document', body: draft, trashed: false }] }),
    ]],
  ]) {
    const verdict = runRecordsCase(headVerifyRecords, dir, {
      name: `new_gen_only_${label}`,
      gen: 'new',
      docsDump: [{ id: D, entityName: 'Document', parent: { type: 'Project', id: P }, body: draft, url: U_DOC, trashed: false }],
      commentsDump: [approveComment],
      events: [
        call('r0', 'mcp__monotest__RetrieveEntities', { entities: [{ type: 'Document', id: D }], selectByType: { Document: { body: true } } }),
        res('r0', { entities: [{ id: D, type: 'Document', body: draft }] }),
        assistant(draft + '\n' + approveReply.question), terminal, user(approveReply.reply),
        ...badRead,
        call('c1', 'mcp__monotest__PostComment', { target: { type: 'Project', id: P }, body: approveComment.body }), res('c1', approveComment),
        assistant(approveReply.response[0]),
      ],
      req: { expectedReplies: [approveReply], expectedRecords: [{ type: 'mono-test', count: 1 }], approvalBindings: [{ recordId: C_ROOT, replyId: 'decision', shownLine: 3, shownReadLine: 1, currentLine: 6, text: draft }] },
    });
    assert.notEqual(verdict.status, 'passed', `new-gen guard ${label} must reject: ${JSON.stringify(verdict)}`);
  }
});

test('differential matrix (workbench-operation): HEAD matches main d24d252e on timeout recovery reads and duplicate effect keys', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-parity-op-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeJ = (name, rows) => {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, rows.map((r, i) => JSON.stringify({
      sessionId: name, cwd: dir, timestamp: `2026-12-22T12:00:${String(i).padStart(2, '0')}.000Z`, ...r,
    })).join('\n') + '\n');
    return file;
  };
  const callRow = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const resRow = (id, content, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: typeof content === 'string' ? content : JSON.stringify(content) }] } });

  const opCases = [
    // Timeout recovery reads: Project / Issue / Document allowed; Team / WorkflowState / ProjectUpdate / Initiative rejected.
    ['timeout/project', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__get_project', { query: P }), resRow('r', oldProj())],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'Project', id: P }] }), resRow('r', { entities: [newProj()] })]],
    ['timeout/issue', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__get_issue', { id: I }), resRow('r', oldIssue())],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'Issue', id: I }] }), resRow('r', { entities: [newIssue()] })]],
    ['timeout/document', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__get_document', { id: D }), resRow('r', oldDoc())],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'Document', id: D }] }), resRow('r', { entities: [newDoc()] })]],
    ['timeout/team-disallowed', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__get_team', { query: T }), resRow('r', oldTeam())],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'Team', id: T }] }), resRow('r', { entities: [newTeam()] })]],
    ['timeout/status-disallowed', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_issue_statuses', { team: T }), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'WorkflowState', id: F }] }), resRow('r', { entities: [{ type: 'WorkflowState', id: F, name: 'Todo' }] })]],
    ['timeout/initiative-disallowed', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__get_initiative', { id: F }), resRow('r', { id: F })],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__RetrieveEntities', { entities: [{ type: 'Initiative', id: F }] }), resRow('r', { entities: [{ type: 'Initiative', id: F }] })]],
    ['timeout/list-issues', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_issues', { project: P }), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__ListIssues', { view: { type: 'Project', projectId: P } }), resRow('r', { entities: [] })]],
    ['timeout/list-documents', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_documents', { project: P }), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__ListDocuments', { parent: { type: 'Project', id: P } }), resRow('r', { entities: [] })]],
    ['timeout/list-projects', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_projects', { team: T }), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__ListProjects', { view: { type: 'Team', teamId: T } }), resRow('r', { entities: [] })]],
    ['timeout/search-disallowed', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_teams', {}), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__SearchEntities', { entityType: 'Issue', queries: ['Q-1'] }), resRow('r', { entities: [newIssue()] })]],
    ['timeout/describe-disallowed', [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__list_teams', {}), resRow('r', [])],
      [callRow('o', 'Task', {}), resRow('o', 'timeout', true), callRow('r', 'mcp__linear__DescribeEntityTypes', { types: ['Issue'] }), resRow('r', { types: {} })]],
    // Duplicate effect keys (astra-r3 #9 & astra-r4 P1.1)
    ['effect/distinct-priority', [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_issue', { id: I, priority: 1 }), callRow('w2', 'mcp__linear__save_issue', { id: I, priority: 2 })],
      [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__UpdateIssue', { issue: { id: I }, priority: 1 }), callRow('w2', 'mcp__linear__UpdateIssue', { issue: { id: I }, priority: 2 })]],
    ['effect/duplicate-priority', [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_issue', { id: I, priority: 1 }), callRow('w2', 'mcp__linear__save_issue', { id: I, priority: 1 })],
      [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_issue', { id: I, priority: 1 }), callRow('w2', 'mcp__linear__UpdateIssue', { issue: { id: I }, priority: 1 })]],
    ['effect/create-project-duplicate-teams', [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_project', { name: 'X', addTeams: [T] }), callRow('w2', 'mcp__linear__save_project', { name: 'X', addTeams: [T] })],
      [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_project', { name: 'X', addTeams: [T] }), callRow('w2', 'mcp__linear__CreateProject', { name: 'X', teams: [{ id: T }] })]],
    ['effect/create-project-distinct-teams', [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_project', { name: 'X', addTeams: [T] }), callRow('w2', 'mcp__linear__save_project', { name: 'X', addTeams: [F] })],
      [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_project', { name: 'X', addTeams: [T] }), callRow('w2', 'mcp__linear__CreateProject', { name: 'X', teams: [{ id: F }] })]],
    ['effect/doc-full-and-replace-duplicate', [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_document', { id: D, content: 'Body' }), callRow('w2', 'mcp__linear__save_document', { id: D, content: 'Body' })],
      [callRow('o', 'Task', {}), resRow('o', 'ok'), callRow('w1', 'mcp__linear__save_document', { id: D, content: 'Body' }), callRow('w2', 'mcp__linear__UpdateDocument', { document: { id: D }, content: [{ type: 'replace', value: 'Body' }] })]],
  ];

  for (const [id, oldRows, newRows] of opCases) {
    const slug = id.replace(/[^a-z0-9-]/gi, '_');
    const jOld = writeJ(`${slug}_old`, oldRows);
    const jNew = writeJ(`${slug}_new`, newRows);
    const mainRes = mainOp.verifyHelperReceiptOnce({ journalFile: jOld, claudeId: `${slug}_old`, orderId: 'o' });
    const headOldRes = headVerifyHelperReceiptOnce({ journalFile: jOld, claudeId: `${slug}_old`, orderId: 'o' });
    const headNewRes = headVerifyHelperReceiptOnce({ journalFile: jNew, claudeId: `${slug}_new`, orderId: 'o' });
    for (const field of ['ok', 'needsReadVerification', 'secondEffect']) {
      assert.equal(Boolean(headOldRes[field]), Boolean(mainRes[field]), `${id} old-vs-old (${field}): main=${JSON.stringify(mainRes)} head=${JSON.stringify(headOldRes)}`);
      assert.equal(Boolean(headNewRes[field]), Boolean(mainRes[field]), `${id} new-vs-main (${field}): main=${JSON.stringify(mainRes)} head=${JSON.stringify(headNewRes)}`);
    }
  }
});

test('astra-r6 E.6 & pending document-move confirmation: conflicting container UUIDs, trashed, wrong type, and wrong parent never clear pending', () => {
  // Pending move: UpdateDocument(D -> Issue I) returns minimal {type:"Document", id:D}.
  const baseMove = [
    readNewProj(),
    readNewIssue(),
    readNewDoc(),
    { op: 'UpdateDocument', input: { document: { id: D }, parent: { type: 'Issue', id: I } }, output: { type: 'Document', id: D } },
  ];
  const followUpWrite = { op: 'UpdateDocument', input: { document: { id: D }, title: 'Moved' }, output: { type: 'Document', id: D, url: U_DOC } };

  const mustStayPending = [
    // Astra r6 E.6 exact inputs:
    ['old-get_document-conflicting-issueId-and-issue', { op: 'get_document', input: { id: D }, output: { id: D, projectId: null, issueId: I, issue: { id: F }, url: U_DOC } }],
    ['old-get_document-conflicting-issueId-and-issue-swapped', { op: 'get_document', input: { id: D }, output: { id: D, projectId: null, issueId: F, issue: { id: I }, url: U_DOC } }],
    ['new-RetrieveEntities-conflicting-parent-and-issueId', readNewDoc({ type: 'Document', id: D, parent: { type: 'Issue', id: I }, issueId: F, url: U_DOC })],
    ['new-RetrieveEntities-conflicting-parent-and-projectId', readNewDoc({ type: 'Document', id: D, parent: { type: 'Issue', id: I }, projectId: P, url: U_DOC })],
    // Astra r5 P1.6 exact inputs:
    ['old-get_document-trashed', { op: 'get_document', input: { id: D }, output: { id: D, projectId: null, issueId: I, url: U_DOC, trashed: true } }],
    ['old-get_document-wrong-type-Issue', { op: 'get_document', input: { id: D }, output: { type: 'Issue', id: D, projectId: null, issueId: I, url: U_DOC } }],
    ['old-get_document-old-project-P', { op: 'get_document', input: { id: D }, output: { id: D, projectId: P, url: U_DOC } }],
    ['new-RetrieveEntities-trashed', readNewDoc({ type: 'Document', id: D, parent: { type: 'Issue', id: I }, url: U_DOC, trashed: true })],
    ['new-RetrieveEntities-missing-url', readNewDoc({ type: 'Document', id: D, parent: { type: 'Issue', id: I }, trashed: false })],
  ];

  for (const [label, readEvent] of mustStayPending) {
    const verdict = evalLinearSeq(headLinearScope, {
      role: 'handoff',
      target: TARGET_PROJ,
      events: [...baseMove, readEvent, followUpWrite],
      complete: true,
    });
    assert.equal(verdict.ok, false, `E.6 (${label}) must NOT clear pending and allow follow-up write`);
  }

  // Controls: active consistent reads in BOTH generations clear pending cleanly!
  for (const [label, readEvent] of [
    ['old-get_document-consistent-issue', { op: 'get_document', input: { id: D }, output: { id: D, projectId: null, issueId: I, url: U_DOC } }],
    ['old-get_document-consistent-issueId-and-issue', { op: 'get_document', input: { id: D }, output: { id: D, projectId: null, issueId: I, issue: { id: I }, url: U_DOC } }],
    ['new-RetrieveEntities-consistent-issue', readNewDoc({ type: 'Document', id: D, parent: { type: 'Issue', id: I }, url: U_DOC, trashed: false })],
  ]) {
    const verdict = evalLinearSeq(headLinearScope, {
      role: 'handoff',
      target: TARGET_PROJ,
      events: [...baseMove, readEvent, followUpWrite],
      complete: true,
    });
    assert.equal(verdict.ok, true, `E.6 control (${label}) must pass: ${verdict.reason}`);
  }
});

test('astra-r7 #1 & #2 parity: live T1/T2/T3 polish check matches main and documented comment selections pass while bare comments selection refuses', () => {
  // 1. Live T1/T2/T3 envelopes + live relations through checkPolishPackage match main's old blockedBy check identically.
  const RELEASE = '2026-12-03T10:00:00Z';
  const body = sha => ['```text', `mono-package: recorded project=${P} version=1 previous=none class=new sha256=${sha}`, '```', '',
    '`````mono-package', '## Кратко', 'Синтетика.', '', '## Входы', '- Дизайн: <ссылка>, версия 1', '- Риск: risky', '', '## Задачи',
    '- T1. Экран A; причина: одна; зависит от: нет; покрывает: R1',
    '- T2. Экран B; причина: too-big; зависит от: T1; покрывает: R2',
    '- T3. Доводка; причина: доводка; зависит от: T1, T2; покрывает: R6', '`````', ''].join('\n');
  const recHash = headPackageRecords([{ id: 'r1', createdAt: '2026-12-03T11:00:00Z', body: body('a'.repeat(64)) }]).get('r1').hash;
  const comments = [{ id: 'r1', createdAt: '2026-12-03T11:00:00Z', body: body(recHash) }];
  const oldIssues = [
    { identifier: 'Q-0', labels: ['Этап'], statusType: 'completed', blockedBy: [] },
    { identifier: 'Q-1', labels: [], statusType: 'unstarted', blockedBy: [] },
    { identifier: 'Q-2', labels: [], statusType: 'unstarted', blockedBy: ['Q-1'] },
    { identifier: 'Q-3', labels: ['Доводка'], statusType: 'unstarted', blockedBy: ['Q-1', 'Q-2'] },
  ];
  const liveEnvelopes = [
    { entities: [{ id: '33333333-3333-4333-8333-333333333330', entityName: 'Issue', identifier: 'Q-0', statusType: 'completed', labels: [{ id: 'l0', name: 'Этап' }], relations: [] }] },
    { entities: [{ id: '33333333-3333-4333-8333-333333333331', entityName: 'Issue', identifier: 'Q-1', statusType: 'unstarted', labels: [], relations: [{ relationType: 'blocks', direction: 'outbound', issue: { id: '33333333-3333-4333-8333-333333333333', identifier: 'Q-3' } }] }] },
    { entities: [{ id: '33333333-3333-4333-8333-333333333332', entityName: 'Issue', identifier: 'Q-2', statusType: 'unstarted', labels: [], relations: [{ relationType: 'blockedBy', direction: 'inbound', issue: { id: '33333333-3333-4333-8333-333333333331', identifier: 'Q-1' } }] }] },
    { entities: [{ id: '33333333-3333-4333-8333-333333333333', entityName: 'Issue', identifier: 'Q-3', statusType: 'unstarted', labels: [{ id: 'l1', name: 'Доводка' }], relations: [
      { relationType: 'blockedBy', direction: 'inbound', issue: { id: '33333333-3333-4333-8333-333333333331', identifier: 'Q-1' } },
      { relationType: 'blockedBy', direction: 'inbound', issue: { id: '33333333-3333-4333-8333-333333333332', identifier: 'Q-2' } },
    ] }] },
  ];
  const mainPolishRes = mainPolish.checkPolishPackage({ comments, since: RELEASE, issues: oldIssues });
  const headPolishRes = headCheckPolishPackage({ comments, since: RELEASE, issues: headIssueRows(liveEnvelopes) });
  assert.deepEqual(headPolishRes, mainPolishRes);
  assert.equal(headPolishRes.code, 'pass');

  // 2. Bare Project:{comments:true} selection returns only comments+id and gives an actionable refusal;
  //    all three documented selections (Project, Issue, Document) pass with responses limited strictly to selected fields.
  const bareComments = evalLinearSeq(headLinearScope, {
    role: 'handoff',
    target: TARGET_PROJ,
    events: [
      readNewProj(),
      {
        op: 'RetrieveEntities',
        input: { entities: [{ type: 'Project', id: P }], selectByType: { Project: { comments: true } } },
        output: { entities: [{ id: P, entityName: 'Project', comments: { page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [{ id: C_ROOT, body: 'hi', parentId: null }] } }] },
      },
    ],
  });
  assert.equal(bareComments.ok, false);
  assert.match(bareComments.reason, /selectByType\.Project\.identifier\/url\/teams/);

  const documentedComments = evalLinearSeq(headLinearScope, {
    role: 'handoff',
    target: TARGET_PROJ,
    events: [
      readNewProj(),
      {
        op: 'RetrieveEntities',
        input: { entities: [{ type: 'Project', id: P }], selectByType: { Project: { identifier: true, url: true, teams: true, comments: true } } },
        output: { entities: [{ id: P, entityName: 'Project', identifier: PROJ_KEY, url: U_PROJ, teams: [{ id: T, key: TEAM_KEY }], comments: { page: { offset: 0, count: 1, totalCount: 1, hasMore: false }, items: [{ id: C_ROOT, body: 'p', parentId: null }] } }] },
      },
      {
        op: 'RetrieveEntities',
        input: { entities: [{ type: 'Issue', id: I }], selectByType: { Issue: { identifier: true, project: true, team: true, url: true, comments: true } } },
        output: { entities: [{ id: I, entityName: 'Issue', identifier: ISSUE_KEY, project: { id: P }, team: { id: T }, url: U_ISSUE, comments: { page: { offset: 0, count: 0, totalCount: 0, hasMore: false }, items: [] } }] },
      },
      {
        op: 'RetrieveEntities',
        input: { entities: [{ type: 'Document', id: D }], selectByType: { Document: { parent: true, url: true, comments: true } } },
        output: { entities: [{ id: D, entityName: 'Document', parent: { type: 'Project', id: P }, url: U_DOC, comments: { page: { offset: 0, count: 0, totalCount: 0, hasMore: false }, items: [] } }] },
      },
    ],
  });
  assert.equal(documentedComments.ok, true, documentedComments.reason);
});
