// Stages rebuilt under «Mono как продукт». Add each stage here when it lands.
export const RUSSIAN_STAGES = ["initiative", "idea", "research", "discovery", "design", "tech-evaluation", "handoff", "implement", "qa", "ship", "check", "issue", "orchestrate"];

export function isRussianStage(file) {
  return RUSSIAN_STAGES.includes(/^skills\/([^/]+)\//.exec(file)?.[1]);
}
