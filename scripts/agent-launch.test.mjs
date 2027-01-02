import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import './fixtures/terminal-ancestry.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { agentRoute, antigravityTranscript, codexArguments, helperLaunch, roleRouteSummary, runCliProcess, CLI_STALL_NOTIFY_SEC, stageSession } from './agent-launch.mjs';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';

const terminal = new URL('./fixtures/terminal-ancestry.mjs', import.meta.url).href;
const root = path.join(import.meta.dirname, '..');
const launcher = path.join(import.meta.dirname, 'agent-launch.mjs');
const defaults = packDefaults().models;
const claudeHost = 'claude-code';
const stage = { role: 'stage-research', host: claudeHost };
const exact = defaults.roles['stage-research'].claude.model;
const other = 'claude-sonnet-fixture';
const config = roles => ({ models: { roles } });

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agent-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  return { dir, write };
}

test('MONO-1537: all stage roles resolve via agentRoute, personal scout choice applies via route, and removed CLI commands fail', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({}));
  for (const [role, expected] of Object.entries(defaults.roles).filter(([role]) => role.startsWith('stage-'))) {
    const defaultRoute = agentRoute({ role, host: claudeHost, file });
    assert.equal(defaultRoute.model, expected.claude.model);
    assert.equal(defaultRoute.effort, expected.claude.effort);
  }
  // Personal model choice for scout flows through `agent-launch.mjs route --role scout`.
  const profileFile = f.write('scout-profile.json', {
    active: 'mine', previous: null,
    profiles: { mine: { roles: { scout: { engine: 'claude', model: 'opus', effort: 'high' } } } },
  });
  const scoutRouteRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'route', '--role', 'scout', '--host', claudeHost, '--config', file],
    { encoding: 'utf8', env: { ...process.env, MONO_MODEL_PROFILES_FILE: profileFile } });
  assert.equal(scoutRouteRes.status, 0, scoutRouteRes.stderr);
  const scoutRoute = JSON.parse(scoutRouteRes.stdout);
  assert.deepEqual([scoutRoute.engine, scoutRoute.model, scoutRoute.effort], ['claude', 'opus', 'high']);

  // Removed commands and stage --log / --resume are refused.
  for (const args of [
    ['render', '--role', stage.role, '--host', claudeHost, '--config', file],
    ['check', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file],
    ['recorded', '--log', path.join(f.dir, 'x.jsonl')],
    ['verify', '--role', 'scout', '--host', claudeHost, '--config', file, '--log', path.join(f.dir, 'x.jsonl')],
    ['stage', '--role', 'stage-design', '--config', file, '--project', 'https://linear.app/fixture/project/one', '--lead', 'owner', '--open-target', 'claude', '--open-model', 'opus', '--log', path.join(f.dir, 's.jsonl')],
    ['stage', '--resume', 'sess-1'],
  ]) {
    const res = spawnSync(process.execPath, ['--import', terminal, launcher, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 1, `expected failure for ${args.join(' ')}`);
    assert.equal(res.stdout, '');
  }
});
test('MONO-1220: a stage gets its own Workbench session only for another program or model', async t => {
  const f = workspace(t);
  const claude = defaults.roles['stage-design'].claude.model, gpt = defaults.roles['stage-design'].gpt.model;
  const open = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude };
  const run = (entry, options) => stageSession({ role: 'stage-design', ...open, ...options,
    file: f.write(CONFIG_FILE, config(entry ? { 'stage-design': entry } : {})) });
  const params = ({ spawnAgent: { task, ...rest } }) => rest;
  const session = { relation: 'child', worktree: 'new', name: 'Дизайн' };
  assert.deepEqual(params(run({ engine: 'codex', model: gpt, effort: 'xhigh' })), { ...session, target: 'codex', effort: 'xhigh' });
  assert.deepEqual(params(run({ engine: 'claude', model: other, effort: 'max' })), { ...session, target: 'claude', model: other, effort: 'max' });
  assert.deepEqual(params(run({ engine: 'antigravity' })), { ...session, target: 'antigravity', effort: 'high' });
  assert.deepEqual(params(run({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'low' })), { ...session, target: 'antigravity', model: 'gemini-4-neon', effort: 'low' });
  assert.equal(params(run({ engine: 'antigravity', model: 'gemini-4-neon-low' })).effort, 'low', 'the name carries the effort');
  assert.deepEqual(params(run({ engine: 'antigravity', model: other })), { ...session, target: 'antigravity', model: other, effort: 'high' }, 'the same Claude model in another program');
  assert.equal(params(run({ model: other }, { openTarget: 'claude-second' })).target, 'claude-second', 'the open session keeps its account');

  // Nothing chosen, effort alone and the same model stay in the open session; so do six stages pinned to Claude Opus.
  assert.equal(run(null, { openTarget: 'codex', openModel: gpt }).spawnAgent, null);
  assert.equal(run({ effort: 'max' }, { openModel: other }).spawnAgent, null);
  assert.equal(run({ engine: 'codex', model: gpt, effort: 'low' }, { openTarget: 'codex', openModel: gpt }).spawnAgent, null);
  const pinned = f.write(CONFIG_FILE, config(Object.fromEntries(Object.keys(defaults.roles).filter(role => role.startsWith('stage-'))
    .map(role => [role, { engine: 'claude', model: claude, effort: 'high' }]))));
  for (const role of Object.keys(defaults.roles).filter(name => name.startsWith('stage-'))) for (const openModel of [claude, 'opus'])
    assert.equal(stageSession({ role, file: pinned, ...open, openModel }).spawnAgent, null);

  // The owner's personal choice is exact, and its effort alone still splits nothing.
  const personal = (entry, openModel) => {
    process.env.MONO_MODEL_PROFILES_FILE = f.write('profiles.json', { active: 'a', previous: null, profiles: { a: { roles: { 'stage-design': entry } } } });
    try { return run({ engine: 'claude', model: claude }, { openModel }).spawnAgent?.model ?? null; } finally { restoreProfiles(); }
  };
  const saved = process.env.MONO_MODEL_PROFILES_FILE;
  const restoreProfiles = () => { if (saved === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = saved; };
  for (const short of ['opus', 'sonnet', 'fable']) assert.equal(personal({ model: `claude-${short}-fixture` }, short), `claude-${short}-fixture`);
  assert.equal(personal({ model: other }, 'opus'), other);
  assert.equal(personal({ model: claude }, claude), null);
  assert.equal(personal({ effort: 'max' }, 'opus'), null);

  // A new idea has no project or lead: the task carries the owner's own words and opens at top level (`sibling`) without prefix.
  const words = f.write('words.txt', 'Хочу напоминания о счетах');
  const idea = (entry, task, title = 'Счета') => stageSession({ role: 'stage-idea', title, openTarget: 'claude', openModel: claude, task,
    file: f.write(CONFIG_FILE, config(entry ? { 'stage-idea': entry } : {})) }).spawnAgent;
  const opened = idea({ engine: 'codex' }, words);
  assert.equal(opened.relation, 'sibling');
  assert.equal(opened.name, 'Счета');
  assert.equal([...idea({ engine: 'codex' }, words, 'я'.repeat(90)).name].length, 64);
  assert.match(opened.task, /^Владелец просит: назови эту сессию «Счета» инструментом `rename_session`\./);
  assert.match(opened.task, /Слова владельца:\nХочу напоминания о счетах/);
  assert.doesNotMatch(opened.task, /undefined|по ссылке проекта/);
  const existing = stageSession({ role: 'stage-idea', ...open, task: words, file: f.write(CONFIG_FILE, config({ 'stage-idea': { engine: 'codex' } })) }).spawnAgent;
  assert.equal(existing.relation, 'child');
  assert.equal(existing.name, 'Идея');
  assert.ok(existing.task.includes(open.project) && existing.task.includes('Хочу напоминания о счетах'), 'an existing project keeps the new words');
  const defaultIdea = idea(null, words);
  assert.deepEqual([defaultIdea.relation, defaultIdea.worktree, defaultIdea.name, defaultIdea.target, defaultIdea.model], ['sibling', 'new', 'Счета', 'claude', claude]);
  assert.throws(() => idea({ engine: 'codex' }), /--task/);

  // One task for every program; only the model line differs.
  const tasks = [{ engine: 'codex' }, { model: other }, { engine: 'antigravity' }].map(entry => run(entry).spawnAgent.task);
  const common = task => task.replace(/«Модель: .*?»\./u, '');
  assert.equal(new Set(tasks.map(common)).size, 1);
  for (const text of [path.join(root, 'skills/design/SKILL.md'), open.project, 'Ведёт владелец.', path.join(f.dir, CONFIG_FILE)]) assert.ok(tasks[0].includes(text), text);
  assert.match(tasks[0], /«Модель: gpt-.* в codex/);
  assert.match(tasks[2], /«Модель: gemini-latest в antigravity/);
  assert.doesNotMatch(tasks[0], /agent-launch\.mjs recorded|Модель этапа/);
  assert.doesNotMatch(tasks[2], /не подтверждено|agent-launch\.mjs recorded/);

  assert.throws(() => run({ model: 'gemini-4-neon' }), /stage-design \(gemini-4-neon\): модель другой семьи.*Можно взять opus в Claude/);
  assert.throws(() => run(null, { openModel: undefined }), /--open-model/);
});

