/* motion.js - UI motion on top of app.js and control.js without changing them: it wraps renderOverlay, openSheet,
   closeSheet, render, renderVitals and ACT.themeCycle. Overlays and sheets animate in and out (a closed one stays
   behind for a moment as an inert, id-less "ghost"), view switches slide in, changed live numbers roll, dismissed
   toasts slide away and close their gap, theme changes cross-fade. The look lives in motion.css.
   Also: live data flow, the loading hierarchy (logo loader, skeleton reveal, busy buttons, background hairline) and
   chart resizing; every duration, curve, stagger and wait comes from the motion tokens (motion.css :root, window.MOTION).
   Settings › Reduce motion (html.reduce-motion) turns all of it off. Load after every other script. */
(() => {
  const still = () => document.documentElement.classList.contains('reduce-motion');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // motion tokens: read once from motion.css (:root --m-*), so CSS and JS share one set of numbers
  const M = (() => {
    const cs = getComputedStyle(document.documentElement);
    const v = (n, d) => cs.getPropertyValue(n).trim() || d;
    const t = (n, d) => { const x = v(n, ''); return x ? parseFloat(x) * (/ms$/.test(x) ? 1 : 1000) : d; };
    return {
      ease: { out: v('--m-out', 'cubic-bezier(.16, 1, .3, 1)'), in: v('--m-in', 'cubic-bezier(.5, 0, .75, 0)'), mech: v('--m-mech', 'cubic-bezier(.7, 0, .2, 1)') },
      t: { xs: t('--m-t-xs', 100), s: t('--m-t-s', 160), m: t('--m-t-m', 280), l: t('--m-t-l', 420), xl: t('--m-t-xl', 700) },
      stagger: t('--m-stagger', 28),
      wait: { inline: t('--m-wait-inline', 150), section: t('--m-wait-section', 220), bg: t('--m-wait-bg', 350) },
      on: () => !still() && !reduced.matches && !document.documentElement.classList.contains('booting'), // nothing to see while booting
    };
  })();
  window.MOTION = M;
  const MOTION = ['m-enter', 'm-leave'];
  // what an overlay child "is", so a re-render of the same overlay does not replay its entrance
  const keyOf = (el) => {
    const cls = (n) => [...n.classList].filter((c) => !MOTION.includes(c)).join('.');
    const p = el.firstElementChild;
    return cls(el) + '|' + el.id + '|' + (p ? cls(p) + '|' + (p.getAttribute('aria-label') || '') : '');
  };
  const replay = (el, cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };
  const settle = (el) => Promise.race([
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))),
    new Promise((r) => setTimeout(r, 700)),
  ]);

  // a closed overlay, put back as a non-interactive copy that plays m-leave and removes itself
  function ghost(el, parent, before) {
    if (still() || el.querySelector('iframe, video, audio, embed, object')) return; // re-inserting media reloads it
    el.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    el.querySelectorAll('[role], [aria-modal], [data-act]').forEach((n) => { n.removeAttribute('role'); n.removeAttribute('aria-modal'); n.removeAttribute('data-act'); });
    el.removeAttribute('data-act');
    el.classList.remove('m-enter');
    el.classList.add('m-leave');
    el.inert = true;
    el.setAttribute('aria-hidden', 'true');
    parent.insertBefore(el, before || null);
    settle(el).then(() => el.remove());
  }

  /* ---- #overlay: menus, palette, dialogs, help, the file preview, the folder picker, the drop zone */
  const renderOverlay0 = renderOverlay;
  renderOverlay = function () {
    const box = document.getElementById('overlay');
    const before = new Map();
    for (const el of box.children) if (!el.classList.contains('m-leave')) before.set(keyOf(el), el);
    const r = renderOverlay0.apply(this, arguments);
    const now = new Set();
    for (const el of box.children) {
      const k = keyOf(el);
      now.add(k);
      if (!before.has(k) && !still()) el.classList.add('m-enter');
    }
    for (const [k, el] of before) if (!now.has(k)) ghost(el, box);
    markBusy(box);
    return r;
  };

  /* ---- #sheet forms (control.js). A sheet ghost keeps id="sheet" for its styles, so the live sheet goes in front of it */
  const isGhost = (el) => el && el.classList.contains('m-leave');
  const openSheet0 = openSheet, closeSheet0 = closeSheet;
  closeSheet = function () {
    const el = document.getElementById('sheet');
    if (isGhost(el)) return;
    const r = closeSheet0.apply(this, arguments);
    if (el && !el.isConnected) ghost(el, document.body);
    return r;
  };
  ACT.sheetClose = closeSheet;
  openSheet = function () {
    const r = openSheet0.apply(this, arguments);
    const live = [...document.querySelectorAll('body > #sheet')].find((n) => !isGhost(n));
    if (live) {
      const first = [...document.querySelectorAll('body > #sheet')].find(isGhost);
      if (first && first.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING) {
        const f = document.activeElement;
        document.body.insertBefore(live, first);
        if (f && live.contains(f)) f.focus();
      }
      if (!still()) live.classList.add('m-enter');
    }
    return r;
  };

  /* ---- live flow (Settings › Appearance › Smooth live updates, html.flow-off = off). The 1 s redraw patches the DOM in
     place (morph), so every element below is the same node from one update to the next: we remember what each one showed
     and ease from there to what the redraw just wrote. Only transforms, clip-path, opacity and SVG/text writes. */
  const flowOn = () => !still() && !reduced.matches && !document.documentElement.classList.contains('flow-off');
  const OUT_E = M.ease.out;
  const ease = (t) => 1 - Math.pow(1 - t, 3);

  // one rAF loop for every running tween; a tween is { el, key, from, to, dur, t0, draw(el, v) } with v from -> to
  const tweens = new Map();
  let rafId = 0;
  function tween(el, key, from, to, dur, draw) {
    if (!el.__fk) el.__fk = Math.random().toString(36).slice(2);
    tweens.set(el.__fk + key, { el, from, to, dur, t0: performance.now(), draw });
    if (!rafId) rafId = requestAnimationFrame(step);
  }
  function step(now) {
    for (const [k, t] of tweens) {
      const p = Math.min(1, (now - t.t0) / t.dur), e = ease(p);
      if (!t.el.isConnected) { tweens.delete(k); continue; }
      t.draw(t.el, t.from.map ? t.from.map((v, i) => v + (t.to[i] - v) * e) : t.from + (t.to - t.from) * e, p);
      if (p >= 1) tweens.delete(k);
    }
    rafId = tweens.size ? requestAnimationFrame(step) : 0;
  }
  const tweenOf = (el, key) => tweens.get((el.__fk || '') + key);

  // SVG point lists: "x,y x,y ..."; a polygon area carries a corner point before and after the data
  const parsePts = (s) => (s || '').trim().split(/\s+/).filter(Boolean).map((p) => p.split(',').map(Number));
  const ptsStr = (xs, ys) => xs.map((x, i) => x.toFixed(1) + ',' + ys[i].toFixed(1)).join(' ');
  const shapeData = (el) => {
    const p = parsePts(el.getAttribute('points'));
    const area = el.tagName === 'polygon' && p.length > 2;
    const d = area ? p.slice(1, -1) : p;
    return { pre: area ? p[0].join(',') + ' ' : '', post: area ? ' ' + p[p.length - 1].join(',') : '', xs: d.map((q) => q[0]), ys: d.map((q) => q[1]) };
  };
  // how many samples did the series move left? (old[i + s] == new[i]); -1 when it did not just move
  function shiftOf(oldYs, newYs) {
    const n = newYs.length;
    if (oldYs.length !== n || n < 8) return -1;
    for (let s = 0; s <= 3; s++) {
      let same = 0;
      for (let i = 0; i + s < n; i++) if (Math.abs(oldYs[i + s] - newYs[i]) < .15) same++;
      if (same >= (n - s) * .9) return s;
    }
    return -1;
  }
  const last = new WeakMap(); // element -> what the previous redraw wrote (targets, never mid-tween values)
  function easeShape(el, s) {
    const now = shapeData(el), prev = last.get(el);
    last.set(el, now);
    if (!prev || prev.ys.length !== now.ys.length) return;
    if (s === 0 && prev.ys.every((y, i) => y === now.ys[i])) return; // a redraw without new data (hover): let a running tween finish
    const from = now.ys.map((y, i) => (prev.ys[i + s] ?? y));
    const running = tweenOf(el, 'pts');
    if (running && s === 0) from.forEach((_, i) => { from[i] = running.from[i] + (running.to[i] - running.from[i]) * ease(Math.min(1, (performance.now() - running.t0) / running.dur)); });
    if (from.every((y, i) => Math.abs(y - now.ys[i]) < .05)) return;
    el.setAttribute('points', now.pre + ptsStr(now.xs, from) + now.post);
    tween(el, 'pts', from, now.ys, M.t.l, (e, ys) => e.setAttribute('points', now.pre + ptsStr(now.xs, ys) + now.post));
  }
  // slide elements from s samples to the right back into place; a running glide's remaining distance is carried over
  const glides = new WeakMap();
  function glide(els, s, n, dur, easing) {
    const lead = els[0];
    let off = s / (n - 1) * 100;
    const g = glides.get(lead);
    if (g && g.anim.playState === 'running') off += g.off * (1 - Math.min(1, g.anim.currentTime / g.dur));
    const anims = els.filter(Boolean).map((el) => el.animate([{ transform: `translateX(${off.toFixed(3)}%)` }, { transform: 'none' }], { duration: dur, easing }));
    glides.set(lead, { anim: anims[0], off, dur });
  }
  const reveal = (el) => el && el.animate([{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], { duration: M.t.xl, easing: OUT_E });
  // a chart that appears for the first time morphs up out of its baseline (the same point tween as a range morph)
  // instead of being wiped in; charts without lines (bars) just fade
  function growIn(root) {
    if (!root) return;
    const svgs = root.tagName === 'svg' ? [root] : [...root.querySelectorAll('svg')];
    for (const svg of svgs) {
      const vb = svg.viewBox && svg.viewBox.baseVal, H = vb && vb.height ? vb.y + vb.height : 0;
      const shapes = [...svg.querySelectorAll('polyline, polygon')];
      if (!H || !shapes.length) { svg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: M.t.l, easing: OUT_E }); continue; }
      shapes.forEach((el) => {
        const now = shapeData(el);
        last.set(el, now);
        if (!now.xs.length) return;
        const from = now.xs.map(() => H);
        el.setAttribute('points', now.pre + ptsStr(now.xs, from) + now.post);
        tween(el, 'pts', from, now.ys, M.t.xl, (e, ys) => e.setAttribute('points', now.pre + ptsStr(now.xs, ys) + now.post));
      });
      svg.querySelectorAll('line.avg').forEach((el) => {
        const y = +el.getAttribute('y1');
        last.set(el, y);
        tween(el, 'y', H, y, M.t.xl, (e, v) => { e.setAttribute('y1', v.toFixed(1)); e.setAttribute('y2', v.toFixed(1)); });
      });
    }
  }

  // Range switches on the traffic chart: the lines stretch and compress from what the chart showed into the new shape
  // (old graph -> breathing skeleton -> new graph, or old graph -> new graph when the range was cached). The old line
  // is read at the new line's x positions, so point counts may differ. Same viewBox on both sides.
  const TC_SHAPES = ['polyline.lt', 'polyline.bwline', 'polygon.ar'];
  function sampleY(d, x) {
    const xs = d.xs, n = xs.length;
    if (!n) return 0;
    if (x <= xs[0]) return d.ys[0];
    if (x >= xs[n - 1]) return d.ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
    const f = (x - xs[lo]) / ((xs[hi] - xs[lo]) || 1);
    return d.ys[lo] + (d.ys[hi] - d.ys[lo]) * f;
  }
  function morphFrom(el, prev, dur) {
    const now = shapeData(el);
    last.set(el, now);
    if (!prev || !prev.xs.length || !now.xs.length) return;
    const from = now.xs.map((x) => sampleY(prev, x));
    el.setAttribute('points', now.pre + ptsStr(now.xs, from) + now.post);
    tween(el, 'pts', from, now.ys, dur, (e, ys) => e.setAttribute('points', now.pre + ptsStr(now.xs, ys) + now.post));
  }
  // what the traffic chart shows right now (mid-tween values included: they are what is on screen)
  function tcSnap(main) {
    const plot = main.querySelector('.tc-plot');
    if (!plot) return null;
    const els = TC_SHAPES.map((s) => plot.querySelector(s));
    const avg = plot.querySelector('line.avg');
    const body = plot.closest('.tc-body');
    return { els, shapes: els.map((el) => el && shapeData(el)), avg: avg ? +avg.getAttribute('y1') : null,
      loading: plot.classList.contains('tc-plot-loading'), range: (plot.dataset.flow || '').split('|')[0],
      axes: body ? [...body.querySelectorAll('.tc-xlflow, .tc-yl, .tc-yr')].map((e) => e.textContent).join('|') : '' };
  }
  function tcMorph(main, prev, hosts) {
    const plot = main.querySelector('.tc-plot');
    if (!plot || !prev) return;
    const els = TC_SHAPES.map((s) => plot.querySelector(s));
    const loading = plot.classList.contains('tc-plot-loading'), range = (plot.dataset.flow || '').split('|')[0];
    if (!els[0] || loading === prev.loading && range === prev.range) return; // same range: the live flow handles it
    if (loading && prev.loading) return;                                    // skeleton -> skeleton: keep breathing
    els.forEach((el, i) => el && morphFrom(el, prev.shapes[i], M.t.xl));
    const avg = plot.querySelector('line.avg');
    if (avg) {
      const y = +avg.getAttribute('y1');
      last.set(avg, y);
      if (prev.avg != null && Math.abs(prev.avg - y) > .05) tween(avg, 'y', prev.avg, y, M.t.xl, (e, v) => { e.setAttribute('y1', v.toFixed(1)); e.setAttribute('y2', v.toFixed(1)); });
    }
    // the faint skeleton becomes the solid graph: the plotted layer fades up while the lines settle
    if (!loading && prev.loading) plot.querySelector('.tc-flow')?.animate([{ opacity: .35 }, { opacity: 1 }], { duration: M.t.l, easing: OUT_E });
    const body = plot.closest('.tc-body');
    const axes = body ? [...body.querySelectorAll('.tc-xlflow, .tc-yl, .tc-yr')] : [];
    if (axes.map((e) => e.textContent).join('|') !== prev.axes) axes.forEach((e) => e.animate([{ opacity: 0 }, { opacity: 1 }], { duration: M.t.m, easing: OUT_E }));
    plot.__morphed = true;                                // flowCharts: no left-to-right wipe on top of this
    if (loading) seenGhost.add(plot);                    // the skeleton grew out of the old graph: no mask sweep
    if (hosts) hosts.delete(plot.closest('.panel, .big, .vital, section, .tf-loading'));
  }

  const flowMeta = new WeakMap();
  const liveGap = { at: 0, ms: 0 };
  function flowCharts() {
    const plot = document.querySelector('#main .tc-plot[data-flow]');
    if (plot) {
      const [range, t0, stp, n] = plot.dataset.flow.split('|');
      const prev = flowMeta.get(plot), meta = { range, t0: +t0, step: +stp, n: +n };
      flowMeta.set(plot, meta);
      const flow = plot.querySelector('.tc-flow');
      const shapes = [...plot.querySelectorAll('.tc-flow svg :is(polyline, polygon)')];
      const avg = plot.querySelector('.tc-flow svg line.avg');
      if (!prev || prev.range !== range) {
        // after a range morph (tcMorph) the lines still stand at the tween's start: morphFrom already stored the
        // final shape, and storing the start here made the next poll morph the chart a second time
        if (!plot.__morphed) shapes.forEach((el) => last.set(el, shapeData(el)));
        if (avg) last.set(avg, +avg.getAttribute('y1'));
        if (!plot.__morphed && M.on()) growIn(flow); // behind the boot screen M.enter does it once it shows
        plot.__morphed = false;
      } else if (prev.n === meta.n) {
        const s = Math.round((meta.t0 - prev.t0) / meta.step);
        const ok = s >= 0 && s <= 3 && meta.n >= 20;
        shapes.forEach((el) => easeShape(el, ok ? s : 0));
        if (avg) {
          const y = +avg.getAttribute('y1'), py = last.get(avg);
          last.set(avg, y);
          if (py != null && Math.abs(py - y) > .05) tween(avg, 'y', py, y, M.t.l, (e, v) => { e.setAttribute('y1', v.toFixed(1)); e.setAttribute('y2', v.toFixed(1)); });
        }
        if (ok && s > 0) {
          const body = plot.closest('.tc-body');
          const live = range === 'live';
          // live: the strip moves for as long as updates actually take to arrive (smoothed), so it never stops in between
          const t = performance.now(), gap = t - (liveGap.at || 0);
          liveGap.at = t;
          if (gap > 300 && gap < 4000) liveGap.ms = liveGap.ms ? liveGap.ms * .7 + gap / s * .3 : gap / s;
          glide([flow, body?.querySelector('.tc-xlflow'), body?.querySelector('.tc-lane')], s, meta.n,
            live ? Math.round((liveGap.ms || S.rate || 1000) * s) : M.t.l, live ? 'linear' : OUT_E);
        }
      } else shapes.forEach((el) => last.set(el, shapeData(el)));
    }
    // the health sparklines under the chart: same easing, the shift is read from the data itself
    document.querySelectorAll('#main .big > svg').forEach((svg) => {
      const shapes = [...svg.querySelectorAll('polyline, polygon')];
      if (!last.has(svg)) { last.set(svg, true); shapes.forEach((el) => last.set(el, shapeData(el))); if (M.on()) growIn(svg); return; }
      const line = svg.querySelector('polyline'), prev = line && last.get(line);
      const s = prev ? shiftOf(prev.ys, shapeData(line).ys) : -1;
      shapes.forEach((el) => easeShape(el, Math.max(0, s)));
      if (s > 0) glide([svg], s, prev.ys.length, M.t.l, OUT_E);
    });
  }

  // numbers count from what they showed to their new value (same unit and format only, else they just change)
  const COUNT = '#vitals .val, .kpis .val, .tc-s > b, .big .h800, .net-stat b';
  const NUM = /-?\d[\d,]*(?:\.\d+)?/;
  const shown = new WeakMap(); // element -> { text: last target text, v: number it showed }
  function countUp() {
    document.querySelectorAll(COUNT).forEach((el) => {
      const text = el.textContent, prev = shown.get(el);
      const m = text.match(NUM);
      shown.set(el, { text, v: m ? +m[0].replace(/,/g, '') : null });
      if (!prev || prev.text === text || !m || prev.v == null || prev.text.replace(NUM, '#') !== text.replace(NUM, '#')) return;
      const node = [...el.querySelectorAll('*'), el].flatMap((n) => [...n.childNodes]).find((t) => t.nodeType === 3 && NUM.test(t.data) && t.data.match(NUM)[0] === m[0]);
      if (!node) return;
      const decOf = (s) => ((s.match(NUM) || [''])[0].split('.')[1] || '').length; // in-between values keep the finer of the two precisions
      const to = +m[0].replace(/,/g, ''), dec = Math.max(decOf(text), decOf(prev.text)), commas = m[0].includes(',');
      const running = tweenOf(el, 'n');
      const from = running ? running.from + (running.to - running.from) * ease(Math.min(1, (performance.now() - running.t0) / running.dur)) : prev.v;
      if (from === to) return;
      const fmtN = (v) => { const s = v.toFixed(dec); return commas ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : s; };
      const tail = node.data.slice(node.data.indexOf(m[0]) + m[0].length), head = node.data.slice(0, node.data.indexOf(m[0]));
      tween(el, 'n', from, to, M.t.l, (_, v, p) => { node.data = head + (p >= 1 ? m[0] : fmtN(v)) + tail; });
    });
  }

  // a tile that just turned warning or critical: its severity bar sweeps in once
  const sevSeen = new WeakMap();
  const SEV_RANK = { '': 0, warn: 1, crit: 2 };
  function sevSweep() {
    document.querySelectorAll('#vitals .vital, #main .big').forEach((el) => {
      const sev = el.dataset.sev || '', was = sevSeen.get(el);
      sevSeen.set(el, sev);
      if (was == null || (SEV_RANK[sev] ?? 1) <= (SEV_RANK[was] ?? 1) || document.documentElement.dataset.attn !== 'on') return;
      const c = getComputedStyle(el).getPropertyValue('--sev').trim() || 'currentColor';
      const bar = (w) => el.classList.contains('big') ? `inset 0 ${w}px 0 ${c}` : `inset ${w}px 0 0 ${c}`;
      el.animate([{ boxShadow: bar(0) }, { boxShadow: bar(8), offset: .35 }, { boxShadow: bar(3) }], { duration: M.t.xl, easing: OUT_E });
    });
  }

  /* ---- live numbers: a vitals / KPI value that changed counts (Smooth live updates) or rolls into place */
  function ticks() {
    if (still()) return;
    if (flowOn()) { countUp(); sevSweep(); return; }
    document.querySelectorAll('#vitals .val, .kpis .val').forEach((el) => {
      const t = el.textContent;
      if (el._mv !== undefined && el._mv !== t) replay(el, 'm-tick');
      el._mv = t;
    });
  }
  const renderVitals0 = renderVitals;
  renderVitals = function () { const r = renderVitals0.apply(this, arguments); ticks(); return r; };

  /* ---- site telemetry: ease between measured heights and cross-fade the two layouts */
  let telemetryMotion;
  function stopTelemetryMotion() {
    if (!telemetryMotion) return;
    const { banner, ghost, animations } = telemetryMotion;
    telemetryMotion = null;
    for (const animation of animations) animation.cancel();
    ghost.remove();
    banner.classList.remove('m-telemetry-resizing');
  }
  const telemetryBounds = (banner) => {
    const { height, marginTop, marginLeft, marginRight } = getComputedStyle(banner);
    return { height, marginTop, marginLeft, marginRight };
  };
  const syncTelemetry0 = syncTelemetry;
  syncTelemetry = function (animate = false) {
    const banner = document.getElementById('telemetry'), vitals = document.getElementById('vitals');
    if (!animate || still() || reduced.matches || hubOf(S.view) !== 'site' || banner.hidden || !vitals.childElementCount) {
      stopTelemetryMotion();
      return syncTelemetry0();
    }
    if (banner.hasAttribute('data-compact') === (telemetryOverride ?? telemetryAuto)) return syncTelemetry0();

    const from = telemetryBounds(banner);
    const outgoingOpacity = getComputedStyle(vitals).opacity;
    const incomingOpacity = telemetryMotion ? getComputedStyle(telemetryMotion.ghost).opacity : 0;
    const scrollLeft = vitals.scrollLeft;
    const ghost = vitals.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.inert = true;
    ghost.classList.add('m-telemetry-out');
    stopTelemetryMotion();
    syncTelemetry0();
    const to = telemetryBounds(banner);

    banner.classList.add('m-telemetry-resizing');
    banner.appendChild(ghost);
    ghost.scrollLeft = scrollLeft;
    const timing = { duration: 320, fill: 'both' };
    const resize = banner.animate([from, to], { ...timing, easing: 'cubic-bezier(.33, 0, .2, 1)' });
    // Fade the old labels early so the two layouts only briefly overlap.
    const outgoing = ghost.animate([{ opacity: outgoingOpacity }, { opacity: 0, offset: .42 }, { opacity: 0 }], timing);
    const incoming = vitals.animate([
      { opacity: incomingOpacity }, { opacity: incomingOpacity, offset: .22 }, { opacity: 1, offset: .86 }, { opacity: 1 },
    ], timing);
    telemetryMotion = { banner, ghost, animations: [resize, incoming, outgoing] };
    resize.finished.then(() => {
      if (telemetryMotion?.ghost === ghost) stopTelemetryMotion();
    }, () => {}); // a new toggle or navigation can cancel the animation
  };

  /* ---- loading, by scope (motion.css "loading, by scope") */

  // buttons: an action still running after --m-wait-inline shows the in-button spinner (CSS); the redraw would drop
  // aria-busy, so it is put back after every render. Disabled for clicks while it runs.
  const busyKeys = new Map();
  const BUSY_EL = '.btn, .tbtn, .pill, .icbtn, .seg-row button';
  const bkey = (el) => el.dataset.act + '\u0000' + (el.dataset.arg ?? '');
  function markBusy(root = document) {
    if (!busyKeys.size) return;
    root.querySelectorAll('[data-act]').forEach((el) => {
      if (!el.matches(BUSY_EL)) return;
      if (busyKeys.has(bkey(el))) el.setAttribute('aria-busy', 'true');
      else if (el.getAttribute('aria-busy') === 'true') el.removeAttribute('aria-busy');
    });
  }
  M.busy = (el, promise) => {
    if (!el || !el.matches?.(BUSY_EL)) return promise;
    const k = bkey(el);
    busyKeys.set(k, (busyKeys.get(k) || 0) + 1);
    el.setAttribute('aria-busy', 'true');
    const done = () => {
      const n = (busyKeys.get(k) || 1) - 1;
      if (n > 0) { busyKeys.set(k, n); return; }
      busyKeys.delete(k);
      document.querySelectorAll('[aria-busy="true"]').forEach((b) => { if (bkey(b) === k) b.removeAttribute('aria-busy'); });
    };
    promise.then(done, done);
    return promise;
  };

  // background refreshes: content stays; a request still open after --m-wait-bg shows the header hairline
  let inflight = 0, bgTimer = 0;
  const bgSync = () => {
    clearTimeout(bgTimer); bgTimer = 0;
    if (!inflight) { document.documentElement.classList.remove('m-bg-busy'); return; }
    bgTimer = setTimeout(() => { bgTimer = 0; document.documentElement.classList.toggle('m-bg-busy', inflight > 0 && document.visibilityState === 'visible'); }, M.wait.bg);
  };
  // only what the user just asked for (a click or key press within the last second) counts: the dashboard polls
  // all the time, and a hairline for every poll never stops running
  let userAt = -1e9;
  ['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => { userAt = performance.now(); }, { capture: true, passive: true }));
  const tracked = (fn) => function () {
    const p = fn.apply(this, arguments);
    if (performance.now() - userAt > 1000) return p;
    inflight++;
    if (inflight === 1) bgSync();
    const end = () => { inflight = Math.max(0, inflight - 1); if (!inflight) bgSync(); };
    p.then(end, end);
    return p;
  };
  get = tracked(get);
  post = tracked(post);

  // the logo loader leaves the way it works: its bars slide out along their axes, one after another, and fade.
  // The content underneath is already drawn and usable; the outgoing loader is an inert overlay.
  function loaderExit(loader, main, pose) {
    if (!loader || !M.on() || !loader.__shown) return;
    const lr = loader.__rect, mr = main.getBoundingClientRect(), z = typeof zoomNow === 'number' ? zoomNow : 1;
    if (!lr) return;
    const g = loader.cloneNode(true);
    g.classList.add('m-loader-ghost');
    g.setAttribute('aria-hidden', 'true');
    Object.assign(g.style, { position: 'absolute', left: (lr.left - mr.left) / z + main.scrollLeft + 'px', top: (lr.top - mr.top) / z + main.scrollTop + 'px',
      width: lr.width / z + 'px', height: lr.height / z + 'px', margin: '0', opacity: '1', animation: 'none', pointerEvents: 'none', zIndex: '5' });
    main.appendChild(g);
    const rects = [...g.querySelectorAll('rect')];
    rects.forEach((r, i) => {
      const run = (pose && pose[i]) || 'none';
      r.style.animation = 'none';
      r.animate([{ transform: run === 'none' ? 'translateX(0)' : run, opacity: 1 }, { transform: `translateX(${i % 2 ? -120 : 120}px)`, opacity: 0 }],
        { duration: M.t.m, delay: i * M.stagger, easing: M.ease.in, fill: 'forwards' });
    });
    setTimeout(() => g.remove(), M.t.m + rects.length * M.stagger + 60);
  }

  // skeletons: a skeleton that just appeared is revealed by a slightly slanted mask sweeping left to right. Larger
  // structures go first, smaller parts follow; the delay grows with the position on the page (top-left to
  // bottom-right), so the view looks assembled in reading order. Short overlapping steps, nothing waits for them.
  const GHOSTS = '.tc-plot-loading, .big-outline, .ghost-table, .heat-ghost, .ld-card, .ld-logo, .slabs.ghost, .hist-ghost, .stackbar.ghost, .bl.ghost, .ghost-row, .spark-ghost';
  const MAJOR = '.tc-plot-loading, .big-outline, .ghost-table, .heat-ghost, .ld-card';
  const SWEEP = { maskImage: 'linear-gradient(104deg, #000 40%, transparent 60%)', maskSize: '250% 100%', maskRepeat: 'no-repeat' };
  const sweep = (el, delay, duration) => el.animate([{ ...SWEEP, maskPosition: '100% 0' }, { ...SWEEP, maskPosition: '0% 0' }],
    { duration, delay, easing: M.ease.out, fill: 'backwards' });
  const seenGhost = new WeakSet();
  function revealSkeletons(main) {
    const box = main.getBoundingClientRect();
    const fresh = [];
    for (const el of main.querySelectorAll(GHOSTS)) {
      if (seenGhost.has(el) || el.closest('.tc-status-overlay') || el.matches('.ld-logo')) continue; // the traffic chart's late card and the logo fade in (motion.css)
      seenGhost.add(el);
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > box.top && r.top < box.bottom) fresh.push([el, r]);
    }
    if (!fresh.length || !M.on()) return;
    const x0 = box.left, y0 = box.top;
    fresh.slice(0, 48).forEach(([el, r]) => {
      const minor = !el.matches(MAJOR);
      const delay = Math.min(360, (r.top - y0) * .35 + (r.left - x0) * .12) + (minor ? 3 * M.stagger : 0);
      sweep(el, delay, minor ? M.t.m : M.t.l);
    });
  }
  // and when real content replaces a skeleton, the container's new content sweeps in the same way, quickly
  const ghostHosts = (main) => new Set([...main.querySelectorAll(GHOSTS)].map((g) => g.closest('.panel, .big, .vital, section, .tf-loading') || g.parentElement));
  function fillHosts(hosts) {
    if (!M.on()) return;
    let i = 0;
    for (const h of hosts) {
      if (!h.isConnected || h.id === 'main' || h.querySelector(GHOSTS) || i > 12) continue;
      sweep(h, i++ * M.stagger, M.t.m);
    }
  }

  // charts follow a sudden layout change (a panel opening, a breakpoint, a sidebar entry folding) by easing their
  // plotted layer from the old size to the new one (FLIP: transform only, composited on top of the live glide).
  // Continuous resizing (window drag, pane grip, the animated sidebar) changes little per frame and is left alone.
  // Axis labels are HTML and keep their crisp final position.
  const CHARTS = '.tc-plot .tc-flow, #main .big > svg, #main .chart > svg';
  const chartSize = new WeakMap(), chartFlip = new WeakMap();
  let winResizeAt = 0;
  addEventListener('resize', () => { winResizeAt = performance.now(); });
  const ro = window.ResizeObserver ? new ResizeObserver((entries) => {
    const now = performance.now();
    for (const e of entries) {
      const el = e.target, w = e.contentRect.width, h = e.contentRect.height, old = chartSize.get(el);
      chartSize.set(el, { w, h });
      if (!old || !w || !h || !old.w || !old.h || !M.on() || now - winResizeAt < 250) continue;
      if (Math.abs(w - old.w) < 24 && Math.abs(h - old.h) < 24) continue;
      // interrupted: start from where the running one has got to
      let sx = old.w / w, sy = old.h / h;
      const run = chartFlip.get(el);
      if (run && run.a.playState === 'running') {
        const p = Math.min(1, run.a.currentTime / run.dur), k = 1 - Math.pow(1 - p, 3);
        sx *= run.sx + (1 - run.sx) * k; sy *= run.sy + (1 - run.sy) * k;
        run.a.cancel();
      }
      const a = el.animate([{ transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})` }, { transform: 'scale(1, 1)' }],
        { duration: M.t.m, easing: M.ease.out, composite: 'add' });
      chartFlip.set(el, { a, sx, sy, dur: M.t.m });
    }
  }) : null;
  const watched = new WeakSet();
  function watchCharts() {
    if (!ro) return;
    document.querySelectorAll(CHARTS).forEach((el) => { if (!watched.has(el)) { watched.add(el); ro.observe(el); } });
  }

  /* ---- view and tab switches. Persistent containers keep their focus and scroll while data changes. */
  let viewMotion, lastTab, lastModule, lastPanel;
  reduced.addEventListener('change', () => {
    if (!reduced.matches) return;
    viewMotion?.cancel();
    stopTelemetryMotion();
  });
  // a new view: its first visible blocks (panels, KPI cells, cards) rise into place one after another.
  // A view's first render is often an empty shell, so this waits (up to 1.5 s) for the first render that has blocks.
  // Only transform/opacity, only blocks in the viewport, at most ten, so it stays cheap and short
  const BLOCKS = ':is(.panel, .vital, .kpis > div, .an-kpi, .net-stat, .card, .settings > *, .upview > *, .bigs > *)';
  let settleFor = null, settleUntil = 0;
  function settleBlocks(main) {
    if (settleFor !== main.dataset.view || performance.now() > settleUntil) return;
    const box = main.getBoundingClientRect();
    let n = 0;
    for (const el of main.querySelectorAll(BLOCKS)) {
      if (n >= 10) break;
      if (el.parentElement.closest(BLOCKS)) continue; // outermost blocks only
      const r = el.getBoundingClientRect();
      if (!r.height || r.top > box.bottom || r.bottom < box.top) continue;
      el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
        { duration: M.t.m, delay: n * M.stagger, easing: M.ease.out, fill: 'backwards' });
      n++;
    }
    if (n) settleFor = null;
  }
  // the full page load is over (app.js bootFinish): the view assembles itself once, now that it can be seen. Telemetry
  // cells and the view's blocks rise in reading order, then the charts draw from left to right.
  M.enter = () => {
    const main = document.getElementById('main');
    if (!main || !M.on()) return;
    let n = 0;
    document.querySelectorAll('#vitals > *').forEach((el) => {
      if (n < 8) el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: M.t.m, delay: 60 + n++ * M.stagger, easing: OUT_E, fill: 'backwards' });
    });
    settleFor = main.dataset.view; settleUntil = performance.now() + 1500;
    settleBlocks(main);
    // the charts morph into their data: the traffic chart from the skeleton it had behind the logo (as on a range
    // switch), the others up out of their baseline
    const plot = main.querySelector('.tc-plot:not(.tc-plot-loading)');
    if (plot && bootSnap) {
      TC_SHAPES.forEach((s, i) => { const el = plot.querySelector(s); if (el) morphFrom(el, bootSnap.shapes[i], M.t.xl); });
      const avg = plot.querySelector('line.avg');
      if (avg && bootSnap.avg != null) { const y = +avg.getAttribute('y1'); last.set(avg, y); tween(avg, 'y', bootSnap.avg, y, M.t.xl, (e, v) => { e.setAttribute('y1', v.toFixed(1)); e.setAttribute('y2', v.toFixed(1)); }); }
      plot.querySelector('.tc-flow')?.animate([{ opacity: .35 }, { opacity: 1 }], { duration: M.t.l, easing: OUT_E });
    } else if (plot) growIn(plot.querySelector('.tc-flow'));
    bootSnap = null;
    main.querySelectorAll('.big > svg, .chart > svg').forEach((el) => { if (!el.closest('.tc-plot')) growIn(el); });
  };
  let bootSnap = null; // the traffic chart's skeleton as it stood behind the boot screen
  const render0 = render;
  render = function () {
    if (still()) stopTelemetryMotion();
    const main = document.getElementById('main');
    const from = main && main.dataset.view;
    // loading surfaces as they were before this redraw: the logo loader on screen, the containers holding skeletons
    const loader = main && (main.querySelector(':scope > .boot-load .brand-loader') || main.querySelector(':scope > .loading-wrap .brand-loader'));
    const hosts = main && M.on() ? ghostHosts(main) : null;
    const booting = document.documentElement.classList.contains('booting');
    const tcPrev = main && (M.on() || booting) ? tcSnap(main) : null;
    if (booting && tcPrev && tcPrev.loading && !still() && !reduced.matches) bootSnap = tcPrev;
    // where the loader is and how its bars stand right now, for a seamless exit (a detached node has no styles)
    let pose = null;
    if (loader && M.on()) {
      loader.__shown = parseFloat(getComputedStyle(loader).opacity) > .05;
      loader.__rect = loader.getBoundingClientRect();
      if (loader.__shown) pose = [...loader.querySelectorAll('rect')].map((x) => getComputedStyle(x).transform);
    }
    const r = render0.apply(this, arguments);
    const view = main?.dataset.view;
    if (main && loader && !loader.isConnected) loaderExit(loader, main, pose);
    if (view) {
      const tab = view === 'settings' ? S.setTab : view === 'files' ? S.ftab : S.tab[view];
      const module = VIEW_MODULE[view];
      const phase = module && (MOD_LOADED.has(module) ? 'ready' : MOD_ERRORS[module] ? 'error' : 'loading');
      const panel = view === 'logs' ? main.querySelector('[data-panel-state]') : main.firstElementChild;
      const panelState = panel?.dataset.panelState;
      const target = view !== from || tab !== lastTab || phase !== lastModule ? main : panelState !== lastPanel ? panel : null;
      const animating = viewMotion?.playState === 'running' && viewMotion.effect.target.isConnected;
      if (still() || reduced.matches) { viewMotion?.cancel(); settleFor = null; }
      else {
        if (view !== from && from) { settleFor = view; settleUntil = performance.now() + 1500; }
        if (target && from && !animating) viewMotion = target.animate([{ opacity: .65 }, { opacity: 1 }], { duration: M.t.s, easing: 'ease-out' });
        if (settleFor) settleBlocks(main);
      }
      lastTab = tab;
      lastModule = phase;
      lastPanel = panelState;
      if (M.on()) tcMorph(main, tcPrev, hosts);
      if (flowOn()) flowCharts();
      if (M.on()) {
        if (hosts && hosts.size) fillHosts(hosts);
        revealSkeletons(main);
        watchCharts();
      }
      markBusy(main);
    }
    ticks();
    return r;
  };

  /* ---- toasts: a removed toast slides out, then its slot shrinks so the stack closes up smoothly */
  const toasts = document.getElementById('toasts');
  if (toasts && window.MutationObserver) {
    new MutationObserver((list) => {
      if (still()) return;
      for (const m of list) {
        for (const n of m.removedNodes) {
          if (n.nodeType !== 1 || !n.classList.contains('toast') || n.classList.contains('m-leave')) continue;
          n.classList.add('m-leave');
          n.inert = true;
          toasts.insertBefore(n, m.nextSibling && m.nextSibling.parentNode === toasts ? m.nextSibling : null);
          const h = n.offsetHeight;
          n.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(24px) scale(.96)' }],
            { duration: 180, easing: 'cubic-bezier(.5, 0, .75, 0)', fill: 'forwards' }).finished
            .then(() => n.animate([{ height: h + 'px', marginTop: '0px' }, { height: '0px', marginTop: '-8px', paddingTop: '0px', paddingBottom: '0px' }],
              { duration: 160, easing: 'ease-out', fill: 'forwards' }).finished)
            .catch(() => {})
            .then(() => n.remove());
        }
      }
    }).observe(toasts, { childList: true });
  }

  /* ---- sidebar categories: entries unfold from the header and fold back into it, the chevron turns.
     Folding puts the removed entries back as inert ghosts until they have shrunk; the next renderNav morph drops them anyway */
  const OUT = M.ease.out;
  const grow = (el, open, delay) => {
    const cs = getComputedStyle(el);
    const full = { height: el.offsetHeight + 'px', paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, opacity: 1 };
    const none = { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 };
    el.classList.add('m-fold');
    const a = el.animate(open ? [none, full] : [full, none], { duration: open ? 320 : 220, delay, easing: open ? OUT : 'cubic-bezier(.4, 0, .2, 1)', fill: open ? 'backwards' : 'both' });
    return a.finished.catch(() => {}).then(() => el.classList.remove('m-fold'));
  };
  const navToggle0 = ACT.navToggle;
  ACT.navToggle = function (h) {
    const group = () => document.getElementById('navgrp-' + h);
    const kids = (g) => [...g.querySelectorAll(':scope > .nav-child')];
    const before = group() && !still() ? kids(group()) : [];
    const r = navToggle0.apply(this, arguments);
    const g = group();
    if (!g || still()) return r;
    const open = g.querySelector('.nav-drop')?.getAttribute('aria-expanded') === 'true';
    const chev = g.querySelector('.nav-drop .chev');
    if (chev) chev.animate([{ transform: `rotate(${open ? -90 : 90}deg)` }, { transform: 'none' }], { duration: 300, easing: OUT });
    if (open) {
      kids(g).forEach((el, i) => grow(el, true, i * 18));
      g.animate([{ paddingBottom: '0px' }, { paddingBottom: getComputedStyle(g).paddingBottom }], { duration: 320, easing: OUT });
    } else if (before.length && !before[0].isConnected) {
      const pad = getComputedStyle(g).paddingBottom;
      before.forEach((el) => {
        el.querySelectorAll('[data-act]').forEach((n) => n.removeAttribute('data-act'));
        el.removeAttribute('data-act');
        el.inert = true;
        g.appendChild(el);
      });
      Promise.all(before.map((el, i) => grow(el, false, (before.length - 1 - i) * 12))).then(() => before.forEach((el) => el.remove()));
      g.animate([{ paddingBottom: '4px' }, { paddingBottom: pad }], { duration: 220 + before.length * 12, easing: 'ease-out' });
    }
    return r;
  };

  /* ---- appearance changes share one cross-fade, including the settings controls */
  let appearanceTransition;
  ['themeCycle', 'setTheme', 'setAccent', 'accentPick'].forEach((name) => {
    const action = ACT[name];
    ACT[name] = function () {
      if (!document.startViewTransition || still() || matchMedia('(prefers-reduced-motion: reduce)').matches) return action.apply(this, arguments);
      if (appearanceTransition) appearanceTransition.skipTransition();
      const self = this, args = arguments;
      const transition = document.startViewTransition(() => action.apply(self, args));
      appearanceTransition = transition;
      transition.finished.finally(() => { if (appearanceTransition === transition) appearanceTransition = null; }).catch(() => {});
    };
  });
})();
