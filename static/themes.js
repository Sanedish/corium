'use strict';
/* themes.js - Settings › Appearance › Themes: interface style (Classic / Modern), colour palette, page background.
   boot.js turns the saved choices into attributes on <html> (window.StrataTheme.apply) and themes.css draws them; this file is
   the settings panel and its actions. Loaded after app.js, whose S (preferences), ACT, setPref and note() it uses.
   The uploaded picture is stored in this browser only (localStorage "strata:bgImage", scaled down first), not synced with the account. */

const UI_STYLES = [['classic', 'Classic'], ['modern', 'Modern']];
const LOGO_COLOURS = [['ink', 'Text colour'], ['accent', 'Accent colour']];

/* id, label, [bg, raised, text] for the dark and the light variant (only used to draw the preview cards; themes.css has the real values) */
const PALETTES = [
  ['slate', 'Slate', ['#10151d', '#1b2532', '#e6edf5'], ['#f4f6f9', '#ffffff', '#1c2635']],
  ['graphite', 'Graphite', ['#0e0e10', '#1c1c1f', '#ececee'], ['#f3f3f4', '#ffffff', '#17171a']],
  ['amoled', 'AMOLED black', ['#000000', '#131315', '#f2f2f2'], ['#f3f3f4', '#ffffff', '#17171a']],
  ['mocha', 'Mocha', ['#14100d', '#251e18', '#f0e8df'], ['#f5efe7', '#fffaf3', '#2b221b']],
  ['forest', 'Forest', ['#0c1210', '#18231e', '#e3eee8'], ['#eef3ef', '#fafdfb', '#16241d']],
  ['violet', 'Violet', ['#110f18', '#1f1b2d', '#ebe8f5'], ['#f3f1f9', '#fdfcff', '#1e1a2e']],
];
/* backgrounds: none, a solid colour, the patterns (drawn in themes.css) and a picture. SOLIDS are suggestions; the colour input takes any */
const PATTERNS = [['dots', 'Dots'], ['grid', 'Grid'], ['blueprint', 'Blueprint'], ['diagonal', 'Diagonal'], ['waves', 'Waves'], ['hex', 'Hexagons'], ['grain', 'Grain']];
const BACKGROUNDS = [['none', 'None'], ['solid', 'Solid colour']].concat(PATTERNS, [['image', 'Picture']]);
const SOLIDS = [['#0d0f12', 'Ink'], ['#1a1c21', 'Charcoal'], ['#141c18', 'Moss'], ['#1d1620', 'Plum'], ['#211a15', 'Espresso'], ['#e8e3d6', 'Sand'], ['#f2f0ea', 'Paper'], ['#d5d9dd', 'Stone']];
const BG_MAX_SIDE = 1920, BG_MAX_CHARS = 2400000; // the stored picture stays well under the browser's ~5 MB for one site

const bgPicture = () => { const v = store.get('bgImage', ''); return typeof v === 'string' && /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i.test(v) ? v : ''; };

function applyThemes(preview = {}) {
  window.StrataTheme?.apply((key, fallback) => preview[key] ?? S[key] ?? fallback);
}

