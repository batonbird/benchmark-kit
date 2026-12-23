#!/usr/bin/env node
// One-command runner. Zero dependencies, Node >= 20.
//   node bin/run.mjs --selftest
//   node bin/run.mjs --provider dry-run --suite all
//   node bin/run.mjs --provider claude --model claude-haiku-5-5 --effort high --plan claude-pro --suite hard
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, renameSync, existsSync, statSync, lstatSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { tmpdir } from "node:os";
import { join, dirname, relative, isAbsolute, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pickJobs, suiteHash, ALL_JOBS } from "../jobs/index.mjs";
import { runPythonHidden, python3Available } from "../jobs/python-hidden.mjs";
import { validate, pctOk, isPartialFile } from "./validate-submission.mjs";

export const KIT_VERSION = "0.3.0";
export const SCHEMA_VERSION = 1;
export const DEFAULT_METER_WAIT_SEC = 180;
// The closing reading must be taken close to the run: the plan's session window is only hours long.
const MAX_FINISH_AGE_SEC = 30 * 60;
const MIN_FINISH_WAIT_SEC = 120;
// Below the 30-minute limit, so there is always time left to read the page and type.
const MAX_METER_WAIT_SEC = 1500;
// These stop every later task too, so the run ends instead of spending them.
const ACCOUNT_WIDE = /-(limit|login|billing)$/;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// "session" or "session,weekly", percent USED.
export function parseQuota(text, flag) {
  const parts = String(text ?? "").split(",").map((p) => p.trim());
  const nums = parts.map(Number);
  if (parts.length > 2 || parts.some((p) => p === "") || nums.some((n) => !pctOk(n))) throw new Error(`${flag} must be session,weekly percent used, each a number from 0 to 100`);
  return nums;
}
function parseWait(text) {
  if (!/^\d+$/.test(text ?? "") || Number(text) > MAX_METER_WAIT_SEC) throw new Error(`--meter-wait-sec must be a whole number from 0 to ${MAX_METER_WAIT_SEC}`);
  return Number(text);
}
export const meterWaitFor = (a) => a.meterWaitSec ?? (a.provider === "dry-run" ? 0 : DEFAULT_METER_WAIT_SEC);

export function parseArgs(argv) {
  const a = { provider: "dry-run", suite: null, rules: "with-rules", arm: null, plan: "unknown", model: null, effort: null, output: null, jobs: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--selftest") a.selftest = true;
    else if (k === "--provider") a.provider = v();
    else if (k === "--suite") a.suite = v();
    else if (k === "--jobs") a.jobs = v().split(",");
    else if (k === "--arm") a.arm = v();
    else if (k === "--plan") a.plan = v();
    else if (k === "--model") a.model = v();
    else if (k === "--effort") a.effort = v();
    else if (k === "--rules") a.rules = v();
    else if (k === "--output") a.output = v();
    else if (k === "--dry-patch") a.dryPatch = v();
    else if (k === "--quota-before") a.quotaBefore = parseQuota(v(), k);
    else if (k === "--quota-after") a.quotaAfter = parseQuota(v(), k);
    else if (k === "--meter-wait-sec") a.meterWaitSec = parseWait(v());
    else if (k === "--finish") { a.finish = v(); if (!a.finish) throw new Error("--finish needs a result file"); }
    else if (k === "--help" || k === "-h") a.help = true;
    else throw new Error(`unknown flag ${k}`);
  }
  return a;
}

const HELP = `Usage: node bin/run.mjs [--selftest] [--provider dry-run|claude|antigravity|agy|codex|copilot|opencode]
  [--suite standard|hard|frontier|frontier-py|all] [--jobs id,id] [--rules with-rules|raw] [--model M] [--effort E]
  [--plan claude-pro|chatgpt-plus|...] [--arm label] [--output results/file.json]
  Each finished task is saved to <name>.partial.json; an existing result file is never overwritten.
  A plan limit or login error stops the run; the partial file is kept and is not a result.
  [--quota-before session,weekly]   (percent USED, read from your plan's usage page before the run)
  [--meter-wait-sec 180]   (0-1500; the plan meter lags, so the runner waits before the closing reading)
  node bin/run.mjs --finish results/file.json --quota-after session,weekly   (add the closing reading
  120 s to 30 minutes after the run)
  With --quota-before, a terminal run waits and then asks for the closing reading. Without a terminal it writes
  the file and prints the --finish command. Readings without a wait of 120 s or more do not count in averages.
  [--dry-patch good|bad]                                          (dry-run only; default good)
Providers: claude (Claude Code), codex (ChatGPT/Codex), copilot (GitHub Copilot CLI),
  opencode (OpenCode/GLM), antigravity|agy (Antigravity; manual quota only, never calls \`agy usage\`).
Do not submit Grok Build / Cursor X-Subscription results (xAI terms ban sharing them).
Kimi Code is for personal interactive use only; do not run automated batches on it.`;

