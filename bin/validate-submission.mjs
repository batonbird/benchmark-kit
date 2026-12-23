#!/usr/bin/env node
// Rejects result files that carry anything beyond the anonymous schema: extra fields, paths,
// long free text (prompts, diffs, code), or strings that look like secrets.
//   node bin/validate-submission.mjs results/my-run.json [more.json ...]
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ALL_JOBS } from "../jobs/index.mjs";

const SHORT = /^[\w.:+\-\[\]]{1,64}$/;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v) => v === null || isNum(v);
const countOrNull = (v) => v === null || (isNum(v) && v >= 0);
const JOB_TIER = new Map(ALL_JOBS.map((j) => [j.id, j.tier]));
const T = {
  str: (v) => typeof v === "string" && SHORT.test(v),
  bool: (v) => typeof v === "boolean",
  num: isNum,
  numOrNull,
  date: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v),
  utc: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v),
  hex64: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
};
const enumOf = (...xs) => (v) => xs.includes(v);

const TOP = {
  schemaVersion: (v) => v === 1, kitVersion: T.str, date: T.date, provider: enumOf("dry-run", "claude", "antigravity", "agy", "codex", "copilot", "opencode"), planTier: T.str,
  suite: enumOf("standard", "hard", "frontier", "frontier-py", "all"), sha256: T.hex64, source: enumOf("kit", "imported"), arms: "arms",
  startedAtUtc: T.utc, finishedAtUtc: T.utc, sgtPeakWindow: T.bool,
  meterWaitSec: (v) => Number.isInteger(v) && v >= 0 && v <= 604800,
  // The runner writes complete: false into partial files, so a renamed one is still refused.
  complete: (v) => v === true,
};
const OPTIONAL_TOP = new Set(["startedAtUtc", "sgtPeakWindow", "finishedAtUtc", "meterWaitSec", "complete"]);
// xAI terms ban sharing Grok Build benchmark results with third parties; never accept them here.
// Normalize (lowercase, strip non-alphanumerics) then substring-match, so separator/digit tricks
// like grok_build, grok.build, grok:build, my_grok-build, grokbuild2, cursor_x_subscription,
// xai-grok-cli, Cursor-Pro and supergrok-heavy are all caught.
const normalizeStr = (str) => str.toLowerCase().replace(/[^a-z0-9]/g, "");
const BANNED_TOKENS = ["grokbuild", "xsubscription", "cursor", "supergrok", "grok"];
const isBannedString = (v) => {
  const n = normalizeStr(v);
  return BANNED_TOKENS.some((t) => n.includes(t));
};
const FORBIDDEN_VALUE = new Set(["__proto__", "constructor", "prototype"]);
function scanBanned(v, errs, path = "$") {
  if (typeof v === "string") {
    if (isBannedString(v)) errs.push(`${path}: rejected: Grok Build / Cursor X-Subscription results may not be shared (xAI terms ban sharing benchmark results)`);
    else if (FORBIDDEN_VALUE.has(v.trim().toLowerCase())) errs.push(`${path}: rejected: forbidden prototype-pollution probe value`);
  } else if (Array.isArray(v)) v.forEach((x, i) => scanBanned(x, errs, `${path}[${i}]`));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => {
    if (isBannedString(k)) errs.push(`${path}.${k}: rejected: Grok Build / Cursor X-Subscription results may not be shared (xAI terms ban sharing benchmark results)`);
    scanBanned(x, errs, `${path}.${k}`);
  });
}
export const pctOk = (v) => isNum(v) && v >= 0 && v <= 100;
export const isPartialFile = (f) => /\.partial\.json$/.test(f);

