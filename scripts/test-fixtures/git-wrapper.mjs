import fs from "node:fs";
import path from "node:path";

export function shellQuote(value) {
  const text = String(value);
  if (text.includes("\0")) throw new TypeError("shell argument must not contain NUL bytes");
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// Writes an executable POSIX sh wrapper (`#!/bin/sh` + `exec <realGit> "$@"`) instead of a symlink.
// Symlinking Apple's Git binary breaks its runtime prefix detection on macOS without full Xcode,
// making it fall back to /Applications/Xcode.app/Contents/Developer/usr (git-upload-pack/gitconfig).
export function writeGitWrapper(destPath, realGit) {
  if (typeof destPath !== "string" || !destPath) throw new TypeError("destPath must be a non-empty string");
  if (typeof realGit !== "string" || !realGit || realGit.includes("\0")) {
    throw new TypeError("realGit must be a non-empty path without NUL bytes");
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.unlinkSync(destPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const script = `#!/bin/sh\nexec ${shellQuote(realGit)} "$@"\n`;
  fs.writeFileSync(destPath, script, { mode: 0o755 });
  fs.chmodSync(destPath, 0o755);
  return destPath;
}
