'use strict';
/* censor.js - Privacy mode: what the eye button in the header hides, and how.

   Everything the dashboard draws goes through privatize(html) before it is parsed (views, header, sidebar, overlays, sheets,
   toasts: patch(), render(), renderOverlay(), note(), openSheet() in app.js and control.js). So the text that reaches the DOM is
   already masked: copying a selection, the hover tip (hover.js reads the DOM), tooltips, aria labels and the morph that redraws
   the page every poll all see the masked text, and nothing has to be re-applied after a redraw. Plain strings that do not go
   through HTML (the page title, the clipboard, exports, the command palette) use pvPlain() / pvx().

   Nine categories (PV_CATS), each Hidden, Masked or Shown (Settings › Preferences › Privacy; every one starts Hidden). A piece
   of text is found in four ways:
     1. patterns:    IPv4 / IPv6 / MAC, e-mail, URLs and bare domains, tokens, keys and IDs, Windows / UNC / system paths,
                     request-style paths, user agents;
     2. dictionary:  values the API returned under a telling field name (pvLearn, called by get() and post()): user names, hosts,
                     paths, file and drive names, user agents ... A text that is exactly one of them is masked, and the user and
                     host names are also found inside longer text;
     3. columns:     table() tags a cell by its column heading (Path, Host, By, ...);
     4. tags:        data-pv="<category>" on any element masks all the text inside it (and its title / data-tip).
   data-pv-skip on an element leaves everything inside alone (the Privacy settings panel). Inputs and textareas that hold
   something sensitive are marked data-pvin, which CSS (dashboard.css) blurs; media and avatars are covered by CSS too, through
   the data-pv-<category> attributes applyAppearance() puts on <html>. Loaded before app.js: it only reads S, D and INST when called. */

const PV_CATS = [
  ['ip', 'IP addresses', 'Visitor, LAN, tunnel and origin addresses (IPv4 and IPv6) and MAC addresses.', '203.0.113.42'],
  ['email', 'E-mail addresses', 'Addresses of accounts, colleagues and recipients.', 'alex@example.com'],
  ['user', 'People', 'User and account names, colleagues, and profile pictures.', 'alex'],
  ['host', 'Domains and hosts', 'Site names, hostnames, machine and tunnel names, and the host of every link.', 'cdn.example.com'],
  ['path', 'Paths, links and queries', 'Request paths, query strings, referrers, short links and the path of every link.', '/images/report.pdf?id=42'],
  ['file', 'Files and folders', 'File, folder and drive names, folders on this machine, thumbnails and previews.', 'Holiday/IMG_0042.jpg'],
  ['agent', 'User agents', 'The browser, device and app string a visitor sends.', 'Mozilla/5.0 (X11; Linux x86_64)'],
  ['geo', 'Location', 'Countries, Cloudflare edge locations, cities and networks.', 'Germany · Frankfurt'],
  ['secret', 'Keys and secrets', 'API keys, tokens, webhook addresses, passwords, one-time secrets, Cloudflare zone, account and tunnel IDs.', 'k3Jd92xQpL0aRw5T'],
];
const PV_LEVELS = [['hide', 'Hidden'], ['mask', 'Masked'], ['show', 'Shown']];
const PV_IDS = PV_CATS.map((c) => c[0]);

const pvOn = () => typeof S === 'object' && !!S.privacy;
function pvLevel(cat) {
  if (!pvOn()) return 'show';
  const v = S.privLevels && S.privLevels[cat];
  return v === 'mask' || v === 'show' ? v : 'hide';
}

/* ------------------------------------------------------------------ masks */