function themesPanel(row, toggle, seg) {
  const dark = document.documentElement.dataset.theme === 'dark';
  const tint = /^#[0-9a-f]{6}$/i.test(S.lookTint) ? S.lookTint : '#6d5dfc';
  const pv = (bg, raised, text) => `<span class="pv" style="background:${bg}"><i class="ps" style="background:${raised}"></i><i class="pc" style="background:${raised}"></i><i class="pd" style="background:${raised}"></i><i class="pa" style="background:var(--color-accent)"></i></span>`;
  const palCards = PALETTES.map(([id, label, d, l]) => {
    const [bg, raised, text] = dark ? d : l;
    return `<button class="pcard ${S.lookPalette === id ? 'on' : ''}" data-act="setPalette" data-arg="${id}" aria-pressed="${S.lookPalette === id}">${pv(bg, raised, text)}<b>${esc(label)}</b></button>`;
  }).join('');
  const cbg = dark ? `color-mix(in oklab, ${tint} 9%, #09090a)` : `color-mix(in oklab, ${tint} 7%, #f7f7f8)`;
  const craised = dark ? `color-mix(in oklab, ${tint} 17%, #161619)` : `color-mix(in oklab, ${tint} 12%, #f1f1f3)`;
  const customCard = `<button type="button" class="pcard ${S.lookPalette === 'custom' ? 'on' : ''}" data-act="pickTint" aria-haspopup="dialog" aria-pressed="${S.lookPalette === 'custom'}">${pv(cbg, craised, '')}<b>Custom</b></button>`;
  const pic = bgPicture();
  const solidBg = /^#[0-9a-f]{6}$/i.test(S.lookBgColor) ? S.lookBgColor : '#1a1c21';
  const card = (id, label, body, attrs = '') => `<button class="pcard ${S.lookBg === id ? 'on' : ''}" data-act="setBg" data-arg="${id}" aria-pressed="${S.lookBg === id}">${body}<b>${esc(label)}</b></button>`;
  const base = /^#[0-9a-f]{6}$/i.test(S.lookBgColor) ? S.lookBgColor : 'var(--color-bg)';
  const bgCards = card('none', 'None', '<span class="pv" style="background:var(--color-bg)"><i class="ps" style="background:var(--color-raised)"></i><i class="pc" style="background:var(--color-raised)"></i><i class="pd" style="background:var(--color-raised)"></i></span>')
    + card('solid', 'Solid colour', `<span class="pv" style="background:${solidBg}"></span>`)
    + PATTERNS.map(([id, label]) => card(id, label, `<span class="pv" data-bgp="${id}" style="background:${base}"></span>`)).join('')
    + `<button class="pcard ${S.lookBg === 'image' ? 'on' : ''}" data-act="${pic ? 'setBg' : 'bgPick'}" data-arg="image" aria-pressed="${S.lookBg === 'image'}">
      <span class="pv art" style="${pic ? `background-image:url('${pic}')` : 'background:var(--color-surface)'}">${pic ? '' : '<i class="pa" style="background:var(--color-accent);left:calc(50% - 11%);right:auto;width:22%"></i>'}</span><b>${pic ? 'Custom' : 'Upload picture…'}</b></button>`;
  const slider = (id, label, min, max, val, unit) => `<label class="sliderow"><span>${label}</span><input type="range" id="th-${id}" min="${min}" max="${max}" step="1" value="${val}" aria-label="${label}"><output>${val}${unit}</output></label>`;
  const on = S.lookBg && S.lookBg !== 'none';
  return `<section class="panel span2">
      <div class="ph"><h5>${icon('layout-dashboard')}Themes</h5><span class="small dim">${S.syncPrefs ? '(synced to account)' : 'saved in this browser'}</span></div>
      ${row('Interface style', 'Classic is the ruled grid; Modern is a flat, quiet layout with a slim sidebar, bordered cards and Inter type (pick System or Mono as the typeface to keep your own).', seg(UI_STYLES, S.lookUi, 'setUi'))}
      ${row('Loading logo', 'The colour of the animated logo shown while a page or the dashboard loads.', seg(LOGO_COLOURS, S.lookLogo === 'accent' ? 'accent' : 'ink', 'setLogo'))}
      <div class="set-row block"><div class="min-w0"><div class="h800">Colour palette</div>
        <div class="small dim">The surface colours. Light and dark switch above; the accent colour is separate.</div></div>
        <div class="set-ctl"><div class="pgrid">${palCards}${customCard}</div></div></div>
      <div class="set-row block"><div class="min-w0"><div class="h800">Background</div>
        <div class="small dim">Panels turn to glass over it. A picture stays in this browser, it is not synced.</div></div>
        <div class="set-ctl"><div class="pgrid">${bgCards}</div>
          <input type="file" id="th-file" accept="image/*" hidden>
          ${on ? `<div class="bgctl">
            ${S.lookBg === 'solid' || PATTERNS.some(([k]) => k === S.lookBg) ? `<div class="swrow">${SOLIDS.map(([c, n]) => `<button class="swatch ${String(S.lookBgColor).toLowerCase() === c ? 'on' : ''}" style="background:${c}" data-act="setBgColor" data-arg="${c}" title="${esc(n)}"></button>`).join('')}
              <input type="color" class="input" data-change="bgColorPick" value="${esc(solidBg)}" title="Any colour" aria-label="Background colour" aria-haspopup="dialog"><button class="pill ${S.lookBgColor ? '' : 'on'}" data-act="setBgColor" data-arg="" title="Use the palette's own colour">Palette colour</button></div>` : ''}
            ${PATTERNS.some(([k]) => k === S.lookBg) ? slider('ink', 'Pattern strength', 2, 40, S.lookInk, ' %') : ''}
            ${S.lookBg === 'image' ? slider('dim', 'Dim', 0, 95, S.lookDim, ' %') + slider('blur', 'Blur', 0, 40, S.lookBlur, ' px') : ''}${slider('glass', 'Panel opacity', 20, 100, S.lookGlass, ' %')}
            <span class="row">${S.lookBg === 'image' ? `<button class="pill" data-act="bgPick">${icon('image', 'sm')}Change picture</button>` : ''}${pic ? `<button class="pill danger" data-act="bgForget">${icon('trash-2', 'sm')}Remove picture</button>` : ''}<button class="pill" data-act="themeReset">${icon('rotate-ccw', 'sm')}Reset themes</button></span></div>` : ''}
        </div></div>
    </section>`;
}

