#!/usr/bin/env node
// Fixture stand-in for `claude auth status --json` and `codex login status` in the MONO-516 login preflight
// (MONO_LOGIN_PROBE_BIN). MONO_FAKE_LOGIN is JSON {claude, codex: true|false|"api-key"|"hang", seenFile?, lockFile?, noise?};
// both default to a subscription login. seenFile records each probe's engine and profile (CLAUDE_CONFIG_DIR or
// CODEX_HOME) and, with lockFile, whether that lock was held. noise prints diagnostics to stderr first.
import fs from "node:fs";
const spec = { claude: true, codex: true, antigravity: true, ...JSON.parse(process.env.MONO_FAKE_LOGIN || "{}") };
const engine = process.argv.includes("auth") ? "claude" : process.argv.slice(2).join(" ") === "login status" ? "codex" : process.argv.slice(2).join(" ") === "models" ? "antigravity" : null;
if (!engine) { console.error(`fake login probe: unexpected ${process.argv.slice(2).join(" ")}`); process.exit(2); }
if (spec.seenFile) fs.appendFileSync(spec.seenFile, JSON.stringify({ engine, profile: engine === "antigravity" ? null : process.env[engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] ?? null,
  ...(spec.lockFile ? { locked: fs.existsSync(spec.lockFile) } : {}) }) + "\n");
if (spec.noise) console.error("warning: a plugin failed to load {\"loggedIn\": true}");
// A provider key in the environment switches the real Claude CLI to it.
const state = engine === "claude" && process.env.ANTHROPIC_API_KEY ? "api-key" : spec[engine];
if (state === "hang") await new Promise(resolve => setTimeout(resolve, 60_000));
if (engine === "claude") console.log(JSON.stringify(state === "api-key" ? { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }
  : state ? { loggedIn: true, authMethod: "claude.ai" } : { loggedIn: false }, null, 2)); // indented, as the real CLI prints it
else if (engine === "antigravity") {
  if (state) console.log("gemini-4-neon-high  Gemini Neon (High)");
  else { console.error("Error: Please sign in to view available models."); process.exit(1); }
} else if (state === "api-key") console.error("Logged in using an API key - sk-fixture***");
else if (state) console.error("Logged in using ChatGPT");
else { console.error("Not logged in"); process.exit(1); }
