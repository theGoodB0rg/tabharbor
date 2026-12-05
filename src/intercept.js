// Every rewrite of a tab's requests goes through one Fetch-domain handler: the lease's route rules (block / stub) and
// its header. One handler per tab, so two features can never both answer the same paused request, and every paused
// request is answered, so the page never hangs. Rules and header belong to the lease, so they cover every tab it
// opens, including the first page load of a tab opened after they were set.
//
// The header is added here rather than with Network.setExtraHTTPHeaders on purpose: extra headers make a cross-origin
// fetch non-simple, so the page's own API calls turn into CORS preflights that most APIs reject (measured: the OPTIONS
// gets a 403 and the app breaks). Added at the network layer after the page's CORS decision, the header reaches the
// server without changing what the page asked for. Preflights themselves are left alone.
import { headerFor } from './policy.js';

export class Interceptor {
  #listening = false;

  constructor(tab, lease) { this.tab = tab; this.lease = lease; }
  static of(tab, lease) { return tab.interceptor ||= new Interceptor(tab, lease); }

  /** Bring every tab of a lease in line with its current rules and header. */
  static applyAll(lease) { return Promise.all([...lease.tabs.values()].map((t) => Interceptor.of(t, lease).apply())); }

  // Pause only what something here may act on: everything while route rules exist (they match any URL substring),
  // otherwise only requests to the scope's hosts. The patterns are a coarse filter; the handler decides exactly.
  async apply() {
    const { routes, header, allowed } = this.lease;
    const patterns = routes.length || (header && !allowed?.length) ? [{ urlPattern: '*' }]
      : header ? allowed.map((h) => ({ urlPattern: `*${h.replace(/^\*\./, '')}*` })) : [];
    if (!patterns.length) return this.#listening ? this.tab.send('Fetch.disable').catch(() => {}) : undefined;
    if (!this.#listening) { this.#listening = true; this.tab.on('Fetch.requestPaused', (p) => this.#paused(p)); }
    await this.tab.send('Fetch.enable', { patterns });
  }

  #paused({ requestId, request: req }) {
    const { routes, header, allowed } = this.lease;
    const answer = (method, params = {}) => this.tab.send(method, { requestId, ...params }).catch(() => {});
    const hit = routes.find((r) => req.url.includes(r.url));
    if (hit?.block) return answer('Fetch.failRequest', { errorReason: 'BlockedByClient' });
    if (hit) return answer('Fetch.fulfillRequest', { responseCode: hit.status ?? 200, responseHeaders: [{ name: 'content-type', value: hit.contentType }], body: Buffer.from(hit.body ?? '').toString('base64') });
    const add = req.method !== 'OPTIONS' && headerFor(header, allowed, req.url);
    if (!add) return answer('Fetch.continueRequest');
    answer('Fetch.continueRequest', { headers: Object.entries({ ...req.headers, ...add }).map(([name, value]) => ({ name, value: String(value) })) });
  }
}
