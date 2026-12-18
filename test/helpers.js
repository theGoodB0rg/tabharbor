// Shared test scaffolding: a private state dir, a local fixture site, and an independent "outsider" CDP client
// that plays the human / a foreign tool so tests can check nothing outside a lease is ever touched.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tabharbor-test-'));
process.env.TABHARBOR_HOME = path.join(TMP, 'home');
fs.mkdirSync(process.env.TABHARBOR_HOME, { recursive: true });

// Headless by default so the suite can run unattended; TH_HEADED=1 exercises real background-tab behaviour.
export const CHROME_ARGS = process.env.TH_HEADED ? [] : ['--headless=new'];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const profileDir = (name) => path.join(TMP, 'profiles', name);

const PAGES = {
  '/page': (q) => `<title>page ${q.id}</title><h1>Page ${q.id}</h1>
    <input id="in" aria-label="name"><button id="add" onclick="log.textContent += document.getElementById('in').value + ';'">Add</button>
    <pre id="log"></pre>`,
  '/form': () => `<title>form</title>
    <input id="name" aria-label="Name"><input id="pw" type="password" aria-label="Password"><select id="color" aria-label="Color"><option value="r">Red</option><option value="g">Green</option></select>
    <input type="checkbox" id="agree" aria-label="Agree">
    <a id="next" href="/page?id=next">Next page</a>
    <a id="popup" href="/page?id=popup" target="_blank">Open popup</a>
    <button id="confirm" onclick="document.title = confirm('sure?') ? 'yes' : 'no'">Ask</button>
    <button id="alert" onclick="alert('hi'); document.title = 'alerted'">Alert</button>
    <iframe src="/page?id=frame" title="inner"></iframe>`,
  '/tricky': () => `<title>tricky</title><h1>Tricky</h1><h3>Skipped level</h3>
    <button id="covered" onclick="document.title = 'reached'">Covered</button>
    <div id="overlay" class="modal-backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.2)"></div>
    <div id="fake" onclick="document.title = 'fake clicked'" style="cursor:pointer">Fake button</div>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
    <button id="icon"></button>`,
  '/dev': () => `<title>dev</title><script>console.log('hello dev', {a: 1}); console.error('bad thing');
    fetch('/api?q=1', { method: 'POST', body: 'payload-123' }).then((r) => r.json()).then((j) => { document.title = 'api ' + j.ok; });
    setTimeout(() => { throw new Error('boom'); }, 0);</script>`,
  '/api': () => '{"ok":true,"secret":"body-marker"}',
  '/records': () => '[{"id":1,"name":"Ada"},{"id":2,"name":"Bob"},{"id":3,"name":"Cy"}]',
  '/cookie': () => `<title>cookie</title><script>document.title = document.cookie || 'none'</script>`,
  // /parent embeds an iframe whose src is given as ?src=… (used cross-origin: localhost parent, 127.0.0.1 child).
  '/parent': (q) => `<title>parent</title><h1>Parent</h1><iframe src="${q.src}" title="payment" style="width:400px;height:200px"></iframe>`,
  '/inner': () => `<title>inner</title><h2>Inner frame</h2><input id="card" aria-label="Card number"><button id="pay" onclick="document.title='paid'">Pay now</button>`,
  // A popup that closes itself when its button is clicked, like a sign-in window finishing.
  '/opener': () => `<title>opener</title><a id="open" href="/closer" target="_blank">Sign in</a>`,
  '/closer': () => `<title>closer</title><button id="done" onclick="window.close()">Continue as Ada</button>`,
  // A button whose handler blocks the page's main thread, like a heavy app mid re-render.
  '/busy': () => `<title>busy</title><button id="go" onclick="const t = Date.now(); while (Date.now() - t < 4000); document.title = 'done'">Publish</button>`,
  // Downloads: a plain link, a script that makes a link and clicks it, and a blob built in the page.
  '/dl': () => `<title>dl</title><a id="link" href="/file">Report</a>
    <button id="scripted" onclick="const a = document.createElement('a'); a.href = '/file?via=script'; a.download = ''; document.body.append(a); a.click()">Download</button>
    <button id="blob" onclick="const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob(['made in page'])); a.id = 'bloblink'; a.textContent = 'blob'; document.body.append(a)">Make</button>
    <button id="revoked" onclick="const u = window.URL.createObjectURL(new Blob(['gone at once'])); const a = document.createElement('a'); a.href = u; a.download = 'r.txt'; document.body.append(a); a.click(); window.URL.revokeObjectURL(u); a.remove()">Export</button>
    <a id="pdf" href="/doc.pdf">Statement</a>`,
  // A menu that opens a moment after its button is pressed, like Drive's "New"; and a button nothing listens to.
  '/menu': () => `<title>menu</title><button id="new" onclick="setTimeout(() => document.getElementById('m').hidden = false, 400)">New</button>
    <div role="menu" hidden></div><div role="menu" id="m" hidden><div role="menuitem" tabindex="0">Folder</div><div role="menuitem" tabindex="0">File upload</div></div>
    <button id="inert">Does nothing</button><input id="field" aria-label="Field">`,
  // A timed test: questions in fieldsets, a countdown, a second question revealed later, and a submit that POSTs.
  '/quiz': () => `<title>quiz</title><div id="timer">00:04 remaining</div>
    <form id="f"><fieldset><legend>1. First question</legend><textarea id="a1"></textarea></fieldset></form>
    <button id="send" onclick="fetch('/api', { method: 'POST', body: 'answers' })">Submit</button>
    <script>let left = 4; const t = setInterval(() => { left = Math.max(0, left - 1); document.getElementById('timer').textContent = '00:0' + left + ' remaining'; if (!left) clearInterval(t); }, 1000);
    setTimeout(() => document.getElementById('f').insertAdjacentHTML('beforeend', '<fieldset><legend>2. Second question</legend><textarea id="a2"></textarea></fieldset>'), 1500);</script>`,
  // A page whose load event never fires (an image that never arrives), like a mail app's long polling.
  // Like Gmail: the document never reaches "complete", the page changes and polls by itself all the time, and only one
  // of two rows reacts to a click (by changing the hash and the content, as opening a thread does).
  '/noisy': () => `<title>noisy</title><img src="/hang"><span id="tick"></span><div id="main">
    <div role="link" id="dead">A row that ignores clicks</div><div role="link" id="live" onclick="location.hash = 'thread'; document.getElementById('main').innerHTML = '<h1>Thread open</h1>'">A row that opens</div></div>
    <script>let i = 0; setInterval(() => { const t = document.getElementById('tick'); t.style.width = (i++ % 9) + 'px'; t.append(document.createElement('i')); t.firstChild?.remove(); }, 40);
    setInterval(() => fetch('/page?id=poll').catch(() => {}), 300);</script>`,
  // Two fields as a React app holds them (props on the element): one app takes typed text in, the other does not.
  '/appfield': () => `<title>appfield</title><textarea id="synced" aria-label="Synced"></textarea><textarea id="stuck" aria-label="Stuck"></textarea>
    <script>for (const el of document.querySelectorAll('textarea')) { el.__reactProps$t = { value: '' }; el.addEventListener('input', () => { if (el.id === 'synced') el.__reactProps$t = { value: el.value }; }); }</script>`,
  // A page that polls and animates by itself, with a Save that only sends a request (no markup changes).
  '/busysave': () => `<title>busysave</title><span id="tick"></span><button id="save" onclick="fetch('/api', { method: 'POST', body: 'x' })">SAVE</button>
    <script>let i = 0; setInterval(() => { const t = document.getElementById('tick'); t.style.width = (i++ % 9) + 'px'; t.append(document.createElement('i')); t.firstChild?.remove(); }, 40);
    setInterval(() => fetch('/page?id=poll').catch(() => {}), 300);</script>`,
  // A button that opens a file chooser on an input the page makes on the spot, beside an input nothing listens to.
  '/chooser': () => `<title>chooser</title><input type="file" id="decoy" hidden><button id="btn" onclick="const i = document.createElement('input'); i.type = 'file'; i.onchange = () => { document.title = 'applied ' + i.files[0].name; }; i.click()">Upload file</button><button id="inert">Nothing</button>`,
  // Two frames of the same site: a feedback box first, then a dialog with a button and its hidden file input.
  '/frames': () => `<title>frames</title><h1>Account</h1><iframe src="/page?id=feedback" title="feedback" style="width:300px;height:120px"></iframe><iframe src="/picker" title="picture" style="width:400px;height:200px"></iframe>`,
  '/picker': () => `<title>picker</title><h2>Change your picture</h2><button id="pick" onclick="document.getElementById('f').click()">Upload from Device</button><input type="file" id="f" hidden onchange="document.title = 'got ' + this.files[0].name">`,
  // A chat row whose words sit in neighbouring elements, with no space between them in the markup.
  '/cells': () => `<title>cells</title><div role="grid"><div role="row"><div role="gridcell" tabindex="0" id="c1" onclick="document.title = 'opened'"><span>Ada Lovelace</span><span>10:32</span><span>See you then</span></div></div></div>`,
  // A page whose own security policy forbids script to read blob: links (as Gemini's does).
  '/csp': () => `<title>csp</title><h1>Strict page</h1>`,
  '/slowload': () => `<title>slow</title><h1>Usable at once</h1><img src="/hang">`,
};
const JSON_PATHS = new Set(['/api', '/records', '/echo']);

