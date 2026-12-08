// Following a tab while the user works in it themselves (a timed test, a long form): which field they are in and
// the question it belongs to, questions that appear, the page's own countdown, forms the page sends, navigation, and
// the tab closing. One poller per tab produces a state every FOLLOW_MS; the watch tool turns its changes into events
// for the agent, and the overlay (overlay.js) uses the same state to keep its note under the field the user is in.
// Nothing is injected: the state is read with one evaluate per tick.
import { Err } from './errors.js';

export const FOLLOW_MS = 400;
const MAX_EVENTS = 50, MAX_QUESTIONS = 40, SENDS = /^(POST|PUT|PATCH|DELETE)$/, PAGE_LOADS = /^(Document|XHR|Fetch)$/;

// In the page: where an element is on screen, in the terms overlay.py needs. `el` may be null (no anchor).
export const GEO = `function __geo(el) {
  const r = el && el !== document.body && el !== document.documentElement ? el.getBoundingClientRect() : null;
  return { shown: document.visibilityState === 'visible', sx: screenX, sy: screenY, ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight,
    dpr: devicePixelRatio, left: r && r.left, bottom: r && r.bottom, width: r && r.width };
}`;

// In the page: the question a field belongs to (its fieldset legend, its group's label, else the nearest heading or
// label before it), the field's own label, and how many words it holds.
const STATE = (timer) => `(() => {
  ${GEO}
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  const FIELD = 'textarea, select, [contenteditable=""], [contenteditable="true"], input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image])';
  const HEAD = 'h1, h2, h3, h4, h5, h6, legend, label, [role=heading]';
  function question(el) {
    const fs = el.closest('fieldset'), lg = fs && fs.querySelector('legend');
    if (lg && clean(lg.innerText)) return clean(lg.innerText);
    const g = el.closest('[role=group], [role=radiogroup]');
    const gl = g && (g.getAttribute('aria-label') || document.getElementById(g.getAttribute('aria-labelledby') || '')?.innerText);
    if (clean(gl)) return clean(gl);
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT); w.currentNode = el;
    for (let n = w.previousNode(), i = 0; n && i < 500; n = w.previousNode(), i++) if (n.matches(HEAD) && clean(n.innerText)) return clean(n.innerText);
    return '';
  }
  const label = (el) => clean((el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute('aria-label') || el.placeholder || '');
  const shown = (el) => el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0;
  const a = document.activeElement;
  let focus = null;
  if (a && a.matches && a.matches(FIELD)) {
    const q = question(a), l = label(a), text = a.isContentEditable ? a.innerText : /^(textarea|input)$/.test(a.localName) && !/^(checkbox|radio|range|color|file)$/.test(a.type) ? a.value : null;
    focus = { context: [q, l && l !== q ? l : ''].filter(Boolean).join(' / ') || clean(a.name || a.id || a.localName), words: text == null ? null : (text.trim().match(/\\S+/g) || []).length, geo: __geo(a) };
  }
  const questions = [...new Set([...document.querySelectorAll(FIELD)].filter(shown).map(question).filter(Boolean))].slice(0, ${MAX_QUESTIONS});
  let secondsLeft = null;
  const t = ${JSON.stringify(timer || '')} && document.querySelector(${JSON.stringify(timer || 'x')});
  const m = t && /(\\d+):(\\d{2})(?::(\\d{2}))?/.exec(t.innerText);
  if (m) secondsLeft = m[3] !== undefined ? m[1] * 3600 + m[2] * 60 + +m[3] : m[1] * 60 + +m[2];
  return { url: location.href, focus, questions, secondsLeft, geo: __geo(null) };
})()`;

export const clock = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const pathOf = (url) => { try { const u = new URL(url); return u.pathname + u.search; } catch { return url; } };

export class Watcher {
  static of(tab) { return tab.watcher ||= new Watcher(tab); }
  /** Set by overlay.js: called when a task starts following a tab, so the user sees that it does. */
  static onArm = null;

  armed = false;        // a task is following this tab (watch); events are kept for it between calls
  timer = null;         // CSS selector of the page's countdown, if the task named one
  alertAt = [];         // seconds left at which the timer is reported
  state = null;         // the latest page state
  #tab; #events = []; #subs = new Set(); #poll = null; #busy = false; #waiter = null; #ended = null;
  #seen = new Set(); #focus = null; #url = null; #left = null; #sent = new Map(); #lastSent = null;