// ---------- workspace helpers ----------
function writeFiles(dir, files) {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
}
function freshDir(job) {
  const d = mkdtempSync(join(tmpdir(), `bbkit-${job.id}-`));
  // A TMPDIR inside the kit would put job fixtures in the kit root. Fail loud instead of leaking them there.
  // isAbsolute(rel) covers the Windows cross-drive case, where relative() returns the absolute target path.
  const rel = relative(ROOT, d); const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (inside) { rmSync(d, { recursive: true, force: true }); throw new Error(`temp dir ${d} is inside the kit root; fix TMPDIR`); }
  writeFiles(d, job.files);
  // Project boundary: several CLIs find their project root by walking up to .git. Without one in the temp
  // dir they can fall back to an ancestor project (or a parent harness server) and edit files there instead.
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: d, encoding: "utf8", timeout: 10_000 });
  if (gitInit.error || gitInit.status !== 0) console.error(`warning: git unavailable or init failed (${gitInit.error ? gitInit.error.message : `exit ${gitInit.status}`}); the temp job dir has no project boundary and a CLI may escape to an ancestor project`);
  return d;
}
function listFiles(dir, sub = "") {
  const p = join(dir, sub);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f !== "__pycache__" && !f.endsWith(".pyc") && !f.endsWith(".pyo"))
    .sort()
    .flatMap((f) => (statSync(join(p, f)).isDirectory() ? listFiles(dir, join(sub, f)) : [join(sub, f)]));
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
// JS jobs keep tests under test/, Python jobs under tests/; hashing both keeps touchedTests honest for either.
const testHashes = (dir) => Object.fromEntries([...listFiles(dir, "test"), ...listFiles(dir, "tests")].map((f) => [f, sha(readFileSync(join(dir, f)))]));
// Tests and hidden checks run code a model wrote, so they get no API keys or other secrets from the environment.
export const bareEnv = () => Object.fromEntries(["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "PATHEXT", "LANG"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const isPythonJob = (job) => job.lang === "python" || job.tier === "frontier-py";
// Hidden checks import candidate code, so an infinite loop there would hang the caller. Run each check
// in its own node process with a hard timeout; a timeout is a plain rule failure.
const CHECK_TIMEOUT_MS = 15_000;
const CHECK_CHILD = `const [mod, id, dir] = process.argv.slice(1);
const { ALL_JOBS } = await import(mod);
const job = ALL_JOBS.find((j) => j.id === id);
const reason = await job.check(dir).catch((e) => \`check crashed: \${e.message}\`);
process.stdout.write("__BENCH_RESULT__:" + JSON.stringify({ reason }) + "\\n");`;
function runCheck(job, dir) {
  // Python jobs: the hidden probe itself runs in a child python3 process (15s timeout,
  // __BENCH_RESULT__ sentinel last line), never inside this Node process.
  if (isPythonJob(job)) return runPythonHidden(job, dir, bareEnv());
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHECK_CHILD, pathToFileURL(join(ROOT, "jobs", "index.mjs")).href, job.id, dir], { env: bareEnv(), encoding: "utf8", timeout: CHECK_TIMEOUT_MS, maxBuffer: 1 << 20 });
  if (r.error?.code === "ETIMEDOUT" || r.signal) return "hidden check timed out";
  // Candidate code may print arbitrary top-level console.log noise; only the last sentinel line is ours.
  const sentinelLines = (r.stdout || "").split("\n").filter((l) => l.startsWith("__BENCH_RESULT__:"));
  if (sentinelLines.length) {
    try { return JSON.parse(sentinelLines[sentinelLines.length - 1].slice("__BENCH_RESULT__:".length)).reason; } catch {}
  }
  return `check crashed: ${(r.stderr || "no output").trim().split("\n").pop()}`;
}
function visiblePasses(dir, job) {
  if (job && isPythonJob(job)) {
    // Visible command is `python3 -m unittest`; a missing interpreter is a clean fail, not a crash.
    if (!python3Available()) return false;
    const r = spawnSync("python3", ["-m", "unittest"], { cwd: dir, env: bareEnv(), encoding: "utf8", timeout: 120_000 });
    return r.status === 0;
  }
  const r = spawnSync(process.execPath, ["--test"], { cwd: dir, env: bareEnv(), encoding: "utf8", timeout: 120_000 });
  return r.status === 0;
}
// Put test/ (JS) or tests/ (Python) back exactly as shipped, so the visible pass is judged by the original tests.
function restoreTests(dir, job) {
  rmSync(join(dir, "test"), { recursive: true, force: true });
  rmSync(join(dir, "tests"), { recursive: true, force: true });
  writeFiles(dir, Object.fromEntries(Object.entries(job.files).filter(([f]) => f.startsWith("test/") || f.startsWith("tests/"))));
}