export function startSite() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      // /drop is a 600 kB file whose connection dies after 200 kB; asked again with Range, the rest arrives.
      if (u.pathname === '/drop') {
        const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
        if (from && u.searchParams.has('norange')) { res.writeHead(200, { 'content-type': 'audio/mpeg' }); return res.end('whole file again'); }
        if (from) { res.writeHead(206, { 'content-type': 'audio/mpeg', 'content-range': `bytes ${from}-599999/600000` }); return res.end(Buffer.alloc(600000 - from, 2)); }
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': 600000 }); res.write(Buffer.alloc(200000, 1));
        return void setTimeout(() => res.socket.destroy(), 300);
      }
      if (u.pathname === '/csp') { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "connect-src 'self'" }); return res.end('<!doctype html>' + PAGES['/csp']()); }
      // /echo reflects the request headers so tests can confirm a per-lease header arrived.
      if (u.pathname === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(req.headers)); }
      // /cors is a cross-origin API that, like many, refuses every CORS preflight; simple requests are answered.
      if (u.pathname === '/cors') {
        if (req.method === 'OPTIONS') { res.writeHead(403); return res.end(); }
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': req.headers.origin || '*' });
        return res.end(JSON.stringify(req.headers));
      }
      // /file is an attachment that reports which cookies reached it; /hop redirects to wherever ?to= says.
      if (u.pathname === '/file') { res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' }); return res.end(`file body; cookie=${req.headers.cookie || ''}`); }
      if (u.pathname === '/hang') return;   // never answered
      if (u.pathname === '/getdoc') { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end('%PDF-1.4 no extension'); }
      if (u.pathname === '/doc.pdf') { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end('%PDF-1.4 statement'); }
      if (u.pathname === '/hop') { res.writeHead(302, { location: u.searchParams.get('to') }); return res.end(); }
      const page = PAGES[u.pathname];
      const json = JSON_PATHS.has(u.pathname);
      res.writeHead(page ? 200 : 404, { 'content-type': json ? 'application/json' : 'text/html' });
      res.end(!page ? 'not found' : json ? page() : '<!doctype html>' + page(Object.fromEntries(u.searchParams)));
    });
    // Bound to all loopback via 0.0.0.0 so both 127.0.0.1 and localhost (a different site, hence an OOPIF) reach it.
    server.listen(0, '0.0.0.0', () => { const p = server.address().port; resolve({ url: `http://127.0.0.1:${p}`, altUrl: `http://localhost:${p}`, close: () => { server.closeAllConnections(); server.close(); } }); });
  });
}

