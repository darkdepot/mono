#!/usr/bin/env node
import { spawnWorker, resolveWorkerPins } from "./launch.mjs";
import { enableLoginProbe } from "../login-preflight.mjs";
enableLoginProbe(); // MONO-516: the real CLI login probe runs only from the entry points
import path from "node:path";
import { flags, readJson } from "../runtime.mjs";
try {
  const args = flags(process.argv.slice(2));
  if (args.help) console.log("Usage: spawn.mjs --request <json> [--owner-comments <fresh list_comments json, issue-only>] [--source-comments <fresh list_comments JSON for small fixes>] | --pins <json> (read-only modelRoutes for dispatch)\nRequest: {root,issue,worktree,branch,base,packRoot,skillsRoot,packVersion,sourceCommit,surfaceRevision,role,transport,modelRoutes,modelReason,dispatchFile,evidenceRoot,workerWritableRoots:[],writable_roots:[],gates:[],lifecycle_moves:[],config,product_name,handshake,profile,pins:{file,digest},risk,critical,afk,openDecisions}\nhandshake wait|resume defaults resume; profile short|full defaults full. Short requires tiny/standard risk, critical null, afk true, openDecisions 0. pins binds an absolute dispatch pins file to its SHA-256 and never changes within the attempt; wait/short requires pins. The review collector starts with the attempt (result field collector). procStart is registered at thread.started. Use absolute paths; effective grants must match the complete dispatch workerWritableRoots and exclude evidenceRoot. transport follows BASE orchestration.transport or, when unset, the model family of worker-default/worker-complex (Claude → claude-cli, Antigravity → agy-cli, otherwise codex-cli); role is worker-default|worker-complex for codex-cli or agy-cli, or worker-claude|worker-complex for claude-cli; complex requires modelReason. Claude requires native Anthropic subscription login, handshake resume, and a first successful response after pinned init; versions are not checked. lifecycle_moves lists the exact startup moves; nonempty requires gates. a task has at most 3 counted attempts, with no raise; approach {changed: true, reason} lets a new attempt follow a stalled pass. One delivery launches with network; phase rules still restrict its use. Runtime performs start gate and pre-registration before spawning. Retain attempts.json after retirement.");
  else if (args.pins) console.log(JSON.stringify(resolveWorkerPins(readJson(args.pins)), null, 2));
  else {
    // MONO-548: an issue-only request launches only with a fresh read of its comments (--owner-comments FILE).
    const request = readJson(args.request);
    delete request.ownerComments; // only this invocation's flag counts, never a path saved in the request
    delete request.sourceComments;
    if (args["owner-comments"]) request.ownerComments = path.resolve(args["owner-comments"]);
    if (args["source-comments"]) request.sourceComments = path.resolve(args["source-comments"]);
    console.log(JSON.stringify(await spawnWorker(request)));
  }
} catch (error) { console.error(`spawn: ${error.message}`); process.exitCode = 1; }