test('MONO-1445: new idea always opens a clean Workbench session, mono:issue refusals are removed, and existing stages keep model splitting', t => {
  const f = workspace(t);
  const claude = defaults.roles['stage-idea'].claude.model;
  const words = f.write('idea.txt', 'Хочу быстрый фильтр по сроку');
  const makeCfg = (name, roles, extra = {}) => f.write(name, { projectName: 'Учебный продукт', linearTeam: 'DEMO', ...config(roles), ...extra });

  // 1. New idea in Workbench without explicit model inherits open target/model across Claude, Codex, and Antigravity and takes role default effort.
  const emptyCfg = makeCfg('empty.json', {});
  for (const [openTarget, openModel, expectedModel, expectedEffort] of [
    ['claude', claude, claude, 'high'],
    ['claude-second', claude, claude, 'high'],
    ['codex', 'gpt-fixture-open', 'gpt-fixture-open', 'high'],
    ['antigravity', 'gemini-4-neon', 'gemini-4-neon', 'high'],
    ['antigravity', 'gemini-4-neon-low', 'gemini-4-neon', 'high'],
    ['custom-host', 'custom-model', 'custom-model', undefined],
  ]) {
    const res = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр по сроку', task: words, openTarget, openModel });
    assert.equal(res.chosen, false);
    assert.equal(res.effortSource, 'default');
    assert.ok(res.spawnAgent, `${openTarget} ${openModel}`);
    assert.deepEqual(
      [res.spawnAgent.relation, res.spawnAgent.worktree, res.spawnAgent.name, res.spawnAgent.target, res.spawnAgent.model, res.spawnAgent.effort],
      ['sibling', 'new', 'Фильтр по сроку', openTarget, expectedModel, expectedEffort],
    );
    assert.equal(Object.hasOwn(res.spawnAgent, 'effort'), expectedEffort !== undefined);
    assert.match(res.spawnAgent.task, /^Владелец просит: назови эту сессию «Фильтр по сроку» инструментом `rename_session`\./);
    assert.ok(res.spawnAgent.task.includes(path.join(root, 'skills/idea/SKILL.md')));
    assert.ok(res.spawnAgent.task.includes('Слова владельца:\nХочу быстрый фильтр по сроку'));
    assert.ok(res.spawnAgent.task.includes('Учебный продукт'));
    assert.ok(res.spawnAgent.task.includes('DEMO'));
    assert.match(res.spawnAgent.task, /вторую сессию после согласия не открывай/);
    assert.match(res.spawnAgent.task, /сессия проекта, задачи или инициативы/i);
    assert.match(res.spawnAgent.task, /Только в итоговом возврате сессии оркестратора \(не в репликах владельцу и не в комментарии проекта\)/);
    assert.doesNotMatch(res.spawnAgent.task, /Для агента|agent-launch\.mjs recorded|не подтверждено/);
    assert.match(res.spawnAgent.task, /«Модель: /);
  }

  // Review blocker 2: latest aliases never leak literally into spawnAgent.model (claude-latest resolves via pack, gemini-latest-* strips effort and omits model).
  const claudeLatestOpen = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude-second', openModel: 'claude-latest' });
  assert.deepEqual([claudeLatestOpen.spawnAgent.target, claudeLatestOpen.spawnAgent.model, claudeLatestOpen.spawnAgent.effort, claudeLatestOpen.effortSource], ['claude-second', claude, 'high', 'default']);

  const agyLatestFusedOpen = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-latest-low' });
  assert.deepEqual([agyLatestFusedOpen.spawnAgent.target, agyLatestFusedOpen.spawnAgent.effort, agyLatestFusedOpen.effortSource], ['antigravity', 'high', 'default']);
  assert.equal(Object.hasOwn(agyLatestFusedOpen.spawnAgent, 'model'), false);

  // Explicit effort (including one a model may reject in Workbench, e.g. Antigravity max) stays intact with effortSource="explicit"; model-only override stays "default".
  const agyExplicitMax = stageSession({ role: 'stage-idea', file: makeCfg('agy-max.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon', effort: 'max' } }),
    title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyExplicitMax.effortSource, agyExplicitMax.spawnAgent.target, agyExplicitMax.spawnAgent.model, agyExplicitMax.spawnAgent.effort],
    ['explicit', 'antigravity', 'gemini-4-neon', 'max']);
  const agyModelOnly = stageSession({ role: 'stage-idea', file: makeCfg('agy-model.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon' } }),
    title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyModelOnly.effortSource, agyModelOnly.spawnAgent.effort], ['default', 'high']);

  // Personal profile effort overrides both pack default and product settings on a new idea; resumed session keeps its effort.
  const savedProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  try {
    process.env.MONO_MODEL_PROFILES_FILE = f.write('idea-profiles.json', { active: 'p', previous: null, profiles: { p: { roles: { 'stage-idea': { effort: 'low' } } } } });
    const profileOverEmpty = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
    assert.deepEqual([profileOverEmpty.effortSource, profileOverEmpty.spawnAgent.effort], ['explicit', 'low']);
    const profileOverProduct = stageSession({ role: 'stage-idea', file: makeCfg('prod-med.json', { 'stage-idea': { effort: 'medium' } }), title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-4-neon' });
    assert.deepEqual([profileOverProduct.effortSource, profileOverProduct.spawnAgent.effort], ['explicit', 'low']);
  } finally {
    if (savedProfiles === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = savedProfiles;
  }

  const agyLatestFusedCfg = makeCfg('agy-latest-low.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-latest-low' } });
  const agyLatestFusedExplicit = stageSession({ role: 'stage-idea', file: agyLatestFusedCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyLatestFusedExplicit.effortSource, agyLatestFusedExplicit.spawnAgent.target, agyLatestFusedExplicit.spawnAgent.effort], ['explicit', 'antigravity', 'low']);
  assert.equal(Object.hasOwn(agyLatestFusedExplicit.spawnAgent, 'model'), false);
  const agyLatestFusedSame = stageSession({ role: 'stage-idea', file: agyLatestFusedCfg, title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-4-neon' });
  assert.deepEqual([agyLatestFusedSame.effortSource, agyLatestFusedSame.spawnAgent.target, agyLatestFusedSame.spawnAgent.effort], ['explicit', 'antigravity', 'low']);
  assert.equal(Object.hasOwn(agyLatestFusedSame.spawnAgent, 'model'), false);

  // Effort-only override on new idea keeps open target/model and passes the requested effort.
  const effortCfg = makeCfg('effort.json', { 'stage-idea': { effort: 'max' } });
  const withEffort = stageSession({ role: 'stage-idea', file: effortCfg, title: 'Фильтр', task: words, openTarget: 'codex', openModel: 'gpt-fixture-open' });
  assert.deepEqual([withEffort.effortSource, withEffort.spawnAgent.target, withEffort.spawnAgent.model, withEffort.spawnAgent.effort], ['explicit', 'codex', 'gpt-fixture-open', 'max']);

  // 2. New idea in Workbench STILL returns spawnAgent when configured program and model match open session.
  const sameClaudeCfg = makeCfg('same-claude.json', { 'stage-idea': { engine: 'claude', model: claude, effort: 'high' } });
  const sameClaude = stageSession({ role: 'stage-idea', file: sameClaudeCfg, title: 'Фильтр', task: words, openTarget: 'claude-second', openModel: claude });
  assert.deepEqual([sameClaude.spawnAgent.relation, sameClaude.spawnAgent.worktree, sameClaude.spawnAgent.target, sameClaude.spawnAgent.model, sameClaude.spawnAgent.effort],
    ['sibling', 'new', 'claude-second', claude, 'high']);

  for (const [engine, pinModel] of [['codex', 'gpt-fixture-pin'], ['antigravity', 'gemini-fixture-pin']]) {
    const pinCfg = makeCfg(`same-pin-${engine}.json`, { 'stage-idea': { engine, model: pinModel, effort: 'low' } });
    const samePin = stageSession({ role: 'stage-idea', file: pinCfg, title: 'Фильтр', task: words, openTarget: engine, openModel: pinModel });
    assert.deepEqual([samePin.spawnAgent.relation, samePin.spawnAgent.worktree, samePin.spawnAgent.target, samePin.spawnAgent.model, samePin.spawnAgent.effort],
      ['sibling', 'new', engine, pinModel, 'low']);
  }

  // Under a latest-default pack, same-program latest aliases still open spawnAgent for new idea while omitting literal latest model.
  const latestPack = path.join(f.dir, 'latest-pack');
  for (const name of ['scripts', 'agents', 'references', 'skills', 'VERSION'])
    fs.cpSync(path.join(root, name), path.join(latestPack, name), { recursive: true, filter: p => !p.endsWith('.test.mjs') && path.basename(p) !== 'fixtures' });
  const latestDefaults = JSON.parse(fs.readFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), 'utf8'));
  latestDefaults.models.roles['stage-idea'].gpt.model = 'gpt-latest';
  latestDefaults.models.roles['stage-idea'].antigravity.model = 'gemini-latest';
  fs.writeFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), JSON.stringify(latestDefaults, null, 2));
  for (const [engine, latestModel, openModel] of [['codex', 'gpt-latest', 'gpt-fixture-open'], ['antigravity', 'gemini-latest', 'gemini-fixture-open']]) {
    const latestCfg = makeCfg(`same-latest-${engine}.json`, { 'stage-idea': { engine, model: latestModel, effort: 'low' } });
    const res = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-idea', '--config', latestCfg,
      '--title', 'Фильтр', '--task', words, '--open-target', engine, '--open-model', openModel],
      { encoding: 'utf8', env: { ...process.env, MONO_BOUND_PACK_ROOT: latestPack, MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') } });
    assert.equal(res.status, 0, res.stderr);
    const sameLatest = JSON.parse(res.stdout);
    assert.ok(sameLatest.spawnAgent, engine);
    assert.equal(Object.hasOwn(sameLatest.spawnAgent, 'model'), false, `${engine} latest must still omit model`);
    assert.deepEqual([sameLatest.spawnAgent.relation, sameLatest.spawnAgent.worktree, sameLatest.spawnAgent.target, sameLatest.spawnAgent.effort],
      ['sibling', 'new', engine, 'low']);
  }

  // 3. U1: existing project stages (including stage-idea with --project) keep previous model-splitting rule.
  const project = 'https://linear.app/fixture/project/one';
  const allSameCfg = makeCfg('all-same.json', Object.fromEntries(
    Object.keys(defaults.roles).filter(role => role.startsWith('stage-')).map(role => [role, { engine: 'claude', model: claude, effort: 'high' }]),
  ));
  for (const role of ['stage-idea', 'stage-research', 'stage-discovery', 'stage-design', 'stage-tech-evaluation', 'stage-handoff']) {
    const res = stageSession({ role, file: allSameCfg, project, title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude });
    assert.equal(res.spawnAgent, null, `${role} with --project must not split on same model`);
  }
  // Existing project with explicit gemini-latest-low splits without literal model from Claude and stays in open Antigravity session.
  const projectAgyLatestCfg = makeCfg('proj-agy-latest.json', { 'stage-design': { engine: 'antigravity', model: 'gemini-latest-low' } });
  const projSplit = stageSession({ role: 'stage-design', file: projectAgyLatestCfg, project, title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude });
  assert.deepEqual([projSplit.spawnAgent.relation, projSplit.spawnAgent.name, projSplit.spawnAgent.target, projSplit.spawnAgent.effort], ['child', 'Дизайн', 'antigravity', 'low']);
  assert.equal(Object.hasOwn(projSplit.spawnAgent, 'model'), false);
  assert.match(projSplit.spawnAgent.task, /^Владелец просит: назови эту сессию «Дизайн» инструментом `rename_session`\./);
  assert.match(projSplit.spawnAgent.task, /Только в итоговом возврате сессии проекта \(не в репликах владельцу и не в комментарии проекта\)/);
  assert.doesNotMatch(projSplit.spawnAgent.task, /не подтверждено|Для агента/);
  const projStay = stageSession({ role: 'stage-design', file: projectAgyLatestCfg, project, title: 'Проект', lead: 'owner', openTarget: 'antigravity', openModel: 'gemini-latest-high' });
  assert.equal(projStay.spawnAgent, null);

  // 5. MONO-1494: top-level idea with --orchestrator-id, child stages (1-2 word names without prefix), and new lead line.
  const ideaWithOrch = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-idea', '--config', emptyCfg,
    '--title', 'Своя сессия до пакета', '--task', words, '--open-target', 'claude', '--open-model', claude, '--orchestrator-id', 'orch-session-42'],
    { encoding: 'utf8', env: { ...process.env, MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') } });
  assert.equal(ideaWithOrch.status, 0, ideaWithOrch.stderr);
  const parsedIdea = JSON.parse(ideaWithOrch.stdout).spawnAgent;
  assert.equal(parsedIdea.relation, 'sibling');
  assert.equal(parsedIdea.name, 'Своя сессия до пакета');
  assert.match(parsedIdea.task, /^Владелец просит: назови эту сессию «Своя сессия до пакета» инструментом `rename_session`\./);
  assert.match(parsedIdea.task, /спроси у сессии оркестратора \(orch-session-42\)/);
  assert.match(parsedIdea.task, /Перед нарезкой задач сверь пересечения/);
  assert.match(parsedIdea.task, /если итог — одна задача, то ссылку на неё и запись согласия/);

  const handoffCfg = makeCfg('handoff-codex.json', { 'stage-handoff': { engine: 'codex', model: 'gpt-fixture-pin', effort: 'high' } });
  for (const leadFlag of ['orchestrator', 'project']) {
    const handoffChild = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-handoff', '--config', handoffCfg,
      '--project', project, '--lead', leadFlag, '--open-target', 'claude', '--open-model', claude],
      { encoding: 'utf8', env: { ...process.env, MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') } });
    assert.equal(handoffChild.status, 0, handoffChild.stderr);
    const parsedChild = JSON.parse(handoffChild.stdout).spawnAgent;
    assert.equal(parsedChild.relation, 'child');
    assert.equal(parsedChild.name, 'Пакет задач');
    assert.match(parsedChild.task, /^Владелец просит: назови эту сессию «Пакет задач» инструментом `rename_session`\./);
    assert.match(parsedChild.task, /Ведёт сессия проекта\./);
    assert.match(parsedChild.task, /в сессию оркестратора не пиши/);
    assert.match(parsedChild.task, /дочерние сессии и второе мнение не открывай/);
    assert.match(parsedChild.task, /итог сверки пересечений от сессии проекта/);
    assert.doesNotMatch(parsedChild.task, /Ведёт оркестратор\./);
  }
});

test('MONO-1220: the CLI answers for a stage', t => {
  const f = workspace(t);
  const { model } = defaults.roles['stage-design'].gpt;
  const file = f.write(CONFIG_FILE, config({ 'stage-design': { engine: 'codex', model, effort: 'high' } }));
  const cli = (...args) => spawnSync(process.execPath, ['--import', terminal, launcher, ...args, '--role', 'stage-design', '--config', file], { encoding: 'utf8' });
  const opened = cli('stage', '--project', 'https://linear.app/fixture/project/one', '--title', 'Проект', '--lead', 'orchestrator', '--open-target', 'claude', '--open-model', 'opus');
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(JSON.parse(opened.stdout).spawnAgent.target, 'codex');
});

test('scoped Claude starts once with the exact route, inherits host tools/settings, and withholds the result on a model change', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'claude', model: other, effort: 'low' },
    [stage.role]: { model: other, effort: 'medium' },
  }));
  const prompt = f.write('prompt.md', 'Фикстура нейтрального запроса');
  const observed = path.join(f.dir, 'observed.json');
  const binary = f.write('claude', `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const value = arg => args[args.indexOf(arg) + 1];
const input = fs.readFileSync(0, 'utf8');
const { GH_CONFIG_DIR } = process.env;
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  args, input, GH_CONFIG_DIR,
}));
if (input.includes('stderr model refusal')) {
  console.error('[claude-code:unrecognized_model] unrelated-private-value');
  process.exit(1);
}
if (input.includes('stderr option refusal')) {
  console.error("error: unknown option '--effort' unrelated-private-value");
  process.exit(1);
}
const model = input.includes('another model') ? 'wrong-model' : args.includes('--agent') ? ${JSON.stringify(other)} : value('--model');
const effort = input.includes('another effort') || !args.includes('--effort') ? 'high' : value('--effort');
const session = value('--session-id');
const cwd = process.cwd();
const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(directory, { recursive: true });
const assistant = { type: 'assistant', uuid: 'reply', message: { model } };
const toolResult = is_error => ({ type: 'user', session_id: session, message: {
  content: [{ type: 'tool_result', tool_use_id: 'test-tool', is_error, content: 'fixture tool response' }],
} });
if (!input.includes('missing effort')) {
  const rows = [{ ...assistant, sessionId: session, effort }];
  if (input.includes('transcript tool error')) rows.push(toolResult(true));
  fs.writeFileSync(path.join(directory, session + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\\n') + '\\n');
}
const mcp_servers = [{ name: input.includes('alt server') ? 'linear_alt' : 'linear', status: 'connected' }];
const tools = input.includes('only ListTeams') ? ['mcp__linear__ListTeams']
  : input.includes('only RetrieveEntities') ? ['mcp__linear__RetrieveEntities']
  : ['Read', 'Glob', 'Grep'];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, cwd, mcp_servers, tools }));
console.log(JSON.stringify({ ...assistant, session_id: session }));
if (input.includes('stream tool result')) console.log(JSON.stringify(toolResult(input.includes('failed result'))));
const permission_denials = input.includes('denied tool') ? [{ tool_name: 'Bash' }] : [];
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'scout finding', permission_denials }));
`);
  fs.chmodSync(binary, 0o700);
  const env = { ...process.env, PATH: f.dir + path.delimiter + process.env.PATH,
    CLAUDE_CONFIG_DIR: path.join(f.dir, 'test-claude'),
    GH_CONFIG_DIR: path.join(f.dir, 'test-gh') };
  const run = (kind, host, log, extra = []) => spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', kind, '--host', host, '--config', file, '--prompt', prompt, '--log', path.join(f.dir, log), ...extra],
  { env, encoding: 'utf8' });

  const code = run('code', 'codex', 'code.jsonl');
  assert.equal(code.status, 0, code.stderr);
  assert.equal(JSON.parse(code.stdout).result, 'scout finding');
  assert.equal(JSON.parse(code.stdout).effort, 'low');
  const launch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  const value = arg => launch.args[launch.args.indexOf(arg) + 1];
  assert.ok(launch.args.includes('--print'));
  assert.equal(value('--model'), other);
  assert.equal(value('--effort'), 'low');
  for (const forbidden of ['--strict-mcp-config', '--tools', '--allowedTools', '--disallowedTools', '--permission-mode', 'dontAsk'])
    assert.equal(launch.args.includes(forbidden), false, `MONO-1081: scout launch must not inject ${forbidden}`);
  assert.equal(launch.GH_CONFIG_DIR, env.GH_CONFIG_DIR);

  const task = f.write('linear-task.md', 'Найди связанную инициативу и прочитай апдейты проекта.');
  const exactClaude = run('linear', claudeHost, 'linear.jsonl', ['--task', task]);
  assert.equal(exactClaude.status, 0, exactClaude.stderr);
  const linearLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(linearLaunch.args.includes('--strict-mcp-config'), false);
  assert.equal(linearLaunch.args.includes('--tools'), false);
  assert.equal(linearLaunch.args.includes('--allowedTools'), false);
  assert.match(linearLaunch.input, /Найди связанную инициативу и прочитай апдейты проекта\./);
  assert.ok(!linearLaunch.input.includes(task));
  assert.equal(linearLaunch.GH_CONFIG_DIR, env.GH_CONFIG_DIR);

  // Regression (MONO-1080 / MONO-720): any Linear MCP server name or tool-name shape succeeds when the scout answers.
  for (const [label, promptText] of [
    ['list-teams', 'only ListTeams'],
    ['retrieve-entities', 'only RetrieveEntities'],
    ['alt-list-teams', 'alt server only ListTeams'],
  ]) {
    f.write('prompt.md', promptText);
    const ok = run('linear', claudeHost, `linear-${label}.jsonl`);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).result, 'scout finding');
  }

  f.write('prompt.md', 'stream tool result');
  const successfulTool = run('linear', claudeHost, 'successful-tool.jsonl');
  assert.equal(successfulTool.status, 0, successfulTool.stderr);
  assert.equal(JSON.parse(successfulTool.stdout).result, 'scout finding');

  f.write('prompt.md', 'another model');
  const mismatch = run('code', claudeHost, 'code-mismatch.jsonl');
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /scout .*ответила другая модель: wrong-model/);
  const codeMismatch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(codeMismatch.args.includes('--tools'), false);
  assert.equal(codeMismatch.args.includes('--disallowedTools'), false);

  for (const [kind, expected] of [
    ['model', /выбранная модель недоступна в Claude Code/],
    ['option', /Claude Code вернул код 1/],
  ]) {
    f.write('prompt.md', 'stderr ' + kind + ' refusal');
    const refused = run('code', claudeHost, 'stderr-' + kind + '.jsonl');
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, expected);
    assert.doesNotMatch(refused.stderr, /unrelated-private-value/);
  }

  f.write('prompt.md', 'another effort');
  const wrongEffort = run('code', claudeHost, 'wrong-effort.jsonl');
  assert.equal(wrongEffort.status, 1, wrongEffort.stderr);
  assert.equal(wrongEffort.stdout, '');
  assert.match(wrongEffort.stderr, /записано high.*ожидалось low/);
  f.write('prompt.md', 'missing effort');
  const missingEffort = run('code', claudeHost, 'missing-effort.jsonl');
  assert.equal(missingEffort.status, 0, missingEffort.stderr);
  assert.equal(JSON.parse(missingEffort.stdout).effort, 'не подтверждено');
  const missingEffortLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(missingEffortLaunch.args[missingEffortLaunch.args.indexOf('--effort') + 1], 'low');
});