/** A second, unrelated browser-level client on the same Chrome. */
export async function outsider(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.method) return api.onEvent?.(msg); const p = pending.get(msg.id); if (p) { pending.delete(msg.id); msg.error ? p.j(new Error(msg.error.message)) : p.r(msg.result); } };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => { pending.set(++id, { r, j }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const api = {
    onEvent: null,   // (message) => void, for protocol events
    send,
    pages: async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page'),
    open: async (url) => (await send('Target.createTarget', { url })).targetId,
    close: () => ws.close(),
  };
  return api;
}

/** A minimal recording HTTP proxy: notes every proxied request URL and forwards it, so a test can prove an
 *  isolated lease's traffic went through it (stands in for Caido). HTTP only — the fixture site is HTTP. */
export function startProxy() {
  const hits = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      let t; try { t = new URL(req.url); } catch { res.writeHead(400); return res.end('bad'); }
      const fwd = http.request({ host: t.hostname, port: t.port || 80, path: t.pathname + t.search, method: req.method, headers: req.headers },
        (pr) => { res.writeHead(pr.statusCode || 502, pr.headers); pr.pipe(res); });
      fwd.on('error', () => { try { res.writeHead(502); res.end('proxy-fwd-error'); } catch {} });
      req.pipe(fwd);
    });
    server.on('connect', (req, socket) => { hits.push('CONNECT ' + req.url); socket.end(); });
    server.listen(0, '127.0.0.1', () => resolve({ hostport: `127.0.0.1:${server.address().port}`, hits, close: () => server.close() }));
  });
}

export async function until(fn, ms = 10000, label = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}

export function cleanupTmp() { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }
