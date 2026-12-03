// Unit test of static/censor.js (Privacy mode): node tests/censor_test.mjs
// Loads the engine into a bare vm context (no browser) and checks what it hides at each level.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, '..', 'static', 'censor.js'), 'utf8');
const ctx = vm.createContext({ location: { hostname: 'dash.example.net' }, console });
vm.runInContext("const S = { privacy: true, privLevels: {} }; const D = {}; const INST = { name: 'example.net', cdn_host: 'cdn.example.net', siblings: [] };", ctx);
vm.runInContext(code, ctx);
const run = (src) => vm.runInContext(src, ctx);
const levels = (l) => run(`S.privLevels = ${JSON.stringify(l)}`);
const all = (lv) => levels(Object.fromEntries(run('PV_IDS').map((id) => [id, lv])));

let failed = 0;
const eq = (name, got, want) => { if (got !== want) { failed++; console.log(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); } };
const plain = (s, cat) => run(`pvPlain(${JSON.stringify(s)}${cat ? ', ' + JSON.stringify(cat) : ''})`);
const html = (s) => run(`privatize(${JSON.stringify(s)})`);

// ---- hidden (the default)
all('hide');
eq('ip4', plain('203.0.113.42'), '•••.•••.•••.•••');
eq('ip6', plain('2001:db8::8a2e:370:7334'), '••••:••••:••••');
eq('loopback stays', plain('127.0.0.1'), '127.0.0.1');
eq('mac', plain('aa:bb:cc:dd:ee:ff'), '••:••:••:••:••:••');
eq('email', plain('alex@example.com'), '••••••@••••••');
eq('sentence', plain('from 198.51.100.7 to bob@mail.org'), 'from •••.•••.•••.••• to ••••••@••••••');
eq('url', plain('https://cdn.example.com/a/b.jpg?x=1'), 'https://••••••.•••/••••');
eq('webhook', plain('https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKl'), '••••••••••');
eq('windows path', plain('C:\\Users\\bob\\tax.xlsx'), '••••••••');
eq('system path', plain('see /mnt/data1/film.mkv now'), 'see •••••••• now');
eq('request path', plain('/images/gallery-01.png'), '/••••••');
eq('user agent', plain('Mozilla/5.0 (X11; Linux x86_64) Chrome/120'), '•••••••• ••••');
eq('token', plain('k3Jd92xQpL0aRw5TzYb7mNc1'), '••••••••••');
eq('hex id', plain('0123456789abcdef0123456789abcdef'), '••••••••••');
eq('numbers and units untouched', plain('req/s 4 / 4 Edges and/or 11/16/2026 12:30:45 v2.8.4 1.2.3.4.5'), 'req/s 4 / 4 Edges and/or 11/16/2026 12:30:45 v2.8.4 1.2.3.4.5');
eq('public docs host', plain('see dash.cloudflare.com'), 'see dash.cloudflare.com');
eq('by category', plain('Germany', 'geo'), '••••••');
eq('country code', plain('DE', 'geo'), '••');
eq('dashes stay', plain('–', 'path'), '–');

// ---- masked
all('mask');
eq('mask ip4', plain('203.0.113.42'), '203.0.•••.•••');
eq('mask ip6', plain('2001:db8:85a3::8a2e:370:7334'), '2001:db8:•••:•••');
eq('mask mac', plain('aa:bb:cc:dd:ee:ff'), 'aa:bb:cc:••:••:••');
eq('mask email', plain('alex@example.com'), 'a•••@example.com');
eq('mask url', plain('https://cdn.example.com/images/report.pdf?id=42'), 'https://c•••.e•••.com/i•••/r•••.pdf?•••');
eq('mask host+path', plain('cdn.example.com/a/b.jpg'), 'c•••.e•••.com/a•••/b•••.jpg');
eq('mask windows path', plain('C:\\Users\\bob\\tax.xlsx'), 'C:\\U•••\\b•••\\t•••.xlsx');
eq('mask path', plain('/images/gallery-01.png'), '/i•••/g•••.png');
eq('mask secret', plain('k3Jd92xQpL0aRw5TzYb7mNc1'), 'k3Jd••••••••');
eq('mask country code kept', plain('DE', 'geo'), 'DE');
eq('mask country name', plain('Germany', 'geo'), 'G•••');
eq('mask agent', plain('Mozilla/5.0 (X11; Linux x86_64)'), 'Mozilla/5.0 •••');

// ---- shown, and per category
all('show');
eq('show', plain('203.0.113.42 alex@example.com /a/b.png'), '203.0.113.42 alex@example.com /a/b.png');
levels({ ip: 'mask', email: 'show' });
eq('mixed levels', plain('203.0.113.42 alex@example.com'), '203.0.•••.••• alex@example.com');
run('S.privacy = false');
eq('privacy off changes nothing', plain('203.0.113.42'), '203.0.113.42');
eq('privacy off html', html('<b>203.0.113.42</b>'), '<b>203.0.113.42</b>');
run('S.privacy = true');
levels({});

