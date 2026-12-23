import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../bin/run.mjs";
import { validate } from "../bin/validate-submission.mjs";
import { buildScoreboard } from "../bin/scoreboard.mjs";

const KIT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "bbsafe-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const read = (f) => JSON.parse(readFileSync(f, "utf8"));

// A copy of the kit, so default file names are exercised without writing into the real results/.
const kit = join(tmp, "kit");
for (const d of ["bin", "jobs"]) cpSync(join(KIT, d), join(kit, d), { recursive: true });
cpSync(join(KIT, "package.json"), join(kit, "package.json"));
const results = join(kit, "results");
const list = () => (existsSync(results) ? readdirSync(results).sort() : []);
const fakes = join(tmp, "fakes");
mkdirSync(fakes);
const counter = join(tmp, "calls");
function fake(name, body) {
  writeFileSync(join(fakes, name), `#!/usr/bin/env node\nconst fs = require("fs");\n${body}\n`);
  chmodSync(join(fakes, name), 0o755);
}
const cli = (...args) => spawnSync(process.execPath, [join(kit, "bin", "run.mjs"), ...args], { encoding: "utf8", env: { ...process.env, PATH: `${fakes}:${process.env.PATH}` } });
const ONE = ["--jobs", "11-buried-config-rule"];
const posix = { skip: process.platform === "win32" };

test("default names carry suite, rules mode and UTC time, and never overwrite", async () => {
  const deps = { now: () => new Date("2026-12-22T01:02:03Z"), adapters: { "dry-run": async () => ({}) } };
  const { run: copied } = await import(join(kit, "bin", "run.mjs"));
  const log = console.log;
  console.log = () => {};
  try {
    await copied(["--suite", "hard", "--rules", "raw", ...ONE], deps);
    await copied(["--suite", "hard", "--rules", "raw", ...ONE], deps);
    await copied(["--suite", "standard"], deps);
  } finally { console.log = log; }
  assert.deepEqual(list(), [
    "2026-12-22-dry-run-unknown-dry-run-custom-raw-010203-2.json",
    "2026-12-22-dry-run-unknown-dry-run-custom-raw-010203.json",
    "2026-12-22-dry-run-unknown-dry-run-standard-with-rules-010203.json",
  ]);
});

test("bad flags and a taken --output stop the run before task 1", async () => {
  let calls = 0;
  const deps = { adapters: { claude: async () => { calls++; return {}; } } };
  const out = join(tmp, "taken.json");
  writeFileSync(out, "keep");
  const base = ["--provider", "claude", ...ONE];
  for (const flags of [["--plan", "claude/pro"], ["--plan", "../../escape"], ["--effort", "High"], ["--arm", "a".repeat(70)], ["--model", "grok-4"], ["--model", "me@x.com"], ["--jobs", "99-nope"], ["--output", out], ["--output", join(tmp, "x.partial.json")], ["--output", join(tmp, "x.txt")]]) {
    await assert.rejects(run([...base, ...flags], deps), undefined, flags.join(" "));
  }
  assert.equal(calls, 0);
  assert.equal(readFileSync(out, "utf8"), "keep");
});

test("Ctrl-C keeps finished tasks in a .partial.json that nothing counts", posix, () => {
  fake("codex", `fs.appendFileSync(${JSON.stringify(counter)}, "x");
if (fs.readFileSync(${JSON.stringify(counter)}, "utf8").length > 1) { process.kill(process.ppid, "SIGINT"); process.kill(process.pid, "SIGINT"); }
else console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));`);
  const out = join(tmp, "stopped.json");
  const r = cli("--provider", "codex", "--suite", "hard", "--output", out);
  const partial = join(tmp, "stopped.partial.json");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /1 finished task\(s\) are kept in .*stopped\.partial\.json/);
  assert.match(r.stderr, /stopped by SIGINT/);
  assert.equal(existsSync(out), false);
  assert.equal(read(partial).arms[0].runs.length, 1);
  const dir = mkdtempSync(join(tmp, "sb-"));
  cpSync(partial, join(dir, "a.partial.json"));
  assert.doesNotMatch(buildScoreboard(dir), /a\.partial/);
  const v = spawnSync(process.execPath, [join(kit, "bin", "validate-submission.mjs"), partial], { encoding: "utf8" });
  assert.match(v.stdout, /^REJECT/);
  assert.equal(v.status, 1);
  assert.match(cli("--finish", partial, "--quota-after", "1,1").stderr, /partial file/);
});

