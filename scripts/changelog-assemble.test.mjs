import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "./test-fixtures/shard.mjs";

const script = path.resolve("scripts/changelog-assemble.mjs");
const golden = JSON.parse(fs.readFileSync(new URL("./fixtures/changelog-u4/ordered.json", import.meta.url)));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-changelog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "changelog.d"));
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ landing: { changelog: {
    fragmentDir: "changelog.d", target: "CHANGELOG.md", heading: "## [Unreleased]",
  } } }));
  const target = path.join(root, "CHANGELOG.md");
  fs.writeFileSync(target, golden.initial);
  for (const [name, text] of Object.entries(golden.fragments)) fs.writeFileSync(path.join(root, "changelog.d", name), text);
  const run = (extra = [], nodeArgs = []) => spawnSync(process.execPath,
    [...nodeArgs, script, "--worktree", root, "--config", config, ...extra], { encoding: "utf8" });
  const snapshot = () => Object.fromEntries(["CHANGELOG.md", ...fs.readdirSync(path.join(root, "changelog.d")).map(name => `changelog.d/${name}`)]
    .map(name => [name, fs.readFileSync(path.join(root, name), "utf8")]));
  return { root, config, target, run, snapshot };
}

test("landing U4 golden: prefix and numeric order, preserve existing text, repeat", t => {
  const f = fixture(t);
  let r = f.run(); assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), golden.expected);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "changelog.d")), []);
  const before = f.snapshot(); r = f.run(); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.snapshot(), before);
});

test("landing U4 golden: --check prints result without mutations", t => {
  const f = fixture(t), before = f.snapshot();
  const r = f.run(["--check"]); assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, golden.expected); assert.deepEqual(f.snapshot(), before);
});

test("landing --issues reads only the requested section in first appearance order", t => {
  const f = fixture(t);
  const marker = key => `<!-- fragment: ${key} sha256:${"a".repeat(64)} -->`;
  fs.writeFileSync(f.target, [
    "## [Unreleased]",
    marker("MONO-1"),
    "## [0.66.0] - 2026-12-06",
    marker("MONO-10"),
    marker("MONO-3"),
    marker("MONO-10"),
    marker("OPS2-7"),
    "## Other notes",
    marker("MONO-99"),
    "## [0.65.0]",
    marker("MONO-2"),
  ].join("\r\n"));
  const before = f.snapshot();
  const r = f.run(["--issues", "0.66.0"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.deepEqual(JSON.parse(r.stdout), { version: "0.66.0", issues: ["MONO-10", "MONO-3", "OPS2-7"] });
  assert.deepEqual(f.snapshot(), before);
});

test("landing --issues distinguishes an empty section from a missing exact version", t => {
  const f = fixture(t);
  fs.writeFileSync(f.target, "## [0.66.0] - 2026-12-06\n\n## [0.65.0]\nNotes without fragments");
  const empty = f.run(["--issues", "0.65.0"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { version: "0.65.0", issues: [] });

  const missing = f.run(["--issues", "0.6.0"]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr, "changelog: missing changelog section: 0.6.0\n");
});

test("landing --issues requires a configured changelog", t => {
  const f = fixture(t);
  fs.writeFileSync(f.config, JSON.stringify({ landing: {} }));
  const r = f.run(["--issues", "0.66.0"]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "changelog: landing.changelog is not configured\n");
});

for (const scenario of ["empty", "missing-heading", "same-key-changed-content", "unreadable"]) {
  test(`landing U4 golden refusal without changes: ${scenario}`, t => {
    const f = fixture(t);
    if (scenario === "empty") fs.writeFileSync(path.join(f.root, "changelog.d/MONO-9.md"), " \n\t");
    if (scenario === "missing-heading") fs.writeFileSync(f.target, golden.initial.replace("## [Unreleased]", "## Other"));
    if (scenario === "same-key-changed-content") fs.writeFileSync(f.target, golden.expected);
    if (scenario === "same-key-changed-content") fs.appendFileSync(path.join(f.root, "changelog.d/MONO-9.md"), "- Changed.\n");
    const before = f.snapshot();
    if (scenario === "unreadable") fs.symlinkSync("missing-file", path.join(f.root, "changelog.d/MONO-11.md"));
    const r = f.run(); assert.equal(r.status, 1, r.stdout + r.stderr);
    const reason = { empty: "empty fragment: MONO-9", "missing-heading": "missing heading", "same-key-changed-content": "fragment digest mismatch: MONO-9", unreadable: "not a regular file" }[scenario];
    assert.ok(r.stderr.includes(reason), r.stderr);
    if (scenario === "unreadable") {
      assert.equal(fs.readlinkSync(path.join(f.root, "changelog.d/MONO-11.md")), "missing-file");
      fs.unlinkSync(path.join(f.root, "changelog.d/MONO-11.md"));
    }
    assert.deepEqual(f.snapshot(), before);
  });
}

test("landing U4 golden: key mentioned in prose is not a marker", t => {
  const f = fixture(t);
  fs.writeFileSync(f.target, golden.initial.replace("Existing text", "MONO-9 and MONO-10 Existing text"));
  const r = f.run(); assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), golden.expected.replace("Existing text", "MONO-9 and MONO-10 Existing text"));
});

test("landing U4 golden: interruption after atomic replacement before deletion", t => {
  const f = fixture(t), preload = path.join(f.root, "interrupt.cjs");
  fs.writeFileSync(preload, 'const fs = require("node:fs"); const unlink = fs.unlinkSync; fs.unlinkSync = function(file) { if (String(file).endsWith(".md")) process.exit(73); return unlink.apply(this, arguments); };\n');
  const r = f.run([], ["--require", preload]); assert.equal(r.status, 73, r.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), golden.expected);
  assert.equal(fs.readdirSync(path.join(f.root, "changelog.d")).length, 3);
  const retry = f.run(); assert.equal(retry.status, 0, retry.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), golden.expected);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "changelog.d")), []);
});