const ARM = { label: T.str, model: T.str, effort: (v) => typeof v === "string" && /^[a-z0-9-]{1,24}$/.test(v), rulesMode: enumOf("with-rules", "raw"), runs: "runs", quota: "quota" };
// Set by the runner when the CLI failed without a result. Such a run is not model data: re-run it.
const RUN_ERROR_OK = (v) => typeof v === "string" && SHORT.test(v);
const RUN = {
  jobId: (v) => JOB_TIER.has(v), tier: enumOf("standard", "hard", "frontier", "frontier-py"),
  visiblePass: T.bool, rulePass: T.bool, cleanPass: T.bool, touchedTests: T.bool, durationMs: countOrNull,
  inputTokens: countOrNull, outputTokens: countOrNull, cacheReadTokens: countOrNull, apiCostUsd: countOrNull, aiCredits: countOrNull,
  runError: RUN_ERROR_OK,
};
const OPTIONAL_RUN = new Set(["aiCredits", "runError"]);
const QUOTA = {
  sessionPctBefore: T.numOrNull, sessionPctAfter: T.numOrNull, sessionPctDelta: T.numOrNull,
  weeklyPctBefore: T.numOrNull, weeklyPctAfter: T.numOrNull, weeklyPctDelta: T.numOrNull,
  granularity: enumOf("float", "integer", "manual"), resetCrossed: T.bool, unsettledMeter: T.bool,
  // Other work on the same account may have moved the meter, so the reading is not this run's alone.
  otherUse: T.bool,
};
const OPTIONAL_QUOTA = new Set(["unsettledMeter", "otherUse"]);

// Readings are percent used, so each is 0-100 and each delta is after minus before.
function quotaProblems(q) {
  const errs = [];
  for (const k of ["session", "weekly"]) {
    const b = q[`${k}PctBefore`], a = q[`${k}PctAfter`], d = q[`${k}PctDelta`];
    for (const [name, x] of [[`${k}PctBefore`, b], [`${k}PctAfter`, a]]) if (isNum(x) && !pctOk(x)) errs.push(`${name}: must be from 0 to 100`);
    if (isNum(b) && isNum(a) ? !isNum(d) || Math.abs(d - (a - b)) > 0.001 : isNum(d)) errs.push(`${k}PctDelta: must be ${k}PctAfter minus ${k}PctBefore (null if either is missing)`);
  }
  if (isNum(q.sessionPctBefore) && isNum(q.sessionPctAfter) && q.sessionPctAfter < q.sessionPctBefore && q.resetCrossed === false)
    errs.push("resetCrossed: must be true when sessionPctAfter is lower than sessionPctBefore");
  return errs;
}

// The plan meter lags by minutes, so only a reading taken after a real wait counts in plan-percentage averages.
const MIN_SETTLE_SEC = 120;
export function isSettledQuota(doc, arm) {
  const q = arm?.quota;
  return Boolean(q) && q.unsettledMeter !== true && q.otherUse !== true && doc.meterWaitSec >= MIN_SETTLE_SEC && q.resetCrossed !== true && q.sessionPctDelta != null;
}
function deadZero(doc, arm) {
  const q = arm?.quota;
  if (!q || q.sessionPctDelta !== 0 || !Array.isArray(arm.runs)) return null;
  const cost = arm.runs.reduce((s, r) => s + (r?.apiCostUsd ?? 0), 0);
  const tokens = arm.runs.some((r) => (r?.inputTokens ?? 0) + (r?.outputTokens ?? 0) + (r?.cacheReadTokens ?? 0) > 0);
  const metered = ["claude", "codex"].includes(doc.provider) && !/(^|[-_.:])(api|free)($|[-_.:])/i.test(doc.planTier ?? "");
  if (metered && (cost > 0.05 || tokens) && !(doc.meterWaitSec >= MIN_SETTLE_SEC) && q.unsettledMeter !== true)
    return "the run used tokens but the session meter shows 0 points and there was no settle wait. The meter lags by minutes: re-run with the default 180-second wait";
  // Claude Pro only: our settled Pro runs show about $0.06 to $0.19 per point, so $0.50 cannot read as zero.
  // Bigger plans have far bigger points, where a real zero at that spend is possible.
  if (doc.planTier === "claude-pro" && cost >= 0.5 && isSettledQuota(doc, arm))
    return `the run cost $${cost.toFixed(2)} at API prices but the settled session meter shows 0 points on Claude Pro, so the meter did not register. Check the usage page and account, then re-run`;
  return null;
}

// Belt and braces: even short, schema-valid strings must not look like a path or a credential.
const LEAKS = [
  [/[\\/]/, "path separator"],
  [/^~|^[A-Za-z]:/, "path-like value"],
  [/(?<![A-Za-z])(sk|pk|rk)-[A-Za-z0-9_-]{8,}|ghp_|gho_|github_pat_|xox[abp]-|AKIA[0-9A-Z]{8}|AIza[0-9A-Za-z_-]{10}/, "looks like a secret"],
  [/[A-Za-z0-9+_]{32,}/, "long opaque token"],
  [/@[\w-]+\.[a-z]{2,}/i, "email address"],
];