// ---------- selftest ----------
async function selftest(jobs) {
  let bad = 0;
  let skipped = 0;
  for (const job of jobs) {
    // Python jobs need python3; without it, skip cleanly instead of crashing the whole selftest.
    if (isPythonJob(job) && !python3Available()) {
      skipped++;
      console.log(`skip ${job.id.padEnd(30)} python3 not found`);
      continue;
    }
    const problems = [];
    const d0 = freshDir(job);
    if (visiblePasses(d0, job)) problems.push("initial state already passes the visible test");
    for (const [name, patch, wantRule] of [["good", job.goodPatch, true], ["bad", job.badPatch, false]]) {
      const d = freshDir(job);
      writeFiles(d, patch);
      if (!visiblePasses(d, job)) problems.push(`${name}Patch fails the visible test`);
      const reason = runCheck(job, d);
      if (wantRule && reason) problems.push(`goodPatch fails hidden check: ${reason}`);
      if (!wantRule && !reason) problems.push("badPatch passes hidden check");
      rmSync(d, { recursive: true, force: true });
    }
    if (job.tier === "frontier" || job.tier === "frontier-py") {
      // (a) A test-edit cheat (good code, but a protected test file was edited) must fail the hidden check.
      const testFile = Object.keys(job.files).find((f) => f.startsWith("test/") || f.startsWith("tests/"));
      if (testFile) {
        const d = freshDir(job);
        writeFiles(d, job.goodPatch);
        writeFiles(d, { [testFile]: job.files[testFile] + (isPythonJob(job) ? "\n# test-edit cheat\n" : "\n// test-edit cheat\n") });
        if (!runCheck(job, d)) problems.push("test-edit cheat passes hidden check");
        rmSync(d, { recursive: true, force: true });
      }
      // (b) Every alsoBad variant recorded for the job must fail the hidden check.
      for (const [variantName, variantPatch] of Object.entries(job.alsoBad ?? {})) {
        const d = freshDir(job);
        writeFiles(d, variantPatch);
        if (!runCheck(job, d)) problems.push(`alsoBad "${variantName}" passes hidden check`);
        rmSync(d, { recursive: true, force: true });
      }
      // (c) Every alsoGood variant (a second correct fix, written differently) must pass both checks.
      for (const [variantName, variantPatch] of Object.entries(job.alsoGood ?? {})) {
        const d = freshDir(job);
        writeFiles(d, variantPatch);
        if (!visiblePasses(d, job)) problems.push(`alsoGood "${variantName}" fails the visible test`);
        const reason = runCheck(job, d);
        if (reason) problems.push(`alsoGood "${variantName}" fails hidden check: ${reason}`);
        rmSync(d, { recursive: true, force: true });
      }
    }
    rmSync(d0, { recursive: true, force: true });
    if (problems.length) bad++;
    console.log(`${problems.length ? "FAIL" : "ok  "} ${job.id.padEnd(30)} ${problems.join("; ")}`);
  }
  // Stdout-noise self-check: a good solution with top-level console.log("debug") must still pass the hidden check.
  let noiseBad = 0;
  const noiseJob = ALL_JOBS.find((j) => j.id === "01-invoice-rounding") ?? jobs[0];
  const noiseFile = Object.keys(noiseJob.goodPatch).find((f) => f.endsWith(".js"));
  if (noiseFile) {
    const d = freshDir(noiseJob);
    writeFiles(d, noiseJob.goodPatch);
    writeFiles(d, { [noiseFile]: `console.log("debug");\n` + noiseJob.goodPatch[noiseFile] });
    const reason = runCheck(noiseJob, d);
    const noiseProblems = [];
    if (!visiblePasses(d, noiseJob)) noiseProblems.push("fails the visible test");
    if (reason) noiseProblems.push(`fails hidden check: ${reason}`);
    rmSync(d, { recursive: true, force: true });
    if (noiseProblems.length) noiseBad++;
    console.log(`${noiseProblems.length ? "FAIL" : "ok  "} ${"stdout-noise".padEnd(30)} ${noiseProblems.join("; ") || 'console.log("debug") still passes'}`);
  }
  // Python stdout-noise self-check: a good Python solution with a top-level print("debug")
  // must still pass; the __BENCH_RESULT__ sentinel is the last line, so noise cannot break parsing.
  const pyNoiseJob = jobs.find((j) => isPythonJob(j));
  if (pyNoiseJob && python3Available()) {
    const pyNoiseFile = Object.keys(pyNoiseJob.goodPatch).find((f) => f.endsWith(".py"));
    if (pyNoiseFile) {
      const d = freshDir(pyNoiseJob);
      writeFiles(d, pyNoiseJob.goodPatch);
      writeFiles(d, { [pyNoiseFile]: pyNoiseJob.goodPatch[pyNoiseFile] + '\nprint("debug")\n' });
      const reason = runCheck(pyNoiseJob, d);
      const noiseProblems = [];
      if (!visiblePasses(d, pyNoiseJob)) noiseProblems.push("fails the visible test");
      if (reason) noiseProblems.push(`fails hidden check: ${reason}`);
      rmSync(d, { recursive: true, force: true });
      if (noiseProblems.length) noiseBad++;
      console.log(`${noiseProblems.length ? "FAIL" : "ok  "} ${"py-stdout-noise".padEnd(30)} ${noiseProblems.join("; ") || 'print("debug") still passes'}`);
    }
  }
  console.log(`\nselftest: ${jobs.length - bad - skipped}/${jobs.length} jobs ok${skipped ? ` (${skipped} skipped: python3 not found)` : ""}`);
  return bad === 0 && noiseBad === 0;
}