test("landing U4: replacement failure leaves target and records intact", t => {
  const f = fixture(t), before = f.snapshot(), preload = path.join(f.root, "rename-failure.cjs");
  fs.writeFileSync(preload, 'const fs = require("node:fs"); fs.renameSync = function() { throw new Error("fixture rename failure"); };\n');
  const r = f.run([], ["--require", preload]); assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes("fixture rename failure"));
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.readdirSync(f.root).some(name => name.endsWith(".tmp")), false);
});

test("landing U4 golden: a heading inside a fragment survives interruption and retry", t => {
  const f = fixture(t);
  const headingGolden = JSON.parse(fs.readFileSync(new URL("./fixtures/changelog-u4/heading-in-fragment.json", import.meta.url)));
  for (const [name, body] of Object.entries(headingGolden.fragments)) fs.writeFileSync(path.join(f.root, "changelog.d", name), body);
  const preload = path.join(f.root, "interrupt.cjs");
  fs.writeFileSync(preload, 'const fs = require("node:fs"); const unlink = fs.unlinkSync; fs.unlinkSync = function(file) { if (String(file).endsWith(".md")) process.exit(73); return unlink.apply(this, arguments); };\n');
  const first = f.run([], ["--require", preload]); assert.equal(first.status, 73, first.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), headingGolden.expected);
  const retry = f.run(); assert.equal(retry.status, 0, retry.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), headingGolden.expected);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "changelog.d")), []);
});

test("landing U4: absent policy is a no-op", t => {
  const f = fixture(t), before = f.snapshot(); fs.writeFileSync(f.config, "{}");
  const r = f.run(); assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("not configured")); assert.deepEqual(f.snapshot(), before);
});

test("landing U4: a directory alias cannot make the target a consumed fragment", t => {
  const f = fixture(t);
  fs.symlinkSync("changelog.d", path.join(f.root, "alias"), "dir");
  fs.writeFileSync(path.join(f.root, "changelog.d/MONO-9.md"), golden.initial);
  fs.writeFileSync(f.config, JSON.stringify({ landing: { changelog: {
    fragmentDir: "changelog.d", target: "alias/MONO-9.md", heading: "## [Unreleased]",
  } } }));
  const before = f.snapshot(), r = f.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stderr.includes("target must be outside fragmentDir"));
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.readlinkSync(path.join(f.root, "alias")), "changelog.d");
});

test("landing U4: atomic replacement preserves target permissions despite umask", t => {
  const f = fixture(t), preload = path.join(f.root, "restrictive-umask.cjs");
  fs.chmodSync(f.target, 0o664);
  fs.writeFileSync(preload, 'process.umask(0o077);\n');
  const r = f.run([], ["--require", preload]); assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(f.target).mode & 0o7777, 0o664);
  assert.equal(fs.readFileSync(f.target, "utf8"), golden.expected);
});

