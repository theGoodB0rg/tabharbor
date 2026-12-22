// Leases and tab ownership. A lease is a task's temporary claim, and a tab is held by at most one lease at a time.
// Every ordinary operation resolves tab names inside the caller's lease, so one task cannot reach another's tabs or
// the human's by mistake. The only way across that line is adoptTab, which is explicit, named, and refuses a tab
// another task is using unless told to steal it. Isolation here prevents collisions; it is not a prison.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Browser, IsolatedBrowser, reapIsolated, sweepStaleIsolated } from './browser.js';
import { Tab } from './tab.js';
import { Interceptor } from './intercept.js';
import { goTo } from './navigate.js';
import { endHandoff } from './handoff.js';
import { Err } from './errors.js';
import { AUDIT_FILE, HANDOVER_FILE, HOME, JOURNAL_FILE, TAGS_FILE, withDefaults } from './config.js';
import { TabTrack, activeState, isTab, ago } from './tabtrack.js';
import { Tags } from './tags.js';
import { Watcher } from './watch.js';
import { overlay, saveNote } from './overlay.js';
import { Audit } from './audit.js';
import { checkUrl, parseHeader, normalizeProxy } from './policy.js';
import { sleep } from './util.js';

export class Broker {
  leases = new Map();          // leaseId -> lease
  #owned = new Map();          // targetId -> { lease, name }
  #browsers = new Map();       // name -> Browser
  #hooked = new WeakSet();     // Cdp connections that already have listeners
  #orphans = {};               // browser name -> targetIds left behind by a previous daemon
  #isolated = null;
  #ended = new Map();          // leaseId -> { task, reason, at }: recent leases, so a late call learns why its lease is gone
  #clients = new Map();        // connId -> { token, pid }: how a client is recognised again after a handover
  #handover = null;            // leases and tabs a predecessor handed over, until restore() takes them back
  #track = new Map();          // browser name -> TabTrack: what happened to its tabs since we connected
  #timer; #reaped = Date.now();

  constructor(cfg, log = () => {}) {
    this.cfg = withDefaults(cfg); this.log = log;
    cfg = this.cfg;
    this.audit = new Audit(AUDIT_FILE);
    this.tags = new Tags(TAGS_FILE);
    for (const [name, b] of Object.entries(cfg.browsers)) this.#browsers.set(name, new Browser(name, b, cfg));
    this.#recover();
    this.#loadHandover();
    this.#timer = setInterval(() => this.#reap(), 5000);
    this.#timer.unref();
  }

