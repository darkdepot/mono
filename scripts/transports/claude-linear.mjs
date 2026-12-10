import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

// MONO-572: which Linear a claude-cli worker reads and writes through, decided before the attempt is registered
// (as codex-linear.mjs does for Codex, MONO-509).
// mcp: the user's own `linear` MCP server (user or local scope, connected). It is handed to the worker as the only
// server of a strict --mcp-config file; claude.ai connectors stay off.
// connector: else the «claude.ai Linear» connector (connected). Connectors stay on, and the managed settings'
// allowedMcpServers admits only the Linear URL, so every other connector and every user, project or plugin server is
// blocked (observed on Claude Code 2.1.335, 04.12.2026: --strict-mcp-config would drop the connector too).
// none: an attempt launched before MONO-572 resumes as it launched, without any server.
// Neither path usable: the launch refuses before the attempt counts. MONO_CLAUDE_PROBE_BIN replaces the `claude` used
// for the probe (fixtures).
export const CONNECTOR_NAME = "claude.ai Linear";
export const CONNECTOR_URL = "https://mcp.linear.app/*";
export const USER_SERVER = "linear";
// The worker reads its Issue, comments and statuses and writes only comments and the Issue (status, description).
export const LINEAR_TOOLS = Object.freeze(["get_issue", "list_comments", "get_issue_status", "list_issue_statuses", "save_comment", "save_issue"]);
// Every other tool of the Linear MCP server as listed by the connector on 04.12.2026, denied by name as an extra guard
// (it also removes them from the worker's list). The guard that holds for a tool Linear adds later: only LINEAR_TOOLS
// are allowed and dontAsk refuses every other call; the startup check does not refuse such a tool.
export const OTHER_LINEAR_TOOLS = Object.freeze(["create_attachment", "create_attachment_from_upload", "create_initiative_label",
  "create_issue_label", "delete_attachment", "delete_comment", "delete_diff_comment", "delete_home_resource", "delete_status_update",
  "extract_images", "get_agent_skill", "get_attachment", "get_diff", "get_diff_threads", "get_document", "get_initiative",
  "get_milestone", "get_notifications", "get_project", "get_release", "get_release_note", "get_status_updates", "get_team",
  "get_template", "get_triage_responsibility", "get_user", "get_workspace", "list_agent_skills", "list_custom_views", "list_cycles",
  "list_diffs", "list_documents", "list_home_resources", "list_initiative_labels", "list_initiatives", "list_issue_labels",
  "list_issues", "list_milestones", "list_project_labels", "list_projects", "list_release_notes", "list_release_pipelines",
  "list_releases", "list_teams", "list_templates", "list_users", "mark_notification", "merge_diff", "prepare_attachment_upload",
  "prepare_file_upload", "resolve_diff_thread", "restore_initiative_label", "restore_issue_label", "restore_project_label",
  "retire_initiative_label", "retire_issue_label", "retire_project_label", "save_diff_comment", "save_document", "save_home_pin",
  "save_home_section", "save_initiative", "save_initiative_label", "save_issue_label", "save_milestone", "save_project",
  "save_project_label", "save_release", "save_release_note", "save_status_update", "search_documentation", "share_document",
  "share_issue", "submit_diff_review", "unshare_document", "unshare_issue", "update_diff", "whoami"]);
const PROBE_TIMEOUT_MS = 60_000;
const probeKeys = ["HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"];

// The server the worker sees, under its name in Claude's init event and its tool prefix.
export function linearServer(linearPath) {
  if (linearPath?.server) return linearPath.server;
  if (linearPath?.kind === "connector") return { name: CONNECTOR_NAME, prefix: "mcp__claude_ai_Linear__" };
  if (linearPath?.kind === "mcp") return { name: USER_SERVER, prefix: `mcp__${USER_SERVER}__` };
  return null;
}
export const allowedLinearTools = linearPath => linearServer(linearPath) ? LINEAR_TOOLS.map(tool => linearServer(linearPath).prefix + tool) : [];
export const deniedLinearTools = linearPath => linearServer(linearPath) ? OTHER_LINEAR_TOOLS.map(tool => linearServer(linearPath).prefix + tool) : [];

