'use strict';
/* censor-ui.js - Settings › Preferences › Privacy: the master switch, whether privacy mode starts on, and per category whether
   it is Hidden, Masked or Shown. The engine is censor.js; the choices are preferences (privacy, privStart, privLevels in app.js),
   saved in this browser and synced with the account when Settings › Preferences › Sync is on. Loaded after app.js. */

const PV_STARTS = [['last', 'As I left it'], ['on', 'Always on'], ['off', 'Always off']];

// how a sample reads at a level, whatever the real settings are
function pvSample(cat, level, text) {
  const on = S.privacy, lv = S.privLevels;
  S.privacy = true; S.privLevels = { [cat]: level };
  try { return pvx(cat, text); } finally { S.privacy = on; S.privLevels = lv; }
}

function privacyPanel(row, toggle) {
  const lv = (id) => (S.privLevels && ['hide', 'mask', 'show'].includes(S.privLevels[id]) ? S.privLevels[id] : 'hide');
  const levelSeg = (id) => `<div class="seg-row">${PV_LEVELS.map(([v, l]) => `<button class="${lv(id) === v ? 'on' : ''}" data-act="pvSet" data-arg="${id}:${v}" aria-pressed="${lv(id) === v}">${l}</button>`).join('')}</div>`;
  const cats = PV_CATS.map(([id, label, what, sample]) => row(label, what + ' Example: ' + sample, `<span class="small dim nowrap">${esc(pvSample(id, lv(id), sample))}</span>${levelSeg(id)}`)).join('');
  const ctl = (items, cur, act) => `<div class="seg-row">${items.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" data-act="${act}" data-arg="${v}" aria-pressed="${cur === v}">${l}</button>`).join('')}</div>`;
  return `<section class="panel span2" data-pv-skip>
      <div class="ph"><h5>${icon(S.privacy ? 'eye-off' : 'eye')}Privacy</h5><span class="small dim">${S.syncPrefs ? '(synced to account)' : 'saved in this browser'}</span></div>
      ${row('Privacy mode', 'Hides sensitive information everywhere on the dashboard: tables, charts, tooltips, menus, dialogs, notifications, the command palette, the page title, copy and exports. The eye button in the header and Ctrl K switch it too.', toggle(S.privacy, 'pvToggle'))}
      ${row('Start with privacy mode', 'Whether the dashboard opens with privacy mode on.', ctl(PV_STARTS, S.privStart || 'last', 'pvStart'))}
      ${row('Everything at once', 'Set every category below. Privacy mode starts with everything Hidden.', `<span class="row" style="gap:6px"><button class="pill" data-act="pvPreset" data-arg="hide">${icon('eye-off', 'sm')}Hide all</button><button class="pill" data-act="pvPreset" data-arg="mask">${icon('shield', 'sm')}Mask all</button><button class="pill" data-act="pvPreset" data-arg="show">${icon('eye', 'sm')}Show all</button></span>`)}
      <div class="set-cat cap">What privacy mode covers</div>
      ${cats}
      <div class="small dim" style="padding:10px 2px 2px">Hidden replaces a value with dots. Masked keeps a hint: the first two parts of an IP address, the first letter of a name and the end of a file name. The settings apply while privacy mode is on. Log lines, error messages and notifications are scanned for every category above. The Code editor and downloads of your own files are not changed.</div>
    </section>`;
}

/* Turning privacy mode on: every value that is now hidden scrambles through random characters and settles into its
   mask, roughly left to right, in about 0.7 s. The page already holds the masked text (privatize() runs before anything
   is drawn), so nothing sensitive is shown: the effect only animates the dots of what is on screen. A text the next
   redraw changes is left to it. Off with Reduce motion. */
const PV_GLYPHS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz0123456789#%&@$?';
function pvScramble() {
  if (document.documentElement.classList.contains('reduce-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const vh = innerHeight, items = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => n.data.includes('•') && !n.parentElement.closest('script, style, textarea, [aria-hidden="true"]') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  for (let n; (n = walk.nextNode()) && items.length < 400;) {
    const r = n.parentElement.getBoundingClientRect();
    if (!r.width || r.bottom < 0 || r.top > vh) continue;
    const chars = [...n.data], spots = chars.map((c, i) => (c === '•' ? i : -1)).filter((i) => i >= 0);
    // each dot settles at its own moment: later along the text, plus a little jitter
    const at = spots.map((i) => 90 + (i / Math.max(1, chars.length - 1)) * 430 + Math.random() * 170);
    items.push({ n, chars, spots, at, last: n.data });
  }
  if (!items.length) return;
  const t0 = performance.now();
  let tick = -1;
  const frame = (now) => {
    const t = now - t0, step = Math.floor(t / 45);           // new random characters every 45 ms, not every frame
    let live = 0;
    if (step !== tick) {
      tick = step;
      for (const it of items) {
        if (!it.n.isConnected || it.n.data !== it.last) continue; // redrawn meanwhile: its text is current
        const out = it.chars.slice();
        let open = 0;
        it.spots.forEach((i, k) => { if (t < it.at[k]) { out[i] = PV_GLYPHS[(Math.random() * PV_GLYPHS.length) | 0]; open++; } });
        it.last = it.n.data = out.join('');
        if (open) live++;
      }
    } else live = 1;
    if (live && t < 900) requestAnimationFrame(frame);
    else for (const it of items) if (it.n.isConnected && it.n.data === it.last) it.n.data = it.chars.join('');
  };
  requestAnimationFrame(frame);
}
{
  const setPref0 = setPref;
  setPref = function (k, v) {
    const was = typeof S === 'object' && !!S.privacy;
    const r = setPref0.apply(this, arguments);
    if (k === 'privacy' && v && !was) requestAnimationFrame(pvScramble);
    return r;
  };
}

Object.assign(ACT, {
  pvToggle(v) { setPref('privacy', !!v); note(S.privacy ? 'Privacy mode on: sensitive information is hidden' : 'Privacy mode off'); },
  pvStart(v) { if (['last', 'on', 'off'].includes(v)) setPref('privStart', v); },
  pvSet(arg) {
    const [id, level] = String(arg).split(':');
    if (!PV_IDS.includes(id) || !['hide', 'mask', 'show'].includes(level)) return;
    setPref('privLevels', Object.assign({}, S.privLevels, { [id]: level }));
  },
  pvPreset(level) {
    if (!['hide', 'mask', 'show'].includes(level)) return;
    setPref('privLevels', Object.fromEntries(PV_IDS.map((id) => [id, level])));
  },
});

PALETTE_SOURCES.push(() => [
  { group: 'Settings', label: S.privacy ? 'Privacy mode: turn off' : 'Privacy mode: turn on', hint: '', icon: S.privacy ? 'eye' : 'eye-off', run: () => ACT.privacy() },
  { group: 'Settings', label: 'Privacy: hide everything', hint: '', icon: 'eye-off', run: () => ACT.pvPreset('hide') },
  { group: 'Settings', label: 'Privacy: mask partly', hint: '', icon: 'shield', run: () => ACT.pvPreset('mask') },
  { group: 'Settings', label: 'Privacy: show everything', hint: '', icon: 'eye', run: () => ACT.pvPreset('show') },
]);
