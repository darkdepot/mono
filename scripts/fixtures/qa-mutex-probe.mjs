// Test helper (MONO-529): a second process that uses the QA mutexes. The spec comes as JSON data in argv[2]; nothing in
// it is evaluated as code.
import fs from 'node:fs';
import { withTaskMutex, withStateMutex } from '../qa-mutex.mjs';
import { addRemarks } from '../qa-remarks.mjs';

const spec = JSON.parse(process.argv[2]);
if (spec.kind === 'task-try') withTaskMutex(spec.root, spec.issue, () => 0, { busyMs: 0 });
else if (spec.kind === 'state-write') withStateMutex(spec.root, () => fs.copyFileSync(spec.source, spec.target), { busyMs: 0 });
else if (spec.kind === 'hold') withTaskMutex(spec.root, spec.issue, () => { console.log('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); });
else if (spec.kind === 'die') withTaskMutex(spec.root, spec.issue, () => process.kill(process.pid, 'SIGKILL'));
else if (spec.kind === 'add-remarks') {
  for (let i = 0; i < spec.count; i++) addRemarks(spec.root, spec.issue, spec.head, [{ id: `${spec.name}-${i}`, source: 'qa', evidence: [spec.proof] }]);
  console.log('done');
} else throw new Error(`unknown probe ${spec.kind}`);
