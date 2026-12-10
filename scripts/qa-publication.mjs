import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, syncDir } from './runtime.mjs';
import { QA_MARKER, reportCertificate, validateQaCertificate } from './qa-certificate.mjs';
import { withTaskMutex } from './qa-mutex.mjs';

export const QA_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
export const QA_HEAD = /^[a-f0-9]{40}$/;
export const LEGACY_PUBLICATIONS = 'qa/legacy-publications.json';
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const need = (ok, message) => { if (!ok) throw new Error(message); };
export const publicationDigest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

export function qaPassFolder(root, issue, head) {
  need(QA_KEY.test(issue ?? '') && QA_HEAD.test(head ?? ''), 'issue key and full head SHA required');
  let dir = fs.realpathSync(root);
  for (const part of ['qa', issue, head]) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    need(!stat || stat.isDirectory(), `symlink or non-directory in ${dir}`);
  }
  return dir;
}

function files(root, issue, head, scope) {
  need(['task', 'project'].includes(scope), 'scope must be task or project');
  const dir = qaPassFolder(root, issue, head);
  return { dir, launch: path.join(dir, `${scope}-launch.json`), confirmation: path.join(dir, `${scope}-publication.json`),
    report: path.join(dir, `${scope}-report.json`), expected: path.join(dir, `${scope}-expected.json`) };
}

function readOptional(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  need(stat.isFile(), `expected a regular file: ${file}`);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  need(value !== null && typeof value === 'object' && !Array.isArray(value), `expected a JSON object: ${file}`);
  return value;
}

function clearConfirmation(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    fs.unlinkSync(file);
    syncDir(path.dirname(file));
  }
}

function checkVideoPlan(launch, dir) {
  if (launch.kind === 'no-behavior') {
    need(launch.scope === 'task' && launch.mainVideo === null && text(launch.videoOmissionReason),
      'no-behavior requires a reason for omitting the main video');
    return;
  }
  need(launch.kind === 'behavior' && text(launch.mainVideo) && path.isAbsolute(launch.mainVideo)
    && path.resolve(launch.mainVideo) === launch.mainVideo && launch.mainVideo.startsWith(dir + path.sep)
    && launch.videoOmissionReason === null, 'a behavior pass requires an absolute main video path in the pass folder');
}

function checkLaunch(launch, { issue, head, scope }, dir) {
  need(typeof launch?.id === 'string' && RUN_ID.test(launch.id) && launch.issue === issue && launch.head === head
    && launch.scope === scope && launch.role === 'qa' && ['gpt', 'claude'].includes(launch.family)
    && text(launch.model) && text(launch.effort), 'invalid QA launch record');
  need(launch.agent === undefined || (launch.family === 'claude' && text(launch.agent)), 'invalid Claude QA agent');
  checkVideoPlan(launch, dir);
}

// Called by the host opener under the same task mutex as progress and report writes.
export function recordQaLaunch({ root, issue, head, scope, family, model, effort, kind, mainVideo = null, videoOmissionReason = null, agent }) {
  const paths = files(root, issue, head, scope);
  // The root can be given through a system alias (/tmp or /var on macOS).
  // Bind the path returned to the tester to the same physical root as the launch file.
  if (text(mainVideo) && path.isAbsolute(mainVideo)) {
    const relative = path.relative(path.resolve(root), mainVideo);
    if (relative && !relative.startsWith('..' + path.sep) && relative !== '..')
      mainVideo = path.join(fs.realpathSync(root), relative);
  }
  const launch = { id: crypto.randomUUID(), issue, head, scope, kind, role: 'qa', family, model, effort, mainVideo, videoOmissionReason,
    ...(agent === undefined ? {} : { agent }) };
  checkLaunch(launch, { issue, head, scope }, paths.dir);
  clearConfirmation(paths.confirmation);
  atomicJson(paths.launch, launch);
  return { launch, launchFile: paths.launch };
}

function checkReportLaunch(report, launch) {
  need(report.launchId === launch.id, 'report launch id differs from the current launch');
  need(report.family === undefined || report.family === launch.family, 'report family differs from the current launch');
  need((report.mainVideo ?? null) === launch.mainVideo, 'report main video path differs from the current launch');
  if (launch.agent && launch.kind === 'no-behavior') {
    need(reportCertificate(report)?.reason === launch.videoOmissionReason, 'report video omission reason differs from the current launch');
  }
}

