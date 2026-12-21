import { parentPort, workerData } from "node:worker_threads";
import { atomicJson } from "../runtime.mjs";

const { file, payload, intervalMs, initialCounter = 0, initialRequestId = null } = workerData;
let counter = Number.isSafeInteger(initialCounter) && initialCounter >= 0 ? initialCounter : 0;
let requestId = initialRequestId ?? null;
let stopped = false;

function writePulse() {
  if (stopped) return counter;
  counter += 1;
  atomicJson(file, { ...payload, requestId, counter });
  return counter;
}

const first = writePulse();
parentPort.postMessage({ type: "ready", counter: first, requestId });

const timer = setInterval(() => {
  try {
    const next = writePulse();
    parentPort.postMessage({ type: "tick", counter: next, requestId });
  } catch (error) {
    parentPort.postMessage({ type: "error", message: error.message });
    process.exit(1);
  }
}, intervalMs);

parentPort.on("message", message => {
  if (!message || typeof message !== "object") return;
  if (message.type === "set-request") {
    requestId = message.requestId ?? null;
    try {
      const next = writePulse();
      parentPort.postMessage({ type: "ack", seq: message.seq, counter: next, requestId });
    } catch (error) {
      parentPort.postMessage({ type: "ack", seq: message.seq, error: error.message });
    }
    return;
  }
  if (message.type === "stop") {
    stopped = true;
    clearInterval(timer);
    parentPort.close();
  }
});
