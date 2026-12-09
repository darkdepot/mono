import { hostVerificationSandbox, probeHostVerificationSandbox } from "../host-verification-sandbox.mjs";

export function usableHostVerificationSandbox(t, checkout, tempRoot) {
  const sandbox = hostVerificationSandbox(checkout, tempRoot);
  try {
    probeHostVerificationSandbox(sandbox, { cwd: checkout, env: process.env });
    return sandbox;
  } catch (error) {
    const unavailable = /sandbox_apply: Operation not permitted|bwrap: No permissions to create a new namespace|bwrap: .*(?:namespace|user ns).*?(?:Operation not permitted|Permission denied|No space left on device|ENOSPC)/;
    if (error.cause?.code !== "ENOENT" && !unavailable.test(error.message)) throw error;
    t.skip(error.message);
    return null;
  }
}
