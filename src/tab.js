// Drives exactly one tab through its own CDP session. A Tab can only ever touch the target it was attached to;
// that is the structural guarantee the rest of the system builds on.
//
// This is the connection and the tab's state. What can be done with a tab is in modules of its own, all built on the
// few methods here: read.js (snapshot…), act.js (click, fill…), navigate.js, wait.js.
import { Err } from './errors.js';
import { DevTools } from './devtools.js';
import { Frames } from './frames.js';
import { Refs, find } from './elements.js';
import { current, orCancelled } from './call.js';
import { sleep } from './util.js';

// Commands that act on the page. Once one is sent, a timeout no longer means "nothing happened".
const EFFECT = /^(Input\.|DOM\.setFileInputFiles|Page\.(navigate|reload|navigateToHistoryEntry|handleJavaScriptDialog))/;

export class Tab {
  #cdp; #queue = Promise.resolve(); #listeners = []; #dialogWaiters = new Set(); #goneWaiters = new Set(); #alert;
  frames = new Frames(this);
  refs = new Refs();
  snapUrl = null; lastSnapshot = null;   // where the tab was, and what it showed, at its last snapshot (read.js)
  frameSinks = new Set();   // receivers of screencast frames (screenshot, record); frames are acknowledged once, here
  recorder = null;  // an active recording (record.js), if any
  overlay = null;   // the note shown to the user below an element of this tab (overlay.js), if any
  watcher = null;   // follows what the user does in this tab (watch.js), once a task or the overlay asked for it
  pinned = new Set();   // tools that set state on this tab's session which a daemon restart would drop (emulate, inject…)
  viewport = null;  // device metrics set by emulate; re-applied after anything that resizes the tab
  gone = null;      // null while alive, otherwise the reason string
  unsure = null;    // the call last reported as outcome_unknown, until Chrome's late answer settles it
  onNote = null;    // (text) => void: passes a message to this tab's lease, shown with its next call
  dialog = null;    // a JS dialog waiting for an answer
  isolated = false;     // in Tabharbor's own throwaway browser, not the user's
  fileWaiter = null;    // (file) => void: whoever is waiting for a file the interceptor takes (navigate, download)
  maxDownloadBytes = Infinity;
  loadWaitMs = 10000;   // the longest navigate waits for a page (config loadWaitSeconds); set by the broker
  extensions = null;    // { downloads: [names], blocking: [names] }: extensions in this tab's profile that can take
                        // downloads or stop requests, so a vanished download or load can be explained; set by the broker
  url = 'about:blank'; title = '';

