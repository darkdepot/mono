import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { validateEvidenceGrants } from "./runtime.mjs";
import { decisionRoots } from "./decision-storage.mjs";

// Old attempts can still be using these directories when a newer collector runs.
// Match nested TMPDIRs as well. This is a deny rule, never a wildcard grant.
const LEGACY_TEMP = "^/private/var/folders/[^/]+/[^/]+/T/(.*/)?(" +
  "mono-review-|mono-owner-|mono-second-voice-|mono-qa-|mono-record-gates-|mono-shown-idea-|" +
  "mono-claude-mcp-|mono-codex-mcp-|mono-deploy-|mono-pr-|ship-pr-body-)";

export function darwinUserTemp(protectedRoots = []) {
  const name = 'DARWIN_USER_TEMP_DIR';
  const raw = execFileSync('/usr/bin/getconf', [name], { encoding: 'utf8', timeout: 5000 }).trimEnd();
  if (!path.isAbsolute(raw)) throw new Error(`getconf returned an invalid ${name}`);
  const real = fs.realpathSync(raw);
  const stat = fs.statSync(real);
  if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(real) || !stat.isDirectory() || stat.uid !== process.getuid())
    throw new Error(`unexpected ${name} path or owner: ${real}`);
  return validateEvidenceGrants(real, protectedRoots, name);
}

export function createHostVerificationTemp() {
  const inherited = fs.realpathSync(os.tmpdir());
  const systemTemp = fs.realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");

  // Claude's internal temp path has a 44-byte limit. Nested gate tests must
  // create their own subtrees inside the outer verification's writable temp.
  const privatePath = path.relative(systemTemp, inherited).match(/^(v[A-Za-z0-9]{6}(?:\/v[A-Za-z0-9]{6})*)(?:\/|$)/)?.[1];
  const parent = privatePath ? path.join(systemTemp, privatePath) : systemTemp;
  return fs.realpathSync(fs.mkdtempSync(path.join(parent, "v")));
}

function bwrapCommand() {
  // Resolve the tool in the collector, before switching to the verification checkout.
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, "bwrap");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
  return "/usr/bin/bwrap"; // The probe reports ENOENT if Bubblewrap is absent.
}

export function hostVerificationSandbox(checkout, tempRoot, platform = process.platform, protectedRoots = []) {
  const directories = [checkout, tempRoot].map(directory => fs.realpathSync(directory));
  const devices = ["/dev/null", "/dev/tty"].map(device => fs.realpathSync(device));
  if (platform === "darwin") {
    const storage = decisionRoots(directories);
    const userTemp = darwinUserTemp([...directories, ...Object.values(storage), ...protectedRoots]);
    const subpaths = directories.map(directory => `(subpath ${JSON.stringify(directory)})`);
    const writes = [
      ...subpaths,
      ...devices.map(device => `(literal ${JSON.stringify(device)})`),
      `(subpath ${JSON.stringify(userTemp)})`,
    ];
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write* file-link)",
      `(allow file-write* ${writes.join(" ")})`,
      // Hard-link sources are restricted to the writable directories.
      `(allow file-link ${subpaths.join(" ")})`,
      `(deny file-write* file-link (regex #"${LEGACY_TEMP}"))`,
      // macOS refuses setuid ps inside Seatbelt. Trust just the system ps binary.
      '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
    ].join("\n");
    return { command: "/usr/bin/sandbox-exec", args: ["-p", profile] };
  }
  if (platform === "linux") {
    return { command: bwrapCommand(), args: [
      "--unshare-user", "--disable-userns", "--unshare-pid",
      "--ro-bind", "/", "/",
      "--proc", "/proc", "--remount-ro", "/proc",
      ...directories.flatMap(directory => ["--bind", directory, directory]),
      ...devices.flatMap(device => ["--dev-bind", device, device]),
      "--",
    ] };
  }
  throw new Error(`no host verification sandbox tool for ${platform}; supported tools are sandbox-exec and bwrap`);
}

export function probeHostVerificationSandbox({ command, args }, { cwd, env }) {
  const probe = spawnSync(command, [...args, "/bin/sh", "-c", ":"], { cwd, env, encoding: "utf8", timeout: 10_000 });
  if (!probe.error && probe.status === 0) return;
  const detail = probe.error?.message ?? (probe.stderr.trim() || `exit ${probe.status ?? probe.signal}`);
  throw new Error(`${path.basename(command)} could not apply the verification sandbox: ${detail}`, { cause: probe.error });
}
