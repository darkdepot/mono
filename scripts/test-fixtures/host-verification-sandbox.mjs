import { hostVerificationSandbox, probeHostVerificationSandbox } from "../host-verification-sandbox.mjs";

export function usableHostVerificationSandbox(t, checkout, tempRoot) {
  const sandbox = hostVerificationSandbox(checkout, tempRoot);
  try {
    probeHostVerificationSandbox(sandbox, { cwd: checkout, env: process.env });
    return sandbox;
  } catch (error) {
    if (error.cause?.code !== "ENOENT" &&
        !/sandbox_apply: Operation not permitted|bwrap: .*namespace.*(?:Operation not permitted|Permission denied)|bwrap: No permissions to create a new namespace/.test(error.message)) throw error;
    t.skip(error.message);
    return null;
  }
}