export function readQaLaunch({ root, issue, head, scope, launchId }) {
  const paths = files(root, issue, head, scope);
  const launch = readOptional(paths.launch);
  need(launch && launch.id === launchId, 'QA: id не совпадает с текущей записью запуска');
  checkLaunch(launch, { issue, head, scope }, paths.dir);
  return launch;
}

export function checkReportForLaunch({ root, issue, head, scope, report }) {
  const launch = readOptional(files(root, issue, head, scope).launch);
  if (launch) checkReportLaunch(report, launch);
  else need(!requiresLaunch(report), 'the report requires a launch record');
}

export const requiresLaunch = report => report.launchId !== undefined || report.family === 'gpt';

export function reportPublicationDigests(report, bytes) {
  need(typeof report.certificate === 'string', 'saved report lacks its certificate string');
  return { report: publicationDigest(bytes), certificate: publicationDigest(report.certificate) };
}

function longestBackticks(value) {
  return [...value.matchAll(/`+/g)].reduce((longest, run) => Math.max(longest, run[0].length), 0);
}

function fence(value) {
  const ticks = '`'.repeat(Math.max(3, 1 + longestBackticks(value)));
  return `${ticks}\n${value}\n${ticks}`;
}

function readUtf8(file) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

export function formatQaPublication({ root, issue, head, scope }) {
  const paths = files(root, issue, head, scope);
  const reportText = readUtf8(paths.report);
  const report = JSON.parse(reportText);
  need(typeof report.certificate === 'string', 'saved report lacks its certificate string');
  need(!reportText.includes('\r') && !report.certificate.includes('\r'), 'saved report and certificate must use LF');
  return `${fence(reportText)}\n\n${fence(report.certificate)}`;
}

function readFences(body) {
  need(typeof body === 'string', 'Linear comment body with LF is required');
  const blocks = [];
  let open;
  for (const line of body.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(\r?)$/gm)) {
    if (!open) {
      if (line[1][0] === '~' || !line[2].includes('`')) open = line;
    } else if (!line[2].trim() && line[1][0] === open[1][0] && line[1].length >= open[1].length) {
      const start = open.index + open[0].length + 1;
      const value = body.slice(start, line.index - 1);
      if (open[1][0] === '`' && value && !open[3] && !line[3] && !value.includes('\r') && longestBackticks(value) < open[1].length)
        blocks.push(value);
      open = undefined;
    }
  }
  return blocks;
}

export function verifyQaCommentPublication({ root, issue, commentId, body }) {
  const blocks = readFences(body);
  let mismatch = 'expected a QA certificate block with a matching publication confirmation';
  for (const [index, certificate] of blocks.entries()) {
    if (!certificate.startsWith(QA_MARKER + '\n')) continue;
    let head, scope, confirmation;
    try {
      const parsed = reportCertificate({ certificate });
      if (parsed.issue !== issue) continue;
      ({ head, scope } = parsed);
      confirmation = readOptional(files(root, issue, head, scope).confirmation);
    } catch { continue; }
    if (confirmation?.commentId !== commentId) continue;
    if (confirmation.certificate !== publicationDigest(certificate)) {
      mismatch = 'Linear certificate digest differs from the confirmation';
      continue;
    }
    const reportText = blocks.slice(0, index).find(block => publicationDigest(block) === confirmation.report);
    if (!reportText) {
      mismatch = 'Linear report digest differs from the confirmation';
      continue;
    }
    try {
      const launch = readQaLaunch({ root, issue, head, scope, launchId: confirmation.launchId });
      checkReportLaunch(JSON.parse(reportText), launch);
      return;
    } catch (error) { mismatch = error.message; }
  }
  throw new Error(mismatch);
}

function videoDigest(file, label) {
  need(text(file) && path.isAbsolute(file), `${label} requires an absolute file path`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    need(stat.isFile() && stat.size > 0, `${label} must be a nonempty regular file`);
    const digest = crypto.createHash('sha256'), chunk = Buffer.alloc(64 * 1024);
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) digest.update(chunk.subarray(0, count));
    return { digest: digest.digest('hex'), dev: stat.dev, ino: stat.ino };
  } finally { fs.closeSync(fd); }
}

