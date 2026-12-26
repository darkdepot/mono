#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { atomicJson, isMain, readJson, withLockSync } from "../runtime.mjs";
import { recordVoidedRound } from "../review-rounds.mjs";
import { ROUND_LIMIT } from "../timing.mjs";
import { allowedFlags, commandFlags } from "./command-state.mjs";

export const COUNTERCHECK_ROUND_LIMIT = ROUND_LIMIT;

const usage = `Usage: rounds.mjs next --root DIR --subject SUBJECT [--version VERSION]
       rounds.mjs show --root DIR --subject SUBJECT
       rounds.mjs void --root DIR --issue KEY --attempt N --round R --reason TEXT --evidence URL

Counts cross-check and package review rounds per subject (e.g. <project-uuid>:<stage|package>).
Hard limit: ${COUNTERCHECK_ROUND_LIMIT} rounds per subject. A new text version does not reset the count; round 3 refuses.
void marks a delivery review round spent on a proven Mono bug so it no longer counts in this or later attempts.`;

const roundsFile = root => path.join(root, "rounds.json");
const roundsLock = root => path.join(root, "rounds.lock");

function validInputs(root, subject) {
  if (!path.isAbsolute(root ?? "")) throw new Error("--root must be an absolute directory path");
  const clean = typeof subject === "string" ? subject.trim() : "";
  if (!clean || /[\r\n\0]/.test(clean)) throw new Error("--subject must be a non-empty single-line identifier");
  return clean;
}

function loadStore(root) {
  const file = roundsFile(root);
  if (!fs.existsSync(file)) return { schemaVersion: 1, subjects: {} };
  const data = readJson(file);
  if (!data || typeof data !== "object" || Array.isArray(data) || !data.subjects || typeof data.subjects !== "object" || Array.isArray(data.subjects))
    throw new Error(`unreadable rounds store: ${file}`);
  return data;
}

export function showRound(root, subject) {
  const key = validInputs(root, subject);
  const entry = loadStore(root).subjects[key];
  const used = entry?.used ?? 0;
  return {
    subject: key,
    used,
    limit: COUNTERCHECK_ROUND_LIMIT,
    remaining: Math.max(0, COUNTERCHECK_ROUND_LIMIT - used),
    rounds: entry?.rounds ?? [],
  };
}

export function nextRound(root, subject, { version = null, now = new Date().toISOString() } = {}) {
  const key = validInputs(root, subject);
  fs.mkdirSync(root, { recursive: true });
  return withLockSync(roundsLock(root), () => {
    const store = loadStore(root);
    const current = store.subjects[key] ?? { used: 0, limit: COUNTERCHECK_ROUND_LIMIT, rounds: [] };
    if (current.used >= COUNTERCHECK_ROUND_LIMIT) {
      throw new Error(
        `refused: subject "${key}" already used ${current.used} of ${COUNTERCHECK_ROUND_LIMIT} rounds ` +
        `(a new text version does not reset the count); after round ${COUNTERCHECK_ROUND_LIMIT} the stage lead decides and records the reason and disagreement`,
      );
    }
    const round = current.used + 1;
    const entry = { round, at: now, ...(version ? { version: String(version) } : {}) };
    store.subjects[key] = {
      used: round,
      limit: COUNTERCHECK_ROUND_LIMIT,
      rounds: [...current.rounds, entry],
    };
    atomicJson(roundsFile(root), store);
    return {
      ok: true,
      subject: key,
      round,
      limit: COUNTERCHECK_ROUND_LIMIT,
      remaining: COUNTERCHECK_ROUND_LIMIT - round,
      ...(version ? { version: String(version) } : {}),
    };
  });
}

export function voidRound(options) {
  return recordVoidedRound(options);
}

if (isMain(import.meta.url)) {
  try {
    const [command, ...argv] = process.argv.slice(2);
    if (!command || command === "--help" || command === "-h") {
      console.log(usage);
    } else if (command === "next") {
      const args = commandFlags(argv);
      if (args.help) { console.log(usage); }
      else {
        allowedFlags(args, ["root", "subject", "version"]);
        for (const key of ["root", "subject"]) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        console.log(JSON.stringify(nextRound(args.root, args.subject, { version: args.version ?? null })));
      }
    } else if (command === "show") {
      const args = commandFlags(argv);
      if (args.help) { console.log(usage); }
      else {
        allowedFlags(args, ["root", "subject"]);
        for (const key of ["root", "subject"]) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        console.log(JSON.stringify(showRound(args.root, args.subject)));
      }
    } else if (command === "void") {
      const args = commandFlags(argv);
      if (args.help) { console.log(usage); }
      else {
        allowedFlags(args, ["root", "issue", "attempt", "round", "reason", "evidence"]);
        for (const key of ["root", "issue", "attempt", "round", "reason", "evidence"]) {
          if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        }
        console.log(JSON.stringify(voidRound({
          root: args.root,
          issue: args.issue,
          attempt: Number(args.attempt),
          round: Number(args.round),
          reason: args.reason,
          evidence: args.evidence,
        })));
      }
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    console.error(`rounds: ${error.message}`);
    process.exitCode = 1;
  }
}
