#!/usr/bin/env node
// Builds deterministic release pack archive (mono-<ver>-pack.tar.gz) and manifest
// (mono-<ver>-manifest.json) from the exact commit of a release tag (refs/tags/<tag>^{commit}).
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { cleanGitEnv, readReleaseTree } from "../../scripts/pack-tree.mjs";
import { RELEASE_STORE_SCHEMA, computeManifestDigest } from "../../scripts/pack-releases.mjs";
import { isMain, requireWorkingGit } from "../../scripts/runtime.mjs";

const TAG_RE = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

function fail(msg) {
  console.error(`build-release-pack: ${msg}`);
  process.exit(1);
}

function isSafeRelativePath(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || path.posix.isAbsolute(rel)) {
    return false;
  }
  return rel.split("/").every((part) => part && part !== "." && part !== "..");
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i];
    else if (a === "--tag") out.tag = argv[++i];
    else if (a === "--out-dir") out.outDir = argv[++i];
    else fail(`unknown argument: ${a}`);
  }
  if (!out.repo || !out.tag || !out.outDir) {
    fail("usage: build-release-pack.mjs --repo <dir> --tag vX.Y.Z --out-dir <dir>");
  }
  return out;
}

export function buildReleasePack({ repo, tag, outDir, env = process.env }) {
  const match = TAG_RE.exec(tag ?? "");
  if (!match) throw new Error(`invalid release tag: ${tag}`);
  const repoDir = path.resolve(repo);
  const destDir = path.resolve(outDir);
  const expected = readReleaseTree(repoDir, tag, env);
  if (expected.version !== match[1]) {
    throw new Error(`tag ${tag} does not match VERSION ${expected.version}`);
  }

  const gitEnv = cleanGitEnv(env);
  const gitBin = requireWorkingGit(gitEnv);
  const gitShow = (args) => execFileSync(
    gitBin,
    ["-C", repoDir, "-c", "core.fsmonitor=false", "-c", "advice.graftFileDeprecated=false", ...args],
    { env: gitEnv, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const commitIsoRaw = gitShow(["show", "-s", "--format=%cI", expected.sha]).trim();
  const commitDate = new Date(commitIsoRaw);
  if (Number.isNaN(commitDate.getTime())) {
    throw new Error(`invalid commit timestamp for ${expected.sha}: ${commitIsoRaw}`);
  }
  const publishedAt = commitDate.toISOString();

  const runtimeSource = gitShow(["show", `${expected.sha}:scripts/runtime.mjs`]);
  const revMatch = /export\s+const\s+SURFACE_REVISION\s*=\s*(\d+)\s*;/.exec(runtimeSource);
  if (!revMatch || !Number.isSafeInteger(Number(revMatch[1])) || Number(revMatch[1]) <= 0) {
    throw new Error(`invalid or missing SURFACE_REVISION in ${expected.sha}:scripts/runtime.mjs`);
  }
  const surfaceRevision = Number(revMatch[1]);

  const files = {};
  for (const [rel, meta] of [...expected.tree.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (meta.mode === "040000") continue;
    if (!isSafeRelativePath(rel)) throw new Error(`unsafe relative path in tree: ${rel}`);
    files[rel] = { mode: meta.mode, hash: meta.hash };
  }

  const manifestCore = {
    schema: RELEASE_STORE_SCHEMA,
    tag: expected.tag,
    version: expected.version,
    commit: expected.sha.toLowerCase(),
    tree: expected.treeSha.toLowerCase(),
    algorithm: expected.algorithm,
    surfaceRevision,
    entryPaths: {
      skills: "skills",
      references: "references",
      templates: "templates",
      scripts: "scripts",
      agents: "agents",
      versionFile: "VERSION",
    },
    files,
  };
  const manifest = {
    ...manifestCore,
    manifestSha256: computeManifestDigest(manifestCore),
    publishedAt,
  };

  const tarBuffer = execFileSync(
    gitBin,
    ["-C", repoDir, "-c", "core.fsmonitor=false", "-c", "advice.graftFileDeprecated=false", "archive", "--format=tar", expected.sha],
    { env: gitEnv, maxBuffer: 256 * 1024 * 1024, timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (!tarBuffer || tarBuffer.length === 0) {
    throw new Error(`git archive produced an empty archive for ${expected.sha}`);
  }
  const gzBuffer = zlib.gzipSync(tarBuffer, { level: 9 });
  // Normalize gzip header OS byte to Unix (3) so re-runs across runners stay byte-identical.
  if (gzBuffer.length >= 10) gzBuffer[9] = 3;

  fs.mkdirSync(destDir, { recursive: true });
  const archiveName = `mono-${expected.version}-pack.tar.gz`;
  const manifestName = `mono-${expected.version}-manifest.json`;
  const archivePath = path.join(destDir, archiveName);
  const manifestPath = path.join(destDir, manifestName);
  fs.writeFileSync(archivePath, gzBuffer);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return {
    version: expected.version,
    commit: expected.sha.toLowerCase(),
    archiveName,
    manifestName,
    archivePath,
    manifestPath,
    manifest,
  };
}

if (isMain(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const res = buildReleasePack(args);
    console.log(`Built ${res.archiveName} and ${res.manifestName} for ${args.tag} (${res.commit}).`);
  } catch (error) {
    fail(error.message);
  }
}
