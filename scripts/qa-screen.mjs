import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { designArtifactFingerprint, designArtifactNames } from './design-artifacts.mjs';
import { readJson } from './runtime.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const need = (ok, message) => { if (!ok) throw new Error(`screen comparison: ${message}`); };
const owns = (object, key) => Object.hasOwn(object, key);
const shown = value => value === undefined ? 'отсутствует' : JSON.stringify(value);
export const SCREEN_NOISE = ['antialiasing', 'font-1px'];
export const screenFindingKey = ({ screen, point, description }) => JSON.stringify([screen, point, description]);
export const screenRemarkIssues = ({ issue, polishOf }) => polishOf === undefined ? [issue] : [issue, polishOf];

export function readScreenDesign(manifest, issue) {
  need(path.isAbsolute(manifest ?? '') && fs.lstatSync(manifest).isFile(), 'an absolute design.json file is required');
  const design = readJson(manifest);
  need(text(design?.recordId) && (issue === undefined || design.issue === issue)
    && design.directory === 'design' && /^[a-f0-9]{64}$/.test(design.images ?? ''), 'design record/issue binding is missing');
  need(design.polishOf === undefined || /^[A-Z][A-Z0-9]*-\d+$/.test(design.polishOf) && design.polishOf !== design.issue,
    'polish source must name another issue');
  const directory = path.join(path.dirname(manifest), design.directory);
  need(fs.lstatSync(directory).isDirectory(), 'design must be a real directory');
  const files = designArtifactNames(directory);
  need(isDeepStrictEqual(files, design.files) && designArtifactFingerprint(directory, files) === design.images, 'approved design files changed');
  const images = files.filter(name => name.endsWith('.png'));
  const stems = new Set(images.map(name => name.slice(0, -4)));
  need(files.every(name => !name.endsWith('.json') || stems.has(name.slice(0, -5))),
    'approved composition has no matching PNG');
  return { ...design, directory, imagesList: images, composition: files.length !== images.length };
}

function assertComposition(value, where, { paper = false } = {}) {
  need(object(value) && text(value.screen) && text(value.state) && object(value.tokens), `${where} needs screen, state and tokens`);
  need(value.unavailable_states === undefined || object(value.unavailable_states)
    && Object.entries(value.unavailable_states).every(([state, reason]) => text(state) && text(reason)),
  `${where} has invalid unavailable states`);
  const visit = children => {
    need(Array.isArray(children), `${where} needs ordered children`);
    children.forEach((node, index) => {
      need(object(node) && node.order === index + 1 && text(node.kind), `${where} has an invalid child at ${index + 1}`);
      if (node.kind === 'group' || node.children !== undefined) visit(node.children);
      if (node.kind === 'text') need(typeof node.text === 'string', `${where} has a text child without text`);
      if (node.kind === 'instance') need(text(node.component) && object(node.props), `${where} has an instance without name or properties`);
      if (paper) need(node.kind !== 'instance', `${where} cannot have a Paper instance`);
    });
  };
  visit(value.children);
}

const TEXT_PROPS = ['label', 'text', 'title'];
const tokenName = (value, tokens) => typeof value === 'string' && owns(tokens, value) ? value : undefined;

function visitLayoutFields(layout, tokens, visit) {
  for (const [key, value] of Object.entries(object(layout) ? layout : {})) {
    if (key.endsWith('_token') && owns(layout, key.slice(0, -6))) continue;
    visit(layout[`${key}_token`] ?? tokenName(value, tokens), value);
    if (object(value)) visitLayoutFields(value, tokens, visit);
  }
}

// Keep the source node and its existing finding path with each visible text.
function visibleText(children, point, visit) {
  return children.flatMap((node, index) => {
    visit(node);
    const child = `${point}/${index + 1}`;
    const nested = visibleText(node.children ?? [], child, visit);
    if (node.kind === 'text') return [{ value: node.text, node, point: child }, ...nested];
    if (node.kind !== 'instance') return nested;
    const nestedValues = new Set(nested.map(entry => entry.value));
    const properties = TEXT_PROPS.map(key => node.props[key])
      .filter(value => typeof value === 'string' && !nestedValues.has(value))
      .map(value => ({ value, node, point: child }));
    return [...properties, ...nested];
  });
}

