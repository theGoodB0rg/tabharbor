// What has happened to a browser's tabs, so an agent can answer "the tab I'm on" or "the tab I just opened" for
// certain instead of guessing. Fed by the target events of the broker's connection: when each tab was opened,
// navigated and closed, plus a bounded change log that tabs_all can return since the caller's last look. Which tab
// is showing in each window is read on demand (see activeState); there is no event for a tab being switched to.

// Tabharbor's own short-lived chrome://version tab (it tells which profile new tabs land in) is not the user's.
export const PROBE_URL = 'chrome://version/?tabharbor';
export const isTab = (t) => !t.url.startsWith(PROBE_URL) && t.type === 'page' && /^(https?|file|about|chrome|chrome-extension):/.test(t.url);
const MAX_LOG = 500;

export class TabTrack {
  tabs = new Map();      // targetId -> { url, title, openedAt (null: open before we connected), navAt, from, activeAt, focusAt }
  #log = [];             // { seq, at, kind: opened|navigated|closed, targetId, url, title, from }
  #seq = 0;
  constructor(targetInfos) {
    this.since = Date.now();
    for (const t of targetInfos.filter(isTab)) this.tabs.set(t.targetId, { url: t.url, title: t.title, openedAt: null, navAt: null });
  }

  #add(kind, targetId, extra) {
    this.#log.push({ seq: ++this.#seq, at: Date.now(), kind, targetId, ...extra });
    if (this.#log.length > MAX_LOG) this.#log.shift();
  }
  created(t) {
    if (!isTab(t) || this.tabs.has(t.targetId)) return;
    this.tabs.set(t.targetId, { url: t.url, title: t.title, openedAt: Date.now(), navAt: null });
    this.#add('opened', t.targetId, { url: t.url, title: t.title });
  }
  changed(t) {
    if (t.url.startsWith(PROBE_URL)) return this.#forget(t.targetId);
    const s = this.tabs.get(t.targetId);
    if (!s) return this.created(t);
    s.title = t.title;
    if (t.url === s.url) return;
    // A tab's first real URL after about:blank is part of opening it, not a navigation away from something.
    if (s.url !== 'about:blank') { s.from = s.url; s.navAt = Date.now(); this.#add('navigated', t.targetId, { url: t.url, from: s.url }); }
    else { const opened = this.#log.findLast((e) => e.targetId === t.targetId && e.kind === 'opened'); if (opened) opened.url = t.url; }
    s.url = t.url;
  }
  #forget(targetId) { this.tabs.delete(targetId); this.#log = this.#log.filter((e) => e.targetId !== targetId); }
  destroyed(targetId) {
    const s = this.tabs.get(targetId);
    if (!s) return;
    this.tabs.delete(targetId);
    this.#add('closed', targetId, { url: s.url, title: s.title });
  }

  /** Changes after `cursor` (a seq from an earlier call; 0 = everything remembered), and the cursor for next time. */
  changes(cursor = 0) {
    const lost = this.#log.length && this.#log[0].seq > cursor + 1 && cursor > 0;
    return { events: this.#log.filter((e) => e.seq > cursor), cursor: this.#seq, lost };
  }
}

/** Which tabs are showing: for each tab its window and whether it is the visible tab of that window, and whether it
 *  has keyboard focus (the user is in it now). Each tab not held by a task is read through a short-lived session.
 *  A held tab cannot be read: holding a tab keeps it rendering as if visible, so its answer would be false. */
export async function activeState(cdp, track, pages, held) {
  const now = Date.now();
  const one = async (t) => {
    const win = await cdp.send('Browser.getWindowForTarget', { targetId: t.targetId }, undefined, 3000).catch(() => null);
    const r = { windowId: win?.windowId ?? null, minimized: win?.bounds?.windowState === 'minimized', visible: null, focused: null };
    if (held.has(t.targetId)) return r;
    let sessionId;
    try {
      ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }, undefined, 3000));
      const v = (await cdp.send('Runtime.evaluate', { expression: '[document.visibilityState, document.hasFocus()]', returnByValue: true }, sessionId, 1500)).result?.value;
      if (v) { r.visible = v[0] === 'visible'; r.focused = !!v[1]; }
      else r.visible = false;
    } catch { r.visible = false; }   // a discarded or frozen tab: never the one showing
    finally { if (sessionId) cdp.send('Target.detachFromTarget', { sessionId }, undefined, 3000).catch(() => {}); }
    const s = track.tabs.get(t.targetId);
    if (s && r.visible) s.activeAt = now;
    if (s && r.focused) s.focusAt = now;
    return r;
  };
  const states = await Promise.all(pages.map(one));
  return new Map(pages.map((t, i) => [t.targetId, states[i]]));
}

export const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`; };
