// Linear estimate scale validation (P-MONO-425 U3): default `tshirt`.
export const ESTIMATE_SCALES = Object.freeze(["tshirt", "fibonacci", "exponential", "linear"]);
export const DEFAULT_ESTIMATE_SCALE = "tshirt";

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