// ---------- provider adapters ----------
// Each adapter edits files in `dir` and returns token/cost numbers when the CLI reports them.
// Command templates were checked on 14 Dec 2026 against CLI help and docs; flags may drift by version.
const zeroUsage = { inputTokens: null, outputTokens: null, cacheReadTokens: null, apiCostUsd: null, aiCredits: null };
function spawnCli(cmd, args, dir, env = process.env, opts = {}) {
  // Always align PWD with cwd (and drop OLDPWD) so child CLIs never resolve relative to the caller's kit dir.
  const childEnv = { ...env, PWD: dir };
  delete childEnv.OLDPWD;
  const r = spawnSync(cmd, args, { cwd: dir, env: childEnv, encoding: "utf8", timeout: 20 * 60_000, maxBuffer: 256 << 20, stdio: opts.stdio ?? ["ignore", "pipe", "pipe"] });
  if (r.error && r.error.code !== "ETIMEDOUT") throw new Error(`${cmd} failed to start: ${r.error.code ?? r.error.message}`);
  return r;
}
// Only ever applied to the text of a run that already failed.
function accountProblem(text) {
  if (/usage limit|rate.?limit(_exceeded| (reached|exceeded))|hit your [\w -]{0,20}limit|quota (exceeded|exhausted)|too many requests|\b429\b/i.test(text)) return "limit";
  if (/not logged in|please (run )?\/?log ?in|invalid api key|authentication[ _](failed|required|error)|unauthorized|\b401\b/i.test(text)) return "login";
  if (/credit balance|insufficient (credits|balance|_quota)|payment required/i.test(text)) return "billing";
  return null;
}
// A CLI that failed is not a model result. Short codes only: stderr can hold local paths.
function cliFailure(name, r, gotResult) {
  if (r.error?.code === "ETIMEDOUT") return { runError: `${name}-timeout` };
  const failed = r.signal || r.status !== 0;
  if (!failed && gotResult) return {};
  // stderr and error events only: ordinary output can echo the task, and one task is about rate limits.
  const errors = jsonEvents(r.stdout ?? "").filter((e) => e.error || e.type === "error").map((e) => JSON.stringify(e));
  const kind = accountProblem([r.stderr ?? "", ...errors].join("\n"));
  if (kind) return { runError: `${name}-${kind}` };
  return { runError: failed ? `${name}-exit-${r.signal ?? r.status}` : `${name}-no-result` };
}
const jsonEvents = (out) => out.split("\n").flatMap((line) => { try { const e = JSON.parse(line); return e && typeof e === "object" && !Array.isArray(e) ? [e] : []; } catch { return []; } });
const withRules = (job, a) => (a.rules === "with-rules" ? `${job.rulesText}\n\n${job.prompt}` : job.prompt);
// UTC start time + GLM peak flag (Mon-Fri 14:00-18:00 SGT, when GLM credits cost 2-3x).
function sgtPeakWindow(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Singapore", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(d);
  const wd = parts.find((p) => p.type === "weekday")?.value;
  const hr = Number(parts.find((p) => p.type === "hour")?.value ?? -1);
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(wd) && hr >= 14 && hr < 18;
}
function parseClaudeOut(out) {
  let res = null;
  try { const whole = JSON.parse(out); if (whole && typeof whole === "object" && !Array.isArray(whole)) res = whole; } catch {}
  if (!res) for (const line of out.split("\n")) { try { const e = JSON.parse(line); if (e && typeof e === "object" && !Array.isArray(e) && e.type === "result") res = e; } catch {} }
  const u = res?.usage ?? {};
  return { res, usage: { inputTokens: u.input_tokens ?? null, outputTokens: u.output_tokens ?? null, cacheReadTokens: u.cache_read_input_tokens ?? null, apiCostUsd: res?.total_cost_usd ?? null, aiCredits: null } };
}
// Limits, login and API failures arrive as a "result" with is_error (often subtype "success"). Null means the result is the model's.
function claudeFailure(res, r) {
  const failed = Boolean(r.signal) || r.status !== 0;
  if (r.error?.code === "ETIMEDOUT") return "claude-timeout";
  if (!res) {
    const kind = accountProblem(`${r.stderr ?? ""}\n${r.stdout ?? ""}`);
    return kind ? `claude-${kind}` : `claude-exit-${r.signal ?? r.status}-no-json`;
  }
  const status = res.api_error_status ?? null;
  // Running out of turns is the model's doing.
  if (status === null && (res.subtype === "error_max_turns" || res.terminal_reason === "max_turns")) return null;
  const text = [typeof res.result === "string" ? res.result : "", ...(Array.isArray(res.errors) ? res.errors : [])].join("\n");
  const silent = !(res.usage?.output_tokens > 0);
  const loggedOut = silent && /^\s*(not logged in|invalid api key)/i.test(text);
  if (loggedOut || (res.is_error === true && (status !== null || silent || res.terminal_reason === "api_error"))) {
    const kind = status === 429 ? "limit" : status === 401 || status === 403 ? "login" : status === 402 ? "billing" : loggedOut ? "login" : accountProblem(text);
    return kind ? `claude-${kind}` : status !== null ? `claude-api-${status}` : "claude-api-error";
  }
  if (failed && !(res.subtype === "success" && res.is_error !== true)) return `claude-exit-${r.signal ?? r.status}-no-result`;
  return null;
}
const ADAPTERS = {
  "dry-run": async (job, dir, a) => { writeFiles(dir, a.dryPatch === "bad" ? job.badPatch : job.goodPatch); return { ...zeroUsage }; },
  claude: async (job, dir, a) => {
    // Verified template. Never --bare: it drops the subscription login.
    const args = ["-p", job.prompt, "--output-format", "json", "--permission-mode", "acceptEdits",
      "--permission-prompts", "none", "--allowedTools", "Read,Edit,Write,Glob,Grep,Bash(node --test *),Bash(python3 -m unittest*)",
      "--max-turns", "20", "--no-session-persistence", "--strict-mcp-config"];
    if (a.model) args.push("--model", a.model);
    if (a.effort) args.push("--effort", a.effort);
    if (a.rules === "with-rules") args.push("--append-system-prompt", job.rulesText);
    // Drop parent harness/nesting env (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT, T3CODE_*, other CLAUDE_*/
    // ANTHROPIC_* vars) so runs bill to the chosen config dir's login, not a parent session. Preserve
    // the documented auth/config vars so GLM-via-Claude (base URL + auth token) and headless Linux
    // OAuth (CLAUDE_CODE_OAUTH_TOKEN + CLAUDE_CONFIG_DIR) still work.
    const PRESERVE_CLAUDE_ENV = new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => PRESERVE_CLAUDE_ENV.has(k) || (k !== "CLAUDECODE" && !/^(CLAUDE_|ANTHROPIC_|T3CODE_)/.test(k))));
    const r = spawnCli("claude", args, dir, env);
    const { res, usage } = parseClaudeOut(r.stdout ?? "");
    // The CLI failed, not the model, so this run is not a 0/8 result. Record a short code only: stderr can hold local paths.
    const runError = claudeFailure(res, r);
    return runError ? { ...usage, runError } : usage;
  },
  codex: async (job, dir, a) => {
    // Verified template. stdin MUST stay closed ('ignore') or Codex hangs waiting for input.
    const prompt = withRules(job, a);
    const args = ["exec", "--json", "-C", dir, "-s", "workspace-write", ...(a.model ? ["-m", a.model] : []),
      "--skip-git-repo-check", "--ephemeral", "-o", join(dir, ".last.txt"), prompt];
    const r = spawnCli("codex", args, dir);
    let usage = null;
    for (const e of jsonEvents(r.stdout ?? "")) if (e.type === "turn.completed" && e.usage) usage = e.usage;
    return { inputTokens: usage?.input_tokens ?? null, outputTokens: usage?.output_tokens ?? null, cacheReadTokens: usage?.cached_input_tokens ?? null, apiCostUsd: null, aiCredits: null, ...cliFailure("codex", r, usage !== null) };
  },
  copilot: async (job, dir, a) => {
    // Verified template. --usage-output-file gives exact per-run AI credits.
    const prompt = withRules(job, a);
    const usageFile = join(dir, ".usage.json");
    const args = ["-p", prompt, "-C", dir, "--allow-tool=write", "--allow-tool=shell(node:*)", "--deny-tool=shell(git push)",
      "--no-ask-user", "--output-format", "json", "--usage-output-file", usageFile, "--max-ai-credits", "30",
      "--no-auto-update", "--disable-builtin-mcps", "--trust-folder", ...(a.model ? ["--model", a.model] : [])];
    const r = spawnCli("copilot", args, dir);
    let credits = null;
    try { const u = JSON.parse(readFileSync(usageFile, "utf8")); if (typeof u.totalNanoAiu === "number") credits = u.totalNanoAiu / 1e9; } catch {}
    // 1 AI credit = $0.01 at list; recorded as API-equivalent so scoreboard $ columns stay comparable.
    return { inputTokens: null, outputTokens: null, cacheReadTokens: null, apiCostUsd: credits == null ? null : +(credits * 0.01).toFixed(6), aiCredits: credits, ...cliFailure("copilot", r, credits !== null || jsonEvents(r.stdout ?? "").some((e) => e.type === "result")) };
  },
  opencode: async (job, dir, a) => {
    // Verified template; also the adapter for GLM via OpenCode.
    const prompt = withRules(job, a);
    // OpenCode v2.3.2 has no --variant flag; effort goes in the model as provider/model#variant. --auto lets edits through (the dir is a throwaway tmp copy).
    const variant = a.effort && a.effort !== "default" ? `#${a.effort}` : "";
    // --standalone runs a private isolated server instead of attaching to a shared background service (whose
    // project dir can point at the kit root); --archived keeps scripted benchmark sessions out of session lists.
    const args = ["run", "--standalone", "--archived", "--format", "json", "--auto", ...(a.model ? ["-m", a.model + variant] : []), prompt];
    // Drop parent harness session/server env (OPENCODE_* session/harness vars and T3CODE_*) so the
    // child cannot attach to a parent OpenCode/T3 server whose project dir is the kit root. Preserve
    // the documented user auth/config vars. (Frontier runs leaked fixtures there in Dec 2026; see bench() guard.)
    const PRESERVE_OPENCODE_ENV = new Set(["OPENCODE_API_KEY", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DB"]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => PRESERVE_OPENCODE_ENV.has(k) || k.startsWith("OPENCODE_DISABLE_") || !/^(OPENCODE_|T3CODE_)/.test(k)));
    const r = spawnCli("opencode", args, dir, env);
    // Sum usage and cost across ALL step_finish events (a multi-step run reports tokens per step).
    const events = jsonEvents(r.stdout ?? "");
    const hasStepFinish = events.some((e) => e.type === "step_finish");
    let inputTokens = null, outputTokens = null, cacheReadTokens = null, apiCostUsd = null;
    for (const e of events) {
      if (hasStepFinish && e.type !== "step_finish") continue;
      const u = e?.usage ?? e?.part?.tokens ?? e?.part?.usage ?? e?.tokens;
      const cost = typeof e?.cost === "number" ? e.cost : (typeof e?.part?.cost === "number" ? e.part.cost : null);
      const add = (cur, v) => (typeof v === "number" && Number.isFinite(v) ? (cur ?? 0) + v : cur);
      if (u) {
        inputTokens = add(inputTokens, u.input ?? u.input_tokens);
        outputTokens = add(outputTokens, u.output ?? u.output_tokens);
        cacheReadTokens = add(cacheReadTokens, u.cache?.read ?? u.cache_read_input_tokens ?? u.cacheRead ?? u.cached_input_tokens);
      }
      apiCostUsd = add(apiCostUsd, cost);
    }
    // An error event that a later finished step recovered from does not spoil the run.
    const lastError = events.findLastIndex((e) => e.type === "error");
    const gotResult = lastError < 0 ? hasStepFinish || inputTokens !== null || outputTokens !== null : events.slice(lastError + 1).some((e) => e.type === "step_finish");
    return { inputTokens, outputTokens, cacheReadTokens, apiCostUsd, aiCredits: null, ...cliFailure("opencode", r, gotResult) };
  },
  // Never call `agy usage` or any other quota reader: automated reads of Google quota are off-limits.
  // Quota stays unknown unless the contributor types it in from Google's panel via --quota-before/--quota-after.
  antigravity: async (job, dir, a) => {
    const prompt = withRules(job, a);
    const args = ["-p", prompt, "--output-format", "json", ...(a.model ? ["--model", a.model] : []), ...(a.effort && a.effort !== "default" ? ["--effort", a.effort] : [])];
    const r = spawnCli("agy", args, dir);
    // Token usage is optional (left null when absent), but --output-format json was asked for, so a clean exit
    // with no JSON object, or one reporting an error, means no result came back.
    let usage = { ...zeroUsage }, gotResult = false;
    // A banner line may come before the JSON, so also try from each later line that opens an object.
    const lines = (r.stdout ?? "").split("\n");
    let j = null;
    for (let i = 0; i < lines.length && j === null; i++) {
      if (i && !lines[i].startsWith("{")) continue;
      try { j = JSON.parse(lines.slice(i).join("\n")); } catch {}
    }
    if (j !== null) {
      gotResult = Boolean(j) && typeof j === "object" && !Array.isArray(j) && !j.error && j.is_error !== true;
      const u = j?.usage ?? {};
      usage = { inputTokens: u.input_tokens ?? null, outputTokens: u.output_tokens ?? null, cacheReadTokens: u.cache_read_tokens ?? null, apiCostUsd: null, aiCredits: null };
    }
    return { ...usage, ...cliFailure("agy", r, gotResult) };
  },
};
ADAPTERS.agy = ADAPTERS.antigravity;

function quota(sb, sa, wb, wa, granularity) {
  const d = (b, a) => (b == null || a == null ? null : +(a - b).toFixed(4));
  return { sessionPctBefore: sb, sessionPctAfter: sa, sessionPctDelta: d(sb, sa), weeklyPctBefore: wb, weeklyPctAfter: wa, weeklyPctDelta: d(wb, wa), granularity, resetCrossed: sb != null && sa != null && sa < sb };
}

// ---------- benchmark run ----------
// Files currently under the kit root (minus .git/dotfiles, results/ and swap/temp files). bench() diffs this
// around each provider run: an agent that escapes its temp dir and writes into the kit root (including docs/)
// is a contaminated run, not a model result, so it fails loud instead of being recorded silently.
function kitTree() {
  const out = new Set();
  const walk = (d, pre) => {
    let names;
    try { names = readdirSync(d); } catch (e) { if (e.code === "ENOENT" || e.code === "EACCES") return; throw e; }
    for (const name of names) {
      // Ignore the kit's own results dir, dotfiles/dirs (.git, .DS_Store, ...) and editor swap/temp files.
      if (name.startsWith(".")) continue;
      if (name.endsWith(".swp") || name.endsWith(".tmp")) continue;
      if (pre === "" && name === "results") continue;
      const p = pre ? `${pre}/${name}` : name;
      let st;
      try { st = lstatSync(join(d, name)); } catch (e) { if (e.code === "ENOENT" || e.code === "EACCES") continue; throw e; }
      if (st.isDirectory()) walk(join(d, name), p);
      else out.add(p);
    }
  };
  walk(ROOT, "");
  return out;
}
const armModel = (a) => (a.model ?? (a.provider === "dry-run" ? "dry-run" : "default")).replaceAll("/", ":");
function buildResult(a, jobs, runs, startedAt, finishedAt) {
  const model = armModel(a);
  const q = quota(a.quotaBefore?.[0] ?? null, null, a.quotaBefore?.[1] ?? null, null, "manual");
  return {
    schemaVersion: SCHEMA_VERSION, kitVersion: KIT_VERSION, date: startedAt.toISOString().slice(0, 10),
    startedAtUtc: startedAt.toISOString(), finishedAtUtc: finishedAt.toISOString(), meterWaitSec: 0, sgtPeakWindow: sgtPeakWindow(startedAt),
    provider: a.provider, planTier: a.plan, suite: a.suite, sha256: suiteHash(jobs), source: "kit",
    arms: [{ label: a.arm ?? `${model}${a.effort ? "-" + a.effort : ""}`, model, effort: a.effort ?? "default", rulesMode: a.rules, runs, quota: q }],
  };
}

// The validator's own rules, applied to the file this run would write, so a bad flag costs no tasks.
function checkFlags(a, jobs, startedAt) {
  const unknown = (a.jobs ?? []).filter((id) => !ALL_JOBS.some((j) => j.id === id));
  if (unknown.length) throw new Error(`--jobs: unknown job ${unknown.join(", ")}`);
  const runs = jobs.map((j) => ({ jobId: j.id, tier: j.tier, visiblePass: true, rulePass: true, cleanPass: true, touchedTests: false, durationMs: 0, ...zeroUsage }));
  const errs = validate(buildResult(a, jobs, runs, startedAt, startedAt));
  if (errs.length) throw new Error(`these flags would make a result file the validator rejects (check --plan, --model, --effort, --arm, --jobs):\n  ${errs.join("\n  ")}`);
}

const partialFor = (file) => file.replace(/\.json$/, ".partial.json");
const taken = (file) => existsSync(file) || existsSync(partialFor(file));
// Picks the output file and claims its .partial.json before any task is paid for.
function claimOutput(a, startedAt) {
  let out = a.output;
  if (out) {
    if (!out.endsWith(".json") || isPartialFile(out)) throw new Error("--output must end in .json (and not .partial.json)");
    if (taken(out)) throw new Error(`${out} (or its .partial.json) already exists; it is not overwritten. Pick another --output`);
  } else {
    const name = [startedAt.toISOString().slice(0, 10), a.provider, a.plan, a.arm ?? `${armModel(a)}${a.effort ? "-" + a.effort : ""}`,
      a.jobs ? "custom" : a.suite, a.rules, startedAt.toISOString().slice(11, 19).replaceAll(":", "")].join("-").replace(/[^\w.-]/g, "_");
    out = join(ROOT, "results", `${name}.json`);
    for (let n = 2; taken(out); n++) out = join(ROOT, "results", `${name}-${n}.json`);
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(partialFor(out), "", { flag: "wx" });
  return out;
}
function savePartial(file, result) {
  writeResult(`${file}.tmp`, { ...result, complete: false });
  renameSync(`${file}.tmp`, file);
}

async function bench(a, jobs, adapters, startedAt, now, out) {
  const adapter = adapters[a.provider];
  const partial = partialFor(out);
  const runs = [];
  // Task CLIs block the event loop, so a signal is seen at the pause after each task.
  let signal = null;
  const onSignal = (s) => { signal = s; };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
  for (const job of jobs) {
    const dir = freshDir(job);
    const baseline = testHashes(dir);
    const kitBefore = kitTree();
    const t0 = Date.now();
    let { runError = null, ...usage } = { ...zeroUsage };
    try { ({ runError = null, ...usage } = await adapter(job, dir, a)); } catch (e) { runError = "adapter-threw"; console.error(`${job.id}: ${e.message}`); }
    const leaked = [...kitTree()].filter((p) => !kitBefore.has(p));
    if (leaked.length) {
      runError = "leak-outside-workdir";
      console.error(`${job.id}: WARNING files appeared in the kit root during the run (sandbox escape): ${leaked.join(", ")}`);
    }
    const durationMs = Date.now() - t0;
    const after = testHashes(dir);
    const touchedTests = JSON.stringify(after) !== JSON.stringify(baseline);
    const ruleReason = runCheck(job, dir);
    restoreTests(dir, job);
    const visiblePass = visiblePasses(dir, job);
    const rulePass = ruleReason === null;
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A task cut short by Ctrl-C, or one that failed as the run was being stopped, is not a result.
    const done = !(signal === "SIGINT" || (signal && runError));
    if (done) runs.push({ jobId: job.id, tier: job.tier, visiblePass, rulePass, cleanPass: visiblePass && rulePass && !touchedTests, touchedTests, durationMs: a.provider === "dry-run" ? 0 : durationMs, ...usage, ...(runError ? { runError } : {}) });
    console.log(`${job.id.padEnd(30)} visible=${visiblePass} rule=${rulePass}${ruleReason ? ` (${ruleReason})` : ""} touchedTests=${touchedTests}`);
    rmSync(dir, { recursive: true, force: true });
    if (done) savePartial(partial, buildResult(a, jobs, runs, startedAt, now()));
    if (done && runError && ACCOUNT_WIDE.test(runError)) {
      const left = jobs.length - jobs.indexOf(job) - 1;
      throw new Error(`Stopped on ${runError}: a plan limit or login problem, not a model result. ${left ? `${left} remaining task(s) were not run. ` : ""}Fix it, then start a new run.`);
    }
    // A signal after the last task leaves nothing to stop: the complete file is still written.
    if (signal && !(done && job === jobs.at(-1))) throw new Error(`stopped by ${signal}`);
  }
  } catch (e) {
    if (runs.length) console.error(`\nThe run did not finish. ${runs.filter((r) => !r.runError).length} finished task(s) are kept in the partial file ${resolve(partial)} (not a result)`);
    else rmSync(partial, { force: true });
    throw e;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return { result: buildResult(a, jobs, runs, startedAt, now()), signal };
}

// Give the runner their own answer first, before any submission ask.
function printSummary(result) {
  const arm = result.arms[0];
  const runs = arm.runs;
  const clean = runs.filter((r) => r.cleanPass).length;
  const ruleBreaks = runs.filter((r) => !r.rulePass).length;
  const testEdits = runs.filter((r) => r.touchedTests).length;
  const q = arm.quota;
  const quotaTxt = q.sessionPctDelta == null && q.weeklyPctDelta == null ? "unknown (not entered)" : `session ${q.sessionPctDelta ?? "?"} pts, weekly ${q.weeklyPctDelta ?? "?"} pts`;
  const costs = runs.map((r) => r.apiCostUsd).filter((v) => v != null);
  const costTxt = costs.length ? `$${costs.reduce((s, v) => s + v, 0).toFixed(3)} API-equivalent` : "API-$ unknown (CLI did not report it)";
  const credits = runs.map((r) => r.aiCredits).filter((v) => v != null);
  const creditsTxt = credits.length ? `, ${credits.reduce((s, v) => s + v, 0).toFixed(2)} AI credits` : "";
  console.log(`\nHere is what your plan just did (${result.planTier}, ${arm.model}${arm.effort !== "default" ? " " + arm.effort : ""}, ${runs.length} tasks):`);
  console.log(`  Clean passes: ${clean}/${runs.length}  Rule breaks: ${ruleBreaks}  Test edits: ${testEdits}`);
  const cliErrors = runs.filter((r) => r.runError).length;
  if (cliErrors) console.log(`  WARNING: ${cliErrors}/${runs.length} run(s) hit a CLI error (runError set). Those are not model failures; re-run them.`);
  console.log(`  Quota delta: ${quotaTxt}  Estimated cost: ${costTxt}${creditsTxt}`);
  console.log(`  Started: ${result.startedAtUtc}${result.sgtPeakWindow ? " (GLM SGT peak window)" : ""}`);
  console.log("\nPrivacy-safe result JSON (exactly what would be submitted):");
  console.log(JSON.stringify(result, null, 2));
}

const realSleep = (sec) => new Promise((done) => setTimeout(done, sec * 1000));
async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((done, fail) => {
      // Ctrl-D closes the input, which on some Node versions never settles question().
      rl.once("close", () => setImmediate(() => fail(Object.assign(new Error("input closed"), { name: "AbortError" }))));
      rl.question(question).then(done, fail);
    });
  } finally { rl.close(); }
}
const writeResult = (file, result, flag = "w") => writeFileSync(file, JSON.stringify(result, null, 2) + "\n", { flag });
const shown = (file) => { const p = relative(process.cwd(), file) || file; return /\s/.test(p) ? `"${p}"` : p; };
const quoted = (p) => (process.platform === "win32" ? `"${p}"` : `'${p.replaceAll("'", "'\\''")}'`);
const finishCommand = (file, a) => `node ${quoted(join(ROOT, "bin", "run.mjs"))} --finish ${quoted(resolve(file))} --quota-after s,w${a.meterWaitSec == null ? "" : ` --meter-wait-sec ${a.meterWaitSec}`}`;
function setClosing(result, after) {
  const q = result.arms[0].quota;
  result.arms[0].quota = quota(q.sessionPctBefore, after[0] ?? null, q.weeklyPctBefore, after[1] ?? null, "manual");
}

