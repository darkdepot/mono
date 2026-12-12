import { hostVerificationSandbox, probeHostVerificationSandbox } from "../host-verification-sandbox.mjs";

export function usableHostVerificationSandbox(t, checkout, tempRoot, required = process.env.MONO_REQUIRE_HOST_SANDBOX === "1") {
  const sandbox = hostVerificationSandbox(checkout, tempRoot);
  try {
    probeHostVerificationSandbox(sandbox, { cwd: checkout, env: process.env });
    return sandbox;
  } catch (error) {
    // A restricted local shell can lack this capability. CI provisions it.
    if (required) throw error;
    const unavailable = /sandbox_apply: Operation not permitted|bwrap: No permissions to create a new namespace|bwrap: .*(?:namespace|user ns).*?(?:Operation not permitted|Permission denied|No space left on device|ENOSPC)/;
    if (error.cause?.code !== "ENOENT" && !unavailable.test(error.message)) throw error;
    t.skip(error.message);
    return null;
  }
}
