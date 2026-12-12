// Named tags on tabs ("goodnovel-contract"), so an agent or the user can keep pointing at the same tab across
// navigation, reloads, moves between windows, leases and agent sessions. A tag follows Chrome's id for the tab, which
// stays the same through all of those. When its tab closes the tag stays, and says when it closed and where the tab
// was: it is never re-pointed at a different tab by itself. Kept in tags.json, so it outlives daemon restarts.
import fs from 'node:fs';
import { Err } from './errors.js';
import { ago } from './tabtrack.js';

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

export class Tags {
  #file; #tags;   // name -> { browser, targetId, url, title, by, at, closedAt }
  constructor(file) {
    this.#file = file;
    try { this.#tags = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { this.#tags = new Map(); }
  }
  #save() {
    try {
      fs.writeFileSync(this.#file + '.tmp', JSON.stringify(Object.fromEntries(this.#tags), null, 1), { mode: 0o600 });
      fs.renameSync(this.#file + '.tmp', this.#file);
    } catch {}
  }

  get(name) { return this.#tags.get(String(name).toLowerCase()); }
  of(targetId) { return [...this.#tags].filter(([, t]) => t.targetId === targetId).map(([n]) => n); }

  set(name, browser, tab, task) {
    if (!NAME.test(name) || /^t\d+$/i.test(name)) throw new Err('bad_args', `Tag "${name}" is not usable: use letters, digits, ".", "_" or "-" (up to 40), and not t1, t2… (those name a lease's tabs).`);
    const key = name.toLowerCase(), old = this.#tags.get(key);
    this.#tags.set(key, { browser, targetId: tab.targetId, url: tab.url, title: tab.title, by: task, at: Date.now() });
    this.#save();
    return old && old.targetId !== tab.targetId ? ` (it was on ${old.closedAt ? 'a tab closed' : 'another tab'}: ${old.url.slice(0, 120)})` : '';
  }
  remove(name) {
    if (!this.#tags.delete(String(name).toLowerCase())) throw new Err('not_found', `No tag "${name}". Tags: ${[...this.#tags.keys()].join(', ') || 'none'}.`);
    this.#save();
  }

  // ---- kept current from the browser's target events ----
  changed(browser, t) {
    let dirty = false;
    for (const tag of this.#tags.values()) if (tag.browser === browser && tag.targetId === t.targetId && !tag.closedAt && (tag.url !== t.url || tag.title !== t.title)) { tag.url = t.url; tag.title = t.title; dirty = true; }
    if (dirty) this.#save();
  }
  closed(browser, targetId, at = Date.now()) {
    let dirty = false;
    for (const tag of this.#tags.values()) if (tag.browser === browser && tag.targetId === targetId && !tag.closedAt) { tag.closedAt = at; dirty = true; }
    if (dirty) this.#save();
  }
  /** On connecting: a tagged tab that is no longer there closed while nobody was watching (or Chrome restarted). */
  reconcile(browser, targetInfos) {
    const open = new Set(targetInfos.map((t) => t.targetId));
    for (const tag of this.#tags.values()) if (tag.browser === browser && !tag.closedAt && !open.has(tag.targetId)) { tag.closedAt = Date.now(); tag.unseen = true; }
    this.#save();
  }

  /** The open tab a tag names, or an error that says exactly what became of it. */
  resolve(name, browser) {
    const tag = this.get(name);
    if (!tag) return null;
    if (tag.browser !== browser) throw new Err('bad_args', `Tag "${name}" is on browser "${tag.browser}"; this lease is on "${browser}".`);
    if (tag.closedAt) throw new Err('tab_gone', `The tab tagged "${name}" is closed: ${closedText(tag)}. Its last page was ${tag.url}${tag.title ? ` ("${tag.title.slice(0, 80)}")` : ''}. To carry on, open that URL with tab_open and tag the new tab with tab_tag.`);
    return tag;
  }

  list() {
    return [...this.#tags].map(([n, t]) => `  ${n}  ${t.closedAt ? `CLOSED (${closedText(t)})` : 'open'}  ${t.title ? `${t.title.slice(0, 60)}  ` : ''}${t.url}`);
  }
}

const closedText = (t) => t.unseen ? `found closed ${ago(t.closedAt)}, when Tabharbor reconnected to the browser (closed while it was not connected, or Chrome restarted)` : `closed ${ago(t.closedAt)}`;
