#!/usr/bin/env node
import { spawnWorker, resolveWorkerPins } from "./launch.mjs";
import { enableLoginProbe } from "../login-preflight.mjs";
enableLoginProbe(); // MONO-516: the real CLI login probe runs only from the entry points
import path from "node:path";
import { flags, readJson } from "../runtime.mjs";
try {
  const args = flags(process.argv.slice(2));
  if (args.help) console.log("Usage: spawn.mjs --request <json> [--owner-comments <fresh RetrieveEntities comments json, issue-only>] [--source-comments <fresh RetrieveEntities comments JSON for small fixes>] | --pins <json> (read-only modelRoutes for dispatch)\nRequest: {root,issue,worktree,branch,base,packRoot,skillsRoot,packVersion,sourceCommit,surfaceRevision,role,transport,modelRoutes,modelReason,dispatchFile,evidenceRoot,workerWritableRoots:[],writable_roots:[],gates:[],lifecycle_moves:[],config,product_name,handshake,profile,pins:{file,digest},risk,critical,afk,openDecisions}\nhandshake direct|wait|resume defaults direct (no two-phase ACK); profile short|full defaults full. Short requires tiny/standard risk, critical null, afk true, openDecisions 0. Starts directly without watcher pulse, control.state admission, or stale-PID blocking; explicit owner control.halt still stops launch. Only per-attempt writes are locked, with no network calls under lock.");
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
