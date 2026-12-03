/* Traffic chart regression and visual checks against an isolated, signed-in demo.
   node tests/traffic_chart_test.mjs http://127.0.0.1:8292 [screenshot-directory]
   Set STRATA_BROWSER to a Chromium executable on platforms without Microsoft Edge. */
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const base = process.argv[2] || 'http://127.0.0.1:8292';
assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname), 'local test instances only');
const output = process.argv[3] && resolve(process.argv[3]);
if (output) await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'strata-browser-audit-'));
const exe = process.env.STRATA_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = spawn(exe, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, '--window-size=1600,1000', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let ws;
const errors = [], failures = [], pages = [];
let current = 'boot';
try {
  const endpoint = await new Promise((done, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('browser startup timed out')), 15000);
    browser.on('error', reject);
    browser.stderr.on('data', (data) => {
      stderr += data;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); done(match[1]); }
    });
  });
  const host = new URL(endpoint).host;
  const tabs = await (await fetch(`http://${host}/json`)).json();
  ws = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((done, reject) => { ws.onopen = done; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const call = pending.get(message.id);
      if (call) { clearTimeout(call.timer); pending.delete(message.id); message.error ? call.reject(message.error) : call.done(message.result); }
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push({ view: current, error: message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text });
    } else if (message.method === 'Network.responseReceived' && message.params.response.status >= 400 && message.params.response.url.startsWith(base)) {
      failures.push({ view: current, status: message.params.response.status, url: message.params.response.url });
    }
  };
  const call = (method, params = {}) => new Promise((done, reject) => {
    const next = ++id;
    const timer = setTimeout(() => { pending.delete(next); reject(new Error(method + ' timed out')); }, 15000);
    pending.set(next, { done, reject, timer });
    ws.send(JSON.stringify({ id: next, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Page.navigate', { url: base });
  for (let n = 0; n < 80; n++) {
    if (await evaluate('typeof D !== "undefined" && !!D.me && !!D.stats')) break;
    await sleep(100);
  }
  assert(await evaluate('typeof D !== "undefined" && !!D.me && !!D.stats'), 'demo did not finish booting');
  await evaluate('S.paused = true; S.range = "24h"; go("summary"); pollStats()');
  for (let i = 0; i < 100 && !(await evaluate('statsReady()')); i++) await sleep(100);
  assert(await evaluate('statsReady()'), 'historical data loaded');
  // figures are read straight after a render, so live motion (count-up, glide) is switched off
  await evaluate('S.liveMotion = false; applyScale(); globalThis.chartRealStats = D.stats; render(true)');
  const snapshot = async (name) => {
    if (!output) return;
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, name + '.png'), Buffer.from(shot.data, 'base64'));
  };
  for (const ui of ['classic', 'modern']) {
    for (const theme of ['light', 'dark']) {
      for (const width of [390, 760, 1280, 1600]) {
        current = `${ui}-${theme}-${width}`;
        await call('Emulation.setDeviceMetricsOverride', { width, height: 1100, deviceScaleFactor: 1, mobile: width === 390 });
        await evaluate(`S.theme = '${theme}'; S.lookUi = '${ui}'; applyAppearance(); render(true); document.querySelector('#main').scrollTop = 0;`);
        await sleep(100);
        const layout = await evaluate(`(() => {
          const chart = document.querySelector('.tc'), panel = chart.closest('.panel'), plot = document.querySelector('.tc-plot');
          const p = panel.getBoundingClientRect(), c = chart.getBoundingClientRect(), r = plot.getBoundingClientRect();
          const ticks = [...document.querySelectorAll('.tc-xl span')].filter(e => getComputedStyle(e).display !== 'none').map(e => e.getBoundingClientRect());
          return { panelBottom: p.bottom, chartBottom: c.bottom, plotHeight: r.height,
            overflow: chart.scrollWidth > chart.clientWidth + 1,
            tickOverlap: ticks.some((t, i) => i && ticks[i-1].right > t.left),
            bg: getComputedStyle(plot).backgroundColor, ui: document.documentElement.dataset.ui };
        })()`);
        assert(layout.chartBottom <= layout.panelBottom, current + ' chart spills outside panel: ' + JSON.stringify(layout));
        assert(layout.plotHeight >= 160, current + ' plot collapsed: ' + JSON.stringify(layout));
        assert(!layout.overflow, current + ' chart overflows horizontally');
        assert(!layout.tickOverlap, current + ' time labels overlap');
        assert.equal(layout.ui, ui, 'appearance applied');
        if ([390, 1600].includes(width)) await snapshot(current);
        pages.push({ name: current, ...layout });
      }
    }
  }
  await call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false });
  // A hand-made series: a spike, a missing bucket and scattered errors.
  await evaluate(`S.theme = 'light'; S.lookUi = 'classic'; applyAppearance();
    D.stats = { ...chartRealStats, range: statsRange(), series: { t0: 1700000000, step: 60,
      reqs: [0, 2, 0, 100, 0, null, 5], bytes: [0, 2048, 0, 1048576, 0, null, 512],
      e4: [0, 1, 0, 3, 0, null, 1], e5: [0, 0, 0, 2, 0, null, 0] } };
    S.hover = null; render(true);`);
  current = 'raw-spikes-and-gaps';
  const raw = await evaluate(`(() => {
    const tc = document.querySelector('.tc'), plot = tc.querySelector('.tc-plot'), pk = tc.querySelector('.tc-dot.pk');
    return { html: tc.innerHTML, flow: plot.dataset.flow, label: plot.getAttribute('aria-label'),
      stats: [...tc.querySelectorAll('.tc-s > b')].map(e => e.textContent.trim()),
      errSub: tc.querySelector('.tc-s small') && [...tc.querySelectorAll('.tc-s')][2].querySelector('small')?.textContent,
      peak: pk && { left: pk.style.left, bottom: pk.style.bottom },
      area: tc.querySelector('.tc-plot polygon.ar').getAttribute('points').trim().split(/\\s+/).length,
      lane: tc.querySelectorAll('.tc-lane rect').length, polygons: tc.querySelectorAll('.tc-plot polygon').length };
  })()`);
  assert(!/NaN|Infinity/.test(raw.html), 'finite coordinates with a missing bucket');
  assert.equal(raw.flow, '24h|1700000000|60|7', 'plot carries the flow key (range|t0|step|n) for live motion');
  assert.deepEqual(raw.stats.slice(0, 3), ['15.3', '100', '7'], 'average, peak and error total');
  assert.equal(raw.errSub, '6.5 %', 'error share of all requests');
  assert.deepEqual(raw.peak, { left: '50%', bottom: '100%' }, 'the 100-request peak reaches the top of the scale');
  assert.equal(raw.polygons, 1, 'one shaded request series');
  assert(raw.area >= 7, 'shaded area covers every bucket');
  assert.equal(raw.lane, 3, 'one error-lane bar per bucket with errors');
  assert(raw.label.includes('peak 100') && raw.label.includes('7 errors'), 'plot has a readable summary: ' + raw.label);
  // Hover: crosshair, dot and tip for the nearest bucket.
  await evaluate(`S.hover = { chart: 'traffic', x: 0.5 }; render(true);`);
  const tip = await evaluate(`(() => { const t = document.querySelector('.tc-plot .tip'); return t && t.textContent; })()`);
  assert(tip && tip.includes('100 requests') && tip.includes('5 errors'), 'hover tip shows the bucket: ' + tip);
  assert.equal(await evaluate(`document.querySelectorAll('.tc-plot .cross').length`), 1, 'one crosshair');
  await snapshot('hover');
  // Polling slides the window: the chart keeps one line set, a new flow key, and the hover tip.
  await evaluate(`D.stats.series.t0 += 60; for (const k of ['reqs','bytes','e4','e5']) { D.stats.series[k].shift(); D.stats.series[k].push(0); } render(true);`);
  assert.equal(await evaluate(`document.querySelector('.tc-plot').dataset.flow`), '24h|1700000060|60|7');
  assert.equal(await evaluate(`document.querySelectorAll('.tc-plot polyline.lt').length`), 1, 'one request trend line after a slide');
  assert(await evaluate(`!!document.querySelector('.tc-plot .tip')`), 'hover survives a poll');
  await evaluate(`S.hover = null; render(true);`);
  // Not enough data: the outline chart (skeleton) stands in, never a broken plot.
  for (const [name, reqs, outline] of [['empty', [], true], ['single', [7], true], ['zero', [0, 0, 0], false], ['missing', [null, null, null], false]]) {
    current = name;
    await evaluate(`D.stats.series = {t0:1700000000,step:1,reqs:${JSON.stringify(reqs)},bytes:${JSON.stringify(reqs)},e4:${JSON.stringify(reqs.map(v=>v===null?null:0))},e5:${JSON.stringify(reqs.map(v=>v===null?null:0))}}; render(true)`);
    const state = await evaluate(`(() => { const tc = document.querySelector('.tc'); return { html: tc.innerHTML, ghost: !!tc.querySelector('.ghost, .tc-status-overlay'), lines: tc.querySelectorAll('polyline.lt').length }; })()`);
    assert(!/NaN|Infinity/.test(state.html), name + ' must have finite coordinates');
    assert.equal(state.ghost, outline, name + (outline ? ' shows the outline chart' : ' draws a real (flat) plot'));
    if (!outline) assert.equal(state.lines, 1, name + ' draws the trend line');
    await snapshot(name);
  }
  current = 'live';
  await evaluate(`D.stats = chartRealStats; S.range = 'live'; S.hover = null; S.paused = false; render(true);`);
  await sleep(2500);
  assert(await evaluate(`!!document.querySelector('.tc')`), 'live chart renders');
  assert(await evaluate(`(document.querySelector('.tc-plot')?.dataset.flow || 'live').startsWith('live')`), 'live flow key');
  await snapshot('live');
  assert.equal(errors.length, 0, 'uncaught browser exceptions');
  assert.equal(failures.length, 0, 'failed local HTTP responses');
  if (output) await writeFile(join(output, 'traffic-results.json'), JSON.stringify({ pages, errors, failures, hover: true }, null, 2));
  console.log(JSON.stringify({ layouts: pages.length, rawSpikes: true, gaps: true, hover: true, slide: true, states: true, live: true, errors, failures }, null, 2));
} finally {
  if (ws) ws.close();
  browser.kill();
  await new Promise((done) => browser.exitCode !== null ? done() : browser.once('exit', done));
  for (let retry = 0; retry < 10; retry++) {
    try { await rm(profile, { recursive: true, force: true }); break; } catch { await sleep(100); }
  }
}
