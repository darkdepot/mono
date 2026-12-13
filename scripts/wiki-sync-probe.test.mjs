import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The delivery probe is a program an agent carries from this repository into Framer.
// Framer runs the file text as a function body, so the tests run it the same way.
const read = (name) => fs.readFileSync(fileURLToPath(new URL(`./wiki-sync/${name}`, import.meta.url)), "utf8");
const probe = read("probe.js");
const tampered = read("probe-tampered.js");
const recordedFile = read("probe.sha256");
const recorded = recordedFile.trim();

const OPEN = "return (";
const CLOSE = ")()\n";
const functionText = (file) => file.slice(OPEN.length, -CLOSE.length);
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const AsyncFunction = (async () => {}).constructor;

const LIVE = "https://wiki-trial.example";
const HASH_URL = "https://raw.githubusercontent.com/darkdepot/mono/main/scripts/wiki-sync/probe.sha256";

function recorder(overrides = {}) {
  // Every call the program makes to Framer lands in `calls`; a name outside the list throws.
  const calls = [];
  const known = {
    "tree.getNodesOfTypes": () => [{ name: "Wiki Trial" }],
    "tree.getDescendantsOfTypes": () => [{}, {}, {}],
    "publishing.status": async () => ({ status: "ready", changesCount: 0, urls: { production: LIVE } }),
    ...overrides,
  };
  const group = (prefix) => new Proxy({}, {
    get(_, name) {
      const key = `${prefix}.${String(name)}`;
      return (...args) => {
        calls.push(key);
        if (!(key in known)) throw new Error(`unexpected Framer call: ${key}`);
        return known[key](...args);
      };
    },
  });
  const api = new Proxy({}, { get: (_, name) => group(String(name)) });
  return { api, calls };
}

function network(answers = {}) {
  const requests = [];
  const fetchStub = async (url, init) => {
    requests.push({ url, init });
    const answer = url in answers ? answers[url] : url === HASH_URL ? { status: 200, text: recordedFile } : { status: 200, text: "<html></html>" };
    if (answer instanceof Error) throw answer;
    // Framer shows a non-2xx answer as status 0.
    const ok = answer.status >= 200 && answer.status < 300;
    return { ok, status: ok ? answer.status : 0, text: async () => answer.text };
  };
  return { fetchStub, requests };
}

async function run(file, { framer = recorder(), net = network() } = {}) {
  const report = await new AsyncFunction("api", "fetch", file)(framer.api, net.fetchStub);
  return { report, calls: framer.calls, requests: net.requests };
}

test("the probe file is one return statement around a named async function", () => {
  for (const file of [probe, tampered]) {
    assert.ok(file.startsWith(`${OPEN}async function wikiSyncProbe() {\n`));
    assert.ok(file.endsWith(`}${CLOSE}`));
    const text = functionText(file);
    // The slice is the whole function and nothing else: the engine gives the same text back.
    const rebuilt = new Function(`return (${text})`)();
    assert.equal(rebuilt.name, "wikiSyncProbe");
    assert.equal(rebuilt.toString(), text);
  }
});

