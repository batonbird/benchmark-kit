import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run, parseArgs, meterWaitFor, KIT_VERSION } from "../bin/run.mjs";
import { validate, isSettledQuota } from "../bin/validate-submission.mjs";
import { buildScoreboard } from "../bin/scoreboard.mjs";

const KIT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "bbkit-test-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const T0 = Date.parse("2026-12-22T00:00:00Z");
const fakeCli = async () => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, apiCostUsd: 0.01, aiCredits: null });

let n = 0;
async function quietRun(flags, deps = {}) {
  const out = join(tmp, `r${n++}.json`);
  const calls = [];
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    await run(["--jobs", "11-buried-config-rule", "--output", out, ...flags], {
      sleep: async (s) => calls.push(["sleep", s]),
      ask: async () => { calls.push(["ask"]); return "13,40"; },
      isTTY: true, now: () => new Date(T0), adapters: { claude: fakeCli, "dry-run": fakeCli }, ...deps,
    });
  } finally { console.log = log; }
  return { out, calls, doc: read(out), text: lines.join("\n") };
}
const CLAUDE = ["--provider", "claude", "--plan", "claude-pro"];

test("flag parsing, defaults and rejection", () => {
  assert.equal(meterWaitFor(parseArgs(["--provider", "claude"])), 180);
  assert.equal(meterWaitFor(parseArgs(["--provider", "dry-run"])), 0);
  assert.equal(meterWaitFor(parseArgs(["--provider", "dry-run", "--meter-wait-sec", "30"])), 30);
  assert.equal(meterWaitFor(parseArgs(["--provider", "claude", "--meter-wait-sec", "0"])), 0);
  assert.equal(parseArgs(["--meter-wait-sec", "1500"]).meterWaitSec, 1500);
  for (const bad of ["1501", "3600", "-1", "1.5", "abc", "", "1e2"]) assert.throws(() => parseArgs(["--meter-wait-sec", bad]), /0 to 1500/, bad);
  assert.throws(() => parseArgs(["--meter-wait-sec"]));
  for (const bad of ["101", "-1", "x,1", "1,", "1,2,3"]) assert.throws(() => parseArgs(["--quota-before", bad]), /0 to 100/, bad);
});

test("--quota-after is rejected on a normal run", async () => {
  await assert.rejects(run([...CLAUDE, "--quota-before", "1,2", "--quota-after", "3,4"]), /--finish/);
});

test("waits 180 s before asking for the closing reading, and records it", async () => {
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"]);
  assert.deepEqual(r.calls, [["sleep", 180], ["ask"]]);
  assert.equal(r.doc.meterWaitSec, 180);
  assert.equal(r.doc.kitVersion, KIT_VERSION);
  assert.equal(r.doc.finishedAtUtc, new Date(T0).toISOString());
  assert.equal(r.doc.arms[0].quota.sessionPctDelta, 1);
  assert.deepEqual(validate(r.doc), []);
});

test("explicit 0 does not wait and is recorded", async () => {
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40", "--meter-wait-sec", "0"]);
  assert.deepEqual(r.calls, [["ask"]]);
  assert.equal(r.doc.meterWaitSec, 0);
  assert.equal(isSettledQuota(r.doc, r.doc.arms[0]), false);
});

test("no opening reading: no wait, no prompt, 0 recorded", async () => {
  const r = await quietRun(CLAUDE);
  assert.deepEqual(r.calls, []);
  assert.equal(r.doc.meterWaitSec, 0);
});

test("without a terminal: null closing reading, then --finish too early and ok", async () => {
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"], { isTTY: false });
  assert.deepEqual(r.calls, [["sleep", 180]]);
  assert.equal(r.doc.arms[0].quota.sessionPctAfter, null);
  assert.match(r.text, /--finish .*--quota-after s,w/);
  const finish = (sec, extra = []) => run(["--finish", r.out, "--quota-after", "13,40", ...extra], { now: () => new Date(T0 + sec * 1000) });
  await assert.rejects(finish(179), /too early/);
  await assert.rejects(finish(200, ["--meter-wait-sec", "300"]), /too early/);
  assert.equal(read(r.out).arms[0].quota.sessionPctAfter, null);
  const log = console.log;
  console.log = () => {};
  try { await finish(245.9); } finally { console.log = log; }
  const doc = read(r.out);
  assert.equal(doc.meterWaitSec, 245);
  assert.equal(doc.arms[0].quota.sessionPctDelta, 1);
  assert.deepEqual(validate(doc), []);
  await assert.rejects(finish(400), /already has a closing reading/);
});

const sample = () => read(join(KIT, "results", "2026-12-15-claude-pro-hard-haiku-high-run2.json"));
const withCost = (usd) => { const d = sample(); d.arms[0].runs[0].apiCostUsd = usd; return d; };

test("dead zero with a missing or short wait is rejected", () => {
  for (const wait of [undefined, 119]) {
    const d = sample();
    if (wait === undefined) delete d.meterWaitSec; else d.meterWaitSec = wait;
    assert.match(validate(d).join(), /meter lags.*180-second/, String(wait));
  }
});

test("settled and cheap zero is accepted", () => {
  assert.deepEqual(validate(sample()), []);
});

