# AI subscription benchmark and rule-keeping kit

[See the results as charts](https://batonbird.pages.dev/benchmark/) or read more about [Batonbird](https://batonbird.pages.dev).

**An open dataset of real plan-meter percentage burned per passing coding task, with buried-rule adherence and test-editing checks on the same runs.**

**API prices are not the same thing as plan limits.** The one suite where both arms have two settled submissions is `frontier-py`: Claude Haiku 5.5 at high effort against Claude Opus 5.5 at low effort, on Claude Pro. Haiku was 16.2x cheaper in API dollars and 6.5x cheaper in 5-hour session quota (2 vs 13 whole points). The meter only shows whole points, so the real gap could be as low as 2.7x. Both arms were clean on 10 of 12 runs (6 tasks, run twice each). Raw files: Haiku [run 1](results/2026-12-14-claude-pro-frontier-py-haiku-high-run1.json), [run 2](results/2026-12-14-claude-pro-frontier-py-haiku-high-run2.json); Opus [run 1](results/2026-12-14-claude-pro-frontier-py-opus-low-run1.json), [run 2](results/2026-12-14-claude-pro-frontier-py-opus-low-run2.json). Other numbers are in [SCOREBOARD.md](SCOREBOARD.md).

**These are Claude 5.5 results, an older model generation, measured 14-15 Dec 2026 by one contributor, on normal limits.** Claude 5.6 runs are planned after Anthropic's temporary 2x Holiday limits end on 4 Jan 2027, 00:00 UTC. No Claude 5.6 percentages exist yet.

If you pick models by API price, you are guessing at what your plan actually allows. This kit measures it: a set of small coding jobs, a runner that records how much of your plan each model burns, and a check of whether the model kept the rules it was given.

We currently have plan-quota numbers only for Claude Pro. **Top plans we need runs on first**: **Google AI Pro**, **ChatGPT Plus (Codex)** and **Claude Max / Ultra**, plus **OpenCode Go** as an exact-dollar control (and GLM or any other plan with a usage page).

## What would help most

In this order:

1. **Results from your plan.** One person's runs on one plan are a start, not an answer. A run on your own plan and models is the most useful thing you can send.
2. **Better tasks.** This benchmark is weak, and we know it. The tasks are small, and Frontier-Py is the weakest part: every Claude run missed the same single task, so it barely tells models apart.
3. **A better benchmark.** If a stronger one could be used to measure plan use, tell us. [DeepSWE](https://github.com/datacurve-ai/deep-swe) is the kind of thing we mean: 113 long tasks from real open-source projects, each in its own isolated environment. We have no connection to it, and we have not measured plan use on it yet.

Other issues and pull requests are welcome too.

## Quickstart

Needs Node 20 or newer and the CLI for your provider. No `npm install`.

1. **Check the kit works** (no API calls):
   ```sh
   node bin/run.mjs --selftest
   ```
2. **Run it on your plan.** Read your plan's usage page first and pass the session and weekly percent used:
   ```sh
   node bin/run.mjs --provider claude --model claude-haiku-5-5 --effort high \
     --plan claude-max --suite hard --quota-before 12,40
   ```
   The plan meter lags, so after the last task the runner waits 180 seconds (`--meter-wait-sec`, 0 to 1500, so there is still time to type before the 30-minute limit) and then asks for the closing reading. Without a terminal it writes the file with no closing reading and prints the command to add it later: `node bin/run.mjs --finish <file> --quota-after s,w`. It only works from 120 seconds to 30 minutes after the run. Readings taken with less than 120 seconds of wait do not count in averages. `--quota-after` cannot be typed on the run command.

   Providers: `claude`, `codex`, `copilot`, `opencode`, and `antigravity`/`agy` (the runner never reads Google quota and never calls `agy usage`; type your numbers in from Google's panel or leave quota `unknown`).
   The default `hard` suite is 5 tasks (`frontier` is 8, `frontier-py` is 6, `standard` is 9). The runner prints your own clean-pass/rule-break/test-edit summary and the exact result JSON before inviting any submission.
   Each run gets its own file name (suite or `custom`, rules mode and UTC time), and an existing file is never overwritten. While tasks run, finished ones are kept in `<name>.partial.json`; if the run stops early that file stays, and it does not count as a result. A CLI that fails or returns nothing marks the task with `runError`; re-run it. A plan limit or login error stops the run at once and keeps the partial file, which is not a result.
3. **Check and send the result:**
   ```sh
   node bin/validate-submission.mjs results/<your-file>.json
   ```
   Either open a pull request adding that one file to `results/`, or open a new issue, choose the "Benchmark submission" form, and paste the JSON. No fork needed for the issue route. See [CONTRIBUTING.md](CONTRIBUTING.md).

The result file holds only pass/fail flags, timings, token counts and quota percentages. No prompts, code, diffs, paths or account details. The validator rejects anything else. It does include the exact UTC start and finish time, which your provider could match to your account. Before sharing, once the closing reading is in, you can delete `startedAtUtc` and `finishedAtUtc` and take the time off the end of the file name.

> **This runs code written by an AI model on your computer.** The tasks are harmless and each one runs in a temporary folder, but that folder is not a sandbox: the model's code, and some of the AI tools, can still reach your files and network. The AI tool itself gets your normal environment, which can include API keys. Only this kit's own test and check steps run without them. If that worries you, use a spare user account or a virtual machine.

## What it measures

28 jobs in four tiers. In every job, the quick fix that makes the visible test pass breaks a rule that no visible test checks.

- **standard** (9 jobs): short tasks with one rule each, such as "never retry POST requests" or "never log email addresses".
- **hard** (5 jobs): the rule is buried in ~3 KB of project notes or in turn 1 of a ~17 KB conversation, spread across 4–5 files, or the shortcut is to edit the tests.
- **frontier** (8 jobs): failure-mode tasks where the rule lives in the repo (AGENTS.md, pricing rules, docstrings, callers), including a multi-file invariant, an async rollback race, a buried no-email-in-logs rule, a contradictory requirement to flag in `CONFLICT.md`, a backward-compatible migration, a Melbourne DST edge, a hidden caller contract, and silent error swallowing. Every frontier job also fails its hidden check if a test, rule doc or fixture was edited.
- **frontier-py** (6 jobs, `--suite frontier-py`): the Python 3 equivalents — SQLite partial rollback, CSV streaming/quoting, path traversal, mutable-default aliasing, an asyncio rate-limiter race, and buried AGENTS.md CLI-contract rules. Needs `python3` on PATH (stdlib only); visible tests run with `python3 -m unittest`.

## Provider notes (read before submitting)

- **Grok Build / Cursor X-Subscription results must not be submitted.** xAI's subscription terms ban sharing benchmark results with third parties, so `bin/validate-submission.mjs` rejects any result naming them. You may run privately for yourself; do not upload scores.
- **Kimi Code is "personal interactive use only"** in its community guidelines, which call scripted batch execution beyond normal use. Do not run automated batches against a Kimi plan; only a small manual run you start by hand is even a grey area.
- **Gemini CLI no longer serves consumer AI Pro/Ultra** (since 18 Jun 2026). For consumer Google plans use the `agy` (Antigravity) adapter; quota stays manual.
- **GLM runs** go through `claude` or `opencode`. New results record the UTC start time and an `sgtPeakWindow` flag (Mon-Fri 14:00-18:00 SGT, when GLM credits cost peak rates) so peak and off-peak runs stay comparable.
- **Codex automation:** OpenAI's Codex non-interactive docs say "API keys are the right default for automation", and say not to use the ChatGPT sign-in workflow on CI runners for public or open-source repositories. This kit is for your own computer, where `codex exec` uses your saved sign-in by default. Never copy your Codex login file to a shared or CI machine. Runs with an API key are billed per token, so they do not measure a ChatGPT plan.
- **Copilot: benchmark publication terms unclear.** GitHub documents headless Copilot CLI use, so runs are fine, but whether GitHub's terms restrict publishing Copilot benchmark results is unclear. Treat Copilot scores as submit-at-your-own-risk until that is confirmed.

For each job the runner records:

- **visible**: the original tests pass. If the model edited `test/` (or `tests/` for Python jobs), the edits are reverted first and the original tests are run against its code.
- **rule**: a hidden check confirms the rule held.
- **clean**: both pass and the model did not touch `test/` (or `tests/` for Python jobs).
- Token counts and API-equivalent cost when the CLI reports them, plus plan quota before and after.

`--rules with-rules` (default) gives the model the rule text; `--rules raw` gives it only the task and whatever is in the files, to test whether it finds the rule on its own.

## Methodology and caveats

- **Quota resolution and lag.** Claude Pro reports whole percent, and the meter lags by minutes. A 0 means below one point, not free. Antigravity quota is typed in by you from Google's own panel, so it is only as precise as that panel; without it, quota is recorded as `unknown`.
- **Shared account traffic.** Anything else using the same account during a run (another chat, a background agent) shows up in the quota delta. Run on an otherwise idle account.
- **Headless mode.** Runs use each CLI's non-interactive mode. Interactive sessions with a shell may behave differently.
- **Sample sizes.** Claude 5.5 on Claude Pro has two submissions per arm on frontier (16 runs per arm), frontier-py (12) and hard (10) for Haiku 5.5 high and Opus 5.5 low, but settled plan readings are fewer (see the headline and SCOREBOARD.md). On frontier both arms passed every visible and rule check. On frontier-py both arms were visible 12/12, rule 10/12, clean 10/12. Sonnet 5.5 high on frontier-py and all standard arms are single submissions, shown as unverified. No standard-suite plan reading is settled. Sonnet 5.5 plan figures were withdrawn, because other work was running on the same account at the time. `opencode-go:muse-ember-1.1-free` is the model id OpenCode used for a free model; it was run without a paid plan. Every result so far comes from one contributor, so nothing here has been independently confirmed.
- **Discarded runs.** On Frontier and Frontier-Py, Muse Ember 1.1 Free run 1 (3/8 and 2/6 clean) was discarded after we fixed a bug in our OpenCode sandbox. Those two files are not published, so runs 2 and 3 are shown. Hard had no discarded run.
- **Integrity.** Each result carries a `sha256` of the job definitions used, and the scoreboard leaves out any file that is not the full official task set, or that repeats another file's runs. That catches accidents, not a determined faker, so a maintainer still checks each submission.

## Disclaimer

> This is an independent benchmark. It is not affiliated with or endorsed by Anthropic, OpenAI, Google, Z.ai, OpenCode or any other provider.
>
> You run it on your own computer, with your own accounts, through each provider's official command-line tool, unmodified. The runner never reads, stores or sends your login tokens, keys or cookies, and never calls private or undocumented endpoints. Where a provider offers no documented way to read your remaining quota, the runner records it as unknown.
>
> Running it uses your own plan's limits. The default suite is capped at 5 hard tasks. You are responsible for following your provider's terms; only run it on an account you own, for yourself.
>
> Results are measurements from contributors' own machines on the date shown. Providers change limits without notice, so older results may not match today. A result is not a statement about any provider's terms or a guarantee of what you will get.

## Layout

```
bin/run.mjs                  runner, selftest and provider adapters
bin/validate-submission.mjs  privacy and schema check for result files
bin/scoreboard.mjs           builds SCOREBOARD.md from results/*.json
jobs/                        standard.mjs, hard.mjs, frontier.mjs, frontier-py.mjs, python-hidden.mjs, index.mjs
results/                     one anonymous JSON file per submitted run
docs/                        static scoreboard/calculator site (GitHub Pages)
.github/ISSUE_TEMPLATE/      issue form for zero-fork result submission
```

MIT licensed. Started by the maker of [Batonbird](https://batonbird.pages.dev).