/* a picture is scaled to at most BG_MAX_SIDE px and re-encoded as JPEG (PNG when it has to stay transparent is not worth it here) */
function bgFromFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type)) return reject(new Error('That is not an image.'));
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, BG_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      let q = 0.84, out = c.toDataURL('image/jpeg', q);
      while (out.length > BG_MAX_CHARS && q > 0.4) { q -= 0.12; out = c.toDataURL('image/jpeg', q); }
      if (out.length > BG_MAX_CHARS) return reject(new Error('That picture is too large even after scaling it down.'));
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image.')); };
    img.src = url;
  });
}

Object.assign(ACT, {
  setPalette(v) { setPref('lookPalette', v); },
  pickTint() {
    pickHex('Surface tint', S.lookTint, (value) => {
      S.lookPalette = 'custom';
      setPref('lookTint', value);
    }, value => applyThemes(value ? { lookPalette: 'custom', lookTint: value } : {}));
  },
  setUi(v) { setPref('lookUi', v === 'modern' ? 'modern' : 'classic'); },
  setLogo(v) { setPref('lookLogo', v === 'accent' ? 'accent' : 'ink'); },
  setBg(v) { if (v === 'solid' && !S.lookBgColor) S.lookBgColor = SOLIDS[1][0]; setPref('lookBg', v); }, // a solid with no colour would look like "None"
  setBgColor(v) { setPref('lookBgColor', v); },
  bgColorPick(v) { setPref('lookBgColor', v); },
  bgPick() { const f = $('#th-file'); if (f) f.click(); },
  bgForget() { try { localStorage.removeItem('strata:bgImage'); } catch { /* nothing stored */ } if (S.lookBg === 'image') S.lookBg = 'none'; setPref('lookBg', S.lookBg); },
  themeReset() { Object.assign(S, LOOK_DEFAULTS); setPref('lookBg', 'none'); },
});