test("settled zero at $0.50 or more is rejected on claude-pro only", () => {
  assert.match(validate(withCost(0.6)).join(), /did not register/);
  const max = withCost(0.6);
  max.planTier = "claude-max";
  assert.deepEqual(validate(max), []);
});

test("unsettled marker and reset are accepted but not counted", () => {
  const u = sample();
  delete u.meterWaitSec;
  u.arms[0].quota.unsettledMeter = true;
  assert.deepEqual(validate(u), []);
  assert.equal(isSettledQuota(u, u.arms[0]), false);
  const reset = sample();
  reset.arms[0].quota.resetCrossed = true;
  assert.equal(isSettledQuota(reset, reset.arms[0]), false);
  assert.equal(isSettledQuota(sample(), sample().arms[0]), true);
});

test("scoreboard numbers match the settled-readings table", () => {
  // Pin the 14-15 Dec files, so later submissions do not change this test.
  const dir = mkdtempSync(join(tmp, "results-"));
  for (const f of readdirSync(join(KIT, "results")).filter((f) => /^2026-12-1[45]-.*\.json$/.test(f))) copyFileSync(join(KIT, "results", f), join(dir, f));
  const md = buildScoreboard(dir);
  const section = (title) => md.split(`## ${title}`)[1].split("\n## ")[0].split("\n").filter((l) => l.startsWith("| claude-pro")).map((l) => l.split("|").map((c) => c.trim()).slice(1, -1));
  const burn = Object.fromEntries(section("Plan burn").map((c) => [`${c[1]} ${c[2].split("-")[1]}`, [c[5], c[6], c[7]]]));
  const one = " (1 settled reading)";
  assert.deepEqual(burn, {
    "frontier-py haiku": ["2", "0.17", `0 whole points over 12 tasks, below the meter's resolution`],
    "frontier-py opus": ["2", "1.08", "0.17"],
    "frontier haiku": ["0", "n/a", "n/a"],
    "frontier opus": ["1", `0.88${one}`, `0 whole points over 8 tasks, below the meter's resolution${one}`],
    "frontier sonnet": ["0", "n/a", "n/a"],
    "hard haiku": ["1", `0 whole points over 5 tasks, below the meter's resolution${one}`, `0 whole points over 5 tasks, below the meter's resolution${one}`],
    "hard opus": ["1", `0.80${one}`, `0 whole points over 5 tasks, below the meter's resolution${one}`],
  });
  // Sonnet plan figures were withdrawn (other use of the account), so both sections show none.
  const lone = section("Unverified single").find((c) => c[1] === "frontier-py" && c[2].includes("sonnet"));
  assert.deepEqual(lone.slice(5, 8), ["0", "n/a", "n/a"]);
  const skew = Object.fromEntries(section("API price vs plan burn skew").map((c) => [`${c[1]} ${c[2].split("-")[1]}`, c[6]]));
  assert.equal(skew["frontier-py haiku"], "6.5×");
  assert.equal(skew["frontier haiku"], "n/a (needs 2 settled readings each)");
  assert.equal(skew["hard haiku"], "n/a (needs 2 settled readings each)");
  assert.match(md, /16\.2× vs claude-opus-5-5 low/);
  assert.equal(buildScoreboard(dir), md);
});

test("the prompt refuses a reading typed more than 30 minutes after the run", async () => {
  let clock = T0;
  const deps = { now: () => new Date(clock), ask: async () => { clock = T0 + 30 * 60_000 + 1000; return "13,40"; } };
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"], deps);
  assert.equal(r.doc.arms[0].quota.sessionPctAfter, null);
  assert.match(r.text, /More than 30 minutes .* Not recorded/s);
});

test("Ctrl-C or Ctrl-D at the prompt ends cleanly with the file and the finish command", async () => {
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"], { ask: async () => { throw Object.assign(new Error("x"), { name: "AbortError" }); } });
  assert.equal(r.doc.arms[0].quota.sessionPctAfter, null);
  assert.ok(r.text.includes(r.out));
  assert.match(r.text, /Stopped\. The result is saved.*--finish/s);
});

test("a reading added elsewhere wins and the stale one is not printed", async () => {
  const out = join(tmp, `r${n}.json`);
  const ask = async () => {
    const d = read(out);
    Object.assign(d.arms[0].quota, { sessionPctAfter: 19, sessionPctDelta: 7, weeklyPctAfter: 40, weeklyPctDelta: 0 });
    writeFileSync(out, JSON.stringify(d));
    return "13,40";
  };
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"], { ask });
  assert.equal(r.doc.arms[0].quota.sessionPctAfter, 19);
  assert.match(r.text, /Quota delta: session 7 pts/);
  assert.ok(!r.text.includes("session 1 pts"));
});

test("a signal after the last task leaves a complete file that --finish accepts", async () => {
  const fake = async () => { process.emit("SIGTERM", "SIGTERM"); return fakeCli(); };
  const r = await quietRun([...CLAUDE, "--quota-before", "12,40"], { adapters: { claude: fake } });
  assert.deepEqual(r.calls, []);
  assert.deepEqual(validate(r.doc), []);
  const log = console.log;
  console.log = () => {};
  try { await run(["--finish", r.out, "--quota-after", "13,40"], { now: () => new Date(T0 + 200_000) }); } finally { console.log = log; }
  assert.equal(read(r.out).arms[0].quota.sessionPctDelta, 1);
});
