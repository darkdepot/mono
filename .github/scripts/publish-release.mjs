#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const TAG_RE = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const PLATFORMS = ["linux-arm64", "linux-x64", "macos-arm64", "macos-x64"];

function fail(msg) {
  console.error(`publish-release: ${msg}`);
  process.exit(1);
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function runGh(args) {
  return spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function runGhOrFail(args) {
  const res = runGh(args);
  if (res.error) fail(`gh failed: ${res.error.message}`);
  if (res.status !== 0) {
    fail(`gh ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--tag") out.tag = argv[++i];
    else if (a === "--notes-file") out.notesFile = argv[++i];
    else if (a === "--assets-dir") out.assetsDir = argv[++i];
    else fail(`unknown argument: ${a}`);
  }
  if (!out.tag || !out.notesFile || !out.assetsDir) {
    fail("usage: publish-release.mjs --tag vX.Y.Z --notes-file <file> --assets-dir <dir>");
  }
  return out;
}

function remoteSha256(tag, asset, tmpDir) {
  if (typeof asset?.digest === "string" && /^sha256:[0-9a-fA-F]{64}$/.test(asset.digest)) {
    return asset.digest.slice(7).toLowerCase();
  }
  const dest = path.join(tmpDir, asset.name);
  runGhOrFail(["release", "download", tag, "--pattern", asset.name, "--output", dest]);
  return sha256File(dest);
}

const { tag, notesFile, assetsDir } = parseArgs(process.argv.slice(2));
const match = TAG_RE.exec(tag);
if (!match) fail(`invalid release tag: ${tag}`);
const ver = match[1];
if (!fs.existsSync(notesFile)) fail(`notes file not found: ${notesFile}`);

const assetNames = [
  ...PLATFORMS.map((p) => `mono-${ver}-${p}`),
  `mono-${ver}-pack.tar.gz`,
  `mono-${ver}-manifest.json`,
  "SHA256SUMS.txt",
];
const localPaths = new Map();
const localSums = new Map();
for (const name of assetNames) {
  const full = path.join(assetsDir, name);
  if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
    fail(`missing or empty local release asset: ${full}`);
  }
  localPaths.set(name, full);
  localSums.set(name, sha256File(full));
}

const view = runGh(["release", "view", tag, "--json", "isDraft,assets"]);
if (view.error) fail(`gh failed: ${view.error.message}`);

if (view.status !== 0) {
  const detail = `${view.stderr || ""}\n${view.stdout || ""}`;
  if (!/release not found|not found|404/i.test(detail)) {
    fail(`gh release view ${tag} failed: ${detail.trim()}`);
  }
  // Create as draft first, upload all assets, then publish so an interrupted upload never exposes a partial release.
  runGhOrFail([
    "release", "create", tag, "--draft", "--verify-tag",
    "--title", `Mono ${tag}`,
    "--notes-file", notesFile,
    ...assetNames.map((n) => localPaths.get(n)),
  ]);
  runGhOrFail(["release", "edit", tag, "--draft=false"]);
  console.log(`Published new release ${tag} with ${assetNames.length} assets.`);
  process.exit(0);
}

let release;
try {
  release = JSON.parse(view.stdout);
} catch (error) {
  fail(`invalid JSON from gh release view: ${error.message}`);
}
if (typeof release?.isDraft !== "boolean" || !Array.isArray(release?.assets)) {
  fail("unexpected gh release view payload (expected isDraft and assets)");
}

if (release.isDraft) {
  // Draft is not public yet: replace any partial draft assets and publish cleanly.
  runGhOrFail(["release", "upload", tag, ...assetNames.map((n) => localPaths.get(n)), "--clobber"]);
  runGhOrFail([
    "release", "edit", tag, "--draft=false",
    "--title", `Mono ${tag}`,
    "--notes-file", notesFile,
  ]);
  console.log(`Completed draft release ${tag} and published ${assetNames.length} assets.`);
  process.exit(0);
}

// Published release: never overwrite existing assets; verify SHA-256 of present ones and upload only missing ones.
const remoteByName = new Map(release.assets.map((a) => [a.name, a]));
const present = assetNames.filter((n) => remoteByName.has(n));
const missing = assetNames.filter((n) => !remoteByName.has(n));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-publish-check-"));
try {
  for (const name of present) {
    const publishedSha = remoteSha256(tag, remoteByName.get(name), tmpDir);
    const expectedSha = localSums.get(name);
    if (publishedSha !== expectedSha) {
      fail(`published asset ${name} SHA-256 mismatch: published=${publishedSha}, built=${expectedSha}; refusing to overwrite`);
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (missing.length === 0) {
  console.log(`Release ${tag} is already published with all ${assetNames.length} matching assets; nothing to upload.`);
  process.exit(0);
}

runGhOrFail(["release", "upload", tag, ...missing.map((n) => localPaths.get(n))]);
console.log(`Uploaded ${missing.length} missing asset(s) to published release ${tag}: ${missing.join(", ")}.`);
