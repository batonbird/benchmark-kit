// Dev-only headless self-test (no layout engine). Needs jsdom.
// Usage: node tools/selftest-jsdom.mjs [siteDir] [outDir]   Runs index.html + app.js at 760px and 358px chart widths,
// from file:// and http://, and checks data, ratios, readings, table, calculator maths and chart label layout.
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, extname, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const SITE = resolve(process.argv[2] || fileURLToPath(new URL('..', import.meta.url)));
const OUT = process.argv[3] || '.';
let failures = 0, passes = 0;
const ok = (cond, msg) => { if (cond) { passes++; } else { failures++; console.log('FAIL', msg); } };
const read = (f) => readFileSync(join(SITE, f), 'utf8');
const DATA = JSON.parse(read('data/sample-results.json'));
const PLANS = JSON.parse(read('data/plans.json'));

// Static truth checks.
for (const f of ['index.html', 'app.js', 'data/sample-results.json', 'data/plans.json', 'README.md']) {
  const src = read(f);
  for (const bad of ['inside rounding ' + 'noise', 'noted' + 'arized', '3x more ' + 'jobs', '0.31%', '0.44%', '0.40%', '1.06%', '1.11%', '5 vs 7', 'drive burn', 'one plan, one day', '5-' + 'minute']) {
    ok(!src.includes(bad), `${f} does not say "${bad}"`);
  }
}
ok(!PLANS.plans.find((p) => p.id === 'opencode-free').runCommand, 'no command for the ended free tier');
ok(!JSON.stringify(PLANS).includes('opencode-go:'), 'no dead OpenCode Free command');
for (const p of PLANS.plans.filter((p) => p.id !== 'opencode-free')) ok(p.runCommand.includes('--quota-before') && !p.runCommand.includes('--quota-after') && p.runCommand.includes('frontier-py'), `run command for ${p.id}`);
ok(!read('app.js').includes('--quota-after'), 'app.js never builds --quota-after');
ok(!read('app.js').includes('once published') && !read('index.html').includes('once published') && !read('data/plans.json').includes('once published'), 'no copy says the kit is unpublished');
ok(!read('index.html').includes('was discarded after we') || read('index.html').includes('Hard had no discarded run'), 'discarded run wording names its suites');
for (const r of DATA.runs) {
  ok(r.settledReadings > 0 || (r.sessionPctPerTask === null && r.weeklyPctPerTask === null), `${r.id}: no figure without a settled reading`);
  if (/^claude/.test(r.model)) ok(/Claude 5\.5 \(older/.test(r.generation), `${r.id}: generation stamp`);
  ok(r.rawFiles.length && r.rawFiles.every((f) => existsSync(join(SITE, 'results', f))), `${r.id}: raw files shipped`);
}

function server() {
  return new Promise((res) => {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
    const s = createServer((req, r) => {
      const p = join(SITE, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      try { const b = readFileSync(p.endsWith('/') ? p + 'index.html' : p); r.writeHead(200, { 'content-type': types[extname(p)] || 'text/plain' }); r.end(b); }
      catch { r.writeHead(404); r.end('nf'); }
    }).listen(0, '127.0.0.1', () => res(s));
  });
}

async function open({ url, width, live, broken }) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (e) => errors.push(String(e)));
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  const dom = new JSDOM(read('index.html'), {
    url, runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      Object.defineProperty(w.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return this.id === 'chart-box' ? width : 0; } });
      if (live) w.fetch = (u, o) => broken ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) }) : fetch(new URL(u, url).href, o);
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
    }
  });
  const w = dom.window;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 30));
    if (w.document.querySelector('#chart .pt') || errors.length) break;
  }
  return { dom, w, d: w.document, errors };
}

function checkLayout(d, W, tag) {
  const L = d.getElementById('chart').__layout;
  ok(L && L.W === W, `${tag}: chart drawn at width ${W} (got ${L && L.W})`);
  for (const b of L.boxes.filter((x) => ['label', 'gap', 'parity'].includes(x.kind))) {
    ok(b.x >= 0 && b.x + b.w <= L.W && b.y >= 0 && b.y + b.h <= L.H, `${tag}: ${b.kind} ${b.id || ''} inside chart`);
    for (const o of L.boxes) {
      if (o === b || o.kind === 'line') continue;
      if (b.kind === 'gap' && o.kind === 'gapline') continue;
      if (b.kind === 'label' && o.kind === 'dot' && o.id === b.id) continue;
      if (b.kind === 'parity' && o.kind === 'parity') continue;
      const hit = !(b.x + b.w <= o.x || o.x + o.w <= b.x || b.y + b.h <= o.y || o.y + o.h <= b.y);
      ok(!hit, `${tag}: ${b.kind} ${b.id || ''} overlaps ${o.kind} ${o.id || ''}`);
    }
  }
}

const srv = await server();
const port = srv.address().port;
const fileUrl = pathToFileURL(join(SITE, 'index.html')).href;
const report = [];