export function compareScreenComposition(expected, actual, { paper = false } = {}) {
  assertComposition(expected, 'approved composition', { paper });
  assertComposition(actual, 'build composition');
  const differences = [];
  const observedAsValue = new Set();
  const unconfirmedObjectTokens = new Set();
  function compare(point, want, got) {
    if (isDeepStrictEqual(want, got)) return;
    if (object(want) && object(got)) {
      for (const key of new Set([...Object.keys(want), ...Object.keys(got)]))
        compare(`${point}/${key}`, owns(want, key) ? want[key] : undefined, owns(got, key) ? got[key] : undefined);
      return;
    }
    differences.push({ point, description: `Ожидалось ${shown(want)}. Получено ${shown(got)}.`, kind: 'visible' });
  }
  function tokenFields(want, got, point, layout, shared = false, exact = false) {
    if (shared && (!object(want) || !object(got))) return;
    if (paper && layout && !exact && want === undefined) return;
    if (!object(want) || !object(got)) {
      compare(point, want, got);
      return;
    }
    const keys = paper && layout && !exact ? Object.keys(want) : new Set([...Object.keys(want), ...Object.keys(got)]);
    for (const key of keys) {
      if (shared && !owns(got, key)) continue;
      if (layout && key.endsWith('_token') && (owns(want, key.slice(0, -6)) || owns(got, key.slice(0, -6)))) continue;
      const at = `${point}/${key}`, alias = `${key}_token`;
      if (object(want[key]) && object(got[key])) {
        const expectedRef = layout && owns(want, alias) ? want[alias] : undefined;
        const actualRef = layout && owns(got, alias) ? got[alias] : undefined;
        if (typeof expectedRef === 'string' && owns(expected.tokens, expectedRef)) {
          if (!actualRef && isDeepStrictEqual(got[key], expected.tokens[expectedRef])) observedAsValue.add(expectedRef);
          else unconfirmedObjectTokens.add(expectedRef);
        }
        if (expectedRef && actualRef && expectedRef !== actualRef) {
          differences.push({ point: at, kind: 'visible',
            description: `Ожидалось ${shown(expectedRef)} (${shown(want[key])}). Получено ${shown(actualRef)} (${shown(got[key])}).` });
        } else {
          tokenFields(want[key], got[key], at, layout, expectedRef ? false : shared, exact || Boolean(expectedRef));
        }
        continue;
      }
      if (!layout && TEXT_PROPS.includes(key.toLowerCase())) {
        compare(at, want[key], got[key]);
        continue;
      }
      const expectedName = tokenName(want[key], expected.tokens);
      const actualName = tokenName(got[key], actual.tokens);
      const expectedRef = (layout ? want[alias] : undefined) ?? expectedName;
      const actualRef = (layout ? got[alias] : undefined) ?? actualName;
      const expectedValue = expectedName ? expected.tokens[expectedName] : want[key];
      const actualValue = actualName ? actual.tokens[actualName] : got[key];
      if (expectedRef && !actualRef && actualValue !== undefined) observedAsValue.add(expectedRef);
      if (expectedRef && actualRef && expectedRef !== actualRef) {
        differences.push({ point: at, kind: 'visible',
          description: `Ожидалось ${shown(expectedRef)} (${shown(expectedValue)}). Получено ${shown(actualRef)} (${shown(actualValue)}).` });
      } else if (!expectedName || expectedName !== actualName) {
        // U7 stores the explicit mapping as "design (= code)" on component variants.
        const mapped = !layout && typeof expectedValue === 'string' ? / \(= ([^)]+)\)$/.exec(expectedValue)?.[1] : undefined;
        if (mapped === undefined || mapped !== actualValue) compare(at, expectedValue, actualValue);
      }
    }
  }
  const fields = (node, observed, point, shared) => tokenFields(node.layout, observed.layout, `${point}/layout`, true, shared);
  function order(want, got, point) {
    compare(`${point}/count`, want.length, got.length);
    want.slice(0, got.length).forEach((node, index) => {
      const child = `${point}/${index + 1}`, observed = got[index];
      compare(`${child}/kind`, node.kind, observed.kind);
      compare(`${child}/text`, node.text, observed.text);
      compare(`${child}/component`, node.component, observed.component);
      tokenFields(node.props, observed.props, `${child}/props`, false);
      fields(node, observed, child);
      order(node.children ?? [], observed.children ?? [], child);
    });
  }
  compare('screen', expected.screen, actual.screen);
  compare('state', expected.state, actual.state);
  fields(expected, actual, 'screen');
  for (const state of Object.keys(expected.unavailable_states ?? {}))
    if (!text(actual.unavailable_states?.[state]))
      differences.push({ point: `unavailable_states/${state}`, kind: 'visible', description: 'Сборка не подтвердила, что состояние недоступно.' });
  if (paper) {
    const groupTokens = new Set(), otherTokens = new Set(), buildLiterals = [];
    const unmatchedTextTokens = new Set();
    const expectedLayout = node => visitLayoutFields(node.layout, expected.tokens, (ref, value) => {
      if (ref && (!object(value) || object(expected.tokens[ref])))
        (node.kind === 'group' ? groupTokens : otherTokens).add(ref);
      if (node.kind !== 'group' && object(value) && typeof ref === 'string' &&
          owns(expected.tokens, ref) && !isDeepStrictEqual(value, expected.tokens[ref]))
        unconfirmedObjectTokens.add(ref);
    });
    const buildLayout = node => visitLayoutFields(node.layout, actual.tokens, (ref, value) => {
      if (!ref) buildLiterals.push(value);
    });
    expectedLayout(expected);
    buildLayout(actual);
    const want = visibleText(expected.children, 'children', expectedLayout);
    const got = visibleText(actual.children, 'children', buildLayout);
    compare('texts/count', want.length, got.length);
    const matches = Map.groupBy(got, entry => entry.value);
    // Consume the earliest unused occurrence without shifting the rest of its group.
    for (const entries of matches.values()) entries.reverse();
    want.forEach((entry, index) => {
      if (index < got.length) compare(`texts/${index + 1}`, entry.value, got[index].value);
      const match = matches.get(entry.value)?.pop();
      if (match) fields(entry.node, match.node, entry.point, match.node.kind === 'instance');
      else visitLayoutFields(entry.node.layout, expected.tokens, ref => {
        if (ref) unmatchedTextTokens.add(ref);
      });
    });
    for (const ref of groupTokens)
      if (!otherTokens.has(ref) && owns(expected.tokens, ref) && buildLiterals.some(value => isDeepStrictEqual(value, expected.tokens[ref])))
        observedAsValue.add(ref);
    // A literal observed on another node cannot cover an unmatched text's token.
    for (const ref of unmatchedTextTokens) observedAsValue.delete(ref);
  } else {
    order(expected.children, actual.children, 'children');
  }
  // A matching node cannot cover another node whose aliased object token stayed unconfirmed.
  for (const ref of unconfirmedObjectTokens) observedAsValue.delete(ref);
  for (const [token, value] of Object.entries(expected.tokens)) {
    if (owns(actual.tokens, token) || !observedAsValue.has(token))
      compare(`tokens/${token}`, value, owns(actual.tokens, token) ? actual.tokens[token] : undefined);
  }
  return differences;
}

