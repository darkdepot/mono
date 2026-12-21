import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createHostVerificationTemp, hostVerificationSandbox, probeHostVerificationSandbox } from "../host-verification-sandbox.mjs";
import { verificationMount } from "../decision-storage.mjs";
import { registerFixtureCatalog } from "./decision-home.mjs";

export async function checkVolumeProbe(root = createHostVerificationTemp()) {
  const { claudeCli } = await import('../transports/claude-cli.mjs');
  const { workerTempName } = await import('../wall-claude-probe/pack.mjs');
  const { spawnWorker } = await import('../orchestrator/launch.mjs');
  const mount = verificationMount(root);
  assert.ok(mount);
  assert.equal(path.dirname(root), path.join(mount, 't'));
  for (const child of ['', 'j']) {
    const candidate = path.join(root, child, workerTempName);
    assert.equal(claudeCli.temporaryDirectory([candidate]), candidate);
    await assert.rejects(spawnWorker({ root, issue: 'MONO-908', writable_roots: [candidate] }),
      /overlaps private host verification volumes/);
  }
  return root;
}

export function usableHostVerificationSandbox(t, checkout, tempRoot, required = process.env.MONO_REQUIRE_HOST_SANDBOX === "1", options = {}) {
  const sandbox = hostVerificationSandbox(checkout, tempRoot, process.platform, options.protectedRoots ?? [], { darwinUserTemp: options.darwinUserTemp === true });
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

// Use the production checkout, marker, child group and log for live probes.
export async function verifyFixture(root, repo, verification, { darwinUserTemp = false } = {}) {
  const { execFileSync } = await import("node:child_process");
  const { runHostVerification } = await import("../gate.mjs");
  const { settleHostRun } = await import("../review-rounds.mjs");
  const catalog = registerFixtureCatalog(path.dirname(root));
  const evidence = path.join(root, "evidence");
  const pins = path.join(root, "dispatch", "MONO-908-a1", "pins.json");
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({
    root,
    evidenceRoot: evidence,
    ...(darwinUserTemp ? { hostVerificationDarwinUserTemp: true } : {}),
  }));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const id = `preflight-collect:${head}:1`;
  try {
    const result = await runHostVerification(verification, repo, head, evidence, id, pins);
    const log = fs.readFileSync(result.log, "utf8");
    assert.equal(result.exitCode, 0, log);
    return log;
  } finally {
    settleHostRun(evidence, id, pins);
    catalog.unregister();
  }
}
