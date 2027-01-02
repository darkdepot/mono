import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acceptLsofResult, checkBusy, measureTree, parseLsofCwds, parsePsCommands, readBusySnapshot } from "./cleanup.mjs";

test("parseLsofCwds and parsePsCommands require self-visibility and exclude zombies", () => {
  assert.equal(parseLsofCwds("p999\nfcwd\nn/tmp/other\n", 123), null);
  assert.deepEqual(parseLsofCwds("p123\nfcwd\nn/tmp/self\np999\nf4\nn/tmp/open.txt\n", 123), ["/tmp/open.txt"]);
  assert.equal(parsePsCommands("  999 S node other.js\n", 123), null);
  assert.deepEqual(parsePsCommands("  123 S node self.js\n  999 S node other.js\n  998 Z zombie\n", 123), ["node other.js"]);
});

test("checkBusy fails closed on missing snapshot and detects cwd, open file, and command references", t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-busy-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(checkBusy(dir, null).ok, false);
  assert.equal(checkBusy(dir, { cwds: null, commands: [] }).ok, false);
  assert.equal(checkBusy(dir, { cwds: [], commands: null }).ok, false);
  assert.equal(checkBusy(dir, { cwds: [], commands: [] }).ok, true);
  assert.equal(checkBusy(dir, { cwds: [path.join(dir, "sub")], commands: [] }, "qa workspace").ok, false);
  assert.equal(checkBusy(dir, { cwds: [], commands: [`node ${dir}/app.mjs`] }, "qa workspace").ok, false);
  assert.equal(checkBusy(dir, { cwds: [], commands: [`node ${dir}-sibling/app.mjs`] }, "qa workspace").ok, true);
});

test("readBusySnapshot succeeds on live host and measureTree counts files and deduplicates hard links", t => {
  assert.ok(readBusySnapshot() !== null);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-measure-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.txt");
  const b = path.join(dir, "b.txt");
  fs.writeFileSync(a, "x".repeat(4096));
  fs.linkSync(a, b);
  const single = measureTree(a);
  const tree = measureTree(dir);
  assert.equal(tree.files, 2);
  assert.equal(tree.bytes, single.bytes);
});

test("checkBusy resolves parent-directory symlinks even for large cwd lists outside /tmp and /var", t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-sym-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realParent = path.join(dir, "real-parent");
  const wt = path.join(realParent, "wt");
  const symParent = path.join(dir, "sym-parent");
  fs.mkdirSync(wt, { recursive: true });
  fs.symlinkSync(realParent, symParent);
  const filler = Array.from({ length: 80 }, (_, i) => `/nonexistent/filler-${i}`);
  const viaSymlink = path.join(symParent, "wt", "sub");
  fs.mkdirSync(viaSymlink, { recursive: true });
  assert.equal(checkBusy(wt, { cwds: [...filler, viaSymlink], commands: [] }, "worktree").ok, false);
});

test("acceptLsofResult and readBusySnapshot reject partial lsof output with exit code 1", async t => {
  assert.equal(acceptLsofResult({ status: 1, stdout: `p${process.pid}\nfcwd\nn/\n`, stderr: "" }, process.pid), null);
  assert.deepEqual(acceptLsofResult({ status: 0, stdout: `p${process.pid}\nfcwd\nn/\np999\nf4\nn/tmp/x\n`, stderr: "" }, process.pid), ["/tmp/x"]);
  if (process.platform === "linux") return;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-lsof1-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "lsof"), `#!/bin/sh\nprintf 'p%s\\nfcwd\\nn/\\n' "$PPID"\nexit 1\n`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });
  assert.equal(readBusySnapshot(), null);
});