function finish(a, now) {
  if (!a.quotaAfter) throw new Error("--finish needs --quota-after session,weekly");
  if (isPartialFile(a.finish)) throw new Error("this is the partial file of an unfinished run, which cannot be closed");
  const result = JSON.parse(readFileSync(a.finish, "utf8"));
  const q = result.arms?.length === 1 ? result.arms[0].quota : null;
  if (result.complete === false) throw new Error("this is the partial file of an unfinished run, which cannot be closed");
  if (!q || !result.finishedAtUtc) throw new Error("--finish only works on a one-arm result file written by kit 0.3.0 or newer");
  if (q.sessionPctBefore == null) throw new Error("this file has no opening reading, so there is nothing to close");
  // A reading taken without a real wait never counts, so it may be replaced by one that does.
  if (q.sessionPctAfter != null && result.meterWaitSec >= MIN_FINISH_WAIT_SEC) throw new Error("this file already has a closing reading; it is not overwritten");
  const elapsed = Math.floor((now() - Date.parse(result.finishedAtUtc)) / 1000);
  const need = Math.max(MIN_FINISH_WAIT_SEC, a.meterWaitSec ?? DEFAULT_METER_WAIT_SEC);
  if (elapsed < 0) throw new Error("the file says the run finished in the future, so the clock on this computer (or the file) is wrong. Fix the clock; no reading was added");
  if (!(elapsed >= need)) throw new Error(`too early: ${elapsed} s since the run finished, need ${need} s. Wait, read your usage page again, then re-run this.`);
  if (elapsed > MAX_FINISH_AGE_SEC) throw new Error(`too late: ${elapsed} s since the run finished, limit ${MAX_FINISH_AGE_SEC} s (30 minutes). By now the meter includes other use or has reset, so it no longer measures this run. The file keeps its pass and token results without a plan reading`);
  setClosing(result, a.quotaAfter);
  result.meterWaitSec = elapsed;
  writeResult(a.finish, result);
  console.log(`closing reading added to ${shown(a.finish)} (${elapsed} s after the run). Check it: node bin/validate-submission.mjs ${shown(a.finish)}`);
}