// ---- the dictionary: what the API returned
run(`pvLearn({ rows: [{ user: 'marlene', host: 'files.corp.test', ua: 'curl/8 custom', path: '/x' }], files: [{ name: 'Holiday Photos', size: 1 }, { name: 'tax-2026.pdf', size: 2 }], presence: { zoe: {} }, token: 'short label' })`);
eq('known name in text', plain('signed in as marlene'), 'signed in as ••••••');
eq('known name whole', plain('Holiday Photos'), '••••••••');
eq('known file word', plain('opened tax-2026.pdf today'), 'opened •••••••• today');
eq('known host (odd tld)', plain('via files.corp.test now'), 'via •••••••• now'.replace('••••••••', '••••••.•••'));
eq('presence key is a user', plain('zoe'), '••••••');
eq('a label is not a secret', plain('short label'), 'short label');

// ---- HTML: text, tags, attributes, entities
levels({});
eq('text node', html('<span>203.0.113.42</span>'), '<span><span class="pvm">•••.•••.•••.•••</span></span>');
eq('attribute', html('<a title="client 203.0.113.42" href="#">x</a>'), '<a title="client •••.•••.•••.•••" href="#">x</a>');
eq('data-tip + aria', html('<i data-tip="a@b.com" aria-label="a@b.com"></i>'), '<i data-tip="••••••@••••••" aria-label="••••••@••••••"></i>');
eq('entities survive', html('<p>5 &lt; 6 &amp; 203.0.113.42&nbsp;&middot; done</p>'), '<p>5 &lt; 6 &amp; <span class="pvm">•••.•••.•••.•••</span>&nbsp;&middot; done</p>');
eq('tagged cell', html('<span data-pv="user" title="Zed Q">Zed Q</span>'), '<span data-pv="user" title="••••••"><span class="pvm">••••••</span></span>');
eq('nested tag keeps going', html('<div data-pv="file"><b>report</b> <i>x.pdf</i></div>'), '<div data-pv="file"><b><span class="pvm">••••••••</span></b> <i><span class="pvm">••••••••</span></i></div>');
eq('punctuation in a tag stays', html('<span data-pv="path">/</span>'), '<span data-pv="path">/</span>');
eq('skip', html('<section data-pv-skip><p>203.0.113.42</p></section><p>10.1.2.3</p>'), '<section data-pv-skip><p>203.0.113.42</p></section><p><span class="pvm">•••.•••.•••.•••</span></p>');
eq('script and svg untouched', html('<svg><title>203.0.113.42</title></svg><script>var a="10.0.0.1"</script>'), '<svg><title>203.0.113.42</title></svg><script>var a="10.0.0.1"</script>');
eq('option is plain text', html('<select><option value="1">203.0.113.42</option></select>'), '<select><option value="1">•••.•••.•••.•••</option></select>');
eq('input value blurred, kept', html('<input class="input" value="10.9.8.7">'), '<input data-pvin="1" class="input" value="10.9.8.7">');
eq('plain input untouched', html('<input class="input" value="hello">'), '<input class="input" value="hello">');
eq('password untouched', html('<input type="password" value="10.9.8.7">'), '<input type="password" value="10.9.8.7">');
eq('textarea blurred', html('<textarea id="t">host 10.9.8.7</textarea>'), '<textarea data-pvin="1" id="t">host 10.9.8.7</textarea>');
eq('avatar picture dropped', html('<img class="av" src="/api/avatar?user=zed&v=1" alt="">'), '<img class="av" data-pv-av="1" alt="">');
all('show');
eq('avatar kept when people are shown', html('<img class="av" src="/api/avatar?user=zed&v=1" alt="">'), '<img class="av" src="/api/avatar?user=zed&v=1" alt="">');
levels({});

// ---- table columns
eq('column: path', run("pvColKind('req', 'Path')"), 'path');
eq('column: host', run("pvColKind('req', 'Host')"), 'host');
eq('column: file name', run("pvColKind('files', 'Name')"), 'file');
eq('column: dns name', run("pvColKind('network-dns', 'Name')"), 'host');
eq('column: rule name is not hidden', run("pvColKind('srv-rules', 'Name')"), '');
eq('column: size', run("pvColKind('req', 'Size')"), '');

// ---- exports
eq('row export', run("JSON.stringify(pvRow({ ip: '203.0.113.9', host: 'cdn.example.com', path: '/a/b', status: 200, ua: 'Mozilla/5.0 (x)' }))"),
  '{"ip":"•••.•••.•••.•••","host":"••••••.•••","path":"/••••••","status":200,"ua":"•••••••• ••••"}');

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('censor_test: all passed');
