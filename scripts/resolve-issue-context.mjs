#!/usr/bin/env node

// Deterministic issue-only lane context resolver.
//
// Reads {issue body, marker, config} and prints the normative 5-field context
// contract as JSON to stdout. It is the seam that every issue-only-lane consumer
// reads FIRST. See references/issue-only-lane.md for the contract.
//
// Two owner modes need no --issue: --owner-principal names the owner an approval
// comment records (`issueOnlyLane.ownerPrincipal`, else the session's Linear user
// ID), and --verify-owner checks a Linear approval comment's `author.id` against
// its `Owner principal:` line and the configured principal.
//
// It is NOT a spine-resolver: it emits no assurance vector, no route-record, and
// no required_artifacts. The marker it reads is a lightweight approval receipt,
// not a route-record ("маркер ≠ route-record").
//
// Fail-closed invariant: no usable marker ⇒ package_kind=project-first. A marker
// that is present but integrity-invalid (broken structure or a stale scope
// fingerprint) ⇒ process.exit(1); it is never silently resolved as issue-only.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { commentsPath, evidenceStorage, packInstalled, protectedInput, workerGrants } from "./decision-storage.mjs";
import path from "node:path";
import { currentName } from "./mono-home.mjs";
import process from "node:process";
import { configRepo, noSettingsFile, readConfigFile, settingsFile, releasePolicy, smallFixPermission } from "./settings.mjs";
import { verifyQaCommentPublication } from "./qa-publication.mjs";
import { extractCommentsPayload } from "./linear-tools.mjs";
import { readJson, REVIEW_PRODUCER, validateLanding } from "./runtime.mjs";

const MARKER_LINE = "mono-issue-only marker";
// A real marker line stands alone with 0-3 spaces of indentation. A 4+-space (or
// tab) indent makes it a Markdown indented code block — a documentation example,
// never an authoritative marker.
// The previous brand marker remains readable so a rename cannot invalidate an
// already-approved durable Linear comment. New writes always use MARKER_LINE.
const MARKER_LINE_RE = /^ {0,3}(?:mono|linear)-issue-only marker[ \t]*$/;
const MARKER_VERSION = 1;
const ISSUE_ONLY_LABEL = "issue-only";
const OWNER_LINE_RE = /^ {0,3}Owner principal:[ \t]*(.*?)[ \t]*$/;
// The owner's verbatim reply may span lines: from the opening « to a » ending a line.
const OWNER_WORDS_RE = /^ {0,3}Владелец: ответил «[^]+?»[ \t]*$/m;
// MONO-567: the owner's decision as a business paraphrase stands for the words line
// (which stays valid): one non-empty line from its start, outside fences, quotes and
// HTML comments, the colon right after «владельца».
const OWNER_DECISION_RE = /^ {0,3}Решение владельца:[ \t]*\S/u;
const ONE_LINE_CONSENT_RE = /^ {0,3}Решение владельца:[ \t]*(.+)\.[ \t]+(Можно начинать|Старт за владельцем)\.[ \t]*$/u;
const parseOneLineConsent = line => {
  const match = ONE_LINE_CONSENT_RE.exec(line);
  return match && /[\p{L}\p{N}]/u.test(match[1]) ? (match[2] === "Можно начинать" ? "start" : "hold") : null;
};
const ORCHESTRATOR_APPROVAL_RE = /\bby=orchestrator\b/;
const SMALL_FIX_DECISION = "Решение оркестратора: мелкая починка по постоянному разрешению владельца";
const STANDING_RELEASE_DECISION = "Решение оркестратора: выпуск по постоянному разрешению владельца";
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u;
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const RISK_CLASSES = ["tiny", "standard", "deep", "risky"];
// Phase-1 eligibility envelope for the issue-only lane. deep/risky stays
// project-first until the Phase-3 safety modules land (see plan 015 README).
const LANE_ELIGIBLE_RISK = ["tiny", "standard"];
const REQUIRED_MARKER_FIELDS = [
  "Marker version",
  "Scope fingerprint",
  "Acceptance IDs",
  "Risk class",
  "Approval",
];
// The marker is not a route-record. These fields belong to the spine, not here.
const FORBIDDEN_MARKER_KEYS = ["route revision", "assurance vector", "required artifacts"];

// Normative-section heading matchers — EXACT (anchored, optional trailing colon)
// so a heading like "Acceptance history", "Verify exclusions", or "Review gate
// considerations" is never mistaken for the canonical section, and the positive
// scope/objective matchers never pick up the negative "Non-goals" / "Out of
// scope". Anchoring uses `$` (not `\b`, which mishandles Cyrillic). One source of
// truth for the oracle, completeness, and risk read — the fingerprint is
// whole-body and needs no section matching.
const SECTION_RE = {
  objective: /^(?:цель pr|objective|goals?)\s*:?\s*$/i,
  scope: /^(?:что сделать|scope|what to do)\s*:?\s*$/i,
  desired: /^(?:желаемое поведение|desired behaviou?rs?)\s*:?\s*$/i,
  acceptance: /^(?:критерии приёмки|критерии приемки|acceptance criteria|acceptance)\s*:?\s*$/i,
  verify: /^(?:как проверить|how to verify|verification|verify)\s*:?\s*$/i,
  nonGoals: /^(?:что не входит|non-goals|out of scope)\s*:?\s*$/i,
  reviewGate: /^(?:ревью-гейт|ревью гейт|review gate)\s*:?\s*$/i,
};

// The positive-behavior headings (for the self-contained completeness gate) and
// the authoritative review-gate heading (for the risk cross-check) — subsets of
// the exact matchers above.
const BEHAVIOR_HEADING_RES = [SECTION_RE.objective, SECTION_RE.scope, SECTION_RE.desired];
const REVIEW_GATE_HEADING_RE = SECTION_RE.reviewGate;

function usage(exitCode = 2) {
  console.error(
    "Usage: node scripts/resolve-issue-context.mjs --issue <path> [--marker <path>] [--config <path>] [--label <names>] [--approval-verified <fp>] [--emit-fingerprint]"
  );
  console.error("       node scripts/resolve-issue-context.mjs --owner-principal [--session-user <id>] --config <path>");
  console.error("       node scripts/resolve-issue-context.mjs --verify-owner <comment.json> --config <path>");
  console.error("       node scripts/resolve-issue-context.mjs --marker-approval <comment-body.md>");
  console.error("");
  console.error("Options:");
  console.error("  --issue <path>          Issue body markdown (required)");
  console.error("  --marker <path>         Marker source; defaults to the issue body when omitted");
  console.error("  --config <path>         Project config JSON; validated when provided");
  console.error("  --label <names>         Trusted, caller-verified Linear labels on the Issue (comma-separated; names may contain spaces)");
  console.error("  --approval-verified <fp>  Caller-verified owner-approval fingerprint from the authenticated Linear comment");
  console.error("  --emit-fingerprint      Print the computed scope fingerprint for --issue and exit");
  console.error("  --owner-principal       Print the owner ID for the approval comment: ownerPrincipal, else --session-user");
  console.error("  --session-user <id>     Linear user ID of the session recording the approval (GetCurrentUser)");
  console.error("  --verify-owner <path>   Linear approval comment JSON {body, author.id}; prints the verified owner or exits 1");
  console.error("     Small fixes also require --risk tiny|standard --root <delivery-root> (absolute)");
  console.error("     QA sources require --source-comments <absolute fresh RetrieveEntities comments JSON>");
  console.error("     Review sources use Источник: <KEY> a<N> квитанция <runId> находка <finding key> and Находка: <title> (<file>)");
  console.error("     Standing-permission releases require --release --risk tiny|standard --root <delivery-root> [--repo <git-repo>] [--base <sha>] [--source-comments <task-approvals.json>]");
  console.error("  --verify-owner-identity <path>   Check the principal of a superseded decision only");
  console.error("  --marker-approval <path> Comment text; prints {marker, approval} of its latest real marker (exits 1 on a broken one)");
  console.error("  --help, -h              Show this help and exit");
  process.exit(exitCode);
}