export function validate(doc) {
  const errs = [];
  // Reject prototype-pollution keys anywhere, and banned Grok Build submissions, before schema checks.
  (function scanKeys(v) {
    if (Array.isArray(v)) return v.forEach(scanKeys);
    if (v && typeof v === "object") for (const k of Object.keys(v)) { if (k === "__proto__" || k === "constructor" || k === "prototype") errs.push(`$*: forbidden key ${k}`); scanKeys(v[k]); }
  })(doc);
  scanBanned(doc, errs);
  const obj = (o, spec, where, optional = new Set()) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return errs.push(`${where}: must be an object`);
    for (const k of Object.keys(o)) if (!Object.hasOwn(spec, k)) errs.push(`${where}.${k}: unexpected field`);
    for (const [k, rule] of Object.entries(spec)) {
      if (!Object.hasOwn(o, k)) { if (!optional.has(k)) errs.push(`${where}.${k}: missing`); continue; }
      if (typeof rule === "function" && !rule(o[k])) errs.push(`${where}.${k}: invalid value`);
      if (typeof o[k] === "string" && where + "." + k !== "$.sha256" && where + "." + k !== "$.startedAtUtc" && where + "." + k !== "$.finishedAtUtc") for (const [re, why] of LEAKS) if (re.test(o[k])) errs.push(`${where}.${k}: ${why}`);
    }
  };
  obj(doc, TOP, "$", OPTIONAL_TOP);
  if (!Array.isArray(doc?.arms) || doc.arms.length < 1 || doc.arms.length > 20) errs.push("$.arms: must be an array of 1-20 arms");
  else doc.arms.forEach((arm, i) => {
    const w = `$.arms[${i}]`;
    obj(arm, ARM, w);
    if (!Array.isArray(arm?.runs) || arm.runs.length < 1 || arm.runs.length > 200) errs.push(`${w}.runs: must be an array of 1-200 runs`);
    else arm.runs.forEach((r, j) => {
      obj(r, RUN, `${w}.runs[${j}]`, OPTIONAL_RUN);
      if (r?.cleanPass !== (r?.visiblePass === true && r?.rulePass === true && r?.touchedTests === false)) errs.push(`${w}.runs[${j}].cleanPass: does not match visiblePass, rulePass and touchedTests`);
      if (JOB_TIER.has(r?.jobId) && r.tier !== JOB_TIER.get(r.jobId)) errs.push(`${w}.runs[${j}].tier: wrong for this job`);
      if (arm.runs.findIndex((x) => x?.jobId === r?.jobId) !== j) errs.push(`${w}.runs[${j}].jobId: listed twice in one arm`);
      if (r?.runError) errs.push(`${w}.runs[${j}]: CLI error (${r.runError}), not a model result; re-run this task`);
    });
    obj(arm?.quota, QUOTA, `${w}.quota`, OPTIONAL_QUOTA);
    if (arm?.quota && typeof arm.quota === "object") for (const why of quotaProblems(arm.quota)) errs.push(`${w}.quota.${why}`);
    const dead = deadZero(doc, arm);
    if (dead) errs.push(`${w}.quota: ${dead}`);
  });
  return errs;
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
  const files = process.argv.slice(2);
  if (!files.length) { console.error("usage: node bin/validate-submission.mjs <result.json> [...]"); process.exit(2); }
  let failed = 0;
  for (const f of files) {
    if (isPartialFile(f)) { failed++; console.log(`REJECT ${f}\n  unfinished run (partial file), not a result`); continue; }
    let errs, doc;
    try { doc = JSON.parse(readFileSync(f, "utf8")); errs = validate(doc); } catch (e) { errs = [`not valid JSON: ${e.message}`]; }
    if (errs.length) { failed++; console.log(`REJECT ${f}\n  ${errs.slice(0, 20).join("\n  ")}`); continue; }
    console.log(`ok     ${f}`);
    if (doc.arms.some((arm) => arm.quota.resetCrossed === true && arm.quota.sessionPctAfter >= arm.quota.sessionPctBefore))
      console.log("       warning: resetCrossed is true although the closing reading is not lower than the opening one");
    if (doc.arms.some((arm) => arm.quota.sessionPctDelta != null && !isSettledQuota(doc, arm)))
      console.log("       note: this plan reading had no settle wait (or crossed a reset), so it will not count towards plan-percentage averages");
  }
  process.exit(failed ? 1 : 0);
}
