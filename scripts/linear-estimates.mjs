// Linear estimate mapping (P-MONO-425 U3): T-shirt sizes by position in the product's
// configured scale (default `tshirt`); zero and extended values stay unreachable.
export const TSHIRT_SIZES = Object.freeze(["XS", "S", "M", "L", "XL"]);

export const ESTIMATE_SCALES = Object.freeze(["tshirt", "fibonacci", "exponential", "linear"]);
export const DEFAULT_ESTIMATE_SCALE = "tshirt";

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
