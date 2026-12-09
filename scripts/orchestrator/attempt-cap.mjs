#!/usr/bin/env node
import { isMain } from "../runtime.mjs";
import { commandFlags, allowedFlags, attemptCapState, attemptLimitWarning, ATTEMPT_LIMIT } from "./command-state.mjs";

// The count is advisory.
const usage = "Usage: attempt-cap.mjs show --root DIR --issue KEY\n" +
  `show prints used, counted and uncounted attempts and the advisory threshold of ${ATTEMPT_LIMIT} counted attempts per task.`;

if (isMain(import.meta.url)) {
  try {
    const [command, ...argv] = process.argv.slice(2), args = commandFlags(argv);
    if (command === "--help" || args.help) console.log(usage);
    else if (command === "show") {
      allowedFlags(args, ["root", "issue"]);
      for (const key of ["root", "issue"]) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const state = attemptCapState(args.root, args.issue);
      const warning = attemptLimitWarning(state);
      if (warning) console.error(warning);
      console.log(JSON.stringify(state));
    } else throw new Error(usage);
  } catch (error) { console.error(`attempt-cap: ${error.message}`); process.exitCode = 1; }
}