// `claude mcp get NAME`: exit 1 and «No MCP server named» when absent; otherwise Scope and Status lines. A failure is
// classified, never quoted: a diagnostic could carry a server URL or header.
function getServer(bin, name, env, cwd) {
  let stdout;
  try { stdout = execFileSync(bin, ["mcp", "get", name], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: PROBE_TIMEOUT_MS }); }
  catch (error) {
    const text = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    if (error.status === 1 && /No MCP server named/.test(text)) return { present: false };
    if (error.code === "ENOENT") return { error: "Claude Code is not installed (claude not found); install Claude Code and retry" };
    if (error.code === "ETIMEDOUT" || error.signal) return { error: `claude mcp get ${JSON.stringify(name)} did not answer within ${PROBE_TIMEOUT_MS / 1000} seconds` };
    return { error: `claude mcp get ${JSON.stringify(name)} failed (exit ${error.status ?? "unknown"})` };
  }
  const line = label => stdout.split("\n").map(item => item.trim()).find(item => item.startsWith(label + ":"))?.slice(label.length + 1).trim() ?? "";
  const scope = line("Scope"), status = line("Status");
  return { present: true, scope, status, connected: /^✔?\s*Connected\b/.test(status), unauthorized: /Needs authentication/i.test(status) };
}

// The project paths Claude Code may key a local-scope server by: the worktree, its real path, its Git top level and,
// for a linked worktree (dispatch runs in <repo>/.worktrees/<KEY>), the main checkout.
function projectPlaces(cwd) {
  const places = new Set([cwd]);
  try { places.add(fs.realpathSync(cwd)); } catch {}
  // A closed environment: an inherited GIT_DIR or GIT_WORK_TREE cannot redirect the lookup.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.homedir(), GIT_CONFIG_NOSYSTEM: "1" };
  const git = args => { try { return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim(); } catch { return ""; } };
  const top = git(["rev-parse", "--show-toplevel"]), common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (top) places.add(top);
  if (common && path.basename(common) === ".git") places.add(path.dirname(common));
  for (const place of [...places]) { try { places.add(fs.realpathSync(place)); } catch {} }
  return [...places];
}
// The `linear` server definition as Claude Code keeps it in ~/.claude.json: local scope (under the project path) wins
// over user scope (top level), as in Claude Code. It goes to the worker through a 0600 file, never argv or workers.json.
export function userServerLookup({ cwd = process.cwd(), home = os.homedir() } = {}) {
  let config; try { config = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")); } catch { return () => null; }
  const local = [...projectPlaces(cwd)].map(place => config?.projects?.[place]?.mcpServers);
  return name => {
    const project = local.find(servers => Object.hasOwn(servers ?? {}, name) && servers[name]);
    if (project) return { scope: "local", server: project[name] };
    const server = Object.hasOwn(config?.mcpServers ?? {}, name) ? config.mcpServers[name] : null;
    return server ? { scope: "user", server } : null;
  };
}
export const userServerDefinition = context => userServerLookup(context)(USER_SERVER);
export function userServerConfig({ cwd = process.cwd(), home = os.homedir(), scope } = {}) {
  const found = userServerDefinition({ cwd, home });
  return found && found.scope === scope ? found.server : null;
}
// The digest of a server definition: the launch hands over exactly the definition the probe saw (MONO-572 review).
export const definitionDigest = server => crypto.createHash("sha256").update(JSON.stringify(server)).digest("hex");
// A .mcp.json server named `linear` in the worktree or any ancestor (Claude Code searches upwards) would shadow a
// user-scope one in `claude mcp get`, and the probe would health-check (start) it outside any sandbox; such a server
// is never probed.
function projectShadow(cwd) {
  for (const start of projectPlaces(cwd)) {
    for (let place = start; ; place = path.dirname(place)) {
      try { if (JSON.parse(fs.readFileSync(path.join(place, ".mcp.json"), "utf8"))?.mcpServers?.[USER_SERVER]) return true; } catch {}
      if (path.dirname(place) === place) break;
    }
  }
  return false;
}
const scopeOf = text => /^User config/i.test(text) ? "user" : /^Local config/i.test(text) ? "local" : null;

export function probeEnvironment(env) {
  const probe = Object.fromEntries(probeKeys.filter(key => typeof env[key] === "string").map(key => [key, env[key]]));
  probe.USER ||= os.userInfo().username; // Claude finds its login in the Keychain by USER
  probe.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  if (env.MONO_CLAUDE_PROBE_BIN && env.MONO_FAKE_CLAUDE_LINEAR) probe.MONO_FAKE_CLAUDE_LINEAR = env.MONO_FAKE_CLAUDE_LINEAR; // fixtures only
  return probe;
}

// The user's server: its definition read first, then `claude mcp get linear` only for a user or local definition that
// no project server shadows. usable: connected in the scope of the definition.
function userState(bin, probeEnv, cwd, home) {
  const definition = userServerDefinition({ cwd, home });
  if (!definition) return { usable: false, absent: true };
  if (projectShadow(cwd))
    return { usable: false, reason: `a project .mcp.json also defines ${USER_SERVER}; Mono does not start project servers` };
  const probed = getServer(bin, USER_SERVER, probeEnv, cwd);
  if (probed.error) return { usable: false, reason: probed.error, error: true };
  if (!probed.present) return { usable: false, reason: `Claude Code does not list the ${USER_SERVER} server` };
  if (scopeOf(probed.scope) !== definition.scope)
    return { usable: false, reason: `the ${USER_SERVER} server Claude Code uses is in ${probed.scope || "an unknown scope"} (user or local only)` };
  if (!probed.connected) return { usable: false, unauthorized: probed.unauthorized, reason: `the ${USER_SERVER} server reports ${probed.status || "no status"}` };
  return { usable: true, scope: definition.scope, digest: definitionDigest(definition.server) };
}
function connectorState(bin, probeEnv, cwd) {
  const probed = getServer(bin, CONNECTOR_NAME, probeEnv, cwd);
  if (probed.error) return { usable: false, reason: probed.error, error: true };
  if (!probed.present) return { usable: false, absent: true };
  if (!probed.connected) return { usable: false, unauthorized: probed.unauthorized, reason: `${CONNECTOR_NAME} reports ${probed.status || "no status"}` };
  return { usable: true };
}

// The Linear path for a launch or resume, probed as the worker would run (cwd = its worktree, the worker's closed
// environment). `recorded` (the path a running attempt launched with) is kept: a resume never switches paths and
// refuses when its own path is gone. A fresh launch tries the user's server, then the connector. Throws
// "linear-unavailable: ...".
export function resolveLinearPath({ env = process.env, recorded = null, cwd = process.cwd() } = {}) {
  if (recorded?.kind === "none") return { kind: "none" };
  const bin = env.MONO_CLAUDE_PROBE_BIN || "claude", probeEnv = probeEnvironment(env), home = env.HOME || os.homedir();
  if (recorded) {
    const state = recorded.kind === "connector" ? connectorState(bin, probeEnv, cwd) : userState(bin, probeEnv, cwd, home);
    if (state.usable && (recorded.kind === "connector" || state.scope === recorded.scope))
      return recorded.kind === "connector" ? { kind: "connector" } : { kind: "mcp", scope: state.scope, digest: state.digest };
    const reason = state.reason ?? (state.absent ? `no ${recorded.kind === "connector" ? CONNECTOR_NAME : `${USER_SERVER} MCP server`}` : `now in ${state.scope} scope`);
    throw new Error(`linear-unavailable: this attempt works with Linear through ${recorded.kind === "connector" ? CONNECTOR_NAME : `the ${USER_SERVER} MCP server`}, ` +
      `which is no longer usable (${reason}); restore it and resume, or start a new attempt`);
  }
  const user = userState(bin, probeEnv, cwd, home);
  if (user.usable) return { kind: "mcp", scope: user.scope, digest: user.digest };
  const connector = connectorState(bin, probeEnv, cwd);
  if (connector.usable) return { kind: "connector" };
  const reasons = [user.reason, connector.reason].filter(Boolean);
  const tail = reasons.length ? ` (${reasons.join("; ")})` : "";
  if ((user.error || user.absent) && connector.error) throw new Error(`linear-unavailable: cannot read the Claude Linear setup: ${reasons.join("; ")}`);
  if (user.unauthorized || connector.unauthorized)
    throw new Error(`linear-unavailable: Linear not authorized in Claude Code${tail}; log in with claude mcp or in claude.ai connector settings`);
  throw new Error(`linear-unavailable: no Linear connection in Claude Code: neither a connected ${USER_SERVER} MCP server nor the ${CONNECTOR_NAME} connector${tail}`);
}
