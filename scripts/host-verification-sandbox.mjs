import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// /usr/bin/git's Xcode wrapper uses this cache even when a test changes HOME and TMPDIR.
const XCRUN_CACHE = '^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[^/]+)?$';

export function createHostVerificationTemp() {
  const inherited = fs.realpathSync(os.tmpdir());
  if (process.platform !== "darwin") return fs.mkdtempSync(path.join(inherited, "mono-host-verify-"));

  // Claude's internal temp path has a 44-byte limit. Nested gate tests must
  // create their own subtrees inside the outer verification's writable temp.
  const parent = inherited.match(/^(\/private\/tmp(?:\/v[A-Za-z0-9]{6})+)(?:\/|$)/)?.[1] ?? "/private/tmp";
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

export function hostVerificationSandbox(checkout, tempRoot, platform = process.platform) {
  const directories = [checkout, tempRoot].map(directory => fs.realpathSync(directory));
  const devices = ["/dev/null", "/dev/tty"].map(device => fs.realpathSync(device));
  if (platform === "darwin") {
    const writes = [
      ...directories.map(directory => `(subpath ${JSON.stringify(directory)})`),
      ...devices.map(device => `(literal ${JSON.stringify(device)})`),
      `(regex #"${XCRUN_CACHE}")`,
    ];
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* ${writes.join(" ")})`,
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
