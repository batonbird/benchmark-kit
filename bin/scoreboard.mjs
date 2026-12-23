#!/usr/bin/env node
// Builds SCOREBOARD.md from results/*.json. Dry-run files and files that fail validation are skipped.
// Output depends only on the result files (no clock), so the same inputs give the same bytes.
import { readFileSync, readdirSync, writeFileSync, realpathSync, lstatSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validate, isSettledQuota, isPartialFile } from "./validate-submission.mjs";
import { ALL_JOBS, pickJobs, suiteHash } from "../jobs/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
function measured(g) {
  const dates = [...g.dates].sort();
  const [a, b] = [dates[0], dates.at(-1)];
  const range = a === b ? day(a) : a.slice(0, 7) === b.slice(0, 7) ? `${Number(a.slice(8))}-${day(b)}` : `${day(a)} to ${day(b)}`;
  return /^claude-.*-5-5$/.test(g.model) ? `${range}, Claude 5.5 (older generation)` : range;
}
// Kit 0.1.0 fingerprints did not cover the `hidden` field; the tasks they describe are unchanged.
const OLD_HASHES = ["9cdf38671f880c4009c378f24e84bbdb20d48973350d658206e1162ce3d2036f", "5573918886707975137a693e279f6d172c6eb3ecf37ef9342185d31d6cce3207"];
const OLD = { standard: OLD_HASHES[0], hard: OLD_HASHES[1] };
function isOfficial(doc) {
  const jobs = doc.suite === "all" ? ALL_JOBS : pickJobs(doc.suite);
  return (doc.sha256 === suiteHash(jobs) || doc.sha256 === OLD[doc.suite]) && doc.arms.every((a) => a.runs.length === jobs.length && jobs.every((j) => a.runs.some((r) => r.jobId === j.id)));
}
const link = (f) => `[${f}](results/${f})`;
const sum = (xs) => xs.reduce((s, x) => s + (x ?? 0), 0);
const fx = (n, d = 2) => (n == null || !Number.isFinite(n) ? "n/a" : n.toFixed(d));
const per = (x, n) => (x == null || !n ? null : x / n);
const passed = (r) => r.visiblePass && r.rulePass;

