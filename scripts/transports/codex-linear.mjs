import fs from "node:fs";

// Codex died parsing its config before any thread: the launch environment, not the work (MONO-509).
export function configParseDeath(log) {
  try {
    const stderr = fs.readFileSync(log.replace(/\.jsonl$/, ".stderr.log"), "utf8");
    if (!/Error loading config\.toml/.test(stderr)) return false;
    return !fs.readFileSync(log, "utf8").split("\n").some(line => { try { return JSON.parse(line).type === "thread.started"; } catch { return false; } });
  } catch { return false; }
}