function evidence(file, root) {
  need(path.isAbsolute(file ?? ''), 'evidence path must be absolute');
  const stat = fs.lstatSync(file);
  need(stat.isFile() && stat.size > 0, `evidence must be a nonempty regular file: ${file}`);
  if (root !== undefined)
    need(fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep), `evidence must be inside the current build folder: ${file}`);
  return file;
}

function readComposition(design, name) {
  const approved = readJson(path.join(design.directory, name.replace(/\.png$/, '.json')));
  need(approved.snapshot_png === name, `approved composition does not name ${name}`);
  return approved;
}

function collectObjectPaths(value, prefix, points, { skipTokenAliases = false } = {}) {
  points.add(prefix);
  if (!object(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (skipTokenAliases && key.endsWith('_token') && owns(value, key.slice(0, -6))) continue;
    collectObjectPaths(nested, `${prefix}/${key}`, points, { skipTokenAliases });
  }
}

function compositionPoints(approved, { paper = false } = {}) {
  assertComposition(approved, 'approved composition', { paper });
  const points = new Set(['screen', 'state']);
  if (approved.layout !== undefined) collectObjectPaths(approved.layout, 'screen/layout', points, { skipTokenAliases: true });
  for (const state of Object.keys(approved.unavailable_states ?? {})) points.add(`unavailable_states/${state}`);
  for (const [token, value] of Object.entries(approved.tokens)) collectObjectPaths(value, `tokens/${token}`, points);
  if (paper) {
    const texts = visibleText(approved.children, 'children', () => {});
    points.add('texts/count');
    texts.forEach((entry, index) => {
      points.add(`texts/${index + 1}`);
      if (entry.node.layout !== undefined) collectObjectPaths(entry.node.layout, `${entry.point}/layout`, points, { skipTokenAliases: true });
    });
  } else {
    const visit = (children, prefix) => {
      points.add(`${prefix}/count`);
      children.forEach((node, index) => {
        const child = `${prefix}/${index + 1}`;
        points.add(`${child}/kind`);
        if (node.text !== undefined) points.add(`${child}/text`);
        if (node.component !== undefined) points.add(`${child}/component`);
        if (node.props !== undefined) collectObjectPaths(node.props, `${child}/props`, points);
        if (node.layout !== undefined) collectObjectPaths(node.layout, `${child}/layout`, points, { skipTokenAliases: true });
        visit(node.children ?? [], child);
      });
    };
    visit(approved.children, 'children');
  }
  return [...points];
}

export function designScreenPoints(design) {
  const byScreen = new Map();
  if (!design?.composition) return byScreen;
  for (const name of design.imagesList) {
    const approved = readComposition(design, name);
    const paper = design.tool === 'paper' || approved.source?.paper_file !== undefined || approved.tool === 'paper';
    const entry = byScreen.get(approved.screen) ?? { states: new Set(), points: new Set() };
    entry.states.add(approved.state);
    for (const point of compositionPoints(approved, { paper })) entry.points.add(`${approved.state}/${point}`);
    byScreen.set(approved.screen, entry);
  }
  return byScreen;
}

export function selectedScreenFiles(design, files, { explicit = false } = {}) {
  if (files === undefined && (!explicit || design.imagesList.length === 1)) return design.imagesList;
  need(Array.isArray(files) && files.length > 0 && new Set(files).size === files.length
    && files.every(file => design.imagesList.includes(file)), 'select the approved PNGs for this task before comparing');
  return design.imagesList.filter(file => files.includes(file));
}

export function compareScreens(design, input, { head, accepted = [], evidenceRoot, files, standGaps = [] } = {}) {
  const selected = selectedScreenFiles(design, files);
  need(/^[a-f0-9]{40}$/.test(head ?? '') && input?.head === head && input.images === design.images,
    'result must name the current head and approved image fingerprint');
  need(Array.isArray(input.screens) && input.screens.length === selected.length, 'each selected PNG needs a comparison');
  const approvedKeys = new Set(accepted.map(screenFindingKey)), byImage = new Map(input.screens.map(entry => [entry?.image, entry]));
  const result = { screens: [], holding: [], noise: [], accepted: [], unmatchedAccepted: [], notes: [] };
  for (const name of selected) {
    const entry = byImage.get(name);
    need(entry && text(entry.screen) && text(entry.state), `comparison needs screen and state for ${name}`);
    const approved = design.composition ? readComposition(design, name) : null;
    if (approved) need(entry.screen === approved.screen && entry.state === approved.state,
      `comparison label differs from approved composition for ${name}`);
    if (entry.standGap !== undefined) {
      const established = standGaps.find(item => item.image === name && item.id === entry.standGap);
      need(established, `stand-gap for ${name} needs a matching current result`);
      need(entry.screenshot === undefined && entry.composition === undefined && entry.differences === undefined,
        `stand-gap for ${name} cannot replace an observed comparison`);
      continue;
    }
    const screenshot = evidence(entry.screenshot, evidenceRoot);
    const approvedPng = path.join(design.directory, name);
    need(fs.realpathSync(screenshot) !== fs.realpathSync(approvedPng), 'build screenshot must be captured separately');
    const env = entry.environment;
    need(object(env) && ['browser', 'simulator'].includes(env.platform)
      && [env.engine, env.theme, env.frozenTime].every(text) && Number.isFinite(Date.parse(env.frozenTime))
      && Array.isArray(env.fonts) && env.fonts.length && env.fonts.every(text)
      && [env.width, env.height].every(size => Number.isInteger(size) && size > 0), `pin the capture environment for ${name}`);
    need(Array.isArray(entry.differences), `record the visual comparison for ${name}, even when it matches`);
    const comparison = { issue: design.issue, screen: entry.screen, state: entry.state, image: name, environment: env, evidence: [approvedPng, screenshot] };
    const automated = [];
    if (approved) {
      const buildFile = evidence(entry.composition, evidenceRoot);
      need(fs.realpathSync(buildFile) !== fs.realpathSync(path.join(design.directory, name.replace(/\.png$/, '.json'))),
        'build composition must be extracted separately');
      const paper = ['paper', 'page'].includes(design.tool) || approved.source?.paper_file !== undefined || approved.tool === 'paper';
      automated.push(...compareScreenComposition(approved, readJson(buildFile), { paper }));
      comparison.evidence.push(path.join(design.directory, name.replace(/\.png$/, '.json')), buildFile);
    } else result.notes.push({ ...comparison, description: 'Старая папка без состава: сверка только по картинкам.' });
    const visual = entry.differences;
    for (const finding of visual) need(text(finding?.point) && text(finding.description)
      && (finding.compositionPoint === undefined || finding.kind === 'visible' && text(finding.compositionPoint))
      && (finding.kind === 'visible' || SCREEN_NOISE.includes(finding.kind)), `invalid visual finding for ${name}`);
    const visible = new Map(), uniqueNoise = new Set();
    for (const [origin, findings] of [['composition', automated], ['visual', visual]]) for (const finding of findings) {
      const point = `${entry.state}/${finding.compositionPoint ?? finding.point}`;
      const row = { ...comparison, point, kind: finding.kind, description: finding.description, origin };
      if (SCREEN_NOISE.includes(row.kind)) {
        const key = screenFindingKey(row);
        if (!uniqueNoise.has(key)) result.noise.push(row);
        uniqueNoise.add(key);
      } else {
        const group = visible.get(point) ?? { ...row, sources: [] };
        if (!group.sources.some(source => source.origin === origin && source.description === row.description))
          group.sources.push({ origin, point: finding.point, description: row.description });
        visible.set(point, group);
      }
    }
    for (const row of visible.values()) {
      row.description = [...new Set(row.sources.map(source => source.description))].join(' ');
      (approvedKeys.has(screenFindingKey(row)) ? result.accepted : result.holding).push(row);
    }
    result.screens.push(comparison);
  }
  if (result.holding.length) {
    const matchedKeys = new Set(result.accepted.map(screenFindingKey));
    const checkedScreens = new Set(result.screens.map(entry => entry.screen));
    const seenUnmatched = new Set();
    for (const entry of accepted) {
      if (entry.decision !== 'accept' || (entry.issue !== undefined && entry.issue !== design.issue) || !checkedScreens.has(entry.screen)) continue;
      const key = screenFindingKey(entry);
      if (matchedKeys.has(key) || seenUnmatched.has(key)) continue;
      seenUnmatched.add(key);
      result.unmatchedAccepted.push({ screen: entry.screen, point: entry.point, description: entry.description });
    }
  }
  return result;
}

export function screenHoldingDetails(rows) {
  return rows.slice(0, 20).map(row => {
    const [approved, build] = row.evidence;
    return `${row.screen}/${row.point} [approved PNG ${JSON.stringify(approved)}, build PNG ${JSON.stringify(build)}]`;
  });
}

// Acceptance can change the verdict on a previously captured result. The capture bytes cannot.
export function screenCaptureDigest(comparison) {
  const hash = createHash('sha256');
  for (const screen of comparison.screens)
    for (const file of screen.evidence) hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
  return hash.digest('hex');
}

export function buildScreenCaptureDigest(input, root) {
  need(Array.isArray(input?.screens), 'a capture needs screens');
  const screens = input.screens.filter(screen => screen?.standGap === undefined).map(screen => ({
    evidence: [screen.screenshot, ...(screen.composition === undefined ? [] : [screen.composition])].map(file => evidence(file, root)),
  }));
  return screenCaptureDigest({ screens });
}
