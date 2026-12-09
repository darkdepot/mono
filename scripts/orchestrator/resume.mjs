#!/usr/bin/env node
import { resumeWorker } from "./launch.mjs";
import { enableLoginProbe } from "../login-preflight.mjs";
enableLoginProbe(); // MONO-516: the real CLI login probe runs only from the entry points
import { flags, readJson } from "../runtime.mjs";
try {
  const args = flags(process.argv.slice(2));
  if (args.help) console.log("Usage: resume.mjs --request <json>\nRequest: {root,issue,resumeFile,taskChange?|reviewRetry?} with absolute paths. Resumes the same session with the launch model, effort and grants. A task change: write the «Изменение задачи» comment on the Issue, put its words and its link in the resume file and pass the link as taskChange; the review round reads that text with the Issue (reviewers cannot open Linear). A review retry: when the gate parked on «not-reviewed twice in a row on this head (...)», restore the environment (host awake, load down, network, CLI login) or fix the named cause and pass reviewRetry: true without taskChange; it is recorded beside the launch pins, lets the next collection on the same head run a round, and changes neither the contract nor the round count; a collection again on the same head is never a task change. A risk, critical or grant change is a new attempt on the same branch. Resume also starts a stopped collector. Resume after any worker death in the same attempt at the watcher time (1, 5, 15 minutes, then every 15). A second death of the same cause without progress parks: resume.mjs to continue, retire.mjs then dispatch.mjs --approach-changed for a new approach, or retire.mjs to remove. A live pid, halt or incompatible surfaceRevision refuses without launching; incompatible surfaces require dispatch.mjs for a new attempt. Only an explicit --approach-changed counts.");
  else console.log(JSON.stringify(await resumeWorker(readJson(args.request))));
} catch (error) { console.error(`resume: ${error.message}`); process.exitCode = 1; }
