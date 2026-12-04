import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
// Every other tool of the Linear MCP server as listed by the connector on 04.12.2026. They are denied by name, which
// also removes them from the worker's tool list; a tool Linear adds later is not on this list, so the startup check
// refuses it by name until the list is extended (the tool set must equal the allowed set).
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
  if (linearPath?.kind === "connector") return { name: CONNECTOR_NAME, prefix: "mcp__claude_ai_Linear__" };
  if (linearPath?.kind === "mcp") return { name: USER_SERVER, prefix: `mcp__${USER_SERVER}__` };
  return null;
}
export const allowedLinearTools = linearPath => linearServer(linearPath) ? LINEAR_TOOLS.map(tool => linearServer(linearPath).prefix + tool) : [];
export const deniedLinearTools = linearPath => linearServer(linearPath) ? OTHER_LINEAR_TOOLS.map(tool => linearServer(linearPath).prefix + tool) : [];

// `claude mcp get NAME`: exit 1 and «No MCP server named» when absent; otherwise Scope and Status lines.
function getServer(bin, name, env, cwd) {
  let stdout;
  try { stdout = execFileSync(bin, ["mcp", "get", name], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: PROBE_TIMEOUT_MS }); }
  catch (error) {
    const text = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    if (error.status === 1 && /No MCP server named/.test(text)) return { present: false };
    if (error.code === "ENOENT") return { error: "Claude Code is not installed (claude not found); install Claude Code and retry" };
    return { error: `claude mcp get ${JSON.stringify(name)} failed: ${String(error.stderr || error.message).trim().split("\n")[0]}` };
  }
  const line = label => stdout.split("\n").map(item => item.trim()).find(item => item.startsWith(label + ":"))?.slice(label.length + 1).trim() ?? "";
  const scope = line("Scope"), status = line("Status");
  return { present: true, scope, status, connected: /^✔?\s*Connected\b/.test(status), unauthorized: /Needs authentication/i.test(status) };
}

// The `linear` server definition as Claude Code keeps it: ~/.claude.json, user scope at the top, local scope under the
// project path. It goes to the worker through a 0600 file, never through argv or workers.json.
export function userServerConfig({ cwd = process.cwd(), home = os.homedir(), scope } = {}) {
  let config; try { config = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")); } catch { return null; }
  if (scope === "user") return config?.mcpServers?.[USER_SERVER] ?? null;
  const places = new Set([cwd]); try { places.add(fs.realpathSync(cwd)); } catch {}
  for (const place of places) { const server = config?.projects?.[place]?.mcpServers?.[USER_SERVER]; if (server) return server; }
  return null;
}
const scopeOf = text => /^User config/i.test(text) ? "user" : /^Local config/i.test(text) ? "local" : null;

function probeEnvironment(env) {
  const probe = Object.fromEntries(probeKeys.filter(key => typeof env[key] === "string").map(key => [key, env[key]]));
  probe.USER ||= os.userInfo().username; // Claude finds its login in the Keychain by USER
  probe.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  if (env.MONO_CLAUDE_PROBE_BIN && env.MONO_FAKE_CLAUDE_LINEAR) probe.MONO_FAKE_CLAUDE_LINEAR = env.MONO_FAKE_CLAUDE_LINEAR; // fixtures only
  return probe;
}

// The Linear path for a launch or resume, probed as the worker would run (cwd = its worktree, the worker's closed
// environment). `recorded` (the path a running attempt launched with) is kept: a resume never switches paths and
// refuses when its own path is gone. Throws "linear-unavailable: ...".
export function resolveLinearPath({ env = process.env, recorded = null, cwd = process.cwd() } = {}) {
  if (recorded?.kind === "none") return { kind: "none" };
  const bin = env.MONO_CLAUDE_PROBE_BIN || "claude", probeEnv = probeEnvironment(env), home = env.HOME || os.homedir();
  const user = recorded?.kind === "connector" ? null : getServer(bin, USER_SERVER, probeEnv, cwd);
  if (user?.error) throw new Error(`linear-unavailable: cannot read the Claude Linear setup: ${user.error}`);
  const userScope = user?.present ? scopeOf(user.scope) : null;
  const userUsable = Boolean(user?.connected && userScope && userServerConfig({ cwd, home, scope: userScope }));
  const connector = recorded ? (recorded.kind === "connector" ? getServer(bin, CONNECTOR_NAME, probeEnv, cwd) : null)
    : userUsable ? null : getServer(bin, CONNECTOR_NAME, probeEnv, cwd);
  if (connector?.error) throw new Error(`linear-unavailable: cannot read the Claude Linear setup: ${connector.error}`);
  const why = () => [recorded?.kind === "mcp" && user && !user.present && `no ${USER_SERVER} MCP server`, user?.present && !userScope && `the ${USER_SERVER} server is in ${user.scope || "an unknown scope"} (user or local only)`,
    user?.present && userScope && !user.connected && `the ${USER_SERVER} server reports ${user.status || "no status"}`,
    user?.present && userScope && user.connected && !userUsable && `the ${USER_SERVER} server definition is not in ~/.claude.json`,
    connector?.present && !connector.connected && `${CONNECTOR_NAME} reports ${connector.status || "no status"}`].filter(Boolean);
  if (recorded) {
    if (recorded.kind === "mcp" && userUsable && userScope === recorded.scope) return { kind: "mcp", scope: userScope };
    if (recorded.kind === "connector" && connector?.connected) return { kind: "connector" };
    const reasons = why();
    throw new Error(`linear-unavailable: this attempt works with Linear through ${recorded.kind === "connector" ? CONNECTOR_NAME : `the ${USER_SERVER} MCP server`}, ` +
      `which is no longer usable${reasons.length ? ` (${reasons.join("; ")})` : ""}; restore it and resume, or start a new attempt`);
  }
  if (userUsable) return { kind: "mcp", scope: userScope };
  if (connector?.connected) return { kind: "connector" };
  const reasons = why();
  if (connector?.unauthorized || user?.unauthorized)
    throw new Error(`linear-unavailable: Linear not authorized in Claude Code (${reasons.join("; ")}); log in with claude mcp or in claude.ai connector settings`);
  throw new Error(`linear-unavailable: no Linear connection in Claude Code: neither a connected ${USER_SERVER} MCP server nor the ${CONNECTOR_NAME} connector` +
    (reasons.length ? ` (${reasons.join("; ")})` : ""));
}
