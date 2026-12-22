// The reports directory carries an untrusted proposal. Only the collector
// publishes a verdict. Each attempt has one current result, never a cache of
// positives from which a worker could pick an earlier answer.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, digest, readJson, runtimePackRoot, tryDescriptorLock, validateEvidenceGrants } from './runtime.mjs';
import { evidenceStorage, protectedInput, workerGrants } from './decision-storage.mjs';
import { parseRemarkCheck, remarkDigest, runRemarkCheck } from './code-review.mjs';
import { effectivePins, sha256File, deliveryTiming } from './orchestrator/command-state.mjs';
import { COLLECTOR_START_GRACE_MS } from './review-rounds.mjs';

export const COLLECTOR_ALIVE_STALL_REASON = 'сборщик перестал подавать признак жизни';

const UUID = /^[a-f0-9-]{36}$/;
const PROPOSAL_KEYS = 'base,head,id,pins,remarks';
const REMARK_KEYS = 'body,decision,evidence,head,id,source,title,urgent';
const MAX_MAILBOX_BYTES = 16 * 1024 * 1024;

function requireMatch(value, message) {
  if (!value) throw new Error('PR remark check: ' + message);
}

// Keep the current protected verdict stable through the final ready call.
// The worker needs only a read descriptor on its immutable pins.
export function withRemarkLock(binding, action) {
  if (!binding) return action();
  const fd = fs.openSync(binding.file, 'r');
  try {
    requireMatch(tryDescriptorLock(fd, { exclusive: true, label: 'remark check' }), 'another remark check or ready is in progress');
    return action();
  } finally { fs.closeSync(fd); }
}

export const proposalFile = (root, issue, attempt) =>
  path.join(root, 'reports', issue + '-remarks-a' + attempt + '.json');

export const aliveFile = (root, issue, attempt) =>
  path.join(root, 'consumed', issue + '-a' + attempt, 'collector-alive.json');

export function channel(binding) {
  const pins = effectivePins({ pins: binding });
  const name = /^([A-Z][A-Z0-9]*-\d+)-a([1-9]\d*)$/.exec(path.basename(path.dirname(binding.file)));
  requireMatch(name && binding.file === path.join(pins.root, 'dispatch', name[0], 'pins.json'), 'invalid attempt');
  const grants = [pins.root, pins.worktree, ...pins.workerWritableRoots, ...workerGrants(pins.root)];
  const transport = pins.modelRoutes?.workerTransport ?? pins.workerTransport ?? pins.transport;
  const root = evidenceStorage(pins.evidenceRoot, grants, transport);
  const file = path.join(root, 'remark-checks', digest(binding) + '.json');
  requireMatch(validateEvidenceGrants(file, grants) === file, 'receipt path changed');
  requireMatch(pins.modelRoutes?.roles?.['code-review-checker']?.fingerprint, 'missing pinned checker');
  return {
    pins, binding, file, grants, transport,
    issue: name[1], attempt: Number(name[2]),
    signal: proposalFile(pins.root, name[1], name[2]),
    alive: aliveFile(pins.root, name[1], name[2]),
  };
}

// Mailboxes and worker inputs are mutable. Check the open descriptor to avoid
// following a replacement symlink or blocking the host on a substituted FIFO.
// If an atomic rename replaced the file between openSync and fstatSync
// (stat.nlink === 0 on a regular file), reopen the replacement inode so
// concurrent atomicJson pulses never produce false hardlink/availability errors.
export function readRegularJson(file, label = 'proposal file') {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let fd;
    try { fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW); }
    catch (error) { throw new Error(`PR remark check: unreadable ${label}: ${error.code ?? error.message}`); }
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.nlink === 0 && attempt < 3) continue;
      requireMatch(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_MAILBOX_BYTES, `invalid ${label}`);
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  }
}

const readProposal = file => readRegularJson(file, 'proposal file');

function validateProposalShape(proposal) {
  requireMatch(proposal && typeof proposal === 'object' && !Array.isArray(proposal) &&
    Object.keys(proposal).sort().join(',') === PROPOSAL_KEYS, 'unexpected proposal fields');
  requireMatch(Array.isArray(proposal.remarks) && proposal.remarks.length > 0 &&
    proposal.remarks.every(item => item && typeof item === 'object' && !Array.isArray(item) &&
      Object.keys(item).sort().join(',') === REMARK_KEYS), 'unexpected remark fields');
}

function current(box) {
  if (!fs.existsSync(box.file)) return null;
  protectedInput(box.file, 'PR remark receipt', box.grants);
  const { receipt, checksum } = readJson(box.file);
  requireMatch(digest(receipt) === checksum, 'receipt damaged');
  return receipt;
}