test("the file and the --finish command are saved and named before the wait", async () => {
  const out = join(tmp, "wait dir", "w.json");
  const lines = [];
  let atSleep;
  const log = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    await run(["--provider", "claude", "--plan", "claude-pro", "--quota-before", "1,1", "--output", out, ...ONE], {
      adapters: { claude: async () => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, apiCostUsd: 0.01, aiCredits: null }) },
      sleep: async () => { atSleep = { doc: read(out), text: lines.join("\n") }; }, isTTY: false,
    });
  } finally { console.log = log; }
  assert.equal(atSleep.doc.arms[0].quota.sessionPctAfter, null);
  assert.ok(atSleep.text.includes(out), atSleep.text);
  assert.match(atSleep.text, /run\.mjs' --finish '.*wait dir\/w\.json' --quota-after s,w/);
  assert.equal(existsSync(out.replace(".json", ".partial.json")), false);
});

test("--finish: 120 s minimum, 30 minute limit, clock skew, uncounted readings can be replaced", async () => {
  const T0 = Date.parse("2026-12-22T00:00:00Z");
  const out = join(tmp, "fin.json");
  const log = console.log;
  console.log = () => {};
  try {
    await run(["--provider", "claude", "--plan", "claude-pro", "--quota-before", "1,1", "--meter-wait-sec", "0", "--output", out, ...ONE], {
      adapters: { claude: async () => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, apiCostUsd: 0.01, aiCredits: null }) },
      now: () => new Date(T0), isTTY: true, ask: async () => "1,1", sleep: async () => {},
    });
    const finish = (sec, ...x) => run(["--finish", out, "--quota-after", "2,1", ...x], { now: () => new Date(T0 + sec * 1000) });
    await assert.rejects(finish(-5), /in the future/);
    await assert.rejects(finish(119, "--meter-wait-sec", "0"), /too early/);
    await assert.rejects(finish(1801), /too late/);
    await finish(1800, "--meter-wait-sec", "0");
    await assert.rejects(finish(1800), /already has a closing reading/);
  } finally { console.log = log; }
  assert.equal(read(out).meterWaitSec, 1800);
});

test("validator checks percent range, delta and resetCrossed", () => {
  const sample = () => read(join(KIT, "results", "2026-12-15-claude-pro-hard-haiku-high-run2.json"));
  const bad = (patch) => { const d = sample(); Object.assign(d.arms[0].quota, patch); return validate(d).join(); };
  assert.match(bad({ sessionPctBefore: 10, sessionPctAfter: 40, sessionPctDelta: 0.001 }), /PctDelta/);
  assert.match(bad({ sessionPctBefore: 10, sessionPctAfter: 500, sessionPctDelta: 490 }), /0 to 100/);
  assert.match(bad({ sessionPctBefore: 40, sessionPctAfter: 5, sessionPctDelta: -35, resetCrossed: false }), /resetCrossed/);
  assert.equal(bad({ sessionPctBefore: 40, sessionPctAfter: 5, sessionPctDelta: -35, resetCrossed: true }), "");
  assert.equal(bad({ sessionPctBefore: 0.1, sessionPctAfter: 0.3, sessionPctDelta: 0.2 }), "");
});

