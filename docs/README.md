# Scoreboard and "How far does my plan go?" calculator

Static site for the subscription coding benchmark. No build step, no framework, no CDN, no trackers.
Open `index.html` directly (it uses the copy of the data embedded in the page) or serve the folder
(it then loads `data/*.json` live).

## Files

- `index.html`, `styles.css`, `app.js`: the page.
- `data/sample-results.json`: measured runs. One object per model setting per suite.
- `results/`: byte copies of the raw result files, linked from the table.
- `data/plans.json`: plans in the calculator, their limits note and the copyable run command.
- `tools/sync-fallback.mjs`: syncs embedded data and raw result copies (see below).
- `tools/verify-in-browser.mjs`: real-browser check with Playwright (1280px and 390px, light and dark,
  plus file://). Saves full-page screenshots and fails on console errors, sideways scrolling or
  overlapping chart text. Needs `npm i -D playwright && npx playwright install chromium`.
- `tools/selftest-jsdom.mjs`: headless logic test (needs `npm i -D jsdom`), no layout engine.

## Deploy on GitHub Pages

Put these files at the root of the repo (or in `/docs`) and turn on Pages for that branch and folder.
`.nojekyll` is included so files are served as they are.

## Adding a run

Put the raw result file in `benchmark-kit/results/`, run `node bin/scoreboard.mjs` in the kit, then add or update
a row in `data/sample-results.json`: `plan`, `model`, `modelLabel`, `effort`, `suite`
(`standard`, `hard`, `frontier`, `frontier-py`), `n`, `submissions`, `contributors`, `pass`, `rulePass`, `clean`,
`unaskedTestEdits`, `sessionPctPerTask`, `weeklyPctPerTask`, `settledReadings`, `measured`, `generation`,
`rawFiles`, `apiUsdPerTask`. Numbers must match `SCOREBOARD.md`. A session figure comes only from readings taken
after a 3-minute wait with no other work on the account; with none, use `null`. A session ratio is shown only when both rows have 2 or more settled
readings. Rows with `submissions < 2` are shown as Unverified and never ranked. The calculator uses replicated
Frontier-Py rows with 2 settled readings.

## Keeping the copies in sync

From the `benchmark-kit` folder:

```
node docs/tools/sync-fallback.mjs
node docs/tools/sync-fallback.mjs --check
```

The tool embeds `data/*.json` into `index.html` and copies `benchmark-kit/results/` into the dashboard's
`results/`. `--check` fails on stale data or a missing, extra or different copy.

## Running the kit

Run commands are in `data/plans.json`, for example
`node bin/run.mjs --suite frontier-py --provider claude --model claude-opus-5-5 --effort low --plan claude-pro --quota-before SESSION,WEEKLY`.
The runner waits 180 seconds, then asks for the closing numbers. Without a terminal, add them within 30 minutes with
`node bin/run.mjs --finish <file> --quota-after s,w`.
