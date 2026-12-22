// What a person would look at in DevTools, for one tab: the console, the network log, and scripts injected into
// every page load. Recording is always on (bounded), so an agent can look back at what already happened.
import { Err } from './errors.js';
import { redactHeaders } from './policy.js';

const MAX_CONSOLE = 300, MAX_REQUESTS = 400;
const kb = (n) => (n === undefined ? '-' : n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}kB`);
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `… (${s.length - n} more chars)` : s);

export class DevTools {
  #tab; #console = []; #requests = []; #byId = new Map(); #seq = 0; #scripts = []; #downloads = [];

  constructor(tab) { this.#tab = tab; }

  async start() {
    const t = this.#tab;
    const say = (level, text, where) => { this.#console.push({ level, text, where }); if (this.#console.length > MAX_CONSOLE) this.#console.shift(); };
    // Objects arrive as a preview of their first properties, the way the DevTools console shows them.
    const arg = (a) => (a.value !== undefined ? String(a.value) : !a.preview ? a.description || a.type
      : a.subtype === 'array' ? `[${a.preview.properties.map((p) => p.value).join(', ')}${a.preview.overflow ? ', …' : ''}]`
        : `{${a.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ')}${a.preview.overflow ? ', …' : ''}}`);
    t.on('Runtime.consoleAPICalled', (p) => say(p.type, p.args.map(arg).join(' ')));
    t.on('Runtime.exceptionThrown', ({ exceptionDetails: d }) => say('exception', d.exception?.description || d.text, d.url && `${d.url}:${d.lineNumber}`));
    t.on('Log.entryAdded', ({ entry }) => say(entry.level, entry.text, entry.url));

    const answered = (r, response) => Object.assign(r, { status: response.status, mime: response.mimeType, responseHeaders: response.headers, at: Date.now() });
    t.on('Network.requestWillBeSent', (p) => {
      // A redirect goes on under the same id: this is where the request that was redirected gets its answer.
      const from = p.redirectResponse && this.#byId.get(p.requestId);
      if (from) { answered(from, p.redirectResponse); from.size ??= p.redirectResponse.encodedDataLength; from.redirect = p.request.url; }
      const r = { id: `r${++this.#seq}`, at: Date.now(), cdpId: p.requestId, method: p.request.method, url: p.request.url, type: p.type || 'other', requestHeaders: p.request.headers, postData: p.request.postData, hasBody: p.request.hasPostData,
        main: p.frameId === t.targetId && p.requestId === p.loaderId };   // the tab's own document, not an iframe's
      this.#requests.push(r); this.#byId.set(p.requestId, r);
      if (this.#requests.length > MAX_REQUESTS) this.#byId.delete(this.#requests.shift().cdpId);
    });
    t.on('Network.responseReceived', (p) => { const r = this.#byId.get(p.requestId); if (r) answered(r, p.response); });
    t.on('Network.loadingFinished', (p) => { const r = this.#byId.get(p.requestId); if (r) r.size = p.encodedDataLength; });
    t.on('Network.loadingFailed', (p) => { const r = this.#byId.get(p.requestId); if (r) { r.failed = p.canceled ? 'canceled' : p.errorText; r.at = Date.now(); } });
    t.on('Page.downloadWillBegin', (p) => { this.#downloads.push({ url: p.url, guid: p.guid }); if (this.#downloads.length > 50) this.#downloads.shift(); });
    await Promise.all(['Runtime.enable', 'Log.enable', 'Network.enable'].map((m) => t.send(m).catch(() => {})));
  }

  /** A position in this tab's history, to ask afterwards what happened since. */
  mark() { return { req: this.#seq, dl: this.#downloads.at(-1) }; }
  /** How many requests this tab has started since `mark`. */
  requestsSince(m) { return this.#seq - m.req; }
  /** The calls a page made itself since `mark` (fetch, XHR, form posts, anything that is not a GET), newest last, as
   *  "POST /path 200": what a click set off on a page whose markup did not change. */
  callsSince(m) {
    const key = (x) => `${x.method} ${x.url.split(/[?#]/)[0]}`;
    // Not a call of the page's own work: a preflight, a ping, and what an ad blocker stopped (tracking).
    const call = (x) => /^https?:/.test(x.url) && (/^(xhr|fetch)$/i.test(x.type) || x.method !== 'GET') && x.method !== 'OPTIONS' && !/^(ping|preflight)$/i.test(x.type) && x.failed !== 'net::ERR_BLOCKED_BY_CLIENT';
    // "fresh": it changes something (not a GET), or the page had not made that call before. What a page keeps asking
    // by itself (polling) is the same call again and again; what a click sets off is one of these.
    const old = new Set(this.#requests.filter((x) => Number(x.id.slice(1)) <= m.req).map(key));
    return this.#requests.filter((x) => Number(x.id.slice(1)) > m.req && call(x)).map((x) => {
      let p = x.url; try { const u = new URL(x.url); p = (u.host === this.#host() ? '' : u.host) + u.pathname; } catch {}
      return { fresh: x.method !== 'GET' || !old.has(key(x)), answered: !!x.failed || x.status != null, at: x.at, text: `${x.method} ${clip(p, 80)} ${x.failed ? `failed (${x.failed})` : x.status ?? '(no answer yet)'}` };
    });
  }
  /** Is something still being fetched, or was it a moment ago? */
  working() { const r = this.#requests.slice(-40), now = Date.now(); return r.some((x) => /^https?:/.test(x.url) && (x.status == null && !x.failed ? now - x.at < 5000 : now - x.at < 500)); }
  #host() { try { return new URL(this.#tab.url).host; } catch { return ''; } }
  /** Why the tab's own document did not arrive, if its latest load since `mark` failed: { url, error }. A load that was
   *  cancelled (replaced by another navigation, or taken as a file) is not a failure. */
  documentFailure(m = { req: 0 }) {
    const d = this.#requests.findLast((x) => Number(x.id.slice(1)) > m.req && x.type === 'Document' && x.main);
    return d?.failed && d.failed !== 'canceled' && d.failed !== 'net::ERR_ABORTED' ? { url: d.url, error: d.failed } : null;
  }
  /** Chrome's "https first" at work since `mark`: the tab asked for an http:// address, Chrome asked for its https://
   *  twin instead, that failed, and Chrome put its "not secure" warning in the page's place (which it reports as
   *  net::ERR_BLOCKED_BY_CLIENT, the same code as an ad blocker). Returns { http, https } or null. */
  httpsFirst(m) {
    const since = this.#requests.filter((x) => Number(x.id.slice(1)) > m.req && x.type === 'Document' && x.main);
    const d = since.at(-1);
    if (!d?.url.startsWith('https://') || d.failed !== 'net::ERR_BLOCKED_BY_CLIENT') return null;
    const http = 'http://' + d.url.slice(8);
    return since.some((x) => x.url === http) ? { http, https: d.url } : null;
  }
  /** The latest response to `url` since `mark` (matched without its fragment), or null. */
  responseFor(url, m) {
    const base = url.split('#')[0];
    return this.#requests.findLast((x) => Number(x.id.slice(1)) > m.req && x.url.split('#')[0] === base) || null;
  }
  /** A download this tab started after `mark`: one Chrome announced ({ url, guid }), else a response sent as an
   *  attachment ({ url }). Null if there is none yet. */
  downloadSince(m) {
    const i = this.#downloads.lastIndexOf(m.dl);
    if (this.#downloads[i + 1]) return this.#downloads[i + 1];
    const since = this.#requests.filter((x) => Number(x.id.slice(1)) > m.req);
    // Only a navigation can become a download. Calls a page makes itself (fetch, XHR) often carry the same header
    // without being one: every Google API answer does, and taking one for the file made a Gemini download "fail"
    // with the API's 400 while Chrome had saved the image.
    const r = since.find((x) => x.type === 'Document' && Object.entries(x.responseHeaders || {}).some(([k, v]) => k.toLowerCase() === 'content-disposition' && /attachment/i.test(v)));
    if (r) return { url: r.url };
    // A file that arrived and was then cancelled, with no download announced: something outside the page (a download
    // manager's extension) took it. The page cannot do that to its own navigation.
    const s = since.find((x) => /^(canceled|net::ERR_ABORTED|net::ERR_BLOCKED_BY_CLIENT)$/.test(x.failed || '') && x.status >= 200 && x.status < 300 && x.type === 'Document' && !/html|xml/i.test(x.mime || ''));
    return s ? { url: s.url, stopped: true, mime: s.mime } : null;
  }

  console({ level, filter, limit = 50, clear } = {}) {
    let rows = this.#console;
    if (level) rows = rows.filter((r) => r.level === level || (level === 'error' && r.level === 'exception'));
    if (filter) rows = rows.filter((r) => r.text.toLowerCase().includes(String(filter).toLowerCase()));
    const out = rows.slice(-limit).map((r) => `[${r.level}] ${clip(r.text, 1000)}${r.where ? `  (${r.where})` : ''}`).join('\n');
    if (clear) this.#console = [];
    return out || 'no console messages';
  }

  /** Without id: the request list. With id (r12): everything about that request, including its response body. */
  async network({ id, filter, failed, limit = 50 } = {}, cfg = {}) {
    if (id) return this.#detail(id, cfg);
    let rows = this.#requests;
    if (filter) rows = rows.filter((r) => `${r.url} ${r.type} ${r.method} ${r.status}`.toLowerCase().includes(String(filter).toLowerCase()));
    if (failed) rows = rows.filter((r) => r.failed || r.status >= 400);
    return rows.slice(-limit).map((r) => `${r.id.padEnd(5)} ${String(r.failed ? 'FAIL' : r.status ?? '…').padEnd(4)} ${r.method.padEnd(5)} ${r.type.toLowerCase().padEnd(10)} ${kb(r.size).padStart(8)}  ${clip(r.url, 160)}`).join('\n')
      || 'no requests recorded';
  }

  async #detail(id, cfg) {
    const r = this.#requests.find((x) => x.id === id);
    if (!r) throw new Err('not_found', `No recorded request ${id} on this tab (the log keeps the last ${MAX_REQUESTS}).`);
    const headers = (h) => Object.entries(redactHeaders(cfg, h)).map(([k, v]) => `  ${k}: ${clip(String(v), 300)}`).join('\n') || '  (none)';
    let body = '(not available)';
    if (r.redirect) body = `(none: the server redirected to ${r.redirect})`;
    else if (r.size !== undefined) {
      try {
        const b = await this.#tab.send('Network.getResponseBody', { requestId: r.cdpId });
        body = b.base64Encoded ? `(binary, ${b.body.length} base64 chars)` : clip(b.body, 20000);
      } catch { body = '(no longer held by the browser)'; }
    }
    const sent = await this.#sentBody(r);
    return [`${r.method} ${r.url}`, `status: ${r.failed ? `FAILED ${r.failed}` : r.status ?? 'pending'}   type: ${r.type}   mime: ${r.mime || '-'}   size: ${kb(r.size)}`,
      `request headers:\n${headers(r.requestHeaders)}`, sent ? `request body:\n${sent}` : null,
      `response headers:\n${headers(r.responseHeaders)}`, `response body:\n${body}`].filter(Boolean).join('\n');
  }

  /** What a request carried. Chrome leaves a body out of the event when it is large or has files in it, and is asked for
   *  it then; of a form with files, the fields and the names of the files are what tells whether it was sent right. */
  async #sentBody(r) {
    if (!r.postData && r.hasBody) r.postData = (await this.#tab.send('Network.getRequestPostData', { requestId: r.cdpId }).catch(() => null))?.postData;
    if (!r.postData) return r.hasBody ? '(there was one, but the browser no longer holds it)' : null;
    const type = Object.entries(r.requestHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
    const parts = /multipart\/form-data/i.test(type) && [...r.postData.matchAll(/name="([^"]*)"(?:; filename="([^"]*)")?[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n([\s\S]*?)\r?\n--/g)];
    return parts?.length ? parts.map(([, name, file, value]) => `  ${name}: ${file === undefined ? clip(value, 300) : file ? `(file ${JSON.stringify(file)})` : '(no file)'}`).join('\n') : clip(r.postData, 5000);
  }

  /** Run a script now and again at the start of every future page load in this tab, before the page's own code. */
  async inject({ js, remove } = {}) {
    if (remove) {
      for (const identifier of this.#scripts) await this.#tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
      const n = this.#scripts.length; this.#scripts = [];
      return `removed ${n} injected script(s); pages already loaded keep what they ran`;
    }
    if (!js) throw new Err('bad_args', 'inject needs "js", or remove:true.');
    this.#scripts.push((await this.#tab.send('Page.addScriptToEvaluateOnNewDocument', { source: js })).identifier);
    await this.#tab.evaluate(js);
    return `injected: ran now and will run on every page load in this tab (${this.#scripts.length} active)`;
  }
}
