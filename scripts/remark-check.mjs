// Worker inputs for PR remarks settled without a code change: safe reads, the
// recorded fields and the lock that keeps them stable through the ready call.
import fs from 'node:fs';
import { tryDescriptorLock } from './runtime.mjs';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

function requireMatch(value, message) {
  if (!value) throw new Error('PR remark check: ' + message);
}

// Keep the recorded decisions stable through the final ready call.
// The worker needs only a read descriptor on its immutable pins.
export function withRemarkLock(binding, action) {
  if (!binding) return action();
  const fd = fs.openSync(binding.file, 'r');
  try {
    requireMatch(tryDescriptorLock(fd, { exclusive: true, label: 'remark check' }), 'another remark check or ready is in progress');
    return action();
  } finally { fs.closeSync(fd); }
}

// Worker inputs are mutable. Check the open descriptor to avoid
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
      requireMatch(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_INPUT_BYTES, `invalid ${label}`);
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  }
}

export function decisions(remarks) {
  requireMatch(Array.isArray(remarks), 'remarks must be an array');
  return remarks.map(({ id, source, title, body, urgent, head, decision, evidence }) =>
    ({ id, source, title, body, urgent, head, decision, evidence }));
}
