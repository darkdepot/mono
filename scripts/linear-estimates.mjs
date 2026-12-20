// Linear estimate mapping and write/read-back protocol (P-MONO-425 U3, U5, S1).
// Maps T-shirt sizes by position in the product's configured scale (default `tshirt`),
// keeping zero and extended values unreachable, and enforces separate update + read-back
// with exact failure wording so estimate failures never block Handoff or polish delivery.
import { TSHIRT_SIZES } from "./change-size.mjs";

export const ESTIMATE_SCALES = Object.freeze(["tshirt", "fibonacci", "exponential", "linear"]);
export const DEFAULT_ESTIMATE_SCALE = "tshirt";
export const POLISH_NO_PR_LINE = "без прогноза, без PR";

export const ESTIMATE_TABLES = Object.freeze({
  tshirt: Object.freeze({ XS: 1, S: 2, M: 3, L: 5, XL: 8 }),
  fibonacci: Object.freeze({ XS: 1, S: 2, M: 3, L: 5, XL: 8 }),
  exponential: Object.freeze({ XS: 1, S: 2, M: 4, L: 8, XL: 16 }),
  linear: Object.freeze({ XS: 1, S: 2, M: 3, L: 4, XL: 5 }),
});

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateLinearEstimatesConfig(linearEstimates) {
  if (linearEstimates === undefined) return { scale: DEFAULT_ESTIMATE_SCALE };
  if (!isPlainObject(linearEstimates)) {
    throw new Error("linearEstimates: linearEstimates must be an object");
  }
  for (const key of Object.keys(linearEstimates)) {
    if (key !== "scale") throw new Error(`linearEstimates: unknown field linearEstimates.${key}`);
  }
  if (Object.hasOwn(linearEstimates, "scale") && !ESTIMATE_SCALES.includes(linearEstimates.scale)) {
    throw new Error(`linearEstimates: linearEstimates.scale must be one of: ${ESTIMATE_SCALES.join(", ")}`);
  }
  return { scale: linearEstimates.scale ?? DEFAULT_ESTIMATE_SCALE };
}

export function resolveEstimateScale(config = {}, defaults = null) {
  const validated = validateLinearEstimatesConfig(config?.linearEstimates);
  if (config?.linearEstimates && Object.hasOwn(config.linearEstimates, "scale")) return validated.scale;
  const fallback = defaults?.linearEstimates?.scale ?? DEFAULT_ESTIMATE_SCALE;
  if (!ESTIMATE_SCALES.includes(fallback)) {
    throw new Error(`linearEstimates: default scale must be one of: ${ESTIMATE_SCALES.join(", ")}`);
  }
  return fallback;
}

export function estimateForSize(size, scale = DEFAULT_ESTIMATE_SCALE) {
  if (!ESTIMATE_SCALES.includes(scale)) {
    throw new Error(`linearEstimates: unknown scale ${JSON.stringify(scale)}; expected one of: ${ESTIMATE_SCALES.join(", ")}`);
  }
  if (!TSHIRT_SIZES.includes(size)) {
    throw new Error(`linearEstimates: unknown size ${JSON.stringify(size)}; expected one of: ${TSHIRT_SIZES.join(", ")}`);
  }
  return ESTIMATE_TABLES[scale][size];
}

const isLostResponse = error => Boolean(error && (error.lostResponse === true || error.code === "LOST_RESPONSE"));
const isEmptyEstimate = value => value === null || value === undefined;

async function clearAfterMismatch({ issueId, size, scale, expected, actual, updateEstimate, readEstimate }) {
  const readLabel = isEmptyEstimate(actual) ? "пусто" : String(actual);
  try {
    await updateEstimate(issueId, null);
  } catch {
    return {
      ok: false,
      status: "mismatch-clear-failed",
      size,
      scale,
      expected,
      actual,
      cleared: false,
      summary: `оценка не подтверждена: записали ${size} (${expected}), прочитали ${readLabel}; снять не удалось`,
    };
  }
  try {
    const afterClear = await readEstimate(issueId);
    if (isEmptyEstimate(afterClear)) {
      return {
        ok: false,
        status: "mismatch-cleared",
        size,
        scale,
        expected,
        actual,
        cleared: true,
        summary: `оценка не подтверждена: записали ${size} (${expected}), прочитали ${readLabel}; оценку сняли`,
      };
    }
  } catch {
    // Read-back after clear failed: cannot confirm clearing.
  }
  return {
    ok: false,
    status: "mismatch-clear-failed",
    size,
    scale,
    expected,
    actual,
    cleared: false,
    summary: `оценка не подтверждена: записали ${size} (${expected}), прочитали ${readLabel}; снять не удалось`,
  };
}

