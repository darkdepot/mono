import fs from "node:fs";
import path from "node:path";
import { reviewSessionsDirectory } from "./review-rounds.mjs";

const oneLine = error => String(error?.message ?? error).replace(/\s+/g, " ").trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };

export function removeReviewSessions(target) {
  const result = { removed: 0, failed: [] };
  const { evidenceRoot, pinsFile } = target ?? {};
  if (typeof evidenceRoot !== "string" || !path.isAbsolute(evidenceRoot)) return result;
  if (typeof pinsFile !== "string" || !path.isAbsolute(pinsFile)) return result;
  const rootDir = reviewSessionsDirectory(evidenceRoot);
  let rootStat;
  try { rootStat = fs.lstatSync(rootDir, { throwIfNoEntry: false }); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error?.code)) result.failed.push(`${rootDir}: ${oneLine(error)}`);
    return result;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return result;
  let names;
  try { names = fs.readdirSync(rootDir).sort(); }
  catch (error) {
    if (error?.code !== "ENOENT") result.failed.push(`${rootDir}: ${oneLine(error)}`);
    return result;
  }
  for (const name of names) {
    const dir = path.join(rootDir, name);
    const dirStat = safeLstat(dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const sessionsFile = path.join(dir, "sessions.json");
    const fileStat = safeLstat(sessionsFile);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(sessionsFile, "utf8")); }
    catch { continue; }
    if (data?.pinsFile !== pinsFile) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      result.removed += 1;
    } catch (error) {
      result.failed.push(`${name}: ${oneLine(error)}`);
    }
  }
  return result;
}
