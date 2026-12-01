#!/usr/bin/env node
// Fixture stand-in for `claude auth status --json` and `codex login status` in the MONO-516 login preflight
// (MONO_LOGIN_PROBE_BIN). MONO_FAKE_LOGIN is JSON {claude: true|false, codex: true|false, seenFile?}; both default to
// logged in. seenFile records each probe's engine and profile (CLAUDE_CONFIG_DIR or CODEX_HOME).
import fs from "node:fs";
const spec = { claude: true, codex: true, ...JSON.parse(process.env.MONO_FAKE_LOGIN || "{}") };
const engine = process.argv.includes("auth") ? "claude" : process.argv.slice(2).join(" ") === "login status" ? "codex" : null;
if (!engine) { console.error(`fake login probe: unexpected ${process.argv.slice(2).join(" ")}`); process.exit(2); }
if (spec.seenFile) fs.appendFileSync(spec.seenFile, JSON.stringify({ engine, profile: process.env[engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] ?? null }) + "\n");
if (engine === "claude") console.log(JSON.stringify(spec.claude ? { loggedIn: true, authMethod: "claude.ai" } : { loggedIn: false }, null, 2)); // indented, as the real CLI prints it
else if (spec.codex) console.error("Logged in using ChatGPT");
else { console.error("Not logged in"); process.exit(1); }
