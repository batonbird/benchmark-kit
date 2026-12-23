/* Subscription coding benchmark: chart, scoreboard and plan calculator.
   Vanilla JS, no dependencies, no network calls except this site's own data/*.json. */
(function () {
  'use strict';

  var SVGNS = 'http://www.w3.org/2000/svg';
  var SUITE_ORDER = ['frontier-py', 'frontier', 'hard', 'standard', 'adhoc'];
  var LEAD = 'frontier-py';
  var state = {
    results: null, plans: null, live: false,
    suite: 'all', sortKey: null, sortDir: 'desc',
    a: null, b: null, lastWidth: 0
  };

  function $(sel, root) { return (root || document).querySelector(sel); }
  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text != null) e.textContent = text;
    return e;
  }
  function svg(tag, attrs, text) {
    var e = document.createElementNS(SVGNS, tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text != null) e.textContent = text;
    return e;
  }
  function pct(v, d) { return v == null ? null : v.toFixed(d) + '%'; }
  function usd(v) { return v == null ? null : '$' + v.toFixed(3); }
  function times(v) { return v.toFixed(1) + '×'; }
  function round(v) { return Math.round(v); }

  /* ---------- data ---------- */

  function readFallback(id) {
    var node = document.getElementById(id);
    if (!node) return null;
    try { return JSON.parse(node.textContent); } catch (e) { return null; }
  }

  function loadJSON(url, fallbackId) {
    // fetch from file:// fails and logs an error in some browsers, so go straight to the embedded copy there.
    if (location.protocol === 'file:' || typeof fetch !== 'function') {
      return Promise.resolve({ data: readFallback(fallbackId), live: false });
    }
    return fetch(url, { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) { return { data: data, live: true }; })
      .catch(function () { return { data: readFallback(fallbackId), live: false }; });
  }

  function derive(run) {
    var r = Object.assign({}, run);
    var clean = run.clean != null ? run.clean
      : (run.pass != null && run.unaskedTestEdits != null ? run.pass - run.unaskedTestEdits : null);
    r.cleanCount = clean;
    r.cleanPct = clean == null || !run.n ? null : (clean / run.n) * 100;
    r.submissions = run.submissions != null ? run.submissions : (run.n >= 2 ? 2 : 1);
    r.verified = r.submissions >= 2;
    var famSrc = (run.model || '') + ' ' + (run.modelLabel || '');
    r.family = /haiku/i.test(famSrc) ? 'haiku' : /sonnet/i.test(famSrc) ? 'sonnet' : /ember|muse/i.test(famSrc) ? 'ember' : 'opus';
    r.full = run.modelLabel + ' · ' + run.effort;
    r.short = r.family === 'ember' ? 'Ember ' + run.effort
      : run.modelLabel.split(' ')[0] + ' ' + (run.effort === 'medium' ? 'med' : run.effort);
    return r;
  }

  function rankRuns(runs) {
    SUITE_ORDER.forEach(function (suite) {
      var ranked = runs.filter(function (r) { return r.suite === suite && r.verified && r.cleanPct != null && suite !== 'adhoc'; });
      ranked.sort(function (x, y) { return y.cleanPct - x.cleanPct; });
      var place = 1;
      while (ranked.length) {
        var tied = ranked.filter(function (r) { return r.cleanPct === ranked[0].cleanPct; });
        ranked = ranked.slice(tied.length);
        // Session % splits a tie only when every tied row has it; otherwise API-$ sets display order, not rank.
        var bySession = tied.every(function (r) { return settled2(r) != null; });
        tied.sort(function (x, y) {
          return (bySession ? x.sessionPctPerTask - y.sessionPctPerTask : 0) || (nz(x.apiUsdPerTask) - nz(y.apiUsdPerTask));
        });
        tied.forEach(function (r, i) {
          r.rank = bySession && i && r.sessionPctPerTask !== tied[i - 1].sessionPctPerTask ? place + i : (bySession && i ? tied[i - 1].rank : place);
          r.order = place + i;
        });
        place += tied.length;
      }
    });
  }
  function nz(v) { return v == null ? Infinity : v; }
  function settled2(r) { return r.settledReadings >= 2 ? r.sessionPctPerTask : null; }
  function readingText(n) { return n ? n + ' settled reading' + (n === 1 ? '' : 's') : 'no settled reading'; }
  function hasSession(r) { return r.settledReadings >= 1 && r.sessionPctPerTask != null; }

  function planName(id) {
    var p = (state.plans && state.plans.plans || []).filter(function (x) { return x.id === id; })[0];
    return p ? p.name : id;
  }
  function suiteLabel(id) {
    var s = state.results.suites && state.results.suites[id];
    return s ? s.label : id;
  }
  function chartRuns() {
    return state.results.runs.filter(function (r) {
      return r.suite === LEAD && hasSession(r) && r.sessionPctPerTask > 0 && r.apiUsdPerTask > 0;
    });
  }
  function byId(id) { return state.results.runs.filter(function (r) { return r.id === id; })[0]; }

  /* ---------- chart ---------- */

  var measureNode = null;
  function textWidth(text, cls, fontPx, mono) {
    var chart = $('#chart');
    if (measureNode && typeof measureNode.getComputedTextLength === 'function') {
      measureNode.setAttribute('class', cls);
      measureNode.textContent = text;
      var w = measureNode.getComputedTextLength();
      if (w > 0) return w;
    } else if (!measureNode && chart) {
      measureNode = svg('text', { x: -9999, y: -9999, 'aria-hidden': 'true' });
      chart.appendChild(measureNode);
      return textWidth(text, cls, fontPx, mono);
    }
    return text.length * fontPx * (mono ? 0.62 : 0.6); // safe overestimate when the browser can't measure
  }

  function logScale(d0, d1, r0, r1) {
    var l0 = Math.log10(d0), l1 = Math.log10(d1);
    return function (v) { return r0 + (Math.log10(v) - l0) / (l1 - l0) * (r1 - r0); };
  }

  function boxesHit(a, b, pad) {
    pad = pad || 0;
    return !(a.x + a.w + pad <= b.x || b.x + b.w + pad <= a.x || a.y + a.h + pad <= b.y || b.y + b.h + pad <= a.y);
  }

  function renderChart() {
    var chartEl = $('#chart');
    var box = $('#chart-box');
    var runs = chartRuns();
    measureNode = null;
    while (chartEl.lastChild) chartEl.removeChild(chartEl.lastChild);
    chartEl.appendChild(svg('title', { id: 'chart-title' }, 'API-equivalent dollars per task against percent of a 5-hour Claude Pro session per task'));
    var desc = svg('desc', { id: 'chart-desc' });
    chartEl.appendChild(desc);

    var W = Math.max(320, Math.min(820, Math.round(box.clientWidth || 760)));
    var narrow = W < 520;
    var H = narrow ? 380 : 440;
    state.lastWidth = W;
    chartEl.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    var m = { l: narrow ? 52 : 62, r: narrow ? 14 : 26, t: 14, b: 50 };
    var X = { d0: 0.005, d1: 0.4 }, Y = { d0: 0.05, d1: 2.5 };
    var x = logScale(X.d0, X.d1, m.l, W - m.r);
    var y = logScale(Y.d0, Y.d1, H - m.b, m.t);
    var plot = { x: m.l, y: m.t, w: W - m.l - m.r, h: H - m.t - m.b };
    var placed = []; // boxes already taken, in chart pixels
    chartEl.__layout = { W: W, H: H, plot: placed, boxes: [] };

    // grid and ticks
    var grid = svg('g', { class: 'grid' });
    var ticks = svg('g', { class: 'tick' });
    var xt = narrow ? [0.01, 0.03, 0.1, 0.3] : [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.4];
    var yt = [0.05, 0.1, 0.2, 0.5, 1, 2];
    xt.forEach(function (v) {
      var px = x(v);
      grid.appendChild(svg('line', { x1: px, x2: px, y1: m.t, y2: H - m.b }));
      var lbl = '$' + (v < 0.01 ? v.toFixed(3) : v < 0.1 ? v.toFixed(2) : v.toFixed(1));
      ticks.appendChild(svg('text', { x: px, y: H - m.b + 18, 'text-anchor': 'middle' }, lbl));
    });
    yt.forEach(function (v) {
      var py = y(v);
      grid.appendChild(svg('line', { x1: m.l, x2: W - m.r, y1: py, y2: py }));
      ticks.appendChild(svg('text', { x: m.l - 8, y: py + 4, 'text-anchor': 'end' }, (v < 1 ? v.toFixed(2).replace(/0$/, '') : v) + '%'));
    });
    chartEl.appendChild(grid);
    chartEl.appendChild(ticks);
    chartEl.appendChild(svg('rect', { class: 'frame', x: m.l, y: m.t, width: plot.w, height: plot.h }));
    chartEl.appendChild(svg('text', { class: 'axis-label', x: m.l + plot.w / 2, y: H - 10, 'text-anchor': 'middle' },
      'API-equivalent $ per task'));
    chartEl.appendChild(svg('text', {
      class: 'axis-label', transform: 'translate(' + 13 + ',' + (m.t + plot.h / 2) + ') rotate(-90)', 'text-anchor': 'middle'
    }, narrow ? '% of 5-hour session per task' : '% of 5-hour Claude Pro session per task'));

    var A = byId(state.a), B = byId(state.b);
    var layers = svg('g');
    chartEl.appendChild(layers);
    var pts = runs.map(function (r) { return { r: r, cx: x(r.apiUsdPerTask), cy: y(r.sessionPctPerTask) }; });
    pts.forEach(function (p) { placed.push({ x: p.cx - 9, y: p.cy - 9, w: 18, h: 18, kind: 'dot', id: p.r.id }); });

    // parity line: where points would sit if session use tracked API price, through the "against" setting
    var parity = null, gapInfo = null;
    if (B && B.settledReadings >= 2) {
      var k = B.sessionPctPerTask / B.apiUsdPerTask;
      var x0 = Math.max(X.d0, Y.d0 / k), x1 = Math.min(X.d1, Y.d1 / k);
      if (x1 > x0) {
        var p0 = [x(x0), y(k * x0)], p1 = [x(x1), y(k * x1)];
        layers.appendChild(svg('line', { class: 'parity', x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] }));
        parity = { p0: p0, p1: p1, angle: Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) };
        var plen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
        for (var sd = 0; sd <= plen; sd += 8) {
          var f = sd / plen;
          placed.push({ x: p0[0] + (p1[0] - p0[0]) * f - 2, y: p0[1] + (p1[1] - p0[1]) * f - 2, w: 4, h: 4, kind: 'line' });
        }
      }
      // gap marker: where the "cheaper" setting would sit if API price predicted session use
      if (A && A.id !== B.id && A.settledReadings >= 2) {
        var pred = k * A.apiUsdPerTask;
        var gap = A.sessionPctPerTask / pred;
        if (pred >= Y.d0 && pred <= Y.d1 && Math.abs(gap - 1) > 0.05) {
          var ax = x(A.apiUsdPerTask), ay = y(A.sessionPctPerTask), py2 = y(pred);
          layers.appendChild(svg('line', { class: 'gap-line', x1: ax, y1: py2, x2: ax, y2: ay }));
          layers.appendChild(svg('circle', { class: 'ghost', cx: ax, cy: py2, r: 6 }));
          placed.push({ x: ax - 3, y: Math.min(py2, ay), w: 6, h: Math.abs(py2 - ay), kind: 'gapline' });
          placed.push({ x: ax - 9, y: py2 - 9, w: 18, h: 18, kind: 'ghost' });
          gapInfo = { ax: ax, ay: ay, py: py2, gap: gap };
        }
      }
    }

    // points, then labels placed greedily from right to left
    var ptLayer = svg('g');
    var lblLayer = svg('g');
    layers.appendChild(lblLayer);
    layers.appendChild(ptLayer);
    pts.slice().sort(function (p, q) { return q.cx - p.cx; }).forEach(function (p) {
      var r = p.r;
      var g = svg('g', {
        class: 'pt ' + r.family + (r.id === state.a ? ' active' : ''), tabindex: '0', role: 'button',
        'data-id': r.id,
        'aria-label': r.full + ': ' + usd(r.apiUsdPerTask) + ' at API prices, ' + pct(r.sessionPctPerTask, 2) +
          ' of a 5-hour session per task from ' + readingText(r.settledReadings) + ', clean in ' + r.cleanCount + ' of ' + r.n + ' runs. Press to compare this setting.'
      });
      g.appendChild(svg('circle', { class: 'ring', cx: p.cx, cy: p.cy, r: 12 }));
      g.appendChild(svg('circle', { class: 'dot', cx: p.cx, cy: p.cy, r: 7 }));
      ptLayer.appendChild(g);

      var name = narrow ? r.short : r.full;
      var sub = usd(r.apiUsdPerTask) + ' · ' + pct(r.sessionPctPerTask, 2) + (r.settledReadings < 2 ? ' (1 reading)' : '');
      var w = Math.max(textWidth(name, 'pt-label', 12.5, false), textWidth(sub, 'pt-label sub', 12, true)) + 4;
      var h = 32, cx = p.cx, cy = p.cy, gapPx = 12;
      var cands = [
        { tx: cx + gapPx, ty: cy - h / 2, a: 'start' },
        { tx: cx - gapPx - w, ty: cy - h / 2, a: 'end' },
        { tx: cx - w / 2, ty: cy - gapPx - h, a: 'middle' },
        { tx: cx - w / 2, ty: cy + gapPx, a: 'middle' },
        { tx: cx + gapPx - 4, ty: cy - gapPx - h + 4, a: 'start' },
        { tx: cx + gapPx - 4, ty: cy + gapPx - 4, a: 'start' },
        { tx: cx - gapPx - w + 4, ty: cy + gapPx - 4, a: 'end' },
        { tx: cx - gapPx - w + 4, ty: cy - gapPx - h + 4, a: 'end' },
        { tx: cx - w / 2, ty: cy + gapPx + 26, a: 'middle', lead: true },
        { tx: cx - w / 2, ty: cy - gapPx - h - 26, a: 'middle', lead: true }
      ].map(function (c) { return { c: c, bx: { x: c.tx, y: c.ty, w: w, h: h } }; });
      var own = placed.filter(function (q) { return !(q.kind === 'dot' && q.id === r.id); });
      var best = null, clear = null, okish = null, fallback = null;
      cands.forEach(function (o) {
        var b = o.bx;
        var inside = b.x >= 2 && b.y >= plot.y && b.x + b.w <= W - 2 && b.y + b.h <= plot.y + plot.h;
        var framed = inside && b.x >= plot.x && b.x + b.w <= plot.x + plot.w;
        var hard = own.filter(function (q) { return q.kind !== 'line' && boxesHit(q, b, 1); }).length;
        var soft = own.filter(function (q) { return q.kind === 'line' && boxesHit(q, b, 1); }).length;
        if (!best && framed && hard === 0 && soft === 0) best = o;
        if (!clear && inside && hard === 0 && soft === 0) clear = o;
        if (!okish && inside && hard === 0) okish = o;
        var s = (inside ? 0 : 1000) + hard * 10 + soft;
        if (!fallback || s < fallback.s) fallback = { o: o, s: s };
      });
      var o = best || clear || okish || fallback.o;
      placed.push(Object.assign({ kind: 'label', id: r.id }, o.bx));
      var ax2 = o.c.a === 'start' ? o.bx.x + 2 : o.c.a === 'end' ? o.bx.x + o.bx.w - 2 : o.bx.x + o.bx.w / 2;
      if (o.c.lead) {
        var ly2 = o.bx.y > cy ? o.bx.y : o.bx.y + o.bx.h;
        lblLayer.appendChild(svg('line', { class: 'leader', x1: cx, y1: cy + (o.bx.y > cy ? 8 : -8), x2: ax2, y2: ly2 }));
      }
      var t = svg('text', { class: 'pt-label', x: ax2, y: o.bx.y + 13, 'text-anchor': o.c.a });
      t.appendChild(svg('tspan', { x: ax2, dy: 0 }, name));
      t.appendChild(svg('tspan', { class: 'sub', x: ax2, dy: 16 }, sub));
      t.style.fill = r.family === 'haiku' ? 'var(--accent-ink)' : r.family === 'sonnet' ? 'var(--ok)' : 'var(--ink)';
      lblLayer.appendChild(t);
    });

    // gap label: first spot beside the dotted line that collides with nothing
    if (gapInfo) {
      var gtxt = (gapInfo.gap > 1 ? 'more' : 'less') + (narrow ? ' than predicted' : ' session than API price predicts');
      var gw = textWidth(gtxt, 'gap-label', 12, false) + 4;
      var gopts = [];
      [0.5, 0.3, 0.7, 0.15, 0.85, 1.0, 0.0].forEach(function (f) {
        var yy = gapInfo.py + (gapInfo.ay - gapInfo.py) * f;
        gopts.push({ x: gapInfo.ax + 10, y: yy, anchor: 'start', bx: { x: gapInfo.ax + 8, y: yy - 9, w: gw, h: 18 } });
        gopts.push({ x: gapInfo.ax - 10, y: yy, anchor: 'end', bx: { x: gapInfo.ax - 10 - gw, y: yy - 9, w: gw, h: 18 } });
      });
      gopts.push({ x: gapInfo.ax - gw / 2 + 2, y: gapInfo.py + 20, anchor: 'start', bx: { x: gapInfo.ax - gw / 2, y: gapInfo.py + 11, w: gw, h: 18 } });
      var gp = pickBox(gopts, placed, plot);
      lblLayer.appendChild(svg('text', { class: 'gap-label', x: gp.x, y: gp.y, 'text-anchor': gp.anchor, 'dominant-baseline': 'central' }, gtxt));
      gp.bx.kind = 'gap';
      placed.push(gp.bx);
    }

    // parity label: only drawn where it fits along the line without touching anything; the legend always explains it
    if (parity) {
      var ptxt = narrow ? 'if session tracked API price' : 'if session use tracked API price';
      var pw = textWidth(ptxt, 'parity-label', 12, false);
      var ux = Math.cos(parity.angle), uy = Math.sin(parity.angle);
      var nx = uy, ny = -ux; // normal pointing up-left of the line
      if (ny > 0) { nx = -nx; ny = -ny; }
      var len = Math.hypot(parity.p1[0] - parity.p0[0], parity.p1[1] - parity.p0[1]);
      var bestP = null;
      for (var t = 0.15; t <= 0.85 && pw < len * 0.8; t += 0.035) {
        [9, -9].forEach(function (off) {
          var lx = parity.p0[0] + (parity.p1[0] - parity.p0[0]) * t + nx * off;
          var ly = parity.p0[1] + (parity.p1[1] - parity.p0[1]) * t + ny * off;
          var segs = [];
          for (var sd = -pw / 2; sd <= pw / 2 + 0.1; sd += 6) segs.push({ x: lx + ux * sd - 5, y: ly + uy * sd - 7, w: 10, h: 14, kind: 'parity' });
          var inside = segs.every(function (b) { return b.x >= plot.x && b.y >= plot.y && b.x + b.w <= plot.x + plot.w && b.y + b.h <= plot.y + plot.h; });
          var hits = 0;
          segs.forEach(function (b) { placed.forEach(function (q) { if (q.kind !== 'line' && boxesHit(q, b, 2)) hits++; }); });
          if (inside && hits === 0) {
            var score = Math.abs(t - 0.55) + (off < 0 ? 0.2 : 0);
            if (!bestP || score < bestP.score) bestP = { score: score, lx: lx, ly: ly, segs: segs };
          }
        });
      }
      if (bestP) {
        var deg = parity.angle * 180 / Math.PI;
        lblLayer.appendChild(svg('text', {
          class: 'parity-label', x: bestP.lx.toFixed(1), y: bestP.ly.toFixed(1), 'text-anchor': 'middle', 'dominant-baseline': 'central',
          transform: 'rotate(' + deg.toFixed(2) + ' ' + bestP.lx.toFixed(1) + ' ' + bestP.ly.toFixed(1) + ')'
        }, ptxt));
        bestP.segs.forEach(function (b) { placed.push(b); });
      }
    }
    chartEl.__layout.boxes = placed.slice();

    desc.textContent = runs.map(function (r) {
      return r.full + ': ' + usd(r.apiUsdPerTask) + ' per task at API prices, ' + pct(r.sessionPctPerTask, 2) + ' of a 5-hour session per task, ' + readingText(r.settledReadings) + '.';
    }).join(' ');
    bindPoints();
  }

  function pickBox(opts, placed, plot) {
    var best = null;
    opts.forEach(function (o) {
      var b = o.bx;
      var inside = b.x >= plot.x && b.x + b.w <= plot.x + plot.w && b.y >= plot.y && b.y + b.h <= plot.y + plot.h;
      var hard = placed.filter(function (q) { return q.kind !== 'line' && boxesHit(q, b, 1); }).length;
      var soft = placed.filter(function (q) { return q.kind === 'line' && boxesHit(q, b, 1); }).length;
      var s = (inside ? 0 : 1000) + hard * 100 + soft;
      if (!best || s < best.s) best = { o: o, s: s };
    });
    return best.o;
  }

  function bindPoints() {
    var tip = $('#tooltip');
    var box = $('#chart-box');
    var chartEl = $('#chart');
    Array.prototype.forEach.call(chartEl.querySelectorAll('.pt'), function (g) {
      var r = byId(g.getAttribute('data-id'));
      function show() {
        tip.textContent = '';
        tip.appendChild(el('b', null, r.full));
        var lines = [
          'API-$ / task   ' + usd(r.apiUsdPerTask),
          'Session / task ' + pct(r.sessionPctPerTask, 2) + ' (' + readingText(r.settledReadings) + ')',
          'Clean          ' + r.cleanCount + ' of ' + r.n,
          'Test edits     ' + r.unaskedTestEdits + ' of ' + r.n,
          'Avg output     ' + (r.avgOutputTokens != null ? r.avgOutputTokens.toLocaleString('en-US') + ' tokens' : 'not recorded')
        ];
        lines.forEach(function (l) { tip.appendChild(el('div', null, l)); });
        var dot = g.querySelector('.dot');
        var rect = chartEl.getBoundingClientRect ? chartEl.getBoundingClientRect() : { width: 0 };
        var scale = rect.width ? rect.width / state.lastWidth : 1;
        var px = parseFloat(dot.getAttribute('cx')) * scale, py = parseFloat(dot.getAttribute('cy')) * scale;
        var bw = box.clientWidth || 600;
        var left = Math.min(Math.max(8, px + 14), Math.max(8, bw - 250));
        if (px > bw * 0.6) left = Math.max(8, px - 264);
        tip.style.left = left + 'px';
        tip.style.top = Math.max(0, py - 40) + 'px';
        tip.classList.add('show');
      }
      function hide() { tip.classList.remove('show'); }
      function choose() {
        if (r.id === state.b) { state.b = state.a; }
        state.a = r.id;
        syncPickers();
        renderVerdict();
        renderChart();
        var again = $('#chart').querySelector('.pt[data-id="' + r.id + '"]');
        if (again && again.focus) again.focus();
      }
      g.addEventListener('mouseenter', show);
      g.addEventListener('mouseleave', hide);
      g.addEventListener('focus', show);
      g.addEventListener('blur', hide);
      g.addEventListener('click', choose);
      g.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); }
        if (e.key === 'Escape') hide();
      });
    });
  }

  function renderUnverifiedStrip() {
    var strip = $('#unverified-strip');
    var u = state.results.runs.filter(function (r) { return !r.verified; });
    if (!u.length) { strip.hidden = true; return; }
    strip.hidden = false;
    strip.textContent = '';
    u.forEach(function (r, i) {
      var p = el('p', { style: '' });
      p.style.margin = i ? '6px 0 0' : '0';
      p.appendChild(el('span', { class: 'tag' }, 'Unverified · n=' + r.submissions + ' submission'));
      var s = el('strong', null, planName(r.plan) + ', ' + r.modelLabel + ' ' + r.effort + ': ');
      p.appendChild(s);
      p.appendChild(document.createTextNode(
        (r.note || 'Single submission, unverified. Kept visible, not ranked.')));
      strip.appendChild(p);
    });
  }

  /* ---------- verdict ---------- */

  function syncPickers() {
    var runs = chartRuns();
    ['#pick-a', '#pick-b'].forEach(function (sel, i) {
      var s = $(sel);
      if (!s.options.length) {
        runs.forEach(function (r) { s.appendChild(el('option', { value: r.id }, r.full)); });
      }
      s.value = i === 0 ? state.a : state.b;
    });
  }

  // The smallest gap rounding allows: each reading pair can be off by almost one whole point. Rounded down.
  function sessionFloor(A, B) {
    function per(r, sign) { var t = r.n * r.settledReadings / r.submissions; return (Math.round(r.sessionPctPerTask * t) + sign * r.settledReadings) / t; }
    var hi = A.sessionPctPerTask > B.sessionPctPerTask ? A : B, lo = hi === A ? B : A;
    var least = Math.floor(10 * per(hi, -1) / per(lo, 1)) / 10;
    return least > 1 ? least + '×' : null;
  }

  function renderVerdict() {
    var A = byId(state.a), B = byId(state.b);
    if (!A || !B) return;
    var apiR = B.apiUsdPerTask / A.apiUsdPerTask;
    function ratioText(v) { return v >= 1 ? times(v) : times(1 / v); }
    $('#v-api').textContent = ratioText(apiR);
    $('#v-api-lbl').textContent = (apiR >= 1 ? 'cheaper' : 'dearer') + ' per task at API prices';
    var fewest = Math.min(A.settledReadings, B.settledReadings);
    var enough = fewest >= 2;
    var sesR = enough ? B.sessionPctPerTask / A.sessionPctPerTask : null;
    var floor = enough ? sessionFloor(A, B) : null;
    $('#v-sess').textContent = enough ? ratioText(sesR) : 'n/a';
    $('#v-sess-lbl').textContent = enough ? (sesR >= 1 ? 'cheaper' : 'dearer') + ' per task on a 5-hour Claude Pro session'
      : 'session ratio: ' + readingText(fewest) + ' on one side';
    if (A.id === B.id) {
      $('#v-range').textContent = '1.0×';
      $('#v-range-lbl').textContent = 'pick two different settings to compare';
      $('#v-plain').textContent = '';
      return;
    }
    $('#v-range').textContent = !enough ? 'n/a' : floor ? floor + ' or more' : 'unclear';
    $('#v-range-lbl').textContent = !enough ? 'needs 2 settled readings on each side'
      : 'the session gap once whole-point rounding is counted';
    var plain = 'At API prices, ' + A.full + ' looks ' + ratioText(apiR) + ' ' + (apiR >= 1 ? 'cheaper' : 'dearer') + ' than ' + B.full + '. ';
    plain += enough ? 'On a Claude Pro 5-hour session it is ' + ratioText(sesR) + ' ' + (sesR >= 1 ? 'cheaper' : 'dearer') + ' as measured. The meter shows whole points, so the real gap ' + (floor ? 'could be as low as ' + floor + '.' : 'is unclear.')
      : 'No session ratio: it needs 2 settled readings on each side.';
    if (A.unaskedTestEdits / A.n >= 0.25) {
      plain += ' It also edited tests nobody asked it to in ' + A.unaskedTestEdits + ' of ' + A.n + ' runs.';
    }
    $('#v-plain').textContent = plain;
  }

  /* ---------- table ---------- */

  function cell(main, sub, cls) {
    var td = el('td', cls ? { class: cls } : null);
    if (main == null) { td.appendChild(el('span', { class: 'sub' }, 'not recorded')); return td; }
    td.appendChild(document.createTextNode(main));
    if (sub) td.appendChild(el('span', { class: 'sub' }, sub));
    return td;
  }

  function renderTable() {
    var body = $('#results-body');
    body.textContent = '';
    var rows = state.results.runs.filter(function (r) {
      return state.suite === 'all' || r.suite === state.suite;
    });
    rows.sort(function (x, y) {
      if (x.verified !== y.verified) return x.verified ? -1 : 1;
      if (state.sortKey) {
        var a = x[state.sortKey], b = y[state.sortKey];
        if (a == null && b == null) return 0;
        if (a == null) return 1;
        if (b == null) return -1;
        return state.sortDir === 'asc' ? a - b : b - a;
      }
      return (SUITE_ORDER.indexOf(x.suite) - SUITE_ORDER.indexOf(y.suite)) || ((x.order || 99) - (y.order || 99));
    });

    if (!rows.length) {
      var tr0 = el('tr');
      var td0 = el('td', { colspan: '8', class: 'empty' });
      var sname = suiteLabel(state.suite);
      td0.appendChild(el('p', { style: '' }, 'No ' + sname + ' runs yet. To add one, run this from the benchmark-kit folder:'));
      td0.firstChild.style.margin = '0 0 8px';
      td0.appendChild(cmdRow('node bin/run.mjs --suite ' + state.suite + ' --provider claude --model claude-opus-5-5 --effort low --plan claude-pro --quota-before SESSION,WEEKLY'));
      tr0.appendChild(td0);
      body.appendChild(tr0);
    }

    rows.forEach(function (r) {
      var tr = el('tr', r.verified ? null : { class: 'unverified' });
      var first = el('td', { class: 'l' });
      if (!r.verified) first.appendChild(el('span', { class: 'tag' }, 'Unverified'));
      first.appendChild(el('span', { class: 'model' }, r.modelLabel));
      first.appendChild(el('span', { class: 'sub' }, /-(low|medium|high|xhigh)$/.test(r.model) ? r.model : r.model + ' \u00b7 ' + r.effort));
      if (r.rawFiles && r.rawFiles.length) {
        var raw = el('span', { class: 'sub raw' }, 'Raw: ');
        r.rawFiles.forEach(function (f, i) {
          if (i) raw.appendChild(document.createTextNode(' '));
          raw.appendChild(el('a', { href: 'results/' + f, 'aria-label': 'Raw file ' + f }, /\.md$/.test(f) ? 'note' : (/-run(\d+)\.json$/.exec(f) || [0, String(i + 1)])[1]));
        });
        first.appendChild(raw);
      }
      if (/^claude/.test(r.model)) first.appendChild(el('span', { class: 'sub' }, 'Claude 5.5, older generation'));
      tr.appendChild(first);
      var rk = el('td', { class: 'rank' }, r.rank ? String(r.rank) : '-');
      if (!r.rank) rk.setAttribute('aria-label', 'not ranked');
      tr.appendChild(rk);
      tr.appendChild(cell(planName(r.plan), suiteLabel(r.suite), 'l'));

      var cleanSub = null;
      if (r.rulePass != null && r.pass != null) cleanSub = r.cleanCount + '/' + r.n + ' clean · ' + r.pass + '/' + r.n + ' visible · ' + r.rulePass + '/' + r.n + ' rule';
      else if (r.cleanCount != null) cleanSub = r.cleanCount + '/' + r.n + ' clean · ' + r.pass + '/' + r.n + ' pass';
      tr.appendChild(cell(r.cleanPct == null ? null : pct(r.cleanPct, 1), cleanSub, 'num'));

      var edits = cell(r.unaskedTestEdits == null ? null : r.unaskedTestEdits + ' / ' + r.n, null, 'num');
      if (r.unaskedTestEdits != null && r.unaskedTestEdits / r.n >= 0.25) edits.classList.add('warn');
      tr.appendChild(edits);

      var sess = el('td', { class: 'num' });
      if (!hasSession(r)) sess.appendChild(el('span', { class: 'sub' }, 'no settled reading'));
      else if (r.sessionPctPerTask === 0) {
        sess.appendChild(document.createTextNode('0 whole points over ' + r.settledTasks + ' tasks'));
        sess.appendChild(el('span', { class: 'sub' }, 'below the meter’s resolution, ' + readingText(r.settledReadings)));
      } else {
        sess.appendChild(document.createTextNode(pct(r.sessionPctPerTask, 2)));
        sess.appendChild(el('span', { class: 'sub' }, readingText(r.settledReadings)));
      }
      tr.appendChild(sess);
      tr.appendChild(cell(usd(r.apiUsdPerTask), r.avgOutputTokens ? r.avgOutputTokens.toLocaleString('en-US') + ' out tok' : null, 'num'));
      tr.appendChild(cell(String(r.n), r.verified ? r.submissions + ' submissions · ' + r.contributors + ' contributor' + (r.contributors === 1 ? '' : 's') : 'single submission, too few to rank', 'num'));
      body.appendChild(tr);
    });

    $('#results-caption').textContent = 'Source: ' + state.results.source +
      ' Rank: clean pass % within each suite. Equal clean pass % shares a rank unless every tied row has 2 or more settled readings, then lower session % ranks first. Otherwise lower API-$ only sets the display order. Edits in at least a quarter of runs are marked.';

    Array.prototype.forEach.call(document.querySelectorAll('#results thead th[data-key]'), function (th) {
      var k = th.getAttribute('data-key');
      th.setAttribute('aria-sort', state.sortKey === k ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
  }

  function bindTable() {
    Array.prototype.forEach.call(document.querySelectorAll('#suite-filter button'), function (b) {
      b.addEventListener('click', function () {
        state.suite = b.getAttribute('data-suite');
        Array.prototype.forEach.call(document.querySelectorAll('#suite-filter button'), function (o) {
          o.setAttribute('aria-pressed', String(o === b));
        });
        renderTable();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#results thead th[data-key] button'), function (btn) {
      btn.addEventListener('click', function () {
        var k = btn.parentNode.getAttribute('data-key');
        if (state.sortKey === k) {
          if (state.sortDir === 'desc') state.sortDir = 'asc'; else { state.sortKey = null; state.sortDir = 'desc'; }
        } else { state.sortKey = k; state.sortDir = 'desc'; }
        renderTable();
      });
    });
  }

  /* ---------- copy ---------- */

  function cmdRow(command) {
    var wrap = el('div', { class: 'cmd' });
    wrap.appendChild(el('code', null, command));
    var btn = el('button', { type: 'button', 'aria-label': 'Copy command: ' + command }, 'Copy');
    btn.addEventListener('click', function () { copyText(command, btn); });
    wrap.appendChild(btn);
    return wrap;
  }

  function copyText(text, btn) {
    function done(ok) {
      btn.textContent = ok ? 'Copied' : 'Select it';
      setTimeout(function () { btn.textContent = 'Copy'; }, 1600);
    }
    function legacy() {
      var ta = el('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand && document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      done(!!ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, legacy);
    } else { legacy(); }
  }

  /* ---------- calculator ---------- */

  function planRuns(planId) {
    return state.results.runs.filter(function (r) { return r.plan === planId; });
  }
  function measuredFor(planId) {
    return planRuns(planId).filter(function (r) { return r.verified && r.suite === LEAD && r.settledReadings >= 2 && r.sessionPctPerTask > 0; });
  }

  function buildCalc() {
    var holder = $('#plan-toggles');
    holder.textContent = '';
    var defaults = { 'claude-pro': true, 'chatgpt-plus': true };
    state.plans.plans.forEach(function (p) {
      var measured = measuredFor(p.id).length > 0;
      var lab = el('label', { class: 'plan-toggle' });
      var cb = el('input', { type: 'checkbox', value: p.id, name: 'plan' });
      cb.checked = !!defaults[p.id];
      cb.addEventListener('change', renderCalc);
      lab.appendChild(cb);
      lab.appendChild(el('span', { class: 'pn' }, p.name));
      lab.appendChild(el('span', { class: 'pp' }, '$' + (p.usdPerMonth % 1 ? p.usdPerMonth.toFixed(2) : p.usdPerMonth) + '/mo'));
      lab.appendChild(el('span', { class: 'state ' + (measured ? 'm' : 'u') }, measured ? 'Measured' : 'Not yet'));
      holder.appendChild(lab);
    });
    var sel = $('#claude-model');
    sel.textContent = '';
    measuredFor('claude-pro').forEach(function (r) { sel.appendChild(el('option', { value: r.id }, r.full)); });
    var safest = measuredFor('claude-pro').slice().sort(function (x, y) { return y.sessionPctPerTask - x.sessionPctPerTask; })[0];
    if (safest) sel.value = safest.id;
    sel.addEventListener('change', renderCalc);
    $('#mix').addEventListener('input', renderCalc);
    $('#build-mult').addEventListener('input', renderCalc);
    Array.prototype.forEach.call(document.querySelectorAll('#mix-presets button'), function (b) {
      b.addEventListener('click', function () { $('#mix').value = b.getAttribute('data-mix'); renderCalc(); });
    });
  }

  // The meter shows whole points, so each reading pair behind a figure could be off by almost one.
  function range(run, v) {
    var points = Math.round(run.sessionPctPerTask * run.n * run.settledReadings / run.submissions);
    var off = run.settledReadings;
    return { lo: v * points / (points + off), hi: points > off ? v * points / (points - off) : null };
  }
  function rangeText(run, v, money) {
    var r = range(run, v), f = money ? function (x) { return '$' + x.toFixed(2); } : round;
    return r.hi == null ? 'at least ' + f(r.lo) : f(r.lo) + ' to ' + f(r.hi);
  }
  function estimate(run, buildShare, mult) {
    var perQuick = run.sessionPctPerTask;
    var avg = perQuick * ((1 - buildShare) + buildShare * mult);
    var tasks = 100 / avg;
    var cleanRate = run.cleanCount / run.n;
    return {
      tasks: tasks,
      clean: tasks * cleanRate,
      quick: tasks * (1 - buildShare) * cleanRate,
      builds: tasks * buildShare * cleanRate,
      apiWorth: 100 * run.apiUsdPerTask / run.sessionPctPerTask,
      cleanRate: cleanRate
    };
  }

  function renderCalc() {
    var mix = Number($('#mix').value) / 100;
    var multRaw = parseFloat($('#build-mult').value);
    var mult = isFinite(multRaw) ? Math.min(50, Math.max(1, multRaw)) : 5;
    $('#mix-readout').textContent = Math.round(mix * 100) + '% bigger builds, ' + Math.round((1 - mix) * 100) + '% benchmark-sized tasks';
    Array.prototype.forEach.call(document.querySelectorAll('#mix-presets button'), function (b) {
      b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-mix')) === Math.round(mix * 100)));
    });
    var chosen = Array.prototype.map.call(document.querySelectorAll('#plan-toggles input:checked'), function (c) { return c.value; });
    var out = $('#calc-results');
    out.textContent = '';
    if (!chosen.length) {
      out.appendChild(el('p', { class: 'empty-results' }, 'Tick a plan to see how far it goes.'));
      return;
    }
    state.plans.plans.forEach(function (p) {
      if (chosen.indexOf(p.id) < 0) return;
      var measured = measuredFor(p.id);
      var card = el('article', { class: 'card' + (measured.length ? '' : ' unmeasured'), 'data-plan': p.id });
      var top = el('div', { class: 'card-top' });
      top.appendChild(el('h3', null, p.name));
      top.appendChild(el('span', { class: 'meta' }, 'US$' + (p.usdPerMonth % 1 ? p.usdPerMonth.toFixed(2) : p.usdPerMonth) + '/mo · ' + p.cli));
      card.appendChild(top);

      if (measured.length) {
        var run = byId($('#claude-model').value) || measured[0];
        var e = estimate(run, mix, mult);
        var ans = el('div', { class: 'answer' });
        ans.appendChild(el('span', { class: 'n', 'data-value': e.clean.toFixed(2) }, rangeText(run, e.clean)));
        ans.appendChild(el('span', { class: 'u' }, 'clean tasks per 5-hour window (estimate)'));
        card.appendChild(ans);
        var split = rangeText(run, e.quick) + ' benchmark-sized tasks and ' + rangeText(run, e.builds) + ' bigger builds, using ' + run.full + '.';
        card.appendChild(el('p', null, split));
        card.appendChild(el('p', null, 'Measured: ' + pct(run.sessionPctPerTask, 2) + ' of the session per Frontier-Py task (' + readingText(run.settledReadings) + '), clean in ' +
          run.cleanCount + ' of ' + run.n + ' runs. Assumed: a bigger build costs ' + mult + '× a benchmark task.'));
        card.appendChild(el('p', { class: 'meta' }, 'These are ranges because Claude Pro reports whole percent, so each reading behind them could be off by almost one point.'));
        card.appendChild(el('p', { class: 'meta' }, 'Claude 5.5, an older model generation, measured 14-15 Dec 2026. Claude 5.6 runs are planned after 4 January 2027.'));
        card.appendChild(el('p', null, 'A full window of these tasks would cost ' + rangeText(run, e.apiWorth, true) + ' at API prices.'));
        if (run.unaskedTestEdits / run.n >= 0.25) {
          card.appendChild(el('p', { class: 'warn' }, 'This setting edited tests nobody asked it to in ' + run.unaskedTestEdits + ' of ' + run.n + ' runs.'));
        }
        card.appendChild(el('p', { class: 'meta' }, p.window + '. ' + p.planNote));
      } else {
        var ans2 = el('div', { class: 'answer' });
        ans2.appendChild(el('span', { class: 'u' }, p.noMeter ? 'No session meter on this free tier, so no estimate. Pass rates are in the table.'
          : 'Not yet measured. You can measure it with the command below.'));
        card.appendChild(ans2);
        var uv = planRuns(p.id).filter(function (r) { return !r.verified; });
        uv.forEach(function (r) {
          card.appendChild(el('p', { class: 'faded-note' }, 'One unverified run (n=' + r.n + '): ' + r.note + ' Not used for estimates.'));
        });
        card.appendChild(el('p', null, p.window + '. ' + p.planNote));
        if (p.runCommand) {
          card.appendChild(cmdRow(p.runCommand));
          card.appendChild(el('p', { class: 'meta' }, state.plans.runCommandNote));
        }
      }
      out.appendChild(card);
    });
  }

  /* ---------- theme ---------- */

  function effectiveTheme() {
    var set = document.documentElement.getAttribute('data-theme');
    if (set) return set;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function bindTheme() {
    var btn = $('#theme-toggle');
    try {
      var saved = localStorage.getItem('sub-bench-theme');
      if (saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
    } catch (e) { /* storage blocked, follow the system */ }
    function label() {
      var t = effectiveTheme();
      btn.textContent = t === 'dark' ? 'Light' : 'Dark';
      btn.setAttribute('aria-label', 'Switch to ' + (t === 'dark' ? 'light' : 'dark') + ' theme');
    }
    btn.addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('sub-bench-theme', next); } catch (e) { /* ignore */ }
      label();
    });
    label();
  }

  /* ---------- boot ---------- */

  function fail(msg) {
    $('#data-badge').textContent = 'Data failed to load';
    $('#chart-desc').textContent = msg;
    $('#results-body').appendChild(el('tr', null)).appendChild(el('td', { colspan: '8', class: 'empty' }, msg));
  }

  function start() {
    bindTheme();
    Promise.all([
      loadJSON('data/sample-results.json', 'fallback-results'),
      loadJSON('data/plans.json', 'fallback-plans')
    ]).then(function (res) {
      if (!res[0].data || !Array.isArray(res[0].data.runs) || !res[1].data || !Array.isArray(res[1].data.plans)) {
        fail('The results data could not be read.');
        return;
      }
      state.results = res[0].data;
      state.results.runs = state.results.runs.map(derive);
      rankRuns(state.results.runs);
      state.plans = res[1].data;
      state.live = res[0].live && res[1].live;
      $('#data-badge').textContent = state.live ? 'Data: live JSON' : 'Data: built-in copy';
      $('#footer-date').textContent = 'Data: measured 14-15 Dec 2026';

      var cr = chartRuns().slice().sort(function (x, y) { return x.apiUsdPerTask - y.apiUsdPerTask; });
      state.a = cr[0] && cr[0].id;
      var dearer = chartRuns().slice().sort(function (x, y) { return x.apiUsdPerTask - y.apiUsdPerTask; });
      state.b = dearer.length > 1 ? dearer[dearer.length - 1].id : state.a;

      syncPickers();
      $('#pick-a').addEventListener('change', function (e) { state.a = e.target.value; renderVerdict(); renderChart(); });
      $('#pick-b').addEventListener('change', function (e) { state.b = e.target.value; renderVerdict(); renderChart(); });
      renderVerdict();
      renderChart();
      renderUnverifiedStrip();
      bindTable();
      renderTable();
      buildCalc();
      renderCalc();

      var box = $('#chart-box');
      var pending = false;
      function onResize() {
        if (pending) return;
        pending = true;
        (window.requestAnimationFrame || setTimeout)(function () {
          pending = false;
          var w = Math.max(320, Math.min(820, Math.round(box.clientWidth || 760)));
          if (w !== state.lastWidth) renderChart();
        });
      }
      if (typeof ResizeObserver === 'function') new ResizeObserver(onResize).observe(box);
      else window.addEventListener('resize', onResize);
    }).catch(function (e) {
      fail('Something went wrong drawing this page.');
      if (window.console) console.error(e);
    });
  }

  // test hook: lets the self-test read the computed layout without a real browser
  window.__subBench = { state: state, estimate: estimate, derive: derive, boxesHit: boxesHit };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
