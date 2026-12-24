// MONO-1217: the product's project label scheme (`projectLabels`). Labels are kept by name; agents read the ID from
// Linear when they write. How a label is chosen and set: references/project-labels.md.
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Linear's own limits.
const NAME_MAX = 80;
const DESCRIPTION_MAX = 255;

function checkText(value, field, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`projectLabels: ${field} must be a nonempty string up to ${max} characters`);
}

// Returns the scheme, `false` (the owner declined one) or undefined (no section).
export function validateProjectLabelsConfig(projectLabels) {
  if (projectLabels === undefined || projectLabels === false) return projectLabels;
  if (!isPlainObject(projectLabels)) throw new Error("projectLabels: projectLabels must be an object or false");
  const { group, labels } = projectLabels;
  if (!isPlainObject(group)) throw new Error("projectLabels: projectLabels.group must be an object");
  checkText(group.name, "projectLabels.group.name", NAME_MAX);
  if (group.description !== undefined) checkText(group.description, "projectLabels.group.description", DESCRIPTION_MAX);
  if (!Array.isArray(labels) || !labels.length) throw new Error("projectLabels: projectLabels.labels must be a nonempty list");
  const seen = new Set();
  for (const [index, label] of labels.entries()) {
    const field = `projectLabels.labels[${index}]`;
    checkText(label?.name, `${field}.name`, NAME_MAX);
    checkText(label.description, `${field}.description`, DESCRIPTION_MAX);
    const key = label.name.trim().toLowerCase();
    if (seen.has(key)) throw new Error(`projectLabels: ${field}.name repeats ${JSON.stringify(label.name)}`);
    seen.add(key);
  }
  return projectLabels;
}
