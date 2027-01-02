import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { digest, withWorkingGitPath } from './runtime.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const names = value => {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name.trim()))
    throw new Error('GitHub не вернул список обязательных проверок');
  return value;
};

function classicProtection(read, endpoint) {
  let classic;
  try { classic = read('api', '--method', 'GET', endpoint); }
  catch (error) {
    if (!/\(HTTP 404\)/.test(error.stderr ?? '')) throw error;
    const response = JSON.parse(error.stdout);
    if (response.message !== 'Branch not protected') throw error;
    return { response, checks: [] };
  }
  if (!object(classic) || typeof classic.url !== 'string') throw new Error('неполный ответ классической защиты');
  const required = classic.required_status_checks;
  if (required == null) return { response: classic, checks: [] };
  if (!object(required) || (required.contexts === undefined && required.checks === undefined))
    throw new Error('неполный ответ об обязательных проверках классической защиты');
  const contexts = [...names(required.contexts ?? [])];
  if (required.checks !== undefined) {
    if (!Array.isArray(required.checks)) throw new Error('неполный ответ об обязательных проверках классической защиты');
    contexts.push(...names(required.checks.map(check => check?.context)));
  }
  return { response: classic, checks: contexts };
}

function readBranchRules(repo, github = (args, options) => execFileSync('gh', args, { ...options, env: withWorkingGitPath(options?.env ?? process.env, { cwd: options?.cwd ?? process.cwd() }) })) {
  const read = (...args) => JSON.parse(github(args, { cwd: repo, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }));
  const { nameWithOwner, defaultBranchRef } = read('repo', 'view', '--json', 'nameWithOwner,defaultBranchRef');
  const branch = defaultBranchRef?.name;
  if (!/^[\w.-]+\/[\w.-]+$/.test(nameWithOwner ?? '') || typeof branch !== 'string' || !branch.trim())
    throw new Error('репозиторий GitHub или основная ветка не найдены');
  const ref = encodeURIComponent(branch);
  const classic = classicProtection(read, `repos/${nameWithOwner}/branches/${ref}/protection`);
  // GitHub resolves active repository and inherited rulesets for this branch.
  const pages = read('api', '--method', 'GET', `repos/${nameWithOwner}/rules/branches/${ref}`, '--paginate', '--slurp');
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page)))
    throw new Error('неполный ответ наборов правил GitHub');
  const rules = pages.flat();
  if (rules.some(rule => typeof rule?.type !== 'string' || !rule.type))
    throw new Error('неполный ответ наборов правил GitHub');
  const ruleChecks = rules.filter(rule => rule.type === 'required_status_checks').flatMap(rule => {
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks)) throw new Error('неполный набор обязательных проверок GitHub');
    return names(checks.map(check => check?.context));
  });
  const required = [...new Set([...classic.checks, ...ruleChecks].filter(name => /\bgreptile\b/i.test(name)))];
  return { required, binding: { nameWithOwner, branch, classic: classic.response, rules } };
}

export function readGreptileConfig(repo) {
  const folder = path.join(repo, '.greptile'), file = path.join(folder, 'config.json');
  const dir = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new Error('.greptile должна быть обычной папкой');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return { file, bytes: null, config: {} };
  if (!info.isFile()) throw new Error('.greptile/config.json должен быть обычным файлом');
  const bytes = fs.readFileSync(file, 'utf8'), config = JSON.parse(bytes);
  if (!object(config)) throw new Error('.greptile/config.json должен содержать объект JSON');
  return { file, bytes, config };
}

export function greptileBranchOffer(repo, github) {
  let rules;
  try { rules = readBranchRules(repo, github); }
  catch (error) {
    const detail = /\(HTTP \d{3}\)/.exec(error.stderr ?? '')?.[0] ?? '';
    return { reason: `не удалось прочитать правила основной ветки GitHub${detail ? ' ' + detail : ''}` };
  }
  if (rules.required.length) return { required: rules.required, reason: `основная ветка требует обязательные проверки: ${rules.required.join(', ')}` };
  try {
    const current = readGreptileConfig(repo);
    return { branchConsent: digest({ ...rules.binding, greptileConfig: current.bytes }), current };
  } catch (error) {
    return { reason: `не удалось прочитать .greptile/config.json (${error.code ?? 'некорректный файл'})` };
  }
}
