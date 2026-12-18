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

export function channel(binding) {
  const pins = effectivePins({ pins: binding });
  const name = /^([A-Z][A-Z0-9]*-\d+)-a([1-9]\d*)$/.exec(path.basename(path.dirname(binding.file)));
  requireMatch(name && binding.file === path.join(pins.root, 'dispatch', name[0], 'pins.json'), 'invalid attempt');
  const grants = [pins.root, pins.worktree, ...pins.workerWritableRoots, ...workerGrants(pins.root)];
  const root = evidenceStorage(pins.evidenceRoot, grants);
  const file = path.join(root, 'remark-checks', digest(binding) + '.json');
  requireMatch(validateEvidenceGrants(file, grants) === file, 'receipt path changed');
  requireMatch(pins.modelRoutes?.roles?.['code-review-checker']?.fingerprint, 'missing pinned checker');
  return { pins, binding, file, grants, issue: name[1], attempt: Number(name[2]), signal: proposalFile(pins.root, name[1], name[2]) };
}

// Mailboxes are mutable. Check the open descriptor to avoid following a
// replacement symlink or blocking the host on a substituted FIFO.
function readProposal(file) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    requireMatch(stat.isFile() && stat.nlink === 1 && stat.size <= 16 * 1024 * 1024, 'invalid proposal file');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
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
  return remarks.map(({ id, source, title, body, urgent, head, decision, evidence }) =>
    ({ id, source, title, body, urgent, head, decision, evidence }));
}

// The worker keeps only a correlation token, never the verdict. Reread the
// original proposals on return and at ready so even a change of rationale fails.
export async function submitRemarks({ pinsFile, worktree, base, head, input, state, remarks }, wait) {
  const box = channel({ file: pinsFile, digest: sha256File(pinsFile) });
  requireMatch(box.pins.worktree === worktree, 'wrong worktree');
  requireMatch(box.pins.packRoot === runtimePackRoot(), 'incompatible package; run ' + box.pins.packRoot + '/scripts/ship-pr.mjs check --pins');
  const host = path.join(box.pins.root, 'consumed', box.issue + '-a' + box.attempt, 'collector.json');
  const compatible = () => {
    const record = fs.existsSync(host) && readJson(host);
    const lock = path.join(box.pins.root, 'reports', box.issue + '-collector-a' + box.attempt + '.lock');
    const holder = fs.existsSync(lock) && readJson(lock);
    requireMatch(record?.remarkProtocol === 1 && record.packRoot === box.pins.packRoot &&
      record.pid === holder?.pid && record.procStart === holder?.procStart && holder.ready === true,
      'incompatible or unavailable collector; resume with ' + box.pins.packRoot + '/scripts/orchestrator/collector.mjs start for this attempt only after the orchestrator verifies and stops its idle incompatible holder and confirms exit; do not replace a live collector');
  };
  compatible();
  const proposal = { id: randomUUID(), pins: box.binding.digest, base, head, remarks };
  requireMatch(Buffer.byteLength(JSON.stringify(proposal, null, 2)) < 16 * 1024 * 1024, 'proposal too large');
  withRemarkLock(box.binding, () => atomicJson(box.signal, proposal));
  for (;;) {
    requireMatch(digest(readProposal(box.signal)) === digest(proposal), 'proposal changed while waiting');
    const receipt = current(box);
    if (receipt?.id === proposal.id && !receipt.pending) {
      const result = verified(box, proposal, receipt);
      requireMatch(digest(decisions(readJson(input))) === digest(remarks), 'input changed');
      atomicJson(state, { input, token: digest(receipt) });
      return result;
    }
    compatible();
    await wait(box);
  }
}

function proofKey({ request, proof, repo, number, base, live, snapshot }) {
  return digest({ pins: request.pins, collectionId: request.collectionId, proof: proof.receipt,
    repo: repo.toLowerCase(), number, base, tip: snapshot.baseRefOid, head: request.head, pack: request.packRoot, routes: request.modelRoutes, live });
}

export function checkedRemarks(context, state) {
  const box = channel(context.request.pins);
  const receipt = current(box), marker = readJson(state);
  requireMatch(Object.keys(marker).sort().join(',') === 'input,token', 'unexpected worker verdict');
  requireMatch(receipt && receipt.context === proofKey(context) && marker.token === digest(receipt), 'missing or stale receipt');
  const proposal = readProposal(box.signal);
  requireMatch(proposal.head === context.request.head && proposal.base === context.base &&
    digest(proposal.remarks) === digest(decisions(readJson(marker.input))), 'changed decisions or evidence');
  return { ...verified(box, proposal, receipt), decisions: receipt.decisions };
}

// Read a fixed mailbox only. Never follow a worker-selected path, choose a
// model from the proposal, or accept the worker's account of the PR or base.
export async function collectRemarksOnce(binding, resolveContext, run = runRemarkCheck) {
  const box = channel(binding);
  if (!fs.existsSync(box.signal)) return;
  const proposal = readProposal(box.signal);
  requireMatch(typeof proposal.id === 'string' && /^[a-f0-9-]{36}$/.test(proposal.id), 'invalid proposal id');
  const previous = current(box);
  if (previous?.id === proposal.id) {
    if (previous.pending) {
      const interrupted = { ...previous, pending: false, error: 'collector interrupted, repeat check' };
      atomicJson(box.file, { receipt: interrupted, checksum: digest(interrupted) });
    }
    return;
  }
  const receipt = { id: proposal.id, proposal: digest(proposal), decisions: proposal.remarks ?? [] };
  const publish = value => {
    const receipt = JSON.parse(JSON.stringify(value));
    atomicJson(box.file, { receipt, checksum: digest(receipt) });
  };
  withRemarkLock(binding, () => {
    requireMatch(digest(readProposal(box.signal)) === receipt.proposal, 'proposal changed before admission');
    publish({ ...receipt, error: 'incomplete', pending: true });
  });
  try {
    const { pins } = box;
    requireMatch(proposal.pins === binding.digest && pins.packRoot === runtimePackRoot(), 'attempt or package changed');
    const context = await resolveContext();
    const { request, base, live } = context;
    requireMatch(digest(request.pins) === digest(binding) && request.head === proposal.head && base === proposal.base,
      'stale attempt or commits');
    requireMatch(Array.isArray(proposal.remarks) && proposal.remarks.length && proposal.remarks.length === live.length &&
      proposal.remarks.every(item => live.some(actual => actual.digest === remarkDigest(item))), 'PR remarks changed');
    const result = await run({ root: pins.root, base, head: request.head, remarks: proposal.remarks, worktree: pins.worktree,
      workerWritableRoots: pins.workerWritableRoots, packRoot: pins.packRoot, roles: pins.modelRoutes.roles,
      delivery: deliveryTiming(pins.root, box.issue) });
    const answer = { ...receipt, result, context: proofKey(context), checker: pins.modelRoutes.roles['code-review-checker'].fingerprint };
    verified(box, proposal, answer);
    requireMatch(proofKey(await resolveContext()) === answer.context, 'review or PR changed during check');
    publish(answer);
  } catch (error) { publish({ ...receipt, error: error.message }); }
}