async function clearAfterUnreadable({ issueId, size, scale, expected, updateEstimate }) {
  try {
    await updateEstimate(issueId, null);
    return {
      ok: false,
      status: "unreadable-cleared",
      size,
      scale,
      expected,
      actual: null,
      cleared: true,
      summary: "оценка не подтверждена: чтение недоступно; оценку сняли без проверки",
    };
  } catch {
    return {
      ok: false,
      status: "unreadable-clear-failed",
      size,
      scale,
      expected,
      actual: null,
      cleared: false,
      summary: "оценка не подтверждена: чтение недоступно; снять не удалось",
    };
  }
}

async function verifyAfterWrite({ issueId, size, scale, expected, updateEstimate, readEstimate }) {
  let actual;
  try {
    actual = await readEstimate(issueId);
  } catch {
    return clearAfterUnreadable({ issueId, size, scale, expected, updateEstimate });
  }
  if (actual === expected) {
    return {
      ok: true,
      status: "confirmed",
      size,
      scale,
      expected,
      actual,
      summary: `${size} (${expected})`,
    };
  }
  return clearAfterMismatch({ issueId, size, scale, expected, actual, updateEstimate, readEstimate });
}

// Writes one estimate as a separate update and verifies read-back per U5/S1.
// Never retries a rejected write; on a lost response, reads the Issue by key first and
// repeats only the update once when the estimate is still empty (never creating a duplicate Issue).
export async function applyLinearEstimate({
  issueId,
  size,
  scale = DEFAULT_ESTIMATE_SCALE,
  updateEstimate,
  readEstimate,
}) {
  if (typeof issueId !== "string" || !issueId.trim()) {
    throw new Error("linearEstimates: issueId required");
  }
  const expected = estimateForSize(size, scale);
  try {
    await updateEstimate(issueId, expected);
  } catch (error) {
    if (!isLostResponse(error)) {
      return {
        ok: false,
        status: "write-failed",
        size,
        scale,
        expected,
        actual: null,
        summary: "без оценки",
      };
    }
    let observed;
    try {
      observed = await readEstimate(issueId);
    } catch {
      return clearAfterUnreadable({ issueId, size, scale, expected, updateEstimate });
    }
    if (observed === expected) {
      return {
        ok: true,
        status: "confirmed",
        size,
        scale,
        expected,
        actual: observed,
        summary: `${size} (${expected})`,
      };
    }
    if (!isEmptyEstimate(observed)) {
      return clearAfterMismatch({ issueId, size, scale, expected, actual: observed, updateEstimate, readEstimate });
    }
    // Lost response and Issue still has no estimate: repeat only the update once.
    try {
      await updateEstimate(issueId, expected);
    } catch (retryError) {
      if (isLostResponse(retryError)) {
        return verifyAfterWrite({ issueId, size, scale, expected, updateEstimate, readEstimate });
      }
      return {
        ok: false,
        status: "write-failed",
        size,
        scale,
        expected,
        actual: null,
        summary: "без оценки",
      };
    }
  }
  return verifyAfterWrite({ issueId, size, scale, expected, updateEstimate, readEstimate });
}

// Handoff creation flow (U5): always creates the Issue WITHOUT `estimate`, reads it back,
// and only then applies `estimate` via a separate update (skipping `estimate` when `size` is null, e.g. polish).
export async function createIssueWithEstimate({
  issuePayload,
  size = null,
  scale = DEFAULT_ESTIMATE_SCALE,
  createIssue,
  getIssue,
  updateEstimate,
  readEstimate,
}) {
  if (!isPlainObject(issuePayload)) throw new Error("linearEstimates: issuePayload object required");
  const { estimate: _omitted, ...cleanPayload } = issuePayload;
  const created = await createIssue(cleanPayload);
  const issueId = created?.id ?? created?.identifier;
  if (typeof issueId !== "string" || !issueId.trim()) {
    throw new Error("linearEstimates: created issue id missing");
  }
  const issue = await getIssue(issueId);
  if (size === null || size === undefined) {
    return {
      issue,
      estimate: { ok: true, status: "omitted", size: null, scale, expected: null, actual: null, summary: null },
    };
  }
  const readFn = readEstimate ?? (async id => (await getIssue(id))?.estimate ?? null);
  const estimate = await applyLinearEstimate({ issueId, size, scale, updateEstimate, readEstimate: readFn });
  return { issue, estimate };
}