test("landing U4: reopened issue key already present in a prior release assembles cleanly into Unreleased", t => {
  const f = fixture(t);
  for (const name of fs.readdirSync(path.join(f.root, "changelog.d"))) fs.unlinkSync(path.join(f.root, "changelog.d", name));
  fs.writeFileSync(
    f.target,
    [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "## [0.80.0] - 2026-12-23",
      "",
      `<!-- fragment: MONO-1118 sha256:${"a".repeat(64)} -->`,
      "- Old entry (MONO-1118).",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(f.root, "changelog.d/MONO-1118.md"), "- New keyless outbox entry (MONO-1118).\n");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  const out = fs.readFileSync(f.target, "utf8");
  assert.match(out, /## \[Unreleased\]\n\n<!-- fragment: MONO-1118 sha256:[a-f0-9]{64} -->\n- New keyless outbox entry \(MONO-1118\)\./);
  assert.match(out, /## \[0\.80\.0\] - 2026-12-23\n\n<!-- fragment: MONO-1118 sha256:a{64} -->/);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "changelog.d")), []);
});

test("landing U4: non-release heading inside an Unreleased fragment never ends the Unreleased section", t => {
  const f = fixture(t);
  for (const name of fs.readdirSync(path.join(f.root, "changelog.d"))) fs.unlinkSync(path.join(f.root, "changelog.d", name));
  fs.writeFileSync(
    f.target,
    [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      `<!-- fragment: MONO-10 sha256:${"b".repeat(64)} -->`,
      "- Fragment containing fake version heading.",
      "",
      "## [1.2.3]",
      "",
      `<!-- fragment: MONO-11 sha256:${"c".repeat(64)} -->`,
      "- Still inside Unreleased after non-dated heading.",
      "",
      "## [0.80.0] - 2026-12-23",
      "",
      `<!-- fragment: MONO-1118 sha256:${"a".repeat(64)} -->`,
      "- Released entry.",
      "",
    ].join("\n"),
  );
  // MONO-11 sits after "## [1.2.3]" (not a dated release boundary), so a changed fragment MUST still fail mismatch!
  fs.writeFileSync(path.join(f.root, "changelog.d/MONO-11.md"), "- Changed MONO-11.\n");
  const mismatch = f.run();
  assert.equal(mismatch.status, 1);
  assert.ok(mismatch.stderr.includes("fragment digest mismatch: MONO-11"), mismatch.stderr);

  // Removing MONO-11 and adding MONO-1118 (which sits after exact "## [0.80.0] - 2026-12-23") succeeds!
  fs.unlinkSync(path.join(f.root, "changelog.d/MONO-11.md"));
  fs.writeFileSync(path.join(f.root, "changelog.d/MONO-1118.md"), "- Reopened MONO-1118.\n");
  const ok = f.run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(f.target, "utf8"), /## \[Unreleased\]\n\n<!-- fragment: MONO-1118 sha256:[a-f0-9]{64} -->\n- Reopened MONO-1118\./);
});

test("landing U4: plain-language summary before first fragment survives assemble and --issues", t => {
  const f = fixture(t);
  for (const name of fs.readdirSync(path.join(f.root, "changelog.d"))) fs.unlinkSync(path.join(f.root, "changelog.d", name));
  fs.writeFileSync(
    f.target,
    [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "- Короткий итог в черновике выпуска.",
      "",
      `<!-- fragment: MONO-10 sha256:${"b".repeat(64)} -->`,
      "- Запись MONO-10.",
      "",
      "## [0.101.0] - 2026-12-28",
      "",
      "- Краткий список простыми словами для 0.101.0.",
      "- Ещё один пункт для 0.101.0.",
      "",
      `<!-- fragment: MONO-1372 sha256:${"a".repeat(64)} -->`,
      "- Полная запись MONO-1372.",
      "",
      `<!-- fragment: MONO-1374 sha256:${"c".repeat(64)} -->`,
      "- Полная запись MONO-1374.",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(f.root, "changelog.d/MONO-11.md"), "- Новая запись MONO-11.\n");

  const assembled = f.run();
  assert.equal(assembled.status, 0, assembled.stderr);
  const out = fs.readFileSync(f.target, "utf8");
  const summaryIdx = out.indexOf("- Короткий итог в черновике выпуска.");
  const newFragIdx = out.indexOf("<!-- fragment: MONO-11 ");
  const oldFragIdx = out.indexOf("<!-- fragment: MONO-10 ");
  assert.ok(summaryIdx > 0 && newFragIdx > summaryIdx && oldFragIdx > newFragIdx, out);
  assert.ok(out.includes("- Краткий список простыми словами для 0.101.0.\n- Ещё один пункт для 0.101.0.\n"), out);

  const issues = f.run(["--issues", "0.101.0"]);
  assert.equal(issues.status, 0, issues.stderr);
  assert.deepEqual(JSON.parse(issues.stdout), { version: "0.101.0", issues: ["MONO-1372", "MONO-1374"] });
});
