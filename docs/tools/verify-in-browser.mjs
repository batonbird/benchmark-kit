#!/usr/bin/env node
// Real-browser check for the site. Needs Playwright with Chromium on your machine:
//   npm i -D playwright && npx playwright install chromium
// Usage: node tools/verify-in-browser.mjs [outDir]
// It serves this folder on 127.0.0.1, opens it at 1280px and 390px in light and dark,
// and also once from file://. For each view it saves a full-page PNG and fails on:
// console errors, page errors, failed requests, sideways page overflow, chart text that
// overlaps other chart text, and chart text that spills outside the chart.
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, extname, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let chromium;
try { ({ chromium } = await import('playwright')); }
catch { console.error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium'); process.exit(2); }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] || join(root, 'screenshots'));
mkdirSync(out, { recursive: true });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = join(root, p);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { const b = readFileSync(file); res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }); res.end(b); }
  catch { res.writeHead(404); res.end('not found'); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

let browser;
try { browser = await chromium.launch(); }
catch (e) { console.error('Could not start Chromium: ' + e.message.split('\n')[0] + '\nRun: npx playwright install chromium'); server.close(); process.exit(2); }

const views = [
  { name: 'desktop-1280-light', width: 1280, height: 900, scheme: 'light', url: base },
  { name: 'desktop-1280-dark', width: 1280, height: 900, scheme: 'dark', url: base },
  { name: 'mobile-390-light', width: 390, height: 844, scheme: 'light', url: base, mobile: true },
  { name: 'mobile-390-dark', width: 390, height: 844, scheme: 'dark', url: base, mobile: true },
  { name: 'file-protocol-1280', width: 1280, height: 900, scheme: 'light', url: pathToFileURL(join(root, 'index.html')).href }
];

let problems = 0;
for (const v of views) {
  const ctx = await browser.newContext({ viewport: { width: v.width, height: v.height }, colorScheme: v.scheme, deviceScaleFactor: 2, isMobile: !!v.mobile, hasTouch: !!v.mobile });
  const page = await ctx.newPage();
  const issues = [];
  page.on('console', (m) => { if (m.type() === 'error') issues.push('console: ' + m.text()); });
  page.on('pageerror', (e) => issues.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => issues.push('request failed: ' + r.url()));
  await page.goto(v.url, { waitUntil: 'load' });
  await page.waitForSelector('#chart .pt');
  await page.waitForTimeout(300);
  const facts = await page.evaluate(() => {
    const doc = document.scrollingElement;
    const svgEl = document.getElementById('chart');
    const sr = svgEl.getBoundingClientRect();
    const texts = [...svgEl.querySelectorAll('text.pt-label, text.gap-label, text.parity-label, .tick text, text.axis-label')]
      .filter((t) => t.getAttribute('aria-hidden') !== 'true') // app.js's hidden text-measuring node
      .map((t) => ({ cls: t.getAttribute('class') || 'tick', txt: t.textContent, r: t.getBoundingClientRect() }));
    const overlaps = [];
    const labels = texts.filter((t) => t.cls !== 'parity-label'); // rotated text has a loose box
    for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i].r, b = labels[j].r;
      if (a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1) overlaps.push(labels[i].txt + ' / ' + labels[j].txt);
    }
    const spill = texts.filter((t) => t.r.left < sr.left - 1 || t.r.right > sr.right + 1 || t.r.top < sr.top - 1 || t.r.bottom > sr.bottom + 1).map((t) => t.txt);
    return {
      overflowX: doc.scrollWidth - window.innerWidth,
      overlaps, spill,
      badge: document.getElementById('data-badge').textContent,
      rows: document.querySelectorAll('#results-body tr').length,
      cards: document.querySelectorAll('#calc-results .card').length
    };
  });
  if (facts.overflowX > 0) issues.push(`page scrolls sideways by ${facts.overflowX}px`);
  facts.overlaps.forEach((o) => issues.push('chart text overlaps: ' + o));
  facts.spill.forEach((s) => issues.push('chart text outside chart: ' + s));
  const want = JSON.parse(readFileSync(join(root, 'data', 'sample-results.json'), 'utf8')).runs.length;
  if (facts.rows !== want) issues.push(`expected ${want} table rows, got ${facts.rows}`);
  await page.screenshot({ path: join(out, v.name + '.png'), fullPage: true });
  console.log(`${issues.length ? 'FAIL' : 'ok  '} ${v.name}  (${facts.badge}, ${facts.rows} rows, ${facts.cards} plan cards)`);
  issues.forEach((i) => console.log('     - ' + i));
  problems += issues.length;
  await ctx.close();
}
await browser.close();
server.close();
console.log(problems ? `${problems} problem(s) found` : `All views clean. Screenshots in ${out}`);
process.exit(problems ? 1 : 0);
