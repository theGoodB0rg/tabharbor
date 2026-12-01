// Every rewrite of a tab's requests goes through one Fetch-domain handler: route rules (block / stub) and the lease's
// header. One handler per tab, so two features can never both answer the same paused request, and every paused
// request is answered, so the page never hangs.
//
// The header is added here rather than with Network.setExtraHTTPHeaders on purpose: extra headers make a cross-origin
// fetch non-simple, so the page's own API calls turn into CORS preflights that most APIs reject (measured: the OPTIONS
// gets a 403 and the app breaks). Added at the network layer after the page's CORS decision, the header reaches the
// server without changing what the page asked for. Preflights themselves are left alone.
import { headerFor } from './policy.js';

export class Interceptor {
  rules = [];            // route rules: { url, block, status, body, contentType }
  #header = null; #scope = null; #listening = false;

  constructor(tab) { this.tab = tab; }
  static of(tab) { return tab.interceptor ||= new Interceptor(tab); }

  /** Tag requests with the lease's header: to the allowed hosts when the lease has a scope, otherwise to all. */
  setHeader(header, scope) { this.#header = header; this.#scope = scope; return this.#apply(); }
  addRule(rule) { this.rules.push(rule); return this.#apply(); }
  async clearRules() { const n = this.rules.length; this.rules = []; await this.#apply(); return n; }

  // Pause only what something here may act on: everything while route rules exist (they match any URL substring),
  // otherwise only requests to the scope's hosts. The patterns are a coarse filter; the handler decides exactly.
  async #apply() {
    const patterns = this.rules.length || (this.#header && !this.#scope?.length) ? [{ urlPattern: '*' }]
      : this.#header ? this.#scope.map((h) => ({ urlPattern: `*${h.replace(/^\*\./, '')}*` })) : [];
    if (!patterns.length) return this.tab.send('Fetch.disable').catch(() => {});
    if (!this.#listening) { this.#listening = true; this.tab.on('Fetch.requestPaused', (p) => this.#paused(p)); }
    await this.tab.send('Fetch.enable', { patterns });
  }

  #paused({ requestId, request: req }) {
    const answer = (method, params = {}) => this.tab.send(method, { requestId, ...params }).catch(() => {});
    const hit = this.rules.find((r) => req.url.includes(r.url));
    if (hit?.block) return answer('Fetch.failRequest', { errorReason: 'BlockedByClient' });
    if (hit) return answer('Fetch.fulfillRequest', { responseCode: hit.status ?? 200, responseHeaders: [{ name: 'content-type', value: hit.contentType }], body: Buffer.from(hit.body ?? '').toString('base64') });
    const add = req.method !== 'OPTIONS' && headerFor(this.#header, this.#scope, req.url);
    if (!add) return answer('Fetch.continueRequest');
    answer('Fetch.continueRequest', { headers: Object.entries({ ...req.headers, ...add }).map(([name, value]) => ({ name, value: String(value) })) });
  }
}