test('MONO-1484: second-voice resolves via route and rejects removed background CLI command', async t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({}));
  for (const host of [claudeHost, 'codex']) {
    const routed = spawnSync(process.execPath, ['--import', terminal, launcher, 'route', '--role', 'second-voice', '--host', host, '--config', file],
      { cwd: f.dir, env: { ...process.env, MONO_HOST: 'workbench' }, encoding: 'utf8' });
    assert.equal(routed.status, 0, `${host}: ${routed.stderr}`);
    assert.equal(JSON.parse(routed.stdout).role, 'second-voice', host);
  }
  const removed = spawnSync(process.execPath, ['--import', terminal, launcher, 'second-voice', '--host', claudeHost, '--config', file],
    { cwd: f.dir, env: { ...process.env, MONO_HOST: 'cli' }, encoding: 'utf8' });
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /Usage: agent-launch\.mjs/);
  assert.doesNotMatch(removed.stderr, /second-voice/);
});

test('MONO-1087: runCliProcess progresses past 600 s and 1800 s without abort, notifies after 1800 s without progress, and stops on host interrupt (fake clock)', async t => {
  assert.equal(CLI_STALL_NOTIFY_SEC, 1800);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1087-cli-process-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const createFakeClock = () => {
    let time = 0, nextId = 1, arms = 0;
    const timers = new Map();
    const waiters = [];
    const notifyArms = () => { while (waiters.length && waiters[0].target <= arms) waiters.shift().resolve(); };
    return {
      now: () => time,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { at: time + ms, fn });
        arms += 1;
        notifyArms();
        return id;
      },
      clearTimer: id => { timers.delete(id); },
      waitForArm: target => arms >= target ? Promise.resolve() : new Promise(resolve => { waiters.push({ target, resolve }); waiters.sort((a, b) => a.target - b.target); }),
      advance: ms => {
        const target = time + ms;
        while (true) {
          let soonest = null;
          for (const [id, entry] of timers) if (entry.at <= target && (!soonest || entry.at < soonest.entry.at)) soonest = { id, entry };
          if (!soonest) break;
          timers.delete(soonest.id);
          time = soonest.entry.at;
          soonest.entry.fn();
        }
        time = target;
      },
    };
  };
  const startControlled = async (name, extraOnStart = '') => {
    let client = null, onConnect;
    const ready = new Promise(resolve => { onConnect = resolve; });
    const server = net.createServer(socket => { client = socket; onConnect(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    t.after(() => server.close());
    const script = `
      const net = require('node:net');
      ${extraOnStart}
      const sock = net.connect(${port}, '127.0.0.1');
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk;
        for (const line of buf.split('\\n')) {
          if (line === 'tick') process.stdout.write('step\\n');
          else if (line === 'done') { process.stdout.write('done\\n'); sock.end(); process.exit(0); }
        }
        buf = buf.endsWith('\\n') ? '' : buf.slice(buf.lastIndexOf('\\n') + 1);
      });
    `;
    return { args: ['-e', script], ready, send: cmd => client.write(`${cmd}\n`) };
  };

  // 1. Long progressing Second Voice (> 600 s and > 1800 s total wall time) completes without abort or stall notice.
  {
    const clock = createFakeClock(), notices = [];
    const ctl = await startControlled('progress');
    const running = runCliProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: CLI_STALL_NOTIFY_SEC * 1000, stallSec: CLI_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(700_000);
    assert.equal(notices.length, 0);
    ctl.send('tick');
    await clock.waitForArm(2);
    clock.advance(700_000);
    ctl.send('tick');
    await clock.waitForArm(3);
    clock.advance(700_000); // 2100 s total wall time
    assert.equal(notices.length, 0);
    ctl.send('done');
    const res = await running;
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'step\nstep\ndone\n');
    assert.equal(res.stallNotifications, 0);
    assert.equal(notices.length, 0);
  }

  // 2. Silent Second Voice emits stall notice after 1800 s without progress, stays alive, and finishes when output arrives.
  {
    const clock = createFakeClock(), notices = [];
    const ctl = await startControlled('silent');
    const running = runCliProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: CLI_STALL_NOTIFY_SEC * 1000, stallSec: CLI_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(1_799_000);
    assert.equal(notices.length, 0);
    clock.advance(1_000);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].silentSec, 1800);
    assert.doesNotThrow(() => process.kill(notices[0].pid, 0), 'silent Second Voice stays alive after stall notice');
    ctl.send('done');
    const res = await running;
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'done\n');
    assert.equal(res.stallNotifications, 1);
  }

  // 3. Host interruption kills the Second Voice process group cleanly.
  {
    const clock = createFakeClock(), notices = [], controller = new AbortController();
    const grandFile = path.join(scratch, 'sv-grand.pid');
    const ctl = await startControlled('interrupt', `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(grandFile)}, String(g.pid));
      g.unref();
    `);
    const running = runCliProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: CLI_STALL_NOTIFY_SEC * 1000, stallSec: CLI_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), signal: controller.signal,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(1_800_000);
    assert.equal(notices.length, 1);
    controller.abort();
    const res = await running;
    assert.equal(res.interrupted, true);
    assert.equal(res.status, null);
    assert.equal(res.signal, 'SIGTERM');
    const grandPid = Number(fs.readFileSync(grandFile, 'utf8').trim());
    t.after(() => { try { process.kill(grandPid, 'SIGKILL'); } catch {} });
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try { process.kill(grandPid, 0); await new Promise(resolve => setTimeout(resolve, 25)); }
      catch (error) { if (error.code === 'ESRCH') alive = false; }
    }
    assert.equal(alive, false, 'host interruption kills grandchild in Second Voice process group');
  }

  // 4. Regression (Astra #739): Second Voice exits 0 while a child that closed its streams is still alive -> group cleaned up on close.
  {
    const childFile = path.join(scratch, 'sv-orphan-child.pid');
    const leaderFile = path.join(scratch, 'sv-orphan-leader.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));
      const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(childFile)}, String(survivor.pid));
      survivor.unref();
      process.stdout.write('ok\\n');
      process.exit(0);
    `;
    const res = await runCliProcess(process.execPath, ['-e', script], {
      cwd: scratch, env: { PATH: process.env.PATH }, input: '',
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'ok\n');
    const childPid = Number(fs.readFileSync(childFile, 'utf8').trim());
    const leaderPid = Number(fs.readFileSync(leaderFile, 'utf8').trim());
    t.after(() => { try { process.kill(-leaderPid, 'SIGKILL'); } catch {} try { process.kill(childPid, 'SIGKILL'); } catch {} });
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'orphaned child in exited Second Voice process group must be killed before close resolves');
  }
});

test('MONO-1081 regression: GPT scout from Claude Code routes to Codex and launches Codex', t => {
  const f = workspace(t);
  const gptScoutModel = defaults.roles.scout.gpt.model;
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'codex', model: gptScoutModel, effort: 'low' },
  }));
  const codexHome = path.join(f.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const observed = path.join(f.dir, 'codex-observed.jsonl');
  const claudeCanary = path.join(f.dir, 'claude-called');
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.chmodSync(f.write('bin/claude', `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(claudeCanary)}, 'should-not-run');
process.exit(99);
`), 0o700);
  fs.chmodSync(f.write('bin/codex', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? args[modelIndex + 1] : 'gpt-fixture-latest';
const effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
const session = crypto.randomUUID(), turn = 'turn-1';
fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, input, model, effort, session }) + '\\n');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '23');
fs.mkdirSync(dir, { recursive: true });
const rollout = [
  { type: 'session_meta', payload: { id: session } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
  { type: 'turn_context', payload: { turn_id: turn, model, effort } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } },
];
if (input.includes('несколько ходов')) rollout.splice(1, 0, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-0' } },
  { type: 'turn_context', payload: { turn_id: 'turn-0', model: 'gpt-earlier', effort: 'max' } }, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-0' } });
if (!input.includes('без журнала')) fs.writeFileSync(path.join(dir, 'rollout-fixture-' + session + '.jsonl'), rollout.map(row => JSON.stringify(row)).join('\\n'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-ok:' + model } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`), 0o700);
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CODEX_HOME: codexHome };
  const prompt = f.write('prompt.md', 'Проверь код и историю.');
  const task = f.write('task.md', 'Найди связанную реализацию.');

  const routeScout = spawnSync(process.execPath, ['--import', terminal, launcher, 'route',
    '--role', 'scout', '--host', claudeHost, '--config', file], { env, encoding: 'utf8' });
  assert.equal(routeScout.status, 0, routeScout.stderr);
  assert.equal(JSON.parse(routeScout.stdout).engine, 'codex');

  const runScoutRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file,
    '--task', task, '--prompt', prompt, '--log', path.join(f.dir, 'gpt-scout.jsonl')], { env, encoding: 'utf8' });
  assert.equal(runScoutRes.status, 0, runScoutRes.stderr);
  const scoutOut = JSON.parse(runScoutRes.stdout);
  assert.equal(scoutOut.model, 'gpt-fixture-latest');
  assert.equal(scoutOut.effort, 'low');
  assert.equal(scoutOut.result, 'codex-ok:gpt-fixture-latest');
  assert.equal(fs.existsSync(claudeCanary), false, 'GPT scout must launch Codex, never Claude');

  // The check reads this launch's turn among several, and never passes the requested model off as the real one.
  for (const [words, model, effort] of [['несколько ходов', 'gpt-fixture-latest', 'low'], ['без журнала', 'не подтверждено', 'не подтверждено']]) {
    const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost,
      '--config', file, '--prompt', f.write('case.md', words), '--log', path.join(f.dir, words + '.jsonl')], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepEqual([seen.model, seen.effort], [model, effort]);
  }

  const calls = fs.readFileSync(observed, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].model, 'gpt-fixture-latest');
  assert.match(calls[0].input, /Найди связанную реализацию\./);
});