const PV_HIDE = { ip: '•••.•••.•••.•••', email: '••••••@••••••', user: '••••••', host: '••••••.•••', path: '/••••••', file: '••••••••', agent: '•••••••• ••••', geo: '••••••', secret: '••••••••••' };
const pvFirst = (s) => { const c = [...String(s)][0]; return c && /[\p{L}\p{N}]/u.test(c) ? c : ''; };
const pvWord = (s) => pvFirst(s) + '•••';
const pvLoopback = (s) => /^(?:127\.|0\.0\.0\.0$)/.test(s) || /^(?:::1?|0:0:0:0:0:0:0:[01])$/.test(s);
function pvMaskIp(s) {
  if (pvLoopback(s)) return s;
  if (/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(s)) return s.slice(0, 8) + s[2] + '••' + s[2] + '••' + s[2] + '••';
  if (s.includes(':')) { const g = s.split(':').filter(Boolean); return (g.slice(0, 2).join(':') || '••••') + ':•••:•••'; }
  return s.split('.').slice(0, 2).join('.') + '.•••.•••';
}
const pvMaskEmail = (s) => { const i = s.lastIndexOf('@'); return i < 0 ? pvWord(s) : pvWord(s.slice(0, i)) + s.slice(i); };
function pvMaskHost(s) {
  const bare = s.replace(/^\*\./, '');
  if (/^[\d.]+$/.test(bare) || bare.includes(':') && !bare.includes('.')) return pvMaskIp(bare);
  const l = bare.split('.');
  const body = l.length < 2 ? pvWord(bare) : l.slice(0, -1).map(pvWord).join('.') + '.' + l[l.length - 1];
  return (s.startsWith('*.') ? '*.' : '') + body;
}
// a path or file name: the structure stays (/a•••/b•••/c•••.jpg), the names go; a query string or fragment becomes ?•••
function pvMaskPath(s) {
  const m = /^([^?#]*)([?#].*)?$/s.exec(s), tail = m[2] ? m[2][0] + '•••' : '';
  const out = m[1].split(/([\\/])/).map((seg, i) => {
    if (i % 2) return seg;
    if (!seg || /^[A-Za-z]:$/.test(seg) || seg === '.' || seg === '..') return seg;
    const dot = seg.lastIndexOf('.'), ext = dot > 0 && seg.length - dot <= 6 && /^\.\w+$/.test(seg.slice(dot)) ? seg.slice(dot) : '';
    return pvWord(ext ? seg.slice(0, dot) : seg) + ext;
  }).join('');
  return out + tail;
}
const pvMaskAgent = (s) => { const w = String(s).trim().split(/[\s(]/)[0]; return (w.length > 14 ? w.slice(0, 14) : w) + ' •••'; };
const pvMaskSecret = (s) => (s.length >= 14 ? s.slice(0, 4) : '') + '••••••••';
const pvMaskGeo = (s) => (/^[A-Z0-9]{2,3}$/.test(s) ? s : pvWord(s));
const PV_MASK = { ip: pvMaskIp, email: pvMaskEmail, user: (s) => (/^api:/.test(s) ? 'api:' + pvWord(s.slice(4)) : pvWord(s)), host: pvMaskHost, path: pvMaskPath, file: pvMaskPath, agent: pvMaskAgent, geo: pvMaskGeo, secret: pvMaskSecret };

// the text a category shows at its current level
function pvx(cat, s) {
  s = String(s ?? '');
  const lv = pvLevel(cat);
  if (lv === 'show' || !s.trim() || !PV_MASK[cat] || !/[\p{L}\p{N}]/u.test(s)) return s; // nothing but punctuation (–, /, ·) hides nothing
  if (lv === 'mask') return PV_MASK[cat](s);
  if (cat === 'ip') return /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(s) ? '••:••:••:••:••:••' : pvLoopback(s) ? s : s.includes(':') && !s.includes('.') ? '••••:••••:••••' : PV_HIDE.ip;
  if (cat === 'geo') return /^[A-Z]{2}$/.test(s) ? '••' : /^[A-Z0-9]{3}$/.test(s) ? '•••' : PV_HIDE.geo;
  if (cat === 'path') return s.startsWith('/') ? PV_HIDE.path : '••••••';
  return PV_HIDE[cat];
}

/* ------------------------------------------------------------------ entities */

const PV_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const pvDec = (s) => (s.indexOf('&') < 0 ? s : s.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z][a-z0-9]*));/gi, (m, d, h, n) => {
  try { return d ? String.fromCodePoint(+d) : h ? String.fromCodePoint(parseInt(h, 16)) : PV_ENT[n.toLowerCase()] !== undefined ? PV_ENT[n.toLowerCase()] : '\uE000' + n + '\uE001'; } catch { return m; }
}));
const pvEnc = (s) => s.replace(/[&<>" ]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', ' ': '&nbsp;' }[c])).replace(/\uE000([a-z0-9]+)\uE001/gi, '&$1;');

/* ------------------------------------------------------------------ the dictionary */

const PV_DICT = new Map();        // exact text -> category
const PV_NAMES = { user: new Set(), host: new Set() }; // also found inside longer text
const PV_STOP = new Set(['root', 'admin', 'user', 'users', 'owner', 'guest', 'api', 'system', 'anonymous', 'default', 'editor', 'viewer', 'none', 'true', 'false', 'null', 'unknown',
  'localhost', 'server', 'local', 'self', 'all', 'any', 'yes', 'no', 'files', 'name', 'site', 'host', 'path', 'drive', 'media', 'private', 'public', 'home', 'main', 'test']);
let pvDirty = true, pvRe = null;
// API field name -> category. Plurals hold arrays of strings.
const PV_FIELD = {
  ip: 'ip', client: 'ip', client_ip: 'ip', remote_ip: 'ip', addr: 'ip', ips: 'ip', last_ip: 'ip', src_ip: 'ip',
  user: 'user', username: 'user', actor: 'user', owner: 'user', author: 'user', by: 'user', created_by: 'user', display_name: 'user', login: 'user', account: 'user', users: 'user', who: 'user', colleague: 'user', recipient: 'user', member: 'user',
  host: 'host', hostname: 'host', hostnames: 'host', domain: 'host', domains: 'host', zone: 'host', zone_name: 'host', cdn_host: 'host', fqdn: 'host', site: 'host', hosts: 'host',
  ref: 'path', referrer: 'path', referer: 'path', url: 'path', uri: 'path', short: 'path', qs: 'path', slug: 'path', link: 'path', base_url: 'path',
  file: 'file', filename: 'file', folder: 'file', dir: 'file', directory: 'file', rel: 'file',
  ua: 'agent', user_agent: 'agent',
  token: 'secret', secret: 'secret', password: 'secret', api_key: 'secret', apikey: 'secret', webhook: 'secret', webhook_url: 'secret', zone_id: 'secret', account_id: 'secret', tunnel_id: 'secret', signing_key: 'secret', otp_secret: 'secret',
};
const PV_LIST = { paths: 'path', heavy: 'path', referrers: 'path', hosts: 'host' }; // arrays of {k: text}; the agents list holds browser names ("Edge"), not UA strings
const PV_NAMED = { files: 'file', dirs: 'file', drives: 'file', served: 'file', mounts: 'file', items: 'file', zone_roots: 'file', zones: 'host', records: 'host', accounts: 'user', users: 'user', colleagues: 'user', members: 'user', presets: null };
const PV_USERMAPS = new Set(['presence', 'avatars']);
function pvAdd(cat, v) {
  if (typeof v !== 'string') return;
  v = v.trim();
  if (v.length < 3 || v.length > 400 || /^[\d.,:% -]+$/.test(v)) return;
  if (cat === 'secret' && !/^[\w+\/=.:@~-]{12,}$/.test(v)) return; // a key, not a label such as "Password protect"
  if (PV_STOP.has(v.toLowerCase())) return;
  if (PV_DICT.size > 30000) { PV_DICT.clear(); PV_NAMES.user.clear(); PV_NAMES.host.clear(); }
  if (PV_DICT.get(v) !== cat) { PV_DICT.set(v, cat); }
  if ((cat === 'user' || cat === 'host') && v.length <= 80 && !PV_NAMES[cat].has(v) && PV_NAMES[cat].size < 400) { PV_NAMES[cat].add(v); pvDirty = true; }
}
function pvWalk(v, key, parent, depth) {
  if (v == null || depth > 7) return;
  if (typeof v === 'string') {
    let cat = PV_FIELD[key];
    if (key === 'name' && PV_NAMED[parent]) cat = PV_NAMED[parent];
    else if ((key === 'path' || key === 'root') && PV_NAMED[parent] === 'file') cat = 'file';
    else if (key === 'path' && !cat && v[0] === '/') cat = 'path';
    if (cat) pvAdd(cat, v);
    return;
  }
  if (Array.isArray(v)) {
    const list = PV_LIST[key];
    for (let i = 0, n = Math.min(v.length, 1500); i < n; i++) {
      const x = v[i];
      if (typeof x === 'string') { const c = PV_FIELD[key] || list; if (c) pvAdd(c, x); }
      else if (x && typeof x === 'object') { if (list && typeof x.k === 'string') pvAdd(list, x.k); pvWalk(x, key, key, depth + 1); }
    }
    return;
  }
  if (typeof v === 'object') {
    // something with a name and a size, a date or a folder is a file or a folder
    if (typeof v.name === 'string' && !PV_NAMED[parent] && ('size' in v || 'mtime' in v || 'cat' in v || 'files' in v)) pvAdd('file', v.name);
    if (PV_USERMAPS.has(key)) for (const u of Object.keys(v).slice(0, 500)) pvAdd('user', u);
    for (const k in v) pvWalk(v[k], k, parent, depth + 1);
  }
}
// called with every JSON the dashboard fetches (get / post in app.js)
function pvLearn(json) {
  try { pvWalk(json, '', '', 0); } catch { /* a malformed answer is not worth a broken page */ }
}
function pvSeed() { // what the page itself knows
  try {
    if (typeof INST === 'object' && INST) {
      pvAdd('host', INST.name); pvAdd('host', INST.cdn_host);
      for (const s of INST.siblings || []) { pvAdd('host', s.name); }
    }
    pvAdd('host', location.hostname);
    if (typeof D === 'object' && D) { if (D.me) pvAdd('user', D.me.user); if (D.live && D.live.host) pvAdd('host', D.live.host.name); }
  } catch { /* not ready yet */ }
}

/* ------------------------------------------------------------------ patterns */

const PV_TLD = 'com|net|org|io|dev|app|cloud|xyz|info|biz|co|uk|de|fr|nl|eu|us|ca|au|ru|cn|jp|tv|me|gg|lol|local|lan|internal|home|arpa|pro|online|site|store|tech|top|club|live|link|ly|ws|vip|ninja|moe|pw|gq|ga|se|fi|dk|cz|at|ch|be|pt|gr|tr|ua|kr|tw|hk|sg|nz|za|mx|br|es';
const PV_PUBLIC = /(?:^|\.)(?:cloudflare\.com|cloudflare-dns\.com|github\.com|abuseipdb\.com|w3\.org|mozilla\.org|iana\.org|letsencrypt\.org|caddyserver\.com|python\.org|lucide\.dev|discord\.com|slack\.com)$/i;
const PV_H = '[0-9a-f]{1,4}';
const PV_SRC = {
  url: String.raw`\b(?:https?|wss?|ftp|sftp|ssh|smb|s3|otpauth(?:-migration)?):\/\/[^\s<>"'\`]*[^\s<>"'\`.,;:!?)\]}]`,
  email: String.raw`(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+`,
  mac: String.raw`(?<![\w:-])(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?![\w:-])`,
  ip4: String.raw`(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\w|\.\d)`,
  ip6: String.raw`(?<![\w:.])(?:(?:${PV_H}:){7}${PV_H}|(?:${PV_H}:){1,7}:(?:${PV_H}(?::${PV_H}){0,5})?|::(?:${PV_H}:){0,6}${PV_H})(?![\w:])`,
  uuid: String.raw`(?<![\w-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])`,
  jwt: String.raw`eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}`,
  pre: String.raw`(?<![\w-])(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|glpat|cfut|cfk|hf|sg)[-_][A-Za-z0-9_-]{12,}|(?<![\w-])(?:AKIA|AIza)[A-Za-z0-9_-]{16,}`,
  win: String.raw`(?<![\w])(?:[A-Za-z]:[\\/]|\\\\[\w.$-]+\\)[^\s<>"|*?]*[^\s<>"|*?.,;:!)]`,
  sys: String.raw`(?<![\w:/.~-])\/(?:mnt|home|srv|var|opt|usr|data\d*|media|volume\d*|Users|root|etc|tmp|nas|share|shares)\/[^\s<>"']*[^\s<>"'.,;:!)]`,
  dom: String.raw`(?<![\w@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${PV_TLD})(?![\w-])(?:\/[^\s<>"']*[^\s<>"'.,;:!)])?`,
  ua: String.raw`\b(?:Mozilla|Opera)\/\d[^\n<>"]*`,
  tok: String.raw`(?<![\w+=.-])[A-Za-z0-9_-]{20,}(?![\w+=-])`,
  path: String.raw`(?<![\w/:.~%-])\/(?:[\w.~%+@!$&'()*,;=:-]+\/)*[\w.~%+@!$&'()*,;=:-]+\/?(?:\?[^\s<>"']*)?`,
};
const pvEsc = (s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
function pvBuild() {
  const names = (set, flags) => (set.size ? '(?<![\\w.-])(?:' + [...set].sort((a, b) => b.length - a.length).map(pvEsc).join('|') + ')(?![\\w-])' : '(?!)');
  // case-insensitive for everything but the user names (alex is not ALEX), so the user names get their own group with its own check
  const src = ['url', 'email', 'mac', 'ip4', 'ip6', 'uuid', 'jwt', 'pre', 'win', 'sys'].map((k) => `(?<${k}>${PV_SRC[k]})`).join('|')
    + `|(?<dom>${PV_SRC.dom})|(?<hst>${names(PV_NAMES.host)}(?:\\/[^\\s<>"']*[^\\s<>"'.,;:!)])?)|(?<ua>${PV_SRC.ua})|(?<tok>${PV_SRC.tok})|(?<path>${PV_SRC.path})`;
  pvRe = new RegExp(src, 'gi');
  pvUserRe = PV_NAMES.user.size ? new RegExp(names(PV_NAMES.user), 'g') : null;
  pvDirty = false;
}
let pvUserRe = null;
const PV_WORD = /[^\s·|,;()[\]{}"'<>=]+/g;

// a URL or "host/path": host and path are masked at their own levels
function pvMaskUrl(u) {
  const m = /^([a-z][\w+.-]*:\/\/)?(?:([^@/?#\s]*)@)?(\[[^\]]+\]|[^/?#\s:]+)(:\d+)?([/?#].*)?$/is.exec(u);
  if (!m) return pvx('path', u);
  const [, scheme = '', info, host, port = '', rest = ''] = m;
  if (/^otpauth/i.test(scheme) || /webhooks?\/|\/hooks\/|\/services\/T[A-Z0-9]+\/|[?&](?:token|key|sig|secret|apikey|api_key|access_token|password|pwd)=/i.test(u)) {
    if (pvLevel('secret') === 'show') return u;
    return pvLevel('secret') === 'hide' ? '••••••••••' : scheme + pvMaskHost(host) + port + '/•••';
  }
  const isIp = /^[\d.]+$/.test(host) || host.startsWith('[');
  const h = isIp ? pvx('ip', host.replace(/^\[|\]$/g, '')) : PV_PUBLIC.test(host) ? host : pvx('host', host);
  const r = rest ? (pvLevel('path') === 'show' ? rest : pvLevel('path') === 'hide' ? (rest[0] === '/' ? '/••••' : '?•••') : pvMaskPath(rest)) : '';
  return scheme + (info ? (pvLevel('secret') === 'show' ? info : '•••') + '@' : '') + h + port + r;
}
// one regex match -> the text to show instead (or null: leave it)
function pvDecide(m, raw) {
  const g = m.groups, t = m[0];
  if (g.url) return pvMaskUrl(t);
  if (g.email) return pvx('email', t);
  if (g.mac || g.ip4 || g.ip6) return pvx('ip', t);
  if (g.uuid || g.jwt || g.pre) return pvx('secret', t);
  if (g.win || g.sys) return pvx('file', t);
  if (g.hst) return PV_PUBLIC.test(t.split('/')[0]) ? null : t.includes('/') ? pvMaskUrl(t) : pvx('host', t);
  if (g.dom) return PV_PUBLIC.test(t.split('/')[0]) ? null : t.includes('/') ? pvMaskUrl(t) : pvx('host', t);
  if (g.ua) return pvx('agent', t);
  if (g.tok) {
    if (/^[0-9a-f]{32,}$/i.test(t)) return pvx('secret', t);
    const sep = (t.match(/[_-]/g) || []).length;
    if (/\d/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t) && sep <= 2 && !/^\d/.test(t)) return pvx('secret', t);
    if (/^[A-Z2-7]{20,64}$/.test(t) && /[2-7]/.test(t)) return pvx('secret', t);
    return null;
  }
  if (g.path) {
    const segs = t.split('?')[0].split('/').filter(Boolean);
    if (segs.length >= 2 || /\.\w{1,6}(?:$|\?)/.test(t) || (segs[0] || '').length >= 5 || t.includes('?')) return pvx('path', t);
    return null;
  }
  return null;
}

/* text -> masked text. `html`: pieces are returned as <span class="pvm"> and the rest HTML-escaped; otherwise plain text. */
function pvScan(raw, html) {
  if (pvDirty || !pvRe) pvBuild();
  pvRe.lastIndex = 0;
  let out = '', last = 0, changed = false;
  const put = (s) => (html ? pvEnc(s) : s);
  const wrap = (s) => (html ? '<span class="pvm">' + pvEnc(s) + '</span>' : s);
  const words = (s) => { // words the dictionary knows (a folder, a path, a name) in a stretch the patterns left alone
    if (!PV_DICT.size) return put(s);
    let o = '', l = 0;
    for (const m of s.matchAll(PV_WORD)) {
      const c = PV_DICT.get(m[0]);
      if (!c || m[0].length < 4 || pvLevel(c) === 'show') continue;
      o += put(s.slice(l, m.index)) + wrap(pvx(c, m[0])); l = m.index + m[0].length; changed = true;
    }
    return o + put(s.slice(l));
  };
  const pass = (s) => { // user names, then dictionary words, in the stretch the main pattern left alone
    if (!pvUserRe || pvLevel('user') === 'show') return words(s);
    let o = '', l = 0;
    pvUserRe.lastIndex = 0;
    for (let m; (m = pvUserRe.exec(s));) { o += words(s.slice(l, m.index)) + wrap(pvx('user', m[0])); l = m.index + m[0].length; changed = true; if (!m[0]) pvUserRe.lastIndex++; }
    return o + words(s.slice(l));
  };
  for (let m; (m = pvRe.exec(raw));) {
    if (!m[0]) { pvRe.lastIndex++; continue; }
    const rep = pvDecide(m, raw);
    if (rep == null || rep === m[0]) continue;
    out += pass(raw.slice(last, m.index)) + wrap(rep);
    last = m.index + m[0].length;
    changed = true;
  }
  if (!changed && !pvUserRe && !PV_DICT.size) return null;
  const rest = pass(raw.slice(last));
  return changed ? out + rest : null;
}

/* ------------------------------------------------------------------ strings that are not HTML */

function pvPlain(s, cat) {
  if (!pvOn() || s == null || s === '') return s;
  s = String(s);
  if (cat && PV_MASK[cat] && pvLevel(cat) !== 'show') { const lead = /^\s*/.exec(s)[0], core = s.trim(); return core ? lead + pvx(cat, core) + s.slice(lead.length + core.length) : s; }
  const known = PV_DICT.get(s.trim());
  if (known && pvLevel(known) !== 'show') return pvx(known, s.trim());
  const r = pvScan(s, false);
  return r == null ? s : r;
}
// a text with something in it to hide (decides which inputs get blurred)
const pvSensitive = (s) => { s = String(s ?? ''); return !!s && pvPlain(s) !== s; };
// a request / log row for an export, field by field
const PV_ROWKIND = { ip: 'ip', host: 'host', path: 'path', qs: 'path', ref: 'path', ua: 'agent', country: 'geo', colo: 'geo', user: 'user', by: 'user', actor: 'user', email: 'email' };
function pvRow(r) {
  if (!pvOn() || !r || typeof r !== 'object') return r;
  const o = {};
  for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'string' ? pvPlain(v, PV_ROWKIND[k]) : v;
  return o;
}

/* ------------------------------------------------------------------ HTML */

const PV_VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'area', 'col', 'source', 'track', 'embed', 'base', 'param']);
const PV_RAW = new Set(['script', 'style', 'svg', 'title', 'template', 'noscript', 'textarea']); // text left as it is (a textarea is edited: CSS blurs it)
const PV_ATTR = /\s(title|data-tip|aria-label|alt)="([^"]*)"/gi;
// "Path" -> 'path', by the column heading and the table it is in
function pvColKind(tableKey, label) {
  const l = String(label || '').trim().toLowerCase();
  if (!l) return '';
  if (/^(path|referrer|referer|url prefix|short url|target|original path|sample probe|hostname \/ path)$/.test(l)) return 'path';
  if (/^(host|hostname|hostnames|domain)$/.test(l)) return 'host';
  if (/^(by|user|account|actor|owner|who)$/.test(l)) return 'user';
  if (/^(country|cc|edge|location|city|network|asn|org)$/.test(l)) return 'geo';
  if (/^(file|folder|drive)$/.test(l)) return 'file';
  if (l === 'name') return /^(files|trash|anfiles|anfolders|analyze|srv-drives)/.test(tableKey) ? 'file' : /dns/.test(tableKey) ? 'host' : '';
  if (l === 'user-agent' || l === 'ua') return 'agent';
  if (l === 'code') return /^vis-countries|^ins/.test(tableKey) ? 'geo' : /^links/.test(tableKey) ? 'path' : '';
  return '';
}
function pvAttrs(tag, kind) {
  return tag.replace(PV_ATTR, (a, name, val) => {
    if (!val) return a;
    const raw = pvDec(val);
    let out;
    if (kind && pvLevel(kind) !== 'show') {
      const lines = raw.split('\n');
      out = lines.map((ln, i) => {
        if (i === 0) return pvPlain(ln, kind);
        const p = ln.split('\t');
        return p.length > 1 ? p.map((x, j) => (j === 1 ? pvPlain(x, kind) : x)).join('\t') : pvPlain(ln);
      }).join('\n');
    } else out = pvPlain(raw);
    return out === raw ? a : ` ${name}="${pvEnc(out)}"`;
  });
}

function privatize(html, noDict) { // noDict: chrome with fixed labels (sidebar, tabs): only patterns and tags apply
  if (!pvOn() || !html) return html;
  html = String(html);
  pvSeed();
  // textareas keep their text for editing: blurred by CSS when they hold something sensitive
  html = html.replace(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi, (m, a, c) => (/data-pvin/.test(a) || !pvSensitive(pvDec(c)) ? m : `<textarea data-pvin="1"${a}>${c}</textarea>`));
  const parts = html.split(/(<[^>]*>)/), out = [];
  const stack = [];                     // open elements: { name, kind, skip, plain }
  const top = () => stack[stack.length - 1] || { kind: '', skip: false, plain: false };
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 0) { // text
      const ctx = top();
      if (!part || ctx.skip || !/\S/.test(part)) { out.push(part); continue; }
      const raw = pvDec(part), lead = /^\s*/.exec(raw)[0], core = raw.trim();
      const wrapTok = (s) => (ctx.plain ? pvEnc(s) : '<span class="pvm">' + pvEnc(s) + '</span>');
      if (ctx.kind && pvLevel(ctx.kind) !== 'show') {
        const hid = pvx(ctx.kind, core);
        out.push(hid === core ? part : pvEnc(lead) + wrapTok(hid) + pvEnc(raw.slice(lead.length + core.length)));
        continue;
      }
      const known = noDict ? null : PV_DICT.get(core);
      if (known && pvLevel(known) !== 'show') { out.push(pvEnc(lead) + wrapTok(pvx(known, core)) + pvEnc(raw.slice(lead.length + core.length))); continue; }
      const r = pvScan(raw, !ctx.plain);
      out.push(r == null ? part : r);
      continue;
    }
    const m = /^<(\/?)([a-z][a-z0-9:-]*)/i.exec(part);
    if (!m) { out.push(part); continue; } // comment, doctype
    const name = m[2].toLowerCase();
    if (m[1]) { // closing tag
      for (let k = stack.length - 1; k >= 0; k--) if (stack[k].name === name) { stack.length = k; break; }
      out.push(part);
      continue;
    }
    const parent = top();
    const dk = /\sdata-pv="([a-z]+)"/i.exec(part);
    const kind = dk && PV_IDS.includes(dk[1]) ? dk[1] : parent.kind;
    const skip = parent.skip || PV_RAW.has(name) || /\sdata-pv-skip\b/.test(part);
    let tag = skip ? part : pvAttrs(part, kind);
    if (!skip && name === 'input' && !/\stype="(?:password|checkbox|radio|range|color|file|hidden|submit|button)"/i.test(tag)) {
      const v = /\svalue="([^"]*)"/i.exec(tag);
      if (v && v[1] && !/data-pvin/.test(tag) && ((kind && pvLevel(kind) !== 'show') || pvSensitive(pvDec(v[1])))) tag = tag.replace(/^<input/i, '<input data-pvin="1"');
    }
    if (!skip && name === 'img' && /\ssrc="[^"]*\/api\/avatar\?/i.test(tag) && pvLevel('user') !== 'show') tag = tag.replace(/\ssrc="[^"]*"/i, ' data-pv-av="1"');
    out.push(tag);
    if (!PV_VOID.has(name) && !part.endsWith('/>')) stack.push({ name, kind, skip, plain: parent.plain || name === 'option' });
  }
  return out.join('');
}

/* the chrome that is not rendered from templates: the site name beside the logo (index.html) */
function pvStatic() {
  document.querySelectorAll('[data-pv-static]').forEach((el) => {
    if (el.dataset.pvOrig == null) el.dataset.pvOrig = el.textContent;
    const t = pvOn() ? pvx(el.dataset.pvStatic, el.dataset.pvOrig) : el.dataset.pvOrig;
    if (el.textContent !== t) el.textContent = t;
  });
}