  // ---- leases -----------------------------------------------------------------------------------------------
  async acquire({ task, browser, profile, ttlMinutes, ownerPid, allowedSites, rateLimitPerMin, header, proxy } = {}, connId = null) {
    if (!task || typeof task !== 'string') throw new Err('bad_args', 'acquire needs a short task name.');
    const name = browser || this.cfg.defaultBrowser;
    if (name !== 'isolated' && !this.#browsers.has(name)) {
      throw new Err('unknown_browser', `No browser "${name}". Available: ${[...this.#browsers.keys(), 'isolated'].join(', ')}`);
    }
    // A capture proxy (e.g. Caido) is only for the isolated browser: rerouting the user's own logged-in Chrome
    // through a MITM proxy would capture their personal traffic, so it is refused. Isolated uses the given proxy,
    // else the configured default. "none"/"off" disables the default for this task.
    const proxyGiven = proxy !== undefined && proxy !== null && proxy !== '';
    if (proxyGiven && name !== 'isolated') throw new Err('bad_args', 'proxy routes a task\'s traffic through a capture proxy; it is allowed only on browser "isolated", never on the user\'s real Chrome. Acquire with browser: "isolated".');
    const leaseProxy = name === 'isolated' ? normalizeProxy(proxyGiven ? proxy : this.cfg.isolated?.proxy) : null;
    // The agent may ask for a longer idle timeout, but never past the user's ceiling, and no lease outlives maxLeaseHours.
    const asked = Number(ttlMinutes) > 0 ? Number(ttlMinutes) : this.cfg.leaseTtlMinutes;
    const ttlMin = Math.min(asked, this.cfg.maxLeaseTtlMinutes);
    const lease = {
      id: randomBytes(9).toString('base64url'), task: task.slice(0, 80), browser: name, connId, ownerPid: Number(ownerPid) || null,
      client: this.#clients.get(connId)?.token ?? null, clientPid: this.#clients.get(connId)?.pid ?? null, awaitingUntil: null,
      ttlMs: ttlMin * 60000, ttlCapped: asked > ttlMin, created: Date.now(), used: Date.now(), endsAt: Date.now() + this.cfg.maxLeaseHours * 3600000,
      tabs: new Map(), current: null, seq: 0, notes: [], contextId: null, busy: 0, profile: null, profileLabel: null,
      // Optional per-task scope: confine to these hosts, cap request rate, tag every request with a header.
      allowed: Array.isArray(allowedSites) ? allowedSites.map((s) => String(s).toLowerCase()) : null,
      rate: rateLimitPerMin > 0 ? { perMin: Number(rateLimitPerMin), burst: 1, tokens: 1, last: Date.now() } : null,
      header: parseHeader(header),
      proxy: leaseProxy,       // upstream proxy for this isolated lease's browser context (null = direct)
      routes: [],              // route rules (block / stub), applied to every tab of the lease (see intercept.js)
    };
    this.leases.set(lease.id, lease);
    try {   // fail now, explicitly, rather than on the first real command
      await this.#connection(lease);
      const b = this.#browserOf(lease);
      const known = lease.browser !== 'isolated' && b.cfg.userDataDir ? b.profiles() : [];
      if (profile && !known.length) throw new Err('bad_args', 'A profile can only be chosen for a browser configured with a userDataDir.');
      // With several profiles open in one Chrome, a new tab lands in whichever profile was used last. So every
      // lease is pinned to one profile: the one asked for, else the browser's configured one, else Default.
      if (profile || known.length > 1) {
        lease.profile = profile ? b.resolveProfile(profile) : (known.find((p) => p.folder === (b.cfg.profileDirectory || 'Default')) || known[0]).folder;
        lease.profileLabel = known.find((p) => p.folder === lease.profile).name;
      }
    }
    catch (e) { this.leases.delete(lease.id); await this.#maybeStopIsolated(); throw e; }
    this.log(`acquire ${lease.id} task="${lease.task}" browser=${name}`);
    this.audit.write({ event: 'lease acquired', task: lease.task, lease: lease.id.slice(0, 4), browser: name });
    return lease;
  }

  /** @param {string[]} keep tab names to hand over to the user: left open and free, owned by nobody. A tab still
   *  handed to the user (handoff) is kept too: a task ending never closes a page under the user's hands.
   *  @returns {string[]|false} the names of the tabs left open, or false if there was no such lease. */
  async release(leaseId, reason = 'released', keep = []) {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;
    // Checked before anything is let go, so a typo in keep cannot cost the user the tab they were meant to get.
    if (keep.length) {
      if (lease.browser === 'isolated') throw new Err('bad_args', 'Tabs of an isolated lease cannot be kept: the isolated browser closes with its last lease.');
      for (const name of keep) this.tab(lease, name);
    }
    this.leases.delete(leaseId);       // first, so nothing new can start on it
    this.#ended.set(leaseId, { task: lease.task, reason, at: Date.now(), connId: lease.connId });
    if (this.#ended.size > 200) this.#ended.delete(this.#ended.keys().next().value);
    const browser = this.#browserOf(lease);
    const cdp = browser?.cdp;
    if (lease.browser !== 'isolated') keep = [...keep, ...[...lease.tabs].filter(([n, t]) => t.handoff && !keep.includes(n)).map(([n]) => n)];
    const moved = [], left = [];
    let closed = 0;
    for (const [name, tab] of lease.tabs) {
      await endHandoff(tab);
      if (keep.includes(name)) {} else if (tab.borrowed) left.push(`${name} (${tab.targetId.slice(0, 6).toLowerCase()})`); else closed++;
      if (tab.borrowed && tab.takenUrl && tab.url !== tab.takenUrl && !tab.gone) moved.push(`${name} was on ${tab.takenUrl} when you took it and is left on ${tab.url}`);
      // A kept tab is let go like a taken-over one: detached and left open, never closed or journaled for cleanup.
      if (keep.includes(name)) tab.borrowed = true;
      tab.dispose(keep.includes(name) ? 'handed to the user' : `lease ${reason}`);
      this.#owned.delete(tab.targetId);
      await this.#letGo(cdp, tab, lease.task);
      lease.tabs.delete(name);
    }
    if (lease.contextId && cdp && !cdp.closed) await cdp.send('Target.disposeBrowserContext', { browserContextId: lease.contextId }, undefined, 5000).catch(() => {});
    this.#journal();
    this.log(`release ${leaseId} task="${lease.task}" (${reason})`);
    this.audit.write({ event: 'lease ended', reason, task: lease.task, lease: lease.id.slice(0, 4), browser: lease.browser });
    await this.#maybeStopIsolated();
    return { kept: keep, moved, left, closed };
  }

  /** A client process went away: everything it was holding is reclaimed. */
  clientGone(connId) {
    this.#clients.delete(connId);
    for (const l of [...this.leases.values()]) if (l.connId === connId) this.release(l.id, 'client disconnected').catch(() => {});
  }

  /** A client introduced itself. If it held leases before a handover, they are tied to its new connection. Returns how
   *  many leases it holds. */
  hello(connId, token, pid = null) {
    this.#clients.set(connId, { token, pid });
    const mine = [...this.leases.values()].filter((l) => l.client === token);
    for (const l of mine) if (l.awaitingUntil) Object.assign(l, { connId, clientPid: pid, awaitingUntil: null });
    return mine.length;
  }

  lease(leaseId, connId) {
    if (leaseId) {
      const l = this.leases.get(leaseId);
      if (l) return l;
      const e = this.#ended.get(leaseId);
      throw new Err('no_lease', e ? `Lease for task "${e.task}" ended at ${new Date(e.at).toTimeString().slice(0, 8)}: ${e.reason}. Its tabs are closed. Acquire a new lease.`
        : `Lease ${leaseId} does not exist. Acquire a new one.`);
    }
    // Leaving the lease out is only allowed when it cannot be ambiguous.
    const mine = connId === null ? [] : [...this.leases.values()].filter((l) => l.connId === connId);
    if (mine.length === 1) return mine[0];
    if (mine.length) {
      const age = (l) => `${Math.max(1, Math.round((Date.now() - l.created) / 60000))} min`;
      throw new Err('ambiguous_lease', `This client holds ${mine.length} leases, so the call does not say which: ${mine.map((l) => `"${l.task}" ${l.id} (acquired ${age(l)} ago, ${l.tabs.size} tab(s))`).join(', ')}. `
        + 'Pass "lease" with one of these ids, and release the ones you have finished with.');
    }
    // "No lease passed" is not "no lease exists". A CLI acquire is detached (each command is a new process), so an
    // agent that forgot --lease must be told its lease is still alive, or it acquires again and leaks one per retry.
    const loose = [...this.leases.values()].filter((l) => l.connId === null);
    if (!loose.length) {
      // The lease this client held, if it ended without the client asking: said, so its end is not a mystery.
      const e = connId === null ? null : [...this.#ended.values()].findLast((x) => x.connId === connId && x.reason !== 'released');
      throw new Err('no_lease', e ? `No lease is active: yours for task "${e.task}" ended at ${new Date(e.at).toTimeString().slice(0, 8)} (${e.reason}), and the tabs it opened are closed. Call acquire again.`
        : 'No lease was passed and none is active. Call acquire first.');
    }
    throw new Err('no_lease', `No lease was passed with this call. ${loose.length} lease(s) are active but not tied to this connection `
      + `(a CLI acquire is never remembered between commands): ${loose.map((l) => `"${l.task}" (${l.id.slice(0, 4)}…)`).join(', ')}. `
      + 'If one is yours, pass its full id with --lease <id> or set TABHARBOR_LEASE. Do not acquire again.');
  }

  /** The task name of a lease that has ended, so calls made on it afterwards are still attributed in the audit log. */
  endedTask(leaseId) { return this.#ended.get(leaseId)?.task; }

  // ---- tabs -------------------------------------------------------------------------------------------------
  async openTab(lease, url) {
    if (lease.tabs.size >= this.cfg.maxTabsPerLease) throw new Err('tab_limit', `This lease already has ${lease.tabs.size} tabs (limit ${this.cfg.maxTabsPerLease}). Close one first.`);
    const cdp = await this.#connection(lease);
    const params = { url: 'about:blank', background: true };
    if (lease.contextId) params.browserContextId = lease.contextId;
    const create = async () => this.#adopt(cdp, lease, lease.profile ? await this.#openInProfile(cdp, lease, params) : (await cdp.send('Target.createTarget', params)).targetId);
    let opened;
    try { opened = await create(); }
    catch (e) {
      // A new tab that never answers its first command shares a renderer with a page that is stuck (seen after a
      // Drive upload was abandoned). #adopt has closed it; one fresh attempt usually lands in a healthy process.
      if (e.code !== 'timeout') throw e;
      this.log(`tab_open: ${e.message}; retrying once with a new tab`);
      try { opened = await create(); }
      catch (e2) {
        if (e2.code !== 'timeout') throw e2;
        throw new Err('browser_busy', `Chrome did not set up a new tab within ${Math.round((e2.ms || 30000) / 1000)}s, twice (${e2.method}). Its page processes are busy or hung.${this.#stuckNote(lease)} Wait a minute and retry, or ask the user to close unresponsive tabs.`);
      }
    }
    const { name, tab } = opened;
    lease.current = name;
    let text = 'about:blank';
    if (url) {
      try { text = await tab.run(async () => goTo(tab, url, this.cfg, lease)); }
      catch (e) { if (e.code === 'not_shown' || e.code === 'navigation_blocked') e.message = `opened ${name}, but ${e.message}`; throw e; }
    }
    return { name, text };
  }

  /** Open a tab in one specific profile of a Chrome that has several open.
   *  Fast path: a normal background tab, kept only if it landed in the right profile (it lands in whichever
   *  profile was used last). Otherwise Chrome's own launcher opens a uniquely marked page in the wanted profile and
   *  exactly that tab is claimed. Nothing else is touched; if the tab never appears, that is an error. */
  #expected = new Map();     // marker -> resolve(targetInfo)
  async #openInProfile(cdp, lease, params) {
    const b = this.#browserOf(lease);
    const { targetId } = await cdp.send('Target.createTarget', params);
    if (await b.profileOfTarget(cdp, targetId).catch(() => null) === lease.profile) return targetId;
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    const marker = `tabharbor-${randomBytes(8).toString('hex')}`;
    const seen = new Promise((resolve) => this.#expected.set(marker, resolve));
    try {
      b.openInProfile(lease.profile, `data:text/html,${marker}`);
      const info = await Promise.race([seen, new Promise((r) => setTimeout(r, 20000))]);
      if (!info) throw new Err('profile_unavailable', `Chrome did not open a tab in profile "${lease.profileLabel}" within 20s.`);
      b.contextMap(cdp).set(info.browserContextId, lease.profile);
      return info.targetId;
    } finally { this.#expected.delete(marker); }
  }
  #claimMarked(t) {
    if (t.type !== 'page' || !t.url.startsWith('data:text/html,tabharbor-')) return false;
    const marker = t.url.slice('data:text/html,'.length), resolve = this.#expected.get(marker);
    if (resolve) { this.#expected.delete(marker); resolve(t); }
    return !!resolve;
  }

  /** @param {boolean} borrowed true for a tab the lease did not create (the human's): it is handed back, never closed. */
  async #adopt(cdp, lease, targetId, borrowed = false, name = `t${++lease.seq}`) {
    this.#owned.set(targetId, { lease, name, borrowed });      // recorded before anything else so it can always be cleaned up
    this.#journal();
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const tab = new Tab(cdp, targetId, sessionId);
      tab.borrowed = borrowed;
      tab.onNote = (text) => lease.notes.push(`${name}: ${text}`);
      tab.loadWaitMs = this.cfg.loadWaitSeconds * 1000;
      tab.isolated = lease.browser === 'isolated';
      tab.maxDownloadBytes = this.cfg.maxDownloadMB * 1048576;
      tab.extensions = this.#browserOf(lease).extensions?.(lease.profile) ?? null;
      await tab.init();
      // Not best-effort: a task that must tag its traffic does not get a tab that would send it untagged.
      await Interceptor.of(tab, lease).apply();   // header, route rules, and files arriving in the tab
      if (!this.leases.has(lease.id)) throw new Err('no_lease', 'The lease was released while the tab was opening.');
      lease.tabs.set(name, tab);
      return { name, tab };
    } catch (e) {
      this.#owned.delete(targetId); this.#journal();
      if (!borrowed) cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      throw e;
    }
  }

  /** Give a tab up: close it if this lease created it, otherwise detach and leave it open for its human. A tab that
   *  does not close (its page is hung) is remembered and retried, never silently left behind. */
  async #letGo(cdp, tab, task) {
    if (!cdp || cdp.closed) return;
    if (tab.borrowed) return void await cdp.send('Target.detachFromTarget', { sessionId: tab.sessionId }, undefined, 5000).catch(() => {});
    await cdp.send('Target.closeTarget', { targetId: tab.targetId }, undefined, 5000).catch(() => {});
    // Checked in the background so a release stays fast.
    this.#stillOpen(cdp, tab.targetId).then((open) => {
      if (!open) return;
      this.#stuck.set(tab.targetId, { task, url: tab.url, at: Date.now(), cdp });
      this.log(`tab ${tab.targetId} of task "${task}" did not close (${tab.url}); will retry`);
    });
  }
  #retrying = false;
  #stuck = new Map();   // targetId -> { task, url, at, cdp }: tabs that did not close when their lease let them go
  async #stillOpen(cdp, targetId) {
    await sleep(300);
    return cdp.send('Target.getTargetInfo', { targetId }, undefined, 3000).then(() => true, (e) => e.code === 'timeout');
  }
  async #retryStuck() {
    for (const [id, s] of this.#stuck) {
      if (s.cdp.closed) { this.#stuck.delete(id); continue; }
      await s.cdp.send('Target.closeTarget', { targetId: id }, undefined, 5000).catch(() => {});
      if (!await this.#stillOpen(s.cdp, id)) { this.#stuck.delete(id); this.log(`stuck tab ${id} of task "${s.task}" is closed now`); }
    }
  }
  #stuckNote() {
    if (!this.#stuck.size) return '';
    const t = (x) => new Date(x.at).toTimeString().slice(0, 5);
    return ` A tab released earlier did not close and is likely what is hung: ${[...this.#stuck.values()].map((x) => `"${x.task}" at ${t(x)} (${x.url.slice(0, 80)})`).join(', ')}; it is being retried.`;
  }

  async closeTab(lease, name) {
    const tab = this.tab(lease, name);
    const key = [...lease.tabs].find(([, t]) => t === tab)[0];
    tab.dispose('closed by its task');
    lease.tabs.delete(key); this.#owned.delete(tab.targetId); this.#journal();
    if (lease.current === key) lease.current = [...lease.tabs.keys()].pop() || null;
    await this.#letGo(this.#browserOf(lease)?.cdp, tab, lease.task);
    return tab.borrowed ? `${key} handed back (left open, it was not opened by this task)` : `closed ${key}`;
  }

  // ---- deliberate exceptions to isolation: seeing and taking over existing tabs ------------------------------
  /** Every normal tab in this lease's browser, with who holds it and its tags. Read-only; it grants no control. */
  async browserTabs(lease) {
    if (lease.browser === 'isolated') throw new Err('bad_args', 'An isolated lease has no shared browser tabs to look at.');
    const cdp = await this.#connection(lease);
    const pages = (await cdp.send('Target.getTargets')).targetInfos.filter(isTab);
    const profileOf = await this.#browserOf(lease).profileNamer(cdp, pages.map((t) => t.browserContextId));
    return pages.map((t) => {
      const own = this.#owned.get(t.targetId);
      return { id: t.targetId.slice(0, 6).toLowerCase(), targetId: t.targetId, title: t.title, url: t.url, profile: profileOf(t.browserContextId), tags: this.tags.of(t.targetId),
        holder: !own ? (this.#stuck.has(t.targetId) ? `stuck (task "${this.#stuck.get(t.targetId).task}" released it; it did not close)` : null) : own.lease === lease ? `you (${own.name})` : `task "${own.lease.task}"`, mine: own?.lease === lease, own };
    });
  }

  /** tabs_all: every tab grouped by window, which one each window is showing and which one the user is in, when each
   *  was opened or last navigated, and (changes) what changed since this lease's previous tabs_all. */
  async tabsAll(lease, { changes = false } = {}) {
    const all = await this.browserTabs(lease);
    const cdp = await this.#connection(lease), track = this.#track.get(lease.browser);
    const state = await activeState(cdp, track, all, new Set(this.#owned.keys()));
    const since = new Date(track.since).toTimeString().slice(0, 5);
    const line = (t) => {
      const st = state.get(t.targetId), s = track.tabs.get(t.targetId);
      const mark = st.focused ? '*' : st.visible ? '>' : st.visible === null ? '?' : ' ';
      const when = s?.navAt ? `navigated ${ago(s.navAt)} from ${s.from.slice(0, 100)}` : s?.openedAt ? `opened ${ago(s.openedAt)}` : '';
      return `${mark} ${t.id}  ${(t.holder || 'free').padEnd(10)}  ${(t.profile || '-').padEnd(8)}  ${t.title.slice(0, 80)}  ${t.url}${t.tags.length ? `  [tag: ${t.tags.join(', ')}]` : ''}${when ? `  (${when})` : ''}`;
    };
    const windows = new Map();
    for (const t of all) { const w = state.get(t.targetId).windowId ?? '?'; if (!windows.has(w)) windows.set(w, []); windows.get(w).push(t); }
    const out = [...windows].map(([w, tabs]) => `Window ${w}${tabs.some((t) => state.get(t.targetId).minimized) ? ' (minimized)' : ''}:\n${tabs.map(line).join('\n')}`);
    const focused = all.find((t) => state.get(t.targetId).focused);
    const last = !focused && all.filter((t) => track.tabs.get(t.targetId)?.focusAt).sort((a, b) => track.tabs.get(b.targetId).focusAt - track.tabs.get(a.targetId).focusAt)[0];
    out.unshift(focused ? `The user is in tab ${focused.id} now: ${focused.title.slice(0, 80)}  ${focused.url}`
      : `No tab has keyboard focus: Chrome is not the window the user is in right now.${last ? ` The last tab seen focused was ${last.id} (${ago(track.tabs.get(last.targetId).focusAt)}).` : ''} The tab each window shows is marked >.`);
    out.push(`Marks: * the user is in it now, > the tab its window shows, ? cannot be read because a task holds it (holding keeps a tab rendering), blank: a background tab. Tabs are listed by window, not in tab-strip order (Chrome does not expose that order). Times are from ${since}, when Tabharbor connected to this browser.`);
    const tagged = this.tags.list().filter((l) => / CLOSED /.test(l));
    if (tagged.length) out.push(`Closed tagged tabs:\n${tagged.join('\n')}`);
    if (changes) {
      const { events, cursor, lost } = track.changes(lease.tabsCursor || 0);
      const what = (e) => e.kind === 'navigated' ? `${e.from.slice(0, 100)} -> ${e.url}` : `${e.title ? `${e.title.slice(0, 60)}  ` : ''}${e.url}`;
      out.push(`Changes since ${lease.tabsCursor ? 'your previous tabs_all' : `${since} (your first tabs_all)`}${lost ? ' (older ones were dropped)' : ''}:\n${events.map((e) => `  ${ago(e.at).padEnd(8)} ${e.kind.padEnd(9)} ${e.targetId.slice(0, 6).toLowerCase()}  ${what(e)}`).join('\n') || '  none'}`);
      lease.tabsCursor = cursor;
    } else lease.tabsCursor = track.changes(0).cursor;
    return out.join('\n\n');
  }

  /** One open tab of this lease's browser by tag, id, or a unique part of its URL or title. */
  async #findTab(lease, match) {
    const all = await this.browserTabs(lease);
    const tag = this.tags.resolve(match, lease.browser);
    const m = String(match).toLowerCase();
    let hits = tag ? all.filter((t) => t.targetId === tag.targetId) : all.filter((t) => t.id === m || t.targetId.toLowerCase() === m);
    if (!hits.length && !tag) hits = all.filter((t) => t.url.toLowerCase().includes(m) || t.title.toLowerCase().includes(m));
    if (!hits.length) throw new Err('not_found', `No open tab matches "${match}". Use tabs_all to see what is open.`);
    if (hits.length > 1) throw new Err('ambiguous', `"${match}" matches ${hits.length} tabs; use the id instead:\n${hits.map((t) => `  ${t.id}  ${t.title}  ${t.url}`).join('\n')}`);
    return hits[0];
  }

  /** Take over an already-open tab. Free tabs can be taken; a tab another task holds needs steal:true. */
  async adoptTab(lease, match, steal = false) {
    if (this.cfg.allowTakeover === false) throw new Err('takeover_disabled', 'Taking over existing tabs is turned off in the configuration on this machine.');
    const hit = await this.#findTab(lease, match);
    checkUrl(this.cfg, hit.url, 'take over');
    if (hit.mine) throw new Err('bad_args', `That tab is already yours (${hit.own.name}).`);
    let borrowed = true;
    if (hit.own) {
      if (!steal) throw new Err('tab_held', `That tab is being used by ${hit.holder}. Taking it would interrupt that task. If the user really wants this, repeat with steal:true.`);
      const { lease: other, name } = hit.own, tab = other.tabs.get(name);
      borrowed = hit.own.borrowed;
      this.#owned.delete(hit.targetId);
      tab?.dispose(`taken over by task "${lease.task}"`);
      other.tabs.delete(name); (other.gone ||= {})[name] = `taken over by task "${lease.task}"`;
      if (other.current === name) other.current = null;
      other.notes.push(`Tab ${name} was taken over by task "${lease.task}".`);
      if (tab) await this.#browserOf(other)?.cdp?.send('Target.detachFromTarget', { sessionId: tab.sessionId }).catch(() => {});
    }
    const { name, tab } = await this.#adopt(await this.#connection(lease), lease, hit.targetId, borrowed);
    lease.current = name;
    await tab.refreshInfo();
    if (borrowed) tab.takenUrl = tab.url;
    return `took over ${name}: ${tab.title}\n${tab.url}${borrowed ? '\nThis tab was already open, so it will be left open (not closed) when you release.' : ''}`;
  }

  /** Put a named tag on a tab (one of this lease's, or any open tab by id, tag, URL or title), or take one off. */
  async tagTab(lease, tag, which, remove = false) {
    if (remove) { this.tags.remove(tag); return `removed tag "${tag}"`; }
    if (lease.browser === 'isolated') throw new Err('bad_args', 'Tabs of the isolated browser cannot be tagged: they close with the lease.');
    const own = !which || lease.tabs.has(which) ? this.tab(lease, which) : null;
    const t = own ? { targetId: own.targetId, url: own.url, title: own.title } : await this.#findTab(lease, which);
    const was = this.tags.set(tag, lease.browser, t, lease.task);
    return `tagged ${t.targetId.slice(0, 6).toLowerCase()} "${tag}"${was}: ${t.title ? `${t.title.slice(0, 80)}  ` : ''}${t.url}\nThe tag stays on this tab through navigation, moves and other leases; use it as the tab in tab_take, or in any tool once you hold the tab.`;
  }

  // ---- shared awareness -------------------------------------------------------------------------------------
  #events = [];
  record(lease, text) {
    this.#events.push({ at: Date.now(), lease: lease.id, task: lease.task, text });
    if (this.#events.length > 300) this.#events.shift();
  }

  /** Who else is working in the browser right now and what they recently did. */
  activity(viewer, limit = 25) {
    const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`; };
    const who = (id, task) => (viewer && id === viewer.id ? `you ("${task}")` : `"${task}"`);
    const tasks = [...this.leases.values()].map((l) => `${who(l.id, l.task)} on ${l.browser}${l.profileLabel ? ` / ${l.profileLabel}` : ''}, last active ${ago(l.used)}`
      + ([...l.tabs].map(([n, t]) => `\n    ${n}${t.borrowed ? ' (taken over)' : ''}  ${t.title || ''}  ${t.url}`).join('') || '\n    no tabs'));
    const events = this.#events.slice(-Math.min(Number(limit) || 25, 300)).map((e) => `  ${ago(e.at).padEnd(8)} ${who(e.lease, e.task)}: ${e.text}`);
    return `Active tasks (${tasks.length}):\n${tasks.map((t) => '  ' + t).join('\n') || '  none'}\n\nRecent actions:\n${events.join('\n') || '  none'}`;
  }

  /** Other tasks currently on the same site as this tab; reported once per site so agents can avoid stepping on each other. */
  sameSite(lease, tab) {
    let host; try { host = new URL(tab.url).host; } catch { return null; }
    if (!host || (lease.warned ||= new Set()).has(host)) return null;
    const others = [...this.leases.values()].filter((l) => l !== lease && [...l.tabs.values()].some((t) => { try { return new URL(t.url).host === host; } catch { return false; } }));
    if (!others.length) return null;
    lease.warned.add(host);
    return `${others.map((l) => `task "${l.task}"`).join(', ')} ${others.length > 1 ? 'are' : 'is'} also working on ${host} in this browser. You share the same login there, so check activity before changing anything they might depend on.`;
  }

  /** The named tab of this lease, or its current one. A missing tab is an error, never a substitute. */
  tab(lease, name) {
    const key = name || lease.current;
    if (!key) throw new Err('no_tab', 'This lease has no open tab. Use tab_open first.');
    let tab = lease.tabs.get(key);
    const tag = !tab && name && this.tags.resolve(name, lease.browser);
    if (tag) {
      tab = [...lease.tabs.values()].find((t) => t.targetId === tag.targetId);
      if (!tab) throw new Err('not_yours', `The tab tagged "${name}" is open but not held by this lease${this.#owned.get(tag.targetId) ? ` (task "${this.#owned.get(tag.targetId).lease.task}" holds it)` : ''}. Take it with tab_take "${name}" first.`);
    }
    if (!tab) throw new Err('tab_gone', `Tab ${key} is not open in this lease${lease.gone?.[key] ? ` (${lease.gone[key]})` : ''}. Open tabs: ${[...lease.tabs.keys()].join(', ') || 'none'}.`);
    return tab;
  }

  touch(lease) { lease.used = Date.now(); }
  takeNotes(lease) { const n = [...new Set(lease.notes)]; lease.notes = []; return n; }

  // ---- browser connections ----------------------------------------------------------------------------------
  #browserOf(lease) { return lease.browser === 'isolated' ? this.#isolated : this.#browsers.get(lease.browser); }

  async #connection(lease) {
    let browser = this.#browserOf(lease);
    // The isolated browser is launched proxy-capable (it ignores cert errors so a capture proxy's MITM CA is
    // accepted) when a default proxy is configured or the lease that first needs it asks for one.
    if (lease.browser === 'isolated' && !browser) { browser = this.#isolated = new IsolatedBrowser(this.cfg, !!(lease.proxy || this.cfg.isolated?.proxy)); this.#journal(); }
    const cdp = await browser.ensure();
    if (!this.#hooked.has(cdp)) {
      this.#hooked.add(cdp); this.#hook(browser, cdp);
      if (!browser.isolated) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        this.#track.set(browser.name, new TabTrack(targetInfos));
        this.tags.reconcile(browser.name, targetInfos);
      }
      await this.#sweepOrphans(browser, cdp);
    }
    if (lease.browser === 'isolated' && !lease.contextId) {
      const ctx = { disposeOnDetach: true };
      if (lease.proxy) {   // per-context: this lease's traffic goes through the proxy; others don't
        ctx.proxyServer = lease.proxy;
        if (this.cfg.isolated?.proxyBypassList) ctx.proxyBypassList = this.cfg.isolated.proxyBypassList;
      }
      lease.contextId = (await cdp.send('Target.createBrowserContext', ctx)).browserContextId;
    }
    return cdp;
  }

  #hook(browser, cdp) {
    const lost = (targetId, reason) => {
      const own = this.#owned.get(targetId);
      if (!own) return;
      this.#owned.delete(targetId);
      const tab = own.lease.tabs.get(own.name);
      tab?.dispose(reason);
      own.lease.tabs.delete(own.name);
      (own.lease.gone ||= {})[own.name] = reason;
      if (own.lease.current === own.name) own.lease.current = null;   // deliberately not re-pointed at another tab
      own.lease.notes.push(`Tab ${own.name} is gone: ${reason}.`);
      this.#journal();
    };
    const CLOSED = 'it was closed (by the page itself, e.g. a sign-in popup finishing, or outside this task)';
    const track = () => (browser.isolated ? null : this.#track.get(browser.name));
    cdp.on('Target.targetDestroyed', ({ targetId }) => { track()?.destroyed(targetId); if (!browser.isolated) this.tags.closed(browser.name, targetId); lost(targetId, CLOSED); });
    cdp.on('Target.targetCrashed', ({ targetId }) => lost(targetId, 'the page crashed'));
    // Chrome detaches a session just before it destroys a closing tab, so detaching usually means it closed.
    cdp.on('Target.detachedFromTarget', ({ sessionId, targetId }) => {
      for (const [id, own] of this.#owned) if (own.lease.tabs.get(own.name)?.sessionId === sessionId) {
        const exists = cdp.send('Target.getTargetInfo', { targetId: targetId || id }, undefined, 3000).then(() => true, () => false);
        return exists.then((alive) => lost(id, alive ? 'the browser detached it' : CLOSED));
      }
    });
    cdp.on('Target.targetInfoChanged', ({ targetInfo: t }) => {
      if (this.#claimMarked(t)) return;
      if (!browser.isolated && t.type === 'page') { track()?.changed(t); if (isTab(t)) this.tags.changed(browser.name, t); }
      const own = this.#owned.get(t.targetId); const tab = own?.lease.tabs.get(own.name);
      if (tab) { tab.url = t.url; tab.title = t.title; }
    });
    // A tab opened by a page (popup, target=_blank) belongs to the lease that owns the page that opened it.
    cdp.on('Target.targetCreated', ({ targetInfo: t }) => {
      if (this.#claimMarked(t)) return;
      track()?.created(t);
      if (t.type !== 'page' || this.#owned.has(t.targetId)) return;
      const opener = t.openerId && this.#owned.get(t.openerId);
      if (!opener || !this.leases.has(opener.lease.id)) return;
      this.#adopt(cdp, opener.lease, t.targetId)
        .then(({ name }) => opener.lease.notes.push(`The page in ${opener.name} opened a new tab: ${name}${t.url ? ` (${t.url})` : ''}. Select it with tab_select to use it.`))
        .catch((e) => this.log(`adopt popup failed: ${e.message}`));
    });
    cdp.on('close', () => {
      this.log(`browser "${browser.name}" disconnected`);
      for (const [targetId, own] of [...this.#owned]) if (this.#browserOf(own.lease) === browser) lost(targetId, 'the browser was closed or disconnected');
      for (const l of this.leases.values()) if (this.#browserOf(l) === browser) l.contextId = null;
      browser.cdp = null;
    });
  }

  // ---- cleanup that does not depend on agents behaving ------------------------------------------------------
  #reap() {
    const now = Date.now();
    // The reaper runs every 5 s. A much longer gap means this process did not run at all (the PC slept, or was
    // frozen): no agent could have called in that time, so it is not counted as idleness. Without this, waking the
    // PC ended every lease that had been in use when it went to sleep.
    const asleep = now - this.#reaped - 5000;
    this.#reaped = now;
    if (asleep > 30000) for (const l of this.leases.values()) { l.used += asleep; if (l.awaitingUntil) l.awaitingUntil += asleep; }
    if (this.#stuck.size && !this.#retrying) { this.#retrying = true; this.#retryStuck().finally(() => { this.#retrying = false; }); }
    for (const l of [...this.leases.values()]) {
      // Waiting for the user is not idleness, up to handoffMaxMinutes: past that the agent is presumed gone.
      if (l.busy || [...l.tabs.values()].some((t) => t.handoff && now - t.handoff.started < this.cfg.handoffMaxMinutes * 60000)) { l.used = now; continue; }
      // An idle agent's helper may be one that only comes back with its next call: while it runs, its lease is its own.
      if (l.awaitingUntil && now > l.awaitingUntil && !(l.clientPid && pidAlive(l.clientPid))) this.release(l.id, 'its agent did not reconnect after Tabharbor restarted').catch(() => {});
      else if (now - l.used > l.ttlMs) this.release(l.id, `expired after ${Math.round(l.ttlMs / 60000)} min idle`).catch(() => {});
      else if (now > l.endsAt) this.release(l.id, `reached the maximum lease length of ${this.cfg.maxLeaseHours} h`).catch(() => {});
      else if (l.ownerPid && !pidAlive(l.ownerPid)) this.release(l.id, `owner process ${l.ownerPid} exited`).catch(() => {});
    }
    // Optionally let go of a shared browser nobody is using, so no debugging connection stays open in between tasks.
    if (!(this.cfg.disconnectIdleMinutes > 0)) return;
    const inUse = new Set([...this.leases.values()].map((l) => l.browser));
    for (const b of this.#browsers.values()) {
      if (inUse.has(b.name) || !b.cdp) { b.idleSince = null; continue; }
      b.idleSince ??= now;
      if (now - b.idleSince > this.cfg.disconnectIdleMinutes * 60000) { this.log(`disconnecting idle browser "${b.name}"`); b.disconnect(); b.idleSince = null; }
    }
  }

  /** Tabs and isolated browsers a previous daemon was holding when it died are written down; finish the job. */
  #recover() {
    sweepStaleIsolated();
    let j; try { j = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8')); } catch { return; }
    this.#orphans = j.tabs || {};
    for (const dir of j.isolatedDirs || []) reapIsolated(dir).catch(() => {});
    const n = Object.values(this.#orphans).flat().length;
    if (n) this.log(`recovered journal: ${n} orphan tab(s) will be closed when their browser is next connected`);
  }

  async #sweepOrphans(browser, cdp) {
    const ids = this.#orphans[browser.name];
    if (!ids?.length) return;
    delete this.#orphans[browser.name];
    const { targetInfos } = await cdp.send('Target.getTargets');
    const live = new Set(targetInfos.map((t) => t.targetId));
    for (const id of ids) if (live.has(id) && !this.#owned.has(id)) { await cdp.send('Target.closeTarget', { targetId: id }).catch(() => {}); this.log(`closed orphan tab ${id} in ${browser.name}`); }
    this.#journal();
  }

  #journal() {
    const tabs = structuredClone(this.#orphans);
    // Borrowed tabs are the human's: they are never written down as something to close after a crash.
    for (const [targetId, own] of this.#owned) if (own.lease.browser !== 'isolated' && !own.borrowed) (tabs[own.lease.browser] ||= []).push(targetId);
    const data = { tabs, isolatedDirs: this.#isolated ? [this.#isolated.cfg.userDataDir] : [] };
    try {
      fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
      fs.writeFileSync(JOURNAL_FILE + '.tmp', JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(JOURNAL_FILE + '.tmp', JOURNAL_FILE);
    } catch (e) { this.log(`journal write failed: ${e.message}`); }
  }

  async #maybeStopIsolated() {
    if (!this.#isolated || [...this.leases.values()].some((l) => l.browser === 'isolated')) return;
    const iso = this.#isolated; this.#isolated = null;
    await iso.destroy();
    this.#journal();
  }

  // ---- handing over to a successor (upgrade.js) -------------------------------------------------------------
  /** Why a restart now would cost a task something, or null. Leases and tabs carry over; these do not: the isolated
   *  browser (it closes with this process), a recording, a tab with the user, and settings in a tab's session. */
  quiet() {
    for (const l of this.leases.values()) {
      if (l.browser === 'isolated') return `task "${l.task}" uses the isolated browser, which closes with the daemon`;
      for (const [n, t] of l.tabs) {
        if (t.recorder) return `task "${l.task}" is recording ${n}`;
        if (t.handoff) return `task "${l.task}" has handed ${n} to the user`;
        if (t.pinned.size) return `task "${l.task}" has set ${[...t.pinned].join(', ')} on ${n}, which a restart would undo`;
      }
    }
    return null;
  }

  /** Calls that wait (watch) are answered "retry", so the client repeats them on the successor. */
  interrupt() { for (const l of this.leases.values()) for (const t of l.tabs.values()) t.watcher?.interrupt(); }

  /** Everything a successor needs to carry every lease on. Forced, the isolated leases end here (they cannot move). */
  async handoverState(force) {
    if (force) {
      for (const l of [...this.leases.values()]) {
        if (l.browser === 'isolated') { await this.release(l.id, 'Tabharbor restarted (forced) and the isolated browser closes with it'); continue; }
        for (const [n, t] of l.tabs) if (t.handoff) { await endHandoff(t); l.notes.push(`Tabharbor restarted (forced), so the handoff of ${n} to the user ended. Hand it over again if it is still needed.`); }
      }
    }
    const KEEP = ['id', 'task', 'browser', 'ownerPid', 'client', 'clientPid', 'ttlMs', 'ttlCapped', 'created', 'used', 'endsAt', 'current', 'seq', 'notes', 'profile', 'profileLabel', 'allowed', 'rate', 'header', 'proxy', 'routes', 'gone'];
    return {
      at: Date.now(),
      // Reconnected at once, even with no lease on them, so the keeper's connection is taken up before it lapses.
      browsers: [...this.#browsers.values()].filter((b) => b.cdp && !b.cdp.closed).map((b) => b.name),
      leases: [...this.leases.values()].map((l) => ({
        ...Object.fromEntries(KEEP.map((k) => [k, l[k]])), bound: l.connId !== null || !!l.awaitingUntil, warned: [...(l.warned || [])],
        tabs: [...l.tabs].map(([name, t]) => ({ name, targetId: t.targetId, borrowed: !!t.borrowed, pinned: [...t.pinned], watch: t.watcher?.save() ?? null, note: saveNote(t) })),
      })),
    };
  }

  /** Let go of every tab without closing it, and of the browsers, so a successor can attach to the same tabs. */
  async detachAll() {
    clearInterval(this.#timer);
    for (const l of this.leases.values()) {
      const cdp = this.#browserOf(l)?.cdp;
      for (const t of l.tabs.values()) {
        t.dispose('Tabharbor is restarting');
        await cdp?.send('Target.detachFromTarget', { sessionId: t.sessionId }, undefined, 3000).catch(() => {});
      }
    }
    for (const b of this.#browsers.values()) b.disconnect(true);   // the keeper holds it for the successor
  }

  /** Read a predecessor's handover. Its tabs are not orphans: they are taken back by restore(), not closed. */
  #loadHandover() {
    try { this.#handover = JSON.parse(fs.readFileSync(HANDOVER_FILE, 'utf8')); } catch { return; }
    fs.rmSync(HANDOVER_FILE, { force: true });
    const ids = new Set(this.#handover.leases.flatMap((l) => l.tabs.map((t) => t.targetId)));
    for (const b of Object.keys(this.#orphans)) this.#orphans[b] = this.#orphans[b].filter((id) => !ids.has(id));
  }

  /** Take back the leases and tabs a predecessor handed over, under the same lease ids and tab names. A lease that
   *  was tied to a client waits a minute for that client to reconnect (hello), else it is released. Never rejects. */
  async restore() {
    const h = this.#handover;
    if (!h) return;
    this.#handover = null;
    for (const name of h.browsers || []) {
      if (this.#browsers.has(name)) await this.#connection({ browser: name }).catch((e) => this.log(`reconnecting browser "${name}" failed: ${e.message}`));
    }
    for (const s of h.leases) {
      const lease = { ...s, connId: null, awaitingUntil: s.bound && s.client ? Date.now() + 60000 : null, tabs: new Map(), warned: new Set(s.warned), busy: 0, contextId: null };
      delete lease.bound;   // a lease of a client too old to send a token is not waited for: it lives on its ttl
      this.leases.set(lease.id, lease);
      try {
        const cdp = await this.#connection(lease);
        const live = new Set((await cdp.send('Target.getTargets')).targetInfos.map((t) => t.targetId));
        for (const t of s.tabs) {
          if (!live.has(t.targetId)) { (lease.gone ||= {})[t.name] = 'it was closed while Tabharbor restarted'; lease.notes.push(`Tab ${t.name} is gone: it was closed while Tabharbor restarted.`); continue; }
          const { tab } = await this.#adopt(cdp, lease, t.targetId, t.borrowed, t.name);
          if (t.pinned.length) lease.notes.push(`Tab ${t.name}: Tabharbor was restarted by force, so ${t.pinned.join(', ')} settings on it were reset. Set them again if you still need them.`);
          if (t.watch) Watcher.restore(tab, t.watch, this.cfg);
          if (t.note) await overlay(tab, t.note, this.cfg).catch(() => {});
        }
        if (lease.current && !lease.tabs.has(lease.current)) lease.current = null;
        lease.notes.push('Tabharbor restarted to load new code. This lease and its tabs carried over; console and network logs start afresh.');
        this.log(`restored lease ${lease.id} task="${lease.task}" with ${lease.tabs.size} tab(s) from the previous daemon`);
      } catch (e) {
        this.log(`restoring lease ${lease.id} failed: ${e.message}`);
        lease.notes.push(`Tabharbor restarted and could not take back this lease's tabs (${e.message}).`);
      }
    }
    this.#journal();
  }

  // ---- introspection and shutdown ---------------------------------------------------------------------------
  status() {
    const now = Date.now();
    return {
      browsers: [...this.#browsers.values(), ...(this.#isolated ? [this.#isolated] : [])].map((b) => b.state()),
      leases: [...this.leases.values()].map((l) => ({
        id: l.id.slice(0, 4) + '…', task: l.task, browser: l.browser + (l.profileLabel ? ` / ${l.profileLabel}` : ''), tabs: [...l.tabs].map(([name, t]) => ({ name, url: t.url })),
        ageSeconds: Math.round((now - l.created) / 1000), idleSeconds: Math.round((now - l.used) / 1000),
        expiresInSeconds: Math.round(Math.min(l.ttlMs - (now - l.used), l.endsAt - now) / 1000), bound: l.connId !== null ? 'client' : l.ownerPid ? `pid ${l.ownerPid}` : 'ttl only',
      })),
    };
  }

  /** Human override: reclaim leases by id prefix or task name. */
  async evict(match) {
    const hit = [...this.leases.values()].filter((l) => l.id.startsWith(match.replace(/…$/, '')) || l.task === match);
    for (const l of hit) await this.release(l.id, 'evicted by user');
    return hit.length;
  }

  async shutdown() {
    clearInterval(this.#timer);
    for (const id of [...this.leases.keys()]) await this.release(id, 'daemon stopping');
    for (const b of this.#browsers.values()) b.disconnect();   // the user's browser itself is left running
  }
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
