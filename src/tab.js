// Drives exactly one tab through its own CDP session. A Tab can only ever touch the target it was attached to;
// that is the structural guarantee the rest of the system builds on.
import { Err } from './errors.js';
import { DevTools } from './devtools.js';
import { normalizeUrl } from './policy.js';
import { showSaved, viewable } from './download.js';
import { SECRET_FIELD } from './audit.js';

const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider',
  'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'listbox', 'treeitem', 'textarea']);
const SKIP = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'presentation']);
const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab', '\t'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  Space: [32, 'Space', ' '], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
};
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A wait condition in words ("selector #x", "text \"Saved\"", "url /done"), or null if none was given. */
/** A url condition: with * it is a pattern for the whole address (* and ** both match any run of characters; ? is
 *  literal, as in a query string), else any part of the address. */
/*  A plain part is looked for in the address up to its "?" only: a sign-in page carries the address it will return
 *  to in its query string (continue=…, redirect_uri=…), and matching that ended handoffs before the user had acted.
 *  A part that itself has ?, =, & or # is meant for the query string, and is looked for in the whole address. */
const inQuery = (pattern) => /[?#=&]/.test(pattern);
export const urlMatches = (href, pattern) => !pattern.includes('*') ? (inQuery(pattern) ? href : href.split(/[?#]/)[0]).includes(pattern)
  : new RegExp(`^${pattern.split(/\*+/).map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`).test(href);
/** For a url condition that was not met: the one reason an agent would not guess. */
const urlHint = (href, pattern) => (pattern.includes('*') ? ' (a pattern with * must match the whole address)'
  : !inQuery(pattern) && href.includes(pattern) ? ` (it has ${JSON.stringify(pattern)} only after the "?", as the place to return to; a url without ?, = or & is matched against the address before the "?")` : '');
const urlVerb = (pattern, gone) => (pattern.includes('*') ? (gone ? 'no longer matches' : 'matches') : (gone ? 'no longer contains' : 'contains'));
export const condition = ({ selector, text, url }) => (selector ? `selector ${selector}` : text ? `text ${JSON.stringify(text)}` : url ? `url ${JSON.stringify(url)}` : null);
// In the page: does this field hold a secret (a password, a one-time code, a card number…)? Decides whether what is
// typed into it may be logged (audit.js).
const SECRET_JS = `(el) => !!el && (el.type === 'password' || new RegExp(${JSON.stringify(SECRET_FIELD.source)}, 'i').test([el.name, el.id, el.autocomplete, el.getAttribute?.('aria-label'), el.placeholder].join(' ')))`;
// Commands that act on the page. Once one is sent, a timeout no longer means "nothing happened".
const EFFECT = /^(Input\.|DOM\.setFileInputFiles|Page\.(navigate|reload|navigateToHistoryEntry|handleJavaScriptDialog))/;

// In-page helpers, prepended to functions that run inside the page.
const FIX_DESYNC = ' Clear the field with fill "" and enter the text again with type; pick suggestions (mentions, autocomplete) with click on their snapshot ref, never with script.';
const IN_PAGE = String.raw`
  // What a React app holds for a controlled field (its props), or null when React does not control it.
  function appValue(el) {
    const k = el && Object.keys(el).find((k) => k.startsWith('__reactProps$'));
    const v = k && el[k].value;
    return typeof v === 'string' ? v : null;
  }
  function cssPath(el) {
    const parts = [];
    for (; el && el.nodeType === 1; el = el.parentElement) {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) { parts.unshift('#' + CSS.escape(el.id)); break; }
      let s = el.localName;
      const p = el.parentElement;
      if (p) { const same = [...p.children].filter((c) => c.localName === el.localName); if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(el) + 1) + ')'; }
      parts.unshift(s);
    }
    return parts.join(' > ');
  }
  function brief(el) { return '<' + el.localName + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : '') + '>'; }
  // What actually receives a click at the element's centre, if it is not the element itself.
  function coveredBy(el) {
    if (window !== window.top || el.ownerDocument !== document) return null;   // inside a frame: its own document decides
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit) return 'nothing (outside the viewport)';
    for (let n = hit; n; n = n.parentNode || n.host) if (n === el) return null;
    for (let n = el; n; n = n.parentNode || n.host) if (n === hit) return null;
    return brief(hit);
  }
  function shown(el) { return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0; }
  // Selectors as agents write them: CSS, plus text=Save, button:has-text("Save") and "form >> nth=1" chains. A chain
  // steps into a frame: in "iframe[title=Pay] >> #card" the part after >> is looked for inside that frame's page.
  const isFrame = (el) => /^i?frame$/.test(el.localName || '');
  function findAll(sel, root) {
    root = root || document;
    if (!/>>|^text=|:has-text\(/.test(sel)) return [...root.querySelectorAll(sel)];
    let scope = [root];
    for (const part of sel.split(/\s*>>\s*/)) {
      const nth = /^nth=(-?\d+)$/.exec(part);
      if (nth) { const el = scope.at(Number(nth[1])); scope = el ? [el] : []; continue; }
      const t = /^text=(.*)$/s.exec(part), h = /^(.*?):has-text\((.*)\)$/s.exec(part);
      scope = [...new Set(scope.flatMap((r) => { r = isFrame(r) && r.contentDocument || r; return t ? byText(r, '*', t[1], true) : h ? byText(r, h[1] || '*', h[2], false) : [...r.querySelectorAll(part)]; }))];
    }
    return scope.filter((el) => el.nodeType === 1);
  }
  // The shortest selector that names this one frame among its page's frames.
  function frameSel(f) {
    const attr = (n) => f.getAttribute(n) && 'iframe[' + n + '=' + JSON.stringify(f.getAttribute(n)) + ']';
    let part = ''; try { const u = new URL(f.src); part = u.pathname.split('/').filter(Boolean).pop() || u.hostname; } catch {}
    for (const s of [f.id && '#' + CSS.escape(f.id), attr('name'), attr('title'), part && 'iframe[src*=' + JSON.stringify(part) + ']']) {
      try { if (s && f.ownerDocument.querySelectorAll(s).length === 1) return s; } catch {}
    }
    return 'iframe >> nth=' + [...f.ownerDocument.querySelectorAll('iframe, frame')].indexOf(f);
  }
  // Where a selector that matches nothing in the page does match: inside which of its frames, and how often.
  function inFrames(sel, doc, prefix, out) {
    for (const f of doc.querySelectorAll('iframe, frame')) {
      if (!f.contentDocument) continue;
      const here = prefix + frameSel(f);
      let n = 0; try { n = findAll(sel, f.contentDocument).length; } catch {}
      if (n) out.push({ frame: here, n });
      inFrames(sel, f.contentDocument, here + ' >> ', out);
    }
    return out;
  }
  // Elements containing the text (case-insensitive; a quoted text= is an exact match), innermost and visible first:
  // the button, not the form around it. textContent is used to find them because innerText would lay out every node.
  // textContent runs neighbouring elements together ("Ada10:32Hello") where a snapshot shows them apart
  // ("Ada 10:32 Hello"), so text is compared with its spaces taken out; a label read out for the element counts too.
  function byText(root, css, raw, exactIfQuoted) {
    const q = /^\s*(["'])(.*)\1\s*$/s.exec(raw);
    const tight = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
    const want = tight(q ? q[2] : raw);
    const has = (s) => (q && exactIfQuoted ? tight(s) === want : tight(s).includes(want));
    const hits = [...root.querySelectorAll(css)].filter((el) => !/^(script|style|noscript|template|head|title)$/.test(el.localName)
      && (has(el.textContent || el.value) || has(el.getAttribute('aria-label'))));
    const inner = css === '*' ? hits.filter((el) => !hits.some((o) => o !== el && el.contains(o))) : hits;
    return inner.sort((a, b) => shown(b) - shown(a));
  }
  function pick(sel) { const all = findAll(sel); return all.find(shown) || all[0] || null; }`;

export class Tab {
  #cdp; #refs = new Map(); #refByNode = new Map(); #nextRef = 0; #queue = Promise.resolve(); #listeners = []; #dialogWaiters = new Set();
  #refLines = null; #lastSnapshot = null; #snapUrl = null;
  #oopif = new Map();   // frameId (== child targetId) -> child session, for cross-origin iframes
  frameSinks = new Set();   // receivers of screencast frames (screenshot, record); frames are acknowledged once, here
  recorder = null;  // an active recording (record.js), if any
  overlay = null;   // the note shown to the user below an element of this tab (overlay.js), if any
  watcher = null;   // follows what the user does in this tab (watch.js), once a task or the overlay asked for it
  pinned = new Set();   // tools that set state on this tab's session which a daemon restart would drop (emulate, inject…)
  viewport = null;  // device metrics set by emulate; re-applied after anything that resizes the tab
  gone = null;      // null while alive, otherwise the reason string
  acted = false;    // set once the current call has sent something that acts on the page (reset per call by tools.js)
  unsure = null;    // the call last reported as outcome_unknown, until Chrome's late answer settles it
  onNote = null;    // (text) => void: passes a message to this tab's lease, shown with its next call
  dialog = null;    // a JS dialog waiting for an answer
  isolated = false;     // in Tabharbor's own throwaway browser, not the user's
  inputKind = null;     // the field the current call typed into: 'secret', 'text', or null if it reached none (audit.js)
  fileWaiter = null;    // (file) => void: whoever is waiting for a file the interceptor takes (navigate, download)
  maxDownloadBytes = Infinity;
  loadWaitMs = 10000;   // the longest navigate waits for a page (config loadWaitSeconds); set by the broker
  extensions = null;    // { downloads: [names], blocking: [names] }: extensions in this tab's profile that can take
                        // downloads or stop requests, so a vanished download or load can be explained; set by the broker
  url = 'about:blank'; title = '';

  constructor(cdp, targetId, sessionId) { this.#cdp = cdp; this.targetId = targetId; this.sessionId = sessionId; }

  async init() {
    this.#on('Page.javascriptDialogOpening', (p) => this.#onDialog(p));
    this.#on('Page.javascriptDialogClosed', () => { this.dialog = null; });
    this.#on('Page.screencastFrame', (f) => {
      this.#send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      for (const sink of this.frameSinks) sink(f);
    });
    // Auto-attach to out-of-process iframes so cross-origin frames can be read and driven through their own session.
    this.#on('Target.attachedToTarget', (p) => this.#attachChild(p));
    this.#on('Target.detachedFromTarget', (p) => { for (const [f, s] of this.#oopif) if (s === p.sessionId) this.#oopif.delete(f); });
    // Chrome answered a command after it had timed out: the action an agent was told might not have happened did.
    this.#on('late', (p) => {
      if (!this.unsure) return;
      this.onNote?.(`your earlier ${this.unsure} (reported outcome_unknown) did reach the page: Chrome answered ${p.method} ${Math.round(p.ms / 1000)}s after it was sent${p.error ? `, with an error (${p.error})` : ''}. Check its effect before repeating it.`);
      this.unsure = null;
    });
    await this.#send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }).catch(() => {});
    await this.#send('Page.enable');
    // Without this a tab that is not the foreground tab of its window ignores clicks and cannot be captured.
    // It lets every task work in the background without ever taking the human's window focus.
    await this.#send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    this.dev = new DevTools(this);
    await this.dev.start();
  }

  // The seam other modules build on: raw protocol access scoped to this one tab.
  send(method, params, timeoutMs) { return this.#send(method, params, timeoutMs); }
  on(event, fn) { this.#on(event, fn); }
  /** Run `body` (a function body; `this` is the element, `args` the arguments) on a ref or CSS target in the page. */
  async onElement(target, body, args = []) { const { objectId, session } = await this.#resolve(target); return this.#inPage(objectId, body, args, session); }

  /** Cancel Chrome's own copy of a download this tab started. */
  async cancelDownload(guid) { await this.#cdp.send('Browser.cancelDownload', { guid, browserContextId: await this.contextId() }); }
  async contextId() { return (await this.#cdp.send('Target.getTargetInfo', { targetId: this.targetId })).targetInfo.browserContextId; }

  // Chrome reports some things only browser-wide (downloads, new windows). These are read here and matched to this
  // tab by frame or opener, so a task still only ever learns about what its own tab did.
  onBrowser(event, fn) { const f = (p, sid) => { if (!sid) fn(p); }; this.#cdp.on(event, f); return () => this.#cdp.off(event, f); }
  sendBrowser(method, params) { this.#alive(); return this.#cdp.send(method, params); }
  /** Every frame id in this tab: its own frame tree and its cross-origin iframes. */
  async frameIds() {
    const ids = new Set(this.#oopif.keys());
    const walk = (ft) => { ids.add(ft.frame.id); for (const c of ft.childFrames || []) walk(c); };
    walk((await this.#send('Page.getFrameTree')).frameTree);
    return ids;
  }
  /** Run a script in the page and in each cross-origin iframe; frames that refuse are skipped. */
  everyFrame(expression) {
    return Promise.all([this.sessionId, ...new Set(this.#oopif.values())].map((s) => this.#send('Runtime.evaluate', { expression }, 5000, s).catch(() => {})));
  }

  /** Emulated device metrics ({ width, height, mobile, deviceScaleFactor }) or null for the real device. Remembered,
   *  so a full-page screenshot, which has to resize the tab, puts them back afterwards. */
  async setViewport(metrics) {
    this.viewport = metrics;
    await (metrics ? this.#send('Emulation.setDeviceMetricsOverride', metrics) : this.#send('Emulation.clearDeviceMetricsOverride'));
  }

  async #attachChild({ sessionId, targetInfo }) {
    if (!targetInfo || (targetInfo.type !== 'iframe' && targetInfo.type !== 'page')) return;
    this.#oopif.set(targetInfo.targetId, sessionId);
    for (const m of ['Page.enable', 'Runtime.enable', 'DOM.enable']) await this.#cdp.send(m, {}, sessionId).catch(() => {});
  }

  dispose(reason) {
    this.gone ||= reason;
    this.recorder?.discard();
    this.watcher?.stop(reason);
    this.overlay?.end();
    for (const [ev, fn] of this.#listeners) this.#cdp.off(ev, fn);
    this.#listeners = [];
  }

  /** Commands on one tab run strictly one at a time; different tabs never wait on each other. */
  run(fn) {
    const next = this.#queue.then(() => { this.#alive(); return fn(); });
    this.#queue = next.catch(() => {});
    return next;
  }

  // ---- navigation -------------------------------------------------------------------------------------------
  async navigate(url) {
    url = normalizeUrl(url);
    const before = this.url, mark = this.dev.mark();
    const ready = this.#ready();
    let caught = null;
    this.fileWaiter = (f) => { caught = f; };   // the URL may be a file, which the interceptor takes (intercept.js)
    let r;
    try { r = await this.#send('Page.navigate', { url }); } finally { this.fileWaiter = null; }
    if (caught) {
      ready.cancel();
      if (!caught.file) throw new Err('not_shown', `${url} is a file (${caught.mime}), not a page, and was not saved: ${caught.error}. The tab is still on ${before}.`);
      const head = `${url} is a file (${caught.mime}, ${Math.max(1, Math.ceil(caught.bytes / 1024))} kB), not a page. Tabharbor saved it to ${caught.file}.`;
      const shown = viewable(caught.mime, caught.file);
      return shown ? `${head} ${await showSaved(this, caught.file, shown, before)}` : `${head} Read it from there. The tab is still on ${before}.`;
    }
    if (r.errorText === 'net::ERR_BLOCKED_BY_CLIENT') {
      ready.cancel();
      throw this.#httpsFirst(mark) || new Err('navigation_blocked', `${url} was blocked inside the browser before it loaded (net::ERR_BLOCKED_BY_CLIENT). ${this.#who('blocking')} The tab is still on ${before}.`);
    }
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') { ready.cancel(); throw new Err('navigation_failed', `${url}: ${r.errorText}`); }
    // Aborted: the response never became a page. Chrome turned it into a download, or something outside the page
    // (a download manager's extension, an ad blocker) took it. No load event will come, so this is not waited out.
    if (r.errorText) { ready.cancel(); await this.#notShown(url, before, mark); }
    const shown = await this.#settle(ready);
    // The address loaded and then sent the tab on to one that did not (a redirect): Chrome's error page is not a result.
    if (this.url.startsWith('chrome-error:')) {
      const f = this.dev.documentFailure(mark);
      throw this.#httpsFirst(mark) || new Err('navigation_failed', `${url} did not load${f ? `: ${f.url === url ? '' : `it led to ${f.url}, which failed with `}${f.error}` : ''}. The tab shows Chrome's error page.`);
    }
    return shown;
  }
  /** The error for a load that Chrome's "https first" stopped, or null if that is not what happened. */
  #httpsFirst(mark) {
    const h = this.dev.httpsFirst(mark);
    return h && new Err('navigation_blocked', `${h.http} was not loaded: this Chrome asks for the https address first (its "Always use secure connections" setting), ${h.https} does not work, and Chrome put its "connection is not secure" warning in the page's place. No extension did this. `
      + `Plain http pages load in the isolated browser: acquire with browser "isolated" and open it there. In this Chrome it loads only after the user opens it themselves and presses "Continue to site". The tab is on Chrome's warning page.`);
  }
  /** Explain a navigation that ended without a page, from what the tab saw: a download, or a stopped response. */
  async #notShown(url, before, mark) {
    await sleep(700);   // Chrome announces a download a moment after it aborts the navigation
    await this.refreshInfo();
    if (this.url !== before && this.url !== 'about:blank') return;   // something else committed after all
    const dl = this.dev.downloadSince(mark);
    const file = this.dev.responseFor(url, mark);
    // A download manager in the browser (IDM) takes a file by answering the tab with an empty 204 in the server's place,
    // so a 204 is not put down to the server. It is not fetched again to tell: the URL may be an action, not a file.
    if (file?.status === 204 || file?.status === 205) {
      const takers = this.extensions?.downloads?.length ? ` A download manager in this browser answers that way when it takes a file (extensions here that can take downloads: ${this.extensions.downloads.join(', ')}).` : '';
      throw new Err('not_shown', `${url} came back to the tab as ${file.status} (no content), so the tab did not change; it is still on ${before}.${takers} If ${url} is a file, call download with that url: download fetches it directly, not through the browser.`);
    }
    const what = file?.mime ? `${url} is a file (${file.mime}${file.size ? `, ${Math.ceil(file.size / 1024)} kB` : ''}), not a page` : `${url} did not become a page`;
    const where = `The tab is still on ${before}. To save the file, call download with url "${url}" and a path.`;
    if (dl?.guid) throw new Err('not_shown', `${what}: Chrome started downloading it instead of showing it. ${where}`);
    throw new Err('not_shown', `${what}: its load was stopped before the tab showed it, and Chrome started no download, so something outside the page took it. ${this.#who('downloads')} ${where}`);
  }
  /** Which extensions in this profile could have done it, as a definite list (or that there are none). */
  #who(kind) {
    const names = this.extensions?.[kind];
    if (!names) return '';
    const can = kind === 'downloads' ? 'take downloads' : 'block requests';
    return names.length ? `Extensions in this browser profile that can ${can}: ${names.join(', ')}.` : `No extension in this browser profile can ${can}.`;
  }
  async history(delta) {
    const h = await this.#send('Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + delta];
    if (!entry) throw new Err('no_history', delta < 0 ? 'Nothing to go back to.' : 'Nothing to go forward to.');
    // A page restored from the back/forward cache navigates without firing a load event.
    const navigated = this.#once('Page.frameNavigated', 10000), loaded = this.#once('Page.loadEventFired', 10000);
    await this.#send('Page.navigateToHistoryEntry', { entryId: entry.id });
    await navigated;
    return this.#settle(Promise.race([loaded, sleep(1500).then(() => true)]));
  }
  async reload() {
    const ready = this.#ready();
    await this.#send('Page.reload');
    return this.#settle(ready);
  }
  async #settle(ready) {
    const done = await ready;
    this.#resetRefs();
    await this.refreshInfo();
    return `${this.title || '(untitled)'}\n${this.url}${done ? '' : `\n(still loading after ${Math.round(this.loadWaitMs / 1000)}s; wait for the text or selector you need before reading it)`}`;
  }

  /** Resolves when the page is ready: its load event, or, for apps that never finish loading (mail, Drive, long
   *  polling), once the document is parsed and the network has been quiet for 500 ms. false after loadWaitMs. Before
   *  this, every navigation to such an app waited the full 30 s. cancel() stops waiting. */
  #ready(capMs = this.loadWaitMs) {
    let finish;
    const p = new Promise((resolve) => {
      let parsed = false, quiet = null;
      const offs = [];
      const listen = (event, fn) => { const f = (params, sid) => { if (sid === this.sessionId) fn(params); }; this.#cdp.on(event, f); offs.push(() => this.#cdp.off(event, f)); };
      const cap = setTimeout(() => finish(false), capMs);
      finish = (v) => { clearTimeout(cap); clearTimeout(quiet); for (const off of offs) off(); resolve(v); };
      const settle = () => { if (!parsed) return; clearTimeout(quiet); quiet = setTimeout(() => finish(true), 500); };
      listen('Page.loadEventFired', () => finish(true));
      // A load that was stopped (a file taken, a navigation aborted) ends here instead of waiting out the cap.
      listen('Page.frameStoppedLoading', (p) => { if (p.frameId === this.targetId) finish(true); });
      listen('Page.domContentEventFired', () => { parsed = true; settle(); });
      for (const e of ['Network.requestWillBeSent', 'Network.loadingFinished', 'Network.loadingFailed']) listen(e, settle);
    });
    p.cancel = () => finish(true);
    return p;
  }

  /** Wait until the page has stopped changing for quietMs (at most maxMs): an opening menu, arriving results. */
  async #quiet(quietMs = 300, maxMs = 2000) {
    await this.#send('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: `new Promise((done) => {
      let t; const o = new MutationObserver(() => { clearTimeout(t); t = setTimeout(fin, ${quietMs}); });
      const cap = setTimeout(fin, ${maxMs});
      function fin() { o.disconnect(); clearTimeout(cap); clearTimeout(t); done(true); }
      o.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      t = setTimeout(fin, ${quietMs});
    })` }, maxMs + 5000).catch(() => {});
  }
  async refreshInfo() {
    if (this.dialog) return;
    const v = await this.evaluate('({u: location.href, t: document.title})').catch(() => null);
    if (v) { this.url = v.u; this.title = v.t; }
  }

  // ---- reading ----------------------------------------------------------------------------------------------
  async snapshot({ interactive = false, selectors = false, within = null, changes = false, maxChars = 30000 } = {}) {
    this.#noDialog();
    const lines = [];
    this.#refLines = selectors ? [] : null;
    // within: a CSS selector to read only that region of the page instead of the whole document (far fewer tokens).
    // changes: let what an action set off (a menu opening, results arriving) finish before reading.
    if (changes) await this.#quiet();
    let rootBackendId = null, region = null, meta = null;
    if (within) {
      // The first match is often not the one meant (Drive keeps 9 menus, only the open one has content), so the
      // region read is the first match that is visible and has text, and the reader is told which one that was.
      if (/^e\d+$/.test(within)) region = (await this.#resolve(within)).objectId;
      else {
        const r = await this.#send('Runtime.evaluate', { expression: `(() => { ${IN_PAGE}\n const all = findAll(${JSON.stringify(within)});
          const txt = (el) => ((isFrame(el) ? el.contentDocument?.body?.innerText : el.innerText) || '').trim();
          return all.find((el) => shown(el) && txt(el)) || all.find(shown) || all[0] || null; })()` });
        if (r.exceptionDetails) throw new Err('bad_selector', `Invalid selector: ${within}`);
        if (!r.result.objectId) throw new Err('not_found', `No element matches ${within}`);
        region = r.result.objectId;
        meta = await this.#inPage(region, 'const all = findAll(args[0]); return { n: all.length, at: all.indexOf(this) + 1, sel: cssPath(this), frames: all.length > 1 && all.every(isFrame) ? all.slice(0, 8).map(frameSel) : null };', [within]);
      }
      rootBackendId = (await this.#send('DOM.describeNode', { objectId: region })).node.backendNodeId;
    }
    // Only frames inside the region belong to it; the rest of the page's iframes are not part of what was asked for.
    const inRegion = async (frameId) => {
      try {
        const { backendNodeId } = await this.#send('DOM.getFrameOwner', { frameId });
        const { object } = await this.#send('DOM.resolveNode', { backendNodeId });
        const r = await this.#send('Runtime.callFunctionOn', { objectId: region, functionDeclaration: 'function (o) { return this.contains(o); }', arguments: [{ objectId: object.objectId }], returnByValue: true });
        return r.result?.value === true;
      } catch { return false; }
    };
    const { frameTree } = await this.#send('Page.getFrameTree');
    const walkFrames = async (ft, depth, scoped) => {
      let nodes;
      try { ({ nodes } = await this.#send('Accessibility.getFullAXTree', { frameId: ft.frame.id })); }
      catch { lines.push(`${'  '.repeat(depth)}- iframe ${ft.frame.url} (not readable from this tab)`); return; }
      // A region named with a frame chain ("iframe[title=Pay] >> form") lies in a frame's own page: look for it there.
      if (scoped && within && !nodes.some((n) => n.backendDOMNodeId === rootBackendId)) { for (const child of ft.childFrames || []) await walkFrames(child, depth, true); return; }
      if (depth) lines.push(`${'  '.repeat(depth - 1)}- iframe ${ft.frame.url}:`);
      this.#renderAx(nodes, depth, interactive, lines, this.sessionId, scoped ? rootBackendId : null);
      for (const child of ft.childFrames || []) if (!scoped || !within || await inRegion(child.frame.id)) await walkFrames(child, depth + 1, false);
    };
    await walkFrames(frameTree, 0, true);
    // Cross-origin iframes are out-of-process: they are separate targets with their own session and do NOT appear in
    // the parent's frame tree, so each attached one is rendered here. (Skipped when scoping to a region of the main doc.)
    if (!within) for (const session of new Set(this.#oopif.values())) {
      let nodes, furl = '';
      try {
        furl = (await this.#send('Page.getFrameTree', {}, undefined, session)).frameTree.frame.url;
        ({ nodes } = await this.#send('Accessibility.getFullAXTree', {}, undefined, session));
      } catch { continue; }
      lines.push(`- iframe ${furl} (cross-origin):`);
      this.#renderAx(nodes, 1, interactive, lines, session, null);
    }
    // Verbose mode: a CSS selector for every interactive element, as a second way to address it.
    await Promise.all((this.#refLines || []).slice(0, 400).map(async ({ index, backendNodeId, session }) => {
      try {
        const { object } = await this.#send('DOM.resolveNode', { backendNodeId }, undefined, session);
        lines[index] += ` sel=${JSON.stringify(await this.#inPage(object.objectId, 'return cssPath(this);', [], session))}`;
      } catch {}
    }));
    await this.refreshInfo();
    this.#snapUrl = this.url;
    // changes: only lines that are new since this tab's previous snapshot, so an agent sees what an action did.
    let shown = lines, note = '';
    if (changes && this.#lastSnapshot) {
      const before = new Set(this.#lastSnapshot);
      const added = lines.filter((l) => !before.has(l));
      const removed = this.#lastSnapshot.filter((l) => !new Set(lines).has(l)).length;
      shown = added;
      note = `changes since last snapshot: ${added.length} new line(s), ${removed} gone\n`;
    }
    this.#lastSnapshot = lines;
    let body = shown.join('\n');
    if (body.length > maxChars) body = body.slice(0, maxChars) + `\n… truncated at ${maxChars} chars (use interactive:true, within:<selector>, or a larger maxChars)`;
    let scope = '';
    if (within) {
      scope = `(within ${within})\n`;
      if (meta?.frames) scope += `${meta.n} frames match; this is match ${meta.at} (${meta.frames[meta.at - 1] ?? meta.sel}). To read another, name it: ${meta.frames.filter((f, i) => i !== meta.at - 1).join(', ')}.\n`;
      else if (meta?.n > 1) scope += `${meta.n} elements match; this is match ${meta.at}${meta.at > 1 ? ', the first that is visible and has text' : ''} (${meta.sel}).\n`;
    }
    const empty = changes ? '(no changes)' : within ? `(this region is empty: nothing readable inside ${within})` : '(empty page)';
    return `${this.title}\n${this.url}\n${scope}${note}${body || empty}`;
  }

  #renderAx(nodes, baseDepth, interactiveOnly, out, session, rootBackendId = null) {
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    // When scoped (within), start from the AX node for that element; if it isn't in this frame's tree, render nothing.
    const root = rootBackendId != null ? nodes.find((n) => n.backendDOMNodeId === rootBackendId) : (nodes.find((n) => !n.parentId) || nodes[0]);
    if (!root) return;
    const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;
    const visit = (n, depth, parentName) => {
      if (!n) return;
      const role = n.role?.value || '';
      let name = (n.name?.value || '').replace(/\s+/g, ' ').trim();
      const kids = (n.childIds || []).map((id) => byId.get(id)).filter(Boolean);
      // A nameless container holding only text is printed as one line instead of a parent plus text children.
      const textOnly = !name && kids.length > 0 && kids.every((k) => k.role?.value === 'StaticText');
      if (textOnly) name = kids.map((k) => k.name?.value || '').join(' ').replace(/\s+/g, ' ').trim();
      let shown = !n.ignored && !SKIP.has(role);
      if (shown && role === 'StaticText') shown = !!name && !parentName.includes(name);
      const isInteractive = INTERACTIVE.has(role) || prop(n, 'focusable') === true && role !== 'StaticText' && !!name;
      if (shown && interactiveOnly && !isInteractive) shown = false;
      if (shown) {
        let line = `${'  '.repeat(depth)}- ${role === 'StaticText' ? 'text' : role}`;
        if (name) line += ` ${JSON.stringify(name.length > 200 ? name.slice(0, 200) + '…' : name)}`;
        if (isInteractive && n.backendDOMNodeId) {
          line += ` [ref=${this.#refFor(n.backendDOMNodeId, session)}]`;
          this.#refLines?.push({ index: out.length, backendNodeId: n.backendDOMNodeId, session });
        }
        const value = n.value?.value;
        if (value !== undefined && value !== '' && String(value) !== name) line += ` value=${JSON.stringify(String(value).slice(0, 100))}`;
        for (const flag of ['checked', 'selected', 'expanded', 'disabled', 'required']) {
          const v = prop(n, flag);
          if (v === true || v === 'true' || v === 'mixed') line += ` [${flag}]`;
        }
        if (role === 'heading' && prop(n, 'level')) line += ` [level=${prop(n, 'level')}]`;
        out.push(line);
      }
      const nextDepth = shown && !interactiveOnly ? depth + 1 : depth;
      if (!textOnly) for (const k of kids) visit(k, nextDepth, shown ? name : parentName);
    };
    visit(root, baseDepth, '');
  }

  // Refs are never reused for a different element: a ref either still means the same node or fails as stale.
  #refFor(backendNodeId, session) {
    const key = `${session}:${backendNodeId}`;
    let ref = this.#refByNode.get(key);
    if (!ref) { ref = `e${++this.#nextRef}`; this.#refByNode.set(key, ref); this.#refs.set(ref, { b: backendNodeId, s: session }); }
    return ref;
  }
  #resetRefs() { this.#refs.clear(); this.#refByNode.clear(); }

  async text({ within, maxChars = 30000 } = {}) {
    const t = within ? String(await this.onElement(within, 'return this.innerText || this.textContent || "";'))
      : await this.evaluate('document.body ? document.body.innerText : ""');
    return t.length > maxChars ? t.slice(0, maxChars) + `\n… truncated at ${maxChars} chars` : t;
  }

  async evaluate(expression) {
    this.#noDialog();
    const r = await this.#orDialog(this.#send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }));
    if (!r) throw new Err('dialog_open', `The script opened a ${this.dialog.type} dialog: ${JSON.stringify(this.dialog.message)}. Answer it with dialog; the script continues afterwards.`);
    if (r.exceptionDetails) throw new Err('eval_error', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async screenshot({ fullPage = false } = {}) {
    this.#noDialog();
    // While recording, the screencast already keeps the tab painted, so a plain capture works and must not restart it.
    if (this.recorder?.live) {
      if (fullPage) throw new Err('bad_args', 'A full-page screenshot would resize the tab mid-recording. Stop the recording first.');
      return (await this.#send('Page.captureScreenshot', { format: 'png' })).data;
    }
    // Page.captureScreenshot stalls on tabs that are not being painted, which is every background tab (measured:
    // 15 s timeouts). A screencast makes Chrome produce frames for the tab regardless, in ~50 ms, even 8 at once.
    let resized = false, latest = null, wake = () => {};
    const sink = (f) => { latest = f; wake(); };
    try {
      if (fullPage) {
        // Keep the emulated device (width, mobile, pixel ratio) and only make the tab as tall as the page.
        const { cssContentSize: s, cssLayoutViewport: v } = await this.#send('Page.getLayoutMetrics');
        const base = this.viewport || { width: Math.ceil(v.clientWidth), deviceScaleFactor: 0, mobile: false };
        await this.#send('Emulation.setDeviceMetricsOverride', { ...base, height: Math.min(Math.ceil(s.height), 8000) });
        resized = true;
        await sleep(150);
      }
      this.frameSinks.add(sink);
      await this.#send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      const deadline = Date.now() + 10000;
      while (!latest && Date.now() < deadline) await new Promise((r) => { wake = r; setTimeout(r, 200); });
      if (!latest) throw new Err('screenshot_failed', 'Chrome produced no frame for this tab within 10s.');
      // The first frame can be the last one painted before the tab went idle; give a fresher one a moment to arrive.
      await sleep(200);
      return latest.data;
    } finally {
      this.frameSinks.delete(sink);
      await this.#send('Page.stopScreencast').catch(() => {});
      if (resized) await this.setViewport(this.viewport).catch(() => {});
    }
  }

  // ---- acting -----------------------------------------------------------------------------------------------
  /** Resolve a snapshot ref (e12) or a CSS selector to a remote object. Never falls back to "something similar". */
  /** Resolve a snapshot ref (e12) or CSS selector to { objectId, session }. A ref carries the frame it came from. */
  async #resolve(target) {
    this.#noDialog();
    if (/^e\d+$/.test(target)) {
      // Nothing has been done when a ref is stale. Saying the page moved on by itself keeps an agent from assuming it did.
      const stale = (what) => new Err('stale_ref', `${target} ${what}${this.#snapUrl && this.url !== this.#snapUrl ? `; the page has moved on by itself since your snapshot (now ${this.url.slice(0, 150)})` : ''}. Nothing was done. Take a new snapshot.`);
      const ref = this.#refs.get(target);
      if (!ref) throw stale('is not a ref from this tab\'s current page');
      let objectId;
      try { objectId = (await this.#send('DOM.resolveNode', { backendNodeId: ref.b }, undefined, ref.s)).object.objectId; }
      catch (e) { if (e.code === 'tab_gone') throw e; throw stale('no longer exists on the page'); }
      // A removed element can still be resolved while something holds it; it is just as stale.
      if (await this.#inPage(objectId, 'return this.isConnected;', [], ref.s) === false) throw stale('has been removed from the page');
      return { objectId, session: ref.s };
    }
    const r = await this.#send('Runtime.evaluate', { expression: `(() => { ${IN_PAGE}\n return pick(${JSON.stringify(target)}); })()` });
    if (r.exceptionDetails) throw new Err('bad_selector', `Invalid selector: ${target}. Use a snapshot ref, CSS, text=…, tag:has-text("…") or "… >> nth=N".`);
    if (!r.result.objectId) {
      // Selectors look in the page itself. If the element is in one of its frames, the selector that reaches it is given.
      const where = await this.evaluate(`(() => { ${IN_PAGE}\n return inFrames(${JSON.stringify(target)}, document, '', []).slice(0, 3); })()`).catch(() => []);
      throw new Err('not_found', `No element matches ${target}` + (where.length ? ` in the page itself. It is inside a frame: use ${where.map((w) => JSON.stringify(`${w.frame} >> ${target}`)).join(' or ')}.`
        : this.#oopif.size ? ' in the page itself. Elements in its frames from other sites are reached by snapshot ref only.' : ''));
    }
    return { objectId: r.result.objectId, session: this.sessionId };
  }

  #inPage(objectId, body, args = [], session) {
    return this.#orDialog(this.#send('Runtime.callFunctionOn', {
      objectId, returnByValue: true, userGesture: true, arguments: args.map((value) => ({ value })),
      functionDeclaration: `function (...args) { ${IN_PAGE}\n${body} }`,
    }, undefined, session)).then((r) => r?.result?.value);
  }

  async #point(objectId, checkCovered) {
    await this.#send('DOM.scrollIntoViewIfNeeded', { objectId }).catch(() => {});
    const { quads } = await this.#send('DOM.getContentQuads', { objectId }).catch(() => ({ quads: [] }));
    const q = quads.find((q) => Math.abs((q[2] - q[0]) * (q[5] - q[1])) > 1);
    if (!q) throw new Err('not_visible', `element has no visible box. Use inspect to see why, or click with via:"js".`);
    if (checkCovered) {
      const cover = await this.#inPage(objectId, 'return coveredBy(this);');
      // A real click would land on something else. Say so instead of clicking the wrong thing and reporting success.
      if (cover) throw new Err('obscured', `the element is covered by ${cover}, so a mouse click would not reach it. Dismiss what covers it, or use via:"js" / via:"keyboard" to activate it another way.`);
    }
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  }

  /** via: "mouse" (real pointer events, default), "js" (element.click()), "keyboard" (focus + Enter). Never falls back silently. */
  async click(target, { double = false, via = 'mouse' } = {}) {
    const { objectId, session } = await this.#resolve(target);
    // Mouse coordinates don't cross an out-of-process iframe boundary reliably, so a ref inside one uses the JS path.
    const oopif = session !== this.sessionId;
    let effective = via;
    if (via === 'mouse' && oopif) effective = 'js';
    else if (!['mouse', 'js', 'keyboard'].includes(via)) throw new Err('bad_args', 'via must be "mouse", "js" or "keyboard".');
    // Whether the click did anything is checked, so "clicked" never stands for a click the page ignored.
    const watch = oopif ? null : await this.#watchEffect(objectId);
    return this.#act(`clicked ${target}${effective === 'mouse' ? '' : ` via ${effective}`}${oopif && via === 'mouse' ? ' (cross-origin iframe)' : ''}`, async (sent) => {
      if (effective === 'mouse') {
        const { x, y } = await this.#point(objectId, true);
        await this.#mouse('mouseMoved', x, y);
        await watch?.mark();   // after the hover, so what hovering changes is not taken for the click's effect
        for (let n = 1; n <= (double ? 2 : 1); n++) {
          await this.#mouse('mousePressed', x, y, { button: 'left', clickCount: n });
          sent();
          await this.#orDialog(this.#mouse('mouseReleased', x, y, { button: 'left', clickCount: n }));
        }
      } else if (effective === 'js') {
        await watch?.mark();
        sent();
        await this.#inPage(objectId, 'this.click();', [], session);
      } else {
        const focused = await this.#inPage(objectId, 'this.focus(); return document.activeElement === this;', [], session);
        if (focused === false) throw new Err('not_focusable', `${target} cannot take keyboard focus, so it cannot be activated by keyboard. Try via:"js".`);
        await watch?.mark();
        sent();
        await this.#key('Enter');
      }
    }, watch && { check: (msg) => watch.verdict(msg, target), stop: watch.stop });
  }

  /** Start watching for any effect of an action on `objectId`: a change to the page, a navigation, a new window, a
   *  request, a dialog. Form fields are not watched: focusing or ticking one changes no markup. Pages that change all
   *  the time by themselves (Gmail: timers, polling) are judged against their own rate: mark() is called just before
   *  the input is sent, and only change clearly above the rate seen until then counts as the action's effect. */
  async #watchEffect(objectId) {
    const BASELINE_MS = 200;
    const K = '__tabharborEffect';
    const skip = await this.#inPage(objectId, `if (this.closest('input, select, textarea, label, option, [contenteditable]')) return true;
      window['${K}']?.o.disconnect();
      const w = window['${K}'] = { n: 0, url: location.href, o: new MutationObserver((l) => { w.n += l.length; }) };
      const all = { subtree: true, childList: true, attributes: true, characterData: true };
      w.o.observe(document, all);
      // A dialog is often a frame of the same site: what changes inside one counts too.
      for (const f of document.querySelectorAll('iframe, frame')) try { if (f.contentDocument) w.o.observe(f.contentDocument, all); } catch {}
      return false;`).catch(() => true);
    if (skip !== false) return null;
    const started = Date.now(), req0 = this.dev.mark().req;
    let opened = false, base = null;
    const onOpen = (p, sid) => { if (sid === this.sessionId) opened = true; };
    this.#cdp.on('Page.windowOpen', onOpen);
    let stopped = false;
    const stop = () => {
      if (stopped) return; stopped = true;
      this.#cdp.off('Page.windowOpen', onOpen);
      if (!this.gone) this.#send('Runtime.evaluate', { expression: `window['${K}']?.o.disconnect(); delete window['${K}'];` }, 3000).catch(() => {});
    };
    const read = () => this.#send('Runtime.evaluate', { returnByValue: true, expression: `(() => { const w = window['${K}']; return w && { n: w.n, moved: location.href !== w.url }; })()` }, 3000)
      .then((r) => r.result?.value ?? null, () => null);
    // More than twice the background rate, plus a margin, counts; on a quiet page any change does.
    const above = (pre, preMs, post, postMs) => post > (pre ? 2 * pre * postMs / Math.max(preMs, 50) + 3 : 0);
    return {
      stop,
      // The background rate needs a long enough look to be seen at all; most of it overlaps finding the element.
      mark: async () => { await sleep(BASELINE_MS - (Date.now() - started)); const s = await read(); base = { n: s?.n ?? 0, req: this.dev.requestsSince({ req: req0 }), seq: this.dev.mark().req, at: Date.now() }; },
      verdict: async (msg, target) => {
        try {
          base ??= { n: 0, req: 0, seq: req0, at: started };
          // Calls the action set off: named when they are all there is to see (a Save that changes no markup).
          const calls = () => this.dev.callsSince({ req: base.seq }).filter((c) => c.fresh);
          const withCalls = async () => {
            for (const end = Date.now() + 1500; calls().some((c) => !c.answered) && Date.now() < end;) await sleep(100);
            const list = calls();
            return `${msg}\nThe page did not change; the click made it send: ${list.slice(0, 3).map((c) => c.text).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more (see network)` : ''}`;
          };
          const preMs = base.at - started;
          for (const end = Date.now() + 1000; ;) {
            if (this.gone || this.dialog || opened) return msg;
            const s = await read(), postMs = Date.now() - base.at;
            // No observer left means the document was replaced: the action navigated.
            if (!s || s.moved) return msg;
            // A page that polls sends requests whether clicked or not, so requests count only on a page that was quiet.
            const quiet = !base.n && !base.req;
            if (above(base.n, preMs, s.n - base.n, postMs)) return msg;
            // On a page that polls, only a call it had not been making (or one that changes something) is the click's.
            if (calls().length) return withCalls();
            if (quiet && this.dev.requestsSince({ req: req0 }) > base.req) return msg;
            if (Date.now() > end) return `${msg}\nNo effect within 1 s: the page did not change, navigate, open a window or send a request${base.n || base.req ? ' beyond what it keeps doing by itself' : ''}. An effect that takes longer (a dialog that opens after seconds) is not seen by this check, so read snapshot changes:true before clicking again. If that shows nothing new: click with via:"keyboard" or via:"js", click a more specific element inside it (snapshot within it, or a text= selector), or inspect ${target} to see what handles it.`;
            await sleep(100);
          }
        } finally { stop(); }
      },
    };
  }

  /** Perform an input action, then wait for what it set off. `act(sent)` calls sent() once the input has reached the
   *  page. If the tab closes after that (a sign-in popup closing itself on click), the action happened: it is reported
   *  as done, never as an error an agent might answer by doing it again. */
  async #act(msg, act, verdict = null) {
    const before = await this.#readyState();
    const load = this.#once('Page.frameStartedLoading', 250);
    let sent = false;
    try {
      await act(() => { sent = this.acted = true; });
      const loading = await this.#afterAction(load, before);
      return await this.#after(verdict && !loading ? await verdict.check(msg) : msg);
    } catch (e) {
      if (sent && (e.code === 'tab_gone' || this.gone)) return `${msg}\nThe tab then closed; for a popup such as a sign-in window that is expected. Continue in your other tab (tab_select).`;
      throw e;
    } finally { verdict?.stop(); }
  }
  /** If the action started a page load, wait for it, so the next command does not read a half-loaded page.
   *  Some pages navigate a moment after the event (script-handled submits), so the document state is checked too.
   *  A page whose document never reaches "complete" by itself (Gmail stays "interactive") is not taken for loading. */
  async #afterAction(started, before) {
    const ready = this.#ready(8000);
    let loading = await started;
    if (!loading && !this.dialog && before === 'complete') loading = await this.#readyState() !== 'complete';
    if (loading) { this.#resetRefs(); await ready; } else ready.cancel();
    return loading;
  }
  #readyState() { return this.#send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, 2000).then((r) => r.result?.value, () => null); }
  async hover(target) { const { objectId } = await this.#resolve(target); const { x, y } = await this.#point(objectId); await this.#mouse('mouseMoved', x, y); return `hovering ${target}`; }

  /** Everything known about one element: how to address it, what it responds to, and what could stop a click. */
  async inspect(target) {
    const { objectId, session } = await this.#resolve(target);
    const d = await this.#inPage(objectId, `
      const r = this.getBoundingClientRect(), cs = getComputedStyle(this);
      const attrs = {}; for (const a of [...this.attributes].slice(0, 25)) attrs[a.name] = a.value.slice(0, 120);
      return {
        tag: this.localName, selector: cssPath(this), text: (this.innerText || this.value || '').trim().slice(0, 160), attrs,
        box: [r.x, r.y, r.width, r.height].map(Math.round), inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
        visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0,
        disabled: !!this.disabled || this.getAttribute('aria-disabled') === 'true', pointerEvents: cs.pointerEvents, cursor: cs.cursor,
        focusable: this.tabIndex >= 0, editable: this.isContentEditable || /^(input|textarea|select)$/.test(this.localName),
        coveredBy: coveredBy(this), inFrame: window !== window.top, inShadowDom: this.getRootNode() !== document,
        form: this.form ? cssPath(this.form) : undefined,
      };`, [], session);
    // Listeners on the element and on its ancestors (most frameworks delegate, so the handler is often higher up).
    const listeners = async (id) => (await this.#send('DOMDebugger.getEventListeners', { objectId: id, depth: 0 }, undefined, session).catch(() => ({ listeners: [] }))).listeners;
    const own = [...new Set((await listeners(objectId)).map((l) => l.type))];
    const doc = (await this.#send('Runtime.evaluate', { expression: 'document' }, undefined, session)).result.objectId;
    const delegated = [...new Set((await listeners(doc)).map((l) => l.type))].filter((t) => /click|pointer|mouse|key|input|change|submit|touch/.test(t));
    const ax = (await this.#send('Accessibility.getPartialAXTree', { objectId, fetchRelatives: false }, undefined, session).catch(() => ({ nodes: [] }))).nodes[0];
    const problems = [];
    if (!d.visible) problems.push('not visible');
    if (d.disabled) problems.push('disabled');
    if (d.pointerEvents === 'none') problems.push('pointer-events: none');
    if (d.coveredBy) problems.push(`covered by ${d.coveredBy}`);
    if (!d.inViewport) problems.push('outside the viewport (it is scrolled into view before a click)');
    const ways = ['click (mouse)', 'click via:"js"'];
    if (d.focusable) ways.push('click via:"keyboard"', 'press Enter / Space after focusing');
    if (d.attrs.href) ways.push(`navigate ${d.attrs.href}`);
    if (d.form) ways.push(`submit its form: eval document.querySelector(${JSON.stringify(d.form)}).requestSubmit()`);
    return [
      `<${d.tag}> ${JSON.stringify(d.text)}`,
      `selector: ${d.selector}`,
      `role: ${ax?.role?.value || '(none)'}   accessible name: ${JSON.stringify(ax?.name?.value || '')}`,
      `box: x=${d.box[0]} y=${d.box[1]} w=${d.box[2]} h=${d.box[3]}   visible: ${d.visible}   in viewport: ${d.inViewport}   focusable: ${d.focusable}   editable: ${d.editable}`,
      `cursor: ${d.cursor}   pointer-events: ${d.pointerEvents}   disabled: ${d.disabled}${d.inFrame ? '   (inside an iframe)' : ''}${d.inShadowDom ? '   (inside shadow DOM)' : ''}`,
      `listeners on element: ${own.join(', ') || 'none'}`,
      `listeners delegated at document: ${delegated.join(', ') || 'none'}`,
      `attributes: ${Object.entries(d.attrs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') || 'none'}`,
      `click blockers: ${problems.join('; ') || 'none found'}`,
      `ways to activate: ${ways.join(' | ')}`,
    ].join('\n');
  }

  /** Quick structural accessibility checks. Not a WCAG certification: no colour-contrast or screen-reader testing. */
  async audit() {
    const found = await this.evaluate(`(() => { ${IN_PAGE}
      const out = {}; const add = (rule, el) => (out[rule] ||= []).push(el ? cssPath(el) : '');
      const name = (el) => (el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') || '').split(' ').map((i) => document.getElementById(i)?.textContent || '').join(' ')
        || (el.labels && [...el.labels].map((l) => l.textContent).join(' ')) || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.value && el.type === 'submit' && el.value
        || el.textContent || [...el.querySelectorAll('img[alt]')].map((i) => i.alt).join(' ') || '').trim();
      if (!document.documentElement.lang) add('page has no lang attribute');
      if (!document.title.trim()) add('page has no title');
      if (!document.querySelector('h1')) add('page has no h1');
      for (const el of document.querySelectorAll('img:not([alt]):not([role=presentation])')) add('image without alt text', el);
      for (const el of document.querySelectorAll('a[href], button, [role=button], [role=link], input:not([type=hidden]), select, textarea')) if (!name(el)) add('control without an accessible name', el);
      for (const el of document.querySelectorAll('[onclick], [tabindex]')) if (el.tabIndex > 0) add('positive tabindex (breaks tab order)', el);
      for (const el of document.querySelectorAll('div, span, li, td, img, p')) {
        if (el.closest('a[href], button, [role], label, input, select, textarea')) continue;
        if ((el.hasAttribute('onclick') || getComputedStyle(el).cursor === 'pointer' && !(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer')) && el.tabIndex < 0) add('clickable but not keyboard reachable (no role/tabindex)', el);
      }
      const ids = {}; for (const el of document.querySelectorAll('[id]')) (ids[el.id] ||= []).push(el);
      for (const list of Object.values(ids)) if (list.length > 1) add('duplicate id', list[1]);
      let last = 0; for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) { const l = Number(h.localName[1]); if (last && l > last + 1) add('heading level skipped', h); last = l; }
      for (const el of document.querySelectorAll('a[href="#"], a[href^="javascript:"]')) add('link that is really a button', el);
      return out; })()`);
    const rules = Object.entries(found);
    if (!rules.length) return 'No structural accessibility problems found (checks: names, alt text, headings, ids, keyboard reachability, lang/title). Colour contrast is not checked.';
    return rules.map(([rule, sels]) => `${rule} (${sels.length})${sels[0] ? ':\n' + sels.slice(0, 8).map((s) => `  ${s}`).join('\n') + (sels.length > 8 ? `\n  … ${sels.length - 8} more` : '') : ''}`).join('\n')
      + '\nColour contrast is not checked.';
  }

  async fill(target, value) {
    const { objectId, session } = await this.#resolve(target);
    this.acted = true;   // the next call focuses the field, or sets the option of a select
    const kind = (await this.#send('Runtime.callFunctionOn', {
      objectId, returnByValue: true, arguments: [{ value }],
      functionDeclaration: `function (v) {
        const secret = (${SECRET_JS})(this);
        this.scrollIntoView({ block: 'center' });
        if (this.tagName === 'SELECT') {
          const o = [...this.options].find((o) => o.value === v || o.label === v || o.text.trim() === v);
          if (!o) return 'no_option';
          this.value = o.value;
          this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
          return 'select';
        }
        this.focus();
        if (typeof this.select === 'function') this.select();
        else if (this.isContentEditable) document.getSelection().selectAllChildren(this);
        else return 'not_editable';
        return secret ? 'secret' : 'text';
      }`,
    }, undefined, session)).result.value;
    if (kind === 'no_option') throw new Err('not_found', `No option "${value}" in ${target}`);
    if (kind === 'not_editable') throw new Err('not_editable', `${target} is not a text field, select, or editable element.`);
    this.inputKind = kind === 'secret' ? 'secret' : 'text';
    if (kind === 'text' || kind === 'secret') {
      // Input events dispatch into the main frame, so a field inside a cross-origin iframe is set via JS instead.
      if (session !== this.sessionId) await this.#inPage(objectId, 'this.value = args[0]; this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true }));', [value], session);
      else if (value === '') await this.#key('Delete');
      else await this.#send('Input.insertText', { text: value });
    }
    return `filled ${target}${await this.#appMismatch(objectId, session)}`;
  }

  async type(text, target) {
    if (target) {
      const { objectId, session } = await this.#resolve(target);
      if (await this.#inPage(objectId, 'this.focus(); return document.activeElement === this || this.contains(document.activeElement);', [], session) === false) {
        throw new Err('not_focusable', `${target} cannot take keyboard focus, so nothing can be typed into it. Use fill for a field, or click it first.`);
      }
    }
    this.inputKind = await this.evaluate(`(${SECRET_JS})(document.activeElement) ? 'secret' : 'text'`).catch(() => null);
    await this.#send('Input.insertText', { text });
    const focused = (await this.#send('Runtime.evaluate', { expression: 'document.activeElement' }).catch(() => null))?.result?.objectId;
    return `typed ${text.length} chars${focused ? await this.#appMismatch(focused) : ''}`;
  }

  /** A field can show text its page's app never took in (seen on a React comment box after a mention was picked by
   *  script): the app then acts on its own value, so Send stays disabled and the next key may wipe the field. For a
   *  React-controlled field the two are compared, and a difference is reported instead of a plain "typed". */
  async #appMismatch(objectId, session) {
    await sleep(50);   // React re-renders a controlled field within the input event; this covers a deferred update
    const r = await this.#inPage(objectId, 'const a = appValue(this); return a === null || this.value === undefined || a === this.value ? null : [this.value, a];', [], session).catch(() => null);
    if (!r) return '';
    const end = (v) => JSON.stringify(v.length > 80 ? '…' + v.slice(-80) : v);
    const values = this.inputKind === 'secret' ? '' : `: the field shows ${end(r[0])}, the app holds ${end(r[1])}`;   // a secret is never echoed
    return `\nThe page's app does not hold what this field shows${values}. It will act on its own value (a Send button may stay disabled; the next key may reset the field).${FIX_DESYNC}`;
  }

  async press(combo) {
    this.#noDialog();
    const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
    const key = parts.pop();
    let modifiers = 0;
    for (const m of parts) { if (!MODS[m]) throw new Err('bad_key', `Unknown modifier ${m}`); modifiers |= MODS[m]; }
    return this.#act(`pressed ${combo}`, async (sent) => { sent(); await this.#key(key, modifiers); });
  }

  async #key(key, modifiers = 0) {
    let vk, code, text;
    if (KEYS[key]) [vk, code, text] = KEYS[key];
    else if (key.length === 1) { vk = key.toUpperCase().charCodeAt(0); code = /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : ''; text = key; }
    else throw new Err('bad_key', `Unknown key ${key}. Use a single character or one of: ${Object.keys(KEYS).join(', ')}`);
    const name = key === 'Space' ? ' ' : key;
    const base = { key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    const printable = text && !(modifiers & ~MODS.Shift);
    await this.#orDialog(this.#send('Input.dispatchKeyEvent', { ...base, type: printable ? 'keyDown' : 'rawKeyDown', ...(printable ? { text } : {}) }));
    await this.#orDialog(this.#send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }));
  }

  async scroll({ target, dx = 0, dy = 0 } = {}) {
    if (target) { const { objectId, session } = await this.#resolve(target); await this.#send('DOM.scrollIntoViewIfNeeded', { objectId }, undefined, session); return `scrolled ${target} into view`; }
    await this.evaluate(`window.scrollBy(${Number(dx) || 0}, ${Number(dy) || 0})`);
    return `scrolled by ${dx},${dy}`;
  }

  async upload(target, files) {
    const { objectId, session } = await this.#resolve(target);
    if (await this.#inPage(objectId, 'return this.localName === "input" && this.type === "file";', [], session)) {
      await this.#send('DOM.setFileInputFiles', { objectId, files }, undefined, session);
      return `attached ${files.length} file(s) to ${target}`;
    }
    // Not a file input: the button a page shows in its place. Many pages only take a file through the chooser their
    // own button opens (YouTube Studio's thumbnail), so the button is clicked with Chrome told to hand the chooser
    // over instead of showing it, and the files are given to the input the page opened it for.
    const sessions = new Set([this.sessionId, ...this.#oopif.values()]);
    let got; const opened = new Promise((resolve) => { got = resolve; });
    const onChooser = (p, sid) => { if (sessions.has(sid)) got({ ...p, session: sid }); };
    this.#cdp.on('Page.fileChooserOpened', onChooser);
    const timer = setTimeout(() => got(null), 3000);
    try {
      for (const s of sessions) await this.#send('Page.setInterceptFileChooserDialog', { enabled: true }, undefined, s).catch(() => {});
      if (session === this.sessionId) {
        const { x, y } = await this.#point(objectId, true);
        await this.#mouse('mouseMoved', x, y);
        await this.#mouse('mousePressed', x, y, { button: 'left', clickCount: 1 });
        await this.#mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 });
      } else { this.acted = true; await this.#inPage(objectId, 'this.click();', [], session); }
      const c = await opened;
      if (!c) throw new Err('no_file_chooser', `${target} is not a file input, and clicking it opened no file chooser within 3 s. It was clicked once; nothing was attached. Target the file input itself, or the button that opens the chooser (take a snapshot to see what the click showed).`);
      if (c.backendNodeId == null) throw new Err('no_file_chooser', `${target} opened a file picker that belongs to no file input (the page asked for it in script), which cannot be given files. Nothing was attached.`);
      if (c.mode === 'selectSingle' && files.length > 1) throw new Err('bad_args', `The file chooser ${target} opened takes one file; ${files.length} were given. Nothing was attached.`);
      await this.#send('DOM.setFileInputFiles', { files, backendNodeId: c.backendNodeId }, undefined, c.session);
      return `attached ${files.length} file(s) through the file chooser that ${target} opened`;
    } finally {
      clearTimeout(timer); this.#cdp.off('Page.fileChooserOpened', onChooser);
      if (!this.gone) for (const s of sessions) await this.#send('Page.setInterceptFileChooserDialog', { enabled: false }, undefined, s).catch(() => {});
    }
  }

  async wait({ ms, text, selector, url, gone, timeoutMs = 15000 } = {}) {
    if (ms !== undefined) { await sleep(Math.min(Number(ms) || 0, 60000)); return `waited ${ms}ms`; }
    const cond = { selector, text, url, gone };
    if (!condition(cond)) throw new Err('bad_args', 'wait needs one of: ms, text, selector, url');
    for (const deadline = Date.now() + timeoutMs; ;) {
      if (await this.met(cond)) return url ? `url ${urlVerb(url, gone)} ${JSON.stringify(url)}: ${this.url}` : `${condition(cond)} ${gone ? 'is gone' : 'is present'}`;
      if (Date.now() > deadline) {
        if (url) throw new Err('timeout', `Waited ${timeoutMs}ms until the address ${urlVerb(url, gone)} ${JSON.stringify(url)}; it is ${this.url}${gone ? '' : urlHint(this.url, url)}`);
        throw new Err('timeout', `Waited ${timeoutMs}ms for ${condition(cond)} to ${gone ? 'go away' : 'appear'}; it did not.${await this.#waitDiagnosis(selector, text)}`);
      }
      await sleep(url ? 200 : 150);
    }
  }
  /** One check of a wait condition: the selector or text is on the page, or the address contains url (or, with gone,
   *  the opposite). The address is known without asking the page, which may be mid-navigation. */
  async met({ selector, text, url, gone }) {
    this.#alive();
    if (url) { await this.refreshInfo(); return urlMatches(this.url, url) === !gone; }
    const cond = selector ? `(() => { ${IN_PAGE}
 return findAll(${JSON.stringify(selector)}).length > 0; })()`
      : `!!document.body && document.body.innerText.includes(${JSON.stringify(text)})`;
    const ok = await this.evaluate(cond).catch((e) => { if (e.code === 'dialog_open' || e.code === 'tab_gone') throw e; return false; });
    return ok === !gone;
  }

  /** What the page did contain when a wait timed out, so a stale selector reads as a stale selector, not a tool fault. */
  async #waitDiagnosis(selector, text) {
    const d = await this.evaluate(`(() => { ${IN_PAGE}
      const count = (s) => { try { return findAll(s).length; } catch { return -1; } };
      const r = { title: document.title, url: location.href, state: document.readyState, iframes: count('iframe'), elements: count('*') };
      const sel = ${JSON.stringify(selector || null)}, text = ${JSON.stringify(text || null)};
      if (sel) {
        r.matches = count(sel);
        r.inFrames = r.matches ? [] : inFrames(sel, document, '', []).slice(0, 2).map((w) => w.frame + ' >> ' + sel);
        // Each simple piece of the selector's last step, on its own: shows which part no longer exists.
        const last = sel.trim().split(/\\s+|>|\\+|~/).filter(Boolean).pop() || '';
        r.parts = (last.match(/[#.]?[A-Za-z_][\\w-]*|\\[[^\\]]+\\]/g) || []).filter((p) => p !== sel).map((p) => [p, count(p)]);
        // Custom elements are what modern sites are built from; the common ones are the likeliest correct selector.
        const tags = {};
        for (const el of document.querySelectorAll('*')) if (el.localName.includes('-')) tags[el.localName] = (tags[el.localName] || 0) + 1;
        r.custom = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 6);
      }
      if (text) {
        const body = (document.body && document.body.innerText) || '';
        r.bodyChars = body.length;
        r.ignoringCase = body.toLowerCase().includes(text.toLowerCase());
      }
      return r;
    })()`).catch(() => null);
    if (!d) return '';
    const out = [`page: ${JSON.stringify(d.title)} (${d.state}), ${d.elements} elements, ${d.iframes} iframe(s)`];
    if (selector) {
      out.push(`${selector} matches ${d.matches === -1 ? 'nothing (invalid selector)' : `${d.matches} element(s) now`}`);
      if (d.parts?.length) out.push(`its parts on their own: ${d.parts.map(([p, n]) => `${p} ${n}`).join(', ')}`);
      if (d.custom?.length) out.push(`most common custom elements: ${d.custom.map(([t, n]) => `${t} ${n}`).join(', ')}`);
      if (d.inFrames?.length) out.push(`it IS inside a frame, where a plain selector does not look: wait for selector ${d.inFrames.map((s) => JSON.stringify(s)).join(' or ')}`);
      else if (d.iframes) out.push('it is not inside any frame of this site on the page either');
    }
    if (text) out.push(d.ignoringCase ? `the text IS on the page with different capitalisation (wait is case-sensitive)` : `page text is ${d.bodyChars} chars and does not contain it, in any case`);
    return '\n' + out.map((l) => '  ' + l).join('\n');
  }

  async answerDialog(accept, promptText) {
    if (!this.dialog) throw new Err('no_dialog', 'There is no dialog open on this tab.');
    await this.#send('Page.handleJavaScriptDialog', { accept, promptText });
    this.dialog = null;
    return accept ? 'dialog accepted' : 'dialog dismissed';
  }

  // ---- internals --------------------------------------------------------------------------------------------
  #onDialog(p) {
    // alert and beforeunload carry no decision, so they never block a task; confirm/prompt wait for the agent.
    if (p.type === 'alert' || p.type === 'beforeunload') {
      this.lastAlert = p.message;
      this.#send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    } else {
      this.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt };
      for (const wake of this.#dialogWaiters) wake();
    }
  }
  /** Chrome holds back the reply to whatever opened a confirm/prompt until it is answered. Stop waiting when that
   *  happens (resolving undefined) so the agent is told about the dialog instead of timing out. */
  #orDialog(p) {
    return new Promise((resolve, reject) => {
      const wake = () => resolve(undefined);
      this.#dialogWaiters.add(wake);
      p.then(resolve, reject).finally(() => this.#dialogWaiters.delete(wake));
    });
  }
  async #after(msg) {
    await sleep(60);
    if (this.dialog) return `${msg}\nA ${this.dialog.type} dialog opened: ${JSON.stringify(this.dialog.message)}. Answer it with dialog.`;
    if (this.lastAlert !== undefined) { msg += `\n(page showed an alert: ${JSON.stringify(this.lastAlert)}; it was accepted)`; this.lastAlert = undefined; }
    return msg;
  }
  #noDialog() {
    this.#alive();
    if (this.dialog) throw new Err('dialog_open', `A ${this.dialog.type} dialog is open: ${JSON.stringify(this.dialog.message)}. Answer it with dialog first.`);
  }
  #alive() { if (this.gone) throw new Err('tab_gone', `This tab is gone (${this.gone}). Open a new tab; nothing else was touched.`); }
  // session defaults to this tab's main frame; a cross-origin iframe (OOPIF) has its own, threaded through refs.
  #send(method, params, timeoutMs, session) {
    this.#alive();
    if (EFFECT.test(method)) this.acted = true;
    return this.#cdp.send(method, params, session || this.sessionId, timeoutMs);
  }
  #mouse(type, x, y, extra = {}) { return this.#send('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
  #on(event, fn) {
    const wrapped = (params, sessionId) => { if (sessionId === this.sessionId) fn(params); };
    this.#cdp.on(event, wrapped); this.#listeners.push([event, wrapped]);
  }
  /** Resolves true when the event fires on this tab, false on timeout. Never rejects. */
  #once(event, timeoutMs) {
    return new Promise((resolve) => {
      const fn = (params, sessionId) => { if (sessionId === this.sessionId && !(params?.frame?.parentId)) done(true); };
      const done = (v) => { clearTimeout(timer); this.#cdp.off(event, fn); resolve(v); };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.#cdp.on(event, fn);
    });
  }
}