const summary = remarks => remarks.map(remark => ({ id: remark.id, digest: remarkDigest(remark), decision: remark.decision }));
function verified(box, proposal, receipt) {
  requireMatch(receipt && receipt.id === proposal.id && receipt.proposal === digest(proposal) &&
    proposal.pins === box.binding.digest && digest(readProposal(box.signal)) === receipt.proposal, 'missing, superseded or changed request');
  validateProposalShape(proposal);
  requireMatch(digest(receipt.decisions) === digest(proposal.remarks), 'decision mismatch');
  requireMatch(!receipt.error && receipt.result, receipt.error ?? 'result missing');
  const { result } = receipt, role = box.pins.modelRoutes.roles['code-review-checker'];
  requireMatch(result.head === proposal.head && result.base === proposal.base &&
    result.model === role.model && result.engine === role.engine && receipt.checker === role.fingerprint &&
    digest(result.remarks) === digest(summary(proposal.remarks)), 'wrong commits, decisions or checker');
  parseRemarkCheck({ completed: true, verdicts: result.verdicts }, proposal.remarks);
  return result;
}

export function decisions(remarks) {
  requireMatch(Array.isArray(remarks), 'remarks must be an array');
  return remarks.map(({ id, source, title, body, urgent, head, decision, evidence }) =>
    ({ id, source, title, body, urgent, head, decision, evidence }));
}

function readCollectorState(box) {
  const incompatible = 'incompatible or unavailable collector; resume with ' + box.pins.packRoot +
    '/scripts/orchestrator/collector.mjs start for this attempt only after the orchestrator verifies and stops its idle incompatible holder and confirms exit; do not replace a live collector';
  const host = path.join(box.pins.root, 'consumed', box.issue + '-a' + box.attempt, 'collector.json');
  const lock = path.join(box.pins.root, 'reports', box.issue + '-collector-a' + box.attempt + '.lock');
  const load = file => {
    try { return readRegularJson(file, path.basename(file)); }
    catch { return null; }
  };
  const record = load(host);
  const holder = load(lock);
  const alive = load(box.alive);
  requireMatch(
    record && typeof record === 'object' && !Array.isArray(record) &&
    holder && typeof holder === 'object' && !Array.isArray(holder) &&
    alive && typeof alive === 'object' && !Array.isArray(alive),
    incompatible,
  );
  requireMatch(
    record.remarkProtocol === 1 &&
    record.packRoot === box.pins.packRoot &&
    Number.isInteger(record.pid) && record.pid > 0 &&
    typeof record.procStart === 'string' && record.procStart.length > 0 &&
    typeof record.lockId === 'string' && record.lockId.length > 0 &&
    holder.ready === true &&
    holder.pid === record.pid &&
    holder.procStart === record.procStart &&
    holder.lockId === record.lockId &&
    alive.pid === record.pid &&
    alive.procStart === record.procStart &&
    alive.lockId === record.lockId &&
    alive.issue === box.issue &&
    alive.attempt === box.attempt &&
    alive.packRoot === box.pins.packRoot &&
    Number.isSafeInteger(alive.counter) && alive.counter >= 1 &&
    (alive.requestId === null || (typeof alive.requestId === 'string' && UUID.test(alive.requestId))),
    incompatible,
  );
  return alive;
}

const defaultWait = async (_box, ms) => {
  await new Promise(resolve => setTimeout(resolve, ms));
  return ms;
};

// The worker keeps only a correlation token, never the verdict. Reread the
// original proposals on return and at ready so even a change of rationale fails.
// Wait uses only collector-alive.json (counter changes and accumulated pauses),
// never ps or wall-clock comparisons.
export async function submitRemarks(
  { pinsFile, worktree, base, head, input, state, remarks, graceMs = COLLECTOR_START_GRACE_MS, pollMs = 1000 },
  wait = defaultWait,
) {
  const box = channel({ file: pinsFile, digest: sha256File(pinsFile) });
  requireMatch(box.pins.worktree === worktree, 'wrong worktree');
  requireMatch(box.pins.packRoot === runtimePackRoot(), 'incompatible package; run ' + box.pins.packRoot + '/scripts/ship-pr.mjs check --pins');
  requireMatch(digest(decisions(readRegularJson(input, 'remarks input'))) === digest(remarks), 'input changed');
  readCollectorState(box);
  const proposal = { id: randomUUID(), pins: box.binding.digest, base, head, remarks };
  validateProposalShape(proposal);
  requireMatch(Buffer.byteLength(JSON.stringify(proposal, null, 2)) < MAX_MAILBOX_BYTES, 'proposal too large');
  withRemarkLock(box.binding, () => atomicJson(box.signal, proposal));

  const readDone = () => {
    const receipt = current(box);
    if (receipt?.id === proposal.id && !receipt.pending) {
      const result = verified(box, proposal, receipt);
      requireMatch(digest(decisions(readRegularJson(input, 'remarks input'))) === digest(remarks), 'input changed');
      atomicJson(state, { input, token: digest(receipt) });
      return result;
    }
    return null;
  };

  let lastIdentity = null;
  let lastCounter = null;
  let stalledMs = 0;
  let lastPauseMs = 0;
  let seenOwnRequest = false;

  for (;;) {
    requireMatch(digest(readProposal(box.signal)) === digest(proposal), 'proposal changed while waiting');
    requireMatch(digest(decisions(readRegularJson(input, 'remarks input'))) === digest(remarks), 'input changed');
    const done = readDone();
    if (done) return done;
    const alive = readCollectorState(box);
    const sameHolder = lastIdentity !== null && alive.pid === lastIdentity.pid && alive.procStart === lastIdentity.procStart;
    if (!sameHolder) {
      // A fresh collector incarnation replaces the previous one: reset stall and own-request tracking.
      lastIdentity = { pid: alive.pid, procStart: alive.procStart };
      lastCounter = alive.counter;
      stalledMs = 0;
      seenOwnRequest = false;
    } else if (alive.counter !== lastCounter) {
      lastCounter = alive.counter;
      stalledMs = 0;
    } else {
      stalledMs += lastPauseMs;
      if (stalledMs >= graceMs) throw new Error('PR remark check: ' + COLLECTOR_ALIVE_STALL_REASON);
    }
    if (alive.requestId === proposal.id) {
      seenOwnRequest = true;
    } else if (seenOwnRequest) {
      // Own requestId disappeared: reread receipt once before refusing.
      const reread = readDone();
      if (reread) return reread;
      throw new Error('PR remark check: collector finished request without publishing a final receipt');
    }
    const waited = await wait(box, pollMs);
    lastPauseMs = typeof waited === 'number' && Number.isFinite(waited) && waited >= 0 ? waited : pollMs;
  }
}