/* sliders follow the thumb live and are saved on release; the picture is read when chosen */
document.addEventListener('input', (e) => {
  const m = /^th-(ink|dim|blur|glass)$/.exec(e.target.id || '');
  if (!m) return;
  const key = { ink: 'lookInk', dim: 'lookDim', blur: 'lookBlur', glass: 'lookGlass' }[m[1]];
  S[key] = +e.target.value; applyThemes();
  const out = e.target.nextElementSibling; if (out) out.textContent = e.target.value + (m[1] === 'blur' ? ' px' : ' %');
});
document.addEventListener('change', (e) => {
  if (/^th-(ink|dim|blur|glass)$/.test(e.target.id || '')) { persist(); return; }
  if (e.target.id !== 'th-file') return;
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  bgFromFile(file).then((data) => {
    store.set('bgImage', data); S.lookBg = 'image'; setPref('lookBg', 'image');
  }).catch((err) => note(err.message, { err: true }));
});
function hexToHsv(hex, hue) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const value = Math.max(r, g, b);
  const chroma = value - Math.min(r, g, b);
  if (chroma) {
    if (value === r) hue = (g - b) / chroma;
    else if (value === g) hue = 2 + (b - r) / chroma;
    else hue = 4 + (r - g) / chroma;
    hue = (hue * 60 + 360) % 360;
  }
  return { hue, saturation: value ? chroma / value : 0, value };
}