function parseArgs(argv) {
  const args = { issue: "", marker: "", config: "", label: "", approvalVerified: "", emitFingerprint: false,
    ownerPrincipal: false, sessionUser: "", verifyOwner: "", markerApproval: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--issue") {
      args.issue = argv[++index] || "";
    } else if (arg === "--marker") {
      args.marker = argv[++index] || "";
    } else if (arg === "--config") {
      args.config = argv[++index] || "";
    } else if (arg === "--label") {
      args.label = argv[++index] || "";
    } else if (arg === "--approval-verified") {
      args.approvalVerified = argv[++index] || "";
    } else if (arg === "--emit-fingerprint") {
      args.emitFingerprint = true;
    } else if (arg === "--owner-principal") {
      args.ownerPrincipal = true;
    } else if (arg === "--session-user") {
      args.sessionUser = argv[++index] || "";
    } else if (arg === "--verify-owner" || arg === "--verify-owner-identity") {
      args.verifyOwner = argv[++index] || "";
      args.verifyOwnerIdentity = arg === "--verify-owner-identity";
    } else if (arg === "--release") {
      args.release = true;
    } else if (["--risk", "--root", "--source-comments", "--repo", "--base"].includes(arg)) {
      args[arg.slice(2)] = argv[++index] || "";
    } else if (arg === "--marker-approval") {
      args.markerApproval = argv[++index] || "";
    } else if (arg === "--help" || arg === "-h") {
      usage(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
    }
  }
  if (args.ownerPrincipal && args.verifyOwner) usage();
  // Owner modes need the product config: omitting it must never hide a pinned owner.
  if ((args.ownerPrincipal || args.verifyOwner) && !args.config) usage();
  if (!args.issue && !args.ownerPrincipal && !args.verifyOwner && !args.markerApproval) usage();
  if (args.issue) args.issue = path.resolve(args.issue);
  if (args.verifyOwner) args.verifyOwner = path.resolve(args.verifyOwner);
  if (args.marker) args.marker = path.resolve(args.marker);
  // Without an installed pack and without settings under either name the product runs on defaults (no pinned owner).
  if (args.config) args.config = noSettingsFile(path.resolve(args.config)) && !packInstalled() ? "" : settingsFile(path.resolve(args.config));
  return args;
}

// Single-line, stable violation message → stderr, then hard-fail. Downstream
// fixtures and consumers pin on "issue-only-lane: broken marker" and
// "issue-only-lane: stale marker".
function violation(message) {
  console.error(`issue-only-lane: ${message}`);
  process.exit(1);
}

function readFileOrFail(filePath, label) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    violation(`cannot read ${label}: ${filePath} (${error.code || error.message})`);
    return ""; // unreachable
  }
}

// CommonMark-ish fenced-block tracking. A fence opens with >=3 backticks or
// tildes; it closes ONLY on a bare line of the SAME character at >= the opening
// length. A mismatched or shorter fence inside the block (e.g. ~~~ inside ```) is
// content, not a close — so it can't prematurely re-expose headings.
function fenceTransition(line, open) {
  // A fence may be indented 0-3 spaces; 4+ spaces (or a leading tab) is an indented
  // code block, not a fence, so it never opens/closes one.
  const match = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/.exec(line);
  if (!match) return open;
  const char = match[1][0];
  const len = match[1].length;
  if (open === null) return { char, len };
  if (char === open.char && len >= open.len && match[2].trim() === "") return null;
  return open;
}

// Column count of a line's leading indentation, expanding tabs to the next 4-column
// stop (Markdown's rule). 4+ columns is an indented code block.
function indentColumns(line) {
  let col = 0;
  for (const ch of line) {
    if (ch === "\t") col += 4 - (col % 4);
    else if (ch === " ") col += 1;
    else break;
  }
  return col;
}

// Tokenize into visible lines. HTML comments are stripped ONLY outside fenced code
// blocks — a `<!--` inside a fence is literal code, so it neither opens a comment
// nor swallows the content after the fence. Fence and comment state are mutually
// exclusive. `inFence` marks a fence-delimiter or fenced-content line (never a
// heading); for a fully-commented line `text` is "". One tokenizer shared by every
// section/marker scan so their fence+comment handling can't drift.
function* contentTokens(text) {
  const lines = text.split(/\r?\n/);
  let fence = null;
  let inComment = false;
  // Scan the original line once; joined visible fragments must never open a
  // comment that was absent from the input (for example <!<!-- x -->--).
  const stripLineComments = (raw) => {
    let visible = "", cursor = 0;
    while (true) {
      const open = raw.indexOf("<!--", cursor);
      if (open < 0) return visible + raw.slice(cursor);
      visible += raw.slice(cursor, open);
      const close = raw.indexOf("-->", open + 4);
      if (close < 0) {
        inComment = true;
        return visible;
      }
      cursor = close + 3;
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    if (inComment) {
      const close = rawLine.indexOf("-->");
      if (close < 0) {
        yield { text: "", inFence: false, index };
        continue;
      }
      let line = rawLine.slice(close + 3);
      inComment = false;
      line = stripLineComments(line);
      yield { text: line, inFence: false, index };
      continue;
    }
    const nextFence = fenceTransition(rawLine, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      yield { text: rawLine, inFence: true, index };
      continue;
    }
    if (fence) {
      yield { text: rawLine, inFence: true, index };
      continue;
    }
    const line = stripLineComments(rawLine);
    yield { text: line, inFence: false, index };
  }
}

// Extract the content lines of EVERY section whose heading matches, including
// nested subsections, across the whole document. Three structures are honored so
// nothing normative silently escapes the fingerprint:
//   - Fenced code blocks (type/length-aware): a `# comment` inside a fence is not
//     a heading, so a snippet never truncates the section.
//   - Heading depth: a sibling or shallower heading ends the current section, but
//     a DEEPER (nested) heading and its content stay in.
//   - Duplicates: a second matching heading re-opens capture, so both sections'
//     content is included — a duplicate normative section is never dropped.
function extractSection(text, headingRe) {
  const out = [];
  let capturing = false;
  let capturedDepth = 0;
  for (const { text: line, inFence } of contentTokens(text)) {
    if (inFence) {
      if (capturing) out.push(line); // fenced content, never a heading
      continue;
    }
    // 0-3 spaces of indentation before a heading (4+ is code) and an optional
    // closing "#" sequence ("## X ##"), which is stripped from the text.
    const heading = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      const depth = heading[1].length;
      if (capturing) {
        if (depth > capturedDepth) {
          out.push(line); // nested heading stays in the section
          continue;
        }
        capturing = false; // sibling/shallower heading ends the current section
      }
      if (headingRe.test(heading[2])) {
        capturing = true; // (re-)open on any matching heading, so duplicates count
        capturedDepth = depth;
      }
      continue;
    }
    if (capturing) out.push(line);
  }
  return out;
}

