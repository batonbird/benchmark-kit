#!/usr/bin/env node
// Copies data/*.json into index.html (so the page works from file://) and the kit's raw
// results/ files into results/ next to the page (so every number can link to its raw file).
// Usage: node tools/sync-fallback.mjs [--check] [dashboardDir]
// dashboardDir defaults to this tool's parent folder. --check writes nothing and exits 1 if the
// embedded data is stale or a results copy is missing, extra or different.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, rmSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { validate, isPartialFile } from '../../bin/validate-submission.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const check = args.includes('--check');
const root = resolve(args.find((a) => !a.startsWith('--')) || join(here, '..'));
const source = resolve(here, '..', '..', 'results');

const html = readFileSync(join(root, 'index.html'), 'utf8');
const embed = (file) => JSON.stringify(JSON.parse(readFileSync(join(root, 'data', file), 'utf8')), null, 1).replace(/<\//g, '<\\/');
let out = html;
for (const [id, file] of [['fallback-results', 'sample-results.json'], ['fallback-plans', 'plans.json']]) {
  const re = new RegExp(`(<script type="application/json" id="${id}">\\n)[\\s\\S]*?(\\n</script>)`);
  if (!re.test(out)) { console.error(`missing <script id="${id}"> block`); process.exit(2); }
  out = out.replace(re, (_, a, b) => a + embed(file) + b);
}

const target = join(root, 'results');
// This folder is published, so only plain, valid result files and the README are copied: no links, no other types.
const publishable = (f) => {
  if (!lstatSync(join(source, f)).isFile()) return false;
  if (f === 'README.md') return true;
  if (!/^[\w.-]+\.json$/.test(f) || isPartialFile(f)) return false;
  try { return validate(JSON.parse(readFileSync(join(source, f), 'utf8'))).length === 0; } catch { return false; }
};
const want = readdirSync(source).filter(publishable);
const have = existsSync(target) ? readdirSync(target).filter((f) => !f.startsWith('.')) : [];
const missing = want.filter((f) => !have.includes(f));
const extra = have.filter((f) => !want.includes(f));
const changed = want.filter((f) => have.includes(f) && !readFileSync(join(source, f)).equals(readFileSync(join(target, f))));

if (check) {
  const problems = [];
  if (out !== html) problems.push('index.html embedded data is out of date');
  if (missing.length) problems.push('missing results copies: ' + missing.join(', '));
  if (extra.length) problems.push('extra files in results/: ' + extra.join(', '));
  if (changed.length) problems.push('results copies differ: ' + changed.join(', '));
  if (problems.length) { console.error(problems.join('\n') + '\nrun: node tools/sync-fallback.mjs [dashboardDir]'); process.exit(1); }
  console.log(`embedded data matches data/*.json; ${want.length} results copies match`);
} else {
  writeFileSync(join(root, 'index.html'), out);
  mkdirSync(target, { recursive: true });
  for (const f of extra) rmSync(join(target, f), { recursive: true });
  for (const f of [...missing, ...changed]) writeFileSync(join(target, f), readFileSync(join(source, f)));
  console.log(`index.html updated from data/*.json; results/ holds ${want.length} files`);
}
