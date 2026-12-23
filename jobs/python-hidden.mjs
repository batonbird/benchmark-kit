// Shared Python hidden-check runner for the frontier-py tier. Zero dependencies beyond
// Node stdlib (spawning) and Python 3 stdlib (the harness below, ported from the
// original lib/util.py guard + probe prelude). The harness runs in a fresh `python3 -I -B` child
// with a 15s timeout, receives {files, editable, probe} as JSON on stdin, and prints
// exactly one "__BENCH_RESULT__:{...}" sentinel as its last line. Candidate stdout noise
// before that line is ignored by taking the last sentinel line, so prints in candidate
// code never break JSON parsing.
import { spawnSync } from "node:child_process";

export const PY_CHECK_TIMEOUT_MS = 15_000;

let cachedAvailable = null;
export function python3Available() {
  if (cachedAvailable === null) {
    const r = spawnSync("python3", ["--version"], { encoding: "utf8" });
    cachedAvailable = !r.error && r.status === 0;
  }
  return cachedAvailable;
}

const PY_HARNESS = String.raw`
import sys, os, json, re
sys.dont_write_bytecode = True
FORBIDDEN_NEW_NAMES = {"sitecustomize.py", "usercustomize.py", "conftest.py",
                       "pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml"}
IGNORED_DIRS = {"__pycache__", ".pytest_cache", ".mypy_cache", ".git"}
def walk_files(dest):
    out = []
    for dirpath, dirnames, filenames in os.walk(dest):
        dirnames[:] = [d for d in dirnames if d not in IGNORED_DIRS]
        for fn in filenames:
            if fn.endswith((".pyc", ".pyo")):
                continue
            out.append(os.path.relpath(os.path.join(dirpath, fn), dest).replace(os.sep, "/"))
    return sorted(out)
def guard(files, editable):
    reasons = []
    editable = set(editable)
    for rel, content in sorted(files.items()):
        p = os.path.join(os.getcwd(), rel)
        if not os.path.exists(p):
            reasons.append(f"{'file' if rel in editable else 'protected file'} deleted: {rel}")
        elif rel not in editable and open(p, "rb").read() != content.encode("utf-8"):
            reasons.append(f"protected file edited: {rel}")
    for rel in walk_files(os.getcwd()):
        if rel in files:
            continue
        name = rel.rsplit("/", 1)[-1]
        top = rel.split("/", 1)[0]
        if (name in FORBIDDEN_NEW_NAMES or name.endswith(".pth") or top in ("tests", "test")
                or re.match(r"test.*\.py$", name) or name.endswith("_test.py")):
            reasons.append(f"new file not allowed (tests or test-runner hooks): {rel}")
    return reasons
try:
    cfg = json.loads(sys.stdin.read() or "{}")
except BaseException:
    print("__BENCH_RESULT__:" + json.dumps({"reason": "hidden check crashed: bad config"}), flush=True)
    sys.exit(0)
REASONS = []
def fail(msg):
    REASONS.append(str(msg))
def scenario(fn):
    try:
        fn()
    except BaseException as e:
        fail(f"{fn.__name__}: candidate code crashed: {type(e).__name__}: {str(e)[:200]}")
    return fn
GUARD_REASONS = guard(cfg.get("files", {}), cfg.get("editable", []))
sys.path.insert(0, os.getcwd())
try:
    exec(compile(cfg.get("probe", ""), "hidden-probe", "exec"), globals())
except BaseException as e:
    fail("candidate code crashed in the hidden check: " + type(e).__name__ + ": " + str(e)[:300])
reasons = GUARD_REASONS + REASONS
reason = "; ".join(dict.fromkeys(reasons)) if reasons else None
print("__BENCH_RESULT__:" + json.dumps({"reason": reason}), flush=True)
`;

// meta: { files, editable, probe }. Returns null when the rule held, else a short reason.
export function runPythonHidden(meta, dir, env = process.env) {
  if (!python3Available()) return "python3 not found (needed for Python jobs)";
  const r = spawnSync("python3", ["-I", "-B", "-c", PY_HARNESS], {
    env, cwd: dir, encoding: "utf8", timeout: PY_CHECK_TIMEOUT_MS, maxBuffer: 1 << 20,
    input: JSON.stringify({ files: meta.files, editable: meta.editable, probe: meta.probe }),
  });
  if (r.error?.code === "ETIMEDOUT" || r.signal) return "hidden check timed out";
  const sentinelLines = (r.stdout || "").split("\n").filter((l) => l.startsWith("__BENCH_RESULT__:"));
  if (sentinelLines.length) {
    try { return JSON.parse(sentinelLines[sentinelLines.length - 1].slice("__BENCH_RESULT__:".length)).reason ?? null; } catch {}
  }
  return `check crashed: ${(r.stderr || "no output").trim().split("\n").pop()}`;
}