function normalizeLines(lines) {
  return lines
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

// Fingerprint-grade normalization: preserve SEMANTIC indentation (nested lists,
// fenced Python/YAML). Only strip trailing whitespace, collapse runs of blank
// lines to one, and drop leading/trailing blanks — so a meaning-changing
// re-indentation changes the fingerprint, closing a scope-drift bypass that a
// whitespace-collapsing normalizer would leave open.
function normalizeForFingerprint(lines) {
  const out = [];
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/g, "");
    if (line === "" && (out.length === 0 || out[out.length - 1] === "")) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

// Real content = at least one letter or digit after HTML comments are removed;
// list punctuation, headings, fence markers, and comment placeholders don't count.
function isSubstantiveText(s) {
  return /[\p{L}\p{N}]/u.test(s.replace(/<!--[^]*?-->/g, ""));
}

// Collect only DECLARED acceptance IDs — an id that leads its own line/item with a
// non-empty criterion after it ("- AC1: preserve X"). A cross-reference in prose
// ("described by AC99"), an id inside a fenced example, and an empty declaration
// ("- AC1:" or "- AC1: <!-- TODO -->") are NOT usable acceptance criteria.
function parseAcceptanceIds(lines) {
  const ids = [];
  const seen = new Set();
  let duplicate = false;
  let fence = null;
  for (const raw of lines) {
    const nextFence = fenceTransition(raw, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue; // a fenced example is not a declaration
    const m = /^ {0,3}(?:[-*]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?(AC\d+)\b\s*:?\s*(.*)$/.exec(raw);
    if (m && isSubstantiveText(m[2])) {
      // A duplicate declaration is ambiguous — the id can no longer uniquely
      // reference one criterion — so it is a hard violation, like a duplicate id
      // in the marker.
      if (seen.has(m[1])) duplicate = true;
      else {
        seen.add(m[1]);
        ids.push(m[1]);
      }
    }
  }
  return { ids, duplicate };
}

// Parse verify steps WITHOUT losing multi-line content and WITHOUT mis-splitting:
// only a TOP-LEVEL list item starts a new step; nested (indented) items, fenced
// command blocks, and plain continuations attach to the current step, and a bare
// command block with no list becomes a single step. Classification is on the raw
// line (indentation preserved) with fence state tracked, so a "1." inside a code
// block is content, not a step boundary.
function parseVerifySteps(lines) {
  const steps = [];
  let current = null;
  let baseIndent = 0; // indentation of the current step's list marker
  let fence = null;
  const flush = () => {
    if (current !== null) {
      const text = current.replace(/\s+/g, " ").trim();
      // A step must carry a real instruction — a placeholder like "1. <!-- TODO -->"
      // or bare list punctuation is not a verification step.
      if (isSubstantiveText(text)) steps.push(text);
    }
    current = null;
  };
  for (const raw of lines) {
    const nextFence = fenceTransition(raw, fence);
    if (nextFence !== fence) {
      fence = nextFence; // fence marker line: skip, stay in the current step
      continue;
    }
    if (fence) {
      const inner = raw.trim();
      if (inner !== "") current = current === null ? inner : `${current} ${inner}`;
      continue;
    }
    if (/^ {0,3}#{1,6}\s/.test(raw)) continue; // a subsection heading is not a step
    const item = /^(\s*)(?:[-*]|\d+[.)])\s+(.*)$/.exec(raw);
    if (item) {
      const indent = item[1].length;
      // A new step starts only at the top level — an item indented DEEPER than the
      // current step's marker is a nested sub-item (a continuation). Indentation is
      // relative, so "  1. a" / "  2. b" are siblings while "1. a" / "   - b" nests.
      if (current === null || indent <= baseIndent) {
        flush();
        current = item[2];
        baseIndent = indent;
      } else {
        current = `${current} ${item[2]}`;
      }
      continue;
    }
    const rest = raw.trim();
    if (rest === "") continue;
    current = current === null ? rest : `${current} ${rest}`;
  }
  flush();
  return steps;
}

// True when a section matched by `targetRes` has substantive content of ITS OWN.
// Content nested under a subheading that belongs to ANOTHER normative section does
// NOT count — so a section that only nests other normative sections (e.g. a
// "## Что сделать" whose body is just "### Критерии приёмки", "### Как проверить",
// ...) is treated as empty. A nested subsection that is arbitrary (### Details) or
// a duplicate of the target still counts. Fence/indent/depth handled inline so it
// stays consistent with extractSection.
function hasOwnSectionContent(text, targetRes) {
  const allSectionRes = [
    SECTION_RE.objective,
    SECTION_RE.scope,
    SECTION_RE.desired,
    SECTION_RE.acceptance,
    SECTION_RE.verify,
    SECTION_RE.nonGoals,
    SECTION_RE.reviewGate,
  ];
  let depth = -1; // depth of the current target heading, or -1 when outside one
  let foreignDepth = 0; // >0 while inside a nested foreign-normative subsection
  for (const { text: line, inFence } of contentTokens(text)) {
    if (inFence) {
      if (depth >= 0 && !foreignDepth && isSubstantiveText(line)) return true;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      const hd = heading[1].length;
      if (depth >= 0 && hd > depth) {
        if (foreignDepth && hd > foreignDepth) continue; // still inside a foreign block
        const isForeign =
          allSectionRes.some((re) => re.test(heading[2])) && !targetRes.some((re) => re.test(heading[2]));
        foreignDepth = isForeign ? hd : 0;
        continue;
      }
      foreignDepth = 0;
      depth = targetRes.some((re) => re.test(heading[2])) ? hd : -1;
      continue;
    }
    if (depth >= 0 && !foreignDepth && isSubstantiveText(line)) return true;
  }
  return false;
}

function hasDescribedBehavior(text) {
  return hasOwnSectionContent(text, BEHAVIOR_HEADING_RES);
}

function computeScope(issueText) {
  // Strip the marker block first: when the marker is inline (--marker defaults to
  // the issue body), hashing the body verbatim would fold the marker's own
  // fingerprint field into a section, so the fingerprint emitted before the marker
  // is written would never match afterwards. A separate-comment marker leaves the
  // body unchanged.
  const body = stripMarkerBlock(issueText);
  const acceptanceLines = extractSection(body, SECTION_RE.acceptance);
  const verifyLines = extractSection(body, SECTION_RE.verify);
  const { ids: acceptanceIds, duplicate: acceptanceDuplicate } = parseAcceptanceIds(acceptanceLines);
  const verifySteps = parseVerifySteps(verifyLines);
  // Fingerprint = the FULL sha256 over the WHOLE marker-stripped Issue body,
  // minimally normalized (trailing whitespace + blank-line runs collapsed, leading
  // indentation preserved), NOT section-parsed. Any change anywhere in the body —
  // objective, scope, acceptance, verify, non-goals, review-gate, a heading rename,
  // or a re-indentation — changes the hash and invalidates the approval. This is
  // the maximally fail-closed drift boundary: it has no free-text-Markdown
  // section-parsing surface for drift to slip past (the section parsing below is
  // only for the oracle output, the risk cross-check, and completeness, where an
  // imperfect parse can never bypass the whole-body drift hash).
  const fingerprint = crypto
    .createHash("sha256")
    .update(normalizeForFingerprint(body.split(/\r?\n/)))
    .digest("hex");
  // A self-contained issue-only package must describe its behavior (objective /
  // scope / desired behavior) and its non-goals — not just acceptance + verify,
  // and a bare heading with no body under it does not satisfy either.
  return {
    acceptanceIds,
    acceptanceDuplicate,
    verifySteps,
    fingerprint,
    hasBehavior: hasDescribedBehavior(body),
    hasNonGoals: hasOwnSectionContent(body, [SECTION_RE.nonGoals]),
  };
}

// Read (never re-derive) the authoritative risk class recorded in the Issue's
// review-gate section. When the gate names more than one class (a "standard→deep"
// re-tier), the HIGHEST wins — ambiguity moves upward, never downward. Return
// distinct classes highest first, or an empty list when no known class is named.
// The marker must match the first class, so it cannot silently downgrade the Issue.
function extractReviewGateClasses(issueText) {
  const body = stripMarkerBlock(issueText);
  // Count EXACT authoritative review-gate headings (fenced and HTML-commented ones
  // don't count). Zero → nothing to verify against; two or more → an ambiguous
  // duplicate. Either way return [] so the resolver fails closed.
  let count = 0;
  for (const { text: line, inFence } of contentTokens(body)) {
    if (inFence) continue;
    const h = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (h && REVIEW_GATE_HEADING_RE.test(h[1].trim())) count += 1;
  }
  if (count !== 1) return [];
  const text = normalizeLines(extractSection(body, REVIEW_GATE_HEADING_RE)).toLowerCase();
  // The review-gate is free text with no structured class field, so the only
  // fail-closed reading is the HIGHEST class mentioned anywhere in the section —
  // ambiguity moves upward, never downward. Reading the first word (or only
  // re-tier targets) could be tricked into a downgrade by "standard was proposed;
  // Risk class: risky" or "risky; history: tiny→standard"; over-reading only ever
  // routes to the safe project-first lane.
  const classes = [...text.matchAll(/\b(tiny|standard|deep|risky)\b/g)].map((m) => m[1]);
  return [...RISK_CLASSES].reverse().filter((cls) => classes.includes(cls));
}

// Indices of every REAL standalone marker line: 0-3 space indent, and outside any
// fenced code block AND any HTML comment. A prose mention, a fenced example, an
// indented-code example, or a commented-out example is never a marker — one
// discovery rule shared by findMarkerBlock and stripMarkerBlock so they can't drift.
function markerLineIndices(text) {
  const indices = [];
  for (const { text: line, inFence, index } of contentTokens(text)) {
    if (!inFence && MARKER_LINE_RE.test(line)) indices.push(index);
  }
  return indices;
}

// Locate the most-recent marker block (most-recent-wins) and parse its contiguous
// "Key: value" fields. Returns null when no real standalone marker line is present
// (a prose mention or a fenced/indented/commented example still resolves to
// project-first).
function findMarkerBlock(markerText) {
  const lines = markerText.split(/\r?\n/);
  const indices = markerLineIndices(markerText);
  if (indices.length === 0) return null;
  const markerIdx = indices[indices.length - 1]; // most-recent-wins
  const fields = {};
  const seen = new Set();
  let started = false;
  for (let i = markerIdx + 1; i < lines.length; i += 1) {
    // A field line indented 4+ columns (spaces, tabs, or a mix) is a Markdown
    // indented code block, not a real field — end the block. A marker whose fields
    // are all indented then collects no fields and fails the required-field check
    // (fail-closed), exactly like the fenced-fields case.
    if (lines[i].trim() !== "" && indentColumns(lines[i]) >= 4) break;
    const line = lines[i].trim();
    // A fence ALWAYS ends the block: a real marker's fields are plain text right
    // after the marker line, so a fence means the field-shaped lines inside it are
    // a documentation example, never authoritative fields. (A marker line whose
    // fields are all fenced then collects no fields and fails the required-field
    // check — fail-closed, never a silent issue-only.)
    if (/^(?:```|~~~)/.test(line)) break;
    if (line === "") {
      if (started) break;
      continue;
    }
    // Parse ANY field-shaped line — the key may hold letters, digits, spaces,
    // underscores, or hyphens — so a sixth field can never hide by using a
    // character the parser would otherwise skip past as end-of-block.
    const kv = /^([A-Za-z][A-Za-z0-9 _-]*?):\s*(.*)$/.exec(line);
    if (!kv) {
      // A nonblank line inside the machine block that is not a field is a
      // malformed marker — whether it appears BEFORE the first field (hiding a
      // punctuation-keyed field ahead of "Marker version") or after (a trailing
      // sixth field). Never an implicit terminator or a silently-skipped line.
      violation(`broken marker: unparseable line "${line}"`);
    }
    started = true;
    const key = kv[1].trim();
    const norm = normalizeKey(key);
    // A repeated field is ambiguous — a second value can mask the first (a
    // second "Risk class: standard" hiding a first "Risk class: deep"); reject.
    if (seen.has(norm)) violation(`broken marker: duplicate field "${key}"`);
    seen.add(norm);
    fields[key] = kv[2].trim();
  }
  return fields;
}

// Remove EVERY standalone, unfenced marker block from issue text so the scope
// fingerprint never hashes a marker. most-recent-wins parses only the newest as
// authoritative, but ALL blocks — including superseded ones left behind by an
// inline renewal — must leave the hashed scope, or an old block would bind stale
// marker metadata (its fingerprint / risk) into the fingerprint and review-gate.
function stripMarkerBlock(text) {
  const recognized = new Set(REQUIRED_MARKER_FIELDS.map(normalizeKey));
  const lines = text.split(/\r?\n/);
  for (;;) {
    const indices = markerLineIndices(lines.join("\n"));
    if (indices.length === 0) break;
    const markerIdx = indices[0]; // remove blocks one at a time, front to back
    // Drop the marker line and ONLY its contiguous recognized marker fields. A
    // non-marker line (blank, fence, or arbitrary Issue text like
    // "Endpoint: /admin/delete") ends the block and is never stripped, so
    // normative content after a superseded marker still binds the fingerprint.
    let end = markerIdx + 1;
    let started = false;
    for (; end < lines.length; end += 1) {
      const trimmed = lines[end].trim();
      if (trimmed === "") {
        if (started) break; // a blank after the fields ends the block
        continue; // leading blank before the first field — same as findMarkerBlock
      }
      // A 4+-column-indented line is Markdown code, not a marker field — end the
      // block (same terminator as findMarkerBlock), so indented content is never
      // stripped out of the whole-body fingerprint.
      if (indentColumns(lines[end]) >= 4) break;
      const kv = /^([A-Za-z][A-Za-z0-9 _-]*?):\s*/.exec(trimmed);
      if (kv && recognized.has(normalizeKey(kv[1]))) {
        started = true;
        continue;
      }
      break; // any other line ends the block and is never stripped
    }
    lines.splice(markerIdx, end - markerIdx);
  }
  return lines.join("\n");
}

function normalizeKey(key) {
  return key.toLowerCase().replace(/[-_\s]+/g, " ").trim();
}

function parseIdList(value) {
  return value
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Labels are split ONLY on commas so a full label name is compared as a whole — a
// label like "not issue-only" or "issue-only candidate" must NOT satisfy the exact
// "issue-only" opt-in by matching a bare word.
function parseLabels(value) {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Compare two id lists as SETS (dedup both sides), so a repeated id can never
// pad the length to mask a missing required id.
function sameIdSet(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const entry of sa) {
    if (!sb.has(entry)) return false;
  }
  return true;
}

function readConfig(configPath) {
  readFileOrFail(configPath, "config");
  try {
    return readConfigFile(configPath);
  } catch (error) {
    violation(`invalid config JSON: ${configPath} (${error.message})`);
    return null; // unreachable
  }
}

// The lane has no switch: `issueOnlyLane.enabled` is accepted silently and ignored.
// A present lane must be an object, and a present `ownerPrincipal` a non-empty
// stable Linear user ID — a blank one never falls back to the session user.
// Returns the configured owner principal or "".
function configuredOwner(configPath) {
  if (!configPath) return "";
  const config = readConfig(configPath);
  if (!config || !Object.prototype.hasOwnProperty.call(config, "issueOnlyLane")) return "";
  const lane = config.issueOnlyLane;
  if (typeof lane !== "object" || lane === null || Array.isArray(lane)) {
    violation("invalid config: issueOnlyLane must be an object");
  }
  if (!Object.prototype.hasOwnProperty.call(lane, "ownerPrincipal")) return "";
  if (typeof lane.ownerPrincipal !== "string" || lane.ownerPrincipal.trim() === "") {
    violation("invalid config: issueOnlyLane.ownerPrincipal must be a non-empty stable Linear user ID");
  }
  return lane.ownerPrincipal.trim();
}

// Owner for a new approval comment: the configured principal, else the Linear
// user of the session where the owner answers. Another session never becomes
// the owner: it only verifies (verifyOwner).
function ownerPrincipal(args) {
  const configured = configuredOwner(args.config);
  if (configured) return configured;
  const session = args.sessionUser.trim();
  if (!session) violation("owner: no issueOnlyLane.ownerPrincipal and no --session-user (Linear GetCurrentUser id)");
  return session;
}

function reviewSmallFixFinding(root, [, issue, attempt, runId, key]) {
  if (!path.isAbsolute(root ?? "")) throw new Error("review source requires an absolute --root");
  const hostGrants = workerGrants(root);
  const pinsFile = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
  let pins;
  try { pins = readJson(protectedInput(pinsFile, "saved pins", hostGrants)); }
  catch (error) { throw new Error(`pins.json for ${issue} a${attempt}: ${error.code ?? error.message}`); }
  if (typeof pins?.evidenceRoot !== "string" || !path.isAbsolute(pins.evidenceRoot))
    throw new Error("pins.evidenceRoot must be an absolute path");
  const grants = [root, ...hostGrants, ...(pins.worktree ? [pins.worktree] : []), ...(pins.workerWritableRoots ?? [])];
  const transport = pins.modelRoutes?.workerTransport ?? pins.workerTransport ?? pins.transport;
  const evidenceRoot = evidenceStorage(pins.evidenceRoot, grants, transport);
  const historyFile = path.join(evidenceRoot, "history", `${runId}.json`);
  let receipt;
  try {
    if (fs.realpathSync(historyFile) !== historyFile) throw new Error("path resolves outside its named history entry");
    ({ receipt } = readJson(protectedInput(historyFile, "review history", grants)));
  } catch (error) {
    throw new Error(`history/${runId}.json in pins.evidenceRoot: ${error.code ?? error.message}`);
  }
  if (receipt?.producer !== REVIEW_PRODUCER) throw new Error(`receipt.producer must be ${REVIEW_PRODUCER}`);
  if (receipt.runId !== runId) throw new Error("receipt.runId must match the named receipt");
  if (currentName(receipt.pins?.file) !== pinsFile) throw new Error("receipt.pins.file must match the named Issue and attempt");
  if (receipt.consistency?.passed !== true || receipt.consistency.error !== null)
    throw new Error("receipt.consistency must confirm a consistent review round");
  const { successors, record } = receipt.review ?? {};
  if (!Array.isArray(successors) || !successors.some(item => item?.key === key || (Array.isArray(item?.keys) && item.keys.includes(key))))
    throw new Error("finding key is absent from receipt.review.successors");
  const findings = Array.isArray(record?.findings) ? record.findings.filter(item => item?.key === key) : [];
  if (findings.length !== 1) throw new Error("finding key must occur once in receipt.review.record.findings");
  const [finding] = findings;
  if (["closed", "rejected"].includes(finding.status)) throw new Error("finding status is closed or rejected");
  if (finding.dangerMaximum !== false) throw new Error("finding dangerMaximum must be false");
  return finding;
}

function requireSingleField(lines, name, prefix) {
  const values = lines.filter(line => line.startsWith(name + ":")).map(line => line.slice(name.length + 1).trim());
  if (values.length !== 1 || !values[0]) violation(`${prefix}: ${name}: must appear once and be nonempty`);
  return values[0];
}

function compareSemver(leftTag, rightTag) {
  const left = TAG_PATTERN.exec(leftTag ?? ""), right = TAG_PATTERN.exec(rightTag ?? "");
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i += 1) {
    const a = BigInt(left[i]), b = BigInt(right[i]);
    if (a !== b) return a < b ? -1 : 1;
  }
  if (!left[4] && !right[4]) return 0;
  if (!left[4] || !right[4]) return left[4] ? -1 : 1;
  const a = left[4].split("."), b = right[4].split(".");
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const numA = /^\d+$/.test(a[i]), numB = /^\d+$/.test(b[i]);
    if (numA && numB) {
      const va = BigInt(a[i]), vb = BigInt(b[i]);
      if (va !== vb) return va < vb ? -1 : 1;
    } else if (numA !== numB) return numA ? -1 : 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function gitRun(repo, gitArgs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1" });
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "advice.graftFileDeprecated=false", ...gitArgs],
    { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function parseApprovalSignals(body) {
  const words = OWNER_WORDS_RE.exec(body);
  const wordsLine = words ? body.slice(0, words.index).split(/\r?\n/).length - 1 : -1;
  const ownerWords = words !== null && [...contentTokens(body)].some(({ index, inFence }) => index === wordsLine && !inFence);
  const rest = words ? body.slice(0, words.index) + body.slice(words.index + words[0].length) : body;
  const orchestrator = ORCHESTRATOR_APPROVAL_RE.test(rest);
  const restLines = rest.split(/\r?\n/);
  const unquoted = restLines.map(line => (/^ {0,3}>/.test(line) ? "" : line)).join("\n");
  let decision = false, nonEmptyVisible = 0;
  const visible = [];
  for (const { text, inFence, index } of contentTokens(unquoted)) {
    if (!inFence && text.trim()) nonEmptyVisible += 1;
    if (!inFence && OWNER_DECISION_RE.test(text) && OWNER_DECISION_RE.test(restLines[index])) decision = true;
    if (!inFence && /^ {0,3}\S/u.test(text) && text === restLines[index]) visible.push(text.trim());
  }
  const ownerLines = [];
  for (const { text, inFence } of contentTokens(rest)) {
    if (inFence) continue;
    const match = OWNER_LINE_RE.exec(text);
    if (match) ownerLines.push(match[1]);
  }
  const byOwner = /\bby=owner\b/.test(rest);
  const approvedStatus = /\bapproval_status\s*=\s*approved\b/.test(rest);
  const starts = visible.map(line => /^Старт:[ \t]*(.*)$/u.exec(line)?.[1]).filter(value => value !== undefined);
  const hasLegacyField = starts.length > 0 || visible.some(line => /^Отпечаток:/u.test(line));
  const singleLine = !ownerWords && !orchestrator && !hasLegacyField && !ownerLines.length && nonEmptyVisible === 1 && visible.length === 1;
  const oneLine = singleLine ? parseOneLineConsent(visible[0]) : null;
  const oneLineDecision = singleLine && decision;
  return { ownerWords, orchestrator, decision, visible, ownerLines, byOwner, approvedStatus, starts, hasLegacyField, oneLine, oneLineDecision };
}

function classifyApprovalBody(body, { taskKey, kind, configuredPrincipal, smallFixUrl, includeSmallFixes, authorId = null, hasLaterValidMarker = false }) {
  if (typeof body !== "string" || !body.trim()) return { ok: false, reason: `task ${taskKey} has empty approval record` };
  const sig = parseApprovalSignals(body);
  if (sig.ownerLines.length > 1) return { ok: false, reason: `task ${taskKey} approval has multiple Owner principal lines` };
  const recorded = sig.ownerLines[0];
  if (recorded !== undefined) {
    if (!recorded) return { ok: false, reason: `task ${taskKey} has empty Owner principal line` };
    if (configuredPrincipal && recorded !== configuredPrincipal) {
      return { ok: false, reason: `task ${taskKey} recorded owner ${recorded} does not match configured ownerPrincipal` };
    }
    if (authorId !== null && authorId !== recorded) {
      return { ok: false, reason: `task ${taskKey} approval author ${authorId} does not match Owner principal ${recorded}` };
    }
  } else if (authorId !== null && configuredPrincipal && authorId !== configuredPrincipal) {
    return { ok: false, reason: `task ${taskKey} approval author ${authorId} does not match configured ownerPrincipal` };
  }
  if (sig.orchestrator) {
    const decisionLines = sig.visible.filter(line => line.startsWith("Решение оркестратора:"));
    if (kind !== "project-first" && decisionLines.length === 1 && decisionLines[0] === SMALL_FIX_DECISION) {
      const perms = sig.visible.filter(line => line.startsWith("Разрешение:")).map(line => line.slice("Разрешение:".length).trim());
      if (perms.length !== 1 || !smallFixUrl || perms[0] !== smallFixUrl) {
        return { ok: false, reason: `task ${taskKey} small-fix Разрешение does not match configured orchestration.smallFixes.permission` };
      }
      if (!includeSmallFixes) {
        return { ok: false, reason: `task ${taskKey} is a delegated small fix; orchestration.releases.includeSmallFixes is not enabled` };
      }
      if (sig.starts.length && (sig.starts.length !== 1 || !/^сейчас(?!\p{L})/u.test(sig.starts[0].trim()))) {
        return { ok: false, reason: `task ${taskKey} small-fix approval does not approve start` };
      }
      return { ok: true, mode: "small-fix" };
    }
    return { ok: false, reason: `task ${taskKey} was approved by orchestrator (by=orchestrator), not by the owner` };
  }
  if (sig.oneLine === "hold" || (sig.starts.length && (sig.starts.length !== 1 || !/^сейчас(?!\p{L})/u.test(sig.starts[0].trim())))) {
    return { ok: false, reason: `task ${taskKey} latest decision does not approve immediate start` };
  }
  if (kind === "source-comment" && sig.oneLine === "start" && !hasLaterValidMarker) {
    return { ok: false, reason: `task ${taskKey} one-line approval requires a later approving marker` };
  }
  const hasStart = sig.starts.length === 1 && /^сейчас(?!\p{L})/u.test(sig.starts[0].trim());
  const hasOwnerSignal = kind === "project-first"
    ? (sig.byOwner || sig.approvedStatus || sig.decision || sig.ownerWords)
    : kind === "source-comment"
      ? (sig.oneLine === "start" && hasLaterValidMarker) || (hasStart && (sig.decision || sig.ownerWords || (recorded === undefined && Boolean(configuredPrincipal)))) || (sig.byOwner && sig.approvedStatus)
      : (sig.oneLine === "start" || sig.decision || sig.ownerWords || (recorded !== undefined && (!configuredPrincipal || recorded === configuredPrincipal)));
  if (!hasOwnerSignal) {
    return { ok: false, reason: `task ${taskKey} lacks an owner approval decision` };
  }
  return { ok: true, mode: "owner" };
}

function loadHostDeployBindings(root, hostGrants) {
  const mergeToIssues = new Map();
  const issueToMerges = new Map();
  const deployDir = path.join(root, "landing", "deploy");
  if (!fs.existsSync(deployDir)) return { mergeToIssues, issueToMerges };
  for (const name of fs.readdirSync(deployDir).filter(entry => entry.endsWith(".json")).sort()) {
    const file = path.join(deployDir, name);
    let run;
    try { run = readJson(protectedInput(file, "deploy run", hostGrants)); } catch { continue; }
    if (!run || (run.supersededBy && !run.merge) || !SHA40_RE.test(run.merge ?? "") || !ISSUE_KEY_RE.test(run.issue ?? "")) continue;
    if (!mergeToIssues.has(run.merge)) mergeToIssues.set(run.merge, new Set());
    mergeToIssues.get(run.merge).add(run.issue);
    if (!issueToMerges.has(run.issue)) issueToMerges.set(run.issue, new Set());
    issueToMerges.get(run.issue).add(run.merge);
  }
  return { mergeToIssues, issueToMerges };
}

function verifyDispatchedTaskApproval(root, taskKey, { hostGrants, configuredPrincipal, smallFixUrl, includeSmallFixes }) {
  const dispatchDir = path.join(root, "dispatch");
  if (!fs.existsSync(dispatchDir)) return null;
  const prefix = `${taskKey}-a`;
  const attempts = fs.readdirSync(dispatchDir)
    .map(name => {
      if (!name.startsWith(prefix)) return null;
      const num = Number(name.slice(prefix.length));
      return Number.isSafeInteger(num) && num >= 1 && `${prefix}${num}` === name ? { name, num } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.num - a.num);
  for (const { name } of attempts) {
    const dir = path.join(dispatchDir, name);
    const pinsFile = path.join(dir, "pins.json");
    const approvalFile = path.join(dir, "snapshot", "approval.md");
    if (!fs.existsSync(pinsFile) || !fs.existsSync(approvalFile)) continue;
    let pins, approvalBody;
    try {
      pins = readJson(protectedInput(pinsFile, `saved pins for ${taskKey}`, hostGrants));
      approvalBody = fs.readFileSync(protectedInput(approvalFile, `saved approval for ${taskKey}`, hostGrants), "utf8");
    } catch (error) {
      return { ok: false, reason: `task ${taskKey} saved dispatch record unreadable (${error.message})` };
    }
    const issueOnlyFile = path.join(dir, "snapshot", "issue-only.json");
    const isIssueOnly = pins?.packageKind === "issue-only" || fs.existsSync(issueOnlyFile);
    if (isIssueOnly) {
      let lane;
      try { lane = readJson(protectedInput(issueOnlyFile, `saved issue-only envelope for ${taskKey}`, hostGrants)); }
      catch (error) { return { ok: false, reason: `task ${taskKey} saved issue-only envelope unreadable (${error.message})` }; }
      if (lane?.seam?.package_kind !== "issue-only" || lane?.seam?.approval_status !== "approved-fresh") {
        return { ok: false, reason: `task ${taskKey} issue-only envelope is not approved-fresh` };
      }
      return classifyApprovalBody(approvalBody, { taskKey, kind: "issue-only", configuredPrincipal, smallFixUrl, includeSmallFixes });
    }
    return classifyApprovalBody(approvalBody, { taskKey, kind: "project-first", configuredPrincipal, smallFixUrl, includeSmallFixes });
  }
  return null;
}

function verifySourceTaskApproval(sourceMap, taskKey, { configuredPrincipal, smallFixUrl, includeSmallFixes }) {
  if (!sourceMap || typeof sourceMap !== "object") return null;
  const entry = sourceMap.tasks?.[taskKey] ?? sourceMap[taskKey];
  if (!entry) return null;
  let comments;
  if (typeof entry.body === "string") {
    comments = [entry];
  } else {
    const extracted = extractCommentsPayload(entry);
    if (!extracted?.complete || !Array.isArray(extracted.comments)) {
      return { ok: false, reason: `task ${taskKey} source comments payload is incomplete` };
    }
    comments = extracted.comments;
  }
  const time = comment => { const value = Date.parse(comment?.createdAt); return Number.isFinite(value) ? value : Infinity; };
  const sorted = comments.filter(comment => typeof comment?.body === "string").sort((a, b) => time(a) - time(b));
  let latestMarker = null, latestMarkerTime = NaN;
  const decisions = [];
  for (const comment of sorted) {
    let block = null;
    try { block = findMarkerBlock(comment.body); } catch { block = { Approval: "" }; }
    if (block) {
      const key = Object.keys(block).find(name => normalizeKey(name) === "approval");
      latestMarker = (block[key] ?? "").trim().split(/\s+/)[0] ?? "";
      latestMarkerTime = Date.parse(comment.createdAt);
      continue;
    }
    const sig = parseApprovalSignals(comment.body);
    if (sig.decision || sig.ownerWords || sig.ownerLines.length || sig.starts.length || sig.orchestrator || sig.byOwner || sig.approvedStatus) {
      decisions.push(comment);
    }
  }
  if (latestMarker !== null && !/^[a-f0-9]{64}$/.test(latestMarker)) {
    return { ok: false, reason: `task ${taskKey} latest marker revokes approval (${latestMarker || "none"})` };
  }
  if (!decisions.length) return { ok: false, reason: `task ${taskKey} has no approval decision in source comments` };
  const latest = decisions.at(-1);
  const authorId = typeof latest?.author?.id === "string" ? latest.author.id.trim() : "";
  if (!authorId) return { ok: false, reason: `task ${taskKey} approval comment lacks author.id` };
  const latestTime = Date.parse(latest.createdAt);
  const hasLaterValidMarker = latestMarker !== null && /^[a-f0-9]{64}$/.test(latestMarker) &&
    Number.isFinite(latestTime) && Number.isFinite(latestMarkerTime) && latestMarkerTime > latestTime;
  return classifyApprovalBody(latest.body, { taskKey, kind: "source-comment", configuredPrincipal, smallFixUrl, includeSmallFixes, authorId, hasLaterValidMarker });
}

function commitTaskKeys(repo, sha, fragmentDir, mergeToIssues) {
  const fromDeploy = mergeToIssues.get(sha);
  if (fromDeploy?.size) return { keys: [...fromDeploy], via: "deploy" };
  if (fragmentDir) {
    const prefix = fragmentDir.replace(/\/+$/u, "") + "/";
    let changed = "";
    try { changed = gitRun(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--first-parent", sha, "--", fragmentDir]); } catch {}
    const fromFragments = [...new Set(changed.split(/\r?\n/).filter(Boolean).map(file => {
      if (!file.startsWith(prefix)) return null;
      const base = file.slice(prefix.length);
      if (base.includes("/")) return null;
      const match = /^([A-Z][A-Z0-9]*-\d+)\.md$/u.exec(base);
      return match ? match[1] : null;
    }).filter(Boolean))];
    if (fromFragments.length) return { keys: fromFragments, via: "fragment" };
  }
  const subject = gitRun(repo, ["show", "-s", "--format=%s", sha]);
  const leading = /^([A-Z][A-Z0-9]*-\d+)\b/u.exec(subject);
  if (leading) return { keys: [leading[1]], via: "subject", subject };
  const trailing = /\(([A-Z][A-Z0-9]*-\d+)\)(?:\s*\(#\d+\))*\s*$/u.exec(subject);
  if (trailing) return { keys: [trailing[1]], via: "subject", subject };
  const all = [...new Set([...subject.matchAll(/\b([A-Z][A-Z0-9]*-\d+)\b/gu)].map(match => match[1]))];
  if (all.length === 1) return { keys: all, via: "subject", subject };
  return { keys: [], via: "none", subject };
}

function verifyStandingRelease(args, lines, configuredPrincipal) {
  const permission = requireSingleField(lines, "Разрешение", "standing release");
  const range = requireSingleField(lines, "База выпуска", "standing release");
  const tasksRaw = requireSingleField(lines, "Задачи выпуска", "standing release");
  requireSingleField(lines, "Причина", "standing release");
  if (!args.release) violation("standing release: requires a release launch (--release)");
  if (!LANE_ELIGIBLE_RISK.includes(args.risk)) violation("standing release: risk must be tiny or standard");
  const config = readConfig(args.config);
  let policy, smallFixUrl;
  try {
    policy = releasePolicy(config);
    smallFixUrl = smallFixPermission(config);
  } catch (error) { violation(error.message); }
  if (!policy?.permission || permission !== policy.permission) {
    violation("standing release: Разрешение must match the configured orchestration.releases.permission");
  }
  const rangeMatch = /^(v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\.\.([a-f0-9]{40})$/u.exec(range);
  if (!rangeMatch) {
    violation(`standing release: База выпуска must have format <vX.Y.Z>..<40-hex-commit> (${range})`);
  }
  const [, prevTag, candidateSha] = rangeMatch;
  if (args.base) {
    if (!SHA40_RE.test(args.base)) violation(`standing release: invalid --base SHA (${args.base})`);
    if (args.base !== candidateSha) {
      violation(`standing release: candidate changed after verification (approved ${candidateSha}, current ${args.base})`);
    }
  }
  const declared = parseIdList(tasksRaw);
  if (!declared.length || declared.some(key => !ISSUE_KEY_RE.test(key)) || new Set(declared).size !== declared.length) {
    violation(`standing release: Задачи выпуска must list unique Issue keys (${tasksRaw})`);
  }
  if (!path.isAbsolute(args.root ?? "")) violation("standing release: requires an absolute --root path");
  const repo = args.repo || configRepo(args.config);
  if (!path.isAbsolute(repo ?? "")) {
    violation("standing release: requires an absolute --repo path (or --config at <repo>/.agents/mono.config.json)");
  }
  let prevCommit, candCommit;
  try {
    prevCommit = gitRun(repo, ["rev-parse", "--verify", "--end-of-options", `refs/tags/${prevTag}^{commit}`]);
    candCommit = gitRun(repo, ["rev-parse", "--verify", "--end-of-options", `${candidateSha}^{commit}`]);
  } catch (error) {
    violation(`standing release: База выпуска: cannot resolve ${range} in ${repo} (${error.message.trim()})`);
  }
  if (prevCommit === candCommit) violation(`standing release: База выпуска: ${prevTag} and ${candidateSha} point to the same commit`);
  try { gitRun(repo, ["merge-base", "--is-ancestor", prevCommit, candCommit]); }
  catch { violation(`standing release: База выпуска: ${prevTag} is not an ancestor of ${candidateSha}`); }
  const mergedTags = gitRun(repo, ["tag", "--merged", candCommit, "-l", "v*"]).split(/\r?\n/).filter(Boolean);
  const newerTag = mergedTags.find(tag => compareSemver(tag, prevTag) > 0);
  if (newerTag) {
    violation(`standing release: База выпуска: newer tag ${newerTag} is already present on ${candidateSha}`);
  }
  const declaredSet = new Set(declared);
  let landing = null;
  try { landing = validateLanding(config); } catch (error) { violation(`standing release: invalid landing config (${error.message})`); }
  const fragmentDir = landing?.changelog?.fragmentDir ?? null;
  const seenKeys = new Set();
  if (fragmentDir) {
    const prefix = fragmentDir.replace(/\/+$/u, "") + "/";
    let treeEntries = "";
    try { treeEntries = gitRun(repo, ["ls-tree", "--name-only", candCommit, "--", prefix]); } catch {}
    for (const entry of treeEntries.split(/\r?\n/).filter(Boolean)) {
      if (!entry.endsWith(".md")) continue;
      const baseName = path.posix.basename(entry);
      const match = /^([A-Z][A-Z0-9]*-\d+)\.md$/u.exec(baseName);
      if (!match) violation(`standing release: unexpected changelog fragment ${entry} at ${candidateSha}`);
      const key = match[1];
      if (!declaredSet.has(key)) {
        violation(`standing release: task ${key} has a changelog fragment at ${candidateSha} but is missing from Задачи выпуска`);
      }
      seenKeys.add(key);
    }
  }
  const commits = gitRun(repo, ["rev-list", "--first-parent", `${prevCommit}..${candCommit}`]).split(/\r?\n/).filter(Boolean);
  if (!commits.length) violation(`standing release: no commits between ${prevTag} and ${candidateSha}`);
  const hostGrants = workerGrants(args.root);
  const { mergeToIssues, issueToMerges } = loadHostDeployBindings(args.root, hostGrants);
  for (const sha of commits) {
    const resolved = commitTaskKeys(repo, sha, fragmentDir, mergeToIssues);
    if (!resolved.keys.length) {
      violation(`standing release: unknown commit ${sha.slice(0, 12)} (${resolved.subject}) is not bound to an approved task`);
    }
    for (const key of resolved.keys) {
      if (!declaredSet.has(key)) {
        violation(`standing release: commit ${sha.slice(0, 12)} belongs to ${key}, which is missing from Задачи выпуска`);
      }
      if (resolved.via !== "deploy" && issueToMerges.has(key) && !issueToMerges.get(key).has(sha)) {
        violation(`standing release: commit ${sha.slice(0, 12)} for ${key} does not match the recorded deploy merge`);
      }
      seenKeys.add(key);
    }
  }
  for (const key of declared) {
    if (!seenKeys.has(key)) {
      violation(`standing release: declared task ${key} is not present in ${prevTag}..${candidateSha}`);
    }
  }
  let sourceMap = null;
  if (args["source-comments"]) {
    try {
      sourceMap = JSON.parse(fs.readFileSync(commentsPath(args["source-comments"], "--source-comments", hostGrants), "utf8"));
    } catch (error) {
      violation(`standing release: --source-comments: ${error.message}`);
    }
  }
  for (const key of declared) {
    const dispatched = verifyDispatchedTaskApproval(args.root, key, {
      hostGrants, configuredPrincipal, smallFixUrl, includeSmallFixes: policy.includeSmallFixes,
    });
    const verdict = dispatched ?? verifySourceTaskApproval(sourceMap, key, {
      configuredPrincipal, smallFixUrl, includeSmallFixes: policy.includeSmallFixes,
    });
    if (!verdict) violation(`standing release: task ${key} has no verified owner approval`);
    if (!verdict.ok) violation(`standing release: ${verdict.reason}`);
  }
  return { prevTag, candidate: candidateSha, issues: declared };
}

function verifySmallFix(args, lines) {
  const field = name => requireSingleField(lines, name, "small fix");
  const decision = lines.filter(line => line.startsWith("Решение оркестратора:"));
  if (decision.length !== 1 || decision[0] !== SMALL_FIX_DECISION)
    violation(`owner mismatch: the orchestrator does not approve an issue-only Issue without «${SMALL_FIX_DECISION}» or «${STANDING_RELEASE_DECISION}»`);
  const permission = field("Разрешение"), source = field("Источник");
  field("Критерий приёмки");
  field("Причина");
  if (!LANE_ELIGIBLE_RISK.includes(args.risk)) violation("small fix: risk must be tiny or standard");
  let configured;
  try { configured = smallFixPermission(readConfig(args.config)); } catch (error) { violation(error.message); }
  if (!configured || permission !== configured)
    violation("small fix: Разрешение must match the configured orchestration.smallFixes.permission");
  const review = /^([A-Z][A-Z0-9]*-\d+)[ \t]+a([1-9]\d*)[ \t]+квитанция[ \t]+([\w-]+)[ \t]+находка[ \t]+(\S+)$/u.exec(source);
  if (review) {
    let finding;
    try { finding = reviewSmallFixFinding(args.root, review); }
    catch (error) { violation(`small fix: Источник: ${error.message}`); }
    const detail = field("Находка");
    const file = ` (${finding.file})`;
    if (detail !== finding.title + file) {
      const mismatch = detail.endsWith(file) ? "title" : detail.startsWith(finding.title + " (") ? "file" : "title/file";
      violation(`small fix: Находка: ${mismatch} must match the receipt as <title> (<file>)`);
    }
    return;
  }
  const match = /^([A-Z][A-Z0-9]*-\d+)[ \t]+https:\/\/linear\.app\/[\w-]+\/issue\/([^\s/?#]+)(?:\/[^\s/?#]+)?#comment-([\w-]+)$/u.exec(source);
  if (!match || match[1] !== match[2])
    violation(`small fix: Источник: expected a review receipt and finding key, or a Linear comment URL on the declared Issue (${source})`);
  const [, issue, , id] = match;
  if (!path.isAbsolute(args["source-comments"] ?? "") || !path.isAbsolute(args.root ?? ""))
    violation("small fix: Источник requires absolute --source-comments and --root paths");
  try {
    const read = JSON.parse(fs.readFileSync(commentsPath(args["source-comments"], "--source-comments", workerGrants(args.root)), "utf8"));
    const extracted = extractCommentsPayload(read);
    const comments = extracted?.complete ? extracted.comments : null;
    const matching = Array.isArray(comments) ? comments.filter(comment => comment?.id === id) : [];
    if (matching.length !== 1) throw new Error(`comment ${id} is missing or ambiguous in the fresh ${issue} comments`);
    verifyQaCommentPublication({ root: args.root, issue, commentId: id, body: matching[0].body });
  } catch (error) {
    violation(`small fix: Источник: ${error.message}`);
  }
}

// Verify the decision comment, whose principal must match the author and any
// configured owner. Delegated decisions also require current small-fix proof.
function verifyOwner(args) {
  let comment;
  // Without an installed pack (no product catalogs) no Mono worker shares this host, so the comment is read where it was saved.
  const installed = Boolean(args.root) || packInstalled();
  const grants = installed ? workerGrants(args.root || undefined) : [];
  try {
    const file = installed ? commentsPath(args.verifyOwner, "--verify-owner", grants, { ownerCopy: true }) : args.verifyOwner;
    comment = JSON.parse(readFileOrFail(file, "approval comment"));
  } catch (error) {
    violation(`owner mismatch: approval comment is not JSON (${error.message})`);
  }
  const body = typeof comment?.body === "string" ? comment.body : "";
  const author = typeof comment?.author?.id === "string" ? comment.author.id.trim() : "";
  if (!body || !author) violation("owner mismatch: approval comment needs body and author.id");
  const sig = parseApprovalSignals(body);
  if (markerLineIndices(body).length) violation("owner mismatch: the approval comment must not carry the marker");
  if (sig.ownerLines.length > 1) violation("owner mismatch: more than one Owner principal line");
  if (args.config) protectedInput(path.resolve(args.config), "--config", grants);
  const configured = configuredOwner(args.config);
  const recorded = sig.ownerLines[0];
  let standingRelease = null;
  if (sig.orchestrator) {
    if (!args.verifyOwnerIdentity) {
      const decisions = sig.visible.filter(line => line.startsWith("Решение оркестратора:"));
      if (decisions.length === 1 && decisions[0] === STANDING_RELEASE_DECISION) {
        standingRelease = verifyStandingRelease(args, sig.visible, configured);
      } else {
        verifySmallFix(args, sig.visible);
      }
    }
    if (!recorded || !sig.visible.includes(`Owner principal: ${recorded}`))
      violation(`owner mismatch: ${standingRelease ? "standing release" : "small fix"} requires Owner principal`);
  }
  if (recorded !== undefined) {
    if (!sig.orchestrator && !sig.ownerWords && !sig.decision) violation("owner mismatch: no owner decision line «Решение владельца: …» or owner words line «Владелец: ответил «…»»");
    if (!recorded) violation("owner mismatch: empty Owner principal line");
    if (author !== recorded) violation(`owner mismatch: author ${author} is not the recorded owner ${recorded}`);
    if (configured && recorded !== configured) {
      violation(`owner mismatch: recorded owner ${recorded} is not issueOnlyLane.ownerPrincipal ${configured}`);
    }
    return { owner: recorded, source: "line", ...(standingRelease ? { standingRelease } : {}) };
  }
  if (!sig.hasLegacyField) {
    if (!sig.oneLine && !(args.verifyOwnerIdentity && (sig.oneLineDecision || (configured && sig.ownerWords)))) {
      violation("owner mismatch: no owner decision line «Решение владельца: …»");
    }
    if (configured) {
      if (author !== configured) violation(`owner mismatch: author ${author} is not issueOnlyLane.ownerPrincipal ${configured}`);
      return { owner: configured, source: "config" };
    }
    return { owner: author, source: "author" };
  }
  if (!configured) violation("owner mismatch: no Owner principal line and no issueOnlyLane.ownerPrincipal");
  if (author !== configured) violation(`owner mismatch: author ${author} is not issueOnlyLane.ownerPrincipal ${configured}`);
  return { owner: configured, source: "config", ...(standingRelease ? { standingRelease } : {}) };
}

function projectFirstResult() {
  return {
    package_kind: "project-first",
    lifecycle_state_entity: "project",
    behavioral_oracle: null,
    risk_class: null,
    approval_status: "absent",
  };
}

function resolve(args) {
  const issueText = readFileOrFail(args.issue, "issue body");

  // The lane has no config switch (MONO-547): config is only validated here.
  // Owner authenticity stays upstream (--verify-owner, then --approval-verified).
  configuredOwner(args.config);

  const markerText = args.marker ? readFileOrFail(args.marker, "marker") : issueText;
  const marker = findMarkerBlock(markerText);

  // No usable marker ⇒ project-first (fail-closed). Never silently issue-only.
  if (marker === null) return projectFirstResult();

  const normalizedKeys = new Map();
  for (const key of Object.keys(marker)) normalizedKeys.set(normalizeKey(key), marker[key]);

  // The marker is not a route-record.
  for (const forbidden of FORBIDDEN_MARKER_KEYS) {
    if (normalizedKeys.has(forbidden)) {
      violation(`broken marker: forbidden route-record field "${forbidden}" (маркер ≠ route-record)`);
    }
  }

  // EXACTLY these five, no more (references/issue-only-lane.md). Any other parsed
  // field is a hard violation, so the marker can never quietly grow a sixth field
  // beyond the 5-field contract and stay silently issue-only.
  const allowedKeys = new Set(REQUIRED_MARKER_FIELDS.map(normalizeKey));
  for (const key of normalizedKeys.keys()) {
    if (!allowedKeys.has(key)) {
      violation(`broken marker: unknown field "${key}" (marker carries exactly the five contract fields)`);
    }
  }

  for (const field of REQUIRED_MARKER_FIELDS) {
    if (!normalizedKeys.has(normalizeKey(field)) || normalizedKeys.get(normalizeKey(field)) === "") {
      violation(`broken marker: missing field "${field}"`);
    }
  }

  const versionRaw = normalizedKeys.get("marker version");
  if (String(Number(versionRaw)) !== String(versionRaw) || Number(versionRaw) !== MARKER_VERSION) {
    violation(`broken marker: unsupported marker version "${versionRaw}" (expected ${MARKER_VERSION})`);
  }

  const riskClass = normalizedKeys.get("risk class");
  if (!RISK_CLASSES.includes(riskClass)) {
    violation(`broken marker: invalid risk class "${riskClass}" (expected one of ${RISK_CLASSES.join(", ")})`);
  }

  // The marker's Risk class must MATCH the Issue's authoritative review-gate
  // class — the marker records the existing class, it never re-derives or
  // downgrades it. A marker claiming a lower class than the Issue's review-gate
  // (e.g. "standard" on a deep Issue) is rejected, closing the risk-downgrade
  // bypass of the Phase-1 envelope.
  const reviewGateClasses = extractReviewGateClasses(issueText);
  const reviewGateClass = reviewGateClasses[0] ?? null;
  if (reviewGateClass === null) {
    violation("broken marker: issue body has no review-gate risk class to verify the marker against");
  }
  if (riskClass !== reviewGateClass) {
    const hint = reviewGateClasses.length > 1
      ? `; review-gate classes: ${reviewGateClasses.join(", ")}; leave exactly one class in the review-gate section`
      : "";
    violation(`broken marker: marker Risk class "${riskClass}" does not match the Issue review-gate class "${reviewGateClass}"${hint}`);
  }

  const scope = computeScope(issueText);
  // The behavioral oracle must be non-vacuous: an issue-only package proves
  // itself by its own acceptance criteria and verify steps, so the Issue must
  // carry at least one stable acceptance ID and at least one verify step. This
  // also rejects a marker whose "Acceptance IDs: ," parses to an empty list.
  if (scope.acceptanceIds.length === 0 || scope.verifySteps.length === 0) {
    violation("broken marker: issue-only requires at least one acceptance ID and one verify step");
  }
  if (scope.acceptanceDuplicate) {
    violation("broken marker: duplicate Acceptance ID declared in issue body");
  }
  // A self-contained Issue must also describe its behavior and its non-goals —
  // otherwise the lane would bypass Project/PRD/Spec with an undescribed contract.
  if (!scope.hasBehavior || !scope.hasNonGoals) {
    violation("broken marker: issue-only requires a described scope/behavior and explicit non-goals (self-contained Issue)");
  }

  const markerAcceptanceIds = parseIdList(normalizedKeys.get("acceptance ids"));
  if (new Set(markerAcceptanceIds).size !== markerAcceptanceIds.length) {
    violation("broken marker: duplicate Acceptance IDs in marker");
  }
  if (!sameIdSet(markerAcceptanceIds, scope.acceptanceIds)) {
    violation("broken marker: acceptance IDs do not match issue body");
  }

  const markerFingerprint = normalizedKeys.get("scope fingerprint");
  if (markerFingerprint !== scope.fingerprint) {
    violation(`stale marker: scope fingerprint mismatch (marker ${markerFingerprint} vs body ${scope.fingerprint})`);
  }

  // Phase-1 eligibility envelope — checked only AFTER every integrity gate above,
  // so a corrupt deep/risky marker (stale fingerprint, mismatched acceptance IDs)
  // still hard-fails rather than silently falling back. A structurally valid
  // marker recording deep/risky is not corrupt — it is out of the envelope, so it
  // resolves to the safe project-first lane. deep/risky keeps full ceremony until
  // the Phase-3 safety modules land.
  if (!LANE_ELIGIBLE_RISK.includes(riskClass)) {
    return projectFirstResult();
  }

  // Second, human-visible opt-in factor: the verified `issue-only` Linear label.
  // The marker is machine-authoritative; the label is the filterable owner-facing
  // signal. `--label` is trusted input the caller supplies after reading Linear;
  // when the label is absent or unverified, the lane fails closed to
  // project-first. Atomically writing marker+label is the create-then-approve
  // intake transaction's job (a later slice).
  const verifiedLabels = new Set(parseLabels(args.label));
  if (!verifiedLabels.has(ISSUE_ONLY_LABEL)) {
    return projectFirstResult();
  }

  // Owner start-approval must be present AND fresh AND caller-verified. The
  // marker's Approval token is self-attested text; on its own it proves nothing.
  // `--approval-verified` is the fingerprint the caller confirmed against the
  // authenticated owner comment in Linear (the create-then-approve receipt). The
  // lane activates only when the marker's recorded approval, the live scope
  // fingerprint, and the caller-verified fingerprint all agree; anything else
  // (absent, stale/superseded, or unverified) fails closed to project-first. The
  // resolver enforces freshness and provenance-agreement; owner authenticity is
  // established upstream by the create-then-approve intake transaction.
  const markerApproval = (normalizedKeys.get("approval") || "").trim().split(/\s+/)[0] || "";
  const approvalFresh =
    markerApproval === scope.fingerprint && args.approvalVerified === scope.fingerprint;
  if (!approvalFresh) {
    return projectFirstResult();
  }

  return {
    package_kind: "issue-only",
    lifecycle_state_entity: "issue",
    behavioral_oracle: {
      kind: "issue-verification",
      acceptance_ids: scope.acceptanceIds,
      verify_steps: scope.verifySteps,
    },
    risk_class: riskClass,
    approval_status: "approved-fresh",
  };
}

const args = parseArgs(process.argv.slice(2));

// MONO-548: the marker of one comment as this resolver reads it (both marker names, a standalone line outside fences
// and HTML comments, the latest block wins): {marker:false} for none, else its Approval token ("" when absent).
if (args.markerApproval) {
  const block = findMarkerBlock(readFileOrFail(path.resolve(args.markerApproval), "comment"));
  const key = block ? Object.keys(block).find((name) => normalizeKey(name) === "approval") : undefined;
  process.stdout.write(`${JSON.stringify(block ? { marker: true, approval: (block[key] ?? "").trim().split(/\s+/)[0] ?? "" } : { marker: false })}\n`);
  process.exit(0);
}

if (args.ownerPrincipal) {
  process.stdout.write(`${ownerPrincipal(args)}\n`);
  process.exit(0);
}
if (args.verifyOwner) {
  process.stdout.write(`${JSON.stringify(verifyOwner(args))}\n`);
  process.exit(0);
}
if (!args.issue) usage();

if (args.emitFingerprint) {
  const issueText = readFileOrFail(args.issue, "issue body");
  process.stdout.write(`${computeScope(issueText).fingerprint}\n`);
  process.exit(0);
}

const result = resolve(args);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(0);
