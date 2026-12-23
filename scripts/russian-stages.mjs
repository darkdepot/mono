// All pack skills are written in Russian under «Mono как продукт».
export const RUSSIAN_STAGES = [
  "initiative",
  "idea",
  "research",
  "discovery",
  "design",
  "tech-evaluation",
  "handoff",
  "issue",
  "delivery",
  "implementation",
  "ship",
  "qa",
  "deploy",
  "orchestrator",
  "review",
];

export function isRussianStage(file) {
  return RUSSIAN_STAGES.includes(/^skills\/([^/]+)\//.exec(file)?.[1]);
}
