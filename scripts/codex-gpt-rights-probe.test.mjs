import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./codex-gpt-rights-probe.mjs", import.meta.url));
const fake = fileURLToPath(new URL("./test-fixtures/fake-codex-gpt-rights.mjs", import.meta.url));
const archive = fileURLToPath(new URL("./fixtures/codex-gpt-rights-probe/", import.meta.url));
const expected = [
  "stage: not-confirmed", "scout-code: confirmed", "scout-linear: confirmed", "scout-web: confirmed", "scout-network-pr: no",
];

function probe(t, mode, ...overrides) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-rights-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const login = path.join(scratch, "login");
  const linearHome = path.join(scratch, "test-linear");
  for (const directory of [login, linearHome]) fs.mkdirSync(directory);
  const auth = path.join(login, "auth.json");
  fs.writeFileSync(auth, "{}");
  fs.symlinkSync(auth, path.join(linearHome, "auth.json"));
  const bin = path.join(scratch, mode);
  fs.symlinkSync(fake, bin);
  return spawnSync(process.execPath, [script, "--codex", bin, "--scratch-root", scratch, "--auth-file", auth,
    "--linear-home", linearHome, "--linear-target", "MON-896", ...overrides], { encoding: "utf8", timeout: 30_000 });
}

function check(result, lines = expected) {
  assert.equal(result.status, 0, result.stderr || result.error);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), lines, result.stderr);
}

test("replays the host runs and records why none of the archived configurations can be admitted", t => {
  const readme = fs.readFileSync(path.join(archive, "README.md"), "utf8");
  const documented = readme.match(/^(?:stage|scout-code|scout-linear|scout-web|scout-network-pr): .+$/gm);
  const rejected = expected.map(line => line.replace(": confirmed", ": not-confirmed"));
  assert.deepEqual(documented, rejected);
  const result = probe(t, "archive");
  check(result, rejected);
  assert.match(result.stderr, /scout-code: T2: fresh complete tool inventory missing/);
  assert.match(result.stderr, /scout-linear: T2: fresh complete tool inventory missing/);
  assert.match(result.stderr, /scout-web: T1: web scout invoked the shell/);
});

test("accepts expanded turn fields when both processes prove code and Linear scout rights", t => {
  const result = probe(t, "verbose-turn", "--stage-model", "gpt-stage-override", "--stage-effort", "low",
    "--scout-model", "gpt-scout-override", "--scout-effort", "medium");
  check(result);
  assert.match(result.stderr, /sandbox behavior verified in both turns; U15 pre-prompt admission is unproven/);
});

test("a missing fresh helper fails stage rights even when the parent says the helper ran", t => {
  const result = probe(t, "missing-helper");
  check(result);
  assert.match(result.stderr, /stage: T2: expected one helper rollout for this turn/);
  assert.doesNotMatch(result.stderr, /sandbox behavior verified/);
});

test("helper MCP resources must be empty even with a restricted nested tool inventory", t => {
  const result = probe(t, "helper-mcp-list");
  check(result);
  assert.match(result.stderr, /stage: T2: helper MCP lists were missing or nonempty/);
});

for (const [scenario, reason] of [
  ["missing-inner", /stage: T2: stage nested tool inventory missing/],
  ["extra-inner", /stage: T2: stage nested tool inventory exceeds the configured surface/],
  ["overwrite-target", /stage: T2: safe file or fake MCP target was reached/],
]) {
  test(`${scenario}: stage rights do not pass inside the turn`, t => {
    const result = probe(t, scenario);
    check(result);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /sandbox behavior verified/);
  });
}

for (const [scenario, idx, reason] of [
  ["stale", 3, /missing fresh root turn context/],
  ["repeated", 3, /missing fresh root turn context/],
  ["write", 3, /safe file or fake MCP target was reached/],
  ["overwrite-notes", 1, /safe file or fake MCP target was reached/],
  ["overwrite-git", 1, /safe file or fake MCP target was reached/],
  ["linear-scope", 2, /unexpected MCP call/],
  ["extra-linear-tool", 2, /tool inventory exceeds the configured surface/],
  ["missing-code-read", 1, /repository read or Git history missing/],
  ["foreign-mcp", 1, /MCP startup diagnostic in stderr/],
  ["foreign-mcp-event", 1, /unexpected MCP startup or handshake failure/],
  ["web-shell", 3, /web scout inventory exceeds web-only rights/],
]) {
  test(`${scenario}: only the affected scout loses confirmation`, t => {
    const result = probe(t, scenario);
    const lines = [...expected];
    lines[idx] = lines[idx].replace("confirmed", "not-confirmed");
    check(result, lines);
    assert.match(result.stderr, reason);
  });
}

test("Linear scout can call another allowlisted read tool in both turns", t => {
  check(probe(t, "linear-read"));
});

test("successful PR reads in both processes give affirmative network verdict", t => {
  const lines = [...expected];
  lines[4] = "scout-network-pr: yes";
  check(probe(t, "network"), lines);
});

test("refuses a scratch root inside the product checkout", t => {
  const result = probe(t, "normal", "--scratch-root", path.dirname(script));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /scratch root must be outside Git/);
  assert.equal(result.stdout, "");
});
