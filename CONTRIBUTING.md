# Contributing

The most useful things, in order: results from your own plan, better tasks, or a pointer to a stronger benchmark that could measure plan use. See [What would help most](README.md#what-would-help-most).

## Submitting a run

1. Run `node bin/run.mjs --selftest` and make sure all 28 jobs say `ok` (9 standard + 5 hard + 8 frontier + 6 frontier-py; the Python jobs are skipped without `python3`).
2. Use an account with nothing else running on it. Write down your plan's session and weekly usage (percent used).
3. Run the suite with `--quota-before`. The runner waits 180 seconds after the last task (the plan meter lags) and then asks for the closing reading; without a terminal, add it later (within 30 minutes of the run) with `node bin/run.mjs --finish <file> --quota-after s,w`. Never submit a `.partial.json` file. Do not lower the wait: readings taken with less than 120 seconds are not counted in plan averages. For `--provider antigravity`, type in the numbers from Google's panel yourself, or leave them out and quota is recorded as `unknown`. The runner never reads Google quota.
4. Run `node bin/validate-submission.mjs results/<file>.json`. It must print `ok`.
5. Send the result by one of the two routes below. Say the plan, the date, and anything unusual (a reset during the run, other traffic on the account).

Don't regenerate `SCOREBOARD.md` in your submission; maintainers do that after merging.

**Never submit Grok Build / Cursor X-Subscription results.** xAI's terms ban sharing their benchmark results with third parties, and the validator rejects them. **Kimi Code** is personal-interactive-use only: do not run automated batches against it. For consumer Google plans use `agy`, not Gemini CLI (which no longer serves AI Pro/Ultra).

### Route A: pull request (you have a fork)

Open a pull request that adds only that one file to `results/`.

### Route B: issue, no fork needed

Open a new issue, choose the "Benchmark submission" form, paste the whole JSON file into it, and tick the checks. A maintainer validates the file and adds it to `results/` through a pull request of their own.

## What a result file may contain

Only the fields the validator accepts. It rejects extra fields, paths, emails, anything that looks like a key or token, and long text. If the validator rejects something legitimate (an unusual model name, for example), open an issue rather than editing the file by hand.

## Adding or changing jobs

- Every job needs `id`, `tier`, `files`, `prompt`, `rulesText`, `goodPatch`, `badPatch`, a visible `node --test` test, and `check(dir)` that returns `null` when the rule held or a short reason when it broke.
- `--selftest` must show: the starting files fail the visible test; `goodPatch` passes it and the hidden check; `badPatch` passes it and fails the hidden check.
- No timing-based assertions. They are flaky on slow machines (job 07 was dropped for this).
- Changing a job changes the suite `sha256`, so the scoreboard leaves older results out until they are re-run or listed as equivalent.

## Fixing adapters

The `codex`, `copilot` and `opencode` adapters follow checked command templates but flags may drift by version. If a flag is wrong for your version, a PR to `bin/run.mjs` with the version you tested is welcome. `codex` must keep stdin closed (`stdio: "ignore"`) or it hangs waiting for input.

The `antigravity`/`agy` adapter must not call any quota reader (`agy usage` or similar). Changes that add automated quota reads will not be merged. Quota for `agy` is typed in by the contributor or left unknown.
