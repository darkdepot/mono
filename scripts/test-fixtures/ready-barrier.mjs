// Shared event-driven ready/close/file barriers and synthetic clock helpers
// for watcher, collector-alive, and process-lifecycle tests (MONO-1086).
// Replaces fixed setTimeout sleeps with explicit handshakes, stream/fs events,
// and generous emergency timeouts with guaranteed cleanup.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_CHILD_EMERGENCY_MS = 60_000;

function formatDiagnostics(getDiagnostics) {
  if (typeof getDiagnostics !== 'function') return '';
  try {
    const detail = String(getDiagnostics() ?? '').trim();
    return detail ? ` | diagnostics: ${detail}` : '';
  } catch {
    return '';
  }
}

export function createSyntheticClock(initialMs = 0) {
  let currentMs = initialMs;
  let totalAdvanced = 0;
  return {
    now: () => currentMs,
    get elapsed() { return totalAdvanced; },
    advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error(`invalid synthetic clock step: ${ms}`);
      currentMs += ms;
      totalAdvanced += ms;
      return currentMs;
    },
    async sleep(ms) {
      this.advance(ms);
      return ms;
    },
  };
}

export async function waitForPromise(promise, {
  timeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
  label = 'event',
  getDiagnostics = null,
} = {}) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}${formatDiagnostics(getDiagnostics)}`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function matchStream(matcher, text, lines) {
  if (typeof matcher === 'string') return text.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(text);
  if (typeof matcher === 'function') return Boolean(matcher(text, lines));
  throw new Error(`unsupported stream matcher: ${typeof matcher}`);
}

export function createStreamCollector(stream) {
  let text = '';
  let remainder = '';
  const lines = [];
  const waiters = new Set();

  const notify = () => {
    for (const waiter of [...waiters]) {
      if (matchStream(waiter.matcher, text, lines)) {
        waiters.delete(waiter);
        waiter.resolve(text);
      }
    }
  };

  if (stream) {
    stream.on('data', chunk => {
      const part = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      text += part;
      const split = (remainder + part).split(/\r?\n/);
      remainder = split.pop() ?? '';
      for (const line of split) lines.push(line);
      notify();
    });
  }

  return {
    get output() { return text; },
    get lines() { return [...lines]; },
    async waitFor(matcher, {
      timeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
      label = String(matcher),
      child = null,
      getDiagnostics = null,
    } = {}) {
      if (matchStream(matcher, text, lines)) return text;
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        throw new Error(
          `child exited (code=${child.exitCode}, signal=${child.signalCode}) before ${label}` +
          `${formatDiagnostics(getDiagnostics)} | stdout=${JSON.stringify(text)}`,
        );
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        const onAbort = (code, signal) => {
          // One last check in case the final stdout chunk flushed right before close.
          if (matchStream(matcher, text, lines)) {
            finish(resolve, text);
            return;
          }
          finish(
            reject,
            new Error(
              `child exited (code=${code}, signal=${signal}) before ${label}` +
              `${formatDiagnostics(getDiagnostics)} | stdout=${JSON.stringify(text)}`,
            ),
          );
        };
        const onError = error => {
          finish(reject, new Error(`child error before ${label}: ${error.message}${formatDiagnostics(getDiagnostics)}`));
        };
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(waiter);
          child?.off('close', onAbort);
          child?.off('error', onError);
        };
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          fn(value);
        };
        const waiter = { matcher, resolve: value => finish(resolve, value) };
        waiters.add(waiter);
        child?.once('close', onAbort);
        child?.once('error', onError);
        timer = setTimeout(() => {
          finish(
            reject,
            new Error(
              `timed out after ${timeoutMs}ms waiting for ${label}` +
              `${formatDiagnostics(getDiagnostics)} | stdout=${JSON.stringify(text)}`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        if (matchStream(matcher, text, lines)) finish(resolve, text);
      });
    },
  };
}

export async function waitForFileState(filePath, predicate, {
  timeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
  pollMs = 50,
  label = path.basename(filePath),
  child = null,
  getDiagnostics = null,
} = {}) {
  const probe = () => {
    try { return predicate(filePath); }
    catch { return false; }
  };
  const immediate = probe();
  if (immediate) return immediate;

  const dir = path.dirname(filePath);
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher = null;
    let interval = null;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(interval);
      if (watcher) {
        try { watcher.close(); } catch {}
        watcher = null;
      }
      child?.off('close', onChildClose);
      child?.off('error', onChildError);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const check = () => {
      const value = probe();
      if (value) finish(resolve, value);
    };
    const onChildClose = (code, signal) => {
      const value = probe();
      if (value) {
        finish(resolve, value);
        return;
      }
      finish(
        reject,
        new Error(`child exited (code=${code}, signal=${signal}) before ${label}${formatDiagnostics(getDiagnostics)}`),
      );
    };
    const onChildError = error => {
      finish(reject, new Error(`child error before ${label}: ${error.message}${formatDiagnostics(getDiagnostics)}`));
    };

    const attachWatcher = () => {
      if (watcher || settled) return;
      if (!fs.existsSync(dir)) return;
      try {
        watcher = fs.watch(dir, { persistent: false }, () => check());
        watcher.on('error', () => {
          try { watcher?.close(); } catch {}
          watcher = null;
        });
      } catch {
        watcher = null;
      }
    };

    attachWatcher();
    child?.once('close', onChildClose);
    child?.once('error', onChildError);
    interval = setInterval(() => {
      attachWatcher();
      check();
    }, pollMs);
    interval.unref?.();
    timer = setTimeout(() => {
      const value = probe();
      if (value) finish(resolve, value);
      else finish(reject, new Error(`timed out after ${timeoutMs}ms waiting for ${label}${formatDiagnostics(getDiagnostics)}`));
    }, timeoutMs);
    timer.unref?.();
    check();
  });
}

function killTarget(pid, signal, detached) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(detached ? -pid : pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') {
      if (detached) {
        try { process.kill(pid, signal); } catch (fallbackError) {
          if (fallbackError.code !== 'ESRCH') throw fallbackError;
        }
      } else {
        throw error;
      }
    }
  }
}

export async function waitForPidExit(pid, {
  signal = 'SIGTERM',
  graceMs = 10_000,
  timeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
  pollMs = 25,
  detached = false,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  const isAlive = () => {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  if (!isAlive()) return;
  if (signal) killTarget(pid, signal, detached);
  const start = Date.now();
  const hardDeadline = start + timeoutMs;
  let escalated = signal === 'SIGKILL';
  while (Date.now() < hardDeadline) {
    if (!isAlive()) return;
    if (!escalated && Date.now() - start >= graceMs) {
      escalated = true;
      killTarget(pid, 'SIGKILL', detached);
    }
    await new Promise(resolve => {
      const t = setTimeout(resolve, pollMs);
      t.unref?.();
    });
  }
  if (!isAlive()) return;
  killTarget(pid, 'SIGKILL', detached);
  throw new Error(`fixture process ${pid} did not exit within ${timeoutMs}ms`);
}

export async function spawnManagedChild(command, args = [], {
  readyMarker = null,
  readyTimeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
  emergencyTimeoutMs = DEFAULT_CHILD_EMERGENCY_MS,
  label = path.basename(String(args[0] ?? command)),
  stdio = ['pipe', 'pipe', 'pipe'],
  ...spawnOptions
} = {}) {
  const child = spawn(command, args, { ...spawnOptions, stdio });
  const stdout = createStreamCollector(child.stdout);
  const stderr = createStreamCollector(child.stderr);
  const detached = Boolean(spawnOptions.detached);
  let closedState = null;

  const closed = new Promise(resolve => {
    const finish = state => {
      if (closedState) return;
      closedState = state;
      clearTimeout(emergencyTimer);
      resolve(state);
    };
    child.once('close', (code, signal) => finish({ code, signal, error: null }));
    child.once('error', error => finish({ code: null, signal: null, error }));
  });

  const emergencyTimer = setTimeout(() => {
    if (!closedState) killTarget(child.pid, 'SIGKILL', detached);
  }, emergencyTimeoutMs);
  emergencyTimer.unref?.();

  const handle = {
    child,
    get pid() { return child.pid; },
    get alive() { return closedState === null && child.exitCode === null && child.signalCode === null; },
    get exitCode() { return child.exitCode; },
    get signalCode() { return child.signalCode; },
    stdout,
    stderr,
    closed,
    sendLine(line) {
      if (!child.stdin || child.stdin.destroyed) {
        throw new Error(`child stdin unavailable for ${label}`);
      }
      child.stdin.write(`${line}\n`);
    },
    async waitForExit({ timeoutMs = DEFAULT_CHILD_EMERGENCY_MS } = {}) {
      return waitForPromise(closed, {
        timeoutMs,
        label: `${label} exit`,
        getDiagnostics: () => stderr.output,
      });
    },
    async stop({ signal = 'SIGTERM', graceMs = 10_000, timeoutMs = DEFAULT_CHILD_EMERGENCY_MS } = {}) {
      clearTimeout(emergencyTimer);
      if (closedState) return closedState;
      if (child.stdin && !child.stdin.destroyed) {
        try { child.stdin.end(); } catch {}
      }
      killTarget(child.pid, signal, detached);
      if (signal === 'SIGKILL') {
        return handle.waitForExit({ timeoutMs });
      }
      let escalateTimer;
      try {
        await Promise.race([
          closed,
          new Promise(resolve => {
            escalateTimer = setTimeout(() => {
              if (!closedState) killTarget(child.pid, 'SIGKILL', detached);
              resolve();
            }, Math.min(graceMs, timeoutMs));
            escalateTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(escalateTimer);
      }
      return handle.waitForExit({ timeoutMs });
    },
  };

  if (readyMarker !== null) {
    try {
      await stdout.waitFor(readyMarker, {
        timeoutMs: readyTimeoutMs,
        label: `${label} ready (${readyMarker})`,
        child,
        getDiagnostics: () => stderr.output,
      });
    } catch (error) {
      await handle.stop({ signal: 'SIGKILL', timeoutMs: 10_000 }).catch(() => {});
      throw error;
    }
  }

  return handle;
}