function mainVideoDigest(launch, dir) {
  need(fs.realpathSync(launch.mainVideo).startsWith(dir + path.sep), 'main video escapes the pass folder');
  return videoDigest(launch.mainVideo, 'main video');
}

export function confirmQaPublication(input) {
  const { root, issue, head, scope, launchId, commentId, bodyFile, attachmentId, downloadedFile, shipReport } = input;
  const paths = files(root, issue, head, scope);
  return withTaskMutex(root, issue, () => {
    try {
      const launch = readOptional(paths.launch);
      need(launch && launchId === launch.id, 'confirmation request names a different launch');
      // Invalidate before reading new evidence. A failed or interrupted retry cannot leave stale proof.
      clearConfirmation(paths.confirmation);
      checkLaunch(launch, input, paths.dir);
      need(text(commentId), 'Linear comment id is required');
      need(text(bodyFile), 'Linear comment body file is required');
      const bytes = fs.readFileSync(paths.report);
      const report = JSON.parse(bytes);
      checkReportLaunch(report, launch);
      const hashes = reportPublicationDigests(report, bytes);
      const blocks = readFences(readUtf8(bodyFile));
      need(blocks.length >= 2, 'Linear comment must contain two fences with LF, report then certificate');
      const reportIndex = blocks.findIndex(block => publicationDigest(block) === hashes.report);
      need(reportIndex >= 0, 'Linear report digest differs from the saved report');
      need(blocks.slice(reportIndex + 1).some(block => publicationDigest(block) === hashes.certificate),
        'Linear certificate digest differs from the saved certificate');
      let attachment = null;
      if (launch.mainVideo === null) {
        need(attachmentId === undefined && downloadedFile === undefined, 'no-behavior launch has no main video attachment');
        const expected = readOptional(paths.expected);
        need(expected?.kind === 'no-behavior', 'omitting video requires no-behavior expectations');
        const shipCertificate = shipReport ? readOptional(shipReport)?.certificate : expected.shipCertificate;
        const certificate = validateQaCertificate(report, { ...expected, issue, head, scope, shipCertificate });
        need(certificate.kind === 'no-behavior', 'omitting video requires a valid no-behavior certificate');
      } else {
        need(text(attachmentId), 'main video attachment is missing from Linear read-back');
        const original = mainVideoDigest(launch, paths.dir);
        const downloaded = videoDigest(downloadedFile, 'downloaded attachment');
        need(original.dev !== downloaded.dev || original.ino !== downloaded.ino, 'downloaded attachment must be a separate file');
        need(original.digest === downloaded.digest, 'downloaded attachment digest differs from the main video');
        attachment = { id: attachmentId, sha256: downloaded.digest };
      }
      const confirmation = { launchId, commentId, ...hashes, attachment };
      atomicJson(paths.confirmation, confirmation);
      return { file: paths.confirmation, ...confirmation };
    } catch (error) {
      throw new Error(`не опубликовано: ${error.message}`);
    }
  });
}

export function requireQaPublication({ root, issue, head, scope, report, bytes, legacyPublications }) {
  const paths = files(root, issue, head, scope);
  try {
    const launch = readOptional(paths.launch);
    const hashes = reportPublicationDigests(report, bytes);
    if (launch) {
      checkLaunch(launch, { issue, head, scope }, paths.dir);
      checkReportLaunch(report, launch);
      const confirmation = readOptional(paths.confirmation);
      need(confirmation?.launchId === launch.id && text(confirmation.commentId)
        && confirmation.report === hashes.report && confirmation.certificate === hashes.certificate,
      'matching publication confirmation is missing');
      need(launch.mainVideo === null ? confirmation.attachment === null
        : text(confirmation.attachment?.id) && confirmation.attachment.sha256 === mainVideoDigest(launch, paths.dir).digest,
      'matching video attachment confirmation is missing');
      return;
    }
    need(!requiresLaunch(report), 'QA launch record is missing');
    const snapshot = readOptional(path.join(root, LEGACY_PUBLICATIONS)) ?? legacyPublications;
    const saved = snapshot?.version === 1 && snapshot.passes?.[`${issue}/${head}/${scope}`];
    need(saved?.report === hashes.report && saved.certificate === hashes.certificate, 'report and certificate were not in the install snapshot');
  } catch (error) {
    throw Object.assign(new Error(`не опубликовано: ${error.message}`), { code: 'QA_NOT_PUBLISHED' });
  }
}