// Post-QA polish flow (U3): legacy-package polish tasks are excluded; closed without PR
// ensures the Issue has no Linear estimate (clearing any previously set value) and writes
// «без прогноза, без PR»; with PR sets estimate via the same U5/S1 rule without modifying
// the Issue body or package record.
export async function applyPolishEstimate({
  issueId,
  hasPr,
  legacyPackage = false,
  size = null,
  scale = DEFAULT_ESTIMATE_SCALE,
  updateEstimate,
  readEstimate,
}) {
  if (legacyPackage) {
    return {
      ok: true,
      status: "legacy-skipped",
      size: null,
      scale,
      expected: null,
      actual: null,
      forecast: null,
      commentLine: null,
    };
  }
  if (typeof issueId !== "string" || !issueId.trim()) {
    throw new Error("linearEstimates: issueId required");
  }
  if (!hasPr) {
    if (readEstimate) {
      let existing;
      try {
        existing = await readEstimate(issueId);
      } catch {
        if (!updateEstimate) {
          return {
            ok: false,
            status: "no-pr-unreadable-clear-failed",
            size: null,
            scale,
            expected: null,
            actual: null,
            cleared: false,
            forecast: null,
            commentLine: `${POLISH_NO_PR_LINE}; чтение недоступно, снять оценку не удалось`,
          };
        }
        try {
          await updateEstimate(issueId, null);
          return {
            ok: false,
            status: "no-pr-unreadable-cleared",
            size: null,
            scale,
            expected: null,
            actual: null,
            cleared: true,
            forecast: null,
            commentLine: `${POLISH_NO_PR_LINE}; чтение недоступно, оценку сняли без проверки`,
          };
        } catch {
          return {
            ok: false,
            status: "no-pr-unreadable-clear-failed",
            size: null,
            scale,
            expected: null,
            actual: null,
            cleared: false,
            forecast: null,
            commentLine: `${POLISH_NO_PR_LINE}; чтение недоступно, снять оценку не удалось`,
          };
        }
      }
      if (!isEmptyEstimate(existing)) {
        if (!updateEstimate) {
          return {
            ok: false,
            status: "no-pr-clear-failed",
            size: null,
            scale,
            expected: null,
            actual: existing,
            cleared: false,
            forecast: null,
            commentLine: `${POLISH_NO_PR_LINE}; оценку (${existing}) снять не удалось`,
          };
        }
        try {
          await updateEstimate(issueId, null);
          const afterClear = await readEstimate(issueId);
          if (isEmptyEstimate(afterClear)) {
            return {
              ok: true,
              status: "no-pr",
              size: null,
              scale,
              expected: null,
              actual: null,
              cleared: true,
              forecast: null,
              commentLine: POLISH_NO_PR_LINE,
            };
          }
        } catch {
          // Fall through to explicit clear-failed outcome below.
        }
        return {
          ok: false,
          status: "no-pr-clear-failed",
          size: null,
          scale,
          expected: null,
          actual: existing,
          cleared: false,
          forecast: null,
          commentLine: `${POLISH_NO_PR_LINE}; оценку (${existing}) снять не удалось`,
        };
      }
    }
    return {
      ok: true,
      status: "no-pr",
      size: null,
      scale,
      expected: null,
      actual: null,
      forecast: null,
      commentLine: POLISH_NO_PR_LINE,
    };
  }
  const result = await applyLinearEstimate({ issueId, size, scale, updateEstimate, readEstimate });
  return {
    ...result,
    forecast: result.size,
    commentLine: result.ok
      ? `Прогноз доводки: ${result.size}, оценка Linear: ${result.expected}`
      : `Прогноз доводки: ${result.size}, оценка Linear: ${result.summary}`,
  };
}