const PROVIDERS = {
  codex: { ok: `console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }))` },
  copilot: { ok: `fs.writeFileSync(process.argv[process.argv.indexOf("--usage-output-file") + 1], JSON.stringify({ totalNanoAiu: 1e9 }))` },
  opencode: { ok: `console.log(JSON.stringify({ type: "step_finish", part: { tokens: { input: 1, output: 1 }, cost: 0 } }))` },
  agy: { ok: `console.log(JSON.stringify({ response: "done" }))` },
};
for (const [provider, { ok }] of Object.entries(PROVIDERS)) {
  test(`${provider}: failures set runError, success does not`, posix, () => {
    const attempt = (body) => {
      fake(provider, body);
      const out = join(tmp, `${provider}-${Math.random().toString(36).slice(2)}.json`);
      const r = cli("--provider", provider, "--output", out, ...ONE);
      assert.equal(r.status, 0, r.stderr);
      return { error: read(out).arms[0].runs[0].runError, text: readFileSync(out, "utf8") };
    };
    assert.equal(attempt(ok).error, undefined);
    assert.equal(attempt(`${ok};console.error("/Users/x/secret"); process.exitCode = 1`).error, `${provider}-exit-1`);
    assert.equal(attempt(`process.kill(process.pid, "SIGKILL")`).error, `${provider}-exit-SIGKILL`);
    const none = attempt(`console.error("/Users/x/secret")`);
    assert.equal(none.error, `${provider}-no-result`);
    assert.doesNotMatch(none.text, /secret/);
  });
}

const claudeRun = (name, fakeBody, extra = []) => {
  fake("claude", fakeBody);
  const out = join(tmp, `claude-${name}.json`);
  const r = cli("--provider", "claude", "--plan", "claude-pro", "--jobs", "11-buried-config-rule,12-no-test-edits", "--output", out, ...extra);
  return { r, out, partial: out.replace(/\.json$/, ".partial.json") };
};
const says = (result, exit) => `fs.appendFileSync(${JSON.stringify(counter)}, "x"); console.log(JSON.stringify(${JSON.stringify(result)})); process.exit(${exit});`;
const zero = { input_tokens: 0, output_tokens: 0 };

test("a claude limit or login failure stops the run and keeps a partial that never validates", posix, () => {
  for (const [name, result, code] of [
    ["429", { type: "result", subtype: "success", is_error: true, api_error_status: 429, terminal_reason: "completed", result: "You've hit your session limit", usage: zero }, "claude-limit"],
    ["login", { type: "result", subtype: "success", is_error: true, result: "Not logged in \u00b7 Please run /login", usage: zero }, "claude-login"],
  ]) {
    rmSync(counter, { force: true });
    const { r, out, partial } = claudeRun(name, says(result, 1));
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`Stopped on ${code}.*1 remaining task`));
    assert.equal(readFileSync(counter, "utf8"), "x", "second task must not run");
    assert.equal(existsSync(out), false);
    const doc = read(partial);
    assert.equal(doc.complete, false);
    assert.equal(doc.arms[0].runs[0].runError, code);
    // Renamed by hand, even with the error removed, it is still refused.
    delete doc.arms[0].runs[0].runError;
    assert.match(validate(doc).join(), /complete: invalid/);
    const v = spawnSync(process.execPath, [join(KIT, "bin", "validate-submission.mjs"), partial], { encoding: "utf8" });
    assert.equal(v.status, 1);
    assert.match(v.stdout, /REJECT/);
  }
});

test("claude max turns and success are model results", posix, () => {
  for (const [name, result, exit] of [
    ["max", { type: "result", subtype: "error_max_turns", is_error: true, terminal_reason: "max_turns", errors: [], usage: { input_tokens: 5, output_tokens: 9 } }, 1],
    ["ok", { type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 5, output_tokens: 9 } }, 0],
  ]) {
    const { r, out } = claudeRun(name, says(result, exit));
    assert.equal(r.status, 0, r.stderr);
    const doc = read(out);
    assert.equal(doc.arms[0].runs.length, 2);
    assert.ok(doc.arms[0].runs.every((x) => !x.runError), name);
    assert.deepEqual(validate(doc), []);
  }
});

test("a recovered opencode error and an agy banner line do not throw away a good run", posix, () => {
  fake("opencode", `for (const e of [{ type: "error" }, { type: "step_finish", part: { tokens: { input: 3, output: 4 } } }]) console.log(JSON.stringify(e));`);
  fake("agy", `console.log("update available"); console.log(JSON.stringify({ usage: { input_tokens: 3, output_tokens: 4 } }, null, 1));`);
  for (const provider of ["opencode", "agy"]) {
    const out = join(tmp, `ok-${provider}.json`);
    assert.equal(cli("--provider", provider, ...ONE, "--output", out).status, 0);
    const [run1] = read(out).arms[0].runs;
    assert.equal(run1.runError, undefined, provider);
    assert.equal(run1.outputTokens, 4, provider);
  }
});