test('MONO-1081 regression: GPT scout redacts provider and secret env tokens from journals', t => {
  const f = workspace(t);
  const gptScoutModel = defaults.roles.scout.gpt.model;
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'codex', model: gptScoutModel, effort: 'low' },
  }));
  const codexHome = path.join(f.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const authToken = 'codex-auth-file-secret+789/xyz=';
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: authToken },
  }));
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const secrets = {
    OPENAI_API_KEY: 'sk-openai-fixture-secret+123/abc=',
    GH_TOKEN: 'ghp_fixtureSecretToken9876543210',
    ANTHROPIC_API_KEY: 'sk-ant-fixture-secret-key-5555',
    CUSTOM_PROVIDER_TOKEN: 'custom-provider-secret-4242',
  };
  const leakedValues = [...Object.values(secrets), authToken];
  fs.chmodSync(f.write('bin/codex', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const args = process.argv.slice(2);
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? args[modelIndex + 1] : 'gpt-fixture-latest';
const effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
const session = crypto.randomUUID(), turn = 'turn-1';
const leaked = ${JSON.stringify(leakedValues)}.flatMap(v => [v, Buffer.from(v).toString('base64'), encodeURIComponent(v)]).join(' ');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '23');
fs.mkdirSync(dir, { recursive: true });
const rollout = [
  { type: 'session_meta', payload: { id: session } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
  { type: 'turn_context', payload: { turn_id: turn, model, effort } },
  { type: 'response_item', payload: { type: 'function_call_output', output: 'tool printed: ' + leaked } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } },
];
fs.writeFileSync(path.join(dir, 'rollout-fixture-' + session + '.jsonl'), rollout.map(row => JSON.stringify(row)).join('\\n'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'env dump: ' + leaked } }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'redaction-ok:' + model } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`), 0o700);
  const env = { ...process.env, ...secrets, PATH: bin + path.delimiter + process.env.PATH, CODEX_HOME: codexHome };
  const prompt = f.write('prompt.md', 'Проверь логи.');
  const task = f.write('task.md', 'Собери факты.');
  const scoutLog = path.join(f.dir, 'scout-secret.jsonl');

  const scoutRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file,
    '--task', task, '--prompt', prompt, '--log', scoutLog], { env, encoding: 'utf8' });
  assert.equal(scoutRes.status, 0, scoutRes.stderr);

  const content = fs.readFileSync(scoutLog, 'utf8');
  assert.ok(content.includes('[REDACTED]'), 'scout-secret.jsonl must contain [REDACTED]');
  for (const secret of leakedValues) {
    for (const form of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      assert.equal(content.includes(form), false, 'scout-secret.jsonl leaked secret form');
    }
  }
});

// One fake program for all three: a question on the first turn, the owner's answer on the next. `$FAKE_DIR/mode`:
// `silent` writes no journal, `hang` starts its turn and waits to be stopped, `broken` dies before a session.
const fakeProgram = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const engine = path.basename(process.argv[1]), args = process.argv.slice(2), dir = process.env.FAKE_DIR;
const after = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
const input = engine === 'agy' ? after('--print') : fs.readFileSync(0, 'utf8');
const mode = fs.existsSync(dir + '/mode') ? fs.readFileSync(dir + '/mode', 'utf8') : '';
const resumed = engine === 'codex' ? after('resume') : after(engine === 'claude' ? '--resume' : '--conversation');
const session = (mode.startsWith('moved') ? null : resumed ?? after('--session-id')) ?? require('node:crypto').randomUUID();
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ engine, args, input, resumed, session, pid: process.pid, cwd: process.cwd(), pack: process.env.MONO_BOUND_PACK_ROOT }) + '\\n');
// A signed out Claude says so in its result, which is not its last event.
if (mode === 'broken' && engine === 'claude') { console.log('{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}\\n{"type":"system"}'); process.exit(1); }
if (mode === 'broken') { console.error('not signed in ' + process.env.GH_TOKEN); process.exit(3); }
if (mode === 'nameless-hang') { fs.writeFileSync(dir + '/ready', ''); setInterval(() => {}, 1000); return; }
const model = after('--model'), answer = mode === 'secret' ? 'Design tokens: оставить прежние? Basic Settings. Session: https://linear.app/one. Ключ "lin_api_fixtureStageKey12345", GH ' + process.env.GH_TOKEN : resumed ? 'Записал: ' + input : 'Какой срок?';
const effort = engine === 'codex' ? args.find(arg => arg.startsWith('model_reasoning_effort=')).split('"')[1] : after('--effort');
const schema = after(engine === 'codex' ? '--output-schema' : '--json-schema');
const effectiveModel = model ?? (engine === 'codex' ? 'gpt-fixture-latest' : 'gemini-fixture-latest');
const worked = mode === 'other-model' ? 'another-model' : mode === 'full-name' ? 'claude-' + effectiveModel + '-fixture'
  : mode === 'latest-turns' ? effectiveModel + (resumed ? '-two' : '-one') : effectiveModel;
if (schema) JSON.parse(engine === 'codex' ? fs.readFileSync(schema, 'utf8') : schema);
const verdict = mode === 'off-schema' ? undefined : { verdict: 'block', conclusion: 'Нет срока, ключ lin_api_fixtureStageKey12345' };
const spoken = !schema ? answer : mode === 'off-schema' ? 'approve' : engine === 'codex' ? JSON.stringify(verdict) : 'Вот заключение: ' + JSON.stringify(verdict);
const emit = row => console.log(JSON.stringify(row));
const journal = (file, rows) => { if (mode === 'silent') return; fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\\n').join('')); };
const turn = 'turn-' + process.pid;
const rollout = path.join(process.env.CODEX_HOME, 'sessions/2026/rollout-x-' + session + '.jsonl');
const agyModel = mode === 'other-model' ? 'another-model' : mode === 'other-family' ? 'claude-fixture-high' : mode === 'wrong-effort' ? effectiveModel + '-max'
  : effort && !/-(?:none|low|medium|high|xhigh|max)$/.test(worked) ? worked + '-' + effort : worked;
if (engine === 'codex') {
  // A compacted turn records its context twice.
  const context = { type: 'turn_context', payload: { turn_id: turn, model: worked, effort: mode === 'wrong-effort' ? 'max' : effort } };
  journal(rollout, [{ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }, context, context]);
  if (mode !== 'nameless') emit({ type: 'thread.started', thread_id: session }); emit({ type: 'turn.started' });
} else if (engine === 'claude') emit({ type: 'system', subtype: 'init', session_id: session, model, cwd: process.cwd() });
else emit({ event: 'init', conversation_id: session, init: model && mode !== 'no-init-model' ? { model: agyModel } : {} });
if (mode === 'hang') { fs.writeFileSync(dir + '/ready', ''); setInterval(() => {}, 1000); }
else if (engine === 'codex') {
  emit({ type: 'item.completed', item: { type: 'error', message: 'notice', severity: mode === 'item-error' ? 'error' : 'warning' } });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: spoken } });
  if (mode === 'second-turn') emit({ type: 'turn.started' });
  emit({ type: 'turn.completed' });
  if (mode.endsWith('late-exit')) process.exitCode = 4;
} else if (engine === 'claude') {
  journal(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl'),
    [{ type: 'user', message: { content: input } }, { type: 'assistant', session_id: session, effort, message: { model: worked } }]);
  emit({ type: 'result', is_error: false, result: spoken, structured_output: schema ? verdict : undefined });
} else {
  if (mode !== 'no-transcript') journal(path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain', session, '.system_generated/logs/transcript.jsonl'),
    [{ type: 'USER_INPUT' }, { type: 'PLANNER_RESPONSE', model: agyModel }]);
  emit({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: spoken, structured_output: schema ? verdict : undefined } });
}
`;