  constructor(tab) {
    this.#tab = tab;
    // Forms and API calls the page sends: the one signal that says "submitted" whatever the page shows afterwards.
    tab.on('Network.requestWillBeSent', (p) => { if (SENDS.test(p.request.method) && PAGE_LOADS.test(p.type || '')) this.#sent.set(p.requestId, `${p.request.method} ${pathOf(p.request.url)}`); });
    tab.on('Network.responseReceived', (p) => this.#settle(p.requestId, String(p.response.status)));
    tab.on('Network.loadingFailed', (p) => this.#settle(p.requestId, `failed (${p.canceled ? 'canceled' : p.errorText})`));
  }

  #settle(id, outcome) {
    const what = this.#sent.get(id);
    if (!what) return;
    this.#sent.delete(id);
    this.#lastSent = `${what} → ${outcome} at ${new Date().toTimeString().slice(0, 8)}`;
    if (this.armed) this.#push(`sent: ${what} → ${outcome}`);
  }

  /** Start following (watch). Polling runs while the tab is followed or the overlay uses the state. */
  arm(cfg) {
    if (this.armed) return;
    this.armed = true;
    this.#run();
    Watcher.onArm?.(this.#tab, cfg);
  }

  /** Stop following: no more events are kept. The overlay may still use the state. */
  disarm() { this.armed = false; this.#events = []; this.#wake(); this.#maybeStop(); }

  /** fn(state) on every tick until the returned function is called. */
  subscribe(fn) {
    this.#subs.add(fn);
    if (this.state) fn(this.state);
    this.#run();
    return () => { this.#subs.delete(fn); this.#maybeStop(); };
  }

  /** The events since the last call, waiting up to ms for the first one. [] means nothing happened. */
  async next(ms) {
    if (!this.#events.length && !this.#ended) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        this.#waiter = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      }).finally(() => { this.#waiter = null; });
    }
    return this.#events.splice(0);
  }

  /** A waiting call is answered with "retry": the daemon is restarting and the client repeats the call there. */
  interrupt() { this.#waiter?.reject(new Err('retry', 'Tabharbor is restarting to load new code; the call is repeated automatically.')); }

  /** The tab is gone: report it once, with the last thing the page sent, and stop. */
  stop(reason) {
    if (this.#ended) return;
    this.#ended = reason;
    if (this.armed) this.#push(`gone: ${reason}; last page ${this.state?.url || this.#tab.url}${this.#lastSent ? `; last form or request sent: ${this.#lastSent}` : '; it sent no form'}`);
    this.#wake();
    this.#subs.clear();
    this.#maybeStop(true);
  }

  /** What a restarted daemon needs to carry on following without reporting everything again. */
  save() { return { armed: this.armed, timer: this.timer, alertAt: this.alertAt, seen: [...this.#seen], focus: this.#focus, url: this.#url, left: this.#left, lastSent: this.#lastSent }; }
  static restore(tab, s, cfg) {
    const w = Watcher.of(tab);
    Object.assign(w, { timer: s.timer, alertAt: s.alertAt || [] });
    w.#seen = new Set(s.seen); w.#focus = s.focus; w.#url = s.url; w.#left = s.left; w.#lastSent = s.lastSent;
    if (s.armed) w.arm(cfg);
    return w;
  }

  #push(text) { this.#events.push(text); if (this.#events.length > MAX_EVENTS) this.#events.shift(); this.#wake(); }
  #wake() { this.#waiter?.resolve(); }
  #run() { if (!this.#poll && !this.#ended) { this.#poll = setInterval(() => this.#tick(), FOLLOW_MS); this.#tick(); } }
  #maybeStop(force) { if (this.#poll && (force || (!this.armed && !this.#subs.size))) { clearInterval(this.#poll); this.#poll = null; } }

  async #tick() {
    if (this.#busy || this.#tab.gone) return;
    this.#busy = true;
    try { this.#update(await this.#tab.evaluate(STATE(this.timer))); }
    catch {}   // a page busy or between loads: the next tick reads it
    finally { this.#busy = false; }
  }

  #update(s) {
    this.state = s;
    if (this.armed) this.#diff(s);
    for (const fn of this.#subs) fn(s);
  }

  #diff(s) {
    if (this.#url !== null && s.url !== this.#url) this.#push(`navigated: ${s.url}`);
    this.#url = s.url;
    const fresh = s.questions.filter((q) => !this.#seen.has(q));
    for (const q of fresh) this.#seen.add(q);
    for (const q of fresh.slice(0, 10)) this.#push(`question: "${q}"`);
    if (fresh.length > 10) this.#push(`question: … and ${fresh.length - 10} more on the page`);
    const key = s.focus?.context ?? null;
    if (key && key !== this.#focus) this.#push(`focus: "${key}"${s.focus.words == null ? '' : ` (${s.focus.words} words so far)`}`);
    if (key) this.#focus = key;
    const left = s.secondsLeft;
    if (left != null && this.#left != null) {
      for (const at of this.alertAt) if (this.#left > at && left <= at) this.#push(`timer: ${clock(left)} left`);
      if (this.#left > 0 && left === 0) this.#push('timer: time is up');
    }
    if (left != null) this.#left = left;
  }
}

/** The watch tool: start or keep following the tab, and return what happened since the last call. */
export async function watch(tab, { timer, alertAt, timeoutMs, stop } = {}, cfg = {}) {
  const w = Watcher.of(tab);
  if (stop) { const was = w.armed; w.disarm(); return was ? 'stopped following this tab' : 'This tab was not being followed; nothing to stop.'; }
  if (timer !== undefined) w.timer = timer || null;
  if (alertAt !== undefined) w.alertAt = [].concat(alertAt).map(Number).filter((n) => n >= 0).sort((a, b) => b - a);
  w.arm(cfg);
  const events = await w.next(Math.min(Math.max(Number(timeoutMs) || 60000, 1000), 600000));
  const s = w.state, now = [s?.focus && `in "${s.focus.context}"${s.focus.words == null ? '' : ` (${s.focus.words} words)`}`, s?.secondsLeft != null && `${clock(s.secondsLeft)} left`].filter(Boolean).join(', ');
  return `${events.length ? events.join('\n') : 'no change'}${now ? `\nnow: ${now}` : ''}`;
}
