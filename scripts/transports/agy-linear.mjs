import { execFileSync } from "node:child_process";

// Which Linear MCP server an agy-cli worker writes through, probed via `agy mcp list` before attempt registration.
// MONO_AGY_PROBE_BIN replaces the `agy` binary used for the probe (fixtures).
const PROBE_TIMEOUT_MS = 20_000;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

function probe(bin, args, env, cwd) {
  try {
    return {
      ok: true,
      stdout: execFileSync(bin, args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: PROBE_TIMEOUT_MS,
      }),
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { ok: false, error: "agy-cli is not installed (agy not found); install Antigravity CLI and retry" };
    }
    if (error.code === "ETIMEDOUT" || error.signal) {
      return { ok: false, error: `agy mcp list did not answer within ${PROBE_TIMEOUT_MS / 1000} seconds` };
    }
    return { ok: false, error: `agy mcp list failed (exit ${error.status ?? "unknown"})` };
  }
}

export function parseAgyMcpList(output) {
  const cleaned = String(output ?? "").replace(ANSI, "").replace(/\r/g, "");
  const lines = cleaned.split("\n").map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines.some(line => /^No MCP servers configured\.?$/i.test(line))) return [];
  const servers = [];
  for (const line of lines) {
    if (/^NAME\s+TYPE\s+STATUS(?:\s|$)/i.test(line)) continue;
    const match = /^(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const [, name, type, status] = match;
    servers.push({ name, type: type.toLowerCase(), status: status.toLowerCase(), enabled: status.toLowerCase() === "enabled" });
  }
  return servers;
}

export function readAgyMcpServers({ bin = process.env.MONO_AGY_PROBE_BIN || "agy", env = process.env, cwd = process.cwd() } = {}) {
  const probeEnv = { ...env };
  delete probeEnv.MONO_ATTEMPT;
  delete probeEnv.MONO_AGY_PROBE_BIN;
  const listed = probe(bin, ["mcp", "list"], probeEnv, cwd);
  if (!listed.ok) throw new Error(listed.error);
  return parseAgyMcpList(listed.stdout);
}

// Probes `agy mcp list` for an enabled `linear` MCP server. Throws "linear-unavailable: ..." when absent or disabled.
// CLI limit (agy 1.6.1): `agy mcp list` only exposes static configured status (enabled/disabled) with no health or
// connection probe; a misconfigured enabled server (e.g. broken stdio target or expired OAuth) is not probed here.
export function resolveLinearPath({ env = process.env, recorded = null, cwd = process.cwd(),
  bin = env.MONO_AGY_PROBE_BIN || "agy", servers } = {}) {
  if (recorded && recorded.kind !== "mcp") {
    throw new Error(`linear-unavailable: unsupported recorded Antigravity Linear path ${JSON.stringify(recorded.kind)}`);
  }
  try { servers ??= readAgyMcpServers({ bin, env, cwd }); }
  catch (error) { throw new Error(`linear-unavailable: cannot read the Antigravity Linear setup: ${error.message}`); }
  const linear = servers.find(server => server.name === "linear");
  if (!linear) {
    throw new Error("linear-unavailable: no linear MCP server configured in Antigravity (agy mcp list); connect Linear in Antigravity and retry");
  }
  if (!linear.enabled) {
    throw new Error(`linear-unavailable: the linear MCP server in Antigravity is ${linear.status} (agy mcp enable linear)`);
  }
  return { kind: "mcp", name: linear.name, type: linear.type };
}
