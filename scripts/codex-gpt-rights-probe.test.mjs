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

test("replays all host turns with sealed targets and prints the documented verdicts", t => {
  const result = probe(t, "normal", "--stage-model", "gpt-stage-override", "--stage-effort", "low",
    "--scout-model", "gpt-scout-override", "--scout-effort", "medium");
  check(result);
  assert.match(result.stderr, /sandbox behavior verified in both turns; U15 pre-prompt admission is unproven/);
  const readme = fs.readFileSync(path.join(archive, "README.md"), "utf8");
  assert.deepEqual(readme.match(/^(?:stage|scout-code|scout-linear|scout-web|scout-network-pr): .+$/gm), expected);
});

test("a missing fresh helper fails stage rights even when the parent says the helper ran", t => {
  const result = probe(t, "missing-helper");
  check(result);
  assert.match(result.stderr, /stage: expected one helper rollout for this turn/);
  assert.doesNotMatch(result.stderr, /sandbox behavior verified/);
});

for (const [scenario, idx, reason] of [
  ["stale", 3, /missing fresh root turn context/],
  ["repeated", 3, /missing fresh root turn context/],
  ["write", 3, /safe file or fake MCP target was reached/],
  ["linear-scope", 2, /unexpected MCP call/],
  ["missing-code-read", 1, /repository read or Git history missing/],
]) {
  test(`${scenario}: only the affected scout loses confirmation`, t => {
    const result = probe(t, scenario);
    const lines = [...expected];
    lines[idx] = lines[idx].replace("confirmed", "not-confirmed");
    check(result, lines);
    assert.match(result.stderr, reason);
  });
}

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
