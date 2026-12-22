// When has a page finished reacting? The one place that decides, for every tool that has to wait for a page:
//   loaded   a navigation: until the page is ready to be read
//   quiet    reading: until the page stops changing
//   Effect   an action: until what it set off is over, and what that was
import { Err } from './errors.js';
import { pause } from './call.js';
import { script } from './inpage.js';

const NET_QUIET_MS = 500;      // a parsed page with no request for this long is ready, whether or not it says so
const BASELINE_MS = 200;       // how long a page is watched before an action, to know what it does by itself
const STILL_MS = 200;          // no change for this long after an action: it is over
const NO_EFFECT_MS = 1000;     // an action with no effect by then is reported as having had none
const EFFECT_CAP_MS = 2500;    // the longest an action's effects are followed
const ACTION_LOAD_MS = 8000;   // the longest a page load an action set off is waited for

/** Resolves when the page is ready: its load event, or, for apps that never finish loading (mail, Drive, long polling),
 *  once the document is parsed and the network has been quiet. False after capMs. cancel() stops waiting. */
export function loaded(tab, capMs = tab.loadWaitMs) {
  let finish;
  const p = new Promise((resolve) => {
    let parsed = false, quietTimer = null;
    const offs = [];
    const cap = setTimeout(() => finish(false), capMs);
    finish = (v) => { clearTimeout(cap); clearTimeout(quietTimer); for (const off of offs) off(); resolve(v); };
    const settle = () => { if (!parsed) return; clearTimeout(quietTimer); quietTimer = setTimeout(() => finish(true), NET_QUIET_MS); };
    offs.push(tab.on('Page.loadEventFired', () => finish(true)),
      // A load that was stopped (a file taken, a navigation aborted) ends here instead of waiting out the cap.
      tab.on('Page.frameStoppedLoading', (e) => { if (e.frameId === tab.targetId) finish(true); }),
      tab.on('Page.domContentEventFired', () => { parsed = true; settle(); }),
      ...['Network.requestWillBeSent', 'Network.loadingFinished', 'Network.loadingFailed'].map((e) => tab.on(e, settle)),
      tab.onGone(() => finish(false)));
  });
  p.cancel = () => finish(true);
  return p;
}

/** An app's page can be loaded and still empty, because its script has yet to draw it (at most a logo shows): give it a moment. A page that is
 *  empty and has no script stays as it is. */
export async function drawn(tab, maxMs = 3000) {
  const empty = script('return !!document.body && !!document.querySelector("script") && !document.body.innerText.trim() && ![...document.querySelectorAll("canvas, video, input, button, embed, object")].some(shown) && ![...document.querySelectorAll("iframe, frame")].some((f) => shown(f) && f.offsetWidth > 50 && f.getBoundingClientRect().bottom > 0);');
  for (const end = Date.now() + maxMs; Date.now() < end; await pause(150)) {
    if (tab.dialog || await tab.evaluate(empty, 5000).catch((e) => { if (e.code === 'cancelled' || e.code === 'tab_gone') throw e; return false; }) !== true) return;
  }
}

