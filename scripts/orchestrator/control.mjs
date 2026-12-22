#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { atomicJson, canonical, isMain, readJson } from "../runtime.mjs";
import { allowedFlags, commandFlags } from "./command-state.mjs";

export const BASE_CONTROL_STATES = ["active", "draining", "idle"];
export const CONTROL_TARGETS = [...BASE_CONTROL_STATES, "halt"];
export const CONTROL_ALIASES = {
  resume: "active",
  pause: "draining",
  stop: "halt",
};

const controlFile = root => {
  if (!path.isAbsolute(root ?? "")) throw new Error("absolute --root required");
  return path.join(root, "control.json");
};

export function validateControlRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("control.json must be a JSON object");
  }
  if (!BASE_CONTROL_STATES.includes(record.state)) {
    throw new Error(`invalid control.json state: ${String(record.state)}`);
  }
  if (record.halt !== undefined && typeof record.halt !== "boolean") {
    throw new Error("control.json halt must be boolean");
  }
  return record;
}

export function effectiveControlState(record) {
  return record.halt === true ? "halt" : record.state;
}

export function readControl(root) {
  const file = controlFile(root);
  if (!fs.existsSync(file)) throw new Error(`control.json not found: ${file}`);
  const record = validateControlRecord(readJson(file));
  return { file, record, effective: effectiveControlState(record) };
}

export function resolveControlTarget(name) {
  const key = String(name ?? "").trim().toLowerCase();
  const resolved = CONTROL_ALIASES[key] ?? key;
  if (!CONTROL_TARGETS.includes(resolved)) {
    throw new Error(`invalid control target: ${name ?? "(missing)"}; expected active, draining, idle, halt, pause, resume, stop, or status`);
  }
  return resolved;
}

export function setControl(root, target, { reason = null, now = () => new Date().toISOString() } = {}) {
  const file = controlFile(root);
  const resolved = resolveControlTarget(target);
  const previous = fs.existsSync(file) ? validateControlRecord(readJson(file)) : null;
  const previousEffective = previous ? effectiveControlState(previous) : null;

  const next = { ...(previous ?? {}) };
  if (resolved === "halt") {
    next.state = previous?.state ?? "draining";
    next.halt = true;
  } else {
    next.state = resolved;
    next.halt = false;
    delete next.operationId;
  }
  next.updatedAt = now();
  if (typeof reason === "string" && reason.trim()) {
    next.reason = reason.trim();
  } else {
    delete next.reason;
  }

  validateControlRecord(next);
  atomicJson(file, next);
  const verified = validateControlRecord(readJson(file));
  if (canonical(verified) !== canonical(next)) {
    throw new Error("control.json read-back differs from written state");
  }
  return {
    file,
    previous: previousEffective,
    effective: effectiveControlState(verified),
    state: verified.state,
    halt: verified.halt === true,
    updatedAt: verified.updatedAt,
    ...(verified.reason ? { reason: verified.reason } : {}),
  };
}

function usage() {
  return "Usage: control.mjs <status|active|draining|idle|halt|pause|resume|stop> --root <dir> [--reason <text>]";
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(usage());
    return;
  }
  const flags = commandFlags(rest);
  allowedFlags(flags, ["root", "reason", "help"]);
  if (flags.help) {
    console.log(usage());
    return;
  }
  if (command === "status") {
    const { file, record, effective } = readControl(flags.root);
    console.log(JSON.stringify({ file, effective, state: record.state, halt: record.halt === true, ...(record.reason ? { reason: record.reason } : {}), ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}) }));
    return;
  }
  const result = setControl(flags.root, command, { reason: flags.reason });
  console.log(JSON.stringify(result));
}

if (isMain(import.meta.url)) {
  try { main(); }
  catch (error) {
    console.error(`control: ${error.message}`);
    process.exit(1);
  }
}
