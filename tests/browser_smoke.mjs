/* UI smoke test against an isolated, already signed-in demo.
   node tests/browser_smoke.mjs http://127.0.0.1:8292 [screenshot-directory]
   Set STRATA_BROWSER to a Chromium executable on platforms without Microsoft Edge.
   STRATA_TEST_USAGE_PROMPT=1 verifies and declines the one-time prompt on a fresh demo. */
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
  if (process.env.STRATA_TEST_USAGE_PROMPT === '1') {
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      const observePrompt = new MutationObserver(() => {
        if (!document.querySelector('#sheet [data-act="usagePreview"][data-arg="prompt"]')) return;
        window.usagePromptShownAt = performance.now();
        observePrompt.disconnect();
      });
      observePrompt.observe(document, { childList: true, subtree: true });
    ` });
  }
  await call('Page.navigate', { url: base });
  // booted = the data is in and the boot screen (logo + percentage) has left; until then it covers the page
  const booted = 'typeof D !== "undefined" && !!D.me && !!D.stats && !document.documentElement.classList.contains("booting") && !document.querySelector(".boot-screen")';
  for (let n = 0; n < 300; n++) {
    if (await evaluate(booted)) break;
    await sleep(100);
  }
  assert(await evaluate(booted), 'demo did not finish booting');
  const waitFor = async (expression, description) => {
    for (let n = 0; n < 60; n++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    assert.fail(description);
  };
  if (process.env.STRATA_TEST_USAGE_PROMPT === '1') {
    current = 'boot:usage-consent';
    const prompt = "$('#sheet [data-act=usagePreview][data-arg=prompt]')";
    const reload = async (condition, message) => {
      const oldPage = await evaluate('performance.timeOrigin');
      await call('Page.reload');
      await waitFor(`performance.timeOrigin !== ${oldPage} && typeof D !== 'undefined' && (${condition})`, message);
    };
    await waitFor(`!!${prompt}`, 'the owner was not prompted on first launch');
    assert(await evaluate(`(() => {
      const admin = performance.getEntriesByType('resource').find(entry => new URL(entry.name).pathname === '/admin.js');
      return S.view === 'summary' && D.me.usage_ask && admin && usagePromptShownAt - admin.responseEnd < 2000 &&
        document.activeElement.matches('#sheet [data-arg=dismiss]') &&
        document.querySelectorAll('#sheet .acts button').length === 2;
    })()`), 'the consent choice was delayed or lacked initial focus');
    assert(await evaluate("get('/api/usage').then(u => !u.asked && !u.enabled && !u.active)"), 'the prompt enabled reporting before consent');
    await evaluate("$('#sheet [data-act=sheetClose]').click()");
    await reload(`!!${prompt}`, 'closing without a choice suppressed the next prompt');
    await evaluate(`${prompt}.click()`);
    await waitFor("!!$('#sheet .usage-report')", 'consent preview did not open');
    assert(await evaluate(`!$('#sheet [data-usage-view=overview]').hidden && $('#sheet [data-usage-view=raw]').hidden &&
      !$('#sheet .usage-report [data-act=usageSet]') && $('#sheet .usage-report').textContent.toLowerCase().includes('generated locally')`));
    assert(await evaluate(`(() => {
      const groups = [...document.querySelectorAll('.usage-report-column')];
      return groups.length === 2 && groups.every(group => [...group.children].slice(1).every((section, i) => {
        const gap = section.getBoundingClientRect().top - group.children[i].getBoundingClientRect().bottom;
        return gap > 0 && gap < 30;
      }));
    })()`), 'the report columns added gaps between unequal sections');
    const reportDocked = `(() => {
      const body = $('#sheet .usage-report .body'), tabs = body.querySelector('.usage-tabs');
      return body.closest('.usage-report').hasAttribute('data-usage-nested') && body.scrollTop > 0 &&
        Math.abs(tabs.getBoundingClientRect().top - body.getBoundingClientRect().top) < 2;
    })()`;
    await evaluate("$('#sheet [data-arg=raw]').click()");
    await waitFor(reportDocked, 'Raw JSON did not scroll the report header away');
    const raw = await evaluate(`(async () => {
      const pre = $('#sheet pre'), copyReport = copy;
      let copied;
      try {
        copy = async (value) => { copied = value; };
        $('#sheet [data-act=usageCopy]').click();
        return { visible: !!pre.getClientRects().length, highlighted: !!pre.querySelector('.usage-json-prop'), copied: copied === pre.textContent,
          data: JSON.parse(pre.textContent) };
      } finally { copy = copyReport; }
    })()`);
    assert(raw.visible && raw.highlighted && raw.copied);
    assert(raw.data.corium.version && !('key' in raw.data) && raw.data.id === '');
    assert(await evaluate("$('#sheet pre').scrollHeight > $('#sheet pre').clientHeight && getComputedStyle($('#sheet pre')).overflowY === 'auto'"), 'Raw JSON did not have its own scroll');
    await evaluate("$('#sheet [data-arg=overview]').click()");
    await waitFor(reportDocked, 'Overview did not keep the report header tucked away');
    assert(await evaluate(`(() => {
      const pane = $('#sheet [data-usage-view=overview]');
      return !pane.hidden && pane.scrollHeight > pane.clientHeight && getComputedStyle(pane).overflowY === 'auto';
    })()`), 'Overview did not have its own scroll');
    for (const tab of ['overview', 'raw']) {
      await evaluate(`$('#sheet [data-act=usageView][data-arg=${tab}]').click()`);
      await waitFor(reportDocked, tab + ' did not dock before testing scroll handoff');
      const { x, y } = await evaluate(`(() => {
        const view = $('#sheet [data-usage-view=${tab}]'), scroller = view.querySelector('pre') || view;
        scroller.scrollTop = 0;
        const { left, top, width, height } = scroller.getBoundingClientRect();
        return { x: left + width / 2, y: top + height / 2 };
      })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -600 });
      await waitFor("$('#sheet .usage-report .body').scrollTop < 1", tab + ' did not reveal the report header from the top of its scroll');
    }
    await evaluate("$('#sheet [data-act=usageBack]').click()");
    await waitFor(`!!${prompt} && document.activeElement === ${prompt}`, 'preview did not return to the consent choice');
    await evaluate("$('#sheet [data-arg=dismiss]').click()");
    await waitFor("D.me?.usage_ask === false", 'declining did not save the choice');
    assert(await evaluate("get('/api/usage').then(u => u.asked && !u.enabled && !u.active)"), 'declining enabled reporting');
    await reload("!!D.stats && D.me?.usage_ask === false", 'the decline did not survive reload');
    assert(await evaluate(`!${prompt}`), 'the owner was prompted again after declining');
    await evaluate("go('system')");
    await waitFor("!!$('.usage-settings [data-arg=submitted]')", 'usage privacy controls did not load');
    assert(await evaluate("$('.usage-settings [data-arg=submitted]').disabled && $('.usage-settings').textContent.includes('Collector endpoint')"));
    await evaluate(`(() => {
      const u = D.admin.usage;
      u.last = { ts: Date.now() / 1000, ok: false, error: 'offline' };
      u.last_submitted = { ts: u.last.ts - 3600, report: { corium: { version: '0.6.0' } } };
      render(true);
      $('.usage-settings [data-arg=submitted]').click();
    })()`);
    assert(await evaluate("$('#sheet .usage-report h4').textContent === 'Last submitted report' && !$('#sheet [data-act=usageSet]')"));
    await evaluate("$('#sheet [data-act=usageBack]').click(); go('summary')");
  }
  current = 'presence';
  await waitFor("presenceOf(D.me.user).s !== 'offline' && !!document.querySelector('#who .pdot')", 'presence did not start on the dashboard');
  assert.equal(await evaluate("MOD_LOADED.has('office')"), false, 'presence should work before loading the Team panel');

  current = 'sidebar:icon-motion';
  const blocklist = '#navgrp-guard [data-arg="blacklist"]';
  const blocklistIcon = `document.querySelector(${JSON.stringify(blocklist + ' > svg.ic')})`;
  const iconLeft = () => evaluate(`${blocklistIcon}.getBoundingClientRect().left`);
  const { x: navX, y: navY } = await evaluate(`(() => {
    const item = ${blocklistIcon}.parentElement;
    item.scrollIntoView({ block: 'nearest' });
    const rect = item.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const restingLeft = await iconLeft();
  const hoverBlocklist = async () => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: navX, y: navY });
    await waitFor(`${blocklistIcon}.getBoundingClientRect().left > ${restingLeft + 1}`, 'hover did not shift the Blocklist icon');
  };
  await evaluate(`${blocklistIcon}.addEventListener('transitionrun', (event) => {
    if (['transform', 'translate'].includes(event.propertyName)) window.sidebarIconTransitions++;
  }); window.sidebarIconTransitions = 0;`);
  await hoverBlocklist();
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: navX + 300, y: navY });
  await waitFor(`Math.abs(${blocklistIcon}.getBoundingClientRect().left - ${restingLeft}) < .05`, 'Blocklist icon did not return to rest on pointer exit');
  assert.equal(await evaluate('window.sidebarIconTransitions'), 2, 'Blocklist hover and pointer exit should each transition');
  await hoverBlocklist();
  await waitFor(`!${blocklistIcon}.getAnimations().some(a => a.transitionProperty === 'translate')`, 'Blocklist hover did not settle');
  const hoveredLeft = await iconLeft();
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: navX, y: navY, button: 'left', clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: navX, y: navY, button: 'left', clickCount: 1 });
  assert.equal(await evaluate('S.view'), 'blacklist');
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: navX + 300, y: navY });
  await sleep(280);
  assert(Math.abs(await iconLeft() - hoveredLeft) < .05, 'selected Blocklist should keep its hover position after pointer exit');
  assert.equal(await evaluate('window.sidebarIconTransitions'), 3, 'selecting Blocklist should preserve the icon position');
  await evaluate("go('challenger')");
  await waitFor(`Math.abs(${blocklistIcon}.getBoundingClientRect().left - ${restingLeft}) < .05`, 'switching views did not return the Blocklist icon to rest');
  assert.equal(await evaluate('window.sidebarIconTransitions'), 4, 'deselecting Blocklist should transition its icon back');

  const category = 'document.querySelector("#navgrp-guard > .nav-drop")';
  const categoryPoint = await evaluate(`(() => {
    const rect = ${category}.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const categoryIsStill = `(() => {
    const button = ${category};
    return getComputedStyle(button).transform === 'none' && getComputedStyle(button.querySelector('svg.ic:not(.chev)')).translate === 'none';
  })()`;
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...categoryPoint });
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...categoryPoint, button: 'left', clickCount: 1 });
  await sleep(280);
  assert(await evaluate(categoryIsStill), 'hovering and pressing Security should keep its icon stationary');
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...categoryPoint, button: 'left', clickCount: 1 });
  assert(await evaluate(`${category}.matches('.on[aria-expanded=false]') && ${categoryIsStill}`), 'folded Security should keep its icon stationary when selected');
  await evaluate(`${category}.click()`);

  current = 'sidebar:category-colors';
  assert(await evaluate(`(() => {
    const saved = { accent: S.accent, dca: S.dca, reduceMotion: S.reduceMotion };
    const marker = () => {
      const style = getComputedStyle($('#nav .nav-item.on .mark'));
      return style.display === 'none' ? null : style.backgroundColor;
    };
    const underline = (color) => getComputedStyle($('#hubtabs button.on')).boxShadow.includes(color);
    try {
      Object.assign(S, { accent: '#e8590c', dca: false, reduceMotion: true }); applyAppearance(); applyScale();
      go('visitors');
      const traffic = marker(), orange = underline('rgb(232, 89, 12)');
      const guide = getComputedStyle($('#navgrp-traffic [data-arg=requests]'), '::before').backgroundColor;
      go('blacklist'); const security = marker();
      go('files'); const files = marker();
      S.accent = '#ff5d96'; applyAppearance();
      const unchanged = marker() === files && underline('rgb(255, 93, 150)');
      go('visitors');
      ACT.navToggle('traffic');
      try { return orange && unchanged && marker() === traffic && traffic === guide && new Set([traffic, security, files]).size === 3; }
      finally { ACT.navToggle('traffic'); }
    } finally { Object.assign(S, saved); applyAppearance(); applyScale(); render(true); }
  })()`), 'selection accent, category marker colors or folded category indicator regressed');

  current = 'latency:bucket-hover';
  await evaluate("go('latency')");
  await waitFor("!!$('#main .duration-histogram .slab')", 'Latency histogram did not render interactive buckets');
  const hoverBucket = async (index) => {
    const point = await evaluate(`(() => {
      const bucket = $('#main .duration-histogram').children[${index}];
      bucket.scrollIntoView({ block: 'nearest' });
      const rect = bucket.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + 2 };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  };
  await hoverBucket(0);
  await waitFor("$('#hovertip.on .h')?.textContent === '<1 ms'", 'Hovering above the bar did not show the first bucket');
  assert(await evaluate("$('#hovertip .rows').textContent.includes('Requests') && $('#hovertip .rows').textContent.includes('Share')"));
  await waitFor("Number(getComputedStyle($('#main .duration-histogram > .slab:nth-child(2) > i')).opacity) < .5", 'Hover did not dim the neighboring bar');
  await hoverBucket(8);
  await waitFor("$('#hovertip.on .h')?.textContent === '0.5–1 s'", 'Moving across the chart did not update the bucket and unit');
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await waitFor("!$('#hovertip').classList.contains('on')", 'Leaving the histogram did not dismiss its hover tip');

  current = 'logs:rapid-category-switch';
  if (await evaluate("canSeeView('logs') && ['logs.runtime', 'logs.access', 'audit.read'].every(c => D.me.capabilities.includes(c))")) {
    await evaluate("go('logs')");
    await waitFor("!!document.querySelector('.runtime-log')", 'Runtime log did not load');
    const pick = (source) => `document.querySelector('[data-act="logSource"][data-arg="${source}"]')`;
    await evaluate(`window.realLogGet = get; get = (url, opts) => url.startsWith('/api/logs?source=access&')
      ? new Promise(resolve => window.releaseLogAccess = resolve) : window.realLogGet(url, opts); true`);
    try {
      await evaluate(`${pick('access')}.focus(); ${pick('access')}.click()`);
      assert(await evaluate(`${pick('access')}.matches('[aria-pressed=true]:focus') && $('.log-body').matches('[aria-busy=true]')`));
      await evaluate(`${pick('activity')}.focus(); ${pick('activity')}.click()`);
      await waitFor(`!!document.querySelector('.log-content[data-panel-state="activity:1"]')`, 'Account activity did not load');
      await evaluate(`window.releaseLogAccess({ rows: Array.from({ length: 120 }, () => ({ path: '/access-only' })) })`);
      await waitFor(`!!D.admin.logViews.access.data`, 'background response did not finish');
      assert(await evaluate(`${pick('activity')}.matches('[aria-pressed=true]:focus') && !$('.log-body').textContent.includes('/access-only')`), 'late Website requests replaced Account activity');
      await evaluate(`${pick('access')}.click(); $('.log-body').scrollTop = 240; ${pick('activity')}.click(); ${pick('access')}.click()`);
      assert(await evaluate(`$('.log-body').textContent.includes('/access-only') && $('.log-body').scrollTop === 240`), 'returning to Website requests should restore rows and scroll');
      assert(await evaluate(`(() => {
        const vitals = $('#vitals').getBoundingClientRect(), banner = $('#telemetry').getBoundingClientRect(), toggle = $('#vitals-toggle');
        return !$('#telemetry').hasAttribute('data-collapsible') && !$('#telemetry').hasAttribute('data-compact') &&
          toggle.hidden && getComputedStyle(toggle).display === 'none' && Math.abs(vitals.width - banner.width) <= 1;
      })()`), 'non-site telemetry should not show collapse toggle, squash vitals, or collapse on scroll');
      await sleep(250);
      assert(await evaluate(`(() => {
        render(true);
        return ![$('#main'), $('.log-content')].some(el => el.getAnimations().length);
      })()`), 'redrawing the current logs should not replay the content transition');
    } finally {
      await evaluate('get = window.realLogGet; delete window.realLogGet; delete window.releaseLogAccess');
    }
  }

  current = 'theme-and-editor-stylesheet-recovery';
  await call('Network.setBlockedURLs', { urls: ['*modern.css*', '*codemirror.css*'] });
  assert(await evaluate(`(async () => {
    window.themeBeforeTest = { theme: S.theme, lookPalette: S.lookPalette, lookUi: S.lookUi };
    Object.assign(S, { theme: 'dark', lookPalette: 'forest', lookUi: 'modern' });
    applyAppearance();
    return loadCodeMirror().then(() => false, () => true);
  })()`), 'a failed CodeMirror stylesheet must reject the load');
  await waitFor("!document.getElementById('modern-css')", 'failed Modern stylesheet was left in the page');
  await call('Network.setBlockedURLs', { urls: [] });
  assert(await evaluate('(async () => { applyAppearance(); await loadCodeMirror(); return !!window.CodeMirror; })()'));
  await waitFor("!!document.querySelector('#modern-css')?.sheet?.cssRules.length", 'Modern stylesheet did not recover');
  assert(await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim() === '#0c1210'
      && !!document.querySelector('link[href*="codemirror.css"]')?.sheet?.cssRules.length
      && document.querySelectorAll('script[src*="codemirror.js"]').length === 1`), 'served Forest palette or editor styles are missing');
  await evaluate('Object.assign(S, window.themeBeforeTest); delete window.themeBeforeTest; applyAppearance(); true');

  current = 'lazy-panel-recovery';
  await call('Network.setBlockedURLs', { urls: ['*network.js*'] });
  await evaluate("go('network'); true");
  await waitFor("!!document.querySelector('#main [data-act=retryModules]')", 'failed lazy panel did not offer Retry');
  await call('Network.setBlockedURLs', { urls: [] });
  await evaluate("document.querySelector('#main [data-act=retryModules]').click(); true");
  await waitFor("MOD_LOADED.has('network') && !document.querySelector('#main [data-act=retryModules]')", 'lazy panel did not recover');

  if (await evaluate("canSeeView('ide')")) {
    current = 'editor-draft';
    await evaluate("go('ide'); true");
    await waitFor("MOD_LOADED.has('admin') && !!D.admin?.ide.tree", 'editor file tree did not load');
    await evaluate("ACT.ideOpen('static/boot.js'); true");
    await waitFor("!!document.querySelector('#ide-editor .CodeMirror')", 'source editor did not open');
    assert(await evaluate(`(() => {
      const editor = D.admin.ide.editor, original = editor.getValue();
      try {
        editor.setValue(original + '\\n// unsaved test draft');
        render(true);
        return editor === D.admin.ide.editor && editor.getValue().endsWith('// unsaved test draft');
      } finally { D.admin.ide.editor.setValue(original); }
    })()`), 'dashboard redraw discarded the unsaved source editor draft');
  }
  const views = await evaluate('Object.keys(VIEWFN).filter(v => VIEWS[v] && canSeeView(v))');
  for (const mobile of [false, true]) {
    await call('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1600, height: mobile ? 844 : 1000, deviceScaleFactor: 1, mobile });
    current = `${mobile ? 'mobile' : 'desktop'}:warning-banner`;
    const banner = await evaluate(`(() => {
      const saved = { live: D.live, dca: S.dca, ack: S.attnAck, ignore: S.attnIgnore };
      try {
        S.dca = true;
        S.attnAck = { 'origin:known.example.test': 1 };
        S.attnIgnore = [];
        D.live = { origins: [{ hostname: 'known.example.test', ok: false }] };
        renderAttn();
        const el = document.querySelector('#attn');
        const acknowledgedOnly = el.hidden && el.getBoundingClientRect().height === 0 && !el.textContent.trim();
        const stillRestorable = warningsPanel(() => '').includes('data-arg="origin:known.example.test"');
        D.live.origins.push({ hostname: 'new.example.test', ok: false });
        renderAttn();
        const activeOnly = !el.hidden && el.textContent.includes('new.example.test') && !el.textContent.includes('known.example.test');
        return { acknowledgedOnly, stillRestorable, activeOnly };
      } finally {
        D.live = saved.live;
        Object.assign(S, { dca: saved.dca, attnAck: saved.ack, attnIgnore: saved.ignore });
        renderAttn();
      }
    })()`);
    for (const [name, passed] of Object.entries(banner)) assert(passed, current + ' ' + name);
    for (const view of views) {
      current = `${mobile ? 'mobile' : 'desktop'}:${view}`;
      await evaluate(`go(${JSON.stringify(view)}); true`);
      await sleep(500);
      const page = await evaluate(`({ view: S.view, text: document.querySelector('#main').innerText.slice(0, 160),
        width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
        height: document.querySelector('#main').clientHeight })`);
      assert(page.text.trim(), current + ' rendered no content');
      assert.equal(page.view, view === 'webhooks' ? 'settings' : view, current + ' navigation failed');
      assert(page.height > 100, current + ' content collapsed');
      pages.push({ name: current, ...page });
      if (output && ['summary', 'files', 'settings', 'insights', 'accounts'].includes(view)) {
        const shot = await call('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(output, current.replace(':', '-') + '.png'), Buffer.from(shot.data, 'base64'));
      }
    }
  }
  current = 'keyboard:settings';
  await evaluate('go("settings"); true');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 });
  await sleep(100);
  current = 'keyboard:modal';
  await evaluate(`(() => {
    const trigger = document.querySelector('[data-act="go"][data-arg="settings"]');
    trigger.focus();
    openSheet('Audit', 'Keyboard test', '<input id="audit-first" aria-label="Test input">', '<button class="btn">Test button</button>');
    document.querySelector('#sheet [data-act="sheetClose"]').focus();
  })()`);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.equal(await evaluate('document.activeElement.id'), 'audit-first', 'Tab must wrap inside the modal');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
  assert.equal(await evaluate('document.activeElement.dataset.act'), 'sheetClose', 'Shift+Tab must wrap inside the modal');
  await evaluate('closeSheet(); true');
  assert.equal(await evaluate('document.activeElement.dataset.arg'), 'settings', 'closing a sheet must restore focus');
  current = 'settings:hex-picker';
  await evaluate('ACT.setTab("prefs"); true');
  const savedAccent = await evaluate('S.accent');
  const savedAccentStyle = await evaluate('document.documentElement.style.getPropertyValue("--color-accent")');
  const openAccent = async () => {
    const { x, y } = await evaluate(`(() => {
      const input = document.querySelector('[data-change="accentPick"]');
      input.scrollIntoView({ block: 'center' });
      const rect = input.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    assert(await evaluate('!!document.querySelector(".hex-picker:modal")'), 'accent opens the HEX dialog');
  };
  await evaluate('document.querySelector(\'[data-change="accentPick"]\').focus()');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert(await evaluate('!!document.querySelector(".hex-picker:modal")'), 'the keyboard opens the HEX dialog');
  const spectrum = await evaluate(`(() => {
    const dialog = document.querySelector('.hex-picker');
    const rect = dialog.querySelector('.hex-spectrum')?.getBoundingClientRect();
    return rect && { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  })()`);
  assert(spectrum?.width > 0 && spectrum.height > 0, 'HEX dialog has a visible colour spectrum');
  const x = spectrum.x + spectrum.width * 0.75, y = spectrum.y + spectrum.height * 0.25;
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  const draft = await evaluate('document.querySelector("#hex-value").value');
  assert.match(draft, /^#[0-9a-f]{6}$/i, 'the spectrum produces a HEX value');
  assert.notEqual(draft, savedAccentStyle, 'the spectrum changes the colour');
  assert.equal(await evaluate('document.documentElement.style.getPropertyValue("--color-accent")'), draft, 'accent previews live');
  assert.equal(await evaluate('S.accent'), savedAccent, 'preview stays out of saved preferences');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await evaluate('!!document.querySelector(".hex-picker")'), false, 'Escape dismisses the picker');
  assert.equal(await evaluate('document.documentElement.style.getPropertyValue("--color-accent")'), savedAccentStyle, 'Escape restores the previous accent');
  await openAccent();
  await evaluate(`(() => {
    const field = document.querySelector('#hex-value');
    field.value = '3aF';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.form.requestSubmit();
  })()`);
  for (let n = 0; n < 40 && await evaluate('S.accent') !== '#33aaff'; n++) await sleep(50);
  assert.equal(await evaluate('store.get("accent")'), '#33aaff', 'Apply saves a normalized HEX value');
  await evaluate(`setPref('accent', ${JSON.stringify(savedAccent)}); true`);
  current = 'uploads:cancellation';
  const uploads = await evaluate(`(async () => {
    const original = { post, upPump, xhrPut, setTimeout: window.setTimeout, inflight };
    const results = {};
    try {
      upPump = () => {};
      let release;
      const requests = [];
      post = (url) => { requests.push(url); return url.endsWith('/init') ? new Promise(resolve => release = resolve) : Promise.resolve({}); };
      const make = () => ({ size: UPCFG.chunk + 1, file: { name: 'audit', lastModified: 0, slice: () => ({}) }, mount: 1, dest: '/audit',
        status: 'queued', policy: 'rename', pending: [], xhrs: {}, prog: {}, tries: {}, sent: 0, done: 0, chunk: 4, sess: { id: 'old', chunks: 2 } });
      const u = make();
      const work = startUpload(u);
      u.status = 'cancelled'; u.file = null;
      release({ id: 'cancelled-init', path: '/audit', received: [], chunk: 4, chunks: 2 });
      await work;
      results.cancelInit = u.status === 'cancelled' && requests.includes('/api/upload/cancelled-init/abort') && inflight === original.inflight;
      const callbacks = [], timers = [];
      xhrPut = (url, body, progress, done) => { callbacks.push(done); return { abort() {} }; };
      window.setTimeout = fn => { timers.push(fn); return 1; };
      const retry = make(); retry.status = 'uploading';
      sendChunk(retry, 0); callbacks.shift()(500, { error: 'temporary' });
      retry.status = 'cancelled'; timers.shift()();
      results.cancelRetry = retry.pending.length === 0 && inflight === original.inflight;
      const expired = make(); expired.status = 'uploading';
      sendChunk(expired, 0); sendChunk(expired, 1);
      callbacks.shift()(404, {}); callbacks.shift()(200, {});
      results.staleChunk = expired.status === 'queued' && expired.sess === null && inflight === original.inflight;
    } finally { post = original.post; upPump = original.upPump; xhrPut = original.xhrPut; window.setTimeout = original.setTimeout; inflight = original.inflight; }
    return results;
  })()`);
  for (const [name, passed] of Object.entries(uploads)) assert(passed, 'upload regression: ' + name);
  current = 'connection:failure-and-recovery';
  const connection = await evaluate(`(async () => {
    const original = { get, setTimeout: window.setTimeout, online };
    try {
      window.setTimeout = () => 0;
      D.meAt = Date.now();
      get = async (url) => { if (url === '/api/live') throw new Error('Network unavailable'); return original.get(url); };
      await pollLive();
      const offline = !online;
      get = original.get;
      await pollLive();
      return { offline, recovered: online };
    } finally { get = original.get; window.setTimeout = original.setTimeout; online = original.online; }
  })()`);
  assert(connection.offline && connection.recovered, 'connection indicator must reflect failure and recovery');

  current = 'polish:serving';
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  await evaluate("go('serving')");
  await waitFor("!!$('.drive-actions button')", 'Serving did not load a drive');
  assert(await evaluate(`(() => {
    const table = $('[data-scroll="srv-drives"]'), bounds = table.getBoundingClientRect();
    const actions = [...table.querySelectorAll('.drive-actions button')];
    const fits = () => actions.every(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right + 1;
    });
    const before = fits();
    table.scrollLeft = table.scrollWidth;
    const headerCells = [...table.querySelectorAll('.thead [role=columnheader]')];
    const driveCells = [...table.querySelector('.trow').children];
    const aligned = headerCells.length === driveCells.length && headerCells.every((head, i) =>
      Math.abs(head.getBoundingClientRect().left - driveCells[i].getBoundingClientRect().left) <= 1);
    const header = tableCsv('srv-drives').split('\\n')[0];
    return before && fits() && aligned && actions.length === 3 && header.includes('Name,Type,') && header.includes('Disk,Indexed,') &&
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && !$('#telemetry').hidden &&
      $('#telemetry').hasAttribute('data-collapsible') && !$('#vitals-toggle').hidden &&
      Math.abs($('#vitals').getBoundingClientRect().width - $('#telemetry').getBoundingClientRect().width) <= 1 &&
      (() => {
        const t = $('#vitals-toggle').getBoundingClientRect(), tile = $('#vitals .vital:last-child').getBoundingClientRect();
        return t.left >= tile.left && t.right <= tile.right + 1 && t.top >= tile.top && t.bottom <= tile.bottom + 1;
      })();
  })()`), 'Serving actions clipped, CSV fields changed, or collapsible telemetry layout regressed');
  await evaluate(`$('.drive-actions [data-act="driveMaint"]').click()`);
  assert(await evaluate(`!!$('#sheet #mt_on')`), 'Maintenance action no longer opens its editor');
  await evaluate('closeSheet()');

  current = 'polish:paths';
  await evaluate("go('links')");
  await waitFor("!!$('[data-scroll=links]')", 'Links did not load');
  assert(await evaluate(`(() => {
    const short = 'https://cdn.example.com/l/smoke';
    const saved = D.serv;
    try {
      D.serv = { ...saved, links: [{ code: 'smoke', short, url: 'https://cdn.example.com/old/photos/photo.jpg', status: 'active', note: 'Sample' }] };
      render(true);
      const row = $('[data-scroll=links] .trow');
      return row.children[1].querySelector('.path-prefix')?.textContent === 'https://cdn.example.com/l/' &&
        row.children[1].querySelector('.path-leaf')?.textContent === 'smoke' && row.children[2].querySelector('.path-leaf')?.textContent === 'photo.jpg' &&
        row.querySelector('[data-act="fcopy"]').dataset.arg === short && row.textContent.includes('Sample');
    } finally { D.serv = saved; }
  })()`), 'Links path formatting changed the displayed code, target, note or copied URL');
  await evaluate("go('compression')");
  await waitFor("!!$('[data-scroll=comp-files]')", 'Compression Store did not load');
  assert(await evaluate(`(() => {
    const saved = D.comp;
    try {
      const created = Math.floor(Date.now() / 1000 - 6.3 * 86400);
      D.comp = { ...saved, files: [{ k: '/versions/site/main.css', orig: 2000, best: 200, created }], savers: [{ k: '/versions/site/main.css', saved: 1800 }] };
      render(true);
      const row = $('[data-scroll=comp-files] .trow');
      return row.querySelector('.path-leaf').textContent === 'main.css' && row.children[4].textContent === '6d ago' &&
        row.children[4].title === new Date(created * 1000).toISOString() && $('.log-section').textContent === 'Top saved files';
    } finally { D.comp = saved; }
  })()`), 'Compression path, age or encoding breakdown was missing');

  current = 'polish:analyze';
  assert(await evaluate("ensureModule('storage')"), 'Files module did not load');
  await evaluate(`(() => {
    const GiB = 2 ** 30, mount = D.drives.served[0].mount;
    const folder = (path, cats) => ({ mount, path, name: path.split('/').pop(), dir: true, cats,
      size: Object.values(cats).reduce((sum, size) => sum + size, 0) });
    const gallery = folder('/assets/gallery', { image: 4 * GiB });
    const assets = folder('/assets', { image: 5 * GiB, other: .125 * GiB });
    const media = folder('/media', { video: 2 * GiB });
    const root = { bytes: assets.size + media.size, dirs: 3, files: 12, categories: {
      image: { bytes: 5 * GiB, files: 8 }, video: { bytes: 2 * GiB, files: 2 }, other: { bytes: .125 * GiB, files: 2 },
    } };
    const secondMount = mount + 100;
    window.analyzeFixture = { get, mount, secondMount, request: '', legacy: false,
      state: { anTab: S.anTab, anPath: S.anPath, anMount: S.anMount } };
    get = (url, opts) => {
      const { pathname, searchParams: q } = new URL(url, location.origin);
      if (pathname === '/api/analyze/overview') return Promise.resolve({
        totals: { ...root, folders: root.dirs, largest: 500 * 2 ** 20 }, largest: [{ mount, path: '/media/clip.mp4', size: 500 * 2 ** 20 }],
        duplicates: { wasted: .125 * GiB, groups: 1, files: 2, hashed: 2, candidates: 2 }, cold: { b: 2 * GiB },
        overhead: { trash: { files: 5, bytes: 9 * GiB } }, delivery: { over_cache_limit: { c: 0, b: 0 } },
        drives: (analyzeFixture.legacy ? [mount, secondMount] : [mount]).map(id => ({ id, scanned: Date.now() / 1000 - 540 })),
        cats: Object.entries(root.categories).map(([k, item]) => ({ k, b: item.bytes, c: item.files })), cleanup: {},
        exts: Array.from({ length: 40 }, (_, i) => ({ k: 'ext' + i, c: 1, b: 500 - i })),
      });
      if (pathname === '/api/analyze/tree') {
        const path = q.get('path'), folders = path === '/' ? [assets, media] : [gallery];
        const self = path === '/' ? root : { bytes: assets.size, files: 10, dirs: 1,
          categories: { image: root.categories.image, other: root.categories.other } };
        if (analyzeFixture.legacy) {
          if (q.get('mount') === 'all') return Promise.resolve({ error: 'unknown drive' });
          const mid = Number(q.get('mount'));
          const nodes = (path !== '/' ? [gallery] : mid === mount ? [assets] : [media])
            .map(({ mount, ...node }) => node);
          const cats = Object.assign({}, ...nodes.map(node => node.cats));
          if (cats.other) { cats.legacy = cats.other / 2; cats.other /= 2; nodes[0].cats = cats; }
          return Promise.resolve({ mount: mid, path, nodes, more: 0,
            self: { bytes: nodes.reduce((sum, node) => sum + node.size, 0), files: mid === mount ? 10 : 2, dirs: 1, cats } });
        }
        return Promise.resolve({ mount: q.get('mount') === 'all' ? 'all' : mount, path, self, folders, nodes: folders });
      }
      if (pathname === '/api/analyze/list' || pathname === '/api/analyze/dupes') {
        analyzeFixture.request = url;
        return Promise.resolve({ rows: [], groups: [] });
      }
      return analyzeFixture.get(url, opts);
    };
    Object.assign(S, { anTab: 'extensions', anMount: 'all', anPath: '/' });
    D.an = D.anTree = null;
    go('analyze');
  })()`);
  try {
    await waitFor("anReady() && !!$('.an-stack .dv-col')", 'Analyze did not render the overview');
    assert(await evaluate(`(() => {
      const chart = $('.an-stack'), first = chart.querySelector('.dv-bar');
      return $('#an-scope').parentElement === $('#hubtabs').parentElement &&
        !!$('#an-scope [data-act=anReload]') && /ago|Scanning|Hashing/.test($('.an-freshness').textContent) &&
        !$('.an-type .an-dd') && !$('.an-bottom [data-arg=types], .an-bottom [data-arg=folders]') &&
        $('.dv-legend').querySelectorAll('[data-an-legend=other]').length === 1 &&
        chart.querySelectorAll('.dv-col').length === 2 && chart.querySelectorAll('.an-stack-grid i').length === 3 &&
        parseFloat(first.style.height) > 90 && $('.an-here .thead').textContent === 'NameSizeShare' &&
        !!$('.an-here .an-node svg') && !$('.an-here .trow .link') &&
        !!$('.an-kpi[data-arg=cleanup][data-severity=critical]') && !$('.an-kpi[data-arg=dupes]').dataset.severity &&
        !!$('.an-kpi.quiet') && $('.antab').scrollHeight === $('.antab').clientHeight &&
        getComputedStyle($('.dv-legend')).overflowY === 'visible' && $('.an-page').scrollHeight > $('.an-page').clientHeight;
    })()`), 'Analyze scope, direct folders, aligned metrics, severity or scroll layout regressed');
    const hover = await evaluate(`(() => {
      const { left, top, width, height } = $('[data-an-legend=image]').getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hover });
    await waitFor("!!$('.dv-donut [data-an-category=video].muted-slice') && !!$('.an-stack [data-an-category=video].muted-slice')",
      'hovering image did not highlight both charts');
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    await waitFor("!$('.muted-slice')", 'leaving the category left the charts dimmed');
    await evaluate("$('.an-stack .dv-col').click()");
    await waitFor("anReady() && $('.an-path [aria-current=location]').textContent === 'assets'", 'folder drill-down did not update the path');
    assert(await evaluate(`$('.an-stack .dv-col').dataset.arg.endsWith('|/assets/gallery') &&
      $('.an-stack .dv-col').parentElement.children.length === 1 && $('.an-here .trow .r:last-child').textContent.includes('%')`));
    await evaluate("$('[data-an-legend=other]').click()");
    await waitFor("$('.antab').textContent.includes('Category: other')", 'category did not open a file list');
    assert.match(await evaluate('analyzeFixture.request'), /kind=cat&value=other&mount=\d+&path=%2Fassets/);
    await evaluate("$('.an-path [data-arg=\"/\"]').click()");
    await waitFor("anReady() && S.anPath === '/'", 'breadcrumb did not return to the volume root');
    for (const [tab, destination] of [['largest', '[data-scroll=anlargest]'], ['dupes', '.antab .empty'],
      ['cold', '[data-scroll=ancold]'], ['cleanup', '.antab .panel']]) {
      await evaluate(`$('.an-kpi[data-arg=${tab}]').click()`);
      await waitFor(`!!$(${JSON.stringify(destination)}) && $('.an-kpi[data-arg=${tab}]').getAttribute('aria-pressed') === 'true'`, tab + ' KPI did not select its detail');
    }
    await evaluate("analyzeFixture.legacy = true; pollAnalyze()");
    assert(await evaluate("!!$('.an-stack .dv-col')"), 'a legacy tree response broke Analyze');
    await evaluate("ACT.anMount('all')");
    await waitFor("anReady() && S.anMount === 'all'", 'Analyze could not load All drives from the older backend');
    assert(await evaluate(`(() => {
      const chart = [...document.querySelectorAll('.an-stack .dv-col')];
      return chart.length === 2 && chart[1].dataset.arg === analyzeFixture.secondMount + '|/media' &&
        $('.dv-legend').querySelectorAll('[data-an-legend=other]').length === 1 &&
        D.an.totals.bytes === D.anTree.self.bytes && !!$('.an-here .trow');
    })()`), 'legacy All drives lost category or volume data');
    await evaluate("$('.an-stack .dv-col').click()");
    await waitFor("anReady() && S.anPath === '/assets' && !!$('.an-stack .dv-col')", 'an older single-drive response broke folder drill-down');
    assert(await evaluate(`$('.an-stack .dv-col').dataset.arg === analyzeFixture.mount + '|/assets/gallery' &&
      !$('[data-an-legend=image] small') && $('.an-here .trow').dataset.arg === analyzeFixture.mount + '|/assets/gallery'`),
    'older single-drive rows lost their drive ID or displayed an unknown category count');
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert(await evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 &&
      getComputedStyle($('.an-page')).overflowY === 'visible'`), 'Analyze overflowed the mobile viewport');
  } finally {
    await evaluate("get = analyzeFixture.get; Object.assign(S, analyzeFixture.state); D.an = D.anTree = D.anList = D.dupes = null; go('summary')");
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  }

  current = 'polish:media';
  if (await evaluate("canSeeView('media')")) {
    assert(await evaluate("ensureModule('media')"), 'Media module did not load');
    await evaluate(`(() => {
      window.mediaFixture = { get, post, lastQuery: '', data: {
        enabled: true, events_24h: { 'worker.paused': 10, 'job.failed': 1 },
        capacity: { rows: [{ resource: 'RAM', level: 'upgrade', recommendation: 'Increase the available memory' }] },
        settings: { image: { prewarm_uploads: true }, video: { enabled: true, strategy: 'complete', format: 'mp4', encoder: 'cpu' } },
      } };
      get = (url, options) => {
        if (url === '/api/media/status') return Promise.resolve(mediaFixture.data);
        if (url.startsWith('/api/media/events?')) {
          mediaFixture.lastQuery = url;
          return Promise.resolve({ rows: Array.from({ length: 60 }, (_, id) => ({ id, ts: Date.now() / 1000, kind: 'worker.paused',
            severity: 'warning', path: '/archive/video/episode.mp4', detail: { cpu_ewma: 69.412, mem_avail_mb: 4505.6 } })) });
        }
        if (url.startsWith('/api/media/')) return Promise.resolve({ rows: [] });
        return mediaFixture.get(url, options);
      };
      post = (url, body, options) => {
        if (url !== '/api/media/settings') return mediaFixture.post(url, body, options);
        mediaFixture.saved = body;
        mediaFixture.data.settings.image.prewarm_uploads = body.image.prewarm_uploads;
        return new Promise(resolve => { mediaFixture.finishSave = resolve; });
      };
      S.md.page = 'overview'; S.md.ekind = ''; D.md.st = D.md.deploy = null; go('media');
    })()`);
    try {
      await waitFor("!!$('.md-event-counts button')", 'enabled Media Overview did not load');
      assert(await evaluate("$('.md-hi .warn').textContent === 'Low RAM'"));
      assert(await evaluate(`(() => {
        const title = $('#title').getBoundingClientRect(), ranges = $('#ranges').getBoundingClientRect();
        return title.right <= ranges.left + 1 || title.bottom <= ranges.top || ranges.bottom <= title.top;
      })()`), 'the time range controls overlapped the title at 1280px');
      await evaluate(`$('.md-event-counts [data-arg="worker.paused"]').click()`);
      await waitFor("!!$('[data-scroll=md-events] .trow')", 'event bar did not open Logs');
      assert(await evaluate(`$('.md-event-panel [aria-pressed="true"][data-act="mdEKind"]').textContent.includes('worker.paused (10)') &&
        new URL(mediaFixture.lastQuery, location.origin).searchParams.get('kind') === 'worker.paused'`));
      const expandedHeight = await evaluate(`(() => {
        $('[data-scroll=md-events] .trow').click();
        const height = $('#telemetry').offsetHeight;
        $('.md-log-page').scrollTop = 100;
        return height;
      })()`);
      await waitFor("$('#telemetry').hasAttribute('data-compact')", 'telemetry did not collapse when Logs scrolled');
      assert(await evaluate(`(() => {
        const banner = $('#telemetry'), motion = banner.getAnimations()[0];
        if (!motion) return false;
        motion.currentTime = motion.effect.getTiming().duration / 2;
        return banner.offsetHeight > 36 && banner.offsetHeight < ${expandedHeight} &&
          banner.querySelector('.m-telemetry-out')?.inert && banner.querySelectorAll('#vitals').length === 1;
      })()`), 'the health banner snapped directly to its compact height');
      await waitFor("!$('#telemetry .m-telemetry-out')", 'the outgoing banner remained after collapse');
      assert(await evaluate(`(() => {
        const details = $('.md-event-fields').textContent;
        const log = $('[data-scroll=md-events]');
        return details.includes('69.4%') && details.includes('4.4 GB') && log.scrollHeight <= log.clientHeight + 1 &&
          $('#telemetry').getBoundingClientRect().height / zoomNow <= 37;
      })()`), 'log detail formatting or independent scrolling regressed');
      await evaluate("$('.md-log-page').scrollTop = 0");
      await waitFor("!$('#telemetry').hasAttribute('data-compact') && $('#telemetry').getAnimations().length > 0", 'scrolling to the top did not animate expansion');
      await evaluate("$('#vitals-toggle').click(); $('#vitals-toggle').click()");
      assert(await evaluate("$('#vitals-toggle').matches('[aria-expanded=true]') && $('#telemetry .m-telemetry-out')"), 'manual expansion did not override auto-collapse');
      await evaluate(`$('.md-event-panel [aria-pressed="true"][data-act="mdEKind"]').click()`);
      await waitFor("!new URL(mediaFixture.lastQuery, location.origin).searchParams.has('kind')", 'reselecting an event pill did not clear its filter');
      await evaluate(`$('.tbar [data-act="mdPage"][data-arg="overview"]').click(); $('.md-hi [data-arg="settings"]').click();`);
      assert(await evaluate(`$('.md-settings').textContent.includes('Video pipeline') && $('.md-settings').textContent.includes('Hardware & GPU') && !!$('#md_setq')`));
      await evaluate(`$('.md-settings [data-arg="image_prewarm_uploads"]').click()`);
      assert(await evaluate(`$('.md-savebar').textContent.includes('1 unsaved change')`));
      await evaluate(`$('.md-savebar [data-act="mdSave"]').click(); $('#dlgOk').click();`);
      await waitFor("!!mediaFixture.finishSave", 'Media settings did not reach the save action');
      assert.deepEqual(await evaluate('mediaFixture.saved'), { image: { prewarm_uploads: false } });
      await evaluate('mediaFixture.finishSave({})');
      await waitFor("!$('.md-savebar') && $('.tbar [role=status]').textContent === 'All changes saved'", 'save state did not clear after apply');
      await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await evaluate(`go('summary'); go('media');`);
      await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      await evaluate(`window.scrollTo(0, 900);`);
      await waitFor("$('#telemetry').hasAttribute('data-compact') && Math.abs($('#telemetry').getBoundingClientRect().top) < 2", 'mobile telemetry did not stick and compact');
      await waitFor("!$('#telemetry .m-telemetry-out')", 'mobile telemetry did not settle');
      assert(await evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 &&
        [...$('.md-settings').querySelectorAll('.md-unit')].every(el => parseFloat(getComputedStyle(el).minWidth) === 56)`), 'mobile settings overflowed or numeric suffixes changed size');
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await evaluate("$('#vitals-toggle').click()");
      assert(await evaluate("$('#vitals-toggle').matches('[aria-expanded=true]') && !$('#telemetry .m-telemetry-out') && !$('#telemetry').getAnimations().length"),
        'reduced motion still animated the health banner');
      await call('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      await evaluate('get = mediaFixture.get; post = mediaFixture.post; delete window.mediaFixture; go("summary")');
    }
  }
  const report = { pages, errors, failures, uploads, connection, modalKeyboard: true };
  if (output) await writeFile(join(output, 'browser-results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ views: views.length, pages: pages.length, errors, failures, uploads, connection, modalKeyboard: true,
    overflow: pages.filter((page) => page.scrollWidth > page.width + 1).map((page) => page.name) }, null, 2));
  assert.equal(errors.length, 0, 'uncaught browser exceptions');
  assert.equal(failures.length, 0, 'failed local HTTP responses');
} finally {
  if (ws) ws.close();
  browser.kill();
  await new Promise((done) => browser.exitCode !== null ? done() : browser.once('exit', done));
  for (let retry = 0; retry < 10; retry++) {
    try { await rm(profile, { recursive: true, force: true }); break; } catch { await sleep(100); }
  }
}