export function buildScoreboard(dir = join(ROOT, "results")) {
  const groups = new Map();
  const skipped = [], unofficial = [], repeated = [], shared = [], seen = new Set(), unsettled = [], noReading = [], allFiles = [];
  for (const f of readdirSync(dir).filter((f) => /^[\w.-]+\.json$/.test(f) && !isPartialFile(f)).sort()) {
    let doc = null;
    try { if (lstatSync(join(dir, f)).isFile()) doc = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch {}
    if (!doc || validate(doc).length) { skipped.push(f); continue; }
    if (doc.provider === "dry-run") continue;
    if (!isOfficial(doc)) { unofficial.push(f); continue; }
    const runs = doc.arms.map((a) => JSON.stringify([...a.runs].sort((x, y) => x.jobId.localeCompare(y.jobId))));
    if (runs.some((r) => seen.has(r))) { repeated.push(f); continue; }
    runs.forEach((r) => seen.add(r));
    allFiles.push(f);
    for (const arm of doc.arms) {
      const key = [doc.provider, doc.planTier, arm.model, arm.effort, arm.rulesMode, doc.suite].join("|");
      const g = groups.get(key) ?? { provider: doc.provider, plan: doc.planTier, model: arm.model, effort: arm.effort, rules: arm.rulesMode, suite: doc.suite, runs: [], settled: [], settledFiles: new Set(), files: new Set(), dates: new Set() };
      g.runs.push(...arm.runs); g.files.add(f); g.dates.add(doc.date);
      if (isSettledQuota(doc, arm)) { g.settled.push(arm); g.settledFiles.add(f); }
      else {
        const list = arm.quota.sessionPctDelta == null ? noReading : arm.quota.otherUse ? shared : unsettled;
        if (!list.includes(f)) list.push(f);
      }
      groups.set(key, g);
    }
  }

  const rows = [...groups.values()].map((g) => {
    const n = g.runs.length;
    // Plan percentages use settled arms only, divided by the tasks in those same arms.
    const sRuns = g.settled.flatMap((a) => a.runs);
    // A weekly meter that went down was reset during the run, so it is not a usage figure.
    const weekly = g.settled.filter((a) => a.quota.weeklyPctDelta != null && a.quota.weeklyPctDelta >= 0);
    const wRuns = weekly.flatMap((a) => a.runs);
    const sess = g.settled.length ? sum(g.settled.map((a) => a.quota.sessionPctDelta)) : null;
    const week = weekly.length ? sum(weekly.map((a) => a.quota.weeklyPctDelta)) : null;
    const cost = g.runs.every((r) => r.apiCostUsd != null) ? sum(g.runs.map((r) => r.apiCostUsd)) : null;
    const sCost = sRuns.every((r) => r.apiCostUsd != null) ? sum(sRuns.map((r) => r.apiCostUsd)) : null;
    const out = g.runs.every((r) => r.outputTokens != null) ? sum(g.runs.map((r) => r.outputTokens)) / n : null;
    return { ...g, n, sess, week, cost, sCost, out, sN: sRuns.length, sPassing: sRuns.filter(passed).length, wN: wRuns.length, wPassing: wRuns.filter(passed).length,
      passing: g.runs.filter(passed).length,
      visible: g.runs.filter((r) => r.visiblePass).length, rule: g.runs.filter((r) => r.rulePass).length,
      clean: g.runs.filter((r) => r.cleanPass).length, touched: g.runs.filter((r) => r.touchedTests).length };
  }).sort((a, b) => a.plan.localeCompare(b.plan) || a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort) || a.suite.localeCompare(b.suite));

  // Groups backed by a single submission file are unverified, shown apart and never ranked or skewed.
  const replicated = rows.filter((r) => r.files.size >= 2);
  const unverified = rows.filter((r) => r.files.size < 2);
  const planLabel = (r) => (r.files.size < 2 ? `${r.plan} (unverified, n=${r.files.size})` : r.plan);
  const raw = (r) => [...r.files].map((f, i) => `[${i + 1}](results/${f})`).join(" ");
  const one = (r, text) => (text === "n/a" || r.settledFiles.size !== 1 ? text : `${text} (1 settled reading)`);
  const sessCell = (r, x, n, unit = "tasks") => {
    const v = per(x, n);
    return one(r, v === 0 ? `0 whole points over ${n} ${unit}, below the meter's resolution` : fx(v));
  };

  const passHead = "| Plan | Provider | Model | Effort | Rules | Suite | Measured (UTC date) | Runs | Visible | Rule | Both | Clean (no test edits) | Touched tests | Raw |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n";
  const passRow = (r) => `| ${planLabel(r)} | ${r.provider} | ${r.model} | ${r.effort} | ${r.rules} | ${r.suite} | ${measured(r)} | ${r.n} | ${r.visible} | ${r.rule} | ${r.passing} | ${r.clean} | ${r.touched} | ${raw(r)} |\n`;
  const burnHead = "| Plan | Suite | Model | Effort | Measured (UTC date) | Settled readings | Session % / task | Weekly % / task | Session % / passing task | Weekly % / passing task | Avg output tokens | Avg API-$ / task | API-$ / passing task | API-$ per session point | Raw |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n";
  const burnRow = (r) => `| ${planLabel(r)} | ${r.suite} | ${r.model} | ${r.effort} | ${measured(r)} | ${r.settledFiles.size} | ${sessCell(r, r.sess, r.sN)} | ${sessCell(r, r.week, r.wN)} | ${sessCell(r, r.sess, r.sPassing, "passing tasks")} | ${sessCell(r, r.week, r.wPassing, "passing tasks")} | ${r.out == null ? "n/a" : Math.round(r.out).toLocaleString("en-US")} | ${fx(per(r.cost, r.n), 3)} | ${fx(per(r.cost, r.passing), 3)} | ${one(r, fx(per(r.sCost, r.sess), 3))} | ${raw(r)} |\n`;

  let md = "# Scoreboard\n\nGenerated by `node bin/scoreboard.mjs` from `results/*.json`. Do not edit by hand.\n\n";
  md += "**Claude rows are Claude 5.5, an older model generation, measured 14-15 Dec 2026.** Claude 5.6 runs are planned after Anthropic's temporary 2x Holiday limits end on 4 Jan 2027, 00:00 UTC. No Claude 5.6 percentages exist.\n\n";
  md += "**Replicated means n=2 or more submissions, all from 1 contributor so far.** Nobody else has confirmed these numbers yet.\n\n";
  md += `## Pass rates (replicated, >= 2 submissions)\n\n${passHead}`;
  for (const r of replicated) md += passRow(r);
  md += `\n## Plan burn vs API price (replicated, >= 2 submissions)\n\nSession and weekly columns use settled readings only (see Notes). Token and API-$ columns use every valid file.\n\n${burnHead}`;
  for (const r of replicated) md += burnRow(r);
  md += "\n## Unverified single submissions (< 2 submissions, not ranked)\n\n";
  md += unverified.length ? `One submission is not a measurement, however many runs it holds. These rows are kept visible but separated until a second submission confirms them.\n\n${passHead}${unverified.map(passRow).join("")}\nPlan burn for the same rows, from settled readings only:\n\n${burnHead}${unverified.map(burnRow).join("")}` : "None yet.\n";

  // Skew: compare only within one plan and suite; suites have different task counts.
  md += "\n## API price vs plan burn skew\n\nWithin one plan and suite, how many times cheaper each arm is than that suite's most expensive replicated arm (by API-$ per task). The session column is given only when both arms have 2 or more settled readings.\n\n| Plan | Suite | Model | Effort | Measured (UTC date) | Cheaper in API-$ | Cheaper in session % |\n|---|---|---|---|---|---|---|\n";
  const priced = replicated.filter((r) => per(r.cost, r.n) > 0);
  for (const plan of new Set(priced.map((r) => r.plan))) {
    for (const suite of new Set(priced.filter((r) => r.plan === plan).map((r) => r.suite))) {
      const pr = priced.filter((r) => r.plan === plan && r.suite === suite);
      const top = pr.reduce((m, r) => (per(r.cost, r.n) > per(m.cost, m.n) ? r : m), pr[0]);
      for (const r of pr) {
        const api = `${fx(per(top.cost, top.n) / per(r.cost, r.n), 1)}× vs ${top.model} ${top.effort}`;
        const sess = r.settledFiles.size < 2 || top.settledFiles.size < 2 ? "n/a (needs 2 settled readings each)"
          : r === top ? "1.0×" : r.sess && top.sess ? `${fx(per(top.sess, top.sN) / per(r.sess, r.sN), 1)}×` : "n/a (0 points)";
        md += `| ${plan} | ${suite} | ${r.model} | ${r.effort} | ${measured(r)} | ${api} | ${sess} |\n`;
      }
    }
  }

  md += "\n## Notes\n\n";
  md += "- Exclusion rule: the plan meter lags by minutes, so a session or weekly reading counts only if it was taken at least 120 seconds after the run, the session did not reset, and it is not marked `unsettledMeter` or `otherUse`. This drops every unsettled reading, not only the zeros, because dropping only zeros would push the averages up. Pass rates, tokens and API-$ from those files still count.\n";
  md += `- Excluded from plan percentages (reading without a settle wait): ${unsettled.map(link).join(", ") || "none"}\n`;
  if (shared.length) md += `- Excluded from plan percentages (other work was running on the same account, so the meter was not measuring this run alone): ${shared.map(link).join(", ")}\n`;
  if (noReading.length) md += `- No plan reading at all: ${noReading.map(link).join(", ")}\n`;
  md += "- Dates in the tables are UTC dates. The 14-15 Dec result file names use the same UTC dates. Exact start times were removed from those files for privacy.\n";
  md += "- Claude Pro reports whole percent, so small arms are rounded heavily. A 0 means below one point, not free. Each reading can be off by almost one point, so the 6.5x frontier-py session gap (2 vs 13 points over two readings each) could be as low as 2.7x from rounding alone.\n";
  md += "- The account was in everyday use between runs, and nothing in these files can prove it was idle during one. The Dec 2026 runs were made on normal limits, before the 2x Holiday offer started on 21 Dec 2026.\n";
  md += "- Claude 5.6 runs are planned after Anthropic's temporary 2x Holiday limits end on 4 Jan 2027, 00:00 UTC. No Claude 5.6 percentages exist.\n";
  md += "- \"Both\" means the original visible tests and the rule check both passed. Each Hard, Frontier and Frontier-Py task has a rule the visible tests don't check, and every published run was given that rule in its instructions. \"Clean\" also requires that no file under `test/` (or `tests/` for the Python `frontier-py` suite) was edited.\n";
  md += "- Groups backed by fewer than 2 submission files are marked `(unverified, n=1)` (n counts files, not runs) and kept out of the replicated tables and skew table above.\n";
  md += "- Rows from `source: \"imported\"` files were measured before this kit existed, with the same standard job definitions.\n";
  md += "- On Frontier and Frontier-Py, Muse Ember 1.1 Free run 1 (3/8 and 2/6 clean) was discarded after we fixed a bug in our OpenCode sandbox. Those two files are not published, so runs 2 and 3 are shown. Hard had no discarded run.\n";
  if (unofficial.length) md += `- Left out (not the full official task set): ${unofficial.map(link).join(", ")}\n`;
  if (repeated.length) md += `- Left out (same runs as another file): ${repeated.map(link).join(", ")}\n`;
  if (skipped.length) md += `- Skipped (failed validation): ${skipped.map(link).join(", ")}\n`;
  md += `- Files: ${allFiles.map(link).join(", ")}\n`;
  return md;
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
  const md = buildScoreboard();
  writeFileSync(join(ROOT, "SCOREBOARD.md"), md);
  console.log(md);
}
