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

    t.on('Network.requestWillBeSent', (p) => {
      const r = { id: `r${++this.#seq}`, cdpId: p.requestId, method: p.request.method, url: p.request.url, type: p.type || 'other', requestHeaders: p.request.headers, postData: p.request.postData };
      this.#requests.push(r); this.#byId.set(p.requestId, r);
      if (this.#requests.length > MAX_REQUESTS) this.#byId.delete(this.#requests.shift().cdpId);
    });
    t.on('Network.responseReceived', (p) => { const r = this.#byId.get(p.requestId); if (r) Object.assign(r, { status: p.response.status, mime: p.response.mimeType, responseHeaders: p.response.headers }); });
    t.on('Network.loadingFinished', (p) => { const r = this.#byId.get(p.requestId); if (r) r.size = p.encodedDataLength; });
    t.on('Network.loadingFailed', (p) => { const r = this.#byId.get(p.requestId); if (r) r.failed = p.canceled ? 'canceled' : p.errorText; });
    t.on('Page.downloadWillBegin', (p) => { this.#downloads.push({ url: p.url, guid: p.guid }); if (this.#downloads.length > 50) this.#downloads.shift(); });
    await Promise.all(['Runtime.enable', 'Log.enable', 'Network.enable'].map((m) => t.send(m).catch(() => {})));
  }

  /** A position in this tab's history, to ask afterwards what happened since. */
  mark() { return { req: this.#seq, dl: this.#downloads.at(-1) }; }
  /** How many requests this tab has started since `mark`. */
  requestsSince(m) { return this.#seq - m.req; }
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
    const r = since.find((x) => Object.entries(x.responseHeaders || {}).some(([k, v]) => k.toLowerCase() === 'content-disposition' && /attachment/i.test(v)));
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
    if (r.size !== undefined) {
      try {
        const b = await this.#tab.send('Network.getResponseBody', { requestId: r.cdpId });
        body = b.base64Encoded ? `(binary, ${b.body.length} base64 chars)` : clip(b.body, 20000);
      } catch { body = '(no longer held by the browser)'; }
    }
    return [`${r.method} ${r.url}`, `status: ${r.failed ? `FAILED ${r.failed}` : r.status ?? 'pending'}   type: ${r.type}   mime: ${r.mime || '-'}   size: ${kb(r.size)}`,
      `request headers:\n${headers(r.requestHeaders)}`, r.postData ? `request body:\n${clip(r.postData, 5000)}` : null,
      `response headers:\n${headers(r.responseHeaders)}`, `response body:\n${body}`].filter(Boolean).join('\n');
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
