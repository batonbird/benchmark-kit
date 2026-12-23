import { createHash } from "node:crypto";
import { STANDARD_JOBS } from "./standard.mjs";
import { HARD_JOBS } from "./hard.mjs";
import { FRONTIER_JOBS } from "./frontier.mjs";
import { FRONTIER_PY_JOBS } from "./frontier-py.mjs";

export const ALL_JOBS = [...STANDARD_JOBS, ...HARD_JOBS, ...FRONTIER_JOBS, ...FRONTIER_PY_JOBS];

export function pickJobs(suite = "all", ids = null) {
  let jobs = suite === "all" ? ALL_JOBS : ALL_JOBS.filter((j) => j.tier === suite);
  if (ids) jobs = jobs.filter((j) => ids.includes(j.id));
  return jobs;
}

// Fingerprint of the exact job definitions used, so results from different kit edits are not mixed.
export function suiteHash(jobs) {
  const h = createHash("sha256");
  for (const j of jobs) h.update(JSON.stringify([j.id, j.tier, j.prompt, j.rulesText, j.files, String(j.check), String(j.hidden || "")]));
  return h.digest("hex");
}
