import { spawn } from 'node:child_process';
import { stderrInfraCause, streamFailureCause } from './runtime.mjs';

// This host process keeps the inherited read-only lock until native Codex exits.
const [bin, ...args] = process.argv.slice(2);
const codex = spawn(bin, args, { stdio: ['inherit', 'pipe', 'pipe'] });
let stdout = '', stderr = '', launchError, timedOut = false;
const tailLimit = 64 * 1024;
codex.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-tailLimit); });
codex.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-tailLimit); });
codex.on('error', error => { launchError = error.code; });
const timer = setTimeout(() => { timedOut = true; codex.kill(); }, 600000);
let drainTimer;
codex.once('exit', () => {
  clearTimeout(timer);
  // Descendants holding a pipe open must not keep a finished turn reserved.
  drainTimer = setTimeout(() => { codex.stdout.destroy(); codex.stderr.destroy(); }, 1000);
});

function startupCause() {
  if (timedOut) return 'timeout';
  if (launchError) return 'spawn';
  if (/^(?:error:\s*)?(?:not logged in\b|authentication (?:failed|required)\b|(?:unexpected )?status(?: code)?[:=]?\s*401\b)/imu.test(stderr))
    return 'auth';
  if (/^(?:error:\s*)?(?:error (?:loading|parsing) config\b|failed to (?:load|read|parse) config\b|unexpected argument\b)/imu.test(stderr))
    return 'config';
  return streamFailureCause(stdout) ?? stderrInfraCause(stderr);
}

process.stdout.on('error', () => {});
codex.once('close', (code, signal) => {
  clearTimeout(timer);
  clearTimeout(drainTimer);
  process.exitCode = timedOut ? 124 : code ?? 1;
  if (code !== 0 || signal || timedOut) {
    // Return only a category, after the child stops. Never emit raw output.
    const cause = startupCause();
    if (cause) process.stdout.write(cause);
  }
});