for (const [width, tag] of [[760, 'desktop'], [358, 'mobile']]) {
  const f = await open({ url: fileUrl, width });
  const d = f.d;
  const text = (id) => d.getElementById(id).textContent;
  const fire = (el, type) => el.dispatchEvent(new (type === 'click' ? f.w.MouseEvent : f.w.Event)(type, { bubbles: true }));
  const pick = (id, v) => { const s = d.getElementById(id); s.value = v; fire(s, 'change'); };
  ok(f.errors.length === 0, `${tag} file://: no console errors (${f.errors.join(' | ')})`);
  ok(text('data-badge') === 'Data: built-in copy', `${tag} file://: uses embedded copy`);
  ok(d.querySelectorAll('#chart .pt').length === 2, `${tag}: 2 chart points`);
  ok(!/\d/.test(d.querySelector('#chart .gap-label').textContent), `${tag}: no bare ratio on the chart`);
  ok(d.querySelector('#chart .parity') && d.querySelector('#chart .gap-label'), `${tag}: parity and gap drawn`);
  checkLayout(d, width, tag);
  ok(text('v-api') === '16.2×', `${tag}: API ratio (got ${text('v-api')})`);
  ok(text('v-sess') === '6.5×', `${tag}: session ratio (got ${text('v-sess')})`);
  ok(text('v-range') === '2.7× or more', `${tag}: session range (got ${text('v-range')})`);
  ok(/Claude 5\.5.*14-15 Dec 2026.*5\.6/.test(text('gen-stamp')), `${tag}: generation stamp`);
  writeFileSync(join(OUT, `chart-${tag}-light.svg`), d.getElementById('chart').outerHTML);

  if (tag === 'desktop') {
    pick('pick-a', 'pro-opus-low-frontier-py');
    ok(text('v-range') === '1.0×', 'same setting twice: no gap');
    ok(!/NaN|Infinity/.test(d.body.textContent), 'no NaN or Infinity');
    pick('pick-a', 'pro-haiku-high-frontier-py');

    const rows = () => [...d.querySelectorAll('#results-body tr')];
    ok(rows().length === DATA.runs.length, 'all rows');
    const unverified = DATA.runs.filter((r) => r.submissions < 2).length;
    ok(unverified === 4 && rows().slice(-unverified).every((r) => r.classList.contains('unverified')), 'unverified rows last');
    ok(!DATA.runs.some((r) => (r.rawFiles || []).some((f) => /-note\.md$/.test(f))), 'no row rests on a private note');
    const byRaw = (file) => rows().find((r) => r.querySelector(`a[href="results/${file}"]`));
    const cellOf = (file) => byRaw(file).children[5].textContent;
    ok(cellOf('2026-12-14-claude-pro-frontier-haiku-high-run1.json') === 'no settled reading', 'null reading shown as such');
    ok(cellOf('2026-12-14-claude-pro-frontier-opus-low-run2.json') === '0.88%1 settled reading', 'single reading labelled');
    ok(cellOf('2026-12-15-claude-pro-hard-haiku-high-run2.json') === '0 whole points over 5 tasksbelow the meter\u2019s resolution, 1 settled reading', 'zero reading labelled');
    // Exact ranks and row order per suite, so a reversed comparison fails here.
    const rankOf = (suite) => { fire(d.querySelector(`#suite-filter [data-suite="${suite}"]`), 'click'); const out = [...d.querySelectorAll('#results-body tr:not(.unverified)')].map((r) => `${r.children[1].textContent} ${r.querySelector('.model').textContent}`); fire(d.querySelector('#suite-filter [data-suite="all"]'), 'click'); return out.join(', '); };
    ok(rankOf('frontier-py') === '1 Muse Ember 1.1 Free, 2 Haiku 5.5, 3 Opus 5.5', 'frontier-py ranks ' + rankOf('frontier-py'));
    ok(rankOf('frontier') === '1 Muse Ember 1.1 Free, 1 Haiku 5.5, 1 Sonnet 5.5, 1 Opus 5.5', 'frontier ranks ' + rankOf('frontier'));
    ok(rankOf('hard') === '1 Muse Ember 1.1 Free, 1 Opus 5.5, 3 Haiku 5.5', 'hard ranks ' + rankOf('hard'));
    ok(cellOf('2026-12-14-claude-pro-frontier-py-opus-low-run1.json') === '1.08%2 settled readings', 'two readings');
    ok(d.querySelectorAll('#results-body a[href^="results/"]').length === DATA.runs.reduce((n, r) => n + r.rawFiles.length, 0), 'every raw file linked');
    ok(rows().filter((r) => /Claude 5\.5, older generation/.test(r.textContent)).length === DATA.runs.filter((r) => /^claude/.test(r.model)).length, 'every Claude row stamped');
    report.push('Table rows (All):\n' + rows().map((r) => '  ' + [...r.children].map((c) => c.textContent.trim()).join(' | ')).join('\n'));
    for (const s of ['frontier-py', 'frontier', 'hard', 'standard']) {
      fire(d.querySelector(`#suite-filter [data-suite="${s}"]`), 'click');
      ok(rows().length === DATA.runs.filter((r) => r.suite === s).length, `${s} filter`);
    }
    fire(d.querySelector('#suite-filter [data-suite="all"]'), 'click');
    const th = d.querySelector('th[data-key="apiUsdPerTask"]');
    fire(th.querySelector('button'), 'click');
    ok(th.getAttribute('aria-sort') === 'descending' && /\$0\.170/.test(rows()[0].textContent), 'sort desc');
    fire(th.querySelector('button'), 'click');
    ok(/\$0\.000/.test(rows()[0].textContent), 'sort asc');
    fire(th.querySelector('button'), 'click');
    ok(th.getAttribute('aria-sort') === 'none', 'sort cleared');

    // calculator: Frontier-Py basis, rows with 2 settled readings only
    const n = () => d.querySelector('#calc-results .card[data-plan="claude-pro"] .n');
    const opts = [...d.querySelectorAll('#claude-model option')].map((o) => o.value);
    ok(JSON.stringify(opts) === JSON.stringify(['pro-haiku-high-frontier-py', 'pro-opus-low-frontier-py']), 'calc options ' + opts);
    ok(Math.abs(Number(n().getAttribute('data-value')) - (100 / ((13 / 12) * 1.4)) * 10 / 12) < 0.01, 'calc: opus default ' + n().getAttribute('data-value'));
    pick('claude-model', 'pro-haiku-high-frontier-py');
    ok(Math.abs(Number(n().getAttribute('data-value')) - (100 / ((2 / 12) * 1.4)) * 10 / 12) < 0.01, 'calc: haiku');
    ok(n().textContent === 'at least 179', 'calc: range from whole-point rounding, got ' + n().textContent);
    const mix = d.getElementById('mix'); mix.value = '50'; fire(mix, 'input');
    ok(Math.abs(Number(n().getAttribute('data-value')) - (100 / ((2 / 12) * 3)) * 10 / 12) < 0.01, 'calc: 50% builds');
    const mult = d.getElementById('build-mult'); mult.value = 'abc'; fire(mult, 'input');
    ok(isFinite(Number(n().getAttribute('data-value'))), 'calc: bad multiplier falls back');
    ok(/--quota-before/.test(d.querySelector('.card[data-plan="chatgpt-plus"] .cmd code').textContent), 'calc: copyable command');
    for (const c of d.querySelectorAll('#plan-toggles input')) { c.checked = true; fire(c, 'change'); }
    ok(d.querySelectorAll('#calc-results .card').length === PLANS.plans.length, 'calc: all plans');
    ok(/No session meter/.test(d.querySelector('.card[data-plan="opencode-free"]').textContent), 'calc: free tier has no meter');
    ok(!d.querySelector('.card[data-plan="opencode-free"] .cmd') && /free window for this model ended/.test(d.querySelector('.card[data-plan="opencode-free"]').textContent), 'calc: free tier window ended, no command');
    for (const c of d.querySelectorAll('#plan-toggles input')) { c.checked = false; fire(c, 'change'); }
    ok(/Tick a plan/.test(text('calc-results')), 'calc: empty state');

    const pt = d.querySelector('#chart .pt[data-id="pro-opus-low-frontier-py"]');
    pt.dispatchEvent(new f.w.MouseEvent('mouseenter'));
    ok(d.getElementById('tooltip').classList.contains('show') && /2 settled readings/.test(text('tooltip')), 'tooltip on hover');
    fire(pt, 'click');
    ok(d.getElementById('pick-a').value === 'pro-opus-low-frontier-py', 'click point sets compare');
    fire(d.getElementById('theme-toggle'), 'click');
    ok(d.documentElement.getAttribute('data-theme') === 'dark', 'theme toggle');
    ok(!/NaN|Infinity|undefined/.test(d.querySelector('main').textContent), 'no NaN or undefined after interaction');
    ok(f.errors.length === 0, 'desktop: no console errors after interaction (' + f.errors.join(' | ') + ')');
  }
  f.dom.window.close();

  const h = await open({ url: `http://127.0.0.1:${port}/index.html`, width, live: true });
  ok(h.errors.length === 0, `${tag} http: no console errors (${h.errors.join(' | ')})`);
  ok(h.d.getElementById('data-badge').textContent === 'Data: live JSON', `${tag} http: live JSON loaded`);
  ok(h.d.querySelectorAll('#chart .pt').length === 2, `${tag} http: chart drawn`);
  h.dom.window.close();
}
{
  const h = await open({ url: `http://127.0.0.1:${port}/index.html`, width: 760, live: true, broken: true });
  ok(h.d.getElementById('data-badge').textContent === 'Data: built-in copy', 'http 500 JSON: falls back to embedded copy');
  h.dom.window.close();
}
srv.close();
writeFileSync(join(OUT, 'selftest-report.txt'), report.join('\n\n') + `\n\n${passes} checks passed, ${failures} failed\n`);
console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
