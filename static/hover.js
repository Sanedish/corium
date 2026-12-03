/* hover.js - one floating tip (#hovertip, look in hover.css) for the whole dashboard, without changing the views:
     * chart marks: an element with data-tip, or a .slabs / .stackbar / .heat mark with a title, shows its numbers at once
       and the tip slides along as the pointer moves from mark to mark;
     * cut-off text: anything shortened with an ellipsis (text-overflow or a line clamp) shows its full text after a
       short rest - cells, headings, labels, anywhere, with no markup needed;
     * titles on data rows (table cells, bar lists, log lines) use the same tip instead of the browser's.
   data-tip is plain text: the first line is the heading, "key<TAB>value[<TAB>var(--colour)]" lines become rows and
   any other line a note. The tip is built from text nodes only, so what visitors put into paths and user agents stays
   text. While the tip stands in for a title, that title is taken off the element (the native tooltip would show too)
   and put back afterwards. Views are morphed in place on every poll, so the tip re-reads what is under the pointer
   after each render. Load after motion.js. */
(() => {
  const tip = document.createElement('div');
  tip.id = 'hovertip';
  tip.setAttribute('aria-hidden', 'true');
  document.body.appendChild(tip);

  const MARK = '.slab, .slabs span, .stackbar i, .heat span:not(.lbl)';
  const ROW = '.trow > span, .logline span, .bl span';
  const SKIP = 'input, textarea, select, option, .CodeMirror, #hovertip';
  const REST = 320; // ms the pointer rests on text before its tip shows; marks answer at once
  const TOP_FILES_REST = 900; // avoid opening file details while moving across the list
  const zoom = () => (typeof zoomNow === 'number' && zoomNow > 0 ? zoomNow : 1);
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const loose = (s) => norm(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  /* ---- the title the tip stands in for */
  let held = null; // { el, title }
  const titleOf = (el) => (held && held.el === el ? held.title : el.getAttribute('title')) || '';
  function release() {
    if (held && held.el.isConnected && !held.el.hasAttribute('title')) held.el.setAttribute('title', held.title);
    held = null;
  }
  function hold(el) {
    if (!el || !held || held.el !== el) release();
    if (!el || !el.hasAttribute('title')) return;
    held = { el, title: el.getAttribute('title') }; // a morph may have written a newer one
    el.removeAttribute('title');
  }
  // the nearest title from the hovered element up to (and a little above) the element the tip is about
  function titleHost(t, top) {
    for (let el = t, above = 0; el && el !== document.body && above < 3; el = el.parentElement) {
      if (titleOf(el)) return el;
      if (el === top || above) above++;
    }
    return null;
  }

  /* ---- what, if anything, the element under the pointer has to say */
  function parse(s) {
    const lines = String(s).split('\n');
    const m = { head: norm(lines[0]), rows: [], notes: [] };
    for (const l of lines.slice(1)) {
      const p = l.split('\t');
      if (p.length > 1) m.rows.push({ k: norm(p[0]), v: norm(p[1]), sw: /^var\(--[\w-]+\)$/.test(p[2] || '') ? p[2] : '' });
      else if (norm(l)) m.notes.push(norm(l));
    }
    return m;
  }
  function cutOff(t) {
    for (let el = t, i = 0; el && el !== document.body && i < 4; el = el.parentElement, i++) {
      const wide = el.scrollWidth > el.clientWidth, tall = el.scrollHeight > el.clientHeight + 1;
      if (!wide && !tall) continue;
      const cs = getComputedStyle(el);
      if (wide && cs.textOverflow === 'ellipsis' && cs.overflowX !== 'visible') return el;
      if (tall && cs.webkitLineClamp && cs.webkitLineClamp !== 'none' && cs.overflowY !== 'visible') return el;
    }
    return null;
  }
  function resolve(t) {
    if (!t || t.nodeType !== 1 || t.closest(SKIP)) return null;
    let host = t.closest('[data-tip]');
    if (host && host.dataset.tip) {
      const mark = host.matches(MARK);
      return Object.assign(parse(host.dataset.tip), { host, mark, anchor: (host.matches('.slab') && host.firstElementChild) || host, th: titleOf(host) ? host : null });
    }
    for (host = t.closest(MARK); host; host = host.parentElement && host.parentElement.closest(MARK)) {
      if (!titleOf(host)) continue;
      const parts = titleOf(host).split(' · ').map(norm).filter(Boolean);
      return { host, mark: true, anchor: host, th: host, head: parts[0] || '', rows: [], notes: parts.slice(1) };
    }
    const cut = cutOff(t);
    if (cut) {
      const text = norm(cut.textContent).slice(0, 2000);
      if (!text) return null;
      // its title joins in as a second line when it says more than the text itself (a user agent behind "Chrome")
      const th = titleHost(t, cut), extra = th ? norm(titleOf(th)).slice(0, 800) : '';
      const a = loose(text), b = loose(extra);
      return { host: cut, mark: false, anchor: cut, th, text, rows: [], notes: b && !a.includes(b) ? [extra] : [] };
    }
    host = t.closest(ROW);
    if (host && titleOf(host)) {
      const extra = norm(titleOf(host));
      if (loose(extra) === loose(host.textContent)) return null; // says nothing the cell does not already show
      return { host, mark: false, anchor: host, th: host, text: extra.slice(0, 2000), rows: [], notes: [] };
    }
    return null;
  }

  /* ---- drawing */
  const add = (parent, tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  function fill(m) {
    const text = m.text || '';
    const key = JSON.stringify([m.head, text, m.rows, m.notes]);
    if (tip._key === key) return;
    tip._key = key;
    tip.textContent = '';
    if (m.head) add(tip, 'b', 'h', m.head);
    if (text) add(tip, 'div', 'txt', text);
    if (m.rows.length) {
      const g = add(tip, 'div', 'rows');
      for (const r of m.rows) {
        const k = add(g, 'span', 'k');
        if (r.sw) add(k, 'i', 'sw').style.background = r.sw;
        k.appendChild(document.createTextNode(r.k));
        add(g, 'span', 'v', r.v);
      }
    }
    for (const n of m.notes) add(tip, 'div', 'note', n);
  }
  // marks: centred above the mark (below when there is no room); text: under its start, so the eye stays on the line.
  // Rects and the pointer are in screen px, the tip is positioned inside the zoomed page (as menus are in app.js).
  function place(m, slide) {
    const z = zoom(), vw = innerWidth / z, vh = innerHeight / z;
    const r = m.anchor.getBoundingClientRect(), b = tip.getBoundingClientRect();
    const w = b.width / z, h = b.height / z;
    const a = { l: r.left / z, r: r.right / z, t: r.top / z, b: r.bottom / z };
    let x, y;
    if (m.mark) {
      x = (a.l + a.r) / 2 - w / 2;
      y = a.t - h - 9;
      if (y < 6) y = a.b + 9;
    } else {
      x = a.l - 11;
      y = a.b + 5;
      if (y + h > vh - 6) y = a.t - h - 5;
    }
    x = Math.max(6, Math.min(x, vw - w - 6));
    y = Math.max(6, Math.min(y, vh - h - 6));
    tip.classList.toggle('jump', !slide);
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  /* ---- showing and hiding */
  let cur = null, timer = 0, pending = null, px = -1, py = -1;
  const under = () => (px < 0 ? null : resolve(document.elementFromPoint(px, py)));
  function show(m) {
    const slide = !!cur && tip.classList.contains('on') && (cur.host === m.host || (m.mark && cur.host.parentNode === m.host.parentNode));
    fill(m);
    place(m, slide);
    hold(m.th);
    tip.classList.add('on');
    cur = m;
  }
  function hide() {
    clearTimeout(timer);
    timer = 0;
    pending = null;
    cur = null;
    tip.classList.remove('on');
    release();
  }
  function consider(m) {
    if (!m) { hide(); return; }
    if (m.mark || (cur && cur.host === m.host)) { clearTimeout(timer); timer = 0; show(m); return; }
    if (timer && pending === m.host) return;
    hide();
    hold(m.th); // already now: the browser's own tooltip must not win the race during the rest
    pending = m.host;
    timer = setTimeout(() => {
      timer = 0; pending = null;
      const now = under();
      if (now && now.host === m.host) show(now); else release();
    }, m.host.matches('.top-files-panel .tf') ? TOP_FILES_REST : REST);
  }

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    px = e.clientX; py = e.clientY;
    consider(resolve(e.target));
  }, { passive: true });
  document.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') { px = e.clientX; py = e.clientY; } }, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => { px = py = -1; hide(); });
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'contextmenu']) document.addEventListener(ev, hide, { passive: true, capture: true });
  document.addEventListener('scroll', hide, { passive: true, capture: true });
  window.addEventListener('blur', hide);

  /* ---- live views: the rows and bars under a resting pointer change with every poll */
  function refresh() {
    if (!cur && !held) return;
    const m = under();
    if (cur) {
      if (m && (m.mark || m.host === cur.host)) show(m);
      else consider(m);
    } else if (timer && m) hold(m.th); // the morph wrote the title back while the tip is still resting
  }
  if (typeof render === 'function') {
    const render0 = render;
    render = function () { const r = render0.apply(this, arguments); try { refresh(); } catch (e) { console.error(e); } return r; };
  }
})();