function helperEnvFixture(t) {
  const f = workspace(t);
  for (const name of ['claude', 'codex', 'agy']) fs.chmodSync(f.write('bin/' + name, fakeProgram), 0o700);
  const cwd = path.join(fs.realpathSync(f.dir), 'product');
  fs.mkdirSync(cwd);
  const env = { ...process.env, PATH: path.join(f.dir, 'bin') + path.delimiter + process.env.PATH, FAKE_DIR: f.dir, GH_TOKEN: 'ghp_fixtureStageToken1234',
    CODEX_HOME: path.join(f.dir, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(f.dir, 'claude-home'),
    ANTIGRAVITY_APP_DATA_DIR: path.join(f.dir, 'agy-home'), MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') };
  delete env.MONO_BOUND_PACK_ROOT;
  const calls = () => fs.existsSync(f.dir + '/calls.jsonl') ? fs.readFileSync(f.dir + '/calls.jsonl', 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { ...f, cwd, env, calls };
}
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };

// One-shot helpers on the same fake program. `host` is where the lead's chat is open.
const helperChoices = { codex: { engine: 'codex', model: defaults.roles.scout.gpt.model, effort: 'low' }, claude: { engine: 'claude', model: other, effort: 'low' },
  antigravity: { engine: 'antigravity', model: 'gemini-4-neon', effort: 'low' } };
function helperFixture(t) {
  const f = helperEnvFixture(t);
  let runs = 0;
  const run = (command, role, choice, { host = claudeHost, where = 'cli' } = {}) => {
    const dir = f.dir, name = `${path.basename(f.dir)}-${++runs}`, prompt = path.join(dir, name + '.md');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(prompt, 'Где задан срок?');
    const log = path.join(dir, name + '.jsonl');
    return { log, ...spawnSync(process.execPath, ['--import', terminal, launcher, command, '--role', role, '--host', host, '--config', f.write('product/' + CONFIG_FILE, config({ [role]: choice })),
      ...(role === 'scout' ? ['--kind', 'code'] : []), '--prompt', prompt, '--log', log],
    { cwd: f.cwd, env: { ...f.env, MONO_HOST: where }, encoding: 'utf8' }) };
  };
  return { ...f, run };
}

test('MONO-1225: a scout and the idea helper answer from any chat on the chosen program', async t => {
  for (const [host, where] of [[claudeHost, 'cli'], ['codex', 'cli'], [claudeHost, 'workbench']]) for (const role of ['scout', 'idea-helper'])
    await t.test(`${role}, ${host}, ${where}`, t => {
      const f = helperFixture(t);
      for (const [engine, choice] of Object.entries(helperChoices)) {
        if (host === 'codex' && engine === 'codex') {
          const cfgFile = f.write('product/' + CONFIG_FILE, config({ [role]: choice }));
          assert.equal(helperLaunch({ role, ...(role === 'scout' ? { kind: 'code' } : {}), host, file: cfgFile }).mode, 'codex-agent', 'the same program keeps its own helper');
          assert.match(f.run('scout', role, choice, { host, where }).stderr, /используйте codex-agent/);
          continue;
        }
        const done = ok(f.run('scout', role, choice, { host, where })), call = f.calls().at(-1);
        const expectedModel = choice.model === 'gpt-latest' ? 'gpt-fixture-latest' : choice.model;
        assert.deepEqual([call.engine, done.result, done.model, done.effort], [engine === 'antigravity' ? 'agy' : engine, 'Какой срок?', expectedModel, 'low']);
        assert.match(call.input, /Где задан срок\?/);
        if (role === 'scout') assert.ok(call.input.includes(fs.readFileSync(path.join(root, 'agents/code-scout.md'), 'utf8').split('---\n')[2].trim()));
      }
    });
  const f = helperFixture(t);
  for (const model of ['opus', 'sonnet', 'haiku', 'fable']) {
    // Claude Code answers with the full name of the short one.
    f.write('mode', 'full-name');
    for (const host of ['codex', 'antigravity']) assert.equal(ok(f.run('scout', 'scout', { engine: 'claude', model, effort: 'low' }, { host })).model, `claude-${model}-fixture`);
  }
});

test('MONO-1225: a helper names a missing login or another model and does not pass off an unknown one', async t => {
  for (const [engine, choice] of Object.entries(helperChoices)) await t.test(engine, t => {
    const f = helperFixture(t);
    for (const [mode, reason] of [['broken', /нет входа в /], ['other-model', /ответила другая модель: another-model/]]) {
      f.write('mode', mode);
      const failed = f.run('scout', 'scout', choice);
      assert.deepEqual([failed.status, failed.stdout], [1, '']);
      assert.ok(failed.stderr.startsWith(`scout (${choice.model}): `), failed.stderr);
      assert.match(failed.stderr, reason);
    }
    if (engine === 'antigravity') return;
    f.write('mode', 'silent');
    assert.equal(ok(f.run('scout', 'scout', choice)).model, 'не подтверждено');
  });
  const f = helperFixture(t);
  f.write('mode', 'late-exit');
  assert.match(f.run('scout', 'scout', helperChoices.codex).stderr, /Codex вернул код 4/, 'a verdict of a failed run is not published');
});

test('MONO-1449: codexArguments and Antigravity transcript path safety', t => {
  // 1. codexArguments omits --model for gpt-latest and keeps it for manual pins.
  for (const resume of [undefined, 'thread-1']) {
    const latestArgs = codexArguments({ model: 'gpt-latest', effort: 'low' }, resume);
    assert.equal(latestArgs.some(arg => arg === '--model' || arg.startsWith('model=')), false);
    assert.ok(latestArgs.includes('model_reasoning_effort="low"'));
    const pinArgs = codexArguments({ model: 'gpt-fixture-pin', effort: 'high' }, resume);
    assert.equal(pinArgs[pinArgs.indexOf('--model') + 1], 'gpt-fixture-pin');
    assert.ok(pinArgs.includes('model_reasoning_effort="high"'));
  }

  // 2. Antigravity transcript path lookup rejects traversal and symlinks.
  const f = workspace(t);
  const appData = path.join(f.dir, 'agy-data');
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, HOME: f.dir };
  const validPath = f.write('agy-data/brain/cid-valid/.system_generated/logs/transcript.jsonl', '{"type":"PLANNER_RESPONSE","model":"gemini-fixture-neon-xhigh"}\n');
  assert.equal(antigravityTranscript('cid-valid', env), fs.realpathSync(validPath));
  f.write('secret/.system_generated/logs/transcript.jsonl', '{"type":"PLANNER_RESPONSE","model":"gemini-leaked-high"}\n');
  for (const badId of ['../secret', 'a/b', 'a\\b', '..', 'has space', '']) {
    assert.equal(antigravityTranscript(badId, env), null, badId);
  }
  fs.symlinkSync(path.join(f.dir, 'secret'), path.join(appData, 'brain', 'cid-link'));
  assert.equal(antigravityTranscript('cid-link', env), null);
  fs.symlinkSync(path.join(appData, 'brain', 'cid-valid'), path.join(appData, 'brain', 'cid-link-inside'));
  assert.equal(antigravityTranscript('cid-link-inside', env), null);
});

test('MONO-1449: latest-default pack runs stageSession and scout with family checks and unconfirmed fallback', t => {
  const f = helperFixture(t);
  const latestPack = path.join(f.dir, 'latest-pack');
  for (const name of ['scripts', 'agents', 'references', 'skills', 'VERSION'])
    fs.cpSync(path.join(root, name), path.join(latestPack, name), { recursive: true, filter: p => !p.endsWith('.test.mjs') && path.basename(p) !== 'fixtures' });
  const latestDefaults = JSON.parse(fs.readFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), 'utf8'));
  for (const role of Object.values(latestDefaults.models.roles)) {
    if (role.gpt) role.gpt.model = 'gpt-latest';
    if (role.antigravity) role.antigravity.model = 'gemini-latest';
  }
  fs.writeFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), JSON.stringify(latestDefaults, null, 2));
  const latestEnv = { ...f.env, MONO_BOUND_PACK_ROOT: latestPack, MONO_HOST: 'cli' };
  const runLatest = (...args) => spawnSync(process.execPath, ['--import', terminal, launcher, ...args], { cwd: f.cwd, env: latestEnv, encoding: 'utf8' });

  // 1. stageSession: omits `model` in spawnAgent for gpt-latest/gemini-latest and treats sameProgram as matching model.
  for (const [engine, openTarget, openModel] of [['codex', 'codex', 'gpt-fixture-open'], ['antigravity', 'antigravity', 'gemini-fixture-open']]) {
    const cfg = f.write(`product/${engine}-stage.json`, config({ 'stage-design': { engine, effort: 'low' } }));
    const cross = ok(runLatest('stage', '--role', 'stage-design', '--config', cfg, '--project', 'https://linear.app/fixture/project/one',
      '--title', 'Проект', '--lead', 'owner', '--open-target', 'claude', '--open-model', 'opus'));
    assert.equal(Object.hasOwn(cross.spawnAgent, 'model'), false, engine);
    assert.deepEqual([cross.spawnAgent.target, cross.spawnAgent.effort], [engine, 'low']);
    const same = ok(runLatest('stage', '--role', 'stage-design', '--config', cfg, '--project', 'https://linear.app/fixture/project/one',
      '--title', 'Проект', '--lead', 'owner', '--open-target', openTarget, '--open-model', openModel));
    assert.equal(same.spawnAgent, null, `${engine} sameProgram latest stays in open session`);
  }

  // 2. scout on gpt-latest and gemini-latest: no --model flag, transcript confirmation, wrong family/effort rejected, missing transcript -> не подтверждено.
  const prompt = f.write('latest-prompt.md', 'Проверь latest.');
  for (const [engine, expectedBin, expectedObserved] of [['codex', 'codex', 'gpt-fixture-latest'], ['antigravity', 'agy', 'gemini-fixture-latest']]) {
    const cfg = f.write(`product/${engine}-scout.json`, config({ scout: { engine, effort: 'low' } }));
    f.write('mode', '');
    const done = ok(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-ok.jsonl`)));
    const call = f.calls().at(-1);
    assert.equal(call.engine, expectedBin);
    assert.equal(call.args.includes('--model'), false, `${engine} latest must omit --model`);
    assert.deepEqual([done.model, done.effort], [expectedObserved, 'low']);

    f.write('mode', 'other-model');
    assert.match(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-bad-family.jsonl`)).stderr, /ответила другая модель/);
    f.write('mode', 'wrong-effort');
    assert.match(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-bad-effort.jsonl`)).stderr, /усилие не совпадает/);
    f.write('mode', 'silent');
    const unconfirmed = ok(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-silent.jsonl`)));
    assert.deepEqual([unconfirmed.model, unconfirmed.effort], ['не подтверждено', 'не подтверждено']);
  }
});