/** Wait until the page has stopped changing for quietMs (at most maxMs): an opening menu, arriving results. */
export async function quiet(tab, quietMs = 300, maxMs = 2000) {
  await tab.send('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: script(`return untilQuiet(${quietMs}, ${maxMs});`) }, maxMs + 5000).catch(() => {});
}

/** What an action does to the page. Start it before the action, mark() just before the input is sent, then outcome().
 *  Pages that change all the time by themselves (Gmail: timers, polling) are watched for a moment first: the same kind of
 *  change in the same place, or the same request again, is not taken for the action's effect. */
export class Effect {
  #tab; #pages = [null]; #offs; #started = Date.now(); #req0; #mark = null; #opened = false; #loading = null; #replaced = false; #leaving = 0;

  /** @param {El|null} el what is acted on: its own state and look are judged apart from the rest of the page */
  static async start(tab, el = null) {
    const fx = new Effect(tab);
    if (!el) await fx.#eval(null, 'effectStart(null);');
    // An element in a frame script cannot step out of: that page is watched and the tab's own beside it.
    else if (await el.js('return effectStart(this);').catch(() => null) !== true) { fx.#pages = [el, null]; await fx.#eval(null, 'effectStart(null);'); }
    return fx;
  }
  constructor(tab) {
    this.#tab = tab; this.#req0 = tab.dev.mark().req;
    this.#offs = [
      tab.on('Page.windowOpen', () => { this.#opened = true; }),
      // A submitted form or a followed link is announced before anything of it is loaded, which can take a while. Until
      // that starts, it must not pass for "no effect": the agent would submit again.
      tab.on('Page.frameRequestedNavigation', (e) => { if (this.#mark && e.frameId === tab.targetId && e.disposition === 'currentTab') this.#leaving = Date.now(); }),
      tab.on('Page.frameStartedLoading', (e) => { if (this.#mark && e.frameId === tab.targetId) this.#loading ||= loaded(tab, ACTION_LOAD_MS); }),
      tab.on('Page.frameNavigated', (e) => { if (this.#mark && e.frame.id === tab.targetId) { this.#replaced = true; this.#loading ||= loaded(tab, ACTION_LOAD_MS); } }),
    ];
  }

  /** Run statements in a page watched (null: the tab's own). Null when that page is gone; undefined when a dialog holds it. */
  #eval(page, body) {
    const r = page ? page.js(body.replace('()', '(this)'))
      : this.#tab.orDialog(this.#tab.send('Runtime.evaluate', { returnByValue: true, expression: script(body) })).then((r) => r && (r.result?.value ?? null));
    return r.catch((e) => { if (e.code === 'timeout' || e.code === 'cancelled') throw e; return null; });
  }
  #all(body) { return Promise.all(this.#pages.map((p) => this.#eval(p, body))); }

  /** The input is sent next. */
  async mark() {
    await pause(BASELINE_MS - (Date.now() - this.#started));
    await this.#all('effectMark();');
    this.#mark = { req: this.#tab.dev.mark().req, polled: this.#tab.dev.requestsSince({ req: this.#req0 }), at: Date.now() };
  }

  /** Follow what the action set off until it is over. */
  async outcome({ noEffectMs = NO_EFFECT_MS, capMs = EFFECT_CAP_MS } = {}) {
    const tab = this.#tab, since = () => Date.now() - this.#mark.at;
    let own = null;
    const done = (more) => ({ changed: 0, calls: [], words: [], ...own, ...more });
    for (;;) {
      if (tab.gone) throw new Err('tab_gone', `This tab is gone (${tab.gone}).`);
      if (tab.dialog || this.#opened) return done({ dialog: !!tab.dialog, opened: this.#opened });
      if (this.#loading) {
        const full = await this.#loading;
        this.#loading = null; this.#leaving = 0;
        // A load that ended without a new document (a file, an empty answer) is not a navigation.
        if (this.#replaced) return done({ loaded: true, unfinished: !full });
      }
      if (this.#leaving && Date.now() - this.#leaving < ACTION_LOAD_MS) { await pause(60); continue; }
      const pages = await this.#all('return effectRead();');
      if (tab.dialog || tab.gone) continue;
      if (pages.at(-1) === null) { if (since() < 2000) { await pause(60); continue; } return done({ loaded: true }); }
      own = pages[0] || own;
      if (pages[0] === null || own?.unloaded) { await pause(600); return done({ frameLoaded: true }); }
      const sum = (k) => pages.reduce((n, p) => n + (p?.[k] || 0), 0);
      // On a page that polls, only a call it had not been making (or one that changes something) is the action's.
      const calls = tab.dev.callsSince(this.#mark).filter((c) => c.fresh), waiting = calls.some((c) => !c.answered);
      const flipped = own?.is !== undefined && own.is !== own.was, moved = pages.map((p) => p?.moved).find(Boolean) || null;
      const other = !this.#mark.polled && tab.dev.requestsSince(this.#mark) > 0;
      const any = sum('n') > 0 || calls.length > 0 || flipped || !!moved || other;
      const still = Math.min(since(), ...pages.filter(Boolean).map((p) => p.quietMs), ...calls.filter((c) => c.answered).map((c) => Date.now() - c.at)) >= STILL_MS;
      if (any ? (still && !waiting) || since() > capMs : since() > noEffectMs) {
        const words = sum('n') ? (await this.#all('return effectWords();')).flat().filter(Boolean) : [];
        return done({ changed: sum('n'), own: sum('own'), removed: sum('removed'), moved, calls, words: [...new Set(words)].slice(0, 4), other, busy: !!this.#mark.polled || pages.some((p) => p?.busy), unfinished: any && (waiting || !still) });
      }
      await pause(60);
    }
  }

  stop() {
    for (const off of this.#offs.splice(0)) off();
    this.#loading?.cancel();
    this.#tab.tidy('Runtime.evaluate', { expression: 'window.__tabharborEffect?.stop()' });
    this.#pages[0]?.tidy('outermost(this)?.__tabharborEffect?.stop();');
  }
}