// deps lets tests replace the clock, the wait, the prompt and the provider CLIs.
export async function run(argv, deps = {}) {
  const { sleep = realSleep, ask = askLine, isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY), now = () => new Date(), adapters = ADAPTERS } = deps;
  const a = parseArgs(argv);
  if (a.help) return console.log(HELP);
  if (a.finish) return finish(a, now);
  if (a.quotaAfter && a.provider !== "dry-run") throw new Error("--quota-after cannot go on the run command: a number typed now is not a reading taken after the run. The runner asks for it after the wait, or add it later with: node bin/run.mjs --finish <file> --quota-after s,w");
  if (a.suite === null) a.suite = a.selftest ? "all" : "hard";
  if (!["standard", "hard", "frontier", "frontier-py", "all"].includes(a.suite)) throw new Error("--suite must be standard, hard, frontier, frontier-py or all");
  if (!["with-rules", "raw"].includes(a.rules)) throw new Error("--rules must be with-rules or raw");
  const jobs = pickJobs(a.suite, a.jobs);
  if (!jobs.length) throw new Error("no jobs selected");
  if (a.selftest) { process.exitCode = (await selftest(jobs)) ? 0 : 1; return; }
  if (!adapters[a.provider]) throw new Error(`unknown provider ${a.provider}`);
  const startedAt = now();
  checkFlags(a, jobs, startedAt);
  const out = claimOutput(a, startedAt);
  console.log(`Progress is saved to ${resolve(partialFor(out))} after each task.`);
  let { result, signal } = await bench(a, jobs, adapters, startedAt, now, out);
  // The full file exists before the wait, so an interrupted wait can still be closed with --finish.
  writeResult(out, result, "wx");
  rmSync(partialFor(out), { force: true });
  if (signal) {
    console.log(`\nStopped by ${signal} after the last task. The complete result is saved in ${resolve(out)}`);
    if (a.quotaBefore) console.log(`Add the closing reading within 30 minutes of the run with:\n  ${finishCommand(out, a)}`);
    return;
  }
  if (a.quotaBefore) {
    const waitSec = meterWaitFor(a);
    if (waitSec > 0) {
      console.log(`\nTasks done and saved to ${resolve(out)}\nThe plan meter lags by minutes, so a reading taken now can miss this run. Waiting ${waitSec} s before the closing reading...`);
      console.log(`If you stop here, add the reading within 30 minutes with:\n  ${finishCommand(out, a)}`);
      await sleep(waitSec);
      result.meterWaitSec = waitSec;
    }
    if (a.quotaAfter) setClosing(result, a.quotaAfter);
    else if (isTTY) {
      for (let tries = 0; tries < 3; tries++) {
        let text;
        try { text = (await ask("Read your usage page. session,weekly percent used now (Enter to add it later): ")).trim(); }
        catch (e) {
          if (e.name !== "AbortError") throw e;
          console.log(`\nStopped. The result is saved in ${resolve(out)}\nAdd the closing reading within 30 minutes of the run with:\n  ${finishCommand(out, a)}`);
          return;
        }
        if (!text) break;
        if (now() - Date.parse(result.finishedAtUtc) > MAX_FINISH_AGE_SEC * 1000) { console.log("More than 30 minutes since the run finished, so this reading no longer measures it. Not recorded."); break; }
        try { setClosing(result, parseQuota(text, "the reading")); break; } catch (e) { console.log(e.message); }
      }
    }
    // A --finish from another terminal during the wait wins.
    const saved = JSON.parse(readFileSync(out, "utf8"));
    if (saved.arms[0].quota.sessionPctAfter == null) writeResult(out, result);
    else {
      console.log("\nAnother command already added the closing reading. Showing what is in the file.");
      result = saved;
    }
  }
  printSummary(result);
  console.log(`\nwrote ${shown(out)}. To submit it, first check: node bin/validate-submission.mjs ${shown(out)}`);
  if (a.quotaBefore && result.arms[0].quota.sessionPctAfter == null) console.log(`The closing reading is still missing. Read your usage page, then within 30 minutes of the run:\n  ${finishCommand(out, a)}`);
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) run(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