test('MONO-1445 r2: stageSession handles fused gemini-latest-low/high cleanly', t => {
  const f = workspace(t);
  const agyProjCfg = f.write('product/agy-proj-fused.json', config({ 'stage-design': { engine: 'antigravity', model: 'gemini-latest-low' } }));
  const projOpen = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner', openTarget: 'antigravity' };
  const splitFromClaude = stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'claude-opus-fixture' });
  assert.deepEqual([splitFromClaude.spawnAgent.target, splitFromClaude.spawnAgent.effort], ['antigravity', 'low']);
  assert.equal(Object.hasOwn(splitFromClaude.spawnAgent, 'model'), false);
  assert.equal(stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'gemini-4-neon' }).spawnAgent, null);
  assert.equal(stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'gemini-latest-high' }).spawnAgent, null);
});

test('MONO-1450: Antigravity stageSession splits across Claude and Gemini families', t => {
  const fullOpus = ['claude', 'opus', '5', '5'].join('-');
  const legacyGemini = ['gemini', '4', 'neon'].join('-');
  const f = workspace(t);
  const open = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner' };
  const run = (entry, openTarget, openModel) => stageSession({
    role: 'stage-design', ...open, openTarget, openModel,
    file: f.write(CONFIG_FILE, config({ 'stage-design': entry })),
  });
  const geminiOnClaude = run({ engine: 'antigravity', effort: 'high' }, 'antigravity', fullOpus);
  assert.ok(geminiOnClaude.spawnAgent, 'Gemini stage must not stay on open Claude session in Antigravity');
  assert.equal(geminiOnClaude.spawnAgent.target, 'antigravity');
  assert.equal(geminiOnClaude.spawnAgent.model, undefined);
  assert.equal(run({ engine: 'antigravity', effort: 'high' }, 'antigravity', legacyGemini).spawnAgent, null);
  assert.equal(run({ engine: 'antigravity', effort: 'high' }, 'antigravity', 'gemini-helium').spawnAgent, null);

  const claudeOnGemini = run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', legacyGemini);
  assert.ok(claudeOnGemini.spawnAgent, 'Claude stage in Antigravity must not stay on open Gemini session');
  assert.equal(claudeOnGemini.spawnAgent.target, 'antigravity');
  assert.equal(claudeOnGemini.spawnAgent.model, fullOpus);
  assert.equal(run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', 'gemini-helium').spawnAgent?.model, fullOpus);
  assert.equal(run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', `${fullOpus}-high`).spawnAgent, null);
});

test('MONO-1485: agentRoute and CLI route support worker, reviewer, QA, and stage roles', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({}));
  for (const role of ['worker-default', 'worker-complex', 'worker-claude', 'code-review', 'code-review-checker', 'qa', 'stage-research']) {
    const route = agentRoute({ role, host: claudeHost, file });
    assert.ok(route.model && route.effort && route.engine, `${role}: ${JSON.stringify(route)}`);
    const cli = spawnSync(process.execPath, ['--import', terminal, launcher, 'route', '--role', role, '--host', claudeHost, '--config', file], { encoding: 'utf8' });
    assert.equal(cli.status, 0, `${role}: ${cli.stderr}`);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.role, role);
    assert.equal(out.model, route.model);
    assert.equal(out.effort, route.effort);
    assert.ok(out.family, `${role}: missing family`);
    assert.equal(out.engine, route.engine);
  }
  const overridden = spawnSync(process.execPath, [
    '--import', terminal, launcher, 'route', '--role', 'code-review', '--host', claudeHost, '--config', file,
    '--personal-roles', JSON.stringify({ 'code-review': { model: other, effort: 'low' } }),
  ], { encoding: 'utf8' });
  assert.equal(overridden.status, 0, overridden.stderr);
  assert.equal(JSON.parse(overridden.stdout).model, other);
  assert.equal(JSON.parse(overridden.stdout).effort, 'low');
});