function proofKey({ request, proof, repo, number, base, live, snapshot }) {
  return digest({ pins: request.pins, collectionId: request.collectionId, proof: proof.receipt,
    repo: repo.toLowerCase(), number, base, tip: snapshot.baseRefOid, head: request.head, pack: request.packRoot, routes: request.modelRoutes, live });
}

export function checkedRemarks(context, state) {
  const box = channel(context.request.pins);
  const receipt = current(box), marker = readRegularJson(state, 'remark state file');
  requireMatch(marker && typeof marker === 'object' && !Array.isArray(marker) &&
    Object.keys(marker).sort().join(',') === 'input,token', 'unexpected worker verdict');
  requireMatch(receipt && receipt.context === proofKey(context) && marker.token === digest(receipt), 'missing or stale receipt');
  const proposal = readProposal(box.signal);
  requireMatch(proposal.head === context.request.head && proposal.base === context.base &&
    digest(proposal.remarks) === digest(decisions(readRegularJson(marker.input, 'remarks input'))), 'changed decisions or evidence');
  return { ...verified(box, proposal, receipt), decisions: receipt.decisions };
}

// Read a fixed mailbox only. Never follow a worker-selected path, choose a
// model from the proposal, or accept the worker's account of the PR or base.
export async function collectRemarksOnce(binding, resolveContext, run = runRemarkCheck, hooks = {}) {
  const box = channel(binding);
  if (!fs.existsSync(box.signal)) return;
  const proposal = readProposal(box.signal);
  requireMatch(typeof proposal?.id === 'string' && UUID.test(proposal.id), 'invalid proposal id');
  const previous = current(box);
  if (previous?.id === proposal.id) {
    if (previous.pending) {
      const interrupted = { ...previous, pending: false, error: 'collector interrupted, repeat check' };
      atomicJson(box.file, { receipt: interrupted, checksum: digest(interrupted) });
    }
    return;
  }
  const receipt = { id: proposal.id, proposal: digest(proposal), decisions: Array.isArray(proposal.remarks) ? proposal.remarks : [] };
  const publish = value => {
    const clean = JSON.parse(JSON.stringify(value));
    atomicJson(box.file, { receipt: clean, checksum: digest(clean) });
  };
  withRemarkLock(binding, () => {
    requireMatch(digest(readProposal(box.signal)) === receipt.proposal, 'proposal changed before admission');
    publish({ ...receipt, error: 'incomplete', pending: true });
  });
  let started = false;
  try {
    await hooks.onStart?.(proposal.id);
    started = true;
    validateProposalShape(proposal);
    const { pins } = box;
    requireMatch(proposal.pins === binding.digest && pins.packRoot === runtimePackRoot(), 'attempt or package changed');
    const context = await resolveContext();
    const { request, base, live } = context;
    requireMatch(digest(request.pins) === digest(binding) && request.head === proposal.head && base === proposal.base,
      'stale attempt or commits');
    requireMatch(Array.isArray(proposal.remarks) && proposal.remarks.length && proposal.remarks.length === live.length &&
      proposal.remarks.every(item => live.some(actual => actual.digest === remarkDigest(item))), 'PR remarks changed');
    const result = await run({
      root: pins.root, base, head: request.head, remarks: proposal.remarks, worktree: pins.worktree,
      workerWritableRoots: pins.workerWritableRoots, packRoot: pins.packRoot, roles: pins.modelRoutes.roles,
      delivery: deliveryTiming(pins.root, box.issue),
    });
    const answer = { ...receipt, result, context: proofKey(context), checker: pins.modelRoutes.roles['code-review-checker'].fingerprint };
    verified(box, proposal, answer);
    requireMatch(proofKey(await resolveContext()) === answer.context, 'review or PR changed during check');
    publish(answer);
  } catch (error) {
    publish({ ...receipt, error: error.message });
  } finally {
    if (started) await hooks.onFinish?.(proposal.id);
  }
}
