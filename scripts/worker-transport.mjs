import { codexCli, sharedToolUrls } from "./transports/codex-cli.mjs";
import { claudeCli } from "./transports/claude-cli.mjs";
import { agyCli } from "./transports/agy-cli.mjs";
import { readJsonLines } from "./transports/journal.mjs";
import { workerTransportConflict, workerTransportName } from "./runtime.mjs";
import { orchestrationTools } from "./settings.mjs";

// Consumers use capabilities; journal events and CLI options belong to implementations.
export const workerTransports = Object.freeze({ "codex-cli": codexCli, "claude-cli": claudeCli, "agy-cli": agyCli });

export function workerTransport(transport) {
  return Object.hasOwn(workerTransports, transport) ? workerTransports[transport] : null;
}

export function selectWorkerAttempt(config, requestedRole, { allowPinnedConflict = false, ...options } = {}) {
  const conflict = !allowPinnedConflict && workerTransportConflict(config, requestedRole, options);
  if (conflict) throw new Error(conflict + ". Чтобы продолжить, исправь настройки исполнителя.");
  const transport = workerTransport(workerTransportName(config, requestedRole, options));
  const role = requestedRole === undefined ? transport?.workerRoles[0] : requestedRole;
  if (!transport?.workerRoles.includes(role)) throw new Error("unsupported managed worker role/transport on BASE");
  return { transport, role };
}

export function workerLog(filename) {
  const parsed = readJsonLines(filename);
  const launch = parsed.events.find(({ value }) => value.type === "mono.launch")?.value;
  const name = launch?.model_launch?.case ?? "codex-cli";
  const transport = workerTransport(name);
  if (!transport) throw new Error(`unsupported worker journal transport: ${name}`);
  return { ...parsed, transport };
}

// MONO-572: what a transport the owner can select needs to deliver an Issue. Every managed worker transport declares
// linearWrites (its worker writes and reads back its own Issue records) and, when that depends on the host, a
// resolveLinearPath probe. Transports without a managed worker (claude-code-desktop, fallback) cannot be dispatched.
// The static answer is deterministic (config validation); the host answer probes this machine (settings check, choose).
export function deliveryCapability(name) {
  const transport = workerTransport(name);
  if (!transport) return { ok: false, reason: `${name} has no managed delivery worker; dispatch.mjs launches codex-cli, claude-cli or agy-cli` };
  if (transport.linearWrites !== true) return { ok: false, reason: `${name} delivery workers have no Linear MCP to write and read back their own comments and statuses` };
  return { ok: true };
}
export function deliveryReadiness(name, { cwd = process.cwd(), env = process.env, config, packRoot } = {}) {
  const capability = deliveryCapability(name);
  if (!capability.ok) return capability;
  try {
    const transport = workerTransport(name);
    const context = { cwd, env };
    if (transport.resolveClaudeLinear) {
      const { connected, linearPath } = transport.resolveClaudeLinear(
        sharedToolUrls(orchestrationTools(config, packRoot).filter(tool => tool.name === "linear"), context, name), context);
      if (connected === false) throw new Error(`linear-unavailable: ${linearPath.server.name} is not connected`);
    }
    else transport.resolveLinearPath?.({ ...context, mcpOnly: name === "codex-cli" });
    return { ok: true };
  }
  catch (error) { return { ok: false, reason: `${name} cannot deliver on this computer: ${error.message}` }; }
}