test('MONO-1485 R1: P2 route returns model family (Claude on Antigravity is claude) and refuses incompatible engine/model pair', t => {
  const f = workspace(t);
  const fullOpus = ['claude', 'opus', '5', '5'].join('-');
  const agyClaude = f.write(CONFIG_FILE, config({
    'code-review': { engine: 'antigravity', model: fullOpus, effort: 'high' },
    'stage-research': { engine: 'antigravity', model: fullOpus, effort: 'medium' },
  }));
  for (const role of ['code-review', 'stage-research']) {
    const cli = spawnSync(process.execPath, ['--import', terminal, launcher, 'route', '--role', role, '--host', claudeHost, '--config', agyClaude], { encoding: 'utf8' });
    assert.equal(cli.status, 0, `${role}: ${cli.stderr}`);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.engine, 'antigravity');
    assert.equal(out.family, 'claude', `${role}: Claude model via Antigravity must report family claude`);
  }

  const mismatchFile = f.write('mismatch.json', config({
    'worker-default': { engine: 'codex', model: fullOpus, effort: 'high' },
  }));
  const bad = spawnSync(process.execPath, ['--import', terminal, launcher, 'route', '--role', 'worker-default', '--host', claudeHost, '--config', mismatchFile], { encoding: 'utf8' });
  assert.equal(bad.status, 1, 'incompatible engine/model pair must fail clearly');
  assert.match(bad.stderr, /модель другой семьи|does not run on engine/i);
});

const ROUTE_BASELINE_CONFIG = {
  schemaVersion: 1,
  projectName: 'Fixture',
  linearTeam: 'Fixture',
  models: {
    roles: {
      'worker-default': { engine: 'antigravity', effort: 'xhigh' },
      'worker-complex': { engine: 'claude', model: 'opus', effort: 'xhigh' },
      'second-voice': { engine: 'codex', effort: 'high' },
      'code-review': { engine: 'codex', effort: 'high' },
      qa: { effort: 'medium' },
      'stage-discovery': { engine: 'codex', effort: 'high' },
    },
  },
};

test('MONO-1521 baseline: agent-launch route matches pre-change output byte-for-byte without --available and with all agents', t => {
  const baseline = JSON.parse(fs.readFileSync(new URL('./test-fixtures/mono-1521-route-baseline.json', import.meta.url), 'utf8'));
  const f = workspace(t);
  const cfgFile = f.write(CONFIG_FILE, ROUTE_BASELINE_CONFIG);
  const roles = Object.keys(defaults.roles);
  const hosts = ['claude-code', 'codex', 'antigravity'];
  const env = { ...process.env, MONO_MODEL_PROFILES_FILE: '/nonexistent/mono-model-profiles.json' };
  const cliRoles = ['worker-default', 'code-review', 'second-voice', 'qa', 'scout', 'stage-discovery', 'orchestrator'];

  const matrix = [
    { label: 'omitted', available: undefined, modes: [['none', undefined], ['product', cfgFile]], hosts, cli: true },
    { label: 'all-three', available: 'claude,codex,antigravity', modes: [['none', undefined], ['product', cfgFile]], hosts, cli: true },
    { label: 'claude+codex', available: 'claude,codex', modes: [['none', undefined]], hosts: ['claude-code', 'codex'], cli: false },
  ];

  for (const row of matrix) {
    for (const [mode, file] of row.modes) {
      for (const host of row.hosts) {
        for (const role of roles) {
          const expected = baseline[mode][host][role];
          assert.ok(expected, `baseline missing ${mode}/${host}/${role}`);
          if (expected.status === 0) {
            const summary = roleRouteSummary({ role, host, file, profile: { roles: {} }, available: row.available });
            assert.equal(JSON.stringify(summary) + '\n', expected.stdout, `${row.label}/${mode}/${host}/${role}`);
          } else {
            assert.throws(
              () => roleRouteSummary({ role, host, file, profile: { roles: {} }, available: row.available }),
              error => error.message + '\n' === expected.stderr,
              `${row.label}/${mode}/${host}/${role} error`,
            );
          }
          if (!row.cli || !cliRoles.includes(role)) continue;
          const args = [launcher, 'route', '--role', role, '--host', host, ...(file ? ['--config', file] : []), ...(row.available ? ['--available', row.available] : [])];
          const res = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
          assert.deepEqual([res.status, res.stdout, res.stderr], [expected.status, expected.stdout, expected.stderr], `CLI ${row.label}/${mode}/${host}/${role}`);
        }
      }
    }
  }
});