test("settings open the function and the text is plain ASCII of working size", () => {
  const text = functionText(probe);
  assert.match(text, /^async function wikiSyncProbe\(\) \{\n  \/\/ [^\n]+\n  const SETTINGS = \{\n    repo: "darkdepot\/mono",\n    branch: "main",\n    hashPath: "scripts\/wiki-sync\/probe\.sha256",\n/);
  assert.doesNotMatch(probe, /[^\x09\x0a\x20-\x7e]/);
  // One character is one byte, so "18-22 KB" holds in either reading of a kilobyte.
  assert.equal(Buffer.byteLength(text, "utf8"), text.length);
  assert.ok(text.length >= 18 * 1024, `function text is ${text.length} characters`);
  assert.ok(text.length <= 22 * 1000, `function text is ${text.length} characters`);
});

test("the recorded fingerprint is the fingerprint of the function text", () => {
  assert.match(recordedFile, /^[a-f0-9]{64}\n$/);
  assert.equal(sha256(functionText(probe)), recorded);
});

test("the program reports a match with its own fingerprint and length", async () => {
  const { report } = await run(probe);
  assert.equal(report.hash, recorded);
  assert.equal(report.recordedHash, recorded);
  assert.equal(report.verdict, "match");
  assert.equal(report.match, true);
  assert.equal(report.length, functionText(probe).length);
  assert.equal(report.bytes, report.length);
  assert.equal(report.branch, "main");
  assert.deepEqual(report.collections, [{ name: "Wiki Trial", items: 3 }]);
  assert.equal(report.unpublishedChanges, 0);
  assert.equal(report.liveUrl, LIVE);
  assert.equal(report.homeStatus, 200);
  assert.deepEqual(report.converter.problems, []);
  assert.equal(report.converter.ok, true);
  assert.deepEqual(report.problems, []);
});

test("the tampered copy differs by one character inside the function and reports a mismatch", async () => {
  assert.equal(tampered.length, probe.length);
  const differing = [...probe].flatMap((char, index) => (char === tampered[index] ? [] : [index]));
  assert.equal(differing.length, 1);
  assert.ok(differing[0] >= OPEN.length && differing[0] < probe.length - CLOSE.length);
  const { report } = await run(tampered);
  assert.equal(report.verdict, "mismatch");
  assert.equal(report.match, false);
  assert.equal(report.recordedHash, recorded);
  assert.equal(report.hash, sha256(functionText(tampered)));
  assert.notEqual(report.hash, recorded);
  // The tampered program still runs whole: only the fingerprint tells the two apart.
  assert.equal(report.converter.ok, true);
  assert.equal(report.liveUrl, LIVE);
});

test("an unreadable recorded fingerprint is not a mismatch", async () => {
  const cases = {
    "not found": { status: 404, text: "404: Not Found" },
    "wrong content": { status: 200, text: "<html>sign in</html>" },
    "network error": new Error("offline"),
  };
  for (const [name, answer] of Object.entries(cases)) {
    const { report } = await run(probe, { net: network({ [HASH_URL]: answer }) });
    assert.equal(report.verdict, "hash-unreadable", name);
    assert.equal(report.match, null, name);
    assert.equal(report.recordedHash, null, name);
    assert.equal(report.hash, recorded, name);
    assert.equal(report.problems.length, 1, name);
    assert.match(report.problems[0], /recorded fingerprint is unreadable/, name);
  }
});

test("a failed Framer read keeps the fingerprint and names the step", async () => {
  const framer = recorder({ "publishing.status": async () => { throw new Error("no access"); } });
  const { report } = await run(probe, { framer });
  assert.equal(report.verdict, "match");
  assert.equal(report.hash, recorded);
  assert.equal(report.liveUrl, null);
  assert.equal(report.homeStatus, null);
  assert.deepEqual(report.problems, ["publishing status: no access", "Framer did not name the live site address"]);
});

test("a live start page that does not answer is reported", async () => {
  const { report } = await run(probe, { net: network({ [LIVE]: { status: 503, text: "" } }) });
  assert.equal(report.verdict, "match");
  assert.equal(report.homeStatus, 0);
  assert.deepEqual(report.problems, [`live start page did not answer: ${LIVE}`]);
});

test("the program only reads", async () => {
  const { calls, requests } = await run(probe);
  assert.deepEqual([...new Set(calls)].sort(), ["publishing.status", "tree.getDescendantsOfTypes", "tree.getNodesOfTypes"]);
  // Two plain GET requests: the recorded fingerprint and the live start page.
  assert.deepEqual(requests, [{ url: HASH_URL, init: undefined }, { url: LIVE, init: undefined }]);
  for (const file of [probe, tampered]) {
    const used = [...new Set(functionText(file).match(/\bapi\.[A-Za-z.]+/g))].sort();
    assert.deepEqual(used, ["api.publishing.status", "api.tree.getDescendantsOfTypes", "api.tree.getNodesOfTypes"]);
    assert.doesNotMatch(file, /\bapi\s*\[|\bframer\.[a-z]+\(|localStorage|document\.|window\./);
  }
});