  constructor(cdp, targetId, sessionId) { this.#cdp = cdp; this.targetId = targetId; this.sessionId = sessionId; }

  async init() {
    this.on('Page.javascriptDialogOpening', (p) => this.#onDialog(p));
    this.on('Page.javascriptDialogClosed', () => { this.dialog = null; });
    this.on('Page.frameNavigated', (p) => { if (!p.frame.parentId) this.loadedAt = Date.now(); });
    this.on('Page.screencastFrame', (f) => {
      this.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      for (const sink of this.frameSinks) sink(f);
    });
    // Chrome answered a command after it had timed out: the action an agent was told might not have happened did.
    this.on('late', (p) => {
      if (!this.unsure) return;
      this.onNote?.(`your earlier ${this.unsure} (reported outcome_unknown) did reach the page: Chrome answered ${p.method} ${Math.round(p.ms / 1000)}s after it was sent${p.error ? `, with an error (${p.error})` : ''}. Check its effect before repeating it.`);
      this.unsure = null;
    });
    await this.frames.start();
    await this.send('Page.enable');
    // Without this a tab that is not the foreground tab of its window ignores clicks and cannot be captured.
    // It lets every task work in the background without ever taking the human's window focus.
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    this.dev = new DevTools(this);
    await this.dev.start();
  }

  dispose(reason) {
    this.gone ||= reason;
    this.recorder?.discard();
    this.watcher?.stop(reason);
    this.overlay?.end();
    for (const off of this.#listeners.splice(0)) off();
    for (const fn of this.#goneWaiters) fn();
  }

  /** Commands on one tab run strictly one at a time; different tabs never wait on each other. A call's time starts when
   *  its turn comes, and a call given up before that never runs. */
  run(fn) {
    const next = this.#queue.then(() => { current()?.begin(); this.alive(); return fn(); });
    this.#queue = next.catch(() => {});
    return next;
  }

  // ---- protocol access, scoped to this one tab --------------------------------------------------------------
  /** @param {string} [session] one of the tab's sessions (frames.js); its own by default */
  // async, so that a tab that is gone is a rejection like any other failure, never an exception thrown at the caller.
  async send(method, params, timeoutMs, session = this.sessionId) {
    this.alive();
    const call = current();
    if (call && EFFECT.test(method)) call.acted = true;
    // Never longer than the call has left: twenty slow commands must not add up to twenty timeouts.
    const limit = timeoutMs ?? this.#cdp.defaultTimeoutMs, left = call?.left() ?? Infinity;
    const started = Date.now();
    try { return await this.#cdp.send(method, params, session, Math.max(1, Math.min(limit, left))); }
    finally { call?.took(method, Date.now() - started); }
  }
  /** Cleaning up after a call, also one that was cancelled or ran out of time: never waited for, never an error. */
  tidy(method, params, session = this.sessionId) { if (!this.gone) this.#cdp.send(method, params, session, 5000).catch(() => {}); }

  /** Listen to an event of the tab's own page. Returns the function that stops listening. */
  on(event, fn) { return this.#listen(event, (params, session) => { if (session === this.sessionId) fn(params); }); }
  /** The same for every session of the tab, frames from other sites included: fn(params, session). */
  onAny(event, fn) { return this.#listen(event, (params, session) => { if (this.frames.has(session)) fn(params, session); }); }
  #listen(event, fn) {
    this.#cdp.on(event, fn);
    const off = () => { this.#cdp.off(event, fn); const i = this.#listeners.indexOf(off); if (i >= 0) this.#listeners.splice(i, 1); };
    this.#listeners.push(off);
    return off;
  }
  onGone(fn) { this.#goneWaiters.add(fn); return () => this.#goneWaiters.delete(fn); }
  /** Resolves true when the event fires on this tab's own page, false on timeout. Never rejects. */
  once(event, timeoutMs) {
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); off(); resolve(v); };
      const timer = setTimeout(() => done(false), timeoutMs);
      const off = this.on(event, (p) => { if (!p?.frame?.parentId) done(true); });
    });
  }

  // Chrome reports some things only browser-wide (downloads, new windows). These are read here and matched to this
  // tab by frame or opener, so a task still only ever learns about what its own tab did.
  onBrowser(event, fn) { const f = (p, sid) => { if (!sid) fn(p); }; this.#cdp.on(event, f); return () => this.#cdp.off(event, f); }
  async sendBrowser(method, params) { this.alive(); return this.#cdp.send(method, params); }
  /** Cancel Chrome's own copy of a download this tab started. */
  async cancelDownload(guid) { await this.#cdp.send('Browser.cancelDownload', { guid, browserContextId: await this.contextId() }); }
  async contextId() { return (await this.#cdp.send('Target.getTargetInfo', { targetId: this.targetId })).targetInfo.browserContextId; }

  // ---- script -----------------------------------------------------------------------------------------------
  /** Run an expression in the tab's own page. */
  async evaluate(expression, timeoutMs) {
    this.noDialog();
    const r = await this.orDialog(orCancelled(this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs)));
    if (!r) throw new Err('dialog_open', `The script opened a ${this.dialog.type} dialog: ${JSON.stringify(this.dialog.message)}. Answer it with dialog; the script continues afterwards.`);
    if (r.exceptionDetails) throw new Err('eval_error', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  /** Run `body` (a function body; `this` is the element) on the element a ref or selector names. */
  async onElement(target, body) { return (await find(this, target)).js(body); }
  /** Run a script in the page and in each cross-origin iframe; frames that refuse are skipped. */
  everyFrame(expression) { return Promise.all(this.frames.sessions().map((s) => this.send('Runtime.evaluate', { expression }, 5000, s).catch(() => {}))); }

  // ---- state -----------------------------------------------------------------------------------------------
  alive() { if (this.gone) throw new Err('tab_gone', `This tab is gone (${this.gone}). Open a new tab; nothing else was touched.`); }
  /** Has the page just loaded, with parts of it still on their way? */
  arriving() { return Date.now() - this.loadedAt < 8000 && this.dev.working(); }
  async refreshInfo() {
    if (this.dialog) return;
    const v = await this.evaluate('({u: location.href, t: document.title})').catch((e) => { if (e.code === 'cancelled') throw e; return null; });
    if (v) { this.url = v.u; this.title = v.t; }
  }
  /** Emulated device metrics ({ width, height, mobile, deviceScaleFactor }) or null for the real device. Remembered,
   *  so a full-page screenshot, which has to resize the tab, puts them back afterwards. */
  async setViewport(metrics) {
    this.viewport = metrics;
    await (metrics ? this.send('Emulation.setDeviceMetricsOverride', metrics) : this.send('Emulation.clearDeviceMetricsOverride'));
  }

  // ---- JS dialogs ------------------------------------------------------------------------------------------
  #onDialog(p) {
    // alert and beforeunload carry no decision, so they never block a task; confirm/prompt wait for the agent.
    if (p.type === 'alert' || p.type === 'beforeunload') {
      this.#alert = { message: p.message, leaving: p.type === 'beforeunload' };
      this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    } else {
      this.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt };
      for (const wake of this.#dialogWaiters) wake();
    }
  }
  noDialog() {
    this.alive();
    if (this.dialog) throw new Err('dialog_open', `A ${this.dialog.type} dialog is open: ${JSON.stringify(this.dialog.message)}. Answer it with dialog first.`);
  }
  /** Chrome holds back the reply to whatever opened a confirm/prompt until it is answered. Stop waiting when that
   *  happens (resolving undefined) so the agent is told about the dialog instead of timing out. */
  orDialog(p) {
    return new Promise((resolve, reject) => {
      const wake = () => resolve(undefined);
      this.#dialogWaiters.add(wake);
      p.then(resolve, reject).finally(() => this.#dialogWaiters.delete(wake));
    });
  }
  /** What a call says, plus the dialog it opened, if any. */
  async dialogNote(msg) {
    await sleep(60);
    if (this.dialog) return `${msg}\nA ${this.dialog.type} dialog opened: ${JSON.stringify(this.dialog.message)}. Answer it with dialog.`;
    if (this.#alert !== undefined) { msg += this.#alert.leaving ? '\n(The page asked whether to leave it with unsaved changes; the answer was yes.)' : `\n(page showed an alert: ${JSON.stringify(this.#alert.message)}; it was accepted)`; this.#alert = undefined; }
    return msg;
  }
  async answerDialog(accept, promptText) {
    if (!this.dialog) throw new Err('no_dialog', 'There is no dialog open on this tab.');
    await this.send('Page.handleJavaScriptDialog', { accept, promptText });
    this.dialog = null;
    return accept ? 'dialog accepted' : 'dialog dismissed';
  }
}