test('MONO-1521: single-agent routing, priority order, PATH detection, target preservation, legacy overrides, and explicit choice refusal', t => {
  const f = workspace(t);
  const env = { ...process.env, MONO_MODEL_PROFILES_FILE: '/nonexistent/mono-model-profiles.json' };
  const launchable = Object.keys(defaults.roles).filter(role => !['orchestrator', 'second-voice-alt', 'autoreview'].includes(role));

  // 1. Only Claude (including extra profile claude-second), only Codex, only Antigravity.
  for (const [label, available, host, expectedEngine, expectedFamily, expectedTarget] of [
    ['claude-only', 'claude', 'claude-code', 'claude', 'claude', 'claude'],
    ['claude-profile-only', 'claude-second', 'claude-code', 'claude', 'claude', 'claude-second'],
    ['codex-only', 'codex', 'codex', 'codex', 'gpt', 'codex'],
    ['antigravity-only', 'antigravity', 'antigravity', 'antigravity', 'antigravity', 'antigravity'],
  ]) {
    for (const role of launchable) {
      const policyRole = role === 'worker-claude' ? 'worker-default' : role;
      const spec = defaults.roles[policyRole][expectedFamily];
      const out = roleRouteSummary({ role, host, profile: { roles: {} }, available });
      assert.equal(out.engine, expectedEngine, `${label}/${role} engine`);
      assert.equal(out.family, expectedFamily, `${label}/${role} family`);
      assert.equal(out.model, spec.model, `${label}/${role} model`);
      assert.equal(out.effort, spec.effort, `${label}/${role} effort`);
      assert.equal(out.effortSource, 'default', `${label}/${role} effortSource`);
      assert.equal(out.session.target, expectedTarget, `${label}/${role} target`);
      assert.match(out.notice, /Работаем с одним агентом/, `${label}/${role} notice`);
      if (expectedEngine === 'claude') assert.doesNotMatch(out.notice, /веб-разведка/);
      else assert.match(out.notice, /веб-разведка в исследовании недоступна без Claude/);
    }
  }

  // 2. Priority order (U2): current session host first, then Claude, Codex, Antigravity; catalog target preserved.
  assert.equal(roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude,antigravity' }).engine, 'claude');
  assert.equal(roleRouteSummary({ role: 'code-review', host: 'codex', profile: { roles: {} }, available: 'codex,antigravity' }).engine, 'codex');
  assert.equal(roleRouteSummary({ role: 'worker-default', host: 'antigravity', profile: { roles: {} }, available: 'claude,antigravity' }).engine, 'antigravity');
  assert.equal(roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude,antigravity' }).notice, undefined);
  assert.equal(roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude-second,claude' }).session.target, 'claude');
  assert.equal(roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude-a,claude-b' }).session.target, 'claude-a');
  assert.equal(roleRouteSummary({ role: 'code-review', host: 'codex', profile: { roles: {} }, available: 'claude-second,codex' }).session.target, 'claude-second');

  // 3. Two agents (Claude + Codex): code-review stays different family from worker-default, no one-agent notice.
  const twoWorker = roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude,codex' });
  const twoReview = roleRouteSummary({ role: 'code-review', host: 'claude-code', profile: { roles: {} }, available: 'claude,codex' });
  assert.notEqual(twoWorker.family, twoReview.family);
  assert.equal(twoWorker.notice, undefined);
  assert.equal(twoReview.notice, undefined);

  // 4. Removed notice subcommand and --available on check/scout fail cleanly; none refuses route.
  assert.equal(spawnSync(process.execPath, [launcher, 'notice', '--available', 'claude'], { env, encoding: 'utf8' }).status, 1);
  const badCheck = spawnSync(process.execPath, [launcher, 'check', '--role', 'scout', '--kind', 'web', '--host', 'codex', '--available', 'codex'], { env, encoding: 'utf8' });
  assert.equal(badCheck.status, 1);
  assert.match(badCheck.stderr, /--available поддерживается только для route и stage/);
  const noneRoute = spawnSync(process.execPath, [launcher, 'route', '--role', 'worker-default', '--host', 'claude-code', '--available', 'none'], { env, encoding: 'utf8' });
  assert.equal(noneRoute.status, 1);
  assert.match(noneRoute.stderr, /worker-default: ни один агент/);
  for (const bad of ['claud', 'opencode']) {
    const res = spawnSync(process.execPath, [launcher, 'route', '--role', 'worker-default', '--host', 'claude-code', '--available', bad], { env, encoding: 'utf8' });
    assert.equal(res.status, 1, `expected error for ${bad}`);
    assert.match(res.stderr, new RegExp(`неизвестный агент в --available: ${bad}`));
  }
  const onePlusUnknown = roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude,opencode' });
  assert.equal(onePlusUnknown.engine, 'claude');
  assert.match(onePlusUnknown.notice, /Работаем с одним агентом \(Claude Code\)/);
  assert.match(onePlusUnknown.warning, /opencode/);
  const allPlusUnknown = roleRouteSummary({ role: 'worker-default', host: 'claude-code', profile: { roles: {} }, available: 'claude,codex,antigravity,work' });
  assert.equal(allPlusUnknown.engine, 'codex');
  assert.equal(allPlusUnknown.notice, undefined);
  assert.match(allPlusUnknown.warning, /work/);
  const stageWithUnknown = stageSession({
    role: 'stage-discovery', file: f.write('stage-unknown.json', config({})),
    project: 'https://linear.app/fixture/project/one', lead: 'owner',
    openTarget: 'claude', openModel: 'opus', available: 'claude,opencode',
  });
  assert.equal(stageWithUnknown.engine, 'claude');
  assert.match(stageWithUnknown.warning, /opencode/);
  const stageAllPlusUnknown = stageSession({
    role: 'stage-discovery', file: f.write('stage-unknown-all.json', config({})),
    project: 'https://linear.app/fixture/project/one', lead: 'owner',
    openTarget: 'claude', openModel: 'opus', available: 'claude,codex,antigravity,work',
  });
  assert.equal(stageAllPlusUnknown.engine, 'claude');
  assert.match(stageAllPlusUnknown.warning, /work/);

  // 5. CLI PATH detection (--available path) with fake stubs in temp bin dir and temp HOME (never invokes real CLIs).
  const fakeHome = path.join(f.dir, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const makeFakeBin = (name, bins) => {
    const binDir = path.join(f.dir, `bin-${name}`);
    fs.mkdirSync(binDir, { recursive: true });
    for (const bin of bins) fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return binDir;
  };
  for (const [name, bins, role, host, expectedEngine, expectNotice] of [
    ['only-claude', ['claude'], 'worker-default', 'claude-code', 'claude', true],
    ['only-codex', ['codex'], 'code-review', 'codex', 'codex', true],
    ['only-agy', ['agy'], 'qa', 'antigravity', 'antigravity', true],
    ['claude-and-codex', ['claude', 'codex'], 'code-review', 'claude-code', 'claude', false],
  ]) {
    const r = spawnSync(process.execPath, [launcher, 'route', '--role', role, '--host', host, '--available', 'path'],
      { env: { ...env, HOME: fakeHome, PATH: makeFakeBin(name, bins) }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.engine, expectedEngine, `${name} engine`);
    assert.equal(Boolean(parsed.notice), expectNotice, `${name} notice`);
  }
  const emptyPathRes = spawnSync(process.execPath, [launcher, 'route', '--role', 'worker-default', '--host', 'claude-code', '--available', 'path'],
    { env: { ...env, HOME: fakeHome, PATH: makeFakeBin('empty', []) }, encoding: 'utf8' });
  assert.equal(emptyPathRes.status, 1);
  assert.match(emptyPathRes.stderr, /ни один агент/);

  // 6. Explicit human choice (including legacy second-voice-alt) is NEVER silently substituted,
  //    while legacy worker-claude applies when adapting to Claude and effort-only overrides stay adaptable.
  const explicitFile = f.write('explicit.json', config({
    'worker-default': { engine: 'codex', effort: 'high' },
    qa: { effort: 'medium' },
    'stage-discovery': { engine: 'claude', model: 'opus' },
  }));
  const prodRefusal = spawnSync(process.execPath, [launcher, 'route', '--role', 'worker-default', '--host', 'claude-code', '--config', explicitFile, '--available', 'claude'], { env, encoding: 'utf8' });
  assert.equal(prodRefusal.status, 1);
  assert.match(prodRefusal.stderr, /worker-default: выбран Codex, но он не подключён.*models\.roles\.worker-default/);

  const profileRefusal = spawnSync(process.execPath, [
    launcher, 'route', '--role', 'code-review', '--host', 'codex', '--available', 'codex',
    '--personal-roles', JSON.stringify({ 'code-review': { engine: 'claude' } }),
  ], { env, encoding: 'utf8' });
  assert.equal(profileRefusal.status, 1);
  assert.match(profileRefusal.stderr, /code-review: выбран Claude Code, но он не подключён.*model-profiles\.mjs unset --role code-review/);

  const legacyAlt = f.write('legacy-alt.json', config({ 'second-voice-alt': { model: 'sonnet' } }));
  assert.throws(
    () => roleRouteSummary({ role: 'second-voice', host: 'codex', file: legacyAlt, profile: { roles: {} }, available: 'codex' }),
    /second-voice: выбран Claude Code, но он не подключён.*models\.roles\.second-voice-alt/,
  );

  const legacyWorker = f.write('legacy-worker.json', config({ 'worker-claude': { model: 'sonnet' } }));
  for (const role of ['worker-default', 'worker-claude']) {
    const out = roleRouteSummary({ role, host: 'claude-code', file: legacyWorker, profile: { roles: {} }, available: 'claude' });
    assert.equal(out.engine, 'claude', `${role} engine`);
    assert.equal(out.model, 'sonnet', `${role} model`);
  }

  const effortOnlyAdapted = roleRouteSummary({ role: 'qa', host: 'codex', file: explicitFile, profile: { roles: {} }, available: 'codex' });
  assert.equal(effortOnlyAdapted.engine, 'codex');
  assert.equal(effortOnlyAdapted.model, 'gpt-latest');
  assert.equal(effortOnlyAdapted.effort, 'medium');
  assert.equal(effortOnlyAdapted.effortSource, 'explicit');

  // 7. stageSession adapts default stages, preserves catalog target names, and refuses unavailable explicit stage without suggesting Claude.
  const defaultFile = f.write('default-stage.json', config({}));
  const stageAdapted = stageSession({
    role: 'stage-discovery', file: defaultFile, project: 'https://linear.app/fixture/project/one',
    lead: 'owner', openTarget: 'codex', openModel: 'gpt-5.4', available: 'codex',
  });
  assert.equal(stageAdapted.engine, 'codex');
  assert.equal(stageAdapted.model, 'gpt-latest');
  assert.equal(stageAdapted.spawnAgent, null);
  const stageProfileTarget = stageSession({
    role: 'stage-discovery', file: explicitFile, project: 'https://linear.app/fixture/project/one',
    lead: 'owner', openTarget: 'codex', openModel: 'gpt-5.4', available: 'claude-second,codex',
  });
  assert.equal(stageProfileTarget.spawnAgent?.target, 'claude-second');
  assert.throws(
    () => stageSession({
      role: 'stage-discovery', file: explicitFile, project: 'https://linear.app/fixture/project/one',
      lead: 'owner', openTarget: 'codex', openModel: 'gpt-5.4', available: 'codex',
    }),
    error => /stage-discovery: выбран Claude Code, но он не подключён/.test(error.message) && !/Можно взять .* в Claude/.test(error.message),
  );
});

test('MONO-1521 R2: legacy roles resolve defaults.aliases via resolveAliases while keeping explicit model and effort in route and stage', t => {
  const f = workspace(t);
  const aliases = Object.entries(defaults.aliases);
  const legacyCases = [
    { legacyRole: 'worker-claude', role: 'worker-default', host: 'claude-code' },
    { legacyRole: 'second-voice-alt', role: 'second-voice', host: 'claude-code' },
  ];

  for (const { legacyRole, role, host } of legacyCases) {
    for (const [alias, family] of aliases) {
      const cfg = f.write(`${legacyRole}-${alias}.json`, config({ [legacyRole]: { model: alias } }));
      if (family === 'claude') {
        const expectedModel = defaults.roles[legacyRole].claude.model;
        const out = roleRouteSummary({ role, host, file: cfg, profile: { roles: {} }, available: 'claude' });
        assert.equal(out.engine, 'claude', `${legacyRole}/${alias} engine`);
        assert.equal(out.model, expectedModel, `${legacyRole}/${alias} model`);
        assert.equal(out.session.model, expectedModel, `${legacyRole}/${alias} session.model`);
        assert.equal(out.effort, defaults.roles[role].claude.effort, `${legacyRole}/${alias} effort`);
        assert.equal(out.effortSource, 'default', `${legacyRole}/${alias} effortSource`);
      } else {
        assert.throws(
          () => roleRouteSummary({ role, host, file: cfg, profile: { roles: {} }, available: 'claude' }),
          new RegExp(`the pack has no ${family} model for this role`),
          `${legacyRole}/${alias} rejects foreign alias`,
        );
      }
    }

    // Explicit sonnet and explicit effort on legacy role are preserved.
    const explicitLegacy = f.write(`${legacyRole}-sonnet.json`, config({ [legacyRole]: { model: 'sonnet', effort: 'low' } }));
    const out = roleRouteSummary({ role, host, file: explicitLegacy, profile: { roles: {} }, available: 'claude' });
    assert.equal(out.model, 'sonnet', `${legacyRole} explicit sonnet`);
    assert.equal(out.session.model, 'sonnet', `${legacyRole} explicit session.model`);
    assert.equal(out.effort, 'low', `${legacyRole} explicit effort`);
    assert.equal(out.effortSource, 'explicit', `${legacyRole} effortSource`);

    // Explicit effort with claude-latest alias resolves model to opus and keeps explicit effort.
    const aliasWithEffort = f.write(`${legacyRole}-alias-effort.json`, config({ [legacyRole]: { model: 'claude-latest', effort: 'medium' } }));
    const withEffort = roleRouteSummary({ role, host, file: aliasWithEffort, profile: { roles: {} }, available: 'claude' });
    assert.equal(withEffort.model, defaults.roles[legacyRole].claude.model, `${legacyRole} alias+effort model`);
    assert.equal(withEffort.session.model, defaults.roles[legacyRole].claude.model, `${legacyRole} alias+effort session.model`);
    assert.equal(withEffort.effort, 'medium', `${legacyRole} alias+effort effort`);
    assert.equal(withEffort.effortSource, 'explicit', `${legacyRole} alias+effort effortSource`);
  }

  // Stage with every alias in defaults.aliases resolves to that family's pack model, and ignores unrelated legacy alias entries.
  for (const [alias, family] of aliases) {
    const engine = defaults.families[family];
    const stageCfg = f.write(`stage-${alias}.json`, config({
      'worker-claude': { model: 'claude-latest' },
      'second-voice-alt': { model: 'claude-latest' },
      'stage-discovery': { model: alias },
    }));
    const staged = stageSession({
      role: 'stage-discovery', file: stageCfg, project: 'https://linear.app/fixture/project/one',
      lead: 'owner', openTarget: engine, openModel: defaults.roles['stage-discovery'][family].model, available: engine,
    });
    assert.equal(staged.engine, engine, `stage/${alias} engine`);
    assert.equal(staged.model, defaults.roles['stage-discovery'][family].model, `stage/${alias} model`);
  }
});