function hsvToHex({ hue, saturation, value }) {
  // The red, green and blue channels share the same curve, offset around the hue wheel.
  const channel = offset => {
    const sector = (offset + hue / 60) % 6;
    const level = value * (1 - saturation * Math.max(0, Math.min(sector, 4 - sector, 1)));
    return Math.round(255 * level).toString(16).padStart(2, '0');
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

// Keep the draft outside the dashboard render tree while live data refreshes.
function pickHex(label, initial, apply, showPreview) {
  const dialog = document.createElement('dialog');
  dialog.className = 'hex-picker';
  dialog.setAttribute('aria-labelledby', 'hex-title');
  dialog.innerHTML = `<form><strong id="hex-title" tabindex="-1" autofocus></strong>
    <div class="hex-visual">
      <div class="hex-spectrum" aria-hidden="true"><span class="hex-cursor"></span></div>
      <input type="range" class="hex-hue" min="0" max="360" aria-label="Hue">
    </div>
    <div class="hex-entry"><label for="hex-value">HEX</label><input id="hex-value" class="input" spellcheck="false" autocomplete="off" autocapitalize="off" required
      pattern="#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})" title="Use 3 or 6 hexadecimal digits"><span class="hex-chip" aria-hidden="true"></span></div>
    <div class="hex-tones" role="group" aria-label="Colour swatches"></div>
    <div class="hex-actions"><button type="button" class="btn btn-secondary">Cancel</button><button class="btn btn-primary" type="submit">Apply</button></div></form>`;
  dialog.querySelector('#hex-title').textContent = label;
  const field = dialog.querySelector('#hex-value');
  const spectrum = dialog.querySelector('.hex-spectrum');
  const hue = dialog.querySelector('.hex-hue');
  field.value = /^#[0-9a-f]{6}$/i.test(initial) ? initial : '#6d5dfc';
  let hsv = hexToHsv(field.value, 0);

  function colour() {
    const hex = field.value.replace(/^#/, '').toLowerCase();
    return '#' + (hex.length === 3 ? [...hex].map(c => c + c).join('') : hex);
  }
  function draw(hex) {
    dialog.style.setProperty('--hex-colour', hex);
    dialog.style.setProperty('--hex-hue', `hsl(${hsv.hue} 100% 50%)`);
    spectrum.style.setProperty('--hex-saturation', `${hsv.saturation * 100}%`);
    spectrum.style.setProperty('--hex-darkness', `${(1 - hsv.value) * 100}%`);
    hue.value = Math.round(hsv.hue);
  }
  function fromField() {
    if (!field.validity.valid) return;
    const hex = colour();
    hsv = hexToHsv(hex, hsv.hue);
    draw(hex);
    showPreview(hex);
  }
  function fromSpectrum() {
    const hex = hsvToHex(hsv);
    field.value = hex;
    draw(hex);
    showPreview(hex);
  }
  function sample(e) {
    const { left, top, width, height } = spectrum.getBoundingClientRect();
    hsv.saturation = Math.max(0, Math.min(1, (e.clientX - left) / width));
    hsv.value = 1 - Math.max(0, Math.min(1, (e.clientY - top) / height));
    fromSpectrum();
  }
  spectrum.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    spectrum.setPointerCapture(e.pointerId);
    sample(e);
  };
  spectrum.onpointermove = e => { if (spectrum.hasPointerCapture(e.pointerId)) sample(e); };
  hue.oninput = () => { hsv.hue = hue.valueAsNumber; fromSpectrum(); };
  field.oninput = fromField;
  draw(field.value);

  const swatches = dialog.querySelector('.hex-tones');
  const colours = [
    '#FFFFFF', '#FFD2C2', '#FFE4AB', '#C9EBC4', '#BBE8DC', '#C2DEFC', '#D5C8F8', '#F6C4E0',
    '#999999', '#E65942', '#E9AF26', '#4C9C52', '#229F90', '#398ADA', '#8964D3', '#CA5497',
    '#000000', '#86392D', '#835D16', '#285532', '#205952', '#294C78', '#49386B', '#703550',
  ];
  for (const hex of colours) {
    const button = document.createElement('button');
    button.type = 'button';
    button.style.backgroundColor = hex;
    button.title = hex;
    button.setAttribute('aria-label', hex);
    button.onclick = () => { field.value = hex; fromField(); };
    swatches.append(button);
  }
  const dismiss = () => dialog.close();
  dialog.querySelector('.hex-actions button').onclick = dismiss;
  dialog.setAttribute('closedby', 'any');
  dialog.onclick = e => {
    if (e.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) dismiss();
  };
  dialog.querySelector('form').onsubmit = e => {
    e.preventDefault();
    dialog.close('apply');
    apply(colour());
  };
  dialog.onclose = () => {
    if (dialog.returnValue !== 'apply') showPreview(null);
    window.removeEventListener('pagehide', dismiss);
    dialog.remove();
  };
  window.addEventListener('pagehide', dismiss);
  // Dashboard shortcuts (including the underlying sheet's Escape handler) stay outside this dialog.
  dialog.onkeydown = e => e.stopPropagation();
  document.body.append(dialog);
  dialog.showModal();
}

// Preserve the input/change contracts used by appearance, branding and webhook forms.
function openHexInput(e) {
  const input = e.target;
  if (!input.matches?.('input[type=color]:enabled')) return;
  e.preventDefault();
  e.stopPropagation();
  const initial = input.value;
  const formInput = () => input.isConnected ? input : document.getElementById(input.id);
  const preference = { accentPick: 'accent', bgColorPick: 'lookBgColor' }[input.dataset.change];
  pickHex(input.getAttribute('aria-label') || input.title || 'Custom colour', initial, value => {
    if (input.dataset.change && ACT[input.dataset.change]) {
      ACT[input.dataset.change](value);
      return;
    }
    const target = formInput();
    if (!target) return;
    target.value = value;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }, value => {
    const target = formInput();
    if (target) target.value = value || initial;
    if (preference) applyThemes(value ? { [preference]: value } : {});
    if (input.id.startsWith('wh_col_')) {
      const legend = document.getElementById(input.id.replace('wh_col_', 'wh_lg_'));
      if (legend) legend.style.color = value || initial;
    }
  });
}
document.addEventListener('click', openHexInput, true);
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') openHexInput(e);
}, true);

/* command palette (Ctrl K): the same choices without opening Settings */
PALETTE_SOURCES.push((q) => [
  ...UI_STYLES.map(([k, l]) => ({ group: 'Settings', label: 'Interface style: ' + l, hint: S.lookUi === k ? 'current' : '', icon: 'layout-dashboard', run: () => ACT.setUi(k) })),
  ...PALETTES.map(([k, l]) => ({ group: 'Settings', label: 'Palette: ' + l, hint: S.lookPalette === k ? 'current' : '', icon: 'palette', run: () => ACT.setPalette(k) })),
  ...BACKGROUNDS.map(([k, l]) => ({ group: 'Settings', label: 'Background: ' + l, hint: S.lookBg === k ? 'current' : '', icon: 'image', run: () => ACT.setBg(k) })),
]);
